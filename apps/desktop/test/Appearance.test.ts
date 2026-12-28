import { assert, describe, it } from "@effect/vitest";
import type { AppearanceView, ThemeChoice } from "@zeke/shared";
import { Effect, Layer } from "effect";
import {
  Appearance,
  AppearanceFile,
  AppearanceListener,
  SystemTheme,
} from "../src/main/appearance/Appearance.ts";
import { SelectionFileFailed } from "../src/main/workspaces/SelectionFile.ts";

/**
 * The theme's world without Electron: an in-memory file, a system theme
 * that records what it was set to, and a listener that records each view.
 */
const makeAppearanceWorld = (contents?: string) => {
  const file = { contents, failRead: false, failWrite: false, writes: 0 };
  const systemThemes: Array<ThemeChoice> = [];
  const views: Array<AppearanceView> = [];
  const layer = Appearance.layer.pipe(
    Layer.provide([
      Layer.succeed(
        AppearanceFile,
        AppearanceFile.of({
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
        SystemTheme,
        SystemTheme.of({ set: (theme) => Effect.sync(() => void systemThemes.push(theme)) }),
      ),
      Layer.succeed(
        AppearanceListener,
        AppearanceListener.of({ changed: (view) => Effect.sync(() => void views.push(view)) }),
      ),
    ]),
  );
  return { file, systemThemes, views, layer };
};

const themeOf = Effect.gen(function* () {
  return (yield* (yield* Appearance).view).theme;
});

/** The choices an app starts with when its file holds `contents`. */
const choicesFrom = (contents: unknown) =>
  Effect.gen(function* () {
    const { theme, font } = yield* (yield* Appearance).view;
    return { theme, font };
  }).pipe(Effect.provide(makeAppearanceWorld(JSON.stringify(contents)).layer));

describe("Appearance", () => {
  it.effect("follows the system when nothing is remembered", () =>
    Effect.gen(function* () {
      const world = makeAppearanceWorld();
      const theme = yield* themeOf.pipe(Effect.provide(world.layer));
      assert.strictEqual(theme, "system");
      assert.deepStrictEqual(world.systemThemes, ["system"]);
      assert.strictEqual(world.file.writes, 0);
    }),
  );

  it.effect("applies the remembered theme as it starts", () =>
    Effect.gen(function* () {
      const world = makeAppearanceWorld(JSON.stringify({ version: 1, theme: "light" }));
      const theme = yield* themeOf.pipe(Effect.provide(world.layer));
      assert.strictEqual(theme, "light");
      assert.deepStrictEqual(world.systemThemes, ["light"]);
    }),
  );

  it.effect("follows the system when the file cannot be read or is not understood", () =>
    Effect.gen(function* () {
      for (const contents of [
        "{not json",
        JSON.stringify({ version: 1, theme: "blue" }),
        JSON.stringify({ version: 2, theme: "dark" }),
      ]) {
        const world = makeAppearanceWorld(contents);
        assert.strictEqual(yield* themeOf.pipe(Effect.provide(world.layer)), "system");
        assert.deepStrictEqual(world.systemThemes, ["system"]);
      }
      const unreadable = makeAppearanceWorld(JSON.stringify({ version: 1, theme: "dark" }));
      unreadable.file.failRead = true;
      assert.strictEqual(yield* themeOf.pipe(Effect.provide(unreadable.layer)), "system");
    }),
  );

  it.effect("applies, remembers and tells the window a choice", () =>
    Effect.gen(function* () {
      const world = makeAppearanceWorld();
      const theme = yield* Effect.gen(function* () {
        const appearance = yield* Appearance;
        yield* appearance.choose("dark");
        return (yield* appearance.view).theme;
      }).pipe(Effect.provide(world.layer));
      assert.strictEqual(theme, "dark");
      assert.deepStrictEqual(world.systemThemes, ["system", "dark"]);
      assert.strictEqual(
        world.file.contents,
        JSON.stringify({ version: 1, theme: "dark", font: "default" }),
      );
      assert.deepStrictEqual(world.views, [
        { _tag: "AppearanceView", theme: "dark", font: "default", notice: null },
      ]);
    }),
  );

  it.effect("keeps the theme when the font is chosen, and the font when the theme is", () =>
    Effect.gen(function* () {
      const world = makeAppearanceWorld(JSON.stringify({ version: 1, theme: "light" }));
      yield* Effect.gen(function* () {
        const appearance = yield* Appearance;
        assert.strictEqual((yield* appearance.view).font, "default");
        yield* appearance.chooseFont("opendyslexic");
        yield* appearance.choose("dark");
      }).pipe(Effect.provide(world.layer));
      // The font is the window's to apply: the system theme is not set again for it.
      assert.deepStrictEqual(world.systemThemes, ["light", "dark"]);
      const { contents } = world.file;
      assert.strictEqual(
        contents,
        JSON.stringify({ version: 1, theme: "dark", font: "opendyslexic" }),
      );
      const restarted = yield* Effect.gen(function* () {
        return yield* (yield* Appearance).view;
      }).pipe(Effect.provide(makeAppearanceWorld(contents).layer));
      assert.deepStrictEqual(restarted, {
        _tag: "AppearanceView",
        theme: "dark",
        font: "opendyslexic",
        notice: null,
      });
    }),
  );

  it.effect("loses only the choice it does not know", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* choicesFrom({ version: 1, theme: "dark", font: "wingdings" }), {
        theme: "dark",
        font: "default",
      });
      assert.deepStrictEqual(yield* choicesFrom({ version: 1, theme: "blue", font: "mono" }), {
        theme: "system",
        font: "mono",
      });
    }),
  );

  it.effect("keeps a choice for the run when it cannot be remembered", () =>
    Effect.gen(function* () {
      const world = makeAppearanceWorld();
      world.file.failWrite = true;
      const theme = yield* Effect.gen(function* () {
        const appearance = yield* Appearance;
        yield* appearance.choose("light");
        return (yield* appearance.view).theme;
      }).pipe(Effect.provide(world.layer));
      assert.strictEqual(theme, "light");
      assert.deepStrictEqual(world.systemThemes, ["system", "light"]);
      assert.strictEqual(world.file.contents, undefined);
      assert.strictEqual(world.views.length, 1);
    }),
  );
});
