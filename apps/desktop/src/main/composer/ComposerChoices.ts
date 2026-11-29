import { type ComposerChoicesView, RecentEmoji, recentEmojiLimit } from "@zeke/shared";
import { Context, Effect, Layer, Option, Ref, Schema, Semaphore } from "effect";
import type { SelectionFile } from "../workspaces/SelectionFile.ts";

/**
 * The message box's choices on this computer: whether its formatting row
 * shows ("Aa" in the box's bottom row), and the emoji used last (the
 * emoji picker's "Recently used"). They belong to the computer, not to an
 * account, so they live in `composer.json` at the root of the user-data
 * folder, beside `appearance.json` and `mac-options.json`, and hold
 * nothing of an account's.
 *
 * The row is shown until the person hides it. A file that is there but
 * cannot be read or decoded (a disk error, a newer app's layout) means
 * the defaults for the run and is never overwritten on Zeke's own
 * initiative, like `mac-options.json`: only the person's next change
 * writes it.
 *
 * Without Electron, so tests provide their own file and listener.
 */

/** The file that remembers the choices; tests use an in-memory one. */
export class ComposerChoicesFile extends Context.Service<
  ComposerChoicesFile,
  SelectionFile["Service"]
>()("@zeke/desktop/ComposerChoicesFile") {}

/** Hears about every change, to pass it on to the window. */
export class ComposerChoicesListener extends Context.Service<
  ComposerChoicesListener,
  { changed(view: ComposerChoicesView): Effect.Effect<void> }
>()("@zeke/desktop/ComposerChoicesListener") {}

/**
 * The file as written: version 1. The recent emoji are read one by one
 * (`isRecentEmoji`): a bad entry is dropped alone, and never costs the
 * row's choice.
 */
const ComposerChoicesFileContents = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    formattingShown: Schema.Boolean,
    recentEmoji: Schema.Array(Schema.Unknown),
  }),
);

const decodeContents = Schema.decodeUnknownOption(ComposerChoicesFileContents);
const isRecentEmoji = Schema.is(RecentEmoji);

interface Choices {
  readonly formattingShown: boolean;
  readonly recentEmoji: ReadonlyArray<string>;
}

const defaultChoices: Choices = { formattingShown: true, recentEmoji: [] };

/**
 * `recent` with `emoji` first, each emoji once, at most
 * `recentEmojiLimit`: the oldest falls off.
 */
export const withRecentEmoji = (
  recent: ReadonlyArray<string>,
  emoji: string,
): ReadonlyArray<string> =>
  [emoji, ...recent.filter((known) => known !== emoji)].slice(0, recentEmojiLimit);

/** The remembered choices; a missing, unreadable or unknown file means the defaults. */
const readChoices = (file: ComposerChoicesFile["Service"]) =>
  Effect.gen(function* () {
    const text = yield* file.read.pipe(
      Effect.catch(() =>
        Effect.logWarning("Reading the message box's choices failed.").pipe(Effect.as(undefined)),
      ),
    );
    if (text === undefined) {
      return defaultChoices;
    }
    const contents = decodeContents(text);
    if (Option.isNone(contents)) {
      yield* Effect.logWarning("The message box's choices file was unreadable; it is ignored.");
      return defaultChoices;
    }
    return {
      formattingShown: contents.value.formattingShown,
      recentEmoji: contents.value.recentEmoji.filter(isRecentEmoji).slice(0, recentEmojiLimit),
    };
  });

const makeComposerChoices = Effect.gen(function* () {
  const file = yield* ComposerChoicesFile;
  const listener = yield* ComposerChoicesListener;

  const choices = yield* Ref.make<Choices>(yield* readChoices(file));
  // One change at a time, so the file always ends with the last one.
  const changeLock = yield* Semaphore.make(1);

  const view: Effect.Effect<ComposerChoicesView> = Ref.get(choices).pipe(
    Effect.map((current) => ({
      _tag: "ComposerChoicesView" as const,
      formattingShown: current.formattingShown,
      recentEmoji: current.recentEmoji,
      notice: null,
    })),
  );

  /** Applies `change`, writes the file and tells the window; a failed write is logged. */
  const change = (update: (current: Choices) => Choices) =>
    Effect.gen(function* () {
      const next = update(yield* Ref.get(choices));
      yield* Ref.set(choices, next);
      yield* file
        .write(JSON.stringify({ version: 1, ...next }))
        .pipe(
          Effect.catch(() => Effect.logWarning("Remembering the message box's choices failed.")),
        );
      // A listener that dies (a window whose frame is going away) changes nothing here.
      yield* view.pipe(
        Effect.flatMap((current) => listener.changed(current)),
        Effect.catchDefect(() =>
          Effect.logWarning("Telling the window about the message box's choices failed."),
        ),
      );
    }).pipe(Semaphore.withPermit(changeLock));

  return ComposerChoices.of({
    view,
    setFormattingShown: (shown) => change((current) => ({ ...current, formattingShown: shown })),
    rememberEmoji: (emoji) =>
      change((current) => ({
        ...current,
        recentEmoji: withRecentEmoji(current.recentEmoji, emoji),
      })),
  });
});

export class ComposerChoices extends Context.Service<
  ComposerChoices,
  {
    readonly view: Effect.Effect<ComposerChoicesView>;
    /** Shows or hides the formatting row, remembers it, and tells the window. */
    setFormattingShown(shown: boolean): Effect.Effect<void>;
    /** Puts `emoji` first among the recently used, remembers it, and tells the window. */
    rememberEmoji(emoji: string): Effect.Effect<void>;
  }
>()("@zeke/desktop/ComposerChoices") {
  static readonly layer = Layer.effect(ComposerChoices, makeComposerChoices);
}
