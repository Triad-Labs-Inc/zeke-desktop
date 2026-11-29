import { type AppearanceView, ThemeChoice } from "@zeke/shared";
import { Context, Effect, Layer, Option, Ref, Schema, Semaphore } from "effect";
import type { SelectionFile } from "../workspaces/SelectionFile.ts";

/**
 * The theme the person chose for this computer: System, Light or Dark.
 * It belongs to the computer, not to an account, so its file sits at the
 * root of the user-data folder and applies before anyone signs in.
 *
 * The choice is handed to `SystemTheme` (Electron's
 * `nativeTheme.themeSource`), which makes the window's
 * `prefers-color-scheme` answer with it: the window's own `.dark` class
 * follows from there, as it follows the operating system. The window only
 * shows which theme is chosen.
 *
 * Without Electron, so tests provide their own system theme, file and
 * listener.
 */

/** Applies the choice to the whole app: the window, its scrollbars, the native menus. */
export class SystemTheme extends Context.Service<
  SystemTheme,
  { set(theme: ThemeChoice): Effect.Effect<void> }
>()("@zeke/desktop/SystemTheme") {}

/** The file that remembers the choice; tests use an in-memory one. */
export class AppearanceFile extends Context.Service<AppearanceFile, SelectionFile["Service"]>()(
  "@zeke/desktop/AppearanceFile",
) {}

/** Hears about every change, to pass it on to the window and the menu. */
export class AppearanceListener extends Context.Service<
  AppearanceListener,
  { changed(view: AppearanceView): Effect.Effect<void> }
>()("@zeke/desktop/AppearanceListener") {}

/** The file as written: version 1. */
const AppearanceFileContents = Schema.fromJsonString(
  Schema.Struct({ version: Schema.Literal(1), theme: ThemeChoice }),
);

const decodeContents = Schema.decodeUnknownOption(AppearanceFileContents);

/**
 * The remembered choice. A missing, unreadable or unknown file means
 * System; it never fails the app.
 */
export const readThemeChoice = (file: AppearanceFile["Service"]) =>
  Effect.gen(function* () {
    const text = yield* file.read.pipe(
      Effect.catch(() =>
        Effect.logWarning("Reading the remembered theme failed.").pipe(Effect.as(undefined)),
      ),
    );
    if (text === undefined) {
      return "system" as const;
    }
    const contents = decodeContents(text);
    if (Option.isNone(contents)) {
      yield* Effect.logWarning("The remembered theme file was unreadable; it is ignored.");
      return "system" as const;
    }
    return contents.value.theme;
  });

const makeAppearance = Effect.gen(function* () {
  const systemTheme = yield* SystemTheme;
  const file = yield* AppearanceFile;
  const listener = yield* AppearanceListener;

  const remembered = yield* readThemeChoice(file);
  yield* systemTheme.set(remembered);
  const theme = yield* Ref.make<ThemeChoice>(remembered);
  // One choice at a time, so the file always ends with the last one.
  const chooseLock = yield* Semaphore.make(1);

  const view: Effect.Effect<AppearanceView> = Ref.get(theme).pipe(
    Effect.map((current) => ({ _tag: "AppearanceView", theme: current, notice: null })),
  );

  /** A failed write is logged: the choice still holds for this run. */
  const choose = (chosen: ThemeChoice) =>
    Effect.gen(function* () {
      yield* Ref.set(theme, chosen);
      yield* systemTheme.set(chosen);
      yield* file
        .write(JSON.stringify({ version: 1, theme: chosen }))
        .pipe(Effect.catch(() => Effect.logWarning("Remembering the theme failed.")));
      // A listener that dies (a window whose frame is going away) changes nothing here.
      yield* view.pipe(
        Effect.flatMap((current) => listener.changed(current)),
        Effect.catchDefect(() => Effect.logWarning("Telling the window about the theme failed.")),
      );
    }).pipe(Semaphore.withPermit(chooseLock));

  return Appearance.of({ view, choose });
});

export class Appearance extends Context.Service<
  Appearance,
  {
    readonly view: Effect.Effect<AppearanceView>;
    /** Applies and remembers `theme`, then tells the window and the menu. */
    choose(theme: ThemeChoice): Effect.Effect<void>;
  }
>()("@zeke/desktop/Appearance") {
  static readonly layer = Layer.effect(Appearance, makeAppearance);
}
