import { Effect, Option, Schema } from "effect";
import { IpcChannel } from "../../ipc.ts";
import { MessageLinks } from "./MessageLinks.ts";

/**
 * The main process's answers to the window's message link requests,
 * without Electron: `index.ts` registers each with `ipcMain.handle`, and
 * tests call them directly. The window names a message by its ids, decoded
 * as uuids before use; the link itself is built here, never by the window.
 */

const decodeCopyMessageLink = Schema.decodeUnknownOption(
  Schema.Struct({
    workspaceId: Schema.String.check(Schema.isUUID()),
    channelId: Schema.String.check(Schema.isUUID()),
    messageId: Schema.String.check(Schema.isUUID()),
  }),
);

export interface MessageLinksIpcHandlers {
  readonly [IpcChannel.copyMessageLink]: (input: unknown) => Effect.Effect<boolean>;
}

export const makeMessageLinksIpcHandlers = Effect.gen(function* () {
  const messageLinks = yield* MessageLinks;
  const handlers: MessageLinksIpcHandlers = {
    [IpcChannel.copyMessageLink]: (input) => {
      const request = decodeCopyMessageLink(input);
      return Option.isSome(request)
        ? messageLinks.copy(request.value)
        : Effect.logWarning(
            "The window sent a message link that is not valid; nothing was copied.",
          ).pipe(Effect.as(false));
    },
  };
  return handlers;
});
