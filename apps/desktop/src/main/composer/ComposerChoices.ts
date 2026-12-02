import {
  type ComposerChoicesView,
  defaultQuickReactions,
  quickReactionCount,
  ReactionEmoji,
  RecentEmoji,
  recentEmojiLimit,
} from "@zeke/shared";
import { Context, Effect, Layer, Option, Ref, Schema, Semaphore } from "effect";
import type { SelectionFile } from "../workspaces/SelectionFile.ts";

/**
 * The message box's choices on this computer: whether its formatting row
 * shows ("Aa" in the box's bottom row), the emoji used last (the emoji
 * picker's "Recently used"), and how often the person reacted with each
 * emoji (the bar's quick reactions, {@link quickReactionsOf}). They belong
 * to the computer, not to an account, so they live in `composer.json` at
 * the root of the user-data folder, beside `appearance.json` and
 * `mac-options.json`, and hold nothing of an account's.
 *
 * The row is hidden until the person shows it ("Aa"). Before 0.1.10 it
 * was shown until hidden, and every file written then holds
 * `formattingShown: true` whether or not the person ever pressed "Aa", so
 * the file also says whether the row's state is the person's own choice
 * (`formattingChosen`): only then does `formattingShown` count. A file
 * from before it counts only a `false`, which was always a choice. A file that is there but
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
 * The file as written: version 1. The recent emoji and the reaction uses
 * are read one by one (`isRecentEmoji`, `isReactionUse`): a bad entry is
 * dropped alone, and never costs the row's choice. `reactionUses` came
 * later; a file without it has none, and an app from before it ignores it
 * (a struct's other keys are not read), so the version stays 1. So did
 * `formattingChosen`: an app from before it reads `formattingShown` as
 * ever, and writes a file without it, which reads as no choice.
 */
const ComposerChoicesFileContents = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    formattingShown: Schema.Boolean,
    formattingChosen: Schema.optionalKey(Schema.Boolean),
    recentEmoji: Schema.Array(Schema.Unknown),
    reactionUses: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  }),
);

/**
 * How often the person reacted with one emoji on this computer, and when
 * last: `last` is a running number, larger for a later use, so ties break
 * with no clock.
 */
interface ReactionUse {
  readonly emoji: string;
  readonly count: number;
  readonly last: number;
}

const ReactionUseEntry = Schema.Struct({
  emoji: ReactionEmoji,
  count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  last: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

const isReactionUse = Schema.is(ReactionUseEntry);

/**
 * How many emoji's uses are kept: plenty to find the three used most, and
 * a bound on the file. Past it, the least used goes (of those, the one
 * used longest ago).
 */
export const reactionUsesLimit = 30;

/** Most used first; of the same count, the one used last first. */
const byUse = (left: ReactionUse, right: ReactionUse) =>
  right.count - left.count || right.last - left.last;

/**
 * `uses` with one more use of `emoji`, now the latest, at most
 * {@link reactionUsesLimit} kept. The emoji just used always stays; of
 * the others, the least used goes first (of those, the one used longest
 * ago), so a new emoji is never cut at once when every kept one was used
 * more often.
 */
export const withReactionUse = (
  uses: ReadonlyArray<ReactionUse>,
  emoji: string,
): ReadonlyArray<ReactionUse> => {
  const last = Math.max(0, ...uses.map((use) => use.last)) + 1;
  const known = uses.find((use) => use.emoji === emoji);
  const others = uses
    .filter((use) => use.emoji !== emoji)
    .toSorted(byUse)
    .slice(0, reactionUsesLimit - 1);
  const used = { emoji, count: (known?.count ?? 0) + 1, last };
  return [used, ...others].toSorted(byUse);
};

/**
 * The bar's quick reactions from `uses`: the {@link quickReactionCount}
 * emoji used most (ties: the one used last first), filled up with the
 * defaults (`defaultQuickReactions`) not among them, in their order.
 */
export const quickReactionsOf = (uses: ReadonlyArray<ReactionUse>): ReadonlyArray<string> => {
  const most = uses
    .toSorted(byUse)
    .slice(0, quickReactionCount)
    .map((use) => use.emoji);
  const fill = defaultQuickReactions.filter((emoji) => !most.includes(emoji));
  return [...most, ...fill].slice(0, quickReactionCount);
};

const decodeContents = Schema.decodeUnknownOption(ComposerChoicesFileContents);
const isRecentEmoji = Schema.is(RecentEmoji);

interface Choices {
  readonly formattingShown: boolean;
  /** Whether `formattingShown` is the person's own choice, made with "Aa". */
  readonly formattingChosen: boolean;
  readonly recentEmoji: ReadonlyArray<string>;
  readonly reactionUses: ReadonlyArray<ReactionUse>;
}

const defaultChoices: Choices = {
  formattingShown: false,
  formattingChosen: false,
  recentEmoji: [],
  reactionUses: [],
};

/**
 * Whether the row shows, from the file's two keys: the person's choice
 * when they made one with "Aa"; a `false` from before `formattingChosen`,
 * which was always a choice (the row was shown until hidden); else hidden.
 */
export const formattingShownOf = (contents: {
  readonly formattingShown: boolean;
  readonly formattingChosen?: boolean;
}): boolean => contents.formattingChosen === true && contents.formattingShown;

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
      formattingShown: formattingShownOf(contents.value),
      formattingChosen: contents.value.formattingChosen === true || !contents.value.formattingShown,
      recentEmoji: contents.value.recentEmoji.filter(isRecentEmoji).slice(0, recentEmojiLimit),
      reactionUses: (contents.value.reactionUses ?? [])
        .filter(isReactionUse)
        .filter((use, index, all) => all.findIndex((other) => other.emoji === use.emoji) === index)
        .toSorted(byUse)
        .slice(0, reactionUsesLimit),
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
      quickReactions: quickReactionsOf(current.reactionUses),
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
    setFormattingShown: (shown) =>
      change((current) => ({ ...current, formattingShown: shown, formattingChosen: true })),
    rememberEmoji: (emoji) =>
      change((current) => ({
        ...current,
        recentEmoji: withRecentEmoji(current.recentEmoji, emoji),
      })),
    rememberReaction: (emoji) =>
      change((current) => ({
        ...current,
        reactionUses: withReactionUse(current.reactionUses, emoji),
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
    /**
     * Counts one more reaction with `emoji` (one RGI emoji, canonical: the
     * caller checks it), remembers it, and tells the window, whose quick
     * reactions may change. `messagesIpc.ts` calls it for each press that
     * sends an add.
     */
    rememberReaction(emoji: string): Effect.Effect<void>;
  }
>()("@zeke/desktop/ComposerChoices") {
  static readonly layer = Layer.effect(ComposerChoices, makeComposerChoices);
}
