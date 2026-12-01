import {
  AccountId,
  maxPastedSlackCodeLength,
  SlackView,
  type SlackViewEncoded,
  WorkspaceId,
} from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import { IpcChannel, type SlackChannel } from "../../ipc.ts";
import { Slack } from "./Slack.ts";

/**
 * The main process's answers to the window's Slack requests, without
 * Electron: `index.ts` registers each with `ipcMain.handle`, and tests call
 * them directly. The window is not trusted: every argument is decoded
 * before use, and a bad one changes nothing. Every answer is the encoded
 * `SlackView`, which never holds a token, an address or a code.
 */

export const encodeSlackView = Schema.encodeSync(SlackView);

const onWorkspace = Schema.Struct({ accountId: AccountId, workspaceId: WorkspaceId });
const decodeWorkspace = Schema.decodeUnknownOption(onWorkspace);
const decodePasted = Schema.decodeUnknownOption(
  Schema.String.check(Schema.isMaxLength(maxPastedSlackCodeLength)),
);

const refused = (what: string) =>
  Effect.logWarning(`The window sent ${what} that is not valid; nothing was done.`);

export type SlackIpcHandlers = Record<
  SlackChannel,
  (input: unknown) => Effect.Effect<SlackViewEncoded>
>;

export const makeSlackIpcHandlers = Effect.gen(function* () {
  const slack = yield* Slack;

  const answer = (action: Effect.Effect<void>) =>
    action.pipe(Effect.andThen(slack.view), Effect.map(encodeSlackView));

  const withWorkspace =
    (what: string, act: (accountId: string, workspaceId: string) => Effect.Effect<void>) =>
    (input: unknown) => {
      const request = decodeWorkspace(input);
      return answer(
        Option.isSome(request)
          ? act(request.value.accountId, request.value.workspaceId)
          : refused(what),
      );
    };

  const handlers: SlackIpcHandlers = {
    [IpcChannel.getSlack]: () => answer(Effect.void),
    [IpcChannel.refreshSlack]: () => answer(slack.refresh),
    [IpcChannel.reloadSlack]: () => answer(slack.refreshQuietly),
    [IpcChannel.connectSlack]: withWorkspace("a Slack connect request", (accountId, workspaceId) =>
      slack.connect(accountId, workspaceId),
    ),
    [IpcChannel.pasteSlackCode]: (input) => {
      const text = decodePasted(input);
      return answer(Option.isSome(text) ? slack.pasteCode(text.value) : refused("a Slack code"));
    },
    [IpcChannel.retrySlackConnect]: () => answer(slack.tryAgain),
    [IpcChannel.cancelSlackConnect]: () => answer(slack.cancelConnect),
    [IpcChannel.disconnectSlack]: withWorkspace(
      "a Slack disconnect request",
      (accountId, workspaceId) => slack.disconnect(accountId, workspaceId),
    ),
  };
  return handlers;
});
