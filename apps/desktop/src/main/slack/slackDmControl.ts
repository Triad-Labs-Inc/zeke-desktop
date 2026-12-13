import { Effect } from "effect";
import type { SlackDmLinkActionResult } from "../../ipc.ts";
import type { SignedInSession } from "../accounts/Accounts.ts";
import { describeFailure } from "../accounts/accountSessions.ts";
import type { ServerApi, SlackCallFailure } from "../ServerApi.ts";
import { noticeFor, slackNotices } from "./slackNotices.ts";

/**
 * Per-DM Slack sync stop & resume calls from the conversation header and
 * composer hint. Kept in its own small module so `Slack.ts` stays focused
 * on workspace-level connection state.
 */
export const makeSlackDmControl = (input: {
  readonly server: ServerApi["Service"];
  readonly sessionFor: (
    accountId: string,
    workspaceId: string,
  ) => Effect.Effect<SignedInSession | undefined>;
}) => {
  const run = (
    accountId: string,
    workspaceId: string,
    call: (token: string) => Effect.Effect<unknown, SlackCallFailure>,
    logLabel: string,
  ): Effect.Effect<SlackDmLinkActionResult> =>
    Effect.gen(function* () {
      const session = yield* input.sessionFor(accountId, workspaceId);
      if (session === undefined) {
        return { ok: false, notice: slackNotices.signInAgain };
      }
      return yield* call(session.token).pipe(
        Effect.as<SlackDmLinkActionResult>({ ok: true }),
        Effect.catch((failure) =>
          Effect.logWarning(`${logLabel}: ${describeFailure(failure)}`).pipe(
            Effect.as<SlackDmLinkActionResult>({
              ok: false,
              notice: noticeFor(failure, slackNotices.notDone),
            }),
          ),
        ),
      );
    });

  return {
    stopChannelDmSync: (accountId: string, workspaceId: string, channelId: string) =>
      run(
        accountId,
        workspaceId,
        (token) => input.server.stopChannelSlackDmSync(token, workspaceId, channelId),
        "Stopping Slack sync for this DM failed",
      ),
    resumeChannelDmSync: (accountId: string, workspaceId: string, channelId: string) =>
      run(
        accountId,
        workspaceId,
        (token) => input.server.resumeChannelSlackDmSync(token, workspaceId, channelId),
        "Resuming Slack sync for this DM failed",
      ),
  };
};
