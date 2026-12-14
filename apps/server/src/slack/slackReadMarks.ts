import {
  type ChannelAccess,
  claimSlackReadMark,
  type Database,
  type DatabaseError,
  type EncryptedSlackToken,
  findChannelAccess,
  holdSlackReadMark,
  isSlackTs,
  isSlackTsAfter,
  listLostSlackReadMarks,
  listSlackReadCandidates,
  markChannelReadFromSlack,
  pauseSlackMethod,
  postponeSlackReadMark,
  readSlackReadMarkFacts,
  refuseSlackReadMarks,
  saveSlackReadMark,
  slackPauseLeft,
  type SlackReadMarkKey,
  type WorkspaceMember,
} from "@zeke/db";
import { grantsDmReadMarks } from "@zeke/shared/slackDms";
import {
  grantsReadMarks,
  slackReadMarkDelaySeconds,
  slackReadMarkSpacingSeconds,
} from "@zeke/shared/slackReadMarks";
import { Clock, Effect, Predicate, type Redacted, Result } from "effect";
import type { TimeoutError } from "effect/Cause";
import type { SlackApi, SlackCallFailure } from "./slackApi.ts";
import type { SlackWork } from "./slackWork.ts";

/**
 * Read marks, Zeke to Slack, as the live queue's consumer runs them
 * (`slackReadMarks.ts` in `@zeke/db` says the rules): when a person reads
 * a channel synced with Slack in Zeke, the mark route hands the queue one
 * message of ids, and this marks the Slack channel read as them with
 * `conversations.mark`, at most once a `slackReadMarkSpacingSeconds` per
 * person and channel.
 *
 * Each run, with the person's own token only:
 *
 * 1. reads the facts from our rows; nothing goes when the channel is not
 *    synced, the person has no connected account there, the account did
 *    not grant the scopes of read marks (`grantsReadMarks`) or Slack
 *    refused one, this server has them off (`SLACK_READ_MARKS=off`), no
 *    Slack message is read, or Zeke marked that far already;
 * 2. reads Slack's own cursor (`conversations.info`'s `last_read`): a
 *    person who read further in Slack keeps it, never moved back; a 429 or
 *    a pause there skips the mark, never marking blind; once an answer
 *    to a member of the channel carries no `last_read`, that workspace's
 *    marks go only by what Zeke set (`withoutLastRead`), and a person Zeke
 *    never marked is not marked at all (nothing says where Slack's cursor
 *    is); a `last_read` that does not read skips the mark; someone not in
 *    the Slack channel (`is_member: false`, `not_in_channel`) ends the
 *    mark, and their next read waits out an hour's hold;
 * 3. marks (`conversations.mark`).
 *
 * Slack's `Retry-After` pauses the method for every consumer
 * (`slack_pauses`); a paused method or Slack out of reach promises the
 * mark again later; `missing_scope` turns read marks off for that account
 * and tells the room, so Settings › Slack says so; a dead token marks the
 * account (`withMarkToken`). Any other refusal ends that mark: the next
 * read tries again.
 *
 * Slack sends nothing back when someone reads in Slack (its `*_marked`
 * events are RTM only), so the other direction is asked for: the desktop
 * app calls `POST …/slack/account/reads` now and then, and
 * {@link SlackReadMarks.readFromSlack} reads the person's own cursor in
 * the linked channels that show unread for them and moves their Zeke read
 * position forward to match (`slackReadsFromSlack.ts` in `@zeke/db` says
 * the rules). It queues no read mark, so the two never loop: both only
 * move forward, and a read mark reads Slack's cursor first.
 *
 * Logs are fixed sentences: never a name, a `ts`, a token or an id.
 */

/** What the consumer answers for each read mark it was given. */
export interface ReadMarkResult {
  readonly key: SlackReadMarkKey;
  /** Seconds until its queue message should come back, or `null` to drop it. */
  readonly retryInSeconds: number | null;
}

export interface SlackReadMarksDeps {
  readonly run: <A, E>(query: Effect.Effect<A, E, Database>) => Effect.Effect<A, E | TimeoutError>;
  readonly slackApi: SlackApi;
  readonly work: SlackWork;
  /** Whether this server asks for, and uses, the scopes of read marks (`SLACK_READ_MARKS`). */
  readonly readMarksOn: boolean;
  /**
   * Runs `call` with the stored token of `key`'s person: one that does not
   * decrypt, or that Slack answers is dead, marks that account and fails
   * with `SlackTokenRevoked`.
   */
  readonly withMarkToken: <A>(
    key: SlackReadMarkKey,
    token: EncryptedSlackToken,
    call: (token: Redacted.Redacted) => Effect.Effect<A, SlackCallFailure>,
  ) => Effect.Effect<A, SlackCallFailure>;
  /** Tells the workspace's room `SlackChanged` (read marks turned off for someone). */
  readonly tellChanged: (workspaceId: string) => Effect.Effect<void>;
  /** The workspaces the sweep acts on; every one when left out (tests name theirs). */
  readonly sweepOnly?: ReadonlyArray<string>;
  /** How long one ask of reads from Slack may call Slack (tests make it short). */
  readonly readsFromSlackBudgetMillis?: number;
}

/** How long a mark waits when Slack is out of reach. */
const unavailableWaitSeconds = 60;

/**
 * How long a person and channel are held when they are not in the Slack
 * channel (`is_member: false`, or `not_in_channel`): the mark ends, and
 * only their next read, no sooner than an hour on, tries again. Nothing
 * runs while nobody reads, and no read spends a Tier 3 call on a refusal.
 */
const notInChannelWaitSeconds = 60 * 60;

/**
 * How long one ask of reads from Slack may spend calling Slack: inside a
 * request, so a slow Slack never holds the desktop's call long. The
 * channels left are asked again at the next ask.
 */
const defaultReadsFromSlackBudgetMillis = 8_000;

/** What one ask of reads from Slack did. */
export interface ReadsFromSlack {
  /** How many channels Slack was asked about. */
  readonly checked: number;
  /** The channels whose read position moved, for the route to tell the person's apps. */
  readonly moved: ReadonlyArray<{
    readonly access: ChannelAccess;
    readonly lastReadSequence: number;
  }>;
}

/** The most lost marks one hourly sweep sends again. */
const sweepReadMarks = 200;

/** The key's own string, for coalescing one batch's messages. */
export const readMarkKeyString = (key: SlackReadMarkKey) =>
  `${key.workspaceId}:${key.channelId}:${key.userId}`;

export const makeSlackReadMarks = (deps: SlackReadMarksDeps) => {
  const { run, slackApi } = deps;
  /**
   * The workspaces whose `conversations.info` answered a member of the
   * channel (`is_member: true`) without `last_read`: their marks stop reading Slack's cursor and go only
   * by what Zeke set (`marked_ts`), saving a Tier 3 call each. Kept in
   * memory, per Worker: whether Slack answers it is the same for every
   * call, a fresh Worker (a deploy) asks once again and learns of a change
   * in Slack, and it needs no table. Whether real Slack answers `last_read`
   * at all is untested (AGENTS.md).
   */
  const withoutLastRead = new Set<string>();

  type Step =
    | { readonly kind: "done" }
    | { readonly kind: "wait"; readonly seconds: number }
    /** Ends the mark and holds the next one `seconds`, until a read asks again. */
    | { readonly kind: "hold"; readonly seconds: number };
  const done: Step = { kind: "done" };
  const outOfChannel: Step = { kind: "hold", seconds: notInChannelWaitSeconds };

  /** A Slack failure as the mark's next step (a rate limit is saved for every consumer first). */
  const stepOf = (
    key: SlackReadMarkKey,
    method: string,
    failure: SlackCallFailure,
  ): Effect.Effect<Step, DatabaseError | TimeoutError> =>
    Effect.gen(function* () {
      if (Predicate.isTagged(failure, "SlackRateLimited")) {
        yield* run(pauseSlackMethod(key.workspaceId, method, failure.retryAfterSeconds));
        yield* Effect.logWarning("A read mark in Slack was rate limited; it waits.");
        return { kind: "wait", seconds: failure.retryAfterSeconds } as const;
      }
      if (Predicate.isTagged(failure, "SlackUnavailable")) {
        return { kind: "wait", seconds: unavailableWaitSeconds } as const;
      }
      if (Predicate.isTagged(failure, "SlackNotInChannel")) {
        return outOfChannel;
      }
      yield* Effect.logInfo("A read mark in Slack was not made: Slack refused it.");
      return done;
    });

  /** Calls Slack with the person's token, answering the call's result. */
  const callAs = <A>(
    key: SlackReadMarkKey,
    token: EncryptedSlackToken,
    call: (token: Redacted.Redacted) => Effect.Effect<A, SlackCallFailure>,
  ): Effect.Effect<Result.Result<A, SlackCallFailure>> =>
    deps.withMarkToken(key, token, call).pipe(Effect.result);

  /** One mark of `key`, which this message holds (`claimSlackReadMark` answered `run`). */
  const mark = (key: SlackReadMarkKey): Effect.Effect<Step, DatabaseError | TimeoutError> =>
    Effect.gen(function* () {
      const facts = yield* run(readSlackReadMarkFacts(key));
      if (
        !deps.readMarksOn ||
        facts === undefined ||
        facts.slackChannelId === null ||
        facts.account === null ||
        (facts.isDm
          ? facts.account.dmRefused || !grantsDmReadMarks(facts.account.scopes)
          : facts.account.refused || !grantsReadMarks(facts.account.scopes)) ||
        facts.targetTs === null
      ) {
        return done;
      }
      const { account, slackChannelId, targetTs } = facts;
      if (facts.markedTs !== null && !isSlackTsAfter(targetTs, facts.markedTs)) {
        return done;
      }
      const readsCursor = !withoutLastRead.has(key.workspaceId);
      if (!readsCursor && facts.markedTs === null) {
        // Slack's cursor is not known and Zeke set none: a mark could move it back.
        return done;
      }
      const paused = Math.max(
        readsCursor ? yield* run(slackPauseLeft(key.workspaceId, "conversations.info")) : 0,
        yield* run(slackPauseLeft(key.workspaceId, "conversations.mark")),
      );
      if (paused > 0) {
        return { kind: "wait", seconds: paused } as const;
      }
      if (readsCursor) {
        // A 429 or Slack out of reach here skips the mark: it never marks blind.
        const info = yield* callAs(key, account.token, (token) =>
          slackApi.channelInfo(token, slackChannelId),
        );
        if (Result.isFailure(info)) {
          return yield* stepOf(key, "conversations.info", info.failure);
        }
        if (info.success.isMember === false) {
          // Slack would refuse the mark: the person is not in the channel there.
          return outOfChannel;
        }
        const slackAt = info.success.lastRead;
        if (slackAt === null) {
          // Slack gives `last_read` only to a member: a non-member's answer
          // says nothing about whether it answers at all.
          if (info.success.isMember === true) {
            withoutLastRead.add(key.workspaceId);
          }
          if (facts.markedTs === null) {
            // Slack's cursor is not known and Zeke set none: never mark blind.
            return done;
          }
        } else if (!isSlackTs(slackAt)) {
          // A cursor that does not read is no cursor: never mark blind.
          return done;
        } else if (!isSlackTsAfter(targetTs, slackAt)) {
          // The person read this far in Slack already: Zeke never moves it back.
          yield* run(
            saveSlackReadMark(key, { slackUserId: account.slackUserId, ts: slackAt, called: true }),
          );
          return done;
        }
      }
      const marked = yield* callAs(key, account.token, (token) =>
        slackApi.markRead(token, { slackChannelId, ts: targetTs }),
      );
      if (Result.isSuccess(marked)) {
        yield* run(
          saveSlackReadMark(key, { slackUserId: account.slackUserId, ts: targetTs, called: true }),
        );
        return done;
      }
      if (Predicate.isTagged(marked.failure, "SlackMissingScope")) {
        yield* Effect.logInfo("Slack refused read marks for an account; they are off for it.");
        const changed = yield* run(
          refuseSlackReadMarks(key, account.slackUserId, { isDm: facts.isDm }),
        );
        if (changed) {
          yield* deps.tellChanged(key.workspaceId);
        }
        return done;
      }
      return yield* stepOf(key, "conversations.mark", marked.failure);
    });

  /** One queue message's key: claimed, and marked when it holds the row. */
  const takeOne = (key: SlackReadMarkKey): Effect.Effect<ReadMarkResult> =>
    Effect.gen(function* () {
      const claim = yield* run(
        claimSlackReadMark(key, {
          delaySeconds: slackReadMarkDelaySeconds,
          spacingSeconds: slackReadMarkSpacingSeconds,
        }),
      );
      if (claim.kind === "gone" || claim.kind === "coalesced") {
        return { key, retryInSeconds: null };
      }
      if (claim.kind === "wait") {
        return { key, retryInSeconds: claim.seconds };
      }
      const step = yield* mark(key);
      if (step.kind === "done") {
        return { key, retryInSeconds: null };
      }
      if (step.kind === "hold") {
        yield* run(holdSlackReadMark(key, step.seconds));
        return { key, retryInSeconds: null };
      }
      return { key, retryInSeconds: yield* run(postponeSlackReadMark(key, step.seconds)) };
    }).pipe(
      Effect.catchTags({
        DatabaseError: (error) =>
          Effect.logWarning(`A read mark in Slack stopped: ${error.reason} failed.`).pipe(
            Effect.as({ key, retryInSeconds: unavailableWaitSeconds }),
          ),
        TimeoutError: () =>
          Effect.logWarning("A read mark in Slack stopped: timed out.").pipe(
            Effect.as({ key, retryInSeconds: unavailableWaitSeconds }),
          ),
      }),
      // Any other failure ends this mark alone, as a fixed sentence.
      Effect.catchDefect(() =>
        Effect.logError("A read mark in Slack failed.").pipe(
          Effect.as({ key, retryInSeconds: null }),
        ),
      ),
    );

  /**
   * Reads from Slack for `member` (`slackReadsFromSlack.ts` in `@zeke/db`
   * says which channels and where to). Once there is a channel to ask
   * about, `admit` counts the ask (the room's limit); refused, nothing is
   * asked. Then, for each candidate in turn, within
   * {@link defaultReadsFromSlackBudgetMillis}, reads the person's own cursor
   * (`conversations.info`) with their own token and moves the read
   * position forward to it. A pause of `conversations.info`, a 429
   * (saved for every consumer) or Slack out of reach ends the ask; a
   * refusal, a person not in the Slack channel, an answer with no cursor
   * (or one that does not read), or a channel whose access is gone skips
   * that channel quietly; a dead token marks the account
   * (`withMarkToken`) and is skipped.
   */
  const readFromSlack = (
    member: WorkspaceMember,
    admit: Effect.Effect<boolean>,
  ): Effect.Effect<ReadsFromSlack, DatabaseError | TimeoutError> =>
    Effect.gen(function* () {
      const candidates = yield* run(listSlackReadCandidates(member));
      const moved: Array<ReadsFromSlack["moved"][number]> = [];
      let checked = 0;
      // Nothing to ask Slack about: the room is not woken to count it.
      if (candidates.length === 0 || !(yield* admit)) {
        return { checked, moved };
      }
      const deadline =
        (yield* Clock.currentTimeMillis) +
        (deps.readsFromSlackBudgetMillis ?? defaultReadsFromSlackBudgetMillis);
      for (const candidate of candidates) {
        if ((yield* Clock.currentTimeMillis) >= deadline) {
          break;
        }
        if ((yield* run(slackPauseLeft(member.workspaceId, "conversations.info"))) > 0) {
          break;
        }
        const key = {
          workspaceId: member.workspaceId,
          channelId: candidate.channelId,
          userId: member.userId,
        };
        checked += 1;
        const info = yield* callAs(key, candidate.token, (token) =>
          slackApi.channelInfo(token, candidate.slackChannelId),
        );
        if (Result.isFailure(info)) {
          if (Predicate.isTagged(info.failure, "SlackRateLimited")) {
            yield* run(
              pauseSlackMethod(
                member.workspaceId,
                "conversations.info",
                info.failure.retryAfterSeconds,
              ),
            );
            yield* Effect.logWarning("Reading reads from Slack was rate limited; it waits.");
            break;
          }
          if (Predicate.isTagged(info.failure, "SlackUnavailable")) {
            // Slack out of reach for one call is likely out for the next.
            break;
          }
          continue;
        }
        const lastRead = info.success.lastRead;
        if (info.success.isMember === false || lastRead === null || !isSlackTs(lastRead)) {
          continue;
        }
        const access = yield* run(findChannelAccess(member, candidate.channelId)).pipe(
          Effect.catchTags({
            NotAWorkspaceMember: () => Effect.undefined,
            NoChannelAccess: () => Effect.undefined,
          }),
        );
        if (access === undefined) {
          continue;
        }
        const read = yield* run(
          markChannelReadFromSlack(access, {
            slackChannelId: candidate.slackChannelId,
            lastReadTs: lastRead,
          }),
        );
        if (read?.moved === true) {
          moved.push({ access, lastReadSequence: read.lastReadSequence });
        }
      }
      return { checked, moved };
    });

  return {
    readFromSlack,

    /**
     * The read marks of one batch, each key once: answers when each key's
     * queue messages should come back (`null` to drop them). Distinct
     * workspaces run concurrently while each workspace runs sequentially so
     * Slack rate-limit pauses propagate within it.
     */
    take: (keys: ReadonlyArray<SlackReadMarkKey>): Effect.Effect<ReadonlyArray<ReadMarkResult>> =>
      Effect.gen(function* () {
        const deduped = [...new Map(keys.map((key) => [readMarkKeyString(key), key])).values()];
        const byWorkspace = new Map<string, Array<SlackReadMarkKey>>();
        for (const key of deduped) {
          const list = byWorkspace.get(key.workspaceId);
          if (list === undefined) {
            byWorkspace.set(key.workspaceId, [key]);
          } else {
            list.push(key);
          }
        }
        const resultsByKey = new Map<string, ReadMarkResult>();
        yield* Effect.forEach(
          byWorkspace.values(),
          (workspaceKeys) =>
            Effect.gen(function* () {
              for (const key of workspaceKeys) {
                resultsByKey.set(readMarkKeyString(key), yield* takeOne(key));
              }
            }),
          { concurrency: 5 },
        );
        return deduped.map(
          (key) => resultsByKey.get(readMarkKeyString(key)) ?? { key, retryInSeconds: null },
        );
      }),

    /**
     * After a read position moved (`markChannelRead` said the channel may
     * need a mark): hands the live queue one message of ids. Never fails;
     * a server with read marks off sends nothing.
     */
    markSoon: (key: SlackReadMarkKey): Effect.Effect<void> =>
      deps.readMarksOn ? deps.work.enqueueReadMarks([key]) : Effect.void,

    /** The hourly sweep: sends the queue again the marks whose message was lost. Never fails. */
    sweep: run(
      listLostSlackReadMarks({
        limit: sweepReadMarks,
        ...(deps.sweepOnly === undefined ? {} : { onlyWorkspaceIds: deps.sweepOnly }),
      }),
    ).pipe(
      Effect.flatMap((lost) =>
        lost.length === 0
          ? Effect.void
          : deps.work
              .enqueueReadMarks(lost)
              .pipe(
                Effect.andThen(
                  Effect.logInfo(`The Slack sweep sent ${lost.length} read marks again.`),
                ),
              ),
      ),
      Effect.catchTags({
        DatabaseError: () => Effect.logWarning("The Slack sweep of read marks failed."),
        TimeoutError: () => Effect.logWarning("The Slack sweep of read marks timed out."),
      }),
    ),
  };
};

export type SlackReadMarks = ReturnType<typeof makeSlackReadMarks>;
