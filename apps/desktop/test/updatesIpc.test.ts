import { assert, describe, it } from "@effect/vitest";
import { UpdatesView } from "@zeke/shared";
import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { IpcChannel } from "../src/ipc.ts";
import { firstCheckDelay } from "../src/main/updates/Updates.ts";
import { makeUpdatesIpcHandlers } from "../src/main/updates/updatesIpc.ts";
import { makeFakeUpdater, settle } from "./updatesFakes.ts";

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
});
