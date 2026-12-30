import {
  type Database,
  type DatabaseError,
  type ModeratorSlackDelete,
  pauseSlackMethod,
  slackPauseLeft,
  type WorkspaceMember,
} from "@zeke/db";
import type { WorkspaceActionNotAllowed, WorkspacesUnavailable } from "@zeke/shared/Server";
import { Effect, Option, type Redacted } from "effect";
import { moderatorDeleteRefusals } from "../Messages.ts";
import type { SlackApi, SlackCallFailure } from "./slackApi.ts";

/**
 * An owner's or admin's delete of someone else's message in a channel
 * synced with Slack, done in Slack first, in the request (issue #121;
 * `deleteMessage` in `@zeke/db` plans it, the delete route calls this,
 * then deletes in Zeke). As the Zeke Sync bot for its own post
 * (`withBotToken`), else with the moderator's own account
 * (`withAccountToken`, the one way a call as a person starts).
 *
 * Succeeds once Slack deleted it, or says it is gone already
 * (`message_not_found`). Otherwise 403 `WorkspaceActionNotAllowed` with one
 * of `moderatorDeleteRefusals`, and nothing is deleted anywhere: Slack
 * refused (`refused`, or `botRefused` as the bot; a bot Slack says is not
 * in the channel is noted out, `botNotInChannel`, as its reads do), no token can do it (`noAccount`: none, or a dead
 * one, which `withAccountToken` and `withBotToken` mark), or Slack is out
 * of reach or paused `chat.delete` (`unreachable`; its `Retry-After` is
 * saved in `slack_pauses` for every caller, since Slack's limit is per
 * app, workspace and method, whatever the token).
 *
 * Every log line is a fixed sentence: never a token, an id or a `ts`.
 */
export const makeModeratorSlackDelete = (deps: {
  /** The Slack app is set up: without it nothing can be deleted there. */
  readonly setUp: boolean;
  /** Runs a query, a failed or slow one answered as `WorkspacesUnavailable`. */
  readonly run: <A>(
    query: Effect.Effect<A, DatabaseError, Database>,
  ) => Effect.Effect<A, WorkspacesUnavailable>;
  readonly slackApi: SlackApi;
  readonly withAccountToken: <A>(
    member: WorkspaceMember,
    call: (token: Redacted.Redacted) => Effect.Effect<A, SlackCallFailure>,
  ) => Effect.Effect<Option.Option<A>, SlackCallFailure | WorkspacesUnavailable>;
  readonly withBotToken: <A>(
    workspaceId: string,
    call: (token: Redacted.Redacted) => Effect.Effect<A, SlackCallFailure>,
  ) => Effect.Effect<Option.Option<A>, SlackCallFailure | WorkspacesUnavailable>;
  /** Postgres' clock before a call as the bot (`slackBotCheckStart`). */
  readonly botCheckStart: Effect.Effect<string, WorkspacesUnavailable>;
  /**
   * Notes the bot out of the Slack channel (`markSlackBotNotInChannel`,
   * never a removal), for Slack's `not_in_channel` to a call started at
   * `startedAt`; never fails.
   */
  readonly botNotInChannel: (input: {
    readonly workspaceId: string;
    readonly slackChannelId: string;
    readonly startedAt: string;
  }) => Effect.Effect<void>;
}) => {
  const method = "chat.delete";

  /** What each outcome but `deleted` answers. */
  const refusalOf = {
    refused: moderatorDeleteRefusals.refused,
    "bot-refused": moderatorDeleteRefusals.botRefused,
    "no-token": moderatorDeleteRefusals.noAccount,
    unreachable: moderatorDeleteRefusals.unreachable,
  } as const;

  /** The call in Slack, and what its answer means for the delete. */
  const attempt = (member: WorkspaceMember, plan: ModeratorSlackDelete) =>
    Effect.gen(function* () {
      if (!deps.setUp) {
        return "no-token" as const;
      }
      if ((yield* deps.run(slackPauseLeft(member.workspaceId, method))) > 0) {
        return "unreachable" as const;
      }
      const call = (token: Redacted.Redacted) =>
        deps.slackApi.deleteMessage(token, {
          slackChannelId: plan.slackChannelId,
          ts: plan.slackTs,
        });
      const asBot = plan.kind === "bot";
      const startedAt = asBot ? yield* deps.botCheckStart : "";
      const refused = asBot ? ("bot-refused" as const) : ("refused" as const);
      const deleted = asBot
        ? deps.withBotToken(member.workspaceId, call)
        : deps.withAccountToken(member, call);
      return yield* deleted.pipe(
        Effect.map(
          Option.match({ onNone: () => "no-token" as const, onSome: () => "deleted" as const }),
        ),
        Effect.catchTags({
          // Gone in Slack already: Zeke follows.
          SlackRefused: (failure) =>
            Effect.succeed(failure.code === "message_not_found" ? ("deleted" as const) : refused),
          SlackNotInChannel: () =>
            asBot
              ? deps
                  .botNotInChannel({
                    workspaceId: member.workspaceId,
                    slackChannelId: plan.slackChannelId,
                    startedAt,
                  })
                  .pipe(Effect.as(refused))
              : Effect.succeed(refused),
          SlackMissingScope: () => Effect.succeed(refused),
          // Marked dead by the token's own step.
          SlackTokenRevoked: () => Effect.succeed("no-token" as const),
          SlackUnavailable: () => Effect.succeed("unreachable" as const),
          SlackRateLimited: (limited) =>
            deps
              .run(pauseSlackMethod(member.workspaceId, method, limited.retryAfterSeconds))
              .pipe(
                Effect.andThen(
                  Effect.logWarning("A moderator's delete in Slack was rate limited."),
                ),
                Effect.as("unreachable" as const),
              ),
        }),
      );
    });

  return (
    member: WorkspaceMember,
    plan: ModeratorSlackDelete,
  ): Effect.Effect<void, WorkspaceActionNotAllowed | WorkspacesUnavailable> =>
    attempt(member, plan).pipe(
      Effect.flatMap((outcome) =>
        outcome === "deleted"
          ? Effect.void
          : Effect.logInfo("A moderator's delete was not done in Slack.").pipe(
              Effect.andThen(Effect.fail(refusalOf[outcome])),
            ),
      ),
    );
};
