import { MacOptionsView, type MacOptionsViewEncoded } from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import { IpcChannel, type MacOptionsChannel } from "../../ipc.ts";
import { MacOptions } from "./MacOptions.ts";

/**
 * The main process's answers to the window's requests about "On this
 * Mac", without Electron, like `appearanceIpc.ts`. Every answer is the
 * encoded `MacOptionsView`. What the window sends is decoded first;
 * anything but one boolean changes nothing, and is never logged.
 */

/** The view as it crosses IPC, for answers and for pushes. */
export const encodeMacOptionsView = Schema.encodeSync(MacOptionsView);

const decodeSetOpenAtLogin = Schema.decodeUnknownOption(Schema.Struct({ open: Schema.Boolean }));
const decodeSwitch = Schema.decodeUnknownOption(Schema.Struct({ on: Schema.Boolean }));

export type MacOptionsIpcHandlers = Record<
  MacOptionsChannel,
  (input: unknown) => Effect.Effect<MacOptionsViewEncoded>
>;

export const makeMacOptionsIpcHandlers = Effect.gen(function* () {
  const macOptions = yield* MacOptions;

  const answer = (action: Effect.Effect<void>) =>
    action.pipe(Effect.andThen(macOptions.view), Effect.map(encodeMacOptionsView));

  const setOpenAtLogin = (input: unknown) => {
    const request = decodeSetOpenAtLogin(input);
    return Option.isSome(request)
      ? macOptions.setOpenAtLogin(request.value.open)
      : Effect.logWarning(
          "The window sent a login item setting that is not valid; nothing was done.",
        );
  };

  const setKeepRunning = (input: unknown) => {
    const request = decodeSwitch(input);
    return Option.isSome(request)
      ? macOptions.setKeepRunning(request.value.on)
      : Effect.logWarning(
          "The window sent a keep running setting that is not valid; nothing was done.",
        );
  };

  const setMissionControlScene = (input: unknown) => {
    const request = decodeSwitch(input);
    return Option.isSome(request)
      ? macOptions.setMissionControlScene(request.value.on)
      : Effect.logWarning(
          "The window sent a Mission Control setting that is not valid; nothing was done.",
        );
  };

  const handlers: MacOptionsIpcHandlers = {
    [IpcChannel.getMacOptions]: () => answer(Effect.void),
    [IpcChannel.setOpenAtLogin]: (input) => answer(setOpenAtLogin(input)),
    [IpcChannel.setKeepRunning]: (input) => answer(setKeepRunning(input)),
    [IpcChannel.setMissionControlScene]: (input) => answer(setMissionControlScene(input)),
  };
  return handlers;
});
