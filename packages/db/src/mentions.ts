import { type MentionClaims, mentionsNothing } from "@zeke/shared/mentionClaims";
import { maxMentionedPeople } from "@zeke/shared/mentionTokens";
import { unreadCountCap } from "@zeke/shared/unreadCounts";
import { canSeeSlackPeople } from "@zeke/shared/workspacePermissions";
import {
  and,
  type AnyColumn,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  notInArray,
  type SQL,
  sql,
} from "drizzle-orm";
import { Effect, Schema } from "effect";
import { type DatabaseError, type Transaction, toDatabaseError } from "./Database.ts";
import type { ChannelScope } from "./channels.ts";
import {
  channelMembers,
  type ChannelKind,
  messageMentions,
  slackPeople,
  type StoredMentions,
  workspaceMembers,
  type WorkspaceRole,
} from "./schema.ts";
import { findMentionableChannelSlackPeople } from "./slack/slackChannelPeople.ts";
import { activeMember, uuidShape } from "./workspaces.ts";

/**
 * Mentions: what a message mentions, resolved from our rows when it is
 * sent, and who it counts for (see `messageMentions` in `schema.ts` for
 * why there are two forms). The tokens in the text (`mentionTokens.ts` in
 * `@zeke/shared`) are only claims, read by a pure parser in the send:
 *
 * - `<@id>` mentions a person only when that id is an active member of the
 *   message's workspace at that moment; otherwise the token stays plain
 *   text, never an error. It counts for them (a `message_mentions` row)
 *   only when they are in the channel then and did not write it: someone
 *   mentioned who is not in the channel is shown, not counted, and not
 *   added to it.
 * - `<!channel>` and `<!here>` mention only in a channel, never in a
 *   conversation. `<!channel>` counts for everyone in the channel but the
 *   author; `<!here>` for those of them online, a list the server asked the
 *   workspace's room for before the send. In a plain thread reply (not also
 *   sent to the channel) neither counts for anyone, though both still show.
 *
 * - `<@id>` of a Slack person's own id (`slack_people.id`, a UUID) names
 *   someone only in Slack. The Slack writer honours any non-forgotten
 *   Slack person of the workspace; a Zeke send or edit honours active
 *   (`kind = 'person'`, not deleted, not forgotten, non-null `slack_user_id`)
 *   Slack people within the channel's scope (for a Slack-bridged DM, strictly
 *   its `conversation_slack_people`; for a linked named channel, internal
 *   roster teammates or this channel's participants for non-guests, and only
 *   this channel's participants for guests); a Zeke edit in an unlinked
 *   channel keeps the ones the message already named and adds no other
 *   ({@link SlackPeopleRule}). It is stored apart (`slackPeople`) and counts
 *   for nobody: no `message_mentions` row, no notice, no thread follow. In an
 *   unlinked pure-Zeke channel send, the same token stays plain (`@unknown`).
 *
 * At most `maxMentionedPeople` people a message: more is refused before
 * anything is read ({@link TooManyMentions}).
 *
 * An edit changes only the rows its new text adds or takes away
 * ({@link rewriteMentionRows}); each row it adds keeps the edit's change
 * number, so the app tells only the people that edit newly reached.
 *
 * Cost, which the send path depends on: a message with no token adds no
 * statement at all (the parser decides, and the insert carries a null). One
 * with tokens adds at most one statement to resolve the people against the
 * workspace's members, and one insert-select per kind of row (people,
 * `<!channel>`, `<!here>`), the last two each skipped when there is nothing
 * for it to write.
 */

/** A message names more than `maxMentionedPeople` people: refused. */
export class TooManyMentions extends Schema.TaggedError<
  TooManyMentions,
  { readonly brand: unique symbol }
>()("TooManyMentions", {}) {}

/** Refuses `claims` that name more than `maxMentionedPeople` people. */
export const checkMentionClaims = (claims: MentionClaims) =>
  claims.userIds.length > maxMentionedPeople ? Effect.fail(new TooManyMentions()) : Effect.void;

/**
 * Who a message's mentions counted for, from the rows a send wrote: the
 * people mentioned by name who got a row, whether `<!channel>` gave anyone
 * one, and whether `<!here>` did. What the live notice says (`mentions` in
 * `LiveChannelMessage`), never any text.
 */
export interface MentionRowsWritten {
  readonly userIds: ReadonlyArray<string>;
  readonly channel: boolean;
  readonly here: boolean;
}

/**
 * Where a Zeke writer may newly mention active Slack-only people (`zeke-slack`):
 *
 * - `workspace`: non-guest in a Slack-linked named channel — active internal
 *   roster teammates of `slackTeamId` OR active Slack people in this channel's
 *   recent window (never external contacts from other private channels or DMs);
 * - `channel`: guest in a Slack-linked named channel — only active Slack people
 *   in this channel's recent window;
 * - `listed`: Slack-bridged conversation (synced or unlinked) — only its own
 *   `conversation_slack_people` ids.
 */
export type ZekeSlackScope =
  | { readonly kind: "workspace"; readonly slackTeamId: string }
  | { readonly kind: "channel" }
  | { readonly kind: "listed"; readonly ids: ReadonlyArray<string> };

/**
 * Which claimed ids that name no member may name someone only in Slack:
 *
 * - `none`, a Zeke send in an unlinked channel/DM: no id does;
 * - `slack-writer`, a message written from Slack's text (live, the history
 *   copy, the pickup): an id that is a Slack person of the message's
 *   workspace, read from `slack_people` by its primary key (none forgotten);
 * - `kept`, a Zeke edit in an unlinked channel/DM: only the ones the
 *   message already named (`ids`, its `slackPeople` before the edit), so an
 *   edit can keep a Slack person's chip after unlinking but never add one;
 * - `zeke-slack`, a Zeke send or edit in a Slack-linked named channel or
 *   Slack-bridged conversation: keeps `keptIds` (for edits), and resolves
 *   fresh UUID claims within `scope` (`kind = 'person'`, not deleted, not
 *   forgotten, non-null `slack_user_id`).
 */
export type SlackPeopleRule =
  | { readonly kind: "none" }
  | { readonly kind: "slack-writer" }
  | { readonly kind: "kept"; readonly ids: ReadonlyArray<string> }
  | {
      readonly kind: "zeke-slack";
      readonly keptIds: ReadonlyArray<string>;
      readonly scope: ZekeSlackScope;
    };

/** A Zeke send's rule in an unlinked channel: no claimed id names someone only in Slack. */
export const noSlackPeople: SlackPeopleRule = { kind: "none" };

/** The Slack writer's rule: a claimed id that is a Slack person of the workspace names them. */
export const slackWriterPeople: SlackPeopleRule = { kind: "slack-writer" };

/**
 * The Slack-people rule for a Zeke send or edit:
 * - In a conversation (`conversationSlackPersonIds` present), only the
 *   conversation's own Slack-only participants may be newly mentioned (never
 *   workspace-wide or external contacts from other channels/DMs).
 * - In an actively synced named channel, non-guests may mention active internal
 *   roster teammates or this channel's participants; guests only this channel's
 *   participants.
 * - Previously mentioned Slack people on edits (`kept`) are always preserved.
 */
export const slackPeopleRuleForZeke = (input: {
  readonly sync: { readonly isDm: boolean; readonly slackTeamId: string } | undefined;
  readonly role: WorkspaceRole;
  readonly conversationSlackPersonIds?: ReadonlyArray<string> | undefined;
  readonly kept?: StoredMentions | null | undefined;
}): SlackPeopleRule => {
  const keptIds = input.kept?.slackPeople ?? [];
  if (input.conversationSlackPersonIds !== undefined) {
    if (input.conversationSlackPersonIds.length > 0) {
      return {
        kind: "zeke-slack",
        keptIds,
        scope: { kind: "listed", ids: input.conversationSlackPersonIds },
      };
    }
    return keptIds.length > 0 ? { kind: "kept", ids: keptIds } : noSlackPeople;
  }
  if (input.sync !== undefined && !input.sync.isDm) {
    return {
      kind: "zeke-slack",
      keptIds,
      scope: canSeeSlackPeople(input.role)
        ? { kind: "workspace", slackTeamId: input.sync.slackTeamId }
        : { kind: "channel" },
    };
  }
  return keptIds.length > 0 ? { kind: "kept", ids: keptIds } : noSlackPeople;
};

/** Whether `mentions` shows nothing at all: no member, no broadcast and nobody only in Slack. */
const storesNothing = (mentions: StoredMentions) =>
  mentionsNothing(mentions) && (mentions.slackPeople ?? []).length === 0;

/** The active members of the workspace among `userIds`, in one statement; none asked for none. */
const activeMembersAmong = (
  tx: Transaction,
  access: ChannelScope,
  userIds: ReadonlyArray<string>,
): Effect.Effect<ReadonlySet<string>, DatabaseError> =>
  userIds.length === 0
    ? Effect.succeed(new Set<string>())
    : tx
        .select({ userId: workspaceMembers.userId })
        .from(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.workspaceId, access.workspaceId),
            inArray(workspaceMembers.userId, [...userIds]),
            activeMember,
          ),
        )
        .pipe(
          Effect.mapError(toDatabaseError),
          Effect.map((rows) => new Set(rows.map((row) => row.userId))),
        );

/**
 * The ids among `candidates` (claimed, and no active member) that name
 * someone only in Slack by `rule`: for `slack-writer` and `zeke-slack`,
 * one statement through `slack_people`'s primary key, only for ids of a
 * UUID's shape, and none when no candidate has it.
 */
const slackPeopleAmong = (
  tx: Transaction,
  access: ChannelScope,
  candidates: ReadonlyArray<string>,
  rule: SlackPeopleRule,
): Effect.Effect<ReadonlySet<string>, DatabaseError> => {
  if (rule.kind === "none") {
    return Effect.succeed(new Set<string>());
  }
  if (rule.kind === "kept") {
    const kept = new Set(rule.ids);
    return Effect.succeed(new Set(candidates.filter((id) => kept.has(id))));
  }
  const keptSet = rule.kind === "zeke-slack" ? new Set(rule.keptIds) : undefined;
  const matched = new Set(keptSet === undefined ? [] : candidates.filter((id) => keptSet.has(id)));
  const listedSet =
    rule.kind === "zeke-slack" && rule.scope.kind === "listed"
      ? new Set(rule.scope.ids)
      : undefined;
  const fresh = [
    ...new Set(
      candidates.filter(
        (id) =>
          (keptSet === undefined || !keptSet.has(id)) &&
          uuidShape.test(id) &&
          (listedSet === undefined || listedSet.has(id)),
      ),
    ),
  ];
  if (fresh.length === 0) {
    return Effect.succeed(matched);
  }
  const addFound = (ids: ReadonlyArray<string>): ReadonlySet<string> => {
    for (const id of ids) {
      matched.add(id);
    }
    return matched;
  };
  if (rule.kind === "zeke-slack" && rule.scope.kind !== "listed") {
    return findMentionableChannelSlackPeople(tx, access, fresh, rule.scope).pipe(
      Effect.map(addFound),
    );
  }
  // `slack-writer` honours any non-forgotten Slack person of the workspace;
  // `zeke-slack` with `listed` (a Slack-bridged DM) additionally requires an
  // active person with a Slack user id.
  return tx
    .select({ id: slackPeople.id })
    .from(slackPeople)
    .where(
      and(
        eq(slackPeople.workspaceId, access.workspaceId),
        inArray(slackPeople.id, fresh),
        isNull(slackPeople.forgottenAt),
        ...(rule.kind === "zeke-slack"
          ? [
              eq(slackPeople.kind, "person"),
              eq(slackPeople.deleted, false),
              isNotNull(slackPeople.slackUserId),
            ]
          : []),
      ),
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((rows) => addFound(rows.map((row) => row.id))),
    );
};

/** One message's mentions from the members and Slack people found: `null` when nothing shows. */
const mentionsFrom = (
  claims: MentionClaims,
  isChannel: boolean,
  active: ReadonlySet<string>,
  inSlack: ReadonlySet<string>,
): StoredMentions | null => {
  const slack = claims.userIds.filter((userId) => !active.has(userId) && inSlack.has(userId));
  const mentions: StoredMentions = {
    userIds: claims.userIds.filter((userId) => active.has(userId)),
    channel: isChannel && claims.channel,
    here: isChannel && claims.here,
    ...(slack.length === 0 ? {} : { slackPeople: slack }),
  };
  return storesNothing(mentions) ? null : mentions;
};

/**
 * What `claims` mention in the channel `access` names, of kind `kind`, from
 * our rows: `null` when nothing counts. The people are the claimed ids that
 * are active members of the workspace now, read in one statement (none when
 * no person is claimed), in the order they were claimed; then, by
 * `slackPeople` ({@link SlackPeopleRule}), the claimed ids left that name
 * someone only in Slack, at most one statement more. Inside the send's
 * transaction, after its locks.
 */
export const resolveMentions = (
  tx: Transaction,
  access: ChannelScope,
  claims: MentionClaims,
  kind: ChannelKind,
  slackPeopleRule: SlackPeopleRule,
): Effect.Effect<StoredMentions | null, DatabaseError> =>
  Effect.gen(function* () {
    if (mentionsNothing(claims)) {
      return null;
    }
    const active = yield* activeMembersAmong(tx, access, claims.userIds);
    const inSlack = yield* slackPeopleAmong(
      tx,
      access,
      claims.userIds.filter((userId) => !active.has(userId)),
      slackPeopleRule,
    );
    return mentionsFrom(claims, kind === "channel", active, inSlack);
  });

/**
 * {@link resolveMentions} for many messages at once (a history copy's
 * step): one statement for every person any of them claims, one more for
 * the Slack people by `slackPeople`, then each message's mentions built
 * from them, in the order of `claimsOf`. None when no person is claimed.
 */
export const resolveMentionsOfMany = (
  tx: Transaction,
  access: ChannelScope,
  claimsOf: ReadonlyArray<MentionClaims>,
  kind: ChannelKind,
  slackPeopleRule: SlackPeopleRule,
): Effect.Effect<ReadonlyArray<StoredMentions | null>, DatabaseError> =>
  Effect.gen(function* () {
    const claimed = [...new Set(claimsOf.flatMap((claims) => claims.userIds))];
    const active = yield* activeMembersAmong(tx, access, claimed);
    const inSlack = yield* slackPeopleAmong(
      tx,
      access,
      claimed.filter((userId) => !active.has(userId)),
      slackPeopleRule,
    );
    const isChannel = kind === "channel";
    return claimsOf.map((claims) =>
      mentionsNothing(claims) ? null : mentionsFrom(claims, isChannel, active, inSlack),
    );
  });

/** The message whose `message_mentions` rows are written. */
interface MentionedMessage {
  readonly messageId: string;
  readonly sequence: number;
  /** `null` for a message from Slack by someone matched to no member. */
  readonly authorUserId: string | null;
}

/**
 * Inserts a `message_mentions` row of `message` for each person in the
 * channel now whom `who` picks (all of them for none), but its author, in
 * one insert-select from `channel_members`, and answers who got one. A
 * person who already has a row keeps it, with its `change`, and is not in
 * the answer (`on conflict do nothing`). `change` is the edit's change
 * number for the rows an edit adds, `null` for a send's.
 */
const insertMentionRows = (
  tx: Transaction,
  access: ChannelScope,
  message: MentionedMessage,
  change: number | null,
  who: SQL | undefined,
) =>
  tx
    .insert(messageMentions)
    .select(
      tx
        .select({
          workspaceId: sql`${access.workspaceId}::uuid`.as("workspace_id"),
          channelId: sql`${access.channelId}::uuid`.as("channel_id"),
          messageId: sql`${message.messageId}::uuid`.as("message_id"),
          sequence: sql`${message.sequence}::bigint`.as("sequence"),
          userId: channelMembers.userId,
          change: sql`${change}::bigint`.as("change"),
        })
        .from(channelMembers)
        .where(
          and(
            eq(channelMembers.workspaceId, access.workspaceId),
            eq(channelMembers.channelId, access.channelId),
            message.authorUserId === null
              ? undefined
              : ne(channelMembers.userId, message.authorUserId),
            who,
          ),
        ),
    )
    .onConflictDoNothing()
    .returning({ userId: messageMentions.userId })
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map((rows) => rows.map((row) => row.userId)),
    );

/**
 * Writes the `message_mentions` rows of a message just inserted, each kind
 * in one insert-select from `channel_members`, so only people in the
 * channel now get one, and never `authorUserId`: the people `mentions`
 * names; for `<!channel>` everyone in the channel; for `<!here>` those in
 * it among `onlineUserIds` (skipped when `<!channel>` already gave everyone
 * one, or nobody is online). A plain reply (`isPlainReply`) writes no row
 * for either broadcast. A person a broadcast reaches who also got a row by
 * name keeps the one row (`on conflict do nothing`). Inside the send's
 * transaction.
 */
export const writeMentionRows = (
  tx: Transaction,
  access: ChannelScope,
  input: MentionedMessage & {
    readonly mentions: StoredMentions;
    readonly isPlainReply: boolean;
    readonly onlineUserIds: ReadonlyArray<string>;
  },
): Effect.Effect<MentionRowsWritten, DatabaseError> =>
  Effect.gen(function* () {
    const { mentions } = input;
    const people =
      mentions.userIds.length === 0
        ? []
        : yield* insertMentionRows(
            tx,
            access,
            input,
            null,
            inArray(channelMembers.userId, [...mentions.userIds]),
          );
    const broadcasts = !input.isPlainReply;
    const channel =
      broadcasts && mentions.channel
        ? yield* insertMentionRows(tx, access, input, null, undefined)
        : [];
    const here =
      broadcasts && mentions.here && !mentions.channel && input.onlineUserIds.length > 0
        ? yield* insertMentionRows(
            tx,
            access,
            input,
            null,
            inArray(channelMembers.userId, [...input.onlineUserIds]),
          )
        : [];
    return {
      userIds: inOrderOf(mentions.userIds, people),
      channel: channel.length > 0,
      here: here.length > 0,
    };
  });

/** What {@link rewriteMentionRows} did to a message's rows. */
export interface MentionRowsRewritten {
  /** Who got a new row, in the shape a send answers; nobody had it before. */
  readonly added: MentionRowsWritten;
  /** Whether the edit took any row away, so someone's mention count dropped. */
  readonly removed: boolean;
}

/**
 * The people of `written` in the order `named` has them: an insert
 * returns its rows in no fixed order, and what a write tells must equal
 * what a retry reads back (`mentionRowsOfChange`), which follows the
 * text's order.
 */
const inOrderOf = (
  named: ReadonlyArray<string>,
  written: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const rows = new Set(written);
  return named.filter((userId) => rows.has(userId));
};

const mentionsNone: StoredMentions = { userIds: [], channel: false, here: false };

/**
 * Brings the `message_mentions` rows of an edited message in line with
 * its new text, inside the edit's transaction, after its locks. `before`
 * is what the message mentioned (`messages.mentions` before the edit),
 * `after` what the new text mentions, as {@link resolveMentions} read it.
 *
 * Only what the edit changes is touched, and every row it adds keeps the
 * edit's `change`, so an app told of the edit notifies only the people
 * whose row this edit added (a row kept keeps its own `change`):
 *
 * - A row stays when its person is still claimed: named in the new text,
 *   or reached by a broadcast it keeps. `<!channel>` kept keeps every row.
 *   `<!here>` kept (with no `<!channel>` before) keeps every row too,
 *   since who was online when it first counted cannot be read back, even
 *   the row of someone whose name the edit took out (it may be the
 *   `<!here>` that gave it). A text that now says `<!here>` where it said
 *   `<!channel>` keeps the rows of the people online now (`onlineUserIds`).
 *   Every other row is deleted, in one statement: its mention no longer
 *   counts, and the person's mention count drops.
 * - A row is added, as a send adds one (in the channel now, never the
 *   author, at the message's own sequence), only for what the edit newly
 *   claims and only to someone with none: a person named now and not
 *   before, everyone for `<!channel>` new to the text, and the people
 *   online now for `<!here>` new to the text (neither for a plain reply,
 *   as at a send; nobody when the room could not say who is online).
 *   `<!here>` added where `<!channel>` was adds nobody: they all kept one.
 *
 * Cost: a text that mentions nothing before and after runs no statement;
 * otherwise at most one delete and one insert-select per kind of row, each
 * skipped when it has nothing to do, however many people are named.
 *
 * A row's sequence is the message's, so a new mention of a message the
 * person has already read past counts in no mention count; it still says
 * who it reached in the answer, for the live notice.
 */
export const rewriteMentionRows = (
  tx: Transaction,
  access: ChannelScope,
  input: MentionedMessage & {
    /** The edit's change number, which every row it adds keeps. */
    readonly change: number;
    readonly before: StoredMentions | null;
    readonly after: StoredMentions | null;
    readonly isPlainReply: boolean;
    readonly onlineUserIds: ReadonlyArray<string>;
  },
): Effect.Effect<MentionRowsRewritten, DatabaseError> =>
  Effect.gen(function* () {
    const before = input.before ?? mentionsNone;
    const after = input.after ?? mentionsNone;
    const broadcasts = !input.isPlainReply;
    const channelBefore = broadcasts && before.channel;
    const hereBefore = broadcasts && before.here;
    const channelAfter = broadcasts && after.channel;
    const hereAfter = broadcasts && after.here && !channelAfter;
    const namedAfter = new Set(after.userIds);
    const namedBefore = new Set(before.userIds);

    const keepsEveryRow = channelAfter || (hereAfter && hereBefore && !channelBefore);
    const mayHaveLostRows =
      before.userIds.some((userId) => !namedAfter.has(userId)) || channelBefore || hereBefore;
    let removed = false;
    if (!keepsEveryRow && mayHaveLostRows) {
      const kept = [...after.userIds, ...(hereAfter ? input.onlineUserIds : [])];
      const deleted = yield* tx
        .delete(messageMentions)
        .where(
          and(
            eq(messageMentions.messageId, input.messageId),
            eq(messageMentions.channelId, access.channelId),
            eq(messageMentions.workspaceId, access.workspaceId),
            kept.length === 0 ? undefined : notInArray(messageMentions.userId, kept),
          ),
        )
        .returning({ userId: messageMentions.userId })
        .pipe(Effect.mapError(toDatabaseError));
      removed = deleted.length > 0;
    }

    const newlyNamed = after.userIds.filter((userId) => !namedBefore.has(userId));
    const people =
      newlyNamed.length === 0
        ? []
        : yield* insertMentionRows(
            tx,
            access,
            input,
            input.change,
            inArray(channelMembers.userId, newlyNamed),
          );
    const channel =
      channelAfter && !channelBefore
        ? yield* insertMentionRows(tx, access, input, input.change, undefined)
        : [];
    const here =
      hereAfter && !hereBefore && !channelBefore && input.onlineUserIds.length > 0
        ? yield* insertMentionRows(
            tx,
            access,
            input,
            input.change,
            inArray(channelMembers.userId, [...input.onlineUserIds]),
          )
        : [];
    return {
      added: {
        userIds: inOrderOf(newlyNamed, people),
        channel: channel.length > 0,
        here: here.length > 0,
      },
      removed,
    };
  });

/**
 * Who change `change` of message `messageId` newly made it count as a
 * mention for, read back from the rows that edit added (each keeps the
 * edit's change: {@link rewriteMentionRows}), as that edit's
 * `MentionRowsRewritten.added` said it: the people named in `stored` (the
 * message's mentions now) whose row it added, and, when it added a row for
 * anyone else, the broadcast that did (`<!channel>` when the text says it,
 * else `<!here>`). For telling the room again after a retry of that edit
 * whose first notice may have been lost. At most two statements, by the
 * primary key's `message_id` (the second stops at one row), and none when
 * the message mentions nothing.
 */
export const mentionRowsOfChange = (
  tx: Transaction,
  access: ChannelScope,
  input: {
    readonly messageId: string;
    readonly change: number;
    readonly stored: StoredMentions | null;
  },
): Effect.Effect<MentionRowsWritten, DatabaseError> =>
  Effect.gen(function* () {
    const stored = input.stored ?? mentionsNone;
    const rowsOfChange = and(
      eq(messageMentions.messageId, input.messageId),
      eq(messageMentions.channelId, access.channelId),
      eq(messageMentions.workspaceId, access.workspaceId),
      eq(messageMentions.change, input.change),
    );
    const named =
      stored.userIds.length === 0
        ? []
        : yield* tx
            .select({ userId: messageMentions.userId })
            .from(messageMentions)
            .where(and(rowsOfChange, inArray(messageMentions.userId, [...stored.userIds])))
            .pipe(Effect.mapError(toDatabaseError));
    const namedIds = new Set(named.map((row) => row.userId));
    const broadcast =
      !stored.channel && !stored.here
        ? []
        : yield* tx
            .select({ userId: messageMentions.userId })
            .from(messageMentions)
            .where(
              and(
                rowsOfChange,
                stored.userIds.length === 0
                  ? undefined
                  : notInArray(messageMentions.userId, [...stored.userIds]),
              ),
            )
            .limit(1)
            .pipe(Effect.mapError(toDatabaseError));
    const reachedOthers = broadcast.length > 0;
    return {
      userIds: stored.userIds.filter((userId) => namedIds.has(userId)),
      channel: reachedOthers && stored.channel,
      here: reachedOthers && !stored.channel && stored.here,
    };
  });

/**
 * How many mentions of the person whose `channel_members` row the outer
 * query reads are past their read position, at most `unreadCountCap`:
 * their `message_mentions` rows in the channel with a later sequence, read
 * through `message_mentions_count_idx`. Every row counts (a plain reply's
 * too), and none is ever the person's own message.
 */
export const mentionCountOf = (row: {
  readonly channelId: AnyColumn | SQL;
  readonly userId: AnyColumn | SQL;
  readonly lastReadSequence: AnyColumn | SQL;
}) =>
  sql<number>`(select count(*) from (
    select 1 from ${messageMentions}
    where ${messageMentions.channelId} = ${row.channelId}
      and ${messageMentions.userId} = ${row.userId}
      and ${messageMentions.sequence} > ${row.lastReadSequence}
    limit ${sql.raw(String(unreadCountCap))}
  ) as mentioned)`.mapWith(Number);
