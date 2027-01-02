import type { StudioScope } from "@zeke/shared";
import { isNotificationsPaused } from "@zeke/shared/notifySettings";
import { Clock, DateTime, Effect, Layer } from "effect";
import { Accounts } from "../accounts/Accounts.ts";
import { describeFailure, findSession } from "../accounts/accountSessions.ts";
import { classifySendFailure } from "../messages/sendQueue.ts";
import { Notifications, Notifier } from "../notifications/Notifications.ts";
import { NotificationSettings } from "../notificationSettings/NotificationSettings.ts";
import { PlaceListener } from "../PlaceListener.ts";
import { ServerApi } from "../ServerApi.ts";
import type { SendMessageFailure } from "../serverApi/types.ts";
import { activeAccountIdOf } from "../workspaces/workspaceLists.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";
import { StudioNotices, StudioSending, WorkspaceSendFailed } from "./StudioSending.ts";

/** `StudioSending` and `StudioNotices` over the app's own server calls and notifications. */

const cannotPost = "You can’t post there.";

/** What each refusal of a send means to somebody who only sees where it was for. */
const refusals: Readonly<
  Record<Extract<ReturnType<typeof classifySendFailure>, { kind: "refused" }>["problem"], string>
> = {
  "not-in-channel": cannotPost,
  gone: cannotPost,
  "was-gone": cannotPost,
  "person-left": cannotPost,
  "not-done": cannotPost,
  invalid: cannotPost,
  "files-gone": cannotPost,
  archived: "That channel is archived.",
  "slack-account": "That channel is synced with Slack, and your Slack account isn’t connected.",
  "slack-too-long": "It is too long for Slack, which gets it too.",
  "thread-gone": "The message it replies to is gone.",
  "cannot-reply": "That message can’t have replies.",
};

const unreachable = "Zeke could not reach the workspace. Try again.";

const failedWith = (failure: SendMessageFailure): WorkspaceSendFailed => {
  const outcome = classifySendFailure(failure);
  return outcome.kind === "refused"
    ? new WorkspaceSendFailed({
        reason:
          outcome.problem === "slack-account" || outcome.problem === "slack-too-long"
            ? "needs_person"
            : "refused",
        message: refusals[outcome.problem],
      })
    : outcome.kind === "sign-in"
      ? new WorkspaceSendFailed({ reason: "signed_out", message: "Sign in to this account again." })
      : new WorkspaceSendFailed({ reason: "unknown", message: unreachable });
};

export const studioSendingLayer = Layer.effect(
  StudioSending,
  Effect.gen(function* () {
    const accounts = yield* Accounts;
    const server = yield* ServerApi;

    const call = <A>(
      { accountId, workspaceId }: StudioScope,
      request: (token: string, workspaceId: string) => Effect.Effect<A, SendMessageFailure>,
    ): Effect.Effect<A, WorkspaceSendFailed> =>
      findSession(accounts, accountId).pipe(
        Effect.flatMap((lookup) =>
          lookup.found
            ? request(lookup.session.token, workspaceId).pipe(
                Effect.tapError((failure) =>
                  Effect.logWarning(`Sending from Studio failed: ${describeFailure(failure)}`),
                ),
                Effect.mapError(failedWith),
              )
            : Effect.fail(
                new WorkspaceSendFailed({
                  reason: "signed_out",
                  message: "Sign in to this account again.",
                }),
              ),
        ),
      );

    return {
      channels: (scope) => call(scope, (token, id) => server.listChannels(token, id)),
      findDm: (scope, userId) =>
        call(scope, (token, id) => server.findConversation(token, id, [userId])).pipe(
          Effect.map(({ conversation }) => conversation),
        ),
      openDm: (scope, userId) =>
        call(scope, (token, id) => server.startConversation(token, id, [userId])).pipe(
          Effect.map(({ conversation }) => conversation),
        ),
      companiesIn: (scope, channelId) =>
        call(scope, (token, id) => server.listChannelCompanies(token, id, channelId)).pipe(
          Effect.map(({ companies, hasUnnamed, sharedChangedAt }) => ({
            companies: hasUnnamed ? [...companies, null] : companies,
            changedAt: sharedChangedAt === null ? null : DateTime.formatIso(sharedChangedAt),
          })),
        ),
      findSent: (scope, channelId, clientMessageId) =>
        call(scope, (token, id) =>
          server.findSentMessage(token, id, channelId, clientMessageId),
        ).pipe(Effect.map(({ message }) => message)),
      send: (scope, { channelId, clientMessageId, text, parentMessageId, ...message }) =>
        call(scope, (token, id) =>
          server.sendMessage(token, id, channelId, {
            clientMessageId,
            text,
            ...(message.sentByAgent === null ? {} : { sentByAgent: message.sentByAgent }),
            ...(parentMessageId === null ? {} : { parentMessageId }),
            ...(message.alsoInChannel ? { alsoInChannel: true } : {}),
          }),
        ).pipe(Effect.map((sent) => sent.message)),
    };
  }),
);

/** As much of a message as a notification shows. */
const previewLength = 240;

export const studioNoticesLayer = Layer.effect(
  StudioNotices,
  Effect.gen(function* () {
    const notifier = yield* Notifier;
    const notifications = yield* Notifications;
    const settings = yield* NotificationSettings;
    const workspaces = yield* Workspaces;
    const places = yield* PlaceListener;

    return {
      show: ({ accountId, workspaceId }, { id, title, subtitle, text, target }) =>
        Effect.gen(function* () {
          const values = yield* settings.settingsOf(accountId);
          const now = yield* Clock.currentTimeMillis;
          if (
            values === undefined ||
            isNotificationsPaused(values.pausedUntil, now) ||
            activeAccountIdOf(yield* workspaces.view) !== accountId
          ) {
            return;
          }
          const letters = Array.from(text);
          const body =
            letters.length <= previewLength
              ? text
              : `${letters
                  .slice(0, previewLength - 1)
                  .join("")
                  .trimEnd()}…`;
          yield* notifier.show(
            { title, subtitle, body: values.showMessage ? body : "" },
            { silent: !values.playSound, id },
            target.kind === "message"
              ? notifications
                  .openMessage({
                    key: { accountId, workspaceId, channelId: target.channelId },
                    messageId: target.messageId,
                    threadParentId: target.threadParentId,
                  })
                  .pipe(Effect.asVoid)
              : Effect.gen(function* () {
                  yield* notifier.bringWindowForward;
                  yield* workspaces.select(accountId, workspaceId);
                  yield* places.opened({
                    accountId,
                    workspaceId,
                    place: { kind: "thread", chatId: target.chatId },
                  });
                }),
          );
        }).pipe(
          Effect.catchCause(() => Effect.logWarning("Showing an agent's notification failed.")),
        ),
    };
  }),
);
