import { AccountId, ChannelId, MessageId, WorkspaceId } from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import { IpcChannel } from "../../ipc.ts";
import type { PinAnswer, PinsAnswer } from "../../pinsIpc.ts";
import { Pins, pinsNotices } from "./Pins.ts";

/**
 * The main process's answers to the window's pin calls, without Electron:
 * `index.ts` registers each with `ipcMain.handle` (for the app's own page
 * only, `answerWindowCalls`), and tests call them directly. The window is
 * not trusted: its arguments are decoded first, and a bad one asks
 * nothing of the server.
 */

const Channel = { accountId: AccountId, workspaceId: WorkspaceId, channelId: ChannelId };
const decodeList = Schema.decodeUnknownOption(
  Schema.Struct({ ...Channel, cursor: Schema.optionalKey(Schema.String) }),
);
const decodeMessage = Schema.decodeUnknownOption(
  Schema.Struct({ ...Channel, messageId: MessageId }),
);

export interface PinsIpcHandlers {
  readonly [IpcChannel.listChannelPins]: (input: unknown) => Effect.Effect<PinsAnswer>;
  readonly [IpcChannel.pinMessage]: (input: unknown) => Effect.Effect<PinAnswer>;
  readonly [IpcChannel.unpinMessage]: (input: unknown) => Effect.Effect<PinAnswer>;
}

const notValid = (what: string) =>
  Effect.logWarning(`The window sent ${what} that is not valid; nothing was done.`);

export const makePinsIpcHandlers = Effect.gen(function* () {
  const pins = yield* Pins;
  const onMessage = (input: unknown, on: boolean): Effect.Effect<PinAnswer> => {
    const request = decodeMessage(input);
    if (Option.isNone(request)) {
      return notValid(on ? "a message to pin" : "a message to unpin").pipe(
        Effect.as({
          ok: false,
          message: on ? pinsNotices.notPinned : pinsNotices.notUnpinned,
        } as const),
      );
    }
    const { accountId, workspaceId, channelId, messageId } = request.value;
    const key = { accountId, workspaceId, channelId };
    return on ? pins.pin(key, messageId) : pins.unpin(key, messageId);
  };
  const handlers: PinsIpcHandlers = {
    [IpcChannel.listChannelPins]: (input) => {
      const request = decodeList(input);
      if (Option.isNone(request)) {
        return notValid("a pins request").pipe(
          Effect.as({ status: "error", message: pinsNotices.notLoaded } as const),
        );
      }
      const { accountId, workspaceId, channelId, cursor } = request.value;
      return pins.listPins({ accountId, workspaceId, channelId }, cursor);
    },
    [IpcChannel.pinMessage]: (input) => onMessage(input, true),
    [IpcChannel.unpinMessage]: (input) => onMessage(input, false),
  };
  return handlers;
});
