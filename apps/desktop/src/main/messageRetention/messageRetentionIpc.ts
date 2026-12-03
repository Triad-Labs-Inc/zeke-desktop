import {
  AccountId,
  ChannelId,
  MessageRetentionEstimateAnswer,
  type MessageRetentionEstimateAnswerEncoded,
  MessageRetentionSaveAnswer,
  RetentionChoice,
  WorkspaceId,
} from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import { IpcChannel, type MessageRetentionChannel } from "../../ipc.ts";
import { Channels } from "../channels/Channels.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";

/**
 * The main process's answers to the window's "Keep messages" requests
 * (`messageRetention.ts` in `@zeke/shared` says the choices), without
 * Electron: `index.ts` registers each with `ipcMain.handle`, and tests
 * call them directly.
 *
 * - A change of the workspace's choice goes through `Workspaces`, a
 *   channel's through `Channels`, by their actions' rules (the account's
 *   `signed-in` token, never queued, the answer put in the list); each
 *   answers whether the server saved it, with the notice's sentence when
 *   it did not, so the confirmation that asked says it where the person
 *   pressed (`MessageRetentionSaveAnswer`).
 * - The estimate of what a shorter choice would delete is read only while
 *   its confirmation is open, when the window asks, and kept nowhere. A
 *   failure of any kind answers `EstimateUnknown` and shows no notice: the
 *   confirmation says it could not count (`Workspaces.estimateMessageRetention`).
 *
 * The window is not trusted: every argument is decoded before use, and a
 * bad one changes nothing. Never log a choice, a name or an id.
 */

const encodeSaveAnswer = Schema.encodeSync(MessageRetentionSaveAnswer);
const encodeEstimateAnswer = Schema.encodeSync(MessageRetentionEstimateAnswer);

const decodeWorkspaceChoice = Schema.decodeUnknownOption(
  Schema.Struct({ accountId: AccountId, workspaceId: WorkspaceId, keep: RetentionChoice }),
);
const decodeChannelChoice = Schema.decodeUnknownOption(
  Schema.Struct({
    accountId: AccountId,
    workspaceId: WorkspaceId,
    channelId: ChannelId,
    keep: Schema.NullOr(RetentionChoice),
  }),
);
const decodeEstimate = Schema.decodeUnknownOption(
  Schema.Struct({
    accountId: AccountId,
    workspaceId: WorkspaceId,
    channelId: Schema.NullOr(ChannelId),
    keep: RetentionChoice,
  }),
);

const refused = (what: string) =>
  Effect.logWarning(`The window sent ${what} that is not valid; nothing was done.`);

const notSaved = encodeSaveAnswer({
  _tag: "MessageRetentionSaveAnswer",
  saved: false,
  problem: null,
});

const unknownEstimate: MessageRetentionEstimateAnswerEncoded = { _tag: "EstimateUnknown" };

export type MessageRetentionIpcHandlers = Record<
  MessageRetentionChannel,
  (input: unknown) => Effect.Effect<unknown>
>;

/** The answer to a change: whether it was saved, else the notice it left. */
const saveAnswer = (saved: boolean, notice: Effect.Effect<string | null>) =>
  Effect.gen(function* () {
    return encodeSaveAnswer({
      _tag: "MessageRetentionSaveAnswer",
      saved,
      problem: saved ? null : yield* notice,
    });
  });

export const makeMessageRetentionIpcHandlers = Effect.gen(function* () {
  const channels = yield* Channels;
  const workspaces = yield* Workspaces;

  const setForWorkspace = (input: unknown) =>
    Effect.gen(function* () {
      const request = decodeWorkspaceChoice(input);
      if (Option.isNone(request)) {
        yield* refused("a choice of how long messages are kept");
        return notSaved;
      }
      const { accountId, workspaceId, keep } = request.value;
      const saved = yield* workspaces.setMessageRetention(accountId, workspaceId, keep);
      return yield* saveAnswer(saved, workspaces.view.pipe(Effect.map((view) => view.notice)));
    });

  const setForChannel = (input: unknown) =>
    Effect.gen(function* () {
      const request = decodeChannelChoice(input);
      if (Option.isNone(request)) {
        yield* refused("a channel's choice of how long messages are kept");
        return notSaved;
      }
      const { accountId, workspaceId, channelId, keep } = request.value;
      const saved = yield* channels.setMessageRetention(accountId, workspaceId, channelId, keep);
      return yield* saveAnswer(saved, channels.view.pipe(Effect.map((view) => view.notice)));
    });

  const estimate = (input: unknown) =>
    Effect.gen(function* () {
      const request = decodeEstimate(input);
      if (Option.isNone(request)) {
        yield* refused("a request for what a choice would delete");
        return unknownEstimate;
      }
      const { accountId, workspaceId, channelId, keep } = request.value;
      const answer = yield* workspaces.estimateMessageRetention(
        accountId,
        workspaceId,
        channelId,
        keep,
      );
      return answer === undefined ? unknownEstimate : encodeEstimateAnswer(answer);
    });

  const handlers: MessageRetentionIpcHandlers = {
    [IpcChannel.setWorkspaceMessageRetention]: setForWorkspace,
    [IpcChannel.setChannelMessageRetention]: setForChannel,
    [IpcChannel.estimateMessageRetention]: estimate,
  };
  return handlers;
});
