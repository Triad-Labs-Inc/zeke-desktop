import {
  claimSlackChannelsRead,
  type Database,
  type DatabaseError,
  dropSlackChannelsPersonRead,
  endSlackChannelsRead,
  listSlackReadTokens,
  nextSlackChannelsPersonRead,
  pauseSlackChannelsRead,
  releaseSlackChannelsRead,
  saveSlackChannelsListPage,
  saveSlackChannelsMemberPage,
  saveSlackChannelsPersonPage,
  skipSlackChannelsMember,
  type SlackChannelInput,
  type SlackChannelsLease,
  type SlackReadToken,
} from "@zeke/db";
import { Clock, Duration, Effect, Option, type Redacted, Result, Schema } from "effect";
import type { TimeoutError } from "effect/Cause";
import {
  type SlackApi,
  type SlackChannelsAnswer,
  type SlackCallFailure,
  SlackMissingScope,
  SlackNotInChannel,
  SlackRateLimited,
  SlackRefused,
  SlackTokenRevoked,
  SlackUnavailable,
} from "./slackApi.ts";

/**
 * Reads a connected workspace's Slack channels into `slack_channels` and
 * who of the connected people is in each into `slack_channel_members`,
 * page by page, within a time budget. The steps, the phases and the lease
 * are `slackChannels.ts`'s in `@zeke/db`; this is the loop.
 *
 * - Phase `list`: `conversations.list` (Tier 2, "20+ per minute") with the
 *   first connected account that answers, as the people's read picks one;
 *   pages are {@link ChannelsReadSettings.listGap} apart.
 * - Phase `members`: `users.conversations` (Tier 3, "50+ per minute") with
 *   each connected person's own token, by Slack user id, pages
 *   {@link ChannelsReadSettings.membersGap} apart. That one call per
 *   person and page answers both every private channel they are in and
 *   which channels they are in, so membership costs pages per connected
 *   person (usually one), not pages per channel as `conversations.members`
 *   would (https://docs.slack.dev/apis/web-api/rate-limits).
 * - Every call goes through `withToken` (the server's `withStoredToken`,
 *   as `Slack.withAccountToken` does), so a token that no longer decrypts
 *   or that Slack says is dead turns that account `revoked` and tells its
 *   room; it counts as done in the `members` phase (its rows go at the
 *   end, since it is not connected any more). A person who lacks a scope
 *   is skipped, and the read then marks nothing gone.
 * - People whose own channels alone are due (their own account connected,
 *   or they joined a channel Zeke must look at again) are read once no
 *   whole read is due, `users.conversations` with each one's token, in
 *   the same run when a whole read ends with time to spare. A connection
 *   never restarts a whole read under way.
 * - Slack's `Retry-After` is waited out within the budget, or saved as
 *   the read's pause for the hourly sweep. A cursor Slack no longer takes
 *   (`invalid_cursor`) starts the phase's pages again.
 * - A save that answers `false` (the lease was taken, the read was made
 *   due afresh, the workspace disconnected) ends the run and gives back
 *   what lease it may still hold, so the next run never waits for it.
 * - A whole read that ended then reads the Zeke Sync bot's own channels
 *   ({@link makeChannelsReader}'s `afterWholeRead`: `users.conversations`
 *   with the bot's token, only with `SLACK_BOT=on` and a ready bot), which
 *   says where the bot is.
 *
 * Every failure is logged as a fixed sentence: never a token, a name or an id.
 */

export interface ChannelsReadSettings {
  /** The pause between two pages of `conversations.list`. */
  readonly listGap: Duration.Duration;
  /** The pause between two pages of `users.conversations`. */
  readonly membersGap: Duration.Duration;
  /** The most channels one page asks for: 200, as both pages recommend. */
  readonly pageSize: number;
}

/** A page every 3 seconds stays under Tier 2; every 1.2 seconds under Tier 3. */
export const defaultChannelsReadSettings: ChannelsReadSettings = {
  listGap: Duration.seconds(3),
  membersGap: Duration.millis(1200),
  pageSize: 200,
};

const optionalFlag = Schema.optional(Schema.NullOr(Schema.Boolean));

/**
 * A conversation object, with only what Zeke keeps
 * (https://docs.slack.dev/reference/objects/conversation-object):
 * `is_ext_shared` is "part of a Shared Channel with a remote
 * organization", and `is_pending_ext_shared` is treated the same, as the
 * object's page says to. `is_shared` alone also covers channels shared
 * inside one Enterprise organisation, so it is not read.
 */
const SlackConversation = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  is_private: optionalFlag,
  is_group: optionalFlag,
  is_archived: optionalFlag,
  is_ext_shared: optionalFlag,
  is_pending_ext_shared: optionalFlag,
  is_im: optionalFlag,
  is_mpim: optionalFlag,
  num_members: Schema.optional(Schema.NullOr(Schema.Number)),
  // When and by whom it was created: auto-sync's "new" (`slackAutoSync.ts`).
  created: Schema.optional(Schema.NullOr(Schema.Number)),
  creator: Schema.optional(Schema.NullOr(Schema.String)),
});

const decodeConversation = Schema.decodeUnknownOption(SlackConversation);

/** A channel object read into what Zeke keeps; `None` for one that is not a channel. */
export const toChannelInput = (raw: unknown): Option.Option<SlackChannelInput> =>
  decodeConversation(raw).pipe(
    Option.filter((channel) => channel.is_im !== true && channel.is_mpim !== true),
    Option.map((channel) => ({
      slackChannelId: channel.id,
      name: channel.name ?? channel.id,
      isPrivate: channel.is_private === true || channel.is_group === true,
      isShared: channel.is_ext_shared === true || channel.is_pending_ext_shared === true,
      isArchived: channel.is_archived === true,
      memberCount:
        typeof channel.num_members === "number" && Number.isSafeInteger(channel.num_members)
          ? channel.num_members
          : null,
      createdSeconds: channel.created ?? null,
      creatorSlackUserId: channel.creator ?? null,
    })),
  );

const channelsOf = (answer: SlackChannelsAnswer) =>
  answer.channels.flatMap((raw) => Option.toArray(toChannelInput(raw)));

/** How the read ended, for the caller to tell the workspace's room. */
export interface ChannelsReadOutcome {
  /** The read went through every phase: the tab may show other channels. */
  readonly ended: boolean;
  /**
   * A page saved a change the channel list shows (a linked channel
   * renamed, or unlinked because it became private), whether or not the
   * read ended.
   */
  readonly linksChanged: boolean;
}

const nothingDone: ChannelsReadOutcome = { ended: false, linksChanged: false };

export interface ChannelsReader {
  /**
   * Reads the workspace's channels for at most `budget`, if its read is
   * due and free. Never fails: every failure is logged and the read stays
   * due where that makes sense.
   */
  readonly read: (
    workspaceId: string,
    budget: Duration.Duration,
  ) => Effect.Effect<ChannelsReadOutcome>;
}

/** What one Slack call's failure means for the read. */
type FailureStep =
  | { readonly kind: "wait"; readonly seconds: number }
  | { readonly kind: "revoked" }
  | { readonly kind: "restart" }
  | { readonly kind: "skip" }
  | { readonly kind: "stop" };

const stepOf = (failure: SlackCallFailure, cursor: string | null): FailureStep => {
  if (failure instanceof SlackRateLimited) {
    return { kind: "wait", seconds: failure.retryAfterSeconds };
  }
  if (failure instanceof SlackTokenRevoked) {
    return { kind: "revoked" };
  }
  if (failure instanceof SlackRefused && failure.code === "invalid_cursor" && cursor !== null) {
    return { kind: "restart" };
  }
  if (
    failure instanceof SlackMissingScope ||
    failure instanceof SlackRefused ||
    failure instanceof SlackNotInChannel
  ) {
    return { kind: "skip" };
  }
  if (failure instanceof SlackUnavailable) {
    return { kind: "stop" };
  }
  return failure satisfies never;
};

export const makeChannelsReader = (deps: {
  readonly run: <A, E>(query: Effect.Effect<A, E, Database>) => Effect.Effect<A, E | TimeoutError>;
  readonly slackApi: SlackApi;
  /**
   * Runs `call` with a connected account's token: one that does not
   * decrypt, or that Slack says is dead, marks the account and fails with
   * `SlackTokenRevoked`.
   */
  readonly withToken: <A>(
    workspaceId: string,
    entry: SlackReadToken,
    call: (token: Redacted.Redacted) => Effect.Effect<A, SlackCallFailure>,
  ) => Effect.Effect<A, SlackCallFailure>;
  readonly settings: ChannelsReadSettings;
  /**
   * Run once a whole read ended, for the workspace: the read of the Zeke
   * Sync bot's own channels (`slackBotMembership.ts`). Never fails. It
   * answers whether it changed where the bot is, which the channel list
   * says (`botPosts`), so the read says its links changed.
   */
  readonly afterWholeRead?: (workspaceId: string) => Effect.Effect<boolean>;
}): ChannelsReader => {
  const { run, slackApi, settings } = deps;

  const release = (lease: SlackChannelsLease, stillDue: boolean) =>
    run(releaseSlackChannelsRead({ lease, stillDue })).pipe(Effect.ignore);

  /**
   * Under a lease with no whole read due: each person whose own channels
   * are due, page by page, until none is left (`ended`) or the budget runs
   * out. A person whose channels cannot be read (a dead token, a scope not
   * granted) is no longer due.
   */
  const readPeople = (
    lease: SlackChannelsLease,
    tokens: ReadonlyArray<SlackReadToken>,
    steps: {
      readonly waitOrPause: (
        seconds: number,
      ) => Effect.Effect<boolean, DatabaseError | TimeoutError>;
      readonly timeForMore: (
        gap: Duration.Duration,
      ) => Effect.Effect<boolean, DatabaseError | TimeoutError>;
      readonly pages: { linksChanged: boolean };
    },
  ): Effect.Effect<{ readonly ended: boolean }, DatabaseError | TimeoutError> =>
    Effect.gen(function* () {
      const slackUserIds = tokens.map((entry) => entry.slackUserId);
      while (true) {
        const person = yield* run(nextSlackChannelsPersonRead({ lease, slackUserIds }));
        if (person === undefined) {
          yield* release(lease, true);
          return { ended: true };
        }
        const entry = tokens.find((candidate) => candidate.slackUserId === person.slackUserId);
        if (entry === undefined) {
          // Never: the next person always has a token.
          yield* release(lease, true);
          return nothingDone;
        }
        let cursor = person.cursor;
        while (true) {
          const answer = yield* deps
            .withToken(lease.workspaceId, entry, (token) =>
              slackApi.listOwnChannels(token, { cursor, limit: settings.pageSize }),
            )
            .pipe(Effect.result);
          if (Result.isFailure(answer)) {
            const step = stepOf(answer.failure, cursor);
            if (step.kind === "wait") {
              if (yield* steps.waitOrPause(step.seconds)) continue;
              return nothingDone;
            }
            if (step.kind === "restart") {
              cursor = null;
              continue;
            }
            if (step.kind === "stop") {
              yield* Effect.logWarning("Reading Slack's channels failed: Slack was unavailable.");
              yield* release(lease, true);
              return nothingDone;
            }
            // A dead token (marked by `withToken`) or a scope not granted.
            yield* run(dropSlackChannelsPersonRead({ lease, person }));
            break;
          }
          const saved = yield* run(
            saveSlackChannelsPersonPage({
              lease,
              person,
              channels: channelsOf(answer.success),
              nextCursor: answer.success.nextCursor,
            }),
          );
          steps.pages.linksChanged ||= saved.linksChanged;
          if (!saved.saved) {
            yield* release(lease, true);
            return nothingDone;
          }
          if (!(yield* steps.timeForMore(settings.membersGap))) {
            return nothingDone;
          }
          // A newer read of them replaced this one: it starts from its own place.
          if (saved.replaced || answer.success.nextCursor === null) {
            break;
          }
          cursor = answer.success.nextCursor;
        }
      }
    });

  /**
   * Reads under the lease. Whether a saved page changed a link is noted
   * in `pages` as it is saved, so a run that stops later, or is cut short
   * by the budget, still says so.
   */
  const readLeased = (
    start: SlackChannelsLease,
    deadline: number,
    pages: { linksChanged: boolean },
  ): Effect.Effect<{ readonly ended: boolean }, DatabaseError | TimeoutError> =>
    Effect.gen(function* () {
      const lease = start;
      const tokens = yield* run(listSlackReadTokens(lease.workspaceId));
      const byPerson = [...tokens].toSorted((left, right) =>
        left.slackUserId < right.slackUserId ? -1 : left.slackUserId > right.slackUserId ? 1 : 0,
      );
      let phase = lease.phase;
      let cursor = lease.cursor;
      let member = lease.memberSlackUserId;
      // The `list` phase's account, as an index into `tokens`.
      let listIndex = 0;

      /** Waits out Slack's limit within the budget; `false` once it saved a pause instead. */
      const waitOrPause = (seconds: number) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          if (now + seconds * 1000 < deadline) {
            yield* Effect.sleep(Duration.seconds(seconds));
            return true;
          }
          yield* run(pauseSlackChannelsRead({ lease, seconds }));
          yield* Effect.logInfo("Reading Slack's channels waits for Slack's rate limit.");
          return false;
        });

      /** Whether there is time for one more page after `gap`; releases the lease when not. */
      const timeForMore = (gap: Duration.Duration) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          if (now + Duration.toMillis(gap) >= deadline) {
            yield* release(lease, true);
            return false;
          }
          yield* Effect.sleep(gap);
          return true;
        });

      if (!lease.due) {
        return yield* readPeople(lease, tokens, { waitOrPause, timeForMore, pages });
      }

      while (true) {
        if (phase === "list") {
          const listEntry = tokens[listIndex];
          if (listEntry === undefined) {
            yield* Effect.logWarning("No connected Slack account could list the channels.");
            yield* release(lease, false);
            return nothingDone;
          }
          const answer = yield* deps
            .withToken(lease.workspaceId, listEntry, (token) =>
              slackApi.listChannels(token, { cursor, limit: settings.pageSize }),
            )
            .pipe(Effect.result);
          if (Result.isFailure(answer)) {
            const step = stepOf(answer.failure, cursor);
            if (step.kind === "wait") {
              if (yield* waitOrPause(step.seconds)) continue;
              return nothingDone;
            }
            if (step.kind === "restart") {
              cursor = null;
              continue;
            }
            if (step.kind === "revoked" || step.kind === "skip") {
              // A dead token was marked by `withToken`; the next account lists.
              listIndex += 1;
              continue;
            }
            yield* Effect.logWarning("Reading Slack's channels failed: Slack was unavailable.");
            yield* release(lease, true);
            return nothingDone;
          }
          const saved = yield* run(
            saveSlackChannelsListPage({
              lease,
              channels: channelsOf(answer.success),
              nextCursor: answer.success.nextCursor,
            }),
          );
          pages.linksChanged ||= saved.linksChanged;
          if (!saved.saved) {
            // The lease or the read moved on: give back what this run may still hold.
            yield* release(lease, true);
            return nothingDone;
          }
          if (answer.success.nextCursor === null) {
            phase = "members";
            cursor = null;
            member = null;
          } else {
            cursor = answer.success.nextCursor;
          }
          if (!(yield* timeForMore(settings.listGap))) {
            return nothingDone;
          }
          continue;
        }

        // Phase `members`: the person being read, or the next one after the last done.
        const current = member;
        const entry =
          cursor !== null && current !== null
            ? byPerson.find((candidate) => candidate.slackUserId === current)
            : byPerson.find((candidate) => current === null || candidate.slackUserId > current);
        if (entry === undefined) {
          if (cursor !== null) {
            // The person being read is no longer connected: go on after them.
            cursor = null;
            continue;
          }
          const ended = yield* run(endSlackChannelsRead({ lease }));
          if (!ended) {
            yield* release(lease, true);
          } else if (
            deps.afterWholeRead !== undefined &&
            (yield* deps.afterWholeRead(lease.workspaceId))
          ) {
            pages.linksChanged = true;
          }
          return { ended };
        }
        const done = (skipped: boolean) =>
          Effect.gen(function* () {
            if (skipped) {
              yield* run(skipSlackChannelsMember({ lease, slackUserId: entry.slackUserId }));
              return true;
            }
            const saved = yield* run(
              saveSlackChannelsMemberPage({
                lease,
                slackUserId: entry.slackUserId,
                channels: [],
                nextCursor: null,
              }),
            );
            return saved.saved;
          });
        const answer = yield* deps
          .withToken(lease.workspaceId, entry, (token) =>
            slackApi.listOwnChannels(token, { cursor, limit: settings.pageSize }),
          )
          .pipe(Effect.result);
        if (Result.isFailure(answer)) {
          const step = stepOf(answer.failure, cursor);
          if (step.kind === "wait") {
            if (yield* waitOrPause(step.seconds)) continue;
            return nothingDone;
          }
          if (step.kind === "restart") {
            cursor = null;
            member =
              byPerson.findLast((candidate) => candidate.slackUserId < entry.slackUserId)
                ?.slackUserId ?? null;
            continue;
          }
          if (step.kind === "stop") {
            yield* Effect.logWarning("Reading Slack's channels failed: Slack was unavailable.");
            yield* release(lease, true);
            return nothingDone;
          }
          // A dead token (marked by `withToken`) counts as done: the
          // account is no longer connected, so its rows go at the end.
          if (!(yield* done(step.kind === "skip"))) {
            yield* release(lease, true);
            return nothingDone;
          }
          member = entry.slackUserId;
          cursor = null;
          continue;
        }
        const saved = yield* run(
          saveSlackChannelsMemberPage({
            lease,
            slackUserId: entry.slackUserId,
            channels: channelsOf(answer.success),
            nextCursor: answer.success.nextCursor,
          }),
        );
        pages.linksChanged ||= saved.linksChanged;
        if (!saved.saved) {
          yield* release(lease, true);
          return nothingDone;
        }
        member = entry.slackUserId;
        cursor = answer.success.nextCursor;
        if (!(yield* timeForMore(settings.membersGap))) {
          return nothingDone;
        }
      }
    });

  return {
    read: (workspaceId, budget) =>
      Effect.gen(function* () {
        const budgetMillis = Duration.toMillis(budget);
        const deadline = (yield* Clock.currentTimeMillis) + budgetMillis;
        const pages = { linksChanged: false };
        let ended = false;
        // A whole read that ends with time to spare goes on with the people
        // whose own channels are due, under a lease of their own.
        for (let turn = 0; turn < 2; turn += 1) {
          const left = deadline - (yield* Clock.currentTimeMillis);
          if (left <= 0) {
            break;
          }
          // The lease outlives the budget a little, so a run that stops on
          // time never loses it; a run that dies frees it when it expires.
          const lease = yield* run(
            claimSlackChannelsRead({ workspaceId, seconds: Math.ceil(left / 1000) + 30 }),
          );
          if (lease === undefined) {
            break;
          }
          const outcome = yield* readLeased(lease, deadline, pages).pipe(
            Effect.timeoutOrElse({
              duration: Duration.millis(left),
              orElse: () =>
                release(lease, true).pipe(
                  Effect.andThen(Effect.logInfo("Reading Slack's channels goes on later.")),
                  Effect.as(nothingDone),
                ),
            }),
            Effect.catch(() =>
              release(lease, true).pipe(
                Effect.andThen(
                  Effect.logWarning("Reading Slack's channels failed: a query failed."),
                ),
                Effect.as(nothingDone),
              ),
            ),
          );
          ended ||= outcome.ended;
          if (!outcome.ended || !lease.due) {
            break;
          }
        }
        return { ended, linksChanged: pages.linksChanged };
      }).pipe(
        Effect.catch(() =>
          Effect.logWarning("Reading Slack's channels failed: a query failed.").pipe(
            Effect.as(nothingDone),
          ),
        ),
      ),
  };
};
