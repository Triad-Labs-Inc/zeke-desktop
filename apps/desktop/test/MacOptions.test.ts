import { assert, describe, it } from "@effect/vitest";
import type { MacOptionsView } from "@zeke/shared";
import { Effect, Layer } from "effect";
import {
  LoginItem,
  loginItemRefusedNotice,
  MacOptions,
  MacOptionsFile,
  MacOptionsListener,
  type MacOptionsSetup,
} from "../src/main/macOptions/MacOptions.ts";
import { SelectionFileFailed } from "../src/main/workspaces/SelectionFile.ts";

const installedOnMac: MacOptionsSetup = { onMac: true, installed: true };

/**
 * The Mac options' world without Electron: an in-memory file, a login
 * item that records what it was asked (and can refuse), and a listener
 * that records each view.
 */
const makeMacOptionsWorld = (setup: MacOptionsSetup, contents?: string) => {
  const file = { contents, failRead: false, failWrite: false, reads: 0, writes: 0 };
  const loginItem = { openAtLogin: false, refuses: false, reads: 0, sets: [] as Array<boolean> };
  const views: Array<MacOptionsView> = [];
  const layer = MacOptions.layer(setup).pipe(
    Layer.provide([
      Layer.succeed(
        MacOptionsFile,
        MacOptionsFile.of({
          read: Effect.suspend(() => {
            file.reads += 1;
            return file.failRead
              ? Effect.fail(new SelectionFileFailed({ operation: "read" }))
              : Effect.succeed(file.contents);
          }),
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
        LoginItem,
        LoginItem.of({
          read: Effect.sync(() => {
            loginItem.reads += 1;
            return loginItem.openAtLogin;
          }),
          set: (open) =>
            Effect.sync(() => {
              loginItem.sets.push(open);
              if (!loginItem.refuses) {
                loginItem.openAtLogin = open;
              }
            }),
        }),
      ),
      Layer.succeed(
        MacOptionsListener,
        MacOptionsListener.of({ changed: (view) => Effect.sync(() => void views.push(view)) }),
      ),
    ]),
  );
  return { file, loginItem, views, layer };
};

const viewOf = Effect.gen(function* () {
  return yield* (yield* MacOptions).view;
});

describe("MacOptions", () => {
  it.effect("keeps Zeke running and leaves the login item off when nothing is remembered", () =>
    Effect.gen(function* () {
      const world = makeMacOptionsWorld(installedOnMac);
      const view = yield* viewOf.pipe(Effect.provide(world.layer));
      assert.deepStrictEqual(view, {
        _tag: "MacOptionsView",
        applies: true,
        openAtLogin: false,
        canChangeOpenAtLogin: true,
        keepRunning: true,
        missionControlScene: true,
        notice: null,
      });
      assert.strictEqual(world.file.writes, 0);
    }),
  );

  it.effect("reads the remembered setting", () =>
    Effect.gen(function* () {
      const world = makeMacOptionsWorld(
        installedOnMac,
        JSON.stringify({ version: 1, keepRunning: false }),
      );
      const keepRunning = yield* Effect.gen(function* () {
        return yield* (yield* MacOptions).keepRunning;
      }).pipe(Effect.provide(world.layer));
      assert.isFalse(keepRunning);
    }),
  );

  it.effect("keeps the default for the run, and the file as it is, when it is not understood", () =>
    Effect.gen(function* () {
      for (const contents of [
        "{not json",
        JSON.stringify({ version: 1, keepRunning: "no" }),
        JSON.stringify({ version: 2, keepRunning: false }),
      ]) {
        const world = makeMacOptionsWorld(installedOnMac, contents);
        assert.isTrue((yield* viewOf.pipe(Effect.provide(world.layer))).keepRunning);
        assert.strictEqual(world.file.contents, contents);
        assert.strictEqual(world.file.writes, 0);
      }
      const unreadable = makeMacOptionsWorld(
        installedOnMac,
        JSON.stringify({ version: 1, keepRunning: false }),
      );
      unreadable.file.failRead = true;
      assert.isTrue((yield* viewOf.pipe(Effect.provide(unreadable.layer))).keepRunning);
      assert.strictEqual(unreadable.file.writes, 0);
    }),
  );

  it.effect("remembers a change and tells the window, also over a file it could not read", () =>
    Effect.gen(function* () {
      const world = makeMacOptionsWorld(installedOnMac, JSON.stringify({ version: 2 }));
      const keepRunning = yield* Effect.gen(function* () {
        const macOptions = yield* MacOptions;
        yield* macOptions.setKeepRunning(false);
        return yield* macOptions.keepRunning;
      }).pipe(Effect.provide(world.layer));
      assert.isFalse(keepRunning);
      assert.strictEqual(
        world.file.contents,
        JSON.stringify({ version: 1, keepRunning: false, missionControlScene: true }),
      );
      assert.strictEqual(world.file.writes, 1);
      assert.deepStrictEqual(
        world.views.map((view) => view.keepRunning),
        [false],
      );
    }),
  );

  it.effect(
    "remembers the Mission Control scene beside keep running, neither undoing the other",
    () =>
      Effect.gen(function* () {
        // As an app from before the scene wrote it.
        const world = makeMacOptionsWorld(
          installedOnMac,
          JSON.stringify({ version: 1, keepRunning: false }),
        );
        const [before, after] = yield* Effect.gen(function* () {
          const macOptions = yield* MacOptions;
          const first = yield* macOptions.missionControlScene;
          yield* macOptions.setMissionControlScene(false);
          return [first, yield* macOptions.missionControlScene] as const;
        }).pipe(Effect.provide(world.layer));
        assert.isTrue(before);
        assert.isFalse(after);
        const written = world.file.contents;
        assert.strictEqual(
          written,
          JSON.stringify({ version: 1, keepRunning: false, missionControlScene: false }),
        );
        const again = makeMacOptionsWorld(installedOnMac, written);
        const view = yield* viewOf.pipe(Effect.provide(again.layer));
        assert.isFalse(view.keepRunning);
        assert.isFalse(view.missionControlScene);
      }),
  );

  it.effect("keeps a change for the run when it cannot be remembered", () =>
    Effect.gen(function* () {
      const world = makeMacOptionsWorld(installedOnMac);
      world.file.failWrite = true;
      const keepRunning = yield* Effect.gen(function* () {
        const macOptions = yield* MacOptions;
        yield* macOptions.setKeepRunning(false);
        return yield* macOptions.keepRunning;
      }).pipe(Effect.provide(world.layer));
      assert.isFalse(keepRunning);
      assert.strictEqual(world.file.contents, undefined);
      assert.strictEqual(world.views.length, 1);
    }),
  );

  it.effect(
    "reads the login item from macOS at every view, so a change in System Settings shows",
    () =>
      Effect.gen(function* () {
        const world = makeMacOptionsWorld(installedOnMac);
        const [before, after] = yield* Effect.gen(function* () {
          const macOptions = yield* MacOptions;
          const first = yield* macOptions.view;
          world.loginItem.openAtLogin = true;
          return [first, yield* macOptions.view] as const;
        }).pipe(Effect.provide(world.layer));
        assert.isFalse(before.openAtLogin);
        assert.isTrue(after.openAtLogin);
      }),
  );

  it.effect("sets the login item and reads back what macOS did", () =>
    Effect.gen(function* () {
      const world = makeMacOptionsWorld(installedOnMac);
      const view = yield* Effect.gen(function* () {
        const macOptions = yield* MacOptions;
        yield* macOptions.setOpenAtLogin(true);
        return yield* macOptions.view;
      }).pipe(Effect.provide(world.layer));
      assert.deepStrictEqual(world.loginItem.sets, [true]);
      assert.isTrue(view.openAtLogin);
      assert.isNull(view.notice);
      assert.deepStrictEqual(
        world.views.map((pushed) => pushed.openAtLogin),
        [true],
      );
    }),
  );

  it.effect("says so when macOS refuses the login item, and clears it once it agrees", () =>
    Effect.gen(function* () {
      const world = makeMacOptionsWorld(installedOnMac);
      world.loginItem.refuses = true;
      const [refused, agreed] = yield* Effect.gen(function* () {
        const macOptions = yield* MacOptions;
        yield* macOptions.setOpenAtLogin(true);
        const first = yield* macOptions.view;
        world.loginItem.refuses = false;
        yield* macOptions.setOpenAtLogin(true);
        return [first, yield* macOptions.view] as const;
      }).pipe(Effect.provide(world.layer));
      assert.isFalse(refused.openAtLogin);
      assert.strictEqual(refused.notice, loginItemRefusedNotice);
      assert.isTrue(agreed.openAtLogin);
      assert.isNull(agreed.notice);
    }),
  );

  it.effect("drops the notice once macOS agrees with what was asked, as from System Settings", () =>
    Effect.gen(function* () {
      const world = makeMacOptionsWorld(installedOnMac);
      world.loginItem.refuses = true;
      const [refused, agreed, later] = yield* Effect.gen(function* () {
        const macOptions = yield* MacOptions;
        yield* macOptions.setOpenAtLogin(true);
        const first = yield* macOptions.view;
        // The person turned it on in System Settings and came back.
        world.loginItem.openAtLogin = true;
        const second = yield* macOptions.view;
        // Then turned it off there: nothing was asked here since.
        world.loginItem.openAtLogin = false;
        return [first, second, yield* macOptions.view] as const;
      }).pipe(Effect.provide(world.layer));
      assert.strictEqual(refused.notice, loginItemRefusedNotice);
      assert.isTrue(agreed.openAtLogin);
      assert.isNull(agreed.notice);
      assert.isFalse(later.openAtLogin);
      assert.isNull(later.notice);
    }),
  );

  it.effect("never touches the login item in a development run", () =>
    Effect.gen(function* () {
      const world = makeMacOptionsWorld({ onMac: true, installed: false });
      const view = yield* Effect.gen(function* () {
        const macOptions = yield* MacOptions;
        yield* macOptions.setOpenAtLogin(true);
        return yield* macOptions.view;
      }).pipe(Effect.provide(world.layer));
      assert.deepStrictEqual(world.loginItem.sets, []);
      assert.strictEqual(world.loginItem.reads, 0);
      assert.isTrue(view.applies);
      assert.isFalse(view.canChangeOpenAtLogin);
      assert.isFalse(view.openAtLogin);
      assert.deepStrictEqual(world.views, []);
    }),
  );

  it.effect("applies to nothing off macOS: no file read or written, no login item", () =>
    Effect.gen(function* () {
      const world = makeMacOptionsWorld(
        { onMac: false, installed: true },
        JSON.stringify({ version: 1, keepRunning: false }),
      );
      const view = yield* Effect.gen(function* () {
        const macOptions = yield* MacOptions;
        yield* macOptions.setKeepRunning(false);
        yield* macOptions.setOpenAtLogin(true);
        return yield* macOptions.view;
      }).pipe(Effect.provide(world.layer));
      assert.isFalse(view.applies);
      assert.isFalse(view.canChangeOpenAtLogin);
      assert.strictEqual(world.file.reads, 0);
      assert.strictEqual(world.file.writes, 0);
      assert.deepStrictEqual(world.loginItem.sets, []);
      assert.strictEqual(world.loginItem.reads, 0);
    }),
  );
});
