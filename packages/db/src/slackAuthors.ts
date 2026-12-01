import { and, asc, eq, gt, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import { latestChangeOf } from "./latestSequence.ts";
import {
  type ChannelVisibility,
  channels,
  messages,
  slackPeople,
  slackReactions,
  workspaceMembers,
} from "./schema.ts";
import { lockSlackOf } from "./slackLock.ts";
import { activeMember, uuidShape } from "./workspaces.ts";

/**
 * A Slack person's messages follow their match: a matched person's Slack
 * messages show as that member everywhere, copied history included, and
 * someone matched to nobody shows as only in Slack.
 *
 * A message from Slack stores its member (`author_user_id`, the active
 * member matched when it was written, so unread counts, edits and
 * notifications treat it as theirs) beside its Slack person
 * (`slack_author_id`). When a person's match changes (an email, their own
 * Slack account, an admin's match or "Not in Zeke", a deleted person),
 * every write of `slack_people.matched_user_id` sets the person's
 * `authors_due`, and {@link rewriteSlackAuthors} gives their messages the
 * new author in bounded batches, then clears the flag.
 *
 * - The new author is the active member matched now, else nobody (only in
 *   Slack), read again in every batch under the person's share lock after
 *   the channel's (`lockMatchedMember`, the order every Slack message
 *   write takes): a match that changed since the pass read it writes
 *   nothing, and the pass leaves the person for the next one, which reads
 *   it afresh (the change set the flag again).
 * - Each batch locks one channel row (step 2 of the lock order in the
 *   header of `slackConnections.ts`), checks each row again under it, and
 *   stamps every row it changes with one more of the channel's change
 *   numbers, as an edit does, so apps read the new author through the
 *   changed rows (`?changedAfter=`). A row of each batch is found through
 *   `messages_slack_author_idx` `(slack_author_id, author_user_id)`, so a
 *   batch reads index entries of that one person, never the channel.
 * - The person's reactions from Slack (`slack_reactions`, keyed by the
 *   Slack person whatever their match) follow the same way: their
 *   `user_id`, the member they count as, becomes the member matched now,
 *   or `null`, in the same bounded batches through
 *   `slack_reactions_slack_person_idx`, each message stamped. A reaction
 *   stays the Slack person's row throughout, so taking it back in Slack
 *   finds it whatever the match did.
 * - A new name, display name or picture of someone only in Slack shows
 *   on their messages through a read, but an app keeps the messages it
 *   read: every such change gives the person a fresh `names_due` token
 *   and `authors_due` (`upsertPeople` in `slackPeople.ts`), and the pass
 *   stamps their messages with no member author with new change numbers,
 *   in the same bounded batches, by message id. Their reactions and the
 *   repliers of threads they replied in are not stamped: those names
 *   refresh with the next change of the message.
 * - What stays as it was written: the text (a `<@U…>` was written as a
 *   member's mention or a plain name; an edit from Slack writes it again),
 *   who a message mentions, who follows a thread, and a thread's recent
 *   repliers (the next reply works them out again).
 * - The flag is cleared, under the workspace's Slack lock as every write
 *   of `slack_people`, only while the person's match is still the one the
 *   pass followed.
 *
 * - A person forgotten when the workspace was connected to another Slack
 *   workspace ({@link forgetSlackPeopleOf}) is detached instead: their
 *   messages lose their Slack person (a member's stays the member's, an
 *   ordinary Zeke message; one by someone only in Slack shows an unknown
 *   author), their reactions from Slack are removed, each batch stamped
 *   the same way, and then the person is deleted.
 *
 * An exception to design decision 1: the rewrite acts for nobody, on a
 * workspace id read from our own rows (a person flagged by our own
 * writes), and answers ids only. Nothing here logs.
 */

/** The most messages, or reactions, one statement changes. */
export const slackAuthorsBatchRows = 500;

/** The most people one pass looks at. */
const peoplePerPass = 20;

/** A channel whose rows a pass changed, for the server to tell its room. */
export interface SlackAuthorsChannel {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly visibility: ChannelVisibility;
  /** The channel's latest change after the pass. */
  readonly change: number;
}

/** What one pass did. */
export interface SlackAuthorsPass {
  readonly channels: ReadonlyArray<SlackAuthorsChannel>;
  /** Whether people of the workspace still wait: the server runs another pass. */
  readonly more: boolean;
}

/**
 * For the hourly sweep: at most `limit` workspaces with a person whose
 * messages wait for their match, through `slack_people_authors_due_idx`.
 * `onlyWorkspaceIds` keeps it to those workspaces (tests share one
 * Postgres).
 */
export const listSlackAuthorsDue = (input: {
  readonly limit: number;
  readonly onlyWorkspaceIds?: ReadonlyArray<string>;
}): Effect.Effect<ReadonlyArray<string>, DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .selectDistinct({ workspaceId: slackPeople.workspaceId })
      .from(slackPeople)
      .where(
        and(
          eq(slackPeople.authorsDue, true),
          input.onlyWorkspaceIds === undefined
            ? undefined
            : inArray(
                slackPeople.workspaceId,
                input.onlyWorkspaceIds.filter((id) => uuidShape.test(id)),
              ),
        ),
      )
      .limit(input.limit)
      .pipe(Effect.mapError(toDatabaseError));
    return rows.map((row) => row.workspaceId);
  }).pipe(Effect.withSpan("listSlackAuthorsDue"));

/** A flagged person, their match, and the active member that makes their author now. */
interface DuePerson {
  readonly id: string;
  readonly matchedUserId: string | null;
  readonly author: string | null;
  /** Forgotten at a switch to another Slack workspace: detached, then deleted. */
  readonly forgotten: boolean;
  /** The token of a rename whose messages wait to be stamped, or `null`. */
  readonly namesDue: string | null;
  /** How far, by message id, they were stamped for that token. */
  readonly namesStampedThrough: string | null;
}

/**
 * Inside the transaction that connects the workspace to another Slack
 * workspace than before (it holds the Slack lock): the old workspace's
 * people go. Those no message and no reaction names are deleted; the
 * others are forgotten (`forgotten_at`): no match, no email, and out of
 * Slack's ids (`slack_user_id` becomes `forgotten:` and the row's id, no
 * `bot_id`), so the new workspace's people never meet them, kept out of
 * every list (`deleted`), and flagged for the authors' pass, which
 * detaches them from their messages in bounded batches
 * ({@link rewriteSlackAuthors}) and then deletes them. Two statements,
 * each bounded by the workspace's people (never its messages), through
 * `messages_slack_author_idx` and `slack_reactions_slack_person_idx`.
 */
export const forgetSlackPeopleOf = (tx: Transaction, workspaceId: string) =>
  Effect.gen(function* () {
    const named = sql`(exists (select 1 from ${messages}
        where ${messages.slackAuthorId} = ${slackPeople.id})
      or exists (select 1 from ${slackReactions}
        where ${slackReactions.slackPersonId} = ${slackPeople.id}))`;
    yield* tx
      .delete(slackPeople)
      .where(and(eq(slackPeople.workspaceId, workspaceId), sql`not ${named}`))
      .pipe(Effect.mapError(toDatabaseError));
    yield* tx
      .update(slackPeople)
      .set({
        forgottenAt: sql`now()`,
        slackUserId: sql`'forgotten:' || ${slackPeople.id}::text`,
        botId: null,
        appId: null,
        email: null,
        matchedUserId: null,
        match: "none",
        adminUnmatched: false,
        deleted: true,
        authorsDue: true,
        updatedAt: sql`now()`,
      })
      .where(and(eq(slackPeople.workspaceId, workspaceId), isNull(slackPeople.forgottenAt)))
      .pipe(Effect.mapError(toDatabaseError));
  });

/** Locks the channel row; answers its visibility, or `undefined` when it is gone. */
const lockChannelRow = (tx: Transaction, workspaceId: string, channelId: string) =>
  tx
    .select({ visibility: channels.visibility })
    .from(channels)
    .where(and(eq(channels.id, channelId), eq(channels.workspaceId, workspaceId)))
    .for("update")
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map(([row]) => row),
    );

/**
 * The Slack people `slackPersonIds` of the workspace, each with the active
 * member matched to them now (`userId`, `null` for none), locking their
 * rows for share in `id` order: a match that changes meanwhile waits for
 * the transaction, or commits first and is read here. `matched_user_id`
 * alone never decides: the member must be active. Taken after the
 * channel's row, as every write of a Slack message takes it (`lockLinked`
 * in `slackMessages.ts`). One statement by the primary keys.
 */
const selectMatchedMembers = (
  tx: Transaction,
  workspaceId: string,
  slackPersonIds: ReadonlyArray<string>,
) =>
  tx
    .select({ slackPersonId: slackPeople.id, userId: workspaceMembers.userId })
    .from(slackPeople)
    .leftJoin(
      workspaceMembers,
      and(
        eq(workspaceMembers.workspaceId, slackPeople.workspaceId),
        eq(workspaceMembers.userId, slackPeople.matchedUserId),
        activeMember,
      ),
    )
    .where(
      and(inArray(slackPeople.id, [...slackPersonIds]), eq(slackPeople.workspaceId, workspaceId)),
    )
    .orderBy(asc(slackPeople.id))
    .for("share", { of: slackPeople })
    .pipe(Effect.mapError(toDatabaseError));

/**
 * The active member matched to the workspace's Slack person
 * `slackPersonId` now, or `null`, or `undefined` when there is no such
 * person (deleted since it was read), locking the person's row for share
 * ({@link selectMatchedMembers}).
 */
export const lockMatchedMember = (tx: Transaction, workspaceId: string, slackPersonId: string) =>
  selectMatchedMembers(tx, workspaceId, [slackPersonId]).pipe(
    Effect.map(([row]) => (row === undefined ? undefined : row.userId)),
  );

/**
 * {@link lockMatchedMember} for several Slack people at once (the history
 * copy's authors and reactors of one step), in one statement: answers,
 * for each of `slackPersonIds` the workspace has, the active member
 * matched to them now, or `null`; a person deleted since it was read is
 * missing from the answer. None for no one.
 */
export const lockMatchedMembers = (
  tx: Transaction,
  workspaceId: string,
  slackPersonIds: ReadonlyArray<string>,
): Effect.Effect<ReadonlyMap<string, string | null>, DatabaseError> => {
  const ids = [...new Set(slackPersonIds.filter((id) => uuidShape.test(id)))];
  return ids.length === 0
    ? Effect.succeed(new Map())
    : selectMatchedMembers(tx, workspaceId, ids).pipe(
        Effect.map((rows) => new Map(rows.map((row) => [row.slackPersonId, row.userId ?? null]))),
      );
};

/**
 * `author_user_id is distinct from author`, written as ranges of
 * `messages_slack_author_idx` so its second column bounds the scan.
 */
const notAuthoredBy = (author: string | null) =>
  author === null
    ? isNotNull(messages.authorUserId)
    : sql`(${messages.authorUserId} is null or ${messages.authorUserId} < ${author} or ${messages.authorUserId} > ${author})`;

/** Groups rows by their channel, in the order first seen. */
const byChannel = <A extends { readonly channelId: string }>(rows: ReadonlyArray<A>) => {
  const groups = new Map<string, Array<A>>();
  for (const row of rows) {
    const group = groups.get(row.channelId);
    if (group === undefined) {
      groups.set(row.channelId, [row]);
    } else {
      group.push(row);
    }
  }
  return groups;
};

/**
 * Gives at most `limit` of the person's messages whose author is not
 * `author` that author, one channel at a time. Answers the channels
 * changed and how many rows it found.
 */
const rewriteMessages = (workspaceId: string, person: DuePerson, limit: number) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const found = yield* drizzle
      .select({ id: messages.id, channelId: messages.channelId })
      .from(messages)
      .where(
        and(
          eq(messages.slackAuthorId, person.id),
          notAuthoredBy(person.author),
          eq(messages.workspaceId, workspaceId),
        ),
      )
      .limit(limit)
      .pipe(Effect.mapError(toDatabaseError));
    const changed: Array<SlackAuthorsChannel> = [];
    for (const [channelId, rows] of byChannel(found)) {
      const ids = rows.map((row) => row.id);
      const written = yield* inTransaction(drizzle, (tx) =>
        Effect.gen(function* () {
          const channel = yield* lockChannelRow(tx, workspaceId, channelId);
          if (channel === undefined) {
            return undefined;
          }
          // The author read before the lock may be stale: a match that
          // changed since writes nothing here, and the next pass reads it.
          if ((yield* lockMatchedMember(tx, workspaceId, person.id)) !== person.author) {
            return "stale" as const;
          }
          const stamped = yield* tx
            .execute<{ readonly change: string | number }>(
              sql`with picked as (
                  select ${messages.id} as id, row_number() over (order by ${messages.sequence}) as n
                  from ${messages}
                  where ${messages.workspaceId} = ${workspaceId}::uuid
                    and ${messages.channelId} = ${channelId}::uuid
                    and ${inArray(messages.id, ids)}
                    and ${messages.slackAuthorId} = ${person.id}::uuid
                    and ${messages.authorUserId} is distinct from ${person.author}
                ), base as (
                  select ${latestChangeOf(workspaceId, channelId)} as latest
                )
                update ${messages}
                set author_user_id = ${person.author}, change = base.latest + picked.n
                from picked, base
                where ${messages.id} = picked.id
                returning ${messages.change} as change`,
              "objects",
            )
            .pipe(Effect.mapError(toDatabaseError));
          return { visibility: channel.visibility, stamped };
        }),
      );
      if (written === "stale") {
        return { changed, found: found.length, stale: true };
      }
      if (written !== undefined && written.stamped.length > 0) {
        changed.push({
          workspaceId,
          channelId,
          visibility: written.visibility,
          change: Math.max(...written.stamped.map((row) => Number(row.change))),
        });
      }
    }
    return { changed, found: found.length, stale: false };
  });

/**
 * `user_id is distinct from author` for the person's reactions, written as
 * ranges of `slack_reactions_slack_person_idx` so its second column bounds
 * the scan.
 */
const notCountedFor = (author: string | null) =>
  author === null
    ? isNotNull(slackReactions.userId)
    : sql`(${slackReactions.userId} is null or ${slackReactions.userId} < ${author} or ${slackReactions.userId} > ${author})`;

/**
 * Makes at most `limit` of the person's reactions from Slack whose member
 * is not `author` count as that author (`user_id`, `null` for someone
 * only in Slack), one channel at a time, each message reacted to stamped
 * with one more change. A reaction taken back (`removed`) shows nowhere
 * and is left as it is.
 */
const rewriteReactions = (workspaceId: string, person: DuePerson, limit: number) =>
  Effect.gen(function* () {
    const author = person.author;
    const drizzle = drizzleOf(yield* Database);
    const found = yield* drizzle
      .select({ messageId: slackReactions.messageId, channelId: slackReactions.channelId })
      .from(slackReactions)
      .where(
        and(
          eq(slackReactions.slackPersonId, person.id),
          notCountedFor(author),
          eq(slackReactions.workspaceId, workspaceId),
          eq(slackReactions.removed, false),
        ),
      )
      .limit(limit)
      .pipe(Effect.mapError(toDatabaseError));
    const changed: Array<SlackAuthorsChannel> = [];
    for (const [channelId, rows] of byChannel(found)) {
      const messageIds = [...new Set(rows.map((row) => row.messageId))];
      const written = yield* inTransaction(drizzle, (tx) =>
        Effect.gen(function* () {
          const channel = yield* lockChannelRow(tx, workspaceId, channelId);
          if (channel === undefined) {
            return undefined;
          }
          if ((yield* lockMatchedMember(tx, workspaceId, person.id)) !== author) {
            return "stale" as const;
          }
          const stamped = yield* tx
            .execute<{ readonly change: string | number }>(
              sql`with rewritten as (
                  update ${slackReactions}
                  set user_id = ${author}
                  where ${slackReactions.slackPersonId} = ${person.id}::uuid
                    and ${slackReactions.channelId} = ${channelId}::uuid
                    and ${inArray(slackReactions.messageId, messageIds)}
                    and not ${slackReactions.removed}
                    and ${slackReactions.userId} is distinct from ${author}
                  returning ${slackReactions.messageId} as message_id
                ), picked as (
                  select ${messages.id} as id, row_number() over (order by ${messages.sequence}) as n
                  from ${messages}
                  where ${messages.workspaceId} = ${workspaceId}::uuid
                    and ${messages.channelId} = ${channelId}::uuid
                    and ${messages.id} in (select message_id from rewritten)
                ), base as (
                  select ${latestChangeOf(workspaceId, channelId)} as latest
                )
                update ${messages}
                set change = base.latest + picked.n
                from picked, base
                where ${messages.id} = picked.id
                returning ${messages.change} as change`,
              "objects",
            )
            .pipe(Effect.mapError(toDatabaseError));
          return { visibility: channel.visibility, stamped };
        }),
      );
      if (written === "stale") {
        return { changed, found: found.length, stale: true };
      }
      if (written !== undefined && written.stamped.length > 0) {
        changed.push({
          workspaceId,
          channelId,
          visibility: written.visibility,
          change: Math.max(...written.stamped.map((row) => Number(row.change))),
        });
      }
    }
    return { changed, found: found.length, stale: false };
  });

/** A rename's messages waiting to be stamped: its token, and how far they were. */
interface NamesDue {
  readonly due: string | null;
  readonly through: string | null;
}

/**
 * After a rename (`names_due`): stamps at most `limit` of the person's
 * messages that show them as someone only in Slack (no member author),
 * past `through` in id order, through `messages_slack_author_idx`, one
 * channel at a time, each with one more change, so apps read the new
 * name or picture. Then, under the Slack lock, moves `through` forward,
 * or ends the rename when that was the last batch, only while the token is
 * still `due`: a rename meanwhile starts again from the first message
 * (`stale`, read afresh by the next pass). A member's messages show the
 * member, so they are left alone.
 */
const stampNames = (workspaceId: string, personId: string, names: NamesDue, limit: number) =>
  Effect.gen(function* () {
    const due = names.due;
    const drizzle = drizzleOf(yield* Database);
    const found = yield* drizzle
      .select({ id: messages.id, channelId: messages.channelId })
      .from(messages)
      .where(
        and(
          eq(messages.slackAuthorId, personId),
          isNull(messages.authorUserId),
          names.through === null ? undefined : gt(messages.id, names.through),
          eq(messages.workspaceId, workspaceId),
        ),
      )
      .orderBy(asc(messages.id))
      .limit(limit)
      .pipe(Effect.mapError(toDatabaseError));
    const changed: Array<SlackAuthorsChannel> = [];
    for (const [channelId, rows] of byChannel(found)) {
      const ids = rows.map((row) => row.id);
      const written = yield* inTransaction(drizzle, (tx) =>
        Effect.gen(function* () {
          const channel = yield* lockChannelRow(tx, workspaceId, channelId);
          if (channel === undefined) {
            return undefined;
          }
          const stamped = yield* tx
            .execute<{ readonly change: string | number }>(
              sql`with picked as (
                  select ${messages.id} as id, row_number() over (order by ${messages.sequence}) as n
                  from ${messages}
                  where ${messages.workspaceId} = ${workspaceId}::uuid
                    and ${messages.channelId} = ${channelId}::uuid
                    and ${inArray(messages.id, ids)}
                    and ${messages.slackAuthorId} = ${personId}::uuid
                ), base as (
                  select ${latestChangeOf(workspaceId, channelId)} as latest
                )
                update ${messages}
                set change = base.latest + picked.n
                from picked, base
                where ${messages.id} = picked.id
                returning ${messages.change} as change`,
              "objects",
            )
            .pipe(Effect.mapError(toDatabaseError));
          return { visibility: channel.visibility, stamped };
        }),
      );
      if (written !== undefined && written.stamped.length > 0) {
        changed.push({
          workspaceId,
          channelId,
          visibility: written.visibility,
          change: Math.max(...written.stamped.map((row) => Number(row.change))),
        });
      }
    }
    const last = found.at(-1)?.id ?? null;
    const next: NamesDue =
      found.length < limit ? { due: null, through: null } : { due, through: last };
    const moved = yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockSlackOf(tx, workspaceId);
        return yield* tx
          .update(slackPeople)
          .set({ namesDue: next.due, namesStampedThrough: next.through })
          .where(
            and(
              eq(slackPeople.id, personId),
              eq(slackPeople.workspaceId, workspaceId),
              due === null ? isNull(slackPeople.namesDue) : eq(slackPeople.namesDue, due),
            ),
          )
          .returning({ id: slackPeople.id })
          .pipe(Effect.mapError(toDatabaseError));
      }),
    );
    return { changed, found: found.length, stale: moved.length === 0, names: next };
  });

/**
 * For a forgotten person: takes at most `limit` of their messages off
 * them (`slack_author_id` null), one channel at a time, each stamped with
 * one more change. A message a member wrote stays theirs, now an ordinary
 * Zeke message; one by someone only in Slack shows an unknown author.
 */
const detachMessages = (workspaceId: string, person: DuePerson, limit: number) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const found = yield* drizzle
      .select({ id: messages.id, channelId: messages.channelId })
      .from(messages)
      .where(and(eq(messages.slackAuthorId, person.id), eq(messages.workspaceId, workspaceId)))
      .limit(limit)
      .pipe(Effect.mapError(toDatabaseError));
    const changed: Array<SlackAuthorsChannel> = [];
    for (const [channelId, rows] of byChannel(found)) {
      const ids = rows.map((row) => row.id);
      const written = yield* inTransaction(drizzle, (tx) =>
        Effect.gen(function* () {
          const channel = yield* lockChannelRow(tx, workspaceId, channelId);
          if (channel === undefined) {
            return undefined;
          }
          const stamped = yield* tx
            .execute<{ readonly change: string | number }>(
              sql`with picked as (
                  select ${messages.id} as id, row_number() over (order by ${messages.sequence}) as n
                  from ${messages}
                  where ${messages.workspaceId} = ${workspaceId}::uuid
                    and ${messages.channelId} = ${channelId}::uuid
                    and ${inArray(messages.id, ids)}
                    and ${messages.slackAuthorId} = ${person.id}::uuid
                ), base as (
                  select ${latestChangeOf(workspaceId, channelId)} as latest
                )
                update ${messages}
                set slack_author_id = null, change = base.latest + picked.n
                from picked, base
                where ${messages.id} = picked.id
                returning ${messages.change} as change`,
              "objects",
            )
            .pipe(Effect.mapError(toDatabaseError));
          return { visibility: channel.visibility, stamped };
        }),
      );
      if (written !== undefined && written.stamped.length > 0) {
        changed.push({
          workspaceId,
          channelId,
          visibility: written.visibility,
          change: Math.max(...written.stamped.map((row) => Number(row.change))),
        });
      }
    }
    return { changed, found: found.length, stale: false };
  });

/**
 * For a forgotten person: removes at most `limit` of their reactions from
 * Slack (`slack_reactions`), one channel at a time, each message reacted
 * to stamped with one more change.
 */
const removeReactions = (workspaceId: string, person: DuePerson, limit: number) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const found = yield* drizzle
      .select({ messageId: slackReactions.messageId, channelId: slackReactions.channelId })
      .from(slackReactions)
      .where(
        and(
          eq(slackReactions.slackPersonId, person.id),
          eq(slackReactions.workspaceId, workspaceId),
        ),
      )
      .limit(limit)
      .pipe(Effect.mapError(toDatabaseError));
    const changed: Array<SlackAuthorsChannel> = [];
    for (const [channelId, rows] of byChannel(found)) {
      const messageIds = [...new Set(rows.map((row) => row.messageId))];
      const written = yield* inTransaction(drizzle, (tx) =>
        Effect.gen(function* () {
          const channel = yield* lockChannelRow(tx, workspaceId, channelId);
          if (channel === undefined) {
            return undefined;
          }
          const stamped = yield* tx
            .execute<{ readonly change: string | number }>(
              sql`with removed as (
                  delete from ${slackReactions}
                  where ${slackReactions.slackPersonId} = ${person.id}::uuid
                    and ${slackReactions.channelId} = ${channelId}::uuid
                    and ${inArray(slackReactions.messageId, messageIds)}
                  returning ${slackReactions.messageId} as message_id
                ), picked as (
                  select ${messages.id} as id, row_number() over (order by ${messages.sequence}) as n
                  from ${messages}
                  where ${messages.workspaceId} = ${workspaceId}::uuid
                    and ${messages.channelId} = ${channelId}::uuid
                    and ${messages.id} in (select message_id from removed)
                ), base as (
                  select ${latestChangeOf(workspaceId, channelId)} as latest
                )
                update ${messages}
                set change = base.latest + picked.n
                from picked, base
                where ${messages.id} = picked.id
                returning ${messages.change} as change`,
              "objects",
            )
            .pipe(Effect.mapError(toDatabaseError));
          return { visibility: channel.visibility, stamped };
        }),
      );
      if (written !== undefined && written.stamped.length > 0) {
        changed.push({
          workspaceId,
          channelId,
          visibility: written.visibility,
          change: Math.max(...written.stamped.map((row) => Number(row.change))),
        });
      }
    }
    return { changed, found: found.length, stale: false };
  });

/**
 * Deletes a forgotten person once nothing names them, under the Slack
 * lock as every write of `slack_people`.
 */
const deleteForgotten = (workspaceId: string, person: DuePerson) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockSlackOf(tx, workspaceId);
        yield* tx
          .delete(slackPeople)
          .where(
            and(
              eq(slackPeople.id, person.id),
              eq(slackPeople.workspaceId, workspaceId),
              isNotNull(slackPeople.forgottenAt),
              sql`not exists (select 1 from ${messages}
                where ${messages.slackAuthorId} = ${slackPeople.id})`,
              sql`not exists (select 1 from ${slackReactions}
                where ${slackReactions.slackPersonId} = ${slackPeople.id})`,
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
      }),
    );
  });

/** Clears the person's flag while their match is still `matchedUserId`. */
const clearDue = (workspaceId: string, person: DuePerson) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* lockSlackOf(tx, workspaceId);
        yield* tx
          .update(slackPeople)
          .set({ authorsDue: false })
          .where(
            and(
              eq(slackPeople.id, person.id),
              eq(slackPeople.workspaceId, workspaceId),
              eq(slackPeople.authorsDue, true),
              sql`${slackPeople.matchedUserId} is not distinct from ${person.matchedUserId}`,
              isNull(slackPeople.namesDue),
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
      }),
    );
  });

/**
 * One pass of the rewrite for the workspace (see the top of this file):
 * changes at most `maxRows` messages and reactions in batches of
 * {@link slackAuthorsBatchRows}, of at most {@link peoplePerPass} people,
 * and answers the channels it changed (one entry per channel, with its
 * latest change) and whether more waits. A pass with nothing to do is one
 * statement through `slack_people_authors_due_idx`.
 */
export const rewriteSlackAuthors = (
  workspaceId: string,
  options: { readonly maxRows: number },
): Effect.Effect<SlackAuthorsPass, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!uuidShape.test(workspaceId)) {
      return { channels: [], more: false };
    }
    const drizzle = drizzleOf(yield* Database);
    const people: ReadonlyArray<DuePerson> = yield* drizzle
      .select({
        id: slackPeople.id,
        matchedUserId: slackPeople.matchedUserId,
        author: workspaceMembers.userId,
        forgotten: sql<boolean>`(${slackPeople.forgottenAt} is not null)`,
        namesDue: slackPeople.namesDue,
        namesStampedThrough: slackPeople.namesStampedThrough,
      })
      .from(slackPeople)
      .leftJoin(
        workspaceMembers,
        and(
          eq(workspaceMembers.workspaceId, slackPeople.workspaceId),
          eq(workspaceMembers.userId, slackPeople.matchedUserId),
          isNotNull(slackPeople.matchedUserId),
          activeMember,
        ),
      )
      .where(and(eq(slackPeople.workspaceId, workspaceId), eq(slackPeople.authorsDue, true)))
      .orderBy(slackPeople.id)
      .limit(peoplePerPass)
      .pipe(Effect.mapError(toDatabaseError));
    const latest = new Map<string, SlackAuthorsChannel>();
    const note = (entries: ReadonlyArray<SlackAuthorsChannel>) => {
      for (const entry of entries) {
        const known = latest.get(entry.channelId);
        if (known === undefined || known.change < entry.change) {
          latest.set(entry.channelId, entry);
        }
      }
    };
    let budget = Math.max(options.maxRows, 1);
    let more = people.length === peoplePerPass;
    for (const person of people) {
      let done = false;
      let names: NamesDue = { due: person.namesDue, through: person.namesStampedThrough };
      while (budget > 0) {
        const batch = Math.min(slackAuthorsBatchRows, budget);
        const rewritten = yield* (person.forgotten ? detachMessages : rewriteMessages)(
          workspaceId,
          person,
          batch,
        );
        note(rewritten.changed);
        budget -= rewritten.found;
        if (rewritten.stale) {
          break;
        }
        if (rewritten.found > 0) {
          continue;
        }
        const reactions = yield* (person.forgotten ? removeReactions : rewriteReactions)(
          workspaceId,
          person,
          batch,
        );
        note(reactions.changed);
        budget -= reactions.found;
        if (reactions.stale) {
          break;
        }
        if (reactions.found > 0) {
          continue;
        }
        if (person.forgotten || names.due === null) {
          done = true;
          break;
        }
        const stamped = yield* stampNames(workspaceId, person.id, names, batch);
        note(stamped.changed);
        budget -= stamped.found;
        if (stamped.stale) {
          break;
        }
        names = stamped.names;
        if (names.due === null) {
          done = true;
          break;
        }
      }
      if (!done) {
        more = true;
        break;
      }
      yield* (person.forgotten ? deleteForgotten : clearDue)(workspaceId, person);
    }
    return { channels: [...latest.values()], more };
  }).pipe(Effect.withSpan("rewriteSlackAuthors"));
