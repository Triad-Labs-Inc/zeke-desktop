import { assert, describe, it } from "@effect/vitest";
import type { ThemeChoice } from "@zeke/shared";
import { Effect, Layer, Logger } from "effect";
import { IpcChannel } from "../src/ipc.ts";
import { Appearance } from "../src/main/appearance/Appearance.ts";
import { makeAppearanceIpcHandlers } from "../src/main/appearance/appearanceIpc.ts";

/** An appearance that records each choice, starting at System. */
const makeFakeAppearance = () => {
  const chosen: Array<ThemeChoice> = [];
  const layer = Layer.succeed(
    Appearance,
    Appearance.of({
      view: Effect.sync(() => ({
        _tag: "AppearanceView" as const,
        theme: chosen.at(-1) ?? "system",
        notice: null,
      })),
      choose: (theme) => Effect.sync(() => void chosen.push(theme)),
    }),
  );
  return { chosen, layer };
};

describe("Appearance IPC handlers", () => {
  it.effect("answer the view and choose a theme the window sends", () =>
    Effect.gen(function* () {
      const fake = makeFakeAppearance();
      yield* Effect.gen(function* () {
        const handlers = yield* makeAppearanceIpcHandlers;
        assert.deepStrictEqual(yield* handlers[IpcChannel.getAppearance](undefined), {
          _tag: "AppearanceView",
          theme: "system",
          notice: null,
        });
        const view = yield* handlers[IpcChannel.setTheme]({ theme: "dark" });
        assert.strictEqual(view.theme, "dark");
        assert.deepStrictEqual(fake.chosen, ["dark"]);
      }).pipe(Effect.provide(fake.layer));
    }),
  );

  it.effect("change nothing for anything but one of the three themes, and never log it", () =>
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
      }).pipe(Effect.provide([fake.layer, Logger.layer([collectLogs])]));
      assert.deepStrictEqual(fake.chosen, []);
      assert.strictEqual(logs.length, 5);
      assert.isFalse(logs.some((line) => line.includes("blue-secret")));
    }),
  );
});
