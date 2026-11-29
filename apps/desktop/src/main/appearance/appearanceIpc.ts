import { AppearanceView, type AppearanceViewEncoded, ThemeChoice } from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import { type AppearanceChannel, IpcChannel } from "../../ipc.ts";
import { Appearance } from "./Appearance.ts";

/**
 * The main process's answers to the window's requests about the theme,
 * without Electron, like `updatesIpc.ts`. Every answer is the encoded
 * `AppearanceView`. What the window sends is decoded first; anything but
 * one of the three themes changes nothing, and is never logged.
 */

/** The view as it crosses IPC, for answers and for pushes. */
export const encodeAppearanceView = Schema.encodeSync(AppearanceView);

const decodeSetTheme = Schema.decodeUnknownOption(Schema.Struct({ theme: ThemeChoice }));

export type AppearanceIpcHandlers = Record<
  AppearanceChannel,
  (input: unknown) => Effect.Effect<AppearanceViewEncoded>
>;

export const makeAppearanceIpcHandlers = Effect.gen(function* () {
  const appearance = yield* Appearance;

  const answer = (action: Effect.Effect<void>) =>
    action.pipe(Effect.andThen(appearance.view), Effect.map(encodeAppearanceView));

  const setTheme = (input: unknown) => {
    const request = decodeSetTheme(input);
    return Option.isSome(request)
      ? appearance.choose(request.value.theme)
      : Effect.logWarning("The window sent a theme that is not valid; nothing was done.");
  };

  const handlers: AppearanceIpcHandlers = {
    [IpcChannel.getAppearance]: () => answer(Effect.void),
    [IpcChannel.setTheme]: (input) => answer(setTheme(input)),
  };
  return handlers;
});
