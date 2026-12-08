import type { AppBuild } from "@zeke/shared/desktopSignIn";
import { grantsDmSync } from "@zeke/shared/slackDms";
import { grantsSharedChannelBotScopes } from "@zeke/shared/slackSharedChannels";
import { canManageSlack } from "@zeke/shared/workspacePermissions";
import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  isUniqueViolation,
  type Transaction,
  toDatabaseError,
} from "../Database.ts";
import {
  slackAccounts,
  slackAttemptLifetimeMinutes,
  slackDmSyncs,
  slackOAuthAttempts,
  slackPeopleReads,
  slackTokensToRevoke,
  slackWorkspaces,
  users,
  workspaceMembers,
  workspaces,
} from "../schema.ts";
import { connectedSlackUserOf } from "./slackAccountOf.ts";
import { forgetSlackPeopleOf } from "./slackAuthors.ts";
import { lockSlackOf } from "./slackLock.ts";
import { markSlackChannelsPersonReadDue, markSlackChannelsReadDue } from "./slackChannelReads.ts";
import { forgetSlackChannelsOf, forgetSlackMembershipsOf } from "./slackChannels.ts";
import {
  clearAllSlackDmSyncsInTx,
  findSlackDmSyncForMember,
  reconcileSlackDmSyncOnFinishInTx,
  revokeSlackDmSyncsInTx,
  type SlackDmSyncDetails,
  SlackDmSyncNotAllowed,
  stopMemberSlackDmSyncInTx,
} from "./slackDmSync.ts";
import { unlinkAllSlackLinks } from "./slackLinks.ts";
import { endSlackMatchesOf, matchSlackAccountOf } from "./slackPeopleMatches.ts";
import { markSlackPeopleReadDue } from "./slackPeopleReads.ts";
import {
  activeMember,
  lockActor,
  type NotAWorkspaceMember,
  type WorkspaceMember,
  WorkspaceRoleNotAllowed,
  uuidShape,
} from "../workspaces.ts";

/**
 * A Zeke workspace's connection to a Slack workspace, and its members'
 * own Slack accounts (`slack_workspaces`, `slack_accounts`), the attempts
 * that make them (`slack_oauth_attempts`), and the tokens waiting to be
 * revoked at Slack (`slack_tokens_to_revoke`).
 *
 * Connecting takes three steps, each its own operation:
 *
 * 1. {@link startSlackConnectAttempt}: an owner or admin
 *    (`canManageSlack`) starts; the server keeps only the SHA-256 of the
 *    `state` it sends to Slack. A start replaces the member's earlier
 *    attempts that hold no token, and refuses while
 *    {@link maxWaitingSlackAttempts} of theirs wait to finish, so scripted
 *    starts cannot grow the table. An attempt for the person's own account
 *    alone (`purpose` `own`) is any member's, guests included, once the
 *    workspace is connected.
 * 2. {@link spendSlackConnectState}, then {@link holdSlackConnectResult}:
 *    Slack sends the browser back with that state. The state is spent at
 *    once, whatever happens next, and what Slack gave (the token encrypted
 *    by the server) is held on the attempt with the hash of a new finish
 *    code. Nothing is connected yet: the browser proves nothing about who
 *    is asking.
 * 3. {@link findSlackConnectFinish}, then {@link finishSlackConnect}: the
 *    starter's own app sends the finish code with its session. Only the
 *    attempt's own person, still an owner or admin of its workspace, may
 *    finish, and only an attempt nothing ended (a disconnect, Slack's
 *    revocation or uninstall end the attempts holding a token, so a
 *    revoked token never finishes); then the workspace and the person's
 *    own account are connected, and the attempt keeps no token. An `own`
 *    attempt is finished by its person while still a member, only while
 *    the workspace is connected and only with an account of the connected
 *    Slack workspace; it connects only their account.
 *
 * Each one-time value works for `slackAttemptLifetimeMinutes` from its
 * own start, and only once.
 *
 * Exceptions to design decision 1 (an operation on a workspace's data
 * takes a `WorkspaceMember`), each acting only on our own rows:
 *
 * - {@link spendSlackConnectState} and {@link holdSlackConnectResult} start
 *   from the state, which is the capability (as an invite code is), and
 *   touch only that attempt; {@link queueSlackTokenRevoke} queues the token
 *   Slack gave for that attempt when the callback keeps none.
 * - {@link findSlackConnectFinish} is keyed by the finish code's hash and
 *   the session's user id, and answers only the attempt's workspace id, so
 *   the server can check membership with `findWorkspaceMember` before
 *   {@link finishSlackConnect}, which takes the `WorkspaceMember`.
 * - {@link markSlackTokensRevoked} and {@link markSlackAppUninstalled} act
 *   for Slack's signed events: the Slack ids in an event are only lookup
 *   keys, they touch only rows of the workspace whose connected row has
 *   that Slack team (and attempts holding a token of that team), and they
 *   answer ids only.
 * - {@link markSlackAccountDead} acts for Slack's answer to a call made
 *   with one account's token (or that token failing to decrypt), matched
 *   by the row's own token IV, so a token replaced meanwhile is left
 *   alone; {@link markSlackBotDead} does the same for the workspace's bot
 *   token, and {@link findSlackBotToken} reads it for a call that acts for
 *   nobody.
 * - {@link sweepSlackConnectAttempts}, {@link claimSlackTokensToRevoke} and
 *   {@link settleSlackTokenRevoke} act for nobody, on expired attempts and
 *   on the revocation queue.
 *
 * Lock order, extending the one beside `lockMemberRows`, kept by every
 * Slack write (here, in `slackPeople.ts`, `slackPeopleReads.ts`,
 * `slackChannels.ts`, `slackChannelReads.ts`, `slackLinks.ts`,
 * `historyBand.ts`, `slackMessages.ts`, `slackAuthors.ts`,
 * `slackHistory.ts`, `slackOutbound.ts`, `slackFiles.ts`,
 * `slackReadMarks.ts`, `slackAutoSync.ts`, `slackPeopleMatches.ts`,
 * `slackDmLinks.ts`, `slackDmPromotion.ts`, `slackDmMerge.ts` and
 * `slackChannelRemoval.ts`):
 *
 * 1. member rows (`lockMemberRows`): the actor's (`lockActor`), plus
 *    for an admin's choice of a member in the People tab
 *    (`matchSlackPerson`) the chosen member's, in the same statement, in
 *    user id order, so a removal of that member cannot slip between the
 *    check and the match;
 * 2. a channel row (`lockChannel`): a link to an existing channel, and
 *    a write from a Slack event into its linked channel (a link to a new
 *    channel creates its row, which nobody else waits for); a DM
 *    promotion that merges into the Zeke DM of the same people
 *    (`slackDmMerge.ts`) takes both conversations' rows, in `id` order;
 * 3. the workspace's Slack lock ({@link lockSlackOf} in `slackLock.ts`,
 *    an advisory lock);
 * 4. `slack_oauth_attempts` rows, in `id` order;
 * 5. the workspace's `slack_workspaces` row (a link holds it shared);
 * 6. `slack_accounts` rows;
 * 7. the workspace's `slack_people_reads` row;
 * 8. `slack_people` rows;
 * 9. the workspace's `slack_channel_reads` row, then its
 *    `slack_channel_person_reads` rows;
 * 10. `slack_channels` rows;
 * 11. `slack_channel_departures` rows, then `slack_channel_members` rows;
 * 11b. `slack_dm_syncs` rows;
 * 12. `slack_links` rows, then `slack_dm_sync_links` rows (whose `link_id`
 *     references `slack_links.id`, and every writer holds the Slack lock);
 * 12b. `slack_shared_invites` rows (whose `link_id` references `slack_links.id`,
 *     under the Slack lock);
 * 13. `slack_history_copies` rows (a link's history copies);
 * 14. the revocation queue's rows;
 * 15. `slack_messages` rows (the map of a linked channel's messages);
 * 15b. `slack_outbound` rows (what Zeke writes to Slack as a member,
 *     `slackOutbound.ts`): a Zeke write inserts its job last, after its
 *     message, a new row nobody waits for; the consumer's writes take the
 *     channel row (2), the map (15), the job, then stamp the message (16);
 * 15c. `slack_files` rows (a Slack message's files, `slackFiles.ts`):
 *     written with their message in its own transaction, new rows nobody
 *     waits for; the file copy's finish and settle take the channel row
 *     (2), the `slack_files` row, then the `message_files` row and the
 *     message (16);
 * 16. that channel's `messages`, `message_reactions` and `slack_reactions`
 *     rows (whose "channel lock" is the channel row of step 2);
 * 17. `slack_history_holds` rows, then the `slack_inbox` rows they name
 *     (live events held for a history copy).
 * 18. `slack_read_marks` rows (`slackReadMarks.ts`): a claim takes the
 *     person's `channel_members` row (key share) first, then its row, the
 *     order in which leaving the channel deletes it; no other Slack step
 *     is taken in the same transaction.
 * 19. `slack_auto_syncs` rows (`slackAutoSync.ts`): every writer
 *     holds the Slack lock (a channel event's `joined` note, a link
 *     auto-sync makes, an admin's decision, an Undo), so their order among
 *     themselves is the lock's. An Undo takes the member rows, the
 *     channel row, the Slack lock, the link, its copies, the channel's
 *     files and people, then its row here; a removal's later steps take
 *     the channel row alone, then delete its messages and the channel.
 * 20. `slack_dm_merges` rows (`slackDmMerge.ts`), last: a merge writes its
 *     row after the new link's copy; settling one takes the member rows of
 *     everyone the merged conversation lists, both channel rows, the Slack
 *     lock, the links, then its row here.
 *
 * A write skips the steps it does not need and never goes back to an
 * earlier one. The channel writes that touch many of these, in that
 * order: a channel event (`applySlackChannelEvent` decides first, then
 * writes the read's row, the person reads, the channels, departures and
 * memberships, the links); a channel id that changes (`mergeChannelIds`,
 * inside that event: the channel rows, then the departures moved, the
 * memberships, the links, then the map and the history holds moved; the
 * id update or delete cascades into
 * memberships and links ahead of the departures, which cannot deadlock:
 * every writer of departures or channel rows holds the Slack lock, and
 * the writes without it, an account ending, touch neither and take
 * memberships before links, as the cascade does, whose order is the
 * order the foreign keys were created: `mergeChannelIds` says more);
 * the end of a read (`endSlackChannelsRead`: the
 * read's row, the channel rows, the departures, the memberships); and a
 * connection to another Slack workspace (`forgetSlackChannelsOf`: the
 * read's row, the person reads, the departures, the memberships, then the
 * links turned off; the old workspace's channel rows stay, unseen, with
 * their messages' map rows, so none is locked or deleted). Every write that ends accounts deletes their membership
 * rows after them and before the links (`forgetSlackMembershipsOf`),
 * with the Slack lock or without it.
 *
 * No channel write (a send, a rename, a leave) takes the Slack lock or a
 * Slack row, so a link may hold a channel row while it waits for the
 * Slack lock. The Slack lock is there because the first connection has no
 * `slack_workspaces` row to lock: two admins finishing at once for two
 * Slack workspaces would each find none, and the second would take the
 * workspace over. Every write of steps 9 to 11 holds it, except
 * `forgetSlackMembershipsOf`, which only deletes (a page saved later puts
 * nobody back: it writes memberships only of a connected account, whose
 * row it holds for share). The
 * lease's one-statement steps (claim, pause, release, the sweep's due
 * reads) take a read's row alone. A write that makes someone
 * with no active row active (an end date extended, a lapsed guest's new
 * role, an invite accepted) ends their `slack_people` matches after their
 * member row, skipping the Slack lock, as a removal does
 * (`endSlackMatchesOf`). The events and
 * {@link markSlackAccountDead} skip the member row and the Slack lock
 * (the channel events, `applySlackChannelEvent`, take the Slack lock
 * without a member row). A member's leaving or removal
 * ({@link takeSlackTokensOf}) holds member rows, then takes the
 * workspace's Slack lock (`lockSlackOf`) before touching any Slack row, so
 * leaving/removal serializes cleanly with every Slack write (including
 * shared DM link ownership in `slack_dm_sync_links`). It still takes the
 * attempts before the account, in `id` order, so lockless event/sweep
 * writers that skip the Slack lock never wait in a circle with it. The
 * revocation queue's rows are only inserted by
 * those writes, which no other write waits on, and locked by the claims
 * alone, which skip locked rows.
 *
 * Slack's messages (`slackMessages.ts`) take no member row and never the
 * Slack lock: a write from a Slack event locks the channel row (2), then
 * for a new message or a reaction the author's `slack_people` row for
 * share (8, so a match change and that write never pass each other: the
 * author rewrite of `slackAuthors.ts` finds the row), then its Slack
 * channel's `slack_channels` row for share (10: an archive, a delete or
 * a `gone` read committed meanwhile is seen, a later one waits; and the
 * map's foreign key to that row, which a new map row checks with a key
 * share lock, then takes nothing the order has passed, where a
 * `channel_id_changed` that holds the row and updates the link would
 * otherwise wait on the link this write holds), then updates its link row
 * (12), then reads and writes the map (15) and the channel's messages
 * and reactions (16), as a send does after its member row. The
 * author rewrite locks one channel row per batch (2) and clears a
 * person's flag in its own transaction (3, 8). A write of a Slack person for an event (an app, a person read with
 * `users.info`) is its own transaction (3, 8) before it, holding no
 * channel row. The rewrite of a person's messages after their match
 * changed (`slackAuthors.ts`) locks one channel row at a time, then that
 * channel's messages and reactions (2, 16), and clears the person's flag
 * in a transaction of its own (3, 8).
 *
 * Slack's history (`historyBand.ts`, `slackHistory.ts`) holds the channel
 * row as an event's write does and never takes the Slack lock or a member
 * row after it. A link reserves the copy's band inside its own
 * transaction, after the link row: the pair's stopped copies (13,
 * `resumeSlackHistoryCopies`), the new copy row (13), then the band's
 * hidden row and the read positions (16). A copy's step, its start and an
 * event held for it lock the channel row for update, then (a step) its
 * authors' and reactors' `slack_people` rows for share in `id` order, the Slack
 * channel's row for share and the link row (`lockLinkedWithAuthors`, 2,
 * 8, 10 and 12), then the copy row (13), then
 * the map (15) and the channel's messages and reactions (16), then the
 * holds and their inbox rows (17); a step that finds the link turned off
 * or its Slack channel closed (read without a lock) ends the copy row
 * instead (13). Every write that turns a link off (an unlink, a
 * disconnect, `now-private`, another link taking the Slack channel, a
 * connection to another Slack workspace) fails its copies after the link
 * rows (12, 13; `stopSlackHistoryCopies`). {@link failSlackHistoryCopy}
 * locks one copy row alone.
 * Otherwise the inbox (`slack_inbox`) and the pauses (`slack_pauses`) are
 * written one statement at a time, never inside another write: a
 * consumer settling its row holds nothing else, so it never waits in a
 * circle with a step.
 *
 * Revoking. Every path that drops a token moves it to
 * `slack_tokens_to_revoke` in its own transaction, encrypted as it was:
 * a disconnect's ({@link disconnectSlackWorkspace}), a member's own
 * account's ({@link disconnectOwnSlackAccount}), a refused finish's
 * ({@link endSlackConnectAttempt}), a finish replacing another Slack
 * user's token ({@link finishSlackConnect}), an expired attempt's (the
 * sweep), a member's who leaves or is removed ({@link takeSlackTokensOf},
 * in `members.ts`), an account's whose token no longer decrypts
 * ({@link markSlackAccountDead}, kept so the old key, put back, can still
 * revoke it), and the callback's ({@link queueSlackTokenRevoke}).
 *
 * The Zeke Sync bot's token (`SLACK_BOT=on`) lives on the workspace's row
 * (step 5), encrypted for the workspace and the Slack team, and is queued
 * as kind `bot` the same way: by a disconnect, an uninstall, the last user
 * token going (Slack's or a dead one), a finish that brings another bot
 * user or another team ({@link finishSlackConnect}), a token that no
 * longer works ({@link markSlackBotDead}), and whatever ends an attempt
 * holding one (it is held beside the person's token, and leaves with it).
 * Slack's `tokens_revoked` naming the bot user ends the bot alone, dead,
 * and the workspace stays connected. The same bot user approved again is
 * the same grant, replaced in place with nothing queued, and the claim
 * forgets a queued bot token while that bot user is ready on a connected
 * row of its team (or held by an attempt waiting to finish).
 *
 * The server then revokes each at Slack apart from the others, and the
 * hourly sweep tries again what is left ({@link claimSlackTokensToRevoke}).
 * Slack adds the new scopes to the grant the person already gave
 * (https://docs.slack.dev/authentication/installing-with-oauth#appending_scopes),
 * so a token may be the same grant as one still in use, and revoking it
 * could end that one. So connecting again as the same Slack user replaces
 * the person's token in place and queues nothing, and a claim forgets,
 * without calling Slack, a token whose Slack user of that team is live at
 * that moment: connected in any workspace, or held by an attempt whose
 * finish code still works. Whatever holds it then queues its own token
 * when it lets go (an expired attempt's goes with the sweep). One window
 * is left, accepted: a token claimed, then its Slack user connecting
 * again while `auth.revoke` is out, gets the same grant back and so a
 * token the revoke ends; it heals through the next call with it
 * (`Slack.withAccountToken`, {@link markSlackAccountDead}), and the card
 * then asks to connect again.
 */

/** A token as the server encrypted it (`slackTokens.ts` in `apps/server`). */
export interface EncryptedSlackToken {
  readonly ciphertext: Uint8Array;
  readonly iv: Uint8Array;
  readonly keyVersion: number;
}

/** The columns of a stored token, as one value, or `undefined` when a row holds none. */
const tokenOf = (row: {
  readonly ciphertext: Uint8Array | null;
  readonly iv: Uint8Array | null;
  readonly keyVersion: number | null;
}): EncryptedSlackToken | undefined =>
  row.ciphertext === null || row.iv === null || row.keyVersion === null
    ? undefined
    : { ciphertext: row.ciphertext, iv: row.iv, keyVersion: row.keyVersion };

/** A row's token columns, emptied. */
const noToken = { tokenCiphertext: null, tokenIv: null, tokenKeyVersion: null };

/** An attempt's bot columns, emptied. */
const noAttemptBot = {
  botTokenCiphertext: null,
  botTokenIv: null,
  botTokenKeyVersion: null,
  botUserId: null,
  botId: null,
  appId: null,
  botScopes: null,
};

/** An attempt's token columns, the bot's with them, emptied. */
const noAttemptToken = { ...noToken, ...noAttemptBot };

/** What a workspace's bot keeps once its token went: no token, and when. */
const botRevoked = {
  botState: "revoked" as const,
  botRevokedAt: sql`now()`,
  botTokenCiphertext: null,
  botTokenIv: null,
  botTokenKeyVersion: null,
};

/** What a row holding a token answers when it lets go of it, for the queue. */
const releasedColumns = (table: typeof slackAccounts | typeof slackOAuthAttempts) => ({
  workspaceId: table.workspaceId,
  userId: table.userId,
  slackTeamId: table.slackTeamId,
  slackUserId: table.slackUserId,
  ciphertext: table.tokenCiphertext,
  iv: table.tokenIv,
  keyVersion: table.tokenKeyVersion,
});

/** What an attempt answers when it lets go of its tokens: {@link releasedColumns} and the bot's. */
const attemptReleasedColumns = {
  ...releasedColumns(slackOAuthAttempts),
  botCiphertext: slackOAuthAttempts.botTokenCiphertext,
  botIv: slackOAuthAttempts.botTokenIv,
  botKeyVersion: slackOAuthAttempts.botTokenKeyVersion,
  botUserId: slackOAuthAttempts.botUserId,
};

/** The Slack users of rows {@link releasedColumns} read, for their memberships. */
const slackUserIdsOf = (rows: ReadonlyArray<{ readonly slackUserId: string | null }>) =>
  rows.flatMap((row) => (row.slackUserId === null ? [] : [row.slackUserId]));

/** A token leaving our rows, with whose it is: what the revocation queue keeps. */
export interface SlackTokenToRevoke {
  /**
   * A person's token (the default), or the Zeke Sync bot's: encrypted for
   * the workspace and the Slack team, with an empty `userId` and the bot's
   * Slack user as `slackUserId`.
   */
  readonly kind?: "user" | "bot";
  /** The row it was encrypted for: a person's encryption names both ids. */
  readonly workspaceId: string;
  readonly userId: string;
  /** `null` only for an install on a whole Enterprise organisation; a bot's always has it. */
  readonly slackTeamId: string | null;
  readonly slackUserId: string;
  readonly token: EncryptedSlackToken;
}

/** A workspace's bot token leaving our rows, for the queue. */
const botToRevoke = (bot: {
  readonly workspaceId: string;
  readonly slackTeamId: string;
  readonly botUserId: string;
  readonly token: EncryptedSlackToken;
}): SlackTokenToRevoke => ({
  kind: "bot",
  workspaceId: bot.workspaceId,
  userId: "",
  slackTeamId: bot.slackTeamId,
  slackUserId: bot.botUserId,
  token: bot.token,
});

/**
 * A row letting go of its token, as {@link releasedColumns} reads it (an
 * attempt's bot token too, as {@link attemptReleasedColumns} reads it).
 */
interface ReleasedRow {
  readonly workspaceId: string;
  readonly userId: string;
  readonly slackTeamId: string | null;
  readonly slackUserId: string | null;
  readonly ciphertext: Uint8Array | null;
  readonly iv: Uint8Array | null;
  readonly keyVersion: number | null;
  readonly botCiphertext?: Uint8Array | null;
  readonly botIv?: Uint8Array | null;
  readonly botKeyVersion?: number | null;
  readonly botUserId?: string | null;
}

/** The tokens `released` rows let go of, for the queue: each person's, and an attempt's bot's. */
const releasedEntries = (released: ReadonlyArray<ReleasedRow>): ReadonlyArray<SlackTokenToRevoke> =>
  released.flatMap((row): ReadonlyArray<SlackTokenToRevoke> => {
    const token = tokenOf(row);
    const bot = tokenOf({
      ciphertext: row.botCiphertext ?? null,
      iv: row.botIv ?? null,
      keyVersion: row.botKeyVersion ?? null,
    });
    return [
      ...(token === undefined || row.slackUserId === null
        ? []
        : [
            {
              workspaceId: row.workspaceId,
              userId: row.userId,
              slackTeamId: row.slackTeamId,
              slackUserId: row.slackUserId,
              token,
            },
          ]),
      ...(bot === undefined ||
      row.slackTeamId === null ||
      row.botUserId === undefined ||
      row.botUserId === null
        ? []
        : [
            botToRevoke({
              workspaceId: row.workspaceId,
              slackTeamId: row.slackTeamId,
              botUserId: row.botUserId,
              token: bot,
            }),
          ]),
    ];
  });

/**
 * Moves the tokens of `released` rows (as {@link releasedColumns} reads
 * them) to the revocation queue, inside the transaction that dropped
 * them, with `more` (a workspace's bot token), and answers the queued
 * rows' ids. Rows that held no token are skipped; none at all costs no
 * statement.
 */
const queueReleased = (
  tx: Transaction,
  released: ReadonlyArray<ReleasedRow>,
  more: ReadonlyArray<SlackTokenToRevoke> = [],
): Effect.Effect<ReadonlyArray<string>, DatabaseError> =>
  insertToRevoke(tx, [...releasedEntries(released), ...more]);

const insertToRevoke = (
  tx: Transaction,
  entries: ReadonlyArray<SlackTokenToRevoke>,
): Effect.Effect<ReadonlyArray<string>, DatabaseError> =>
  entries.length === 0
    ? Effect.succeed([])
    : tx
        .insert(slackTokensToRevoke)
        .values(
          entries.map((entry) => ({
            kind: entry.kind ?? "user",
            workspaceId: entry.workspaceId,
            userId: entry.userId,
            slackTeamId: entry.slackTeamId,
            slackUserId: entry.slackUserId,
            tokenCiphertext: entry.token.ciphertext,
            tokenIv: entry.token.iv,
            tokenKeyVersion: entry.token.keyVersion,
          })),
        )
        .returning({ id: slackTokensToRevoke.id })
        .pipe(
          Effect.mapError(toDatabaseError),
          Effect.map((rows) => rows.map((row) => row.id)),
        );

/**
 * The ids of the attempts matching `condition`, locked in `id` order (the
 * lock order in the header), for an `in` of a write. The condition is
 * checked again on each row as it is locked.
 */
const attemptsLockedInOrder = (tx: Transaction, condition: SQL | undefined) =>
  tx
    .select({ id: slackOAuthAttempts.id })
    .from(slackOAuthAttempts)
    .where(condition)
    .orderBy(asc(slackOAuthAttempts.id))
    .for("update");

/** Whether an attempt still holds a token: approved at Slack, not finished or ended. */
const holdsToken = isNotNull(slackOAuthAttempts.tokenCiphertext);

/**
 * Ends the attempts matching `condition` that hold a token, as a refused
 * finish does: their finish codes stop working and their tokens leave.
 * Answers what they held, for {@link queueReleased} or to be dropped. Two
 * statements, since an `update ... returning` answers the emptied columns:
 * the rows are read as they are locked, in `id` order, then emptied by id.
 */
const endHoldingAttempts = (tx: Transaction, condition: SQL | undefined) =>
  Effect.gen(function* () {
    const held = yield* tx
      .select({ id: slackOAuthAttempts.id, ...attemptReleasedColumns })
      .from(slackOAuthAttempts)
      .where(and(condition, holdsToken))
      .orderBy(asc(slackOAuthAttempts.id))
      .for("update")
      .pipe(Effect.mapError(toDatabaseError));
    if (held.length === 0) {
      return [];
    }
    yield* tx
      .update(slackOAuthAttempts)
      .set({ finishedAt: sql`now()`, ...noAttemptToken })
      .where(
        inArray(
          slackOAuthAttempts.id,
          held.map((row) => row.id),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    return held;
  });

/**
 * The workspace's bot token, while ready, leaving its row (step 5, which
 * the caller holds or takes here): the row's bot turns `revoked` and the
 * token is answered for the queue (none when the bot was not ready, or,
 * with `tokenIv`, holds another token). A disconnect, an uninstall, the
 * last user token going and a dead bot token ({@link markSlackBotDead})
 * take it; `bot_user_id` and the rest stay, as a record.
 */
const releaseBotOf = (
  tx: Transaction,
  workspaceId: string,
  tokenIv?: Uint8Array,
): Effect.Effect<ReadonlyArray<SlackTokenToRevoke>, DatabaseError> =>
  Effect.gen(function* () {
    const ready = and(
      eq(slackWorkspaces.workspaceId, workspaceId),
      eq(slackWorkspaces.botState, "ready"),
      tokenIv === undefined ? undefined : eq(slackWorkspaces.botTokenIv, tokenIv),
    );
    const [held] = yield* tx
      .select({
        slackTeamId: slackWorkspaces.slackTeamId,
        botUserId: slackWorkspaces.botUserId,
        ciphertext: slackWorkspaces.botTokenCiphertext,
        iv: slackWorkspaces.botTokenIv,
        keyVersion: slackWorkspaces.botTokenKeyVersion,
      })
      .from(slackWorkspaces)
      .where(ready)
      .for("update")
      .pipe(Effect.mapError(toDatabaseError));
    if (held === undefined) {
      return [];
    }
    yield* tx
      .update(slackWorkspaces)
      .set(botRevoked)
      .where(ready)
      .pipe(Effect.mapError(toDatabaseError));
    const token = tokenOf(held);
    return token === undefined || held.botUserId === null
      ? []
      : [
          botToRevoke({
            workspaceId,
            slackTeamId: held.slackTeamId,
            botUserId: held.botUserId,
            token,
          }),
        ];
  });

/** A workspace's Slack connection as one member sees it. */
export interface SlackConnectionDetails {
  readonly workspace: {
    readonly teamName: string;
    readonly status: "connected" | "disconnected";
    readonly connectedByName: string | null;
    readonly connectedAt: Date;
    readonly disconnectedBy: "admin" | "slack" | null;
    /** The Zeke Sync bot: never approved, ready, or its token gone. */
    readonly botState: "none" | "ready" | "revoked";
    /** Who approved the bot last, while ready; `null` otherwise or once that user is deleted. */
    readonly botApprovedByName: string | null;
    /** Whether the workspace allows members to sync their Slack DMs (`allow_dm_sync`). */
    readonly allowDmSync: boolean;
    /** Whether the workspace has Slack Connect shared channels enabled (`allow_shared_channels`). */
    readonly allowSharedChannels: boolean;
    /** Whether the ready Zeke Sync bot holds all required Slack Connect bot scopes. */
    readonly hasSharedChannelScopes: boolean;
  } | null;
  readonly account: {
    readonly status: "connected" | "revoked";
    /** Why a revoked account stopped working; `null` while connected. */
    readonly revokedReason: "slack" | "unreadable" | null;
    readonly connectedAt: Date;
    /** The scopes the person granted, as Slack listed them. */
    readonly scopes: string;
    /** Slack answered `missing_scope` to a read mark with it (`slackReadMarks.ts`). */
    readonly readMarksRefused: boolean;
  } | null;
  /** This member's own Slack DM sync state (`null` while workspace is not connected). */
  readonly dmSync: SlackDmSyncDetails | null;
}

/** The finish code is unknown, used, expired, ended, or another person's. One error for all. */
export class SlackFinishNotFound extends Schema.TaggedError<
  SlackFinishNotFound,
  { readonly brand: unique symbol }
>()("SlackFinishNotFound", {}) {}

/** That Slack workspace is connected to another Zeke workspace. */
export class SlackTeamInUse extends Schema.TaggedError<
  SlackTeamInUse,
  { readonly brand: unique symbol }
>()("SlackTeamInUse", {}) {}

/** This Zeke workspace is connected to another Slack workspace. */
export class SlackWorkspaceOnOtherTeam extends Schema.TaggedError<
  SlackWorkspaceOnOtherTeam,
  { readonly brand: unique symbol }
>()("SlackWorkspaceOnOtherTeam", {}) {}

/** The workspace is not connected to Slack (an `own` attempt needs it). */
export class SlackNotConnectedHere extends Schema.TaggedError<
  SlackNotConnectedHere,
  { readonly brand: unique symbol }
>()("SlackNotConnectedHere", {}) {}

/** That Slack account is of another Slack workspace than the one connected here. */
export class SlackAccountOnOtherTeam extends Schema.TaggedError<
  SlackAccountOnOtherTeam,
  { readonly brand: unique symbol }
>()("SlackAccountOnOtherTeam", {}) {}

/** That Slack account is connected for another member of this workspace. */
export class SlackAccountInUse extends Schema.TaggedError<
  SlackAccountInUse,
  { readonly brand: unique symbol }
>()("SlackAccountInUse", {}) {}

/** The member already has {@link maxWaitingSlackAttempts} attempts waiting to finish. */
export class SlackAttemptsWaiting extends Schema.TaggedError<
  SlackAttemptsWaiting,
  { readonly brand: unique symbol }
>()("SlackAttemptsWaiting", {}) {}

/**
 * The most attempts approved at Slack and not finished one member may have
 * at once; a start beyond it is refused until one finishes or expires.
 */
export const maxWaitingSlackAttempts = 5;

/** The workspace's Slack connection and the member's own account, as they see them. */
export const findSlackConnection = (
  member: WorkspaceMember,
): Effect.Effect<SlackConnectionDetails, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [workspace] = yield* drizzle
      .select({
        slackTeamId: slackWorkspaces.slackTeamId,
        teamName: slackWorkspaces.slackTeamName,
        status: slackWorkspaces.status,
        connectedByName: users.name,
        connectedAt: slackWorkspaces.connectedAt,
        disconnectedBy: slackWorkspaces.disconnectReason,
        botState: slackWorkspaces.botState,
        botScopes: slackWorkspaces.botScopes,
        // By the user's primary key, only while ready.
        botApprovedByName: sql<
          string | null
        >`(select approver.name from ${users} as approver where approver.id = ${slackWorkspaces.botApprovedBy} and ${slackWorkspaces.botState} = 'ready')`,
        allowDmSync: slackWorkspaces.allowDmSync,
        allowSharedChannels: slackWorkspaces.allowSharedChannels,
      })
      .from(slackWorkspaces)
      .leftJoin(users, eq(users.id, slackWorkspaces.connectedBy))
      .where(eq(slackWorkspaces.workspaceId, member.workspaceId))
      .pipe(Effect.mapError(toDatabaseError));
    const [account] = yield* drizzle
      .select({
        slackTeamId: slackAccounts.slackTeamId,
        status: slackAccounts.status,
        revokedReason: slackAccounts.revokedReason,
        connectedAt: slackAccounts.connectedAt,
        scopes: slackAccounts.scopes,
        readMarksRefusedAt: slackAccounts.readMarksRefusedAt,
      })
      .from(slackAccounts)
      .where(
        and(
          eq(slackAccounts.workspaceId, member.workspaceId),
          eq(slackAccounts.userId, member.userId),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    const hasDmScopes =
      workspace?.status === "connected" &&
      account?.status === "connected" &&
      account.slackTeamId === workspace.slackTeamId &&
      grantsDmSync(account.scopes);
    const dmSync =
      workspace?.status === "connected"
        ? yield* findSlackDmSyncForMember(drizzle, member, hasDmScopes)
        : null;
    return {
      workspace:
        workspace === undefined
          ? null
          : {
              teamName: workspace.teamName,
              status: workspace.status,
              connectedByName: workspace.connectedByName,
              connectedAt: workspace.connectedAt,
              disconnectedBy: workspace.disconnectedBy,
              botState: workspace.botState,
              botApprovedByName: workspace.botApprovedByName,
              allowDmSync: workspace.allowDmSync,
              allowSharedChannels: workspace.allowSharedChannels,
              hasSharedChannelScopes:
                workspace.botState === "ready" &&
                workspace.botScopes !== null &&
                grantsSharedChannelBotScopes(workspace.botScopes),
            },
      account:
        account === undefined
          ? null
          : {
              status: account.status,
              // Read only while revoked (see the column); null reads as Slack's.
              revokedReason:
                account.status === "revoked" ? (account.revokedReason ?? "slack") : null,
              connectedAt: account.connectedAt,
              scopes: account.scopes,
              readMarksRefused: account.readMarksRefusedAt !== null,
            },
      dmSync,
    };
  }).pipe(Effect.withSpan("findSlackConnection"));

/**
 * The member's own Slack token in their workspace, while their account is
 * connected, with the row's Slack ids; `undefined` otherwise. For a call
 * to Slack as that person: its answer goes to {@link markSlackAccountDead}
 * when the token turns out dead.
 */
export const findSlackAccountToken = (
  member: WorkspaceMember,
): Effect.Effect<
  | {
      readonly slackTeamId: string;
      readonly slackUserId: string;
      /** The scopes the person granted, Slack's comma-separated list. */
      readonly scopes: string;
      readonly token: EncryptedSlackToken;
    }
  | undefined,
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({
        slackTeamId: slackAccounts.slackTeamId,
        slackUserId: slackAccounts.slackUserId,
        scopes: slackAccounts.scopes,
        ciphertext: slackAccounts.tokenCiphertext,
        iv: slackAccounts.tokenIv,
        keyVersion: slackAccounts.tokenKeyVersion,
      })
      .from(slackAccounts)
      .where(
        and(
          eq(slackAccounts.workspaceId, member.workspaceId),
          eq(slackAccounts.userId, member.userId),
          eq(slackAccounts.status, "connected"),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    const token = row === undefined ? undefined : tokenOf(row);
    return row === undefined || token === undefined
      ? undefined
      : { slackTeamId: row.slackTeamId, slackUserId: row.slackUserId, scopes: row.scopes, token };
  }).pipe(Effect.withSpan("findSlackAccountToken"));

/**
 * For an import of the workspace's custom emoji: whether the member's
 * workspace is connected to Slack, and the member's own connected account
 * with the scopes it was granted (`emoji:read` is optional) and its token.
 * By the primary keys.
 */
export const findSlackEmojiReader = (
  member: WorkspaceMember,
): Effect.Effect<
  {
    readonly workspaceConnected: boolean;
    readonly account: { readonly scopes: string; readonly token: EncryptedSlackToken } | undefined;
  },
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [workspace] = yield* drizzle
      .select({ slackTeamId: slackWorkspaces.slackTeamId })
      .from(slackWorkspaces)
      .where(
        and(
          eq(slackWorkspaces.workspaceId, member.workspaceId),
          eq(slackWorkspaces.status, "connected"),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (workspace === undefined) {
      return { workspaceConnected: false, account: undefined };
    }
    const account = yield* findSlackAccountToken(member);
    return {
      workspaceConnected: true,
      account:
        account === undefined || account.slackTeamId !== workspace.slackTeamId
          ? undefined
          : { scopes: account.scopes, token: account.token },
    };
  }).pipe(Effect.withSpan("findSlackEmojiReader"));

/**
 * The workspace's Zeke Sync bot token, while the workspace is connected
 * and its bot ready, with the Slack team and the bot's Slack user;
 * `undefined` otherwise. For a call to Slack as the bot, which acts for
 * nobody: its answer goes to {@link markSlackBotDead} when the token turns
 * out dead. By the primary key.
 */
export const findSlackBotToken = (
  workspaceId: string,
): Effect.Effect<
  | {
      readonly slackTeamId: string;
      readonly botUserId: string;
      readonly token: EncryptedSlackToken;
    }
  | undefined,
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!uuidShape.test(workspaceId)) {
      return undefined;
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({
        slackTeamId: slackWorkspaces.slackTeamId,
        botUserId: slackWorkspaces.botUserId,
        ciphertext: slackWorkspaces.botTokenCiphertext,
        iv: slackWorkspaces.botTokenIv,
        keyVersion: slackWorkspaces.botTokenKeyVersion,
      })
      .from(slackWorkspaces)
      .where(
        and(
          eq(slackWorkspaces.workspaceId, workspaceId),
          eq(slackWorkspaces.status, "connected"),
          eq(slackWorkspaces.botState, "ready"),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    const token = row === undefined ? undefined : tokenOf(row);
    return row === undefined || token === undefined || row.botUserId === null
      ? undefined
      : { slackTeamId: row.slackTeamId, botUserId: row.botUserId, token };
  }).pipe(Effect.withSpan("findSlackBotToken"));

/**
 * The ready bot token of the Zeke workspace connected to Slack team
 * `teamId`, if any, with that workspace's id (it was encrypted for it):
 * for the callback to leave alone a bot token it cannot queue that is the
 * very token held there, as the queue's claim spares a ready bot of the
 * team. By the connected team's unique index.
 */
export const findReadySlackBotOfTeam = (
  teamId: string,
): Effect.Effect<
  { readonly workspaceId: string; readonly token: EncryptedSlackToken } | undefined,
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (teamId.includes("\u0000")) {
      return undefined;
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({
        workspaceId: slackWorkspaces.workspaceId,
        ciphertext: slackWorkspaces.botTokenCiphertext,
        iv: slackWorkspaces.botTokenIv,
        keyVersion: slackWorkspaces.botTokenKeyVersion,
      })
      .from(slackWorkspaces)
      .where(
        and(
          eq(slackWorkspaces.slackTeamId, teamId),
          eq(slackWorkspaces.status, "connected"),
          eq(slackWorkspaces.botState, "ready"),
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
    const token = row === undefined ? undefined : tokenOf(row);
    return row === undefined || token === undefined
      ? undefined
      : { workspaceId: row.workspaceId, token };
  }).pipe(Effect.withSpan("findReadySlackBotOfTeam"));

/**
 * Starts connecting: records an attempt with the hash of the `state` the
 * server sends to Slack. `workspace`: only an owner or admin
 * (`canManageSlack`), by the role locked now. `own`: any member, only
 * while the workspace is connected ({@link SlackNotConnectedHere}
 * otherwise). The member's earlier attempts that hold no token (not
 * spent, refused at the callback, or finished) are deleted: nothing more
 * can come of them. Fails with {@link SlackAttemptsWaiting} while
 * {@link maxWaitingSlackAttempts} of theirs hold a token and can still
 * finish. Answers the attempt's id and the connected Slack workspace's
 * id (`null` while not connected), for the authorize address's `team`
 * hint: an `own` attempt's, and approving Zeke Sync in the connected Slack
 * workspace (`SLACK_BOT=on`), and the scopes the member's own connected
 * account granted (`null` with none), so the authorize address keeps
 * asking for an optional scope they granted before (`emoji:read`).
 */
export const startSlackConnectAttempt = (
  member: WorkspaceMember,
  input: {
    readonly purpose: "workspace" | "own";
    readonly desktopBuild: AppBuild;
    readonly stateHash: string;
    /** Only with `purpose: "own"`: request DM scopes and activate DM sync on finish. */
    readonly requestDms?: boolean;
    /** Only with `purpose: "workspace"`: request Slack Connect bot scopes and enable shared channels on finish. */
    readonly requestSharedChannels?: boolean;
  },
): Effect.Effect<
  {
    readonly attemptId: string;
    readonly connectedTeamId: string | null;
    readonly grantedScopes: string | null;
    readonly allowDmSync: boolean;
    readonly dmSyncActiveOrRevoked: boolean;
    readonly allowSharedChannels: boolean;
    readonly botHasSharedChannelScopes: boolean;
  },
  | NotAWorkspaceMember
  | WorkspaceRoleNotAllowed
  | SlackNotConnectedHere
  | SlackDmSyncNotAllowed
  | SlackAttemptsWaiting
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const actor = yield* lockActor(tx, member);
        if (input.purpose === "workspace" && !canManageSlack(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        const requestDms = input.purpose === "own" && input.requestDms === true;
        const requestSharedChannels =
          input.purpose === "workspace" && input.requestSharedChannels === true;
        yield* lockSlackOf(tx, member.workspaceId);
        const [connected] = yield* tx
          .select({
            slackTeamId: slackWorkspaces.slackTeamId,
            allowDmSync: slackWorkspaces.allowDmSync,
            allowSharedChannels: slackWorkspaces.allowSharedChannels,
            botState: slackWorkspaces.botState,
            botScopes: slackWorkspaces.botScopes,
          })
          .from(slackWorkspaces)
          .where(
            and(
              eq(slackWorkspaces.workspaceId, member.workspaceId),
              eq(slackWorkspaces.status, "connected"),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (input.purpose === "own" && connected === undefined) {
          return yield* new SlackNotConnectedHere();
        }
        if (requestDms && connected?.allowDmSync !== true) {
          return yield* new SlackDmSyncNotAllowed();
        }
        const connectedTeamId = connected?.slackTeamId ?? null;
        const allowDmSync = connected?.allowDmSync ?? false;
        const allowSharedChannels = connected?.allowSharedChannels ?? false;
        const botHasSharedChannelScopes =
          connected !== undefined &&
          connected.botState === "ready" &&
          connected.botScopes !== null &&
          grantsSharedChannelBotScopes(connected.botScopes);
        const [account] = yield* tx
          .select({ scopes: slackAccounts.scopes })
          .from(slackAccounts)
          .where(
            and(
              eq(slackAccounts.workspaceId, member.workspaceId),
              eq(slackAccounts.userId, member.userId),
              eq(slackAccounts.status, "connected"),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        const grantedScopes = account?.scopes ?? null;
        const [dmSync] = yield* tx
          .select({ state: slackDmSyncs.state })
          .from(slackDmSyncs)
          .where(
            and(
              eq(slackDmSyncs.workspaceId, member.workspaceId),
              eq(slackDmSyncs.userId, member.userId),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        const dmSyncActiveOrRevoked = dmSync?.state === "active" || dmSync?.state === "revoked";
        const ofMember = and(
          eq(slackOAuthAttempts.workspaceId, member.workspaceId),
          eq(slackOAuthAttempts.userId, member.userId),
        );
        yield* tx
          .delete(slackOAuthAttempts)
          .where(
            inArray(
              slackOAuthAttempts.id,
              attemptsLockedInOrder(tx, and(ofMember, isNull(slackOAuthAttempts.tokenCiphertext))),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        const waiting = yield* tx
          .select({ id: slackOAuthAttempts.id })
          .from(slackOAuthAttempts)
          .where(and(ofMember, holdsToken, gt(slackOAuthAttempts.finishExpiresAt, sql`now()`)))
          .limit(maxWaitingSlackAttempts)
          .pipe(Effect.mapError(toDatabaseError));
        if (waiting.length >= maxWaitingSlackAttempts) {
          return yield* new SlackAttemptsWaiting();
        }
        return yield* tx
          .insert(slackOAuthAttempts)
          .values({
            workspaceId: member.workspaceId,
            userId: member.userId,
            purpose: input.purpose,
            desktopBuild: input.desktopBuild,
            requestDms,
            requestSharedChannels,
            stateHash: input.stateHash,
          })
          .returning({ id: slackOAuthAttempts.id })
          .pipe(
            Effect.mapError(toDatabaseError),
            Effect.map(([row]) => ({
              attemptId: row?.id ?? "",
              connectedTeamId,
              grantedScopes,
              allowDmSync,
              dmSyncActiveOrRevoked,
              allowSharedChannels,
              botHasSharedChannelScopes,
            })),
          );
      }),
    );
  }).pipe(Effect.withSpan("startSlackConnectAttempt"));

/** An attempt whose state Slack just sent back. */
export interface SpentSlackAttempt {
  readonly attemptId: string;
  readonly workspaceId: string;
  /** The Zeke workspace's name, for the page to say what the code connects. */
  readonly workspaceName: string;
  readonly userId: string;
  readonly purpose: "workspace" | "own";
  readonly desktopBuild: AppBuild;
}

/**
 * Spends the state whose hash is `stateHash`, in one statement: only an
 * attempt not spent and not expired, and only once, whatever happens
 * after. `undefined` for any other state.
 */
export const spendSlackConnectState = (
  stateHash: string,
): Effect.Effect<SpentSlackAttempt | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .update(slackOAuthAttempts)
      .set({ stateUsedAt: sql`now()` })
      .where(
        and(
          eq(slackOAuthAttempts.stateHash, stateHash),
          isNull(slackOAuthAttempts.stateUsedAt),
          gt(slackOAuthAttempts.expiresAt, sql`now()`),
        ),
      )
      .returning({
        attemptId: slackOAuthAttempts.id,
        workspaceId: slackOAuthAttempts.workspaceId,
        // By the workspace's primary key; named with its table, as the
        // statement leaves it out.
        workspaceName: sql<string>`(select ${workspaces.name} from ${workspaces} where ${workspaces.id} = slack_oauth_attempts.workspace_id)`,
        userId: slackOAuthAttempts.userId,
        purpose: slackOAuthAttempts.purpose,
        desktopBuild: slackOAuthAttempts.desktopBuild,
      })
      .pipe(Effect.mapError(toDatabaseError));
    return row;
  }).pipe(Effect.withSpan("spendSlackConnectState"));

/** The Zeke Sync bot Slack gave a workspace connection: its token, encrypted, ids and scopes. */
export interface SlackBotGrant {
  readonly token: EncryptedSlackToken;
  readonly botUserId: string;
  readonly botId: string;
  readonly appId: string;
  readonly scopes: string;
}

/**
 * Holds what Slack gave on the attempt just spent, with the hash of the
 * finish code the page shows, which works for
 * `slackAttemptLifetimeMinutes`. Answers `false` when the attempt is gone
 * (its person left, or started again, meanwhile) or already holds a
 * result: the server then queues the token ({@link queueSlackTokenRevoke}).
 */
export const holdSlackConnectResult = (
  attemptId: string,
  result: {
    readonly slackTeamId: string;
    readonly slackTeamName: string;
    readonly slackUserId: string;
    readonly scopes: string;
    readonly token: EncryptedSlackToken;
    readonly finishCodeHash: string;
    /** The Zeke Sync bot's token, encrypted for the workspace and the Slack team, when Slack gave one. */
    readonly bot?: SlackBotGrant;
  },
): Effect.Effect<boolean, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .update(slackOAuthAttempts)
      .set({
        slackTeamId: result.slackTeamId,
        slackTeamName: result.slackTeamName,
        slackUserId: result.slackUserId,
        scopes: result.scopes,
        tokenCiphertext: result.token.ciphertext,
        tokenIv: result.token.iv,
        tokenKeyVersion: result.token.keyVersion,
        ...(result.bot === undefined
          ? {}
          : {
              botTokenCiphertext: result.bot.token.ciphertext,
              botTokenIv: result.bot.token.iv,
              botTokenKeyVersion: result.bot.token.keyVersion,
              botUserId: result.bot.botUserId,
              botId: result.bot.botId,
              appId: result.bot.appId,
              botScopes: result.bot.scopes,
            }),
        finishCodeHash: result.finishCodeHash,
        finishExpiresAt: sql`now() + interval '${sql.raw(String(slackAttemptLifetimeMinutes))} minutes'`,
      })
      .where(
        and(
          eq(slackOAuthAttempts.id, attemptId),
          isNotNull(slackOAuthAttempts.stateUsedAt),
          isNull(slackOAuthAttempts.finishCodeHash),
        ),
      )
      .returning({ id: slackOAuthAttempts.id })
      .pipe(Effect.mapError(toDatabaseError));
    return rows.length > 0;
  }).pipe(Effect.withSpan("holdSlackConnectResult"));

/**
 * Queues for revocation a token Slack gave the callback that Zeke keeps
 * nowhere (an Enterprise install, `auth.test` failing or disagreeing, an
 * attempt that could not hold it), encrypted for the spent attempt's
 * workspace and person. Answers the queued row's id. The claim still
 * forgets it while that Slack user is live (see the header): Slack hands
 * the same grant back on every authorization.
 */
export const queueSlackTokenRevoke = (
  entry: SlackTokenToRevoke,
): Effect.Effect<string, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const ids = yield* inTransaction(drizzle, (tx) => insertToRevoke(tx, [entry]));
    return ids[0] ?? "";
  }).pipe(Effect.withSpan("queueSlackTokenRevoke"));

/** The condition of an attempt whose finish code still works. */
const finishable = (finishCodeHash: string) =>
  and(
    eq(slackOAuthAttempts.finishCodeHash, finishCodeHash),
    isNull(slackOAuthAttempts.finishedAt),
    gt(slackOAuthAttempts.finishExpiresAt, sql`now()`),
  );

/**
 * The workspace of the attempt whose finish code hashes to
 * `finishCodeHash`, if it still works and `userId` started it: the
 * session's own user id, never one from a request. `undefined` otherwise.
 */
export const findSlackConnectFinish = (
  finishCodeHash: string,
  userId: string,
): Effect.Effect<{ readonly workspaceId: string } | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .select({ workspaceId: slackOAuthAttempts.workspaceId })
      .from(slackOAuthAttempts)
      .where(and(finishable(finishCodeHash), eq(slackOAuthAttempts.userId, userId)))
      .pipe(Effect.mapError(toDatabaseError));
    return row;
  }).pipe(Effect.withSpan("findSlackConnectFinish"));

/**
 * Finishes the member's attempt whose finish code hashes to
 * `finishCodeHash`, in one transaction: connects the workspace to the
 * attempt's Slack workspace (`slack_workspaces`, as connected by the
 * member, now) and the member's own account with its token
 * (`slack_accounts`), spends the code and drops the attempt's token. A
 * workspace connection also makes a read of Slack's people due
 * (`slackPeople.ts`). Answers the attempt's purpose and the ids of the
 * tokens it queued for revocation.
 *
 * An `own` attempt connects only the member's account, any member's:
 * {@link SlackNotConnectedHere} when the workspace is not connected now,
 * {@link SlackAccountOnOtherTeam} when the account is of another Slack
 * workspace than the connected one.
 *
 * Fails with {@link SlackFinishNotFound} when the code is not the member's
 * or no longer works (an ended attempt included), `WorkspaceRoleNotAllowed`
 * when they are no longer an owner or admin, {@link SlackWorkspaceOnOtherTeam}
 * when the workspace is connected to another Slack workspace,
 * {@link SlackTeamInUse} when that Slack workspace is connected to another
 * Zeke workspace, and {@link SlackAccountInUse} when that Slack account is
 * connected for another member here. After any of the last four the
 * attempt still holds its token: the server ends it with
 * {@link endSlackConnectAttempt}.
 *
 * The member's account, read under the lock, keeps its row: connecting
 * again as the same Slack user replaces the token (see the header on why
 * nothing is revoked), and as another Slack user queues the earlier
 * user's token. Accounts of another Slack workspace left from an earlier
 * connection are deleted, their tokens queued. Either purpose matches the
 * member to the Slack person of the account (`matchSlackAccountOf`).
 *
 * A `workspace` attempt holding the Zeke Sync bot's token stores it on the
 * workspace's row, `ready`, approved by the member: the same bot user
 * replaces the token in place and queues nothing, another bot user's (or
 * another team's) is queued. One without it keeps the bot of the same
 * team as it is. An `own` attempt never keeps one: it is queued.
 */
export const finishSlackConnect = (
  member: WorkspaceMember,
  finishCodeHash: string,
): Effect.Effect<
  {
    readonly purpose: "workspace" | "own";
    readonly revokeIds: ReadonlyArray<string>;
    /** A `workspace` finish that stored the Zeke Sync bot's token, ready (an approval). */
    readonly botApproved: boolean;
    /** Whether this member's DM sync became active on finish (discovery due). */
    readonly dmSyncActivated: boolean;
  },
  | SlackFinishNotFound
  | SlackTeamInUse
  | SlackWorkspaceOnOtherTeam
  | SlackAccountInUse
  | SlackNotConnectedHere
  | SlackAccountOnOtherTeam
  | NotAWorkspaceMember
  | WorkspaceRoleNotAllowed
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const actor = yield* lockActor(tx, member);
        yield* lockSlackOf(tx, member.workspaceId);
        const [attempt] = yield* tx
          .select({
            id: slackOAuthAttempts.id,
            purpose: slackOAuthAttempts.purpose,
            requestDms: slackOAuthAttempts.requestDms,
            requestSharedChannels: slackOAuthAttempts.requestSharedChannels,
            slackTeamId: slackOAuthAttempts.slackTeamId,
            slackTeamName: slackOAuthAttempts.slackTeamName,
            slackUserId: slackOAuthAttempts.slackUserId,
            scopes: slackOAuthAttempts.scopes,
            tokenCiphertext: slackOAuthAttempts.tokenCiphertext,
            tokenIv: slackOAuthAttempts.tokenIv,
            tokenKeyVersion: slackOAuthAttempts.tokenKeyVersion,
            botCiphertext: slackOAuthAttempts.botTokenCiphertext,
            botIv: slackOAuthAttempts.botTokenIv,
            botKeyVersion: slackOAuthAttempts.botTokenKeyVersion,
            botUserId: slackOAuthAttempts.botUserId,
            botId: slackOAuthAttempts.botId,
            appId: slackOAuthAttempts.appId,
            botScopes: slackOAuthAttempts.botScopes,
          })
          .from(slackOAuthAttempts)
          .where(
            and(
              finishable(finishCodeHash),
              eq(slackOAuthAttempts.workspaceId, member.workspaceId),
              eq(slackOAuthAttempts.userId, member.userId),
            ),
          )
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        if (
          attempt === undefined ||
          attempt.slackTeamId === null ||
          attempt.slackTeamName === null ||
          attempt.slackUserId === null ||
          attempt.scopes === null ||
          attempt.tokenCiphertext === null ||
          attempt.tokenIv === null ||
          attempt.tokenKeyVersion === null
        ) {
          return yield* new SlackFinishNotFound();
        }
        const ownOnly = attempt.purpose === "own";
        if (!ownOnly && !canManageSlack(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        const teamId = attempt.slackTeamId;
        // The attempt is spent now, while its row is the one locked above
        // (step 4), so the write never goes back to an earlier step; a
        // refusal below rolls this back with the rest.
        yield* tx
          .update(slackOAuthAttempts)
          .set({ finishedAt: sql`now()`, ...noAttemptToken })
          .where(eq(slackOAuthAttempts.id, attempt.id))
          .pipe(Effect.mapError(toDatabaseError));
        const botToken = tokenOf({
          ciphertext: attempt.botCiphertext,
          iv: attempt.botIv,
          keyVersion: attempt.botKeyVersion,
        });
        const bot =
          botToken === undefined ||
          attempt.botUserId === null ||
          attempt.botId === null ||
          attempt.appId === null ||
          attempt.botScopes === null
            ? undefined
            : {
                token: botToken,
                botUserId: attempt.botUserId,
                botId: attempt.botId,
                appId: attempt.appId,
                scopes: attempt.botScopes,
              };
        // The bot tokens this finish lets go of, queued last (step 14).
        const botsReleased: Array<SlackTokenToRevoke> = [];

        const [current] = yield* tx
          .select({
            slackTeamId: slackWorkspaces.slackTeamId,
            status: slackWorkspaces.status,
            allowDmSync: slackWorkspaces.allowDmSync,
            allowSharedChannels: slackWorkspaces.allowSharedChannels,
            botState: slackWorkspaces.botState,
            botScopes: slackWorkspaces.botScopes,
            botUserId: slackWorkspaces.botUserId,
            botCiphertext: slackWorkspaces.botTokenCiphertext,
            botIv: slackWorkspaces.botTokenIv,
            botKeyVersion: slackWorkspaces.botTokenKeyVersion,
            // Whether the person who connected it is still an active
            // member with their own account of this Slack connected: a
            // finish by another owner or admin (Zeke Sync approved, the
            // workspace connected again) then keeps them as its connecting
            // person, and its time (auto-sync's start).
            connectorStays: sql<boolean>`${slackWorkspaces.connectedBy} is not null
              and exists (select 1 from ${workspaceMembers}
                where ${workspaceMembers.workspaceId} = ${slackWorkspaces.workspaceId}
                  and ${workspaceMembers.userId} = ${slackWorkspaces.connectedBy}
                  and ${activeMember})
              and ${connectedSlackUserOf({
                workspaceId: slackWorkspaces.workspaceId,
                teamId: slackWorkspaces.slackTeamId,
                userId: slackWorkspaces.connectedBy,
              })} is not null`,
          })
          .from(slackWorkspaces)
          .where(eq(slackWorkspaces.workspaceId, member.workspaceId))
          .for(ownOnly ? "share" : "update", { of: slackWorkspaces })
          .pipe(Effect.mapError(toDatabaseError));
        let leftOver: ReadonlyArray<ReleasedRow> = [];
        if (ownOnly) {
          if (current === undefined || current.status !== "connected") {
            return yield* new SlackNotConnectedHere();
          }
          if (current.slackTeamId !== teamId) {
            return yield* new SlackAccountOnOtherTeam();
          }
          // A person's own connection never installs the bot: the
          // callback queues any bot token it is given, so none is held.
          if (bot !== undefined) {
            botsReleased.push(
              botToRevoke({
                workspaceId: member.workspaceId,
                slackTeamId: teamId,
                botUserId: bot.botUserId,
                token: bot.token,
              }),
            );
          }
        } else {
          if (
            current !== undefined &&
            current.status === "connected" &&
            current.slackTeamId !== teamId
          ) {
            return yield* new SlackWorkspaceOnOtherTeam();
          }
          const [elsewhere] = yield* tx
            .select({ workspaceId: slackWorkspaces.workspaceId })
            .from(slackWorkspaces)
            .where(
              and(
                eq(slackWorkspaces.slackTeamId, teamId),
                eq(slackWorkspaces.status, "connected"),
                ne(slackWorkspaces.workspaceId, member.workspaceId),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
          if (elsewhere !== undefined) {
            return yield* new SlackTeamInUse();
          }

          // The bot held before: the same bot user of the same team is the
          // same grant, replaced in place with nothing queued (revoking it
          // could end the new token); another bot user's, or another
          // team's, is queued. A connection without a bot keeps the bot of
          // the same team as it is, and lets go of another team's.
          const previousBotToken =
            current === undefined || current.botState !== "ready"
              ? undefined
              : tokenOf({
                  ciphertext: current.botCiphertext,
                  iv: current.botIv,
                  keyVersion: current.botKeyVersion,
                });
          const previousBot =
            current === undefined || previousBotToken === undefined || current.botUserId === null
              ? undefined
              : botToRevoke({
                  workspaceId: member.workspaceId,
                  slackTeamId: current.slackTeamId,
                  botUserId: current.botUserId,
                  token: previousBotToken,
                });
          // A ready bot on a row that is not connected was left by a Worker
          // from before the bot (its disconnect or uninstall never let go
          // of it): it goes too, so a reconnection never makes it usable
          // again unrevoked. The same bot user's token, if it is the same
          // grant, is then forgotten by the claim (the bot is ready again).
          const previousBotGoes =
            previousBot !== undefined &&
            (current?.status !== "connected" ||
              previousBot.slackTeamId !== teamId ||
              (bot !== undefined && bot.botUserId !== previousBot.slackUserId));
          if (previousBotGoes) {
            botsReleased.push(previousBot);
          }
          const botColumns =
            bot !== undefined
              ? {
                  botTokenCiphertext: bot.token.ciphertext,
                  botTokenIv: bot.token.iv,
                  botTokenKeyVersion: bot.token.keyVersion,
                  botUserId: bot.botUserId,
                  botId: bot.botId,
                  appId: bot.appId,
                  botScopes: bot.scopes,
                  botState: "ready" as const,
                  botApprovedBy: member.userId,
                  botApprovedAt: sql`now()`,
                  botRevokedAt: null,
                }
              : previousBotGoes
                ? botRevoked
                : {};
          // A connection already standing, to the same Slack workspace,
          // whose connecting person is still here keeps them and its time.
          const keepsConnector =
            current !== undefined &&
            current.status === "connected" &&
            current.slackTeamId === teamId &&
            current.connectorStays;
          const botGrantsShared = bot !== undefined && grantsSharedChannelBotScopes(bot.scopes);
          const nextBotScopes =
            bot !== undefined
              ? bot.scopes
              : previousBotGoes || current?.botState !== "ready"
                ? null
                : current.botScopes;
          const staysConnectedSameTeam =
            current !== undefined &&
            current.status === "connected" &&
            current.slackTeamId === teamId;
          const nextAllowSharedChannels =
            attempt.requestSharedChannels && botGrantsShared
              ? true
              : staysConnectedSameTeam &&
                  nextBotScopes !== null &&
                  grantsSharedChannelBotScopes(nextBotScopes)
                ? current.allowSharedChannels
                : false;
          const connected = {
            slackTeamId: teamId,
            slackTeamName: attempt.slackTeamName,
            status: "connected" as const,
            disconnectedAt: null,
            disconnectReason: null,
            allowSharedChannels: nextAllowSharedChannels,
            ...botColumns,
          };
          const connector = { connectedBy: member.userId, connectedAt: sql`now()` };
          yield* tx
            .insert(slackWorkspaces)
            .values({ workspaceId: member.workspaceId, ...connected, ...connector })
            .onConflictDoUpdate({
              target: slackWorkspaces.workspaceId,
              set: keepsConnector ? connected : { ...connected, ...connector },
            })
            .pipe(
              // Another workspace connected the same team at this moment.
              Effect.mapError(toDatabaseError),
              Effect.catchIf(
                (error) => isUniqueViolation(error, "slack_workspaces_connected_team_idx"),
                () => Effect.fail(new SlackTeamInUse()),
              ),
            );
          // What an earlier connection to another Slack workspace left.
          leftOver = yield* tx
            .delete(slackAccounts)
            .where(
              and(
                eq(slackAccounts.workspaceId, member.workspaceId),
                ne(slackAccounts.slackTeamId, teamId),
              ),
            )
            .returning(releasedColumns(slackAccounts))
            .pipe(Effect.mapError(toDatabaseError));
        }
        // The member's own account as it stands, so another Slack user's
        // token is queued, not lost.
        const [previous] = yield* tx
          .select(releasedColumns(slackAccounts))
          .from(slackAccounts)
          .where(
            and(
              eq(slackAccounts.workspaceId, member.workspaceId),
              eq(slackAccounts.userId, member.userId),
            ),
          )
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        const account = {
          slackTeamId: teamId,
          slackUserId: attempt.slackUserId,
          tokenCiphertext: attempt.tokenCiphertext,
          tokenIv: attempt.tokenIv,
          tokenKeyVersion: attempt.tokenKeyVersion,
          scopes: attempt.scopes,
          status: "connected" as const,
          connectedAt: sql`now()`,
          revokedAt: null,
          revokedReason: null,
          // Connecting again asks Slack for the scopes afresh.
          readMarksRefusedAt: null,
          dmReadMarksRefusedAt: null,
        };
        yield* tx
          .insert(slackAccounts)
          .values({ workspaceId: member.workspaceId, userId: member.userId, ...account })
          .onConflictDoUpdate({
            target: [slackAccounts.workspaceId, slackAccounts.userId],
            set: account,
          })
          .pipe(
            Effect.mapError(toDatabaseError),
            Effect.catchIf(
              (error) => isUniqueViolation(error, "slack_accounts_connected_slack_user_idx"),
              () => Effect.fail(new SlackAccountInUse()),
            ),
          );
        if (!ownOnly) {
          if (current !== undefined && current.slackTeamId !== teamId) {
            // Another Slack workspace than before: its people, their
            // matches and the read's state go (steps 7 and 8), so the old
            // one's never mix into the tab or hold a member's match.
            yield* tx
              .delete(slackPeopleReads)
              .where(eq(slackPeopleReads.workspaceId, member.workspaceId))
              .pipe(Effect.mapError(toDatabaseError));
            yield* markSlackPeopleReadDue(tx, member.workspaceId);
            // Never a statement per message here: people that messages or
            // reactions still name are only marked, and the authors' pass
            // detaches them in bounded batches (`forgetSlackPeopleOf`).
            yield* forgetSlackPeopleOf(tx, member.workspaceId);
          } else {
            yield* markSlackPeopleReadDue(tx, member.workspaceId);
          }
        }
        // The member is the Slack person whose account they connected
        // (`slackPeople.ts` says when an admin's hand wins).
        yield* matchSlackAccountOf(tx, member.workspaceId, member.userId);
        const teamChanged = !ownOnly && current !== undefined && current.slackTeamId !== teamId;
        if (teamChanged) {
          // The old Slack workspace's channels are kept, unseen, with their
          // messages' map rows; the read starts afresh (step 9), who left
          // and who is in them go (step 11), DM syncs stop (step 11b), and
          // their links are turned off (step 12): a link to the old
          // workspace's channel never syncs.
          yield* forgetSlackChannelsOf(tx, member.workspaceId);
        } else if (ownOnly) {
          // Which channels this account is in (and its private ones) are
          // read from Slack, theirs alone: a whole read under way goes on
          // (`slackChannelReads.ts`, step 9).
          yield* markSlackChannelsPersonReadDue(tx, member.workspaceId, attempt.slackUserId);
        } else {
          // The workspace's channels are read from Slack again (step 9).
          yield* markSlackChannelsReadDue(tx, member.workspaceId);
        }
        const accountSwitched =
          previous !== undefined && previous.slackUserId !== attempt.slackUserId;
        // On a team change, `forgetSlackChannelsOf` already cleared all DM
        // syncs at step 11b before unlinking at step 12, and a workspace
        // connect never requests DMs, so skipping step 11b keeps lock order
        // strictly monotonic.
        const dmSyncActivated = teamChanged
          ? false
          : yield* reconcileSlackDmSyncOnFinishInTx(tx, {
              workspaceId: member.workspaceId,
              userId: member.userId,
              requestDms: attempt.requestDms,
              // A brand-new workspace connection has no `current` row yet and
              // defaults `allow_dm_sync` to true (a workspace attempt never sets
              // `requestDms`, so nothing activates until a member opts in).
              allowDmSync: current === undefined ? true : current.allowDmSync,
              scopes: attempt.scopes,
              accountSwitched,
            });
        const replaced = accountSwitched ? [previous] : [];
        const revokeIds = yield* queueReleased(tx, [...leftOver, ...replaced], botsReleased);
        return {
          purpose: attempt.purpose,
          revokeIds,
          botApproved: !ownOnly && bot !== undefined,
          dmSyncActivated,
        };
      }),
    );
  }).pipe(Effect.withSpan("finishSlackConnect"));

/**
 * Ends the member's attempt whose finish code hashes to `finishCodeHash`
 * after its finish was refused: the code stops working and the attempt's
 * token moves to the revocation queue. Answers the queued row's id, or
 * `undefined` when no such attempt holds one. It locks only the attempt's
 * row, after nothing, so it keeps the lock order.
 */
export const endSlackConnectAttempt = (
  member: WorkspaceMember,
  finishCodeHash: string,
): Effect.Effect<string | undefined, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const ended = yield* endHoldingAttempts(
          tx,
          and(
            eq(slackOAuthAttempts.finishCodeHash, finishCodeHash),
            isNull(slackOAuthAttempts.finishedAt),
            eq(slackOAuthAttempts.workspaceId, member.workspaceId),
            eq(slackOAuthAttempts.userId, member.userId),
          ),
        );
        const [id] = yield* queueReleased(tx, ended);
        return id;
      }),
    );
  }).pipe(Effect.withSpan("endSlackConnectAttempt"));

/**
 * For a write that deletes `userId`'s member row (leaving, being removed),
 * inside its transaction and after it locked that row: deletes all the
 * person's attempts and their Slack account, which the row's foreign keys
 * would delete with it, ends every match of a Slack person to them
 * (`endSlackMatchesOf`, at most one row, after the account), deletes
 * their Slack channel memberships (`forgetSlackMembershipsOf`), and moves
 * their tokens to the revocation queue, answering the queued rows' ids. Two deletes, by the attempts' member
 * index and the account's primary key, and one insert only when a token
 * was held. They keep the lock order of the header: the attempts first,
 * all of them locked in one statement in `id` order, then the account, so a disconnect, an event or
 * the sweep never waits in a circle with it; deleting them all here
 * leaves none for the foreign keys' cascade, which locks in no set order.
 */
export const takeSlackTokensOf = (
  tx: Transaction,
  workspaceId: string,
  userId: string,
): Effect.Effect<ReadonlyArray<string>, DatabaseError> =>
  Effect.gen(function* () {
    // Step 3 (the workspace's Slack lock, after member rows and before any
    // Slack row): serialize with every workspace Slack write, including
    // concurrent stops on shared DMs.
    yield* lockSlackOf(tx, workspaceId);
    const attempts = yield* tx
      .delete(slackOAuthAttempts)
      .where(
        inArray(
          slackOAuthAttempts.id,
          attemptsLockedInOrder(
            tx,
            and(
              eq(slackOAuthAttempts.workspaceId, workspaceId),
              eq(slackOAuthAttempts.userId, userId),
            ),
          ),
        ),
      )
      .returning(attemptReleasedColumns)
      .pipe(Effect.mapError(toDatabaseError));
    const account = yield* tx
      .delete(slackAccounts)
      .where(and(eq(slackAccounts.workspaceId, workspaceId), eq(slackAccounts.userId, userId)))
      .returning(releasedColumns(slackAccounts))
      .pipe(Effect.mapError(toDatabaseError));
    // Every match of theirs ends with their membership, an admin's too.
    yield* endSlackMatchesOf(tx, workspaceId, userId);
    // After `slack_people` (the lock order).
    yield* forgetSlackMembershipsOf(tx, workspaceId, slackUserIdsOf(account));
    // Step 11b -> 12 -> 13: remove the leaving member's DM sync state and unlink
    // any DM links that lost their last active participant.
    yield* stopMemberSlackDmSyncInTx(tx, workspaceId, userId, { kind: "leave" });
    return yield* queueReleased(tx, [...account, ...attempts]);
  });

/**
 * Moves every Slack token belonging to `workspaceId` (all OAuth attempts,
 * connected user accounts, and any ready bot token) to `slack_tokens_to_revoke`
 * inside an existing transaction whose caller already holds `lockSlackOf`.
 *
 * Follows the header's lock order:
 * - Step 4: deletes every `slack_oauth_attempts` row for `workspaceId` locked
 *   in `id` order, so any in-flight OAuth callback sees zero rows in
 *   `holdSlackConnectResult` and revokes its freshly exchanged tokens at once,
 *   bot-only attempt tokens are captured too, and zero attempt rows are left
 *   for the workspace FK cascade.
 * - Step 5: unconditionally locks the `slack_workspaces` row before
 *   {@link releaseBotOf} and before deleting `slack_accounts`, so we never
 *   invert the Step 5 -> Step 6 order of `markSlackAccountDead` or
 *   `markSlackTokensRevoked` when no ready bot token is present.
 * - Step 6: deletes every `slack_accounts` row for `workspaceId`.
 *
 * Used by {@link deleteWorkspace} before the workspace row is deleted.
 */
export const queueWorkspaceSlackTokensInTx = (
  tx: Transaction,
  workspaceId: string,
): Effect.Effect<ReadonlyArray<string>, DatabaseError> =>
  Effect.gen(function* () {
    const attempts = yield* tx
      .delete(slackOAuthAttempts)
      .where(
        inArray(
          slackOAuthAttempts.id,
          attemptsLockedInOrder(tx, eq(slackOAuthAttempts.workspaceId, workspaceId)),
        ),
      )
      .returning(attemptReleasedColumns)
      .pipe(Effect.mapError(toDatabaseError));
    yield* tx
      .select({ workspaceId: slackWorkspaces.workspaceId })
      .from(slackWorkspaces)
      .where(eq(slackWorkspaces.workspaceId, workspaceId))
      .for("update")
      .pipe(Effect.mapError(toDatabaseError));
    const bot = yield* releaseBotOf(tx, workspaceId);
    const accounts = yield* tx
      .delete(slackAccounts)
      .where(eq(slackAccounts.workspaceId, workspaceId))
      .returning(releasedColumns(slackAccounts))
      .pipe(Effect.mapError(toDatabaseError));
    return yield* queueReleased(tx, [...attempts, ...accounts], bot);
  });

/**
 * Disconnects the member's workspace from Slack: an owner or admin only,
 * by the role locked now. Every attempt of the workspace still holding a
 * token ends, so none finishes after; the workspace's row turns
 * `disconnected`, its bot `revoked`; and every Slack account of the
 * workspace is deleted. All their tokens, the bot's too, move to the
 * revocation queue, whose ids it answers.
 * Nothing in Zeke is removed. A workspace not connected only ends its
 * attempts.
 */
export const disconnectSlackWorkspace = (
  member: WorkspaceMember,
): Effect.Effect<
  ReadonlyArray<string>,
  NotAWorkspaceMember | WorkspaceRoleNotAllowed | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const actor = yield* lockActor(tx, member);
        if (!canManageSlack(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        yield* lockSlackOf(tx, member.workspaceId);
        const attempts = yield* endHoldingAttempts(
          tx,
          eq(slackOAuthAttempts.workspaceId, member.workspaceId),
        );
        const ended = yield* tx
          .update(slackWorkspaces)
          .set({
            status: "disconnected",
            disconnectedAt: sql`now()`,
            disconnectReason: "admin",
            allowSharedChannels: false,
          })
          .where(
            and(
              eq(slackWorkspaces.workspaceId, member.workspaceId),
              eq(slackWorkspaces.status, "connected"),
            ),
          )
          .returning({ workspaceId: slackWorkspaces.workspaceId })
          .pipe(Effect.mapError(toDatabaseError));
        if (ended.length === 0) {
          return yield* queueReleased(tx, attempts);
        }
        // The bot's token goes with the connection (the row is held: step 5).
        const bot = yield* releaseBotOf(tx, member.workspaceId);
        const accounts = yield* tx
          .delete(slackAccounts)
          .where(eq(slackAccounts.workspaceId, member.workspaceId))
          .returning(releasedColumns(slackAccounts))
          .pipe(Effect.mapError(toDatabaseError));
        yield* forgetSlackMembershipsOf(tx, member.workspaceId, "all");
        yield* clearAllSlackDmSyncsInTx(tx, member.workspaceId);
        // Every linked channel stops syncing and stays a normal channel.
        yield* unlinkAllSlackLinks(tx, member.workspaceId);
        return yield* queueReleased(tx, [...attempts, ...accounts], bot);
      }),
    );
  }).pipe(Effect.withSpan("disconnectSlackWorkspace"));

/**
 * Disconnects the member's own Slack account in their workspace, any
 * member's: deletes its row, connected or revoked, and moves its token, if
 * it held one, to the revocation queue, answering the queued row's ids.
 * They keep reading linked channels; they no longer write in them. Their
 * match to that Slack person stays (`slackPeople.ts`).
 */
export const disconnectOwnSlackAccount = (
  member: WorkspaceMember,
  options: { readonly removeCopies?: boolean } = {},
): Effect.Effect<ReadonlyArray<string>, NotAWorkspaceMember | DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockActor(tx, member);
        yield* lockSlackOf(tx, member.workspaceId);
        const removed = yield* tx
          .delete(slackAccounts)
          .where(
            and(
              eq(slackAccounts.workspaceId, member.workspaceId),
              eq(slackAccounts.userId, member.userId),
            ),
          )
          .returning(releasedColumns(slackAccounts))
          .pipe(Effect.mapError(toDatabaseError));
        yield* forgetSlackMembershipsOf(tx, member.workspaceId, slackUserIdsOf(removed));
        yield* stopMemberSlackDmSyncInTx(tx, member.workspaceId, member.userId, {
          kind: "stop",
          removeCopies: options.removeCopies === true,
        });
        return yield* queueReleased(tx, removed);
      }),
    );
  }).pipe(Effect.withSpan("disconnectOwnSlackAccount"));

/** The most Slack user ids one `tokens_revoked` event is read for. */
const revokedIdsPerEvent = 1000;

/** The Slack ids of one event read, at most {@link revokedIdsPerEvent}. */
const usableEventIds = (list: ReadonlyArray<string>) =>
  list.slice(0, revokedIdsPerEvent).filter((id) => !id.includes("\u0000"));

/** What a revoked account keeps: no token, and why. */
const revokedBy = (reason: "slack" | "unreadable") => ({
  status: "revoked" as const,
  revokedAt: sql`now()`,
  revokedReason: reason,
  ...noToken,
});

/**
 * Slack revoked the tokens of `slackUserIds` and of the bot users
 * `botUserIds` in Slack workspace `teamId` (`tokens_revoked`'s `oauth` and
 * `bot`). Every attempt holding a person's token of one of them, in any
 * workspace, ends (its token is dead, so it is dropped, not queued), and
 * an attempt holding the bot's token of one of them drops that one alone.
 * Each such account of the Zeke workspace connected to that Slack
 * workspace turns `revoked` and keeps no token, and its bot, when it is
 * one of `botUserIds`, turns `revoked` (dropped too) while the workspace
 * stays connected. When the accounts left the workspace no connected
 * account, it turns `disconnected` (by Slack), its bot's token is queued
 * and every linked channel stops syncing, as {@link markSlackAccountDead}
 * does: nothing could sync any more, and a link would otherwise need
 * attention for ever. Answers the Zeke workspace changed, or none, whether
 * it was disconnected, and the queued rows' ids. A few statements, through
 * the attempts' held index, the connected team's unique index and the
 * accounts' one, in the lock order: attempts (one statement, in `id`
 * order, whichever token they hold), the workspace's row, its accounts,
 * its links, the queue.
 */
export const markSlackTokensRevoked = (input: {
  readonly teamId: string;
  readonly slackUserIds: ReadonlyArray<string>;
  readonly botUserIds?: ReadonlyArray<string>;
}): Effect.Effect<
  {
    readonly workspaceIds: ReadonlyArray<string>;
    readonly disconnected: boolean;
    readonly queued: ReadonlyArray<string>;
  },
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const ids = usableEventIds(input.slackUserIds);
    const botIds = usableEventIds(input.botUserIds ?? []);
    const nothing = { workspaceIds: [], disconnected: false, queued: [] };
    if ((ids.length === 0 && botIds.length === 0) || input.teamId.includes("\u0000")) {
      return nothing;
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const userSet = new Set(ids);
        // Both kinds in one statement, in `id` order (the header).
        const held = yield* tx
          .select({ id: slackOAuthAttempts.id, ...attemptReleasedColumns })
          .from(slackOAuthAttempts)
          .where(
            and(
              eq(slackOAuthAttempts.slackTeamId, input.teamId),
              holdsToken,
              or(
                ids.length === 0 ? undefined : inArray(slackOAuthAttempts.slackUserId, ids),
                botIds.length === 0 ? undefined : inArray(slackOAuthAttempts.botUserId, botIds),
              ),
            ),
          )
          .orderBy(asc(slackOAuthAttempts.id))
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        const ended = held.filter(
          (row) => row.slackUserId !== null && userSet.has(row.slackUserId),
        );
        const botDropped = held.filter((row) => !ended.includes(row));
        // An attempt ended for its person's dead token holds a live bot
        // token (unless that bot is named too): queued, last (step 14).
        const botSet = new Set(botIds);
        const endedBots = releasedEntries(
          ended.map((row) => ({ ...row, ciphertext: null, iv: null, keyVersion: null })),
        ).filter((entry) => !botSet.has(entry.slackUserId));
        if (ended.length > 0) {
          yield* tx
            .update(slackOAuthAttempts)
            .set({ finishedAt: sql`now()`, ...noAttemptToken })
            .where(
              inArray(
                slackOAuthAttempts.id,
                ended.map((row) => row.id),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
        }
        if (botDropped.length > 0) {
          yield* tx
            .update(slackOAuthAttempts)
            .set(noAttemptBot)
            .where(
              inArray(
                slackOAuthAttempts.id,
                botDropped.map((row) => row.id),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
        }
        const inWorkspace = yield* revokedInConnectedWorkspace(tx, input.teamId, ids, botIds);
        const queued = yield* insertToRevoke(tx, [...endedBots, ...inWorkspace.bots]);
        return {
          workspaceIds: inWorkspace.workspaceIds,
          disconnected: inWorkspace.disconnected,
          queued,
        };
      }),
    );
  }).pipe(Effect.withSpan("markSlackTokensRevoked"));

/**
 * {@link markSlackTokensRevoked} in the Zeke workspace connected to
 * `teamId`, after the attempts: its row, its bot, its accounts, its links.
 * Answers what changed and the bot token to queue (the last user token's).
 */
const revokedInConnectedWorkspace = (
  tx: Transaction,
  teamId: string,
  ids: ReadonlyArray<string>,
  botIds: ReadonlyArray<string>,
): Effect.Effect<
  {
    readonly workspaceIds: ReadonlyArray<string>;
    readonly disconnected: boolean;
    readonly bots: ReadonlyArray<SlackTokenToRevoke>;
  },
  DatabaseError
> =>
  Effect.gen(function* () {
    const nothing = { workspaceIds: [], disconnected: false, bots: [] };
    // The lock order: the workspace's row before its accounts.
    const [connected] = yield* tx
      .select({ workspaceId: slackWorkspaces.workspaceId })
      .from(slackWorkspaces)
      .where(and(eq(slackWorkspaces.slackTeamId, teamId), eq(slackWorkspaces.status, "connected")))
      .for("update")
      .pipe(Effect.mapError(toDatabaseError));
    if (connected === undefined) {
      return nothing;
    }
    const { workspaceId } = connected;
    // Its bot alone, dead: dropped, and the workspace stays connected.
    const botEnded =
      botIds.length === 0
        ? []
        : yield* tx
            .update(slackWorkspaces)
            .set(botRevoked)
            .where(
              and(
                eq(slackWorkspaces.workspaceId, workspaceId),
                eq(slackWorkspaces.botState, "ready"),
                inArray(slackWorkspaces.botUserId, botIds),
              ),
            )
            .returning({ workspaceId: slackWorkspaces.workspaceId })
            .pipe(Effect.mapError(toDatabaseError));
    const changedBotOnly = {
      workspaceIds: botEnded.length > 0 ? [workspaceId] : [],
      disconnected: false,
      bots: [],
    };
    if (ids.length === 0) {
      return changedBotOnly;
    }
    const rows = yield* tx
      .update(slackAccounts)
      .set(revokedBy("slack"))
      .where(
        and(
          eq(slackAccounts.workspaceId, workspaceId),
          inArray(slackAccounts.slackUserId, ids),
          eq(slackAccounts.status, "connected"),
        ),
      )
      .returning({ workspaceId: slackAccounts.workspaceId, userId: slackAccounts.userId })
      .pipe(Effect.mapError(toDatabaseError));
    if (rows.length === 0) {
      return changedBotOnly;
    }
    yield* forgetSlackMembershipsOf(tx, workspaceId, ids);
    yield* revokeSlackDmSyncsInTx(
      tx,
      workspaceId,
      "account",
      rows.map((row) => row.userId),
    );
    const [stillConnected] = yield* tx
      .select({ userId: slackAccounts.userId })
      .from(slackAccounts)
      .where(and(eq(slackAccounts.workspaceId, workspaceId), eq(slackAccounts.status, "connected")))
      .limit(1)
      .pipe(Effect.mapError(toDatabaseError));
    if (stillConnected !== undefined) {
      return { workspaceIds: [workspaceId], disconnected: false, bots: [] };
    }
    yield* tx
      .update(slackWorkspaces)
      .set({
        status: "disconnected",
        disconnectedAt: sql`now()`,
        disconnectReason: "slack",
        allowSharedChannels: false,
      })
      .where(eq(slackWorkspaces.workspaceId, workspaceId))
      .pipe(Effect.mapError(toDatabaseError));
    const bots = yield* releaseBotOf(tx, workspaceId);
    yield* unlinkAllSlackLinks(tx, workspaceId);
    return { workspaceIds: [workspaceId], disconnected: true, bots };
  });

/**
 * Slack uninstalled the app from Slack workspace `teamId`
 * (`app_uninstalled`): every attempt holding a token of that team ends
 * (dropped, as dead), the Zeke workspace connected to it turns
 * `disconnected` (by Slack), its accounts turn `revoked`, and its bot's
 * token is queued (Slack most likely ended it already; the queue's
 * `auth.revoke` then settles it at once). Answers that workspace's id and
 * the queued rows' ids, or `undefined` when none was connected to it.
 */
export const markSlackAppUninstalled = (input: {
  readonly teamId: string;
}): Effect.Effect<
  { readonly workspaceId: string; readonly queued: ReadonlyArray<string> } | undefined,
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (input.teamId.includes("\u0000")) {
      return undefined;
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* endHoldingAttempts(tx, eq(slackOAuthAttempts.slackTeamId, input.teamId));
        const [ended] = yield* tx
          .update(slackWorkspaces)
          .set({
            status: "disconnected",
            disconnectedAt: sql`now()`,
            disconnectReason: "slack",
            allowSharedChannels: false,
          })
          .where(
            and(
              eq(slackWorkspaces.slackTeamId, input.teamId),
              eq(slackWorkspaces.status, "connected"),
            ),
          )
          .returning({ workspaceId: slackWorkspaces.workspaceId })
          .pipe(Effect.mapError(toDatabaseError));
        if (ended === undefined) {
          return undefined;
        }
        const bot = yield* releaseBotOf(tx, ended.workspaceId);
        yield* tx
          .update(slackAccounts)
          .set(revokedBy("slack"))
          .where(
            and(
              eq(slackAccounts.workspaceId, ended.workspaceId),
              eq(slackAccounts.status, "connected"),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        yield* forgetSlackMembershipsOf(tx, ended.workspaceId, "all");
        yield* revokeSlackDmSyncsInTx(tx, ended.workspaceId, "account");
        yield* unlinkAllSlackLinks(tx, ended.workspaceId);
        const queued = yield* insertToRevoke(tx, bot);
        return { workspaceId: ended.workspaceId, queued };
      }),
    );
  }).pipe(Effect.withSpan("markSlackAppUninstalled"));

/**
 * The one way a dead token surfaces, for any call to Slack made with an
 * account's token (the server's `Slack.withAccountToken`) and for the
 * connection's view: Slack answered that the token is dead (`reason`
 * `slack`), or it no longer decrypts (`unreadable`). The account of
 * `workspaceId` and `userId` turns `revoked` with that reason, only while
 * it still holds the token whose IV is `tokenIv` (a token replaced
 * meanwhile is left alone). A dead token is dropped; an unreadable one
 * moves to the revocation queue, still encrypted, so that putting the old
 * key back within `slackRevokeGiveUpDays` lets the queue revoke it at
 * Slack (the account still asks to connect again: the token is no longer
 * its). When Slack ended the workspace's last connected account, the
 * workspace turns `disconnected` (by Slack) too: nothing could sync any
 * more, and its bot's token is queued. Answers what changed, and the
 * queued rows' ids.
 */
export const markSlackAccountDead = (input: {
  readonly workspaceId: string;
  readonly userId: string;
  readonly tokenIv: Uint8Array;
  readonly reason: "slack" | "unreadable";
}): Effect.Effect<
  {
    readonly accountRevoked: boolean;
    readonly workspaceDisconnected: boolean;
    readonly queued: ReadonlyArray<string>;
  },
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        // The lock order: the workspace's row before its accounts.
        const [workspace] = yield* tx
          .select({ status: slackWorkspaces.status })
          .from(slackWorkspaces)
          .where(eq(slackWorkspaces.workspaceId, input.workspaceId))
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        const ofThisToken = and(
          eq(slackAccounts.workspaceId, input.workspaceId),
          eq(slackAccounts.userId, input.userId),
          eq(slackAccounts.status, "connected"),
          eq(slackAccounts.tokenIv, input.tokenIv),
        );
        // Read as locked, since an `update ... returning` answers the emptied columns.
        const held = yield* tx
          .select(releasedColumns(slackAccounts))
          .from(slackAccounts)
          .where(ofThisToken)
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        if (held.length === 0) {
          return { accountRevoked: false, workspaceDisconnected: false, queued: [] };
        }
        yield* tx
          .update(slackAccounts)
          .set(revokedBy(input.reason))
          .where(ofThisToken)
          .pipe(Effect.mapError(toDatabaseError));
        yield* forgetSlackMembershipsOf(tx, input.workspaceId, slackUserIdsOf(held));
        yield* revokeSlackDmSyncsInTx(tx, input.workspaceId, "account", [input.userId]);
        if (input.reason === "unreadable") {
          const queued = yield* queueReleased(tx, held);
          return { accountRevoked: true, workspaceDisconnected: false, queued };
        }
        if (workspace?.status !== "connected") {
          return { accountRevoked: true, workspaceDisconnected: false, queued: [] };
        }
        const [stillConnected] = yield* tx
          .select({ userId: slackAccounts.userId })
          .from(slackAccounts)
          .where(
            and(
              eq(slackAccounts.workspaceId, input.workspaceId),
              eq(slackAccounts.status, "connected"),
            ),
          )
          .limit(1)
          .pipe(Effect.mapError(toDatabaseError));
        if (stillConnected !== undefined) {
          return { accountRevoked: true, workspaceDisconnected: false, queued: [] };
        }
        yield* tx
          .update(slackWorkspaces)
          .set({
            status: "disconnected",
            disconnectedAt: sql`now()`,
            disconnectReason: "slack",
            allowSharedChannels: false,
          })
          .where(eq(slackWorkspaces.workspaceId, input.workspaceId))
          .pipe(Effect.mapError(toDatabaseError));
        // The bot's token goes with the connection (the row is held: step 5).
        const bot = yield* releaseBotOf(tx, input.workspaceId);
        // As for an uninstall: every linked channel stops syncing.
        yield* unlinkAllSlackLinks(tx, input.workspaceId);
        const queued = yield* insertToRevoke(tx, bot);
        return { accountRevoked: true, workspaceDisconnected: true, queued };
      }),
    );
  }).pipe(Effect.withSpan("markSlackAccountDead"));

/**
 * The one way a dead bot token surfaces, for any call to Slack made with
 * the workspace's bot token (the server's `Slack.withBotToken`) and for
 * the connection's view: Slack answered that the token is dead (`slack`),
 * or it no longer decrypts (`unreadable`). The workspace's bot turns
 * `revoked`, only while it still holds the token whose IV is `tokenIv` (a
 * token replaced meanwhile is left alone), and the token moves to the
 * revocation queue, still encrypted (for an unreadable one, so the old key
 * put back can revoke it; a dead one settles at its first try). The
 * workspace stays connected. Answers whether the bot changed, and the
 * queued rows' ids. One row (step 5), then the queue (step 14).
 */
export const markSlackBotDead = (input: {
  readonly workspaceId: string;
  readonly tokenIv: Uint8Array;
}): Effect.Effect<
  { readonly botRevoked: boolean; readonly queued: ReadonlyArray<string> },
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!uuidShape.test(input.workspaceId)) {
      return { botRevoked: false, queued: [] };
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const released = yield* releaseBotOf(tx, input.workspaceId, input.tokenIv);
        if (released.length === 0) {
          return { botRevoked: false, queued: [] };
        }
        return { botRevoked: true, queued: yield* insertToRevoke(tx, released) };
      }),
    );
  }).pipe(Effect.withSpan("markSlackBotDead"));

/** The most attempts holding no token one sweep deletes; the next hour takes the rest. */
const attemptsPerSweep = 1000;

/** The most attempts still holding a token one sweep deletes, queueing their tokens. */
const pendingTokensPerSweep = 200;

/** Whether an attempt's one-time values have both expired, whatever it holds. */
const isExpiredAttempt = and(
  lt(slackOAuthAttempts.expiresAt, sql`now()`),
  or(
    isNull(slackOAuthAttempts.finishExpiresAt),
    lt(slackOAuthAttempts.finishExpiresAt, sql`now()`),
  ),
);

/**
 * Deletes attempts whose one-time values have both expired, oldest first:
 * at most {@link attemptsPerSweep} holding no token, and at most
 * {@link pendingTokensPerSweep} still holding one (approved at Slack and
 * never finished), whose tokens move to the revocation queue. Answers how
 * many it deleted, and the queued rows' ids. Both kinds are locked in one
 * statement, in `id` order, as {@link takeSlackTokensOf} locks a person's
 * attempts: two statements, one kind each, would lock one person's
 * attempts out of that order (one without a token, then one with a token
 * and a smaller id), and wait in a circle with a removal of that person.
 * `onlyWorkspaceIds` keeps it to those workspaces' attempts: tests share
 * one Postgres, and one test's sweep must not take another's.
 */
export const sweepSlackConnectAttempts = (
  options: { readonly onlyWorkspaceIds?: ReadonlyArray<string> } = {},
): Effect.Effect<
  { readonly deleted: number; readonly queued: ReadonlyArray<string> },
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const ofWorkspaces =
          options.onlyWorkspaceIds === undefined
            ? undefined
            : inArray(
                slackOAuthAttempts.workspaceId,
                options.onlyWorkspaceIds.filter((id) => uuidShape.test(id)),
              );
        // The oldest `limit` expired attempts of one kind, not locked.
        const oldestExpired = (holding: SQL, limit: number) =>
          tx
            .select({ id: slackOAuthAttempts.id })
            .from(slackOAuthAttempts)
            .where(and(isExpiredAttempt, holding, ofWorkspaces))
            .orderBy(asc(slackOAuthAttempts.expiresAt))
            .limit(limit);
        // Both kinds, locked in `id` order. The expiry is checked again on
        // each row as it is locked; what it holds is read then.
        const locked = yield* tx
          .select({ id: slackOAuthAttempts.id, ...attemptReleasedColumns })
          .from(slackOAuthAttempts)
          .where(
            and(
              isExpiredAttempt,
              or(
                inArray(
                  slackOAuthAttempts.id,
                  oldestExpired(isNull(slackOAuthAttempts.tokenCiphertext), attemptsPerSweep),
                ),
                inArray(slackOAuthAttempts.id, oldestExpired(holdsToken, pendingTokensPerSweep)),
              ),
            ),
          )
          .orderBy(asc(slackOAuthAttempts.id))
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        if (locked.length === 0) {
          return { deleted: 0, queued: [] };
        }
        yield* tx
          .delete(slackOAuthAttempts)
          .where(
            inArray(
              slackOAuthAttempts.id,
              locked.map((row) => row.id),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        const queued = yield* queueReleased(tx, locked);
        return { deleted: locked.length, queued };
      }),
    );
  }).pipe(Effect.withSpan("sweepSlackConnectAttempts"));

/** The most disconnected workspaces with a ready bot one sweep lets go of. */
const leftBotsPerSweep = 200;

/**
 * Lets go of the bot tokens a Worker from before the bot left ready on a
 * disconnected workspace (its disconnect or uninstall cleared only the
 * people's tokens): each such bot turns `revoked` and its token moves to
 * the revocation queue, at most {@link leftBotsPerSweep} a run, in one
 * transaction (the rows, step 5, skipping rows another write holds; then
 * the queue, step 14). Answers the queued rows' ids. `onlyWorkspaceIds`
 * keeps it to those workspaces, as the other sweeps do.
 */
export const releaseSlackBotsOfDisconnected = (
  options: { readonly onlyWorkspaceIds?: ReadonlyArray<string> } = {},
): Effect.Effect<ReadonlyArray<string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const left = and(
          eq(slackWorkspaces.botState, "ready"),
          eq(slackWorkspaces.status, "disconnected"),
          options.onlyWorkspaceIds === undefined
            ? undefined
            : inArray(
                slackWorkspaces.workspaceId,
                options.onlyWorkspaceIds.filter((id) => uuidShape.test(id)),
              ),
        );
        const held = yield* tx
          .select({
            workspaceId: slackWorkspaces.workspaceId,
            slackTeamId: slackWorkspaces.slackTeamId,
            botUserId: slackWorkspaces.botUserId,
            ciphertext: slackWorkspaces.botTokenCiphertext,
            iv: slackWorkspaces.botTokenIv,
            keyVersion: slackWorkspaces.botTokenKeyVersion,
          })
          .from(slackWorkspaces)
          .where(left)
          .orderBy(asc(slackWorkspaces.workspaceId))
          .limit(leftBotsPerSweep)
          .for("update", { skipLocked: true })
          .pipe(Effect.mapError(toDatabaseError));
        if (held.length === 0) {
          return [];
        }
        yield* tx
          .update(slackWorkspaces)
          .set(botRevoked)
          .where(
            and(
              left,
              inArray(
                slackWorkspaces.workspaceId,
                held.map((row) => row.workspaceId),
              ),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        return yield* insertToRevoke(
          tx,
          held.flatMap((row) => {
            const token = tokenOf(row);
            return token === undefined || row.botUserId === null
              ? []
              : [
                  botToRevoke({
                    workspaceId: row.workspaceId,
                    slackTeamId: row.slackTeamId,
                    botUserId: row.botUserId,
                    token,
                  }),
                ];
          }),
        );
      }),
    );
  }).pipe(Effect.withSpan("releaseSlackBotsOfDisconnected"));

/** The most queued tokens one claim takes: one `auth.revoke` call each. */
export const revokesPerClaim = 50;

/** How long a claimed row waits before another run may claim it again. */
const claimLeaseMinutes = 5;

/** How long Zeke tries to revoke a token before it gives up on it. */
export const slackRevokeGiveUpDays = 7;

/**
 * A queued token a claim handed the server to revoke at Slack: a
 * person's, encrypted for its workspace and `userId`, or the Zeke Sync
 * bot's, encrypted for its workspace and `slackTeamId` (its `userId` is
 * empty).
 */
export type ClaimedSlackRevoke = {
  readonly id: string;
  readonly workspaceId: string;
  readonly userId: string;
  readonly token: EncryptedSlackToken;
  /** How many times it has been claimed, this claim included: for the backoff. */
  readonly tries: number;
} & ({ readonly kind: "user" } | { readonly kind: "bot"; readonly slackTeamId: string });

/**
 * Takes queued tokens to revoke now, in one transaction: those due
 * (`next_try_at` passed), at most {@link revokesPerClaim}, oldest due
 * first, only the rows `ids` names when given (the background revocation
 * right after a queueing), and skipping rows another claim holds. A row
 * whose Slack user of that team is live at this moment (connected in any
 * workspace, or held by an attempt waiting to finish: see the header) is
 * forgotten, not handed out. Each row handed out is claimed for
 * {@link claimLeaseMinutes}, so a run that stops halfway leaves it for the
 * next. Without `ids` (the sweep) it first deletes the rows queued more
 * than {@link slackRevokeGiveUpDays} ago. `onlyWorkspaceIds` keeps it to
 * the rows of those workspaces: tests share one Postgres, and one test's
 * sweep must not revoke another's tokens. Answers the rows to revoke, and
 * how many it forgot and gave up.
 */
export const claimSlackTokensToRevoke = (options: {
  readonly ids?: ReadonlyArray<string>;
  readonly onlyWorkspaceIds?: ReadonlyArray<string>;
}): Effect.Effect<
  {
    readonly claimed: ReadonlyArray<ClaimedSlackRevoke>;
    readonly forgotten: number;
    readonly gaveUp: number;
  },
  DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const { ids } = options;
    if (ids !== undefined && ids.length === 0) {
      return { claimed: [], forgotten: 0, gaveUp: 0 };
    }
    const drizzle = drizzleOf(yield* Database);
    const ofWorkspaces =
      options.onlyWorkspaceIds === undefined
        ? undefined
        : inArray(
            slackTokensToRevoke.workspaceId,
            options.onlyWorkspaceIds.filter((id) => uuidShape.test(id)),
          );
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const gaveUp =
          ids !== undefined
            ? []
            : yield* tx
                .delete(slackTokensToRevoke)
                .where(
                  and(
                    lt(
                      slackTokensToRevoke.queuedAt,
                      sql`now() - interval '${sql.raw(String(slackRevokeGiveUpDays))} days'`,
                    ),
                    ofWorkspaces,
                  ),
                )
                .returning({ id: slackTokensToRevoke.id })
                .pipe(Effect.mapError(toDatabaseError));
        const queue = slackTokensToRevoke;
        // Named with its table: Drizzle leaves the table out in a statement of
        // one table, where the subqueries would read them as their own columns.
        const team = sql`slack_tokens_to_revoke.slack_team_id`;
        const user = sql`slack_tokens_to_revoke.slack_user_id`;
        // A bot's: that bot user ready on a connected row of the team, or
        // held by an attempt waiting to finish (the same grant).
        const live = sql<boolean>`(case when slack_tokens_to_revoke.kind = 'bot' then (exists (select 1 from ${slackWorkspaces} as ready where ready.status = 'connected' and ready.bot_state = 'ready' and ready.slack_team_id = ${team} and ready.bot_user_id = ${user}) or exists (select 1 from ${slackOAuthAttempts} as waiting where waiting.bot_token_ciphertext is not null and waiting.token_ciphertext is not null and waiting.slack_team_id = ${team} and waiting.bot_user_id = ${user} and waiting.finish_expires_at > now())) else (exists (select 1 from ${slackAccounts} as held where held.status = 'connected' and held.slack_team_id = ${team} and held.slack_user_id = ${user}) or exists (select 1 from ${slackOAuthAttempts} as waiting where waiting.token_ciphertext is not null and waiting.slack_team_id = ${team} and waiting.slack_user_id = ${user} and waiting.finish_expires_at > now())) end)`;
        const due = yield* tx
          .select({
            id: queue.id,
            kind: queue.kind,
            workspaceId: queue.workspaceId,
            userId: queue.userId,
            slackTeamId: queue.slackTeamId,
            ciphertext: queue.tokenCiphertext,
            iv: queue.tokenIv,
            keyVersion: queue.tokenKeyVersion,
            tries: queue.tries,
            live,
          })
          .from(queue)
          .where(
            and(
              lte(queue.nextTryAt, sql`now()`),
              ids === undefined ? undefined : inArray(queue.id, [...ids]),
              ofWorkspaces,
            ),
          )
          .orderBy(asc(queue.nextTryAt))
          .limit(revokesPerClaim)
          .for("update", { skipLocked: true })
          .pipe(Effect.mapError(toDatabaseError));
        const forgotten = due.filter((row) => row.live).map((row) => row.id);
        const toRevoke = due.filter((row) => !row.live);
        if (forgotten.length > 0) {
          yield* tx
            .delete(queue)
            .where(inArray(queue.id, forgotten))
            .pipe(Effect.mapError(toDatabaseError));
        }
        if (toRevoke.length > 0) {
          yield* tx
            .update(queue)
            .set({
              nextTryAt: sql`now() + interval '${sql.raw(String(claimLeaseMinutes))} minutes'`,
              tries: sql`${queue.tries} + 1`,
            })
            .where(
              inArray(
                queue.id,
                toRevoke.map((row) => row.id),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
        }
        return {
          claimed: toRevoke.map((row): ClaimedSlackRevoke => {
            const common = {
              id: row.id,
              workspaceId: row.workspaceId,
              userId: row.userId,
              token: { ciphertext: row.ciphertext, iv: row.iv, keyVersion: row.keyVersion },
              tries: row.tries + 1,
            };
            // A bot's row always has its team (the queue's check).
            return row.kind === "bot"
              ? { ...common, kind: "bot", slackTeamId: row.slackTeamId ?? "" }
              : { ...common, kind: "user" };
          }),
          forgotten: forgotten.length,
          gaveUp: gaveUp.length,
        };
      }),
    );
  }).pipe(Effect.withSpan("claimSlackTokensToRevoke"));

/**
 * Settles a claimed token: `done` deletes it (Slack revoked it, or said
 * it was dead already), `retryInSeconds` makes it due again that many
 * seconds from now (a token that does not decrypt too: the old key may
 * come back before the claim gives up on it).
 */
export const settleSlackTokenRevoke = (
  id: string,
  outcome: { readonly kind: "done" } | { readonly kind: "retry"; readonly retryInSeconds: number },
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    if (outcome.kind === "done") {
      yield* drizzle
        .delete(slackTokensToRevoke)
        .where(eq(slackTokensToRevoke.id, id))
        .pipe(Effect.mapError(toDatabaseError));
      return;
    }
    const seconds = Math.max(1, Math.round(outcome.retryInSeconds));
    yield* drizzle
      .update(slackTokensToRevoke)
      .set({ nextTryAt: sql`now() + make_interval(secs => ${seconds})` })
      .where(eq(slackTokensToRevoke.id, id))
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("settleSlackTokenRevoke"));
