import {
  AccountId,
  FileId,
  MessageFilePlaceView,
  MessageFilesView,
  type MessageFilesViewEncoded,
  MessageId,
  SlackFilePlaceView,
} from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import { IpcChannel, type MessageFilesChannel } from "../../ipc.ts";
import { MessageFiles } from "./MessageFiles.ts";

/**
 * The main process's answers to the window's requests about the files of
 * saved messages, without Electron: `index.ts` registers each with
 * `ipcMain.handle`, and tests call them directly.
 *
 * The window is not trusted. Every argument is decoded before use (ids
 * are UUIDs, the account id as `AccountId`), and a bad one changes
 * nothing. A download names ids only (a Slack file by its message and its
 * position, a whole number from 0 to 9): the name it is saved under comes
 * from the message the main process holds. A log line here never repeats
 * what the window sent.
 */

/** The view as it crosses IPC, for answers and for pushes. */
export const encodeMessageFilesView = Schema.encodeSync(MessageFilesView);

const decodePlace = Schema.decodeUnknownOption(Schema.Struct({ place: MessageFilePlaceView }));
const decodeFile = Schema.decodeUnknownOption(
  Schema.Struct({ accountId: AccountId, fileId: FileId }),
);
const decodeSlackPlace = Schema.decodeUnknownOption(Schema.Struct({ place: SlackFilePlaceView }));
const decodeSlackFile = Schema.decodeUnknownOption(
  Schema.Struct({
    accountId: AccountId,
    messageId: MessageId,
    position: SlackFilePlaceView.fields.position,
  }),
);

const refused = (what: string) =>
  Effect.logWarning(`The window sent ${what} that is not valid; nothing was done.`);

export type MessageFilesIpcHandlers = Record<
  MessageFilesChannel,
  (input: unknown) => Effect.Effect<MessageFilesViewEncoded>
>;

export const makeMessageFilesIpcHandlers = Effect.gen(function* () {
  const files = yield* MessageFiles;

  const answer = (action: Effect.Effect<void>) =>
    action.pipe(Effect.andThen(files.view), Effect.map(encodeMessageFilesView));

  const handlers: MessageFilesIpcHandlers = {
    [IpcChannel.getMessageFiles]: () => answer(Effect.void),
    [IpcChannel.downloadMessageFile]: (input) => {
      const request = decodePlace(input);
      return answer(
        Option.isSome(request)
          ? // Started, never waited for: the view says how it goes.
            files.downloadFile(request.value.place)
          : refused("a file to download"),
      );
    },
    [IpcChannel.showDownloadedFile]: (input) => {
      const request = decodeFile(input);
      return answer(
        Option.isSome(request)
          ? files.showDownloadedFile(request.value.accountId, request.value.fileId)
          : refused("a download to show"),
      );
    },
    [IpcChannel.downloadSlackFile]: (input) => {
      const request = decodeSlackPlace(input);
      return answer(
        Option.isSome(request)
          ? // Started, never waited for: the view says how it goes.
            files.downloadSlackFile(request.value.place)
          : refused("a Slack file to download"),
      );
    },
    [IpcChannel.showDownloadedSlackFile]: (input) => {
      const request = decodeSlackFile(input);
      return answer(
        Option.isSome(request)
          ? files.showDownloadedSlackFile(
              request.value.accountId,
              request.value.messageId,
              request.value.position,
            )
          : refused("a Slack file's download to show"),
      );
    },
    [IpcChannel.retryMessageFile]: (input) => {
      const request = decodeFile(input);
      return answer(
        Option.isSome(request)
          ? files.retryFile(request.value.accountId, request.value.fileId)
          : refused("a file to load again"),
      );
    },
    [IpcChannel.mediaPlayFailed]: (input) => {
      const request = decodeFile(input);
      return answer(
        Option.isSome(request)
          ? files.mediaPlayFailed(request.value.accountId, request.value.fileId)
          : refused("a file that did not play"),
      );
    },
  };
  return handlers;
});
