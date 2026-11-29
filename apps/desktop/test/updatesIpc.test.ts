import { assert, describe, it } from "@effect/vitest";
import { UpdatesView } from "@zeke/shared";
import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { IpcChannel } from "../src/ipc.ts";
import { firstCheckDelay } from "../src/main/updates/Updates.ts";
import { makeUpdatesIpcHandlers } from "../src/main/updates/updatesIpc.ts";
import { automaticDownloadsOff, makeFakeUpdater, settle } from "./updatesFakes.ts";

describe("Updates IPC handlers", () => {
  it.effect("answer the view, and restart only into an update that is ready", () =>
    Effect.gen(function* () {
      const { fake, layer } = makeFakeUpdater();
      yield* Effect.gen(function* () {
        const handlers = yield* makeUpdatesIpcHandlers;
        // Whatever the window passes is ignored.
        for (const input of [undefined, "https://evil.example/Zeke.zip", { file: "/tmp/x" }]) {
          const view = yield* handlers[IpcChannel.installUpdate](input);
          assert.strictEqual(view.status, "idle");
        }
        assert.strictEqual(fake.installs, 0);

        yield* TestClock.adjust(firstCheckDelay);
        yield* settle;
        const ready = yield* Schema.decodeEffect(UpdatesView)(
          yield* handlers[IpcChannel.getUpdates](7),
        );
        assert.strictEqual(ready.status, "ready");
        assert.strictEqual(ready.newVersion, "0.2.0");

        const restarting = yield* handlers[IpcChannel.installUpdate](undefined);
        assert.strictEqual(restarting.status, "restarting");
        yield* settle;
        assert.strictEqual(fake.installs, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("check now, and check again while one is ready, ignoring what the window passes", () =>
    Effect.gen(function* () {
      const { fake, layer } = makeFakeUpdater();
      fake.check = Effect.undefined;
      yield* Effect.gen(function* () {
        const handlers = yield* makeUpdatesIpcHandlers;
        const checking = yield* handlers[IpcChannel.checkForUpdates]({
          url: "https://evil.example",
        });
        assert.strictEqual(checking.status, "checking");
        yield* settle;
        assert.strictEqual(fake.checks, 1);
        const idle = yield* handlers[IpcChannel.getUpdates](undefined);
        assert.strictEqual(idle.status, "idle");
        assert.isNotNull(idle.lastCheckedAt);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("download the version available only when one is", () =>
    Effect.gen(function* () {
      const { fake, layer } = makeFakeUpdater();
      fake.settingsFile = automaticDownloadsOff;
      yield* Effect.gen(function* () {
        const handlers = yield* makeUpdatesIpcHandlers;
        const nothing = yield* handlers[IpcChannel.downloadUpdate]("/tmp/Zeke.zip");
        assert.strictEqual(nothing.status, "idle");
        assert.strictEqual(fake.checks, 0);

        yield* TestClock.adjust(firstCheckDelay);
        yield* settle;
        const available = yield* handlers[IpcChannel.getUpdates](undefined);
        assert.strictEqual(available.status, "available");
        assert.strictEqual(available.newVersion, "0.2.0");

        yield* handlers[IpcChannel.downloadUpdate](undefined);
        yield* settle;
        const ready = yield* handlers[IpcChannel.getUpdates](undefined);
        assert.strictEqual(ready.status, "ready");
        assert.strictEqual(fake.downloads, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("set automatic downloads only from one boolean", () =>
    Effect.gen(function* () {
      const { fake, layer } = makeFakeUpdater();
      yield* Effect.gen(function* () {
        const handlers = yield* makeUpdatesIpcHandlers;
        for (const input of [undefined, false, "false", { on: "false" }, { on: 0 }]) {
          const view = yield* handlers[IpcChannel.setAutomaticDownloads](input);
          assert.isTrue(view.automaticDownloads);
        }
        assert.deepStrictEqual(fake.settingsWrites, []);

        const off = yield* handlers[IpcChannel.setAutomaticDownloads]({ on: false });
        assert.isFalse(off.automaticDownloads);
        assert.deepStrictEqual(fake.settingsWrites, [automaticDownloadsOff]);
      }).pipe(Effect.provide(layer));
    }),
  );
});
