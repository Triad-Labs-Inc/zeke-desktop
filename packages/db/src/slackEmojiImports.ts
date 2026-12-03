import { slackEmojiLeftOutNamed } from "@zeke/shared/customEmojiNames";
import { canImportSlackEmoji } from "@zeke/shared/workspacePermissions";
import { and, desc, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type CustomEmojiImageFacts, insertCustomEmojiRow, lockEmojiOf } from "./customEmoji.ts";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import {
  customEmoji,
  customEmojiNames,
  slackEmojiImportItems,
  slackEmojiImports,
} from "./schema.ts";
import {
  type ExistingEmojiName,
  planSlackEmojiImport,
  type SlackEmojiEntry,
  type SlackEmojiSkip,
} from "./slackEmojiPlan.ts";
import {
  lockActor,
  type NotAWorkspaceMember,
  type WorkspaceMember,
  WorkspaceRoleNotAllowed,
} from "./workspaces.ts";

/**
 * The one-time import of a connected Slack workspace's custom emoji into
 * the workspace's own (`slack_emoji_imports`, `slack_emoji_import_items`;
 * the server's side is `slack/slackEmojiImport.ts`).
 *
 * 1. {@link startSlackEmojiImport}, for an owner or admin
 *    (`canImportSlackEmoji`, read under their locked member row): with
 *    Slack's list, read by the server with their own token, it plans
 *    (`planSlackEmojiImport`, under the workspace's emoji lock), deletes
 *    the workspace's older imports, and writes the import, its counts so
 *    far and one item per emoji to add. One import runs at a time: one
 *    already running is answered as it is.
 * 2. The server's steps, for nobody, by the import's id its queue message
 *    carries: {@link claimSlackEmojiItems} leases a few items, the server
 *    fetches each image from Slack's emoji host and checks its bytes, then
 *    {@link startSlackEmojiItem} adds the emoji's row (`storing`, under
 *    the emoji lock: a name taken meanwhile is a clash, a full workspace
 *    the limit) and notes it on the item, the server stores the bytes, and
 *    {@link settleSlackEmojiItem} turns the row `ready` and counts the item
 *    in one transaction, deleting it. An item whose step stopped after its
 *    row was added is undone at its next claim (or counted, if its row is
 *    ready). {@link finishSlackEmojiImport} ends the import once no item
 *    is left.
 *
 * Exceptions to design decision 1: the steps and the sweep's
 * {@link listStuckSlackEmojiImports} act for nobody, by the ids of our own
 * rows (an import's id, read from our rows), and touch only that import's
 * workspace's emoji. Reading an import's state takes the `WorkspaceMember`.
 *
 * Nothing here logs, or puts in an error, a name, an address or an id.
 */

/** One emoji an import step adds. */
export interface SlackEmojiItem {
  readonly importId: string;
  readonly workspaceId: string;
  readonly name: string;
  readonly aliases: ReadonlyArray<string>;
  readonly url: string;
}

/** An import as the window shows it. */
export interface SlackEmojiImportRow {
  readonly state: "running" | "done";
  readonly total: number;
  readonly added: number;
  readonly skipped: {
    readonly clash: number;
    readonly name: number;
    readonly tooLarge: number;
    readonly unsupported: number;
    readonly limit: number;
    readonly failed: number;
  };
  readonly leftOut: ReadonlyArray<{ readonly name: string; readonly reason: string }>;
  readonly startedAt: Date;
  readonly finishedAt: Date | null;
}

/** The counting column of each reason an emoji is left out. */
const skipColumns = {
  clash: "skipped_clash",
  name: "skipped_name",
  "too-large": "skipped_too_large",
  unsupported: "skipped_unsupported",
  limit: "skipped_limit",
  failed: "skipped_failed",
} as const satisfies Record<SlackEmojiSkip, string>;

const importRowOf = (row: typeof slackEmojiImports.$inferSelect): SlackEmojiImportRow => ({
  state: row.state,
  total: row.total,
  added: row.added,
  skipped: {
    clash: row.skippedClash,
    name: row.skippedName,
    tooLarge: row.skippedTooLarge,
    unsupported: row.skippedUnsupported,
    limit: row.skippedLimit,
    failed: row.skippedFailed,
  },
  leftOut: row.leftOut,
  startedAt: row.startedAt,
  finishedAt: row.finishedAt,
});

/** The workspace's last import, or `undefined` before the first. */
export const findSlackEmojiImport = (
  member: WorkspaceMember,
): Effect.Effect<SlackEmojiImportRow | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select()
      .from(slackEmojiImports)
      .where(eq(slackEmojiImports.workspaceId, member.workspaceId))
      .orderBy(desc(slackEmojiImports.startedAt))
      .limit(1)
      .pipe(Effect.mapError(toDatabaseError));
    return row === undefined ? undefined : importRowOf(row);
  }).pipe(Effect.withSpan("findSlackEmojiImport"));

/** What {@link startSlackEmojiImport} answers: the import's id, and whether it is new. */
export interface SlackEmojiImportStarted {
  readonly importId: string;
  readonly started: boolean;
  /** Whether it changed the workspace's emoji at once (aliases of emoji imported before). */
  readonly emojiChanged: boolean;
  /** Whether it has emoji to add, so its steps are to be sent. */
  readonly hasItems: boolean;
}

/** The items' inserts, a few hundred rows a statement. */
const itemChunk = 500;

/**
 * Starts an import of Slack's list `entries` (see the top of this file),
 * or answers the one already running.
 */
export const startSlackEmojiImport = (
  member: WorkspaceMember,
  input: {
    readonly entries: ReadonlyArray<SlackEmojiEntry>;
    readonly isAllowedAddress: (address: string) => boolean;
  },
): Effect.Effect<
  SlackEmojiImportStarted,
  NotAWorkspaceMember | WorkspaceRoleNotAllowed | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const actor = yield* lockActor(tx, member);
        if (!canImportSlackEmoji(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        yield* lockEmojiOf(tx, member.workspaceId);
        const [running] = yield* tx
          .select({ id: slackEmojiImports.id })
          .from(slackEmojiImports)
          .where(
            and(
              eq(slackEmojiImports.workspaceId, member.workspaceId),
              eq(slackEmojiImports.state, "running"),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (running !== undefined) {
          return { importId: running.id, started: false, emojiChanged: false, hasItems: true };
        }
        const names = yield* tx
          .select({
            name: customEmojiNames.name,
            emojiId: customEmojiNames.emojiId,
            slack: customEmojiNames.slack,
          })
          .from(customEmojiNames)
          .where(eq(customEmojiNames.workspaceId, member.workspaceId))
          .pipe(Effect.mapError(toDatabaseError));
        const existing = new Map<string, ExistingEmojiName>(
          names.map((row) => [row.name, { emojiId: row.emojiId, slack: row.slack }]),
        );
        const [count] = yield* tx
          .execute<{ readonly count: string | number }>(
            sql`select count(*) as count from custom_emoji
              where workspace_id = ${member.workspaceId}::uuid and status <> 'removing'`,
            "objects",
          )
          .pipe(Effect.mapError(toDatabaseError));
        const plan = planSlackEmojiImport({
          entries: input.entries,
          existing,
          count: Number(count?.count ?? 0),
          isAllowedAddress: input.isAllowedAddress,
        });
        yield* tx
          .delete(slackEmojiImports)
          .where(eq(slackEmojiImports.workspaceId, member.workspaceId))
          .pipe(Effect.mapError(toDatabaseError));
        const countOf = (reason: SlackEmojiSkip) =>
          plan.skipped.filter((skip) => skip.reason === reason).length;
        const done = plan.items.length === 0;
        const [created] = yield* tx
          .insert(slackEmojiImports)
          .values({
            workspaceId: member.workspaceId,
            startedByUserId: actor.userId,
            state: done ? "done" : "running",
            total: plan.items.length + plan.skipped.length,
            skippedClash: countOf("clash"),
            skippedName: countOf("name"),
            skippedUnsupported: countOf("unsupported"),
            skippedLimit: countOf("limit"),
            leftOut: plan.skipped.slice(0, slackEmojiLeftOutNamed),
            ...(done ? { finishedAt: sql`now()` } : {}),
          })
          .returning({ id: slackEmojiImports.id })
          .pipe(Effect.mapError(toDatabaseError));
        if (created === undefined) {
          return yield* Effect.die(new Error("An import's insert answered no row."));
        }
        for (let at = 0; at < plan.items.length; at += itemChunk) {
          yield* tx
            .insert(slackEmojiImportItems)
            .values(
              plan.items.slice(at, at + itemChunk).map((item) => ({
                importId: created.id,
                name: item.name,
                aliases: item.aliases,
                url: item.url,
              })),
            )
            .pipe(Effect.mapError(toDatabaseError));
        }
        if (plan.aliasesOfExisting.length > 0) {
          yield* tx
            .insert(customEmojiNames)
            .values(
              plan.aliasesOfExisting.map((alias) => ({
                workspaceId: member.workspaceId,
                name: alias.name,
                emojiId: alias.emojiId,
                alias: true,
                slack: true,
              })),
            )
            .onConflictDoNothing()
            .pipe(Effect.mapError(toDatabaseError));
        }
        return {
          importId: created.id,
          started: true,
          emojiChanged: plan.aliasesOfExisting.length > 0,
          hasItems: !done,
        };
      }),
    );
  }).pipe(Effect.withSpan("startSlackEmojiImport"));

/** How long a step holds the items it claimed. */
export const slackEmojiItemLeaseSeconds = 120;

/**
 * What a claim answers: the items to add, the workspace of the import, the
 * items it found settled by a step that stopped (counted now), and whether
 * any item is left that another step holds.
 */
export interface SlackEmojiClaim {
  readonly running: boolean;
  readonly workspaceId: string | null;
  readonly items: ReadonlyArray<SlackEmojiItem>;
  /** Items a step that stopped had already added: counted as added by this claim. */
  readonly addedNow: number;
  /** Whether items are left that another step's lease holds. */
  readonly othersHold: boolean;
}

/** Counts one item settled, in `tx`, and deletes it. */
const countItem = (
  tx: Transaction,
  importId: string,
  name: string,
  outcome: { readonly added: true } | { readonly skipped: SlackEmojiSkip },
) =>
  Effect.gen(function* () {
    const deleted = yield* tx
      .delete(slackEmojiImportItems)
      .where(
        and(eq(slackEmojiImportItems.importId, importId), eq(slackEmojiImportItems.name, name)),
      )
      .returning({ name: slackEmojiImportItems.name })
      .pipe(Effect.mapError(toDatabaseError));
    if (deleted.length === 0) {
      return false;
    }
    const counted =
      "added" in outcome
        ? sql`added = added + 1`
        : sql`${sql.raw(skipColumns[outcome.skipped])} = ${sql.raw(skipColumns[outcome.skipped])} + 1,
            left_out = case when jsonb_array_length(left_out) < ${slackEmojiLeftOutNamed}
              then left_out || jsonb_build_array(jsonb_build_object('name', ${name}::text, 'reason', ${outcome.skipped}::text))
              else left_out end`;
    yield* tx
      .execute(
        sql`update slack_emoji_imports set ${counted}, moved_at = now()
          where id = ${importId}::uuid`,
      )
      .pipe(Effect.mapError(toDatabaseError));
    return true;
  });

/**
 * Leases at most `limit` items of a running import for a step, for
 * nobody. An item a step that stopped left with a row is settled first:
 * counted as added when its row is ready, else its row is turned
 * `removing` (its bytes go with the sweep) and the item is tried afresh.
 */
export const claimSlackEmojiItems = (
  importId: string,
  limit: number,
): Effect.Effect<SlackEmojiClaim, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const [found] = yield* tx
          .select({ workspaceId: slackEmojiImports.workspaceId, state: slackEmojiImports.state })
          .from(slackEmojiImports)
          .where(eq(slackEmojiImports.id, importId))
          .pipe(Effect.mapError(toDatabaseError));
        if (found === undefined || found.state !== "running") {
          return { running: false, workspaceId: null, items: [], addedNow: 0, othersHold: false };
        }
        const rows = yield* tx
          .execute<{
            readonly name: string;
            readonly aliases: ReadonlyArray<string>;
            readonly url: string;
            readonly emoji_id: string | null;
          }>(
            // A materialized CTE: a derived table with `limit` and `skip
            // locked` can be read again per row and lease more than asked.
            sql`with chosen as materialized (
                select name from slack_emoji_import_items
                where import_id = ${importId}::uuid
                  and (claimed_until is null or claimed_until < now())
                order by name
                limit ${limit}
                for update skip locked
              )
              update slack_emoji_import_items as item
              set claimed_until = now() + make_interval(secs => ${slackEmojiItemLeaseSeconds})
              from chosen
              where item.import_id = ${importId}::uuid and item.name = chosen.name
              returning item.name, item.aliases, item.url, item.emoji_id`,
            "objects",
          )
          .pipe(Effect.mapError(toDatabaseError));
        let addedNow = 0;
        const items: Array<SlackEmojiItem> = [];
        for (const row of rows) {
          if (row.emoji_id !== null) {
            const [emoji] = yield* tx
              .select({ status: customEmoji.status })
              .from(customEmoji)
              .where(eq(customEmoji.id, row.emoji_id))
              .for("update")
              .pipe(Effect.mapError(toDatabaseError));
            if (emoji?.status === "ready") {
              if (yield* countItem(tx, importId, row.name, { added: true })) {
                addedNow += 1;
              }
              continue;
            }
            if (emoji?.status === "storing") {
              yield* tx
                .delete(customEmojiNames)
                .where(eq(customEmojiNames.emojiId, row.emoji_id))
                .pipe(Effect.mapError(toDatabaseError));
              yield* tx
                .update(customEmoji)
                .set({ status: "removing", removingAt: sql`now()` })
                .where(eq(customEmoji.id, row.emoji_id))
                .pipe(Effect.mapError(toDatabaseError));
            }
            yield* tx
              .update(slackEmojiImportItems)
              .set({ emojiId: null })
              .where(
                and(
                  eq(slackEmojiImportItems.importId, importId),
                  eq(slackEmojiImportItems.name, row.name),
                ),
              )
              .pipe(Effect.mapError(toDatabaseError));
          }
          items.push({
            importId,
            workspaceId: found.workspaceId,
            name: row.name,
            aliases: row.aliases,
            url: row.url,
          });
        }
        const [held] = yield* tx
          .execute<{ readonly held: boolean }>(
            sql`select exists (
                select 1 from slack_emoji_import_items
                where import_id = ${importId}::uuid and claimed_until >= now()
                  and name not in (${
                    rows.length === 0
                      ? sql`''`
                      : sql.join(
                          rows.map((row) => sql`${row.name}`),
                          sql`, `,
                        )
                  })
              ) as held`,
            "objects",
          )
          .pipe(Effect.mapError(toDatabaseError));
        return {
          running: true,
          workspaceId: found.workspaceId,
          items,
          addedNow,
          othersHold: held?.held === true,
        };
      }),
    );
  }).pipe(Effect.withSpan("claimSlackEmojiItems"));

/** What {@link startSlackEmojiItem} answers. */
export type SlackEmojiItemStart =
  | { readonly kind: "storing"; readonly emojiId: string }
  | { readonly kind: "skipped"; readonly reason: "clash" | "limit" }
  | { readonly kind: "gone" };

/**
 * Adds the emoji of a claimed item: its row, `storing`, with its Slack
 * names, under the workspace's emoji lock, noted on the item. A name
 * taken since the plan (or a full workspace) settles the item as left out
 * at once. `gone` when the item or its import is no longer there.
 */
export const startSlackEmojiItem = (
  item: SlackEmojiItem,
  image: CustomEmojiImageFacts,
): Effect.Effect<SlackEmojiItemStart, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockEmojiOf(tx, item.workspaceId);
        const [held] = yield* tx
          .select({ emojiId: slackEmojiImportItems.emojiId })
          .from(slackEmojiImportItems)
          .innerJoin(slackEmojiImports, eq(slackEmojiImports.id, slackEmojiImportItems.importId))
          .where(
            and(
              eq(slackEmojiImportItems.importId, item.importId),
              eq(slackEmojiImportItems.name, item.name),
              eq(slackEmojiImports.state, "running"),
            ),
          )
          .for("update", { of: slackEmojiImportItems })
          .pipe(Effect.mapError(toDatabaseError));
        if (held === undefined || held.emojiId !== null) {
          return { kind: "gone" } as const;
        }
        const added = yield* insertCustomEmojiRow(tx, item.workspaceId, {
          name: item.name,
          aliases: item.aliases,
          image,
          source: "slack",
          addedByUserId: null,
        }).pipe(
          Effect.map((emojiId) => ({ kind: "storing", emojiId }) as const),
          Effect.catchTags({
            CustomEmojiNameInUse: () =>
              Effect.succeed({ kind: "skipped", reason: "clash" } as const),
            CustomEmojiLimit: () => Effect.succeed({ kind: "skipped", reason: "limit" } as const),
          }),
        );
        if (added.kind === "skipped") {
          yield* countItem(tx, item.importId, item.name, { skipped: added.reason });
          return added;
        }
        yield* tx
          .update(slackEmojiImportItems)
          .set({ emojiId: added.emojiId })
          .where(
            and(
              eq(slackEmojiImportItems.importId, item.importId),
              eq(slackEmojiImportItems.name, item.name),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        return added;
      }),
    );
  }).pipe(Effect.withSpan("startSlackEmojiItem"));

/**
 * Settles a claimed item: `added` with the emoji whose bytes were stored
 * turns its row `ready` and counts it, in one transaction; answers `false`
 * when that row moved on meanwhile (no row names the bytes: the caller
 * deletes them), and the item then counts as `failed`. Any other outcome
 * counts it as left out for that reason.
 */
export const settleSlackEmojiItem = (
  item: SlackEmojiItem,
  outcome: { readonly addedEmojiId: string } | { readonly skipped: SlackEmojiSkip },
): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        if ("skipped" in outcome) {
          yield* countItem(tx, item.importId, item.name, { skipped: outcome.skipped });
          return true;
        }
        const stored = yield* tx
          .update(customEmoji)
          .set({ status: "ready" })
          .where(and(eq(customEmoji.id, outcome.addedEmojiId), eq(customEmoji.status, "storing")))
          .returning({ id: customEmoji.id })
          .pipe(Effect.mapError(toDatabaseError));
        yield* countItem(
          tx,
          item.importId,
          item.name,
          stored.length > 0 ? { added: true } : { skipped: "failed" },
        );
        return stored.length > 0;
      }),
    );
  }).pipe(Effect.withSpan("settleSlackEmojiItem"));

/** Gives the claim of `names` back, for a step that stopped early (Slack asked it to wait). */
export const releaseSlackEmojiItems = (
  importId: string,
  names: ReadonlyArray<string>,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (names.length === 0) {
      return;
    }
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .execute(
        sql`update slack_emoji_import_items set claimed_until = null
          where import_id = ${importId}::uuid and emoji_id is null
            and name in (${sql.join(
              names.map((name) => sql`${name}`),
              sql`, `,
            )})`,
      )
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("releaseSlackEmojiItems"));

/** Ends a running import once no item is left; answers whether it is done. */
export const finishSlackEmojiImport = (
  importId: string,
): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .execute<{ readonly id: string }>(
        sql`update slack_emoji_imports set state = 'done', finished_at = now(), moved_at = now()
          where id = ${importId}::uuid and state = 'running'
            and not exists (select 1 from slack_emoji_import_items where import_id = ${importId}::uuid)
          returning id`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (rows.length > 0) {
      return true;
    }
    const [row] = yield* drizzle
      .select({ state: slackEmojiImports.state })
      .from(slackEmojiImports)
      .where(eq(slackEmojiImports.id, importId))
      .pipe(Effect.mapError(toDatabaseError));
    return row === undefined || row.state === "done";
  }).pipe(Effect.withSpan("finishSlackEmojiImport"));

/** How long a running import may stay still before the sweep sends it again. */
export const slackEmojiImportStuckMinutes = 10;

/** The sweep: running imports no step moved for a while, oldest first, to send again. Ids only. */
export const listStuckSlackEmojiImports = (input: {
  readonly limit: number;
  readonly onlyWorkspaceIds?: ReadonlyArray<string>;
}): Effect.Effect<ReadonlyArray<string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const only =
      input.onlyWorkspaceIds === undefined
        ? sql`true`
        : input.onlyWorkspaceIds.length === 0
          ? sql`false`
          : sql`workspace_id in (${sql.join(
              input.onlyWorkspaceIds.map((id) => sql`${id}::uuid`),
              sql`, `,
            )})`;
    const rows = yield* drizzle
      .execute<{ readonly id: string }>(
        sql`update slack_emoji_imports set moved_at = now()
          where id in (
            select id from slack_emoji_imports
            where state = 'running'
              and moved_at < now() - make_interval(mins => ${slackEmojiImportStuckMinutes})
              and ${only}
            order by moved_at
            limit ${input.limit}
          )
          returning id`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => row.id);
  }).pipe(Effect.withSpan("listStuckSlackEmojiImports"));
