import { assert, describe, it } from "@effect/vitest";
import type { FontChoice, ThemeChoice } from "@zeke/shared";
import { Effect, Layer, Logger } from "effect";
import { IpcChannel } from "../src/ipc.ts";
import { Appearance } from "../src/main/appearance/Appearance.ts";
import { makeAppearanceIpcHandlers } from "../src/main/appearance/appearanceIpc.ts";

/** An appearance that records each choice, starting at System and the default font. */
const makeFakeAppearance = () => {
  const chosen: Array<ThemeChoice> = [];
  const chosenFonts: Array<FontChoice> = [];
  const layer = Layer.succeed(
    Appearance,
    Appearance.of({
      view: Effect.sync(() => ({
        _tag: "AppearanceView" as const,
        theme: chosen.at(-1) ?? "system",
        font: chosenFonts.at(-1) ?? "default",
        notice: null,
      })),
      choose: (theme) => Effect.sync(() => void chosen.push(theme)),
      chooseFont: (font) => Effect.sync(() => void chosenFonts.push(font)),
    }),
  );
  return { chosen, chosenFonts, layer };
};

describe("Appearance IPC handlers", () => {
  it.effect("answer the view and choose a theme and a font the window sends", () =>
    Effect.gen(function* () {
      const fake = makeFakeAppearance();
      yield* Effect.gen(function* () {
        const handlers = yield* makeAppearanceIpcHandlers;
        assert.deepStrictEqual(yield* handlers[IpcChannel.getAppearance](undefined), {
          _tag: "AppearanceView",
          theme: "system",
          font: "default",
          notice: null,
        });
        const view = yield* handlers[IpcChannel.setTheme]({ theme: "dark" });
        assert.strictEqual(view.theme, "dark");
        assert.deepStrictEqual(fake.chosen, ["dark"]);
        const withFont = yield* handlers[IpcChannel.setFont]({ font: "mono" });
        assert.strictEqual(withFont.font, "mono");
        assert.deepStrictEqual(fake.chosenFonts, ["mono"]);
      }).pipe(Effect.provide(fake.layer));
    }),
  );

  it.effect("change nothing for anything but a known theme or font, and never log it", () =>
    Effect.gen(function* () {
      const fake = makeFakeAppearance();
      const logs: Array<string> = [];
      const collectLogs = Logger.make((options) => {
        logs.push(JSON.stringify(Logger.formatStructured.log(options)));
      });
      yield* Effect.gen(function* () {
        const handlers = yield* makeAppearanceIpcHandlers;
        for (const input of ["dark", { theme: "blue-secret" }, undefined, {}, { theme: 1 }]) {
          const view = yield* handlers[IpcChannel.setTheme](input);
          assert.strictEqual(view.theme, "system");
        }
        for (const input of ["mono", { font: "wingdings-secret" }, undefined]) {
          const view = yield* handlers[IpcChannel.setFont](input);
          assert.strictEqual(view.font, "default");
        }
      }).pipe(Effect.provide([fake.layer, Logger.layer([collectLogs])]));
      assert.deepStrictEqual(fake.chosen, []);
      assert.deepStrictEqual(fake.chosenFonts, []);
      assert.strictEqual(logs.length, 8);
      assert.isFalse(logs.some((line) => line.includes("-secret")));
    }),
  );
});
