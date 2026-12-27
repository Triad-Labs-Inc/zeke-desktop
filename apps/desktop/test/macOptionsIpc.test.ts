import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Logger } from "effect";
import { IpcChannel } from "../src/ipc.ts";
import { MacOptions } from "../src/main/macOptions/MacOptions.ts";
import { makeMacOptionsIpcHandlers } from "../src/main/macOptions/macOptionsIpc.ts";

/** Mac options that record each change, starting at the defaults. */
const makeFakeMacOptions = () => {
  const state = { openAtLogin: false, keepRunning: true, missionControlScene: true };
  const changes: Array<string> = [];
  const layer = Layer.succeed(
    MacOptions,
    MacOptions.of({
      view: Effect.sync(() => ({
        _tag: "MacOptionsView" as const,
        applies: true,
        openAtLogin: state.openAtLogin,
        canChangeOpenAtLogin: true,
        keepRunning: state.keepRunning,
        missionControlScene: state.missionControlScene,
        notice: null,
      })),
      keepRunning: Effect.sync(() => state.keepRunning),
      missionControlScene: Effect.sync(() => state.missionControlScene),
      setOpenAtLogin: (open) =>
        Effect.sync(() => {
          state.openAtLogin = open;
          changes.push(`openAtLogin ${open}`);
        }),
      setKeepRunning: (on) =>
        Effect.sync(() => {
          state.keepRunning = on;
          changes.push(`keepRunning ${on}`);
        }),
      setMissionControlScene: (on) =>
        Effect.sync(() => {
          state.missionControlScene = on;
          changes.push(`missionControlScene ${on}`);
        }),
    }),
  );
  return { changes, layer };
};

describe("Mac options IPC handlers", () => {
  it.effect("answer the view and change each option the window sends", () =>
    Effect.gen(function* () {
      const fake = makeFakeMacOptions();
      yield* Effect.gen(function* () {
        const handlers = yield* makeMacOptionsIpcHandlers;
        assert.deepStrictEqual(yield* handlers[IpcChannel.getMacOptions](undefined), {
          _tag: "MacOptionsView",
          applies: true,
          openAtLogin: false,
          canChangeOpenAtLogin: true,
          keepRunning: true,
          missionControlScene: true,
          notice: null,
        });
        const atLogin = yield* handlers[IpcChannel.setOpenAtLogin]({ open: true });
        assert.isTrue(atLogin.openAtLogin);
        const keepRunning = yield* handlers[IpcChannel.setKeepRunning]({ on: false });
        assert.isFalse(keepRunning.keepRunning);
        const scene = yield* handlers[IpcChannel.setMissionControlScene]({ on: false });
        assert.isFalse(scene.missionControlScene);
      }).pipe(Effect.provide(fake.layer));
      assert.deepStrictEqual(fake.changes, [
        "openAtLogin true",
        "keepRunning false",
        "missionControlScene false",
      ]);
    }),
  );

  it.effect("change nothing for anything but one boolean, and never log it", () =>
    Effect.gen(function* () {
      const fake = makeFakeMacOptions();
      const logs: Array<string> = [];
      const collectLogs = Logger.make((options) => {
        logs.push(JSON.stringify(Logger.formatStructured.log(options)));
      });
      const inputs = [true, { open: "secret-yes" }, { on: "secret-yes" }, undefined, {}];
      yield* Effect.gen(function* () {
        const handlers = yield* makeMacOptionsIpcHandlers;
        for (const input of inputs) {
          yield* handlers[IpcChannel.setOpenAtLogin](input);
          yield* handlers[IpcChannel.setKeepRunning](input);
          yield* handlers[IpcChannel.setMissionControlScene](input);
        }
        // Each channel reads its own field only.
        yield* handlers[IpcChannel.setOpenAtLogin]({ on: true });
        yield* handlers[IpcChannel.setKeepRunning]({ open: false });
      }).pipe(Effect.provide([fake.layer, Logger.layer([collectLogs])]));
      assert.deepStrictEqual(fake.changes, []);
      assert.strictEqual(logs.length, inputs.length * 3 + 2);
      assert.isFalse(logs.some((line) => line.includes("secret-yes")));
    }),
  );
});
