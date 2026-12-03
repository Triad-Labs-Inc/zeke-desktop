import { isChannelName } from "@zeke/shared/channelNames";
import { slackAutoSyncListMax, type SlackAutoSyncState } from "@zeke/shared/slackAutoSync";
import { canManageSlack } from "@zeke/shared/workspacePermissions";
import { and, desc, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import { ChannelNameInUse, findChannelAccess, NoChannelAccess } from "./channels.ts";
import { slackAutoSyncs, slackChannels } from "./schema.ts";
import {
  SlackAutoSyncMissing,
  SlackChannelNameNotValid,
  SlackLinkWidensAccess,
} from "./slackAutoSync.ts";
import { newlySeeingOf, withAutoSyncFacts } from "./slackAutoSyncRows.ts";
import {
  findSlackChannelRow,
  findSlackChannelRows,
  type SlackChannelRow,
} from "./slackChannels.ts";
import {
  createLinkedChannel,
  linkToExisting,
  lockForExistingLink,
  lockForNewLink,
  type SlackChannelMissing,
  type SlackLinkMade,
  type SlackLinkNotPrivate,
  type SlackLinkNotPublic,
  type SlackLinkTaken,
} from "./slackLinks.ts";
import { lockSlackOf } from "./slackLock.ts";
import {
  lockActor,
  type NotAWorkspaceMember,
  type WorkspaceMember,
  WorkspaceRoleNotAllowed,
} from "./workspaces.ts";

/**
 * Auto-sync's held channels and its list (`slackAutoSync.ts` says the
 * rules): what an owner or admin decides for a Slack channel held because
 * its name is taken in Zeke, and the held and auto-synced channels as the
 * Channels tab shows them. Every operation takes the `WorkspaceMember`;
 * a decision is an owner's or admin's, by the role locked in its write.
 * Lock order: a link's own (`slackLinks.ts`), then the row in
 * `slack_auto_syncs`, last.
 */

/**
 * The held channels and those auto-sync linked (while that link is on),
 * as the Channels tab shows them to `member` (owners and admins only; a
 * private one only to who may see it there), each newest first, at most
 * {@link slackAutoSyncListMax} of each, with the facts they act on
 * (`canLink`, `wouldNewlySee`, `canUndo`: `slackAutoSyncRows.ts`), which
 * only this list carries, and how many held private channels it leaves
 * out (nobody but who is in them may decide them). For each list one
 * statement of ids and one of rows, one count, then one statement of
 * each fact.
 */
export const listSlackAutoSyncChannels = (
  member: WorkspaceMember,
  options: { readonly withBot: boolean },
): Effect.Effect<
  {
    readonly held: ReadonlyArray<SlackChannelRow>;
    readonly synced: ReadonlyArray<SlackChannelRow>;
    /** How many held private channels the list leaves out: the person is not in them in Slack. */
    readonly heldPrivateUnseen: number;
  },
  WorkspaceRoleNotAllowed | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!canManageSlack(member.role)) {
      return yield* new WorkspaceRoleNotAllowed();
    }
    const drizzle = drizzleOf(yield* Database);
    const rowsOf = (state: Extract<SlackAutoSyncState, "held" | "synced">) =>
      Effect.gen(function* () {
        const ids = yield* drizzle
          .select({ id: slackChannels.id })
          .from(slackAutoSyncs)
          .innerJoin(
            slackChannels,
            and(
              eq(slackChannels.workspaceId, slackAutoSyncs.workspaceId),
              eq(slackChannels.slackChannelId, slackAutoSyncs.slackChannelId),
            ),
          )
          .where(
            and(
              eq(slackAutoSyncs.workspaceId, member.workspaceId),
              eq(slackAutoSyncs.state, state),
            ),
          )
          .orderBy(desc(slackAutoSyncs.updatedAt))
          .limit(slackAutoSyncListMax)
          .pipe(Effect.mapError(toDatabaseError));
        const rows = yield* findSlackChannelRows(
          member,
          ids.map((entry) => entry.id),
          options,
        );
        return rows.filter((row) => row.autoSync?.state === state);
      });
    const held = yield* rowsOf("held");
    const synced = yield* rowsOf("synced");
    const [privateHeld] = yield* drizzle
      .select({ count: sql<number>`count(*)::int` })
      .from(slackAutoSyncs)
      .innerJoin(
        slackChannels,
        and(
          eq(slackChannels.workspaceId, slackAutoSyncs.workspaceId),
          eq(slackChannels.slackChannelId, slackAutoSyncs.slackChannelId),
        ),
      )
      .where(
        and(
          eq(slackAutoSyncs.workspaceId, member.workspaceId),
          eq(slackAutoSyncs.state, "held"),
          eq(slackChannels.isPrivate, true),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    const facts = yield* withAutoSyncFacts(member, { held, synced });
    const listedPrivate = held.filter((row) => row.isPrivate).length;
    return {
      ...facts,
      heldPrivateUnseen: Math.max(0, (privateHeld?.count ?? 0) - listedPrivate),
    };
  }).pipe(Effect.withSpan("listSlackAutoSyncChannels"));

/** What an owner or admin decides for a held channel. */
export type HeldSlackChannelAction =
  | {
      readonly kind: "link";
      /** The `key` of the held row's `wouldNewlySee` the person confirmed. */
      readonly confirmNewlySee?: string;
    }
  | { readonly kind: "create"; readonly name: string }
  | { readonly kind: "skip" };

/**
 * Inside a held channel's decision, under the Slack lock: its row is
 * still held ({@link SlackAutoSyncMissing} otherwise), so two decisions
 * at once make one.
 */
const stillHeld = (tx: Transaction, workspaceId: string, slackChannelId: string) =>
  Effect.gen(function* () {
    const [row] = yield* tx
      .select({ state: slackAutoSyncs.state, heldChannelId: slackAutoSyncs.heldChannelId })
      .from(slackAutoSyncs)
      .where(
        and(
          eq(slackAutoSyncs.workspaceId, workspaceId),
          eq(slackAutoSyncs.slackChannelId, slackChannelId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (row?.state !== "held") {
      return yield* new SlackAutoSyncMissing();
    }
    return { heldChannelId: row.heldChannelId };
  });

/** After a held channel's link, last: its row says an owner or admin decided it. */
const markDecided = (
  tx: Transaction,
  input: {
    readonly workspaceId: string;
    readonly slackChannelId: string;
    readonly decidedBy: string;
    readonly made: SlackLinkMade | null;
  },
) =>
  tx
    .update(slackAutoSyncs)
    .set({
      state: input.made === null ? "skipped" : "linked",
      heldReason: null,
      heldChannelId: null,
      linkId: input.made?.linkId ?? null,
      channelId: input.made?.channelId ?? null,
      decidedBy: input.decidedBy,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(slackAutoSyncs.workspaceId, input.workspaceId),
        eq(slackAutoSyncs.slackChannelId, input.slackChannelId),
      ),
    )
    .pipe(Effect.mapError(toDatabaseError), Effect.asVoid);

/**
 * An owner's or admin's decision for the held Slack channel
 * `slackChannelRowId` (the Channels tab's row), which the tab must list
 * for them as held ({@link SlackAutoSyncMissing} otherwise):
 *
 * - `link` ("Link to it"): a link by hand to the Zeke channel it clashed
 *   with when held (`held_channel_id`, a merge by time), only when they
 *   can see that channel ({@link NoChannelAccess}), of the same
 *   visibility both ways
 *   (`existingLinkRefusal` with `sameVisibility`: {@link SlackLinkNotPrivate},
 *   {@link SlackLinkNotPublic}), in no other link ({@link SlackLinkTaken}),
 *   and, for a private Slack channel, with `confirmNewlySee` the key of
 *   who of that channel would newly see its history, read again in the
 *   write ({@link SlackLinkWidensAccess} when it is missing or differs);
 * - `create`: a link by hand to a new channel, under `name` and only that
 *   name ({@link SlackChannelNameNotValid}, {@link ChannelNameInUse}),
 *   with the people a link by hand puts in it;
 * - `skip`: dismissed, never synced by itself.
 *
 * A private Slack channel is linked only by someone in it in Slack, as
 * any link (`slackLinks.ts`). Answers the link made, or `null` for a skip.
 */
export const resolveHeldSlackChannel = (
  member: WorkspaceMember,
  slackChannelRowId: string,
  action: HeldSlackChannelAction,
): Effect.Effect<
  SlackLinkMade | null,
  | NotAWorkspaceMember
  | WorkspaceRoleNotAllowed
  | NoChannelAccess
  | SlackAutoSyncMissing
  | SlackChannelMissing
  | SlackLinkTaken
  | SlackLinkNotPrivate
  | SlackLinkNotPublic
  | SlackLinkWidensAccess
  | SlackChannelNameNotValid
  | ChannelNameInUse
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!canManageSlack(member.role)) {
      return yield* new WorkspaceRoleNotAllowed();
    }
    const row = yield* findSlackChannelRow(member, slackChannelRowId);
    if (row === undefined || row.autoSync?.state !== "held") {
      return yield* new SlackAutoSyncMissing();
    }
    const drizzle = drizzleOf(yield* Database);
    switch (action.kind) {
      case "link": {
        // Only the channel it clashed with when held.
        const [clash] = yield* drizzle
          .select({ channelId: slackAutoSyncs.heldChannelId })
          .from(slackAutoSyncs)
          .innerJoin(
            slackChannels,
            and(
              eq(slackChannels.workspaceId, slackAutoSyncs.workspaceId),
              eq(slackChannels.slackChannelId, slackAutoSyncs.slackChannelId),
            ),
          )
          .where(
            and(
              eq(slackChannels.id, slackChannelRowId),
              eq(slackAutoSyncs.workspaceId, member.workspaceId),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (clash?.channelId === null || clash?.channelId === undefined) {
          return yield* new NoChannelAccess();
        }
        const access = yield* findChannelAccess(member, clash.channelId);
        return yield* inTransaction(drizzle, (tx) =>
          Effect.gen(function* () {
            // The same visibility both ways: a public Slack channel's
            // messages go to a public channel only here.
            const locked = yield* lockForExistingLink(tx, member, access, slackChannelRowId, {
              sameVisibility: true,
            });
            const held = yield* stillHeld(
              tx,
              member.workspaceId,
              locked.slackChannel.slackChannelId,
            );
            if (held.heldChannelId !== access.channelId) {
              return yield* new SlackAutoSyncMissing();
            }
            // A private Slack channel's history newly seen by people of the
            // channel who are not in it in Slack: only as confirmed, read
            // again under the channel's and the Slack lock.
            if (locked.slackChannel.isPrivate) {
              const seeing = yield* newlySeeingOf(tx, {
                channelId: access.channelId,
                slackChannelRowId,
              });
              if (seeing !== undefined && seeing.key !== action.confirmNewlySee) {
                return yield* new SlackLinkWidensAccess({ count: seeing.count });
              }
            }
            const made = yield* linkToExisting(tx, {
              workspaceId: member.workspaceId,
              channelId: access.channelId,
              visibility: locked.visibility,
              slackChannel: locked.slackChannel,
              linkedBy: locked.actorUserId,
            });
            yield* markDecided(tx, {
              workspaceId: member.workspaceId,
              slackChannelId: locked.slackChannel.slackChannelId,
              decidedBy: locked.actorUserId,
              made,
            });
            return made;
          }),
        );
      }
      case "create": {
        const { name } = action;
        if (!isChannelName(name)) {
          return yield* new SlackChannelNameNotValid();
        }
        return yield* inTransaction(drizzle, (tx) =>
          Effect.gen(function* () {
            const locked = yield* lockForNewLink(tx, member, slackChannelRowId);
            yield* stillHeld(tx, member.workspaceId, locked.slackChannel.slackChannelId);
            const made = yield* createLinkedChannel(tx, {
              workspaceId: member.workspaceId,
              slackChannel: locked.slackChannel,
              names: [name],
              createdBy: locked.actorUserId,
              addedUserIds: locked.addedUserIds,
              automatic: false,
            });
            yield* markDecided(tx, {
              workspaceId: member.workspaceId,
              slackChannelId: locked.slackChannel.slackChannelId,
              decidedBy: locked.actorUserId,
              made,
            });
            return made;
          }),
        );
      }
      case "skip":
        break;
    }
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const actor = yield* lockActor(tx, member);
        if (!canManageSlack(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        yield* lockSlackOf(tx, member.workspaceId);
        const [slackChannel] = yield* tx
          .select({ slackChannelId: slackChannels.slackChannelId })
          .from(slackChannels)
          .where(
            and(
              eq(slackChannels.id, slackChannelRowId),
              eq(slackChannels.workspaceId, member.workspaceId),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (slackChannel === undefined) {
          return yield* new SlackAutoSyncMissing();
        }
        yield* stillHeld(tx, member.workspaceId, slackChannel.slackChannelId);
        yield* markDecided(tx, {
          workspaceId: member.workspaceId,
          slackChannelId: slackChannel.slackChannelId,
          decidedBy: actor.userId,
          made: null,
        });
        return null;
      }),
    );
  }).pipe(Effect.withSpan("resolveHeldSlackChannel"));
