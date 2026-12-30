import { type Database, findSlackBotReader, markSlackBotNotInChannel } from "@zeke/db";
import { WorkspacesUnavailable } from "@zeke/shared/Server";
import { Clock, Effect, Option, Predicate, type Redacted, Result } from "effect";
import type { TimeoutError } from "effect/Cause";
import { SlackTokenRevoked } from "./slackApi.ts";

/**
 * The Zeke Sync bot as a reader (`SLACK_BOT=on` only): in a linked
 * channel it is in, a read Zeke makes goes as the bot first, and people's
 * tokens read only when the bot does not. Where it reads, its answer goes
 * exactly where a person's would: the bot never reads a channel that is
 * not linked ({@link findSlackBotReader}), and nothing it reads widens
 * who sees what in Zeke (a private Slack channel is still listed only by
 * people's own memberships).
 *
 * The readers that ask it first:
 *
 * - `conversations.history` and `conversations.replies` through the live
 *   consumer's `readSlack` (`slackInbound.ts`): the history copy, a
 *   reaction's message (`liveMessageAt`), a reply's parent, an edit read
 *   again; and `users.info` and `bots.info` there, a message's author
 *   (with `users:read`, never `users:read.email`: a person the bot reads
 *   tells Zeke no email, so a stored one stays). Its other reads there
 *   (`team.info`, `conversations.info`, `chat.getPermalink`) and the file
 *   copy's stay with people's tokens.
 * - A link's boundary (`Slack.ts`, `boundaryOf`).
 * - The lost-post read of a post whose answer was lost (`slackOutbound.ts`).
 * - Downloading a file left in Slack (`slackFileReaders.ts`, the `bot`
 *   source).
 *
 * {@link ReadAsBot} answers `None` when the bot does not read: the switch
 * off, no ready bot, the channel not linked or the bot not in it. Two
 * answers of Slack also make it `None`, so people's tokens read in the
 * same run: `not_in_channel` (or `channel_not_found`) notes the bot out
 * of the channel (`markSlackBotNotInChannel`, never a removal: nobody is
 * known to have taken it out), and a dead or unreadable token turns the
 * bot `revoked` (`Slack.withBotToken`). A missing scope also makes it
 * `None`, and the bot is not asked for that method in that workspace for
 * {@link botMissingScopeMillis}. Every other answer goes to the
 * caller as a person's would: Slack's rate limit or Slack out of reach
 * waits, since the limit is per app, workspace and method, whatever the
 * token (https://docs.slack.dev/apis/web-api/rate-limits), and the caller
 * pauses the method in `slack_pauses` as for any reader; a refusal is the
 * caller's to judge (a file Slack deleted ends a download, another
 * refusal tries people's tokens).
 *
 * Logs are fixed sentences: never a token, a name or an id.
 */

/** The bot as a reader of one linked channel (`findSlackBotReader`'s answer). */
export interface SlackBotReader {
  readonly botUserId: string;
  /** Our clock before the call, for a `not_in_channel` it may answer. */
  readonly startedAt: string;
}

/**
 * A read as the bot of the linked channel, with Slack's `method` (for its
 * missing scope, below); see the top of this file. `found` is the reader
 * a caller already looked up (the download's `bot` source), so it is not
 * looked up again. Fails with the call's own failures but those it
 * handles.
 */
export type ReadAsBot = <A, E>(
  channel: { readonly workspaceId: string; readonly slackChannelId: string },
  method: string,
  call: (token: Redacted.Redacted) => Effect.Effect<A, E>,
  found?: SlackBotReader,
) => Effect.Effect<Option.Option<A>, E>;

/**
 * How long the bot is not asked again for a method whose call Slack
 * refused for a missing scope (`missing_scope`), in a workspace: an hour.
 * Its scopes change only with a new approval, so an hour of people's
 * tokens costs little, and a bot missing a scope never spends a failed
 * call on every read (the slow tier allows one a minute). Kept in the
 * Worker's memory, like read marks' `withoutLastRead`: a new Worker asks
 * once again.
 */
export const botMissingScopeMillis = 60 * 60 * 1000;

export interface SlackBotReadsDeps {
  /** `SLACK_BOT=on`: with it off the bot reads nothing, and no query is made. */
  readonly botOn: boolean;
  readonly run: <A, E>(query: Effect.Effect<A, E, Database>) => Effect.Effect<A, E | TimeoutError>;
  /** `Slack.withBotToken`: the one way a call as the bot starts. */
  readonly withBotToken: <A, E>(
    workspaceId: string,
    call: (token: Redacted.Redacted) => Effect.Effect<A, E>,
  ) => Effect.Effect<Option.Option<A>, E | SlackTokenRevoked | WorkspacesUnavailable>;
  /** Tells the workspace's room `SlackChanged` (no link changed), after the work. */
  readonly tellChanged: (workspaceId: string) => Effect.Effect<void>;
}

/** A query of ours that failed: the bot is passed over, and people's tokens read. */
const skipped = <A>(reason: string) =>
  Effect.logWarning(`Reading as Zeke Sync was skipped: ${reason}`).pipe(
    Effect.as(Option.none<A>()),
  );

export const makeReadAsBot = (deps: SlackBotReadsDeps): ReadAsBot => {
  /** `<workspace>:<method>` the bot lacks a scope for, until when (our clock, ms). */
  const missingScope = new Map<string, number>();
  return <A, E>(
    channel: { readonly workspaceId: string; readonly slackChannelId: string },
    method: string,
    call: (token: Redacted.Redacted) => Effect.Effect<A, E>,
    found?: SlackBotReader,
  ): Effect.Effect<Option.Option<A>, E> =>
    Effect.gen(function* () {
      if (!deps.botOn) {
        return Option.none<A>();
      }
      const scopeKey = `${channel.workspaceId}:${method}`;
      const now = yield* Clock.currentTimeMillis;
      if ((missingScope.get(scopeKey) ?? 0) > now) {
        return Option.none<A>();
      }
      missingScope.delete(scopeKey);
      const looked =
        found === undefined
          ? yield* deps.run(findSlackBotReader(channel)).pipe(Effect.result)
          : Result.succeed(found);
      if (Result.isFailure(looked)) {
        return yield* skipped<A>(
          Predicate.isTagged(looked.failure, "DatabaseError")
            ? `${looked.failure.reason} failed`
            : "a query timed out",
        );
      }
      const reader = looked.success;
      if (reader === undefined) {
        return Option.none<A>();
      }
      const answer = yield* deps.withBotToken(channel.workspaceId, call).pipe(Effect.result);
      if (Result.isSuccess(answer)) {
        return answer.success;
      }
      const failure = answer.failure;
      // A dead or unreadable token was marked by `withBotToken`.
      if (failure instanceof SlackTokenRevoked) {
        return Option.none<A>();
      }
      if (failure instanceof WorkspacesUnavailable) {
        return yield* skipped<A>("a query failed");
      }
      if (Predicate.isTagged(failure, "SlackMissingScope")) {
        missingScope.set(scopeKey, now + botMissingScopeMillis);
        yield* Effect.logWarning(
          "Zeke Sync lacks a scope for a Slack read; people's accounts read it for an hour.",
        );
        return Option.none<A>();
      }
      if (!Predicate.isTagged(failure, "SlackNotInChannel")) {
        // Every other answer is the caller's, as a person's would be.
        return yield* Effect.fail(failure);
      }
      const changed = yield* deps
        .run(
          markSlackBotNotInChannel({
            workspaceId: channel.workspaceId,
            slackChannelId: channel.slackChannelId,
            botUserId: reader.botUserId,
            startedAt: reader.startedAt,
          }),
        )
        .pipe(
          Effect.catch(() =>
            Effect.logWarning("Noting Zeke Sync out of a linked Slack channel failed.").pipe(
              Effect.as(false),
            ),
          ),
        );
      if (changed) {
        yield* deps.tellChanged(channel.workspaceId);
      }
      yield* Effect.logInfo(
        "Zeke Sync was not in a linked Slack channel it was held in; people's accounts read it.",
      );
      return Option.none<A>();
    });
};
