import { maxCustomEmoji } from "@zeke/shared/customEmojiNames";
import type { FileKind } from "@zeke/shared/messageFileRules";
import type { WorkspaceRole } from "@zeke/shared";
import { canAddCustomEmoji, canRemoveCustomEmoji } from "@zeke/shared/workspacePermissions";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import { customEmoji, customEmojiNames, slackEmojiNames } from "./schema.ts";
import {
  lockActor,
  type NotAWorkspaceMember,
  type WorkspaceMember,
  WorkspaceRoleNotAllowed,
  uuidShape,
} from "./workspaces.ts";

/**
 * A workspace's own custom emoji (`custom_emoji`, `custom_emoji_names`).
 *
 * - Everyone but guests adds one (`canAddCustomEmoji`); the owner and
 *   admins remove any, the person who added one their own
 *   (`canRemoveCustomEmoji`). Everyone in the workspace, guests included,
 *   lists them and reads their images: they show in messages and
 *   reactions.
 * - At most `maxCustomEmoji` per workspace, counting those being stored:
 *   counted under the workspace's emoji lock ({@link lockEmojiOf}), which
 *   every write that adds or removes one takes after the actor's member
 *   row, so the count is exact.
 * - A name, main or alias, is unique in the workspace (the primary key of
 *   `custom_emoji_names`), checked under the same lock before the insert,
 *   so a taken name is an answer, never an aborted transaction.
 *
 * The order of bytes, as for message files (`messageFiles.ts`): the row
 * before any byte ({@link startCustomEmoji}: `storing`), no byte for a row
 * not `storing`, and bytes deleted before the row
 * ({@link startRemovingCustomEmoji} marks it `removing` and frees its
 * names, the server deletes the bytes, then {@link forgetCustomEmoji}
 * deletes the row). A row left `storing` by a request or a step that
 * stopped is marked `removing` by the hourly sweep
 * ({@link markStaleCustomEmojiRemoving}), whose bytes then go the same way.
 *
 * Exceptions to design decision 1, each acting only on our own rows by the
 * ids our own writes answered: {@link markCustomEmojiStored} and
 * {@link failCustomEmojiStore} (the row an add or an import step just
 * started), and the sweep's {@link markStaleCustomEmojiRemoving},
 * {@link listRemovingCustomEmoji} and {@link forgetCustomEmoji}, which act
 * for nobody and answer ids only. The import's own steps
 * (`slackEmojiImports.ts`) add rows through {@link insertCustomEmojiRow}.
 *
 * Nothing here logs, or puts in an error, a name or an id.
 */

/** A name the emoji would take is one of the workspace's emoji's names already. */
export class CustomEmojiNameInUse extends Schema.TaggedError<
  CustomEmojiNameInUse,
  { readonly brand: unique symbol }
>()("CustomEmojiNameInUse", {}) {}

/** The workspace has `maxCustomEmoji` emoji already. */
export class CustomEmojiLimit extends Schema.TaggedError<
  CustomEmojiLimit,
  { readonly brand: unique symbol }
>()("CustomEmojiLimit", {}) {}

/** Not a ready emoji of this workspace: gone, being removed, never there, or not an id. */
export class CustomEmojiGone extends Schema.TaggedError<
  CustomEmojiGone,
  { readonly brand: unique symbol }
>()("CustomEmojiGone", {}) {}

/**
 * The space of the workspaces' emoji locks, apart from any other advisory
 * lock (the upload limits use 7301, the Slack lock 7302).
 */
const emojiLockSpace = 7303;

/**
 * Takes the workspace's emoji lock for the rest of `tx`: an advisory lock
 * keyed by the workspace id. Taken after the actor's member row, if any,
 * and before any `custom_emoji` row; nothing else takes it.
 */
export const lockEmojiOf = (tx: Transaction, workspaceId: string) =>
  tx
    .execute(sql`select pg_advisory_xact_lock(${emojiLockSpace}, hashtext(${workspaceId}))`)
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/** An image as its bytes say (`customEmojiImageOf`). */
export interface CustomEmojiImageFacts {
  readonly kind: FileKind;
  readonly size: number;
  readonly width: number;
  readonly height: number;
  readonly animated: boolean;
}

/** One emoji as the list shows it. */
export interface CustomEmojiRow {
  readonly id: string;
  readonly name: string;
  readonly aliases: ReadonlyArray<string>;
  readonly animated: boolean;
  readonly width: number;
  readonly height: number;
  readonly source: "zeke" | "slack";
  readonly addedBy: { readonly userId: string; readonly name: string } | null;
  readonly addedAt: Date;
}

const emojiRowsOf = (
  rows: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly aliases: ReadonlyArray<string> | null;
    readonly animated: boolean;
    readonly width: number;
    readonly height: number;
    readonly source: "zeke" | "slack";
    readonly added_by_user_id: string | null;
    readonly added_by_name: string | null;
    readonly created_at: string | Date;
  }>,
): ReadonlyArray<CustomEmojiRow> =>
  rows.map((row) => ({
    id: row.id,
    name: row.name,
    aliases: row.aliases ?? [],
    animated: row.animated,
    width: row.width,
    height: row.height,
    source: row.source,
    addedBy:
      row.added_by_user_id === null || row.added_by_name === null
        ? null
        : { userId: row.added_by_user_id, name: row.added_by_name },
    addedAt: new Date(row.created_at),
  }));

/** The ready emoji of `workspaceId` the condition `where` keeps, newest first. */
const selectEmoji = (
  tx: Transaction | ReturnType<typeof drizzleOf>,
  workspaceId: string,
  where = sql`true`,
) =>
  tx
    .execute<{
      readonly id: string;
      readonly name: string;
      readonly aliases: ReadonlyArray<string> | null;
      readonly animated: boolean;
      readonly width: number;
      readonly height: number;
      readonly source: "zeke" | "slack";
      readonly added_by_user_id: string | null;
      readonly added_by_name: string | null;
      readonly created_at: string | Date;
    }>(
      sql`select emoji.id, main.name, (
          select json_agg(alias.name order by alias.name)
          from custom_emoji_names as alias
          where alias.emoji_id = emoji.id and alias.alias
        ) as aliases,
        emoji.animated, emoji.width, emoji.height, emoji.source,
        emoji.added_by_user_id, adder.name as added_by_name, emoji.created_at
      from custom_emoji as emoji
      join custom_emoji_names as main on main.emoji_id = emoji.id and not main.alias
      left join users as adder on adder.id = emoji.added_by_user_id
      where emoji.workspace_id = ${workspaceId}::uuid and emoji.status = 'ready' and ${where}
      order by emoji.created_at desc, emoji.id`,
      "objects",
    )
    .pipe(Effect.mapError(toDatabaseError), Effect.map(emojiRowsOf));

/** Every ready emoji of the member's workspace, newest first, with its names and adder. */
export const listCustomEmoji = (
  member: WorkspaceMember,
): Effect.Effect<ReadonlyArray<CustomEmojiRow>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* selectEmoji(drizzle, member.workspaceId);
  }).pipe(Effect.withSpan("listCustomEmoji"));

/** One ready emoji of the member's workspace, as the list shows it. */
export const findCustomEmoji = (
  member: WorkspaceMember,
  emojiId: string,
): Effect.Effect<CustomEmojiRow, CustomEmojiGone | DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(emojiId)) {
      return yield* new CustomEmojiGone();
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* selectEmoji(drizzle, member.workspaceId, sql`emoji.id = ${emojiId}::uuid`);
    return row ?? (yield* new CustomEmojiGone());
  }).pipe(Effect.withSpan("findCustomEmoji"));

/**
 * How many emoji the workspace has, being stored included, through
 * `custom_emoji_workspace_idx`: what the limit counts.
 */
export const countCustomEmoji = (tx: Transaction, workspaceId: string) =>
  tx
    .execute<{ readonly count: string | number }>(
      sql`select count(*) as count from custom_emoji
        where workspace_id = ${workspaceId}::uuid and status <> 'removing'`,
      "objects",
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map(([row]) => Number(row?.count ?? 0)),
    );

/**
 * Notes `names` as names the connected Slack workspace knows an emoji by
 * (`slack_emoji_names`, kept when the emoji is removed in Zeke): a custom
 * reaction of one goes to Slack.
 */
export const noteSlackEmojiNames = (
  tx: Transaction,
  workspaceId: string,
  names: ReadonlyArray<string>,
) =>
  names.length === 0
    ? Effect.void
    : tx
        .insert(slackEmojiNames)
        .values(names.map((name) => ({ workspaceId, name })))
        .onConflictDoNothing()
        .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/**
 * A test's workspaces only, for a sweep (`onlyWorkspaceIds`), as a
 * condition on `workspace_id`; every workspace when left out.
 */
export const onlyWorkspacesOf = (onlyWorkspaceIds: ReadonlyArray<string> | undefined) =>
  onlyWorkspaceIds === undefined
    ? sql`true`
    : onlyWorkspaceIds.length === 0
      ? sql`false`
      : sql`workspace_id in (${sql.join(
          onlyWorkspaceIds.map((id) => sql`${id}::uuid`),
          sql`, `,
        )})`;

/** What {@link insertCustomEmojiRow} adds. */
export interface CustomEmojiInsert {
  readonly name: string;
  /** Other names; one already taken is left out, never refusing the emoji. */
  readonly aliases: ReadonlyArray<string>;
  readonly image: CustomEmojiImageFacts;
  readonly source: "zeke" | "slack";
  readonly addedByUserId: string | null;
}

/**
 * Inserts an emoji's row, `storing`, and its names, in `tx`, which holds
 * the workspace's emoji lock: refused when the main name is taken or the
 * workspace is full. An imported emoji's names are noted as names Slack
 * knows ({@link noteSlackEmojiNames}).
 */
export const insertCustomEmojiRow = (
  tx: Transaction,
  workspaceId: string,
  input: CustomEmojiInsert,
): Effect.Effect<string, CustomEmojiNameInUse | CustomEmojiLimit | DatabaseError> =>
  Effect.gen(function* () {
    const wanted = [input.name, ...input.aliases.filter((alias) => alias !== input.name)];
    const taken = new Set(
      (yield* tx
        .select({ name: customEmojiNames.name })
        .from(customEmojiNames)
        .where(
          and(
            eq(customEmojiNames.workspaceId, workspaceId),
            inArray(customEmojiNames.name, wanted),
          ),
        )
        .pipe(Effect.mapError(toDatabaseError))).map((row) => row.name),
    );
    if (taken.has(input.name)) {
      return yield* new CustomEmojiNameInUse();
    }
    if ((yield* countCustomEmoji(tx, workspaceId)) >= maxCustomEmoji) {
      return yield* new CustomEmojiLimit();
    }
    const [row] = yield* tx
      .insert(customEmoji)
      .values({
        workspaceId,
        addedByUserId: input.addedByUserId,
        source: input.source,
        kind: input.image.kind,
        size: input.image.size,
        width: input.image.width,
        height: input.image.height,
        animated: input.image.animated,
      })
      .returning({ id: customEmoji.id })
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return yield* Effect.die(new Error("An emoji's insert answered no row."));
    }
    const names = [...new Set(wanted)].filter((name) => name === input.name || !taken.has(name));
    yield* tx
      .insert(customEmojiNames)
      .values(
        names.map((name) => ({
          workspaceId,
          name,
          emojiId: row.id,
          alias: name !== input.name,
        })),
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (input.source === "slack") {
      yield* noteSlackEmojiNames(tx, workspaceId, names);
    }
    return row.id;
  });

/**
 * Starts adding an emoji to the member's workspace: its row, `storing`,
 * before any byte. The member's row is locked and read again (a role
 * changed meanwhile counts), then the workspace's emoji lock. Answers the
 * new emoji's id, which also names its bytes.
 */
export const startCustomEmoji = (
  member: WorkspaceMember,
  input: { readonly name: string; readonly image: CustomEmojiImageFacts },
): Effect.Effect<
  string,
  | NotAWorkspaceMember
  | WorkspaceRoleNotAllowed
  | CustomEmojiNameInUse
  | CustomEmojiLimit
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const actor = yield* lockActor(tx, member);
        if (!canAddCustomEmoji(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        yield* lockEmojiOf(tx, member.workspaceId);
        return yield* insertCustomEmojiRow(tx, member.workspaceId, {
          name: input.name,
          aliases: [],
          image: input.image,
          source: "zeke",
          addedByUserId: actor.userId,
        });
      }),
    );
  }).pipe(Effect.withSpan("startCustomEmoji"));

/**
 * In `tx`: the emoji's bytes are stored, `storing` turns `ready`. Answers
 * `false` when the row moved on meanwhile (the sweep took it for one that
 * stopped): no row then names the bytes, and the caller deletes them.
 */
export const markEmojiReady = (tx: Transaction | ReturnType<typeof drizzleOf>, emojiId: string) =>
  tx
    .update(customEmoji)
    .set({ status: "ready" })
    .where(and(eq(customEmoji.id, emojiId), eq(customEmoji.status, "storing")))
    .returning({ id: customEmoji.id })
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((rows) => rows.length > 0),
    );

/** {@link markEmojiReady} on its own, for a hand add. By the id the caller's own insert answered. */
export const markCustomEmojiStored = (
  emojiId: string,
): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    return yield* markEmojiReady(drizzleOf(yield* Database), emojiId);
  }).pipe(Effect.withSpan("markCustomEmojiStored"));

/**
 * In `tx`: marks emoji rows `removing` and frees their names at once; their
 * bytes are deleted next, then the rows ({@link forgetCustomEmoji}).
 */
export const markEmojiRemoving = (tx: Transaction, ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (ids.length === 0) {
      return;
    }
    yield* tx
      .delete(customEmojiNames)
      .where(inArray(customEmojiNames.emojiId, [...ids]))
      .pipe(Effect.mapError(toDatabaseError));
    yield* tx
      .update(customEmoji)
      .set({ status: "removing", removingAt: sql`now()` })
      .where(inArray(customEmoji.id, [...ids]))
      .pipe(Effect.mapError(toDatabaseError));
  });

/**
 * Storing the bytes of the emoji an add just started failed: the row turns
 * `removing` (its names freed), so the caller deletes any bytes and then
 * {@link forgetCustomEmoji}. Only a row still `storing`.
 */
export const failCustomEmojiStore = (
  emojiId: string,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const rows = yield* tx
          .select({ id: customEmoji.id })
          .from(customEmoji)
          .where(and(eq(customEmoji.id, emojiId), eq(customEmoji.status, "storing")))
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        yield* markEmojiRemoving(
          tx,
          rows.map((row) => row.id),
        );
      }),
    );
  }).pipe(Effect.withSpan("failCustomEmojiStore"));

/**
 * Starts removing an emoji of the member's workspace: whoever may
 * (`canRemoveCustomEmoji`, by the role read under the member's lock) turns
 * a ready emoji `removing` and frees its names, so the name may be used
 * again at once. An emoji imported from Slack has its Slack names marked
 * removed (`slack_emoji_names.removed_at`), so Import again leaves it out.
 * Answers its id; the caller deletes its bytes, then
 * {@link forgetCustomEmoji}.
 */
export const startRemovingCustomEmoji = (
  member: WorkspaceMember,
  emojiId: string,
): Effect.Effect<
  string,
  NotAWorkspaceMember | WorkspaceRoleNotAllowed | CustomEmojiGone | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const actor = yield* lockActor(tx, member);
        if (!uuidShape.test(emojiId)) {
          return yield* new CustomEmojiGone();
        }
        yield* lockEmojiOf(tx, member.workspaceId);
        const [row] = yield* tx
          .select({
            id: customEmoji.id,
            addedByUserId: customEmoji.addedByUserId,
            source: customEmoji.source,
          })
          .from(customEmoji)
          .where(
            and(
              eq(customEmoji.id, emojiId),
              eq(customEmoji.workspaceId, member.workspaceId),
              eq(customEmoji.status, "ready"),
            ),
          )
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        if (row === undefined) {
          return yield* new CustomEmojiGone();
        }
        if (
          !canRemoveCustomEmoji({
            role: actor.role,
            addedByThem: row.addedByUserId === actor.userId,
          })
        ) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        if (row.source === "slack") {
          // Removed by someone: Import again leaves its names out for good.
          yield* tx
            .update(slackEmojiNames)
            .set({ removedAt: sql`now()` })
            .where(
              and(
                eq(slackEmojiNames.workspaceId, member.workspaceId),
                isNull(slackEmojiNames.removedAt),
                inArray(
                  slackEmojiNames.name,
                  tx
                    .select({ name: customEmojiNames.name })
                    .from(customEmojiNames)
                    .where(eq(customEmojiNames.emojiId, row.id)),
                ),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
        }
        yield* markEmojiRemoving(tx, [row.id]);
        return row.id;
      }),
    );
  }).pipe(Effect.withSpan("startRemovingCustomEmoji"));

/** Whether the person of `role` who `userId` is may remove `row` (for the list's `canRemove`). */
export const mayRemoveCustomEmoji = (role: WorkspaceRole, userId: string, row: CustomEmojiRow) =>
  canRemoveCustomEmoji({ role, addedByThem: row.addedBy?.userId === userId });

/**
 * A ready emoji of the member's workspace whose image may be served: its
 * kind and size, as its bytes said.
 */
export const findCustomEmojiImage = (
  member: WorkspaceMember,
  emojiId: string,
): Effect.Effect<
  { readonly emojiId: string; readonly kind: FileKind; readonly size: number },
  CustomEmojiGone | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!uuidShape.test(emojiId)) {
      return yield* new CustomEmojiGone();
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({ emojiId: customEmoji.id, kind: customEmoji.kind, size: customEmoji.size })
      .from(customEmoji)
      .where(
        and(
          eq(customEmoji.id, emojiId),
          eq(customEmoji.workspaceId, member.workspaceId),
          eq(customEmoji.status, "ready"),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return row ?? (yield* new CustomEmojiGone());
  }).pipe(Effect.withSpan("findCustomEmojiImage"));

/** How long a row may stay `storing` before the sweep takes it for one that stopped. */
export const customEmojiStoringMinutes = 15;

/**
 * The sweep: marks at most `limit` rows left `storing` for
 * {@link customEmojiStoringMinutes} `removing`, freeing their names, for
 * nobody. Answers how many.
 */
export const markStaleCustomEmojiRemoving = (input: {
  readonly limit: number;
  readonly onlyWorkspaceIds?: ReadonlyArray<string>;
}): Effect.Effect<number, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const rows = yield* tx
          .execute<{ readonly id: string }>(
            sql`select id from custom_emoji
              where status = 'storing'
                and created_at < now() - make_interval(mins => ${customEmojiStoringMinutes})
                and ${onlyWorkspacesOf(input.onlyWorkspaceIds)}
              order by created_at
              limit ${input.limit}
              for update skip locked`,
            "objects",
          )
          .pipe(Effect.mapError(toDatabaseError));
        yield* markEmojiRemoving(
          tx,
          rows.map((row) => row.id),
        );
        return rows.length;
      }),
    );
  }).pipe(Effect.withSpan("markStaleCustomEmojiRemoving"));

/** The sweep: at most `limit` rows `removing`, oldest first, whose bytes are to be deleted. Ids only. */
export const listRemovingCustomEmoji = (input: {
  readonly limit: number;
  readonly onlyWorkspaceIds?: ReadonlyArray<string>;
}): Effect.Effect<
  ReadonlyArray<{ readonly emojiId: string; readonly workspaceId: string }>,
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* drizzle
      .execute<{ readonly id: string; readonly workspace_id: string }>(
        sql`select id, workspace_id from custom_emoji
          where status = 'removing' and ${onlyWorkspacesOf(input.onlyWorkspaceIds)}
          order by removing_at
          limit ${input.limit}`,
        "objects",
      )
      .pipe(
        Effect.mapError(toDatabaseError),
        Effect.map((rows) =>
          rows.map((row) => ({ emojiId: row.id, workspaceId: row.workspace_id })),
        ),
      );
  }).pipe(Effect.withSpan("listRemovingCustomEmoji"));

/** Deletes the rows of `emojiIds` that are `removing`, once their bytes are gone. */
export const forgetCustomEmoji = (
  emojiIds: ReadonlyArray<string>,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (emojiIds.length === 0) {
      return;
    }
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .delete(customEmoji)
      .where(and(inArray(customEmoji.id, [...emojiIds]), eq(customEmoji.status, "removing")))
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("forgetCustomEmoji"));
