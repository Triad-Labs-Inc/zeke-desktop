import { assert, describe, it } from "@effect/vitest";
import { type ComposerChoicesView, recentEmojiLimit } from "@zeke/shared";
import { Effect, Layer, Logger } from "effect";
import { IpcChannel } from "../src/ipc.ts";
import {
  ComposerChoices,
  ComposerChoicesFile,
  ComposerChoicesListener,
  quickReactionsOf,
  reactionUsesLimit,
  withReactionUse,
  withRecentEmoji,
} from "../src/main/composer/ComposerChoices.ts";
import { makeComposerChoicesIpcHandlers } from "../src/main/composer/composerChoicesIpc.ts";
import { SelectionFileFailed } from "../src/main/workspaces/SelectionFile.ts";

/**
 * The message box's choices without Electron: an in-memory file and a
 * listener that records each view.
 */
const makeWorld = (contents?: string) => {
  const file = { contents, failRead: false, failWrite: false, writes: 0 };
  const views: Array<ComposerChoicesView> = [];
  const layer = ComposerChoices.layer.pipe(
    Layer.provide([
      Layer.succeed(
        ComposerChoicesFile,
        ComposerChoicesFile.of({
          read: Effect.suspend(() =>
            file.failRead
              ? Effect.fail(new SelectionFileFailed({ operation: "read" }))
              : Effect.succeed(file.contents),
          ),
          write: (text) =>
            Effect.suspend(() => {
              if (file.failWrite) {
                return Effect.fail(new SelectionFileFailed({ operation: "write" }));
              }
              file.contents = text;
              file.writes += 1;
              return Effect.void;
            }),
        }),
      ),
      Layer.succeed(
        ComposerChoicesListener,
        ComposerChoicesListener.of({
          changed: (view) => Effect.sync(() => void views.push(view)),
        }),
      ),
    ]),
  );
  return { file, views, layer };
};

const viewOf = Effect.gen(function* () {
  return yield* (yield* ComposerChoices).view;
});

describe("ComposerChoices", () => {
  it.effect("shows the row and knows no emoji when nothing is remembered, writing nothing", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const view = yield* viewOf.pipe(Effect.provide(world.layer));
      assert.deepStrictEqual(view, {
        _tag: "ComposerChoicesView",
        formattingShown: true,
        recentEmoji: [],
        quickReactions: ["👍", "✅", "🎉"],
      });
      assert.strictEqual(world.file.writes, 0);
    }),
  );

  it.effect("reads what is remembered", () =>
    Effect.gen(function* () {
      const world = makeWorld(
        JSON.stringify({ version: 1, formattingShown: false, recentEmoji: ["🎉", "👍"] }),
      );
      const view = yield* viewOf.pipe(Effect.provide(world.layer));
      assert.isFalse(view.formattingShown);
      assert.deepStrictEqual(view.recentEmoji, ["🎉", "👍"]);
    }),
  );

  it.effect("goes by the defaults for a file it cannot read or understand, and leaves it", () =>
    Effect.gen(function* () {
      for (const contents of [
        "{not json",
        JSON.stringify({ version: 2, formattingShown: false, recentEmoji: [] }),
        JSON.stringify({ version: 1, formattingShown: "no", recentEmoji: [] }),
      ]) {
        const world = makeWorld(contents);
        const view = yield* viewOf.pipe(Effect.provide(world.layer));
        assert.isTrue(view.formattingShown, contents);
        assert.strictEqual(world.file.contents, contents);
      }
      const unreadable = makeWorld();
      unreadable.file.failRead = true;
      assert.isTrue((yield* viewOf.pipe(Effect.provide(unreadable.layer))).formattingShown);
    }),
  );

  it.effect("drops only the recent emoji that do not read, keeping the row's choice", () =>
    Effect.gen(function* () {
      const world = makeWorld(
        JSON.stringify({ version: 1, formattingShown: false, recentEmoji: ["🎉", "a b", 7, "👍"] }),
      );
      const view = yield* viewOf.pipe(Effect.provide(world.layer));
      assert.isFalse(view.formattingShown);
      assert.deepStrictEqual(view.recentEmoji, ["🎉", "👍"]);
    }),
  );

  it.effect("remembers the row and each emoji used, and tells the window", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const view = yield* Effect.gen(function* () {
        const choices = yield* ComposerChoices;
        yield* choices.setFormattingShown(false);
        yield* choices.rememberEmoji("👍");
        yield* choices.rememberEmoji("🎉");
        yield* choices.rememberEmoji("👍");
        return yield* choices.view;
      }).pipe(Effect.provide(world.layer));
      assert.isFalse(view.formattingShown);
      assert.deepStrictEqual(view.recentEmoji, ["👍", "🎉"]);
      assert.strictEqual(
        world.file.contents,
        JSON.stringify({
          version: 1,
          formattingShown: false,
          recentEmoji: ["👍", "🎉"],
          reactionUses: [],
        }),
      );
      assert.strictEqual(world.views.length, 4);
    }),
  );

  it.effect("keeps a change for the run when it cannot be written", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      world.file.failWrite = true;
      const view = yield* Effect.gen(function* () {
        const choices = yield* ComposerChoices;
        yield* choices.setFormattingShown(false);
        return yield* choices.view;
      }).pipe(Effect.provide(world.layer));
      assert.isFalse(view.formattingShown);
      assert.strictEqual(world.file.contents, undefined);
    }),
  );
});

describe("withRecentEmoji", () => {
  it("puts the emoji first, once, and lets the oldest fall off", () => {
    const full = Array.from({ length: recentEmojiLimit }, (_, index) => String(index));
    const next = withRecentEmoji(full, "🎉");
    assert.strictEqual(next.length, recentEmojiLimit);
    assert.strictEqual(next[0], "🎉");
    assert.notInclude(next, String(recentEmojiLimit - 1));
    assert.deepStrictEqual(withRecentEmoji(["a", "b", "c"], "b"), ["b", "a", "c"]);
  });
});

describe("quick reactions", () => {
  it("start as 👍 ✅ 🎉, and take the most used, ties by the one used last", () => {
    assert.deepStrictEqual(quickReactionsOf([]), ["👍", "✅", "🎉"]);
    let uses = withReactionUse([], "🙏");
    // One use fills the first place; the defaults not used follow.
    assert.deepStrictEqual(quickReactionsOf(uses), ["🙏", "👍", "✅"]);
    uses = withReactionUse(uses, "🎉");
    assert.deepStrictEqual(quickReactionsOf(uses), ["🎉", "🙏", "👍"]);
    uses = withReactionUse(uses, "🙏");
    uses = withReactionUse(uses, "👀");
    uses = withReactionUse(uses, "😂");
    // 🙏 twice; 😂, 👀 and 🎉 once each: the one used last first.
    assert.deepStrictEqual(quickReactionsOf(uses), ["🙏", "😂", "👀"]);
  });

  it("keep at most a bounded number of emoji, the least used going first", () => {
    let uses = withReactionUse(withReactionUse([], "👍"), "👍");
    for (let index = 0; index < reactionUsesLimit + 5; index += 1) {
      uses = withReactionUse(uses, String.fromCodePoint(0x1f600 + index));
    }
    assert.lengthOf(uses, reactionUsesLimit);
    assert.strictEqual(uses[0]?.emoji, "👍");
    assert.strictEqual(uses[0]?.count, 2);
    // The oldest of those used once went.
    assert.isFalse(uses.some((use) => use.emoji === String.fromCodePoint(0x1f600)));
  });

  it("always keep the emoji just used, even when every kept one was used more", () => {
    let uses: ReturnType<typeof withReactionUse> = [];
    for (let index = 0; index < reactionUsesLimit; index += 1) {
      const emoji = String.fromCodePoint(0x1f600 + index);
      uses = withReactionUse(withReactionUse(uses, emoji), emoji);
    }
    assert.isTrue(uses.every((use) => use.count === 2));
    for (const fresh of ["🙏", "🚀"]) {
      uses = withReactionUse(uses, fresh);
      assert.lengthOf(uses, reactionUsesLimit);
      assert.isTrue(uses.some((use) => use.emoji === fresh && use.count === 1));
    }
    // 🙏 made room by taking the oldest of those used twice; 🚀 then took
    // the place of 🙏, the least used of the others.
    assert.isFalse(uses.some((use) => use.emoji === String.fromCodePoint(0x1f600)));
    assert.isFalse(uses.some((use) => use.emoji === "🙏"));
    // Used again, 🚀 counts on from there.
    uses = withReactionUse(uses, "🚀");
    assert.strictEqual(uses.find((use) => use.emoji === "🚀")?.count, 2);
  });

  it.effect("are remembered in the file, and read back strictly", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const view = yield* Effect.gen(function* () {
        const choices = yield* ComposerChoices;
        yield* choices.rememberReaction("🙏");
        yield* choices.rememberReaction("🙏");
        yield* choices.rememberReaction("🚀");
        return yield* choices.view;
      }).pipe(Effect.provide(world.layer));
      assert.deepStrictEqual(view.quickReactions, ["🙏", "🚀", "👍"]);
      assert.strictEqual(world.views.length, 3);
      // Read back by a new run; a bad entry is dropped alone.
      const written = (world.file.contents ?? "").replace(
        '"reactionUses":[',
        '"reactionUses":[{"emoji":"not an emoji","count":9,"last":9},{"emoji":"🎉","count":-1,"last":1},',
      );
      const again = makeWorld(written);
      const reread = yield* viewOf.pipe(Effect.provide(again.layer));
      assert.deepStrictEqual(reread.quickReactions, ["🙏", "🚀", "👍"]);
      assert.isTrue(reread.formattingShown);
      // A file from before reactions has none, and keeps its other choices.
      const older = makeWorld(
        JSON.stringify({ version: 1, formattingShown: false, recentEmoji: ["😀"] }),
      );
      const fromOlder = yield* viewOf.pipe(Effect.provide(older.layer));
      assert.deepStrictEqual(fromOlder.quickReactions, ["👍", "✅", "🎉"]);
      assert.isFalse(fromOlder.formattingShown);
    }),
  );
});

describe("ComposerChoices IPC handlers", () => {
  it.effect("answer the view, and change only for values that decode, never logging them", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      const logs: Array<string> = [];
      const collectLogs = Logger.make((options) => {
        logs.push(JSON.stringify(Logger.formatStructured.log(options)));
      });
      yield* Effect.gen(function* () {
        const handlers = yield* makeComposerChoicesIpcHandlers;
        const first = yield* handlers[IpcChannel.getComposerChoices](undefined);
        assert.isTrue(first.formattingShown);
        const hidden = yield* handlers[IpcChannel.setFormattingShown]({ shown: false });
        assert.isFalse(hidden.formattingShown);
        const used = yield* handlers[IpcChannel.rememberEmoji]({ emoji: "🎉" });
        assert.deepStrictEqual(used.recentEmoji, ["🎉"]);
        const reacted = yield* handlers[IpcChannel.rememberReaction]({ emoji: "🚀" });
        assert.deepStrictEqual(reacted.quickReactions, ["🚀", "👍", "✅"]);
        // Not canonical, or not one emoji: refused, never logged.
        for (const input of [{ emoji: "❤" }, { emoji: "two-secret" }, { emoji: "🚀🚀" }]) {
          const view = yield* handlers[IpcChannel.rememberReaction](input);
          assert.deepStrictEqual(view.quickReactions, ["🚀", "👍", "✅"]);
        }

        for (const input of [undefined, { shown: "yes-secret" }, true]) {
          yield* handlers[IpcChannel.setFormattingShown](input);
        }
        for (const input of [
          { emoji: "" },
          { emoji: "two words-secret" },
          { emoji: "x".repeat(65) },
          { emoji: 1 },
          "🎉",
        ]) {
          const view = yield* handlers[IpcChannel.rememberEmoji](input);
          assert.deepStrictEqual(view.recentEmoji, ["🎉"]);
        }
      }).pipe(Effect.provide([world.layer, Logger.layer([collectLogs])]));
      assert.strictEqual(logs.length, 11);
      assert.isFalse(logs.some((line) => line.includes("secret")));
    }),
  );
});
