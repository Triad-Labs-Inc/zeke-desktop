import { type AppearanceView, FontChoice, ThemeChoice } from "@zeke/shared";
import { Context, Effect, Layer, Option, Ref, Schema, Semaphore } from "effect";
import type { SelectionFile } from "../workspaces/SelectionFile.ts";

/**
 * The theme (System, Light or Dark) and the font the person chose for this
 * computer. They belong to the computer, not to an account, so their file
 * sits at the root of the user-data folder and applies before anyone signs in.
 *
 * The font is only remembered here: the window applies it. The theme is handed to `SystemTheme` (Electron's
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

/**
 * The file as written: version 1. Each choice is read alone, so a bad one
 * costs only itself. The font came later without a new version: an app from
 * before it ignores the font, but would take version 2 for unreadable and
 * lose the theme.
 */
const AppearanceFileContents = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    theme: Schema.optionalKey(Schema.Unknown),
    font: Schema.optionalKey(Schema.Unknown),
  }),
);

const decodeContents = Schema.decodeUnknownOption(AppearanceFileContents);
const decodeTheme = Schema.decodeUnknownOption(ThemeChoice);
const decodeFont = Schema.decodeUnknownOption(FontChoice);

/** What is remembered. */
interface Choices {
  readonly theme: ThemeChoice;
  readonly font: FontChoice;
}

const defaultChoices: Choices = { theme: "system", font: "default" };

/**
 * The remembered choices. A missing, unreadable or unknown file means the
 * defaults; it never fails the app.
 */
const readChoices = (file: AppearanceFile["Service"]) =>
  Effect.gen(function* () {
    const text = yield* file.read.pipe(
      Effect.catch(() =>
        Effect.logWarning("Reading the remembered appearance failed.").pipe(Effect.as(undefined)),
      ),
    );
    if (text === undefined) {
      return defaultChoices;
    }
    const contents = decodeContents(text);
    if (Option.isNone(contents)) {
      yield* Effect.logWarning("The remembered appearance file was unreadable; it is ignored.");
      return defaultChoices;
    }
    return {
      theme: Option.getOrElse(decodeTheme(contents.value.theme), () => defaultChoices.theme),
      font: Option.getOrElse(decodeFont(contents.value.font), () => defaultChoices.font),
    };
  });

const makeAppearance = Effect.gen(function* () {
  const systemTheme = yield* SystemTheme;
  const file = yield* AppearanceFile;
  const listener = yield* AppearanceListener;

  const remembered = yield* readChoices(file);
  yield* systemTheme.set(remembered.theme);
  const choices = yield* Ref.make<Choices>(remembered);
  // One choice at a time, so the file always ends with the last one.
  const chooseLock = yield* Semaphore.make(1);

  const view: Effect.Effect<AppearanceView> = Ref.get(choices).pipe(
    Effect.map((current) => ({ _tag: "AppearanceView", ...current, notice: null })),
  );

  /** A failed write is logged: the choice still holds for this run. */
  const change = (chosen: Partial<Choices>) =>
    Effect.gen(function* () {
      const next = yield* Ref.updateAndGet(choices, (current) => ({ ...current, ...chosen }));
      if (chosen.theme !== undefined) {
        yield* systemTheme.set(chosen.theme);
      }
      yield* file
        .write(JSON.stringify({ version: 1, ...next }))
        .pipe(Effect.catch(() => Effect.logWarning("Remembering the appearance failed.")));
      // A listener that dies (a window whose frame is going away) changes nothing here.
      yield* view.pipe(
        Effect.flatMap((current) => listener.changed(current)),
        Effect.catchDefect(() =>
          Effect.logWarning("Telling the window about the appearance failed."),
        ),
      );
    }).pipe(Semaphore.withPermit(chooseLock));

  return Appearance.of({
    view,
    choose: (theme) => change({ theme }),
    chooseFont: (font) => change({ font }),
  });
});

export class Appearance extends Context.Service<
  Appearance,
  {
    readonly view: Effect.Effect<AppearanceView>;
    /** Applies and remembers `theme`, then tells the window and the menu. */
    choose(theme: ThemeChoice): Effect.Effect<void>;
    /** Remembers `font`, then tells the window, which applies it, and the menu. */
    chooseFont(font: FontChoice): Effect.Effect<void>;
  }
>()("@zeke/desktop/Appearance") {
  static readonly layer = Layer.effect(Appearance, makeAppearance);
}
