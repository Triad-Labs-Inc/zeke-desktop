import { AppearanceView, type AppearanceViewEncoded, FontChoice, ThemeChoice } from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import { type AppearanceChannel, IpcChannel } from "../../ipc.ts";
import { Appearance } from "./Appearance.ts";

/**
 * The main process's answers to the window's requests about the theme
 * and the font, without Electron, like `updatesIpc.ts`. Every answer is the encoded
 * `AppearanceView`. What the window sends is decoded first; anything but
 * a known theme or font changes nothing, and is never logged.
 */

/** The view as it crosses IPC, for answers and for pushes. */
export const encodeAppearanceView = Schema.encodeSync(AppearanceView);

const decodeSetTheme = Schema.decodeUnknownOption(Schema.Struct({ theme: ThemeChoice }));
const decodeSetFont = Schema.decodeUnknownOption(Schema.Struct({ font: FontChoice }));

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

  const setFont = (input: unknown) => {
    const request = decodeSetFont(input);
    return Option.isSome(request)
      ? appearance.chooseFont(request.value.font)
      : Effect.logWarning("The window sent a font that is not valid; nothing was done.");
  };

  const handlers: AppearanceIpcHandlers = {
    [IpcChannel.getAppearance]: () => answer(Effect.void),
    [IpcChannel.setTheme]: (input) => answer(setTheme(input)),
    [IpcChannel.setFont]: (input) => answer(setFont(input)),
  };
  return handlers;
});
