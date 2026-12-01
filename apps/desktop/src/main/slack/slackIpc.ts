import {
  AccountId,
  maxPastedSlackCodeLength,
  slackPeopleQueryMaxLength,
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
const decodeSearch = Schema.decodeUnknownOption(
  Schema.Struct({
    ...onWorkspace.fields,
    query: Schema.String.check(Schema.isMaxLength(slackPeopleQueryMaxLength)),
  }),
);
/** A Slack person's id is Zeke's own: a UUID, never longer. */
const decodeMatch = Schema.decodeUnknownOption(
  Schema.Struct({
    ...onWorkspace.fields,
    personId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
    userId: Schema.NullOr(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
  }),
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
      slack.connect(accountId, workspaceId, "workspace"),
    ),
    [IpcChannel.connectOwnSlack]: withWorkspace(
      "a Slack account connect request",
      (accountId, workspaceId) => slack.connect(accountId, workspaceId, "own"),
    ),
    [IpcChannel.disconnectOwnSlack]: withWorkspace(
      "a Slack account disconnect request",
      (accountId, workspaceId) => slack.disconnectOwn(accountId, workspaceId),
    ),
    [IpcChannel.refreshSlackPeople]: withWorkspace(
      "a Slack refresh request",
      (accountId, workspaceId) => slack.refreshFromSlack(accountId, workspaceId),
    ),
    [IpcChannel.searchSlackPeople]: (input) => {
      const request = decodeSearch(input);
      return answer(
        Option.isSome(request)
          ? slack.searchPeople(
              request.value.accountId,
              request.value.workspaceId,
              request.value.query,
            )
          : refused("a Slack people search"),
      );
    },
    [IpcChannel.moreSlackPeople]: withWorkspace(
      "a Slack people page request",
      (accountId, workspaceId) => slack.morePeople(accountId, workspaceId),
    ),
    [IpcChannel.matchSlackPerson]: (input) => {
      const request = decodeMatch(input);
      return answer(
        Option.isSome(request)
          ? slack.matchPerson(
              request.value.accountId,
              request.value.workspaceId,
              request.value.personId,
              request.value.userId,
            )
          : refused("a Slack match request"),
      );
    },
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
