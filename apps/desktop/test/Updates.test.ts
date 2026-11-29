import { assert, describe, it } from "@effect/vitest";
import { Deferred, Duration, Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import {
  checkInterval,
  firstCheckDelay,
  notices,
  stepTimeouts,
  Updates,
} from "../src/main/updates/Updates.ts";
import {
  archiveOf,
  downloadedFile,
  type FakeUpdater,
  makeFakeUpdater,
  newerRelease,
  runningVersion,
  settle,
  updaterFailed,
} from "./updatesFakes.ts";

/** Runs `use` with the working updates over a fake updater that `setUp` prepares. */
const run = <A>(
  use: (updates: Updates["Service"], fake: FakeUpdater) => Effect.Effect<A>,
  setUp: (fake: FakeUpdater) => void = () => {},
) => {
  const { fake, layer } = makeFakeUpdater();
  setUp(fake);
  return Effect.gen(function* () {
    return yield* use(yield* Updates, fake);
  }).pipe(Effect.provide(layer));
};

/** Moves the clock past the first check, and lets it run. */
const passFirstCheck = TestClock.adjust(firstCheckDelay).pipe(Effect.andThen(settle));

/** Moves the clock to the next periodic check, and lets it run. */
const passInterval = TestClock.adjust(checkInterval).pipe(Effect.andThen(settle));

describe("Updates", () => {
  it.effect("checks about ten seconds after start, then every four hours", () =>
    run(
      (_updates, fake) =>
        Effect.gen(function* () {
          yield* TestClock.adjust(Duration.subtract(firstCheckDelay, Duration.seconds(1)));
          yield* settle;
          assert.strictEqual(fake.checks, 0);
          yield* TestClock.adjust(Duration.seconds(1));
          yield* settle;
          assert.strictEqual(fake.checks, 1);
          yield* passInterval;
          assert.strictEqual(fake.checks, 2);
          yield* passInterval;
          assert.strictEqual(fake.checks, 3);
        }),
      (fake) => {
        fake.check = Effect.succeed(undefined);
      },
    ),
  );

  it.effect("downloads a newer version, checks the archive, then says it is ready", () =>
    run((updates, fake) =>
      Effect.gen(function* () {
        yield* passFirstCheck;
        assert.deepStrictEqual(yield* updates.view, {
          _tag: "UpdatesView",
          status: "ready",
          runningVersion,
          newVersion: "0.2.0",
          notice: null,
        });
        assert.deepStrictEqual(
          fake.views.map((view) => [view.status, view.newVersion]),
          [
            ["checking", null],
            ["downloading", "0.2.0"],
            ["ready", "0.2.0"],
          ],
        );
        assert.deepStrictEqual(fake.archivesRead, [downloadedFile]);
        // Nothing restarts by itself.
        assert.strictEqual(fake.installs, 0);
      }),
    ),
  );

  it.effect("does nothing at later checks while an update is ready", () =>
    run((updates, fake) =>
      Effect.gen(function* () {
        yield* passFirstCheck;
        yield* passInterval;
        yield* passInterval;
        assert.strictEqual((yield* updates.view).status, "ready");
        assert.strictEqual(fake.checks, 1);
        assert.strictEqual(fake.downloads, 1);
      }),
    ),
  );

  it.effect("answers a check while downloading without starting another", () =>
    run(
      (updates, fake) =>
        Effect.gen(function* () {
          yield* passFirstCheck;
          yield* updates.checkFromMenu;
          assert.deepStrictEqual(fake.answers, [{ kind: "downloading", version: "0.2.0" }]);
          assert.strictEqual(fake.checks, 1);
          assert.strictEqual(fake.downloads, 1);
        }),
      (fake) => {
        fake.download = Effect.never;
      },
    ),
  );

  it.effect("waits quietly after a failed check, and tries again at the next one", () =>
    run(
      (updates, fake) =>
        Effect.gen(function* () {
          yield* passFirstCheck;
          assert.deepStrictEqual(yield* updates.view, {
            _tag: "UpdatesView",
            status: "idle",
            runningVersion,
            newVersion: null,
            notice: null,
          });
          fake.check = Effect.succeed(newerRelease);
          yield* passInterval;
          assert.strictEqual(fake.checks, 2);
          assert.strictEqual((yield* updates.view).status, "ready");
        }),
      (fake) => {
        fake.check = updaterFailed;
      },
    ),
  );

  it.effect(
    "counts a check or a download that never ends as failed, so later checks still run",
    () =>
      run(
        (updates, fake) =>
          Effect.gen(function* () {
            yield* passFirstCheck;
            yield* TestClock.adjust(stepTimeouts.check);
            yield* settle;
            assert.strictEqual((yield* updates.view).status, "idle");

            fake.check = Effect.succeed(newerRelease);
            fake.download = Effect.never;
            yield* passInterval;
            assert.strictEqual((yield* updates.view).status, "downloading");
            yield* TestClock.adjust(stepTimeouts.download);
            yield* settle;
            assert.strictEqual((yield* updates.view).status, "idle");
            assert.isNull((yield* updates.view).notice);
          }),
        (fake) => {
          fake.check = Effect.never;
        },
      ),
  );

  it.effect("waits quietly after a failed download", () =>
    run(
      (updates, fake) =>
        Effect.gen(function* () {
          yield* passFirstCheck;
          assert.strictEqual((yield* updates.view).status, "idle");
          assert.isNull((yield* updates.view).notice);
          assert.deepStrictEqual(fake.archivesRead, []);
        }),
      (fake) => {
        fake.download = updaterFailed;
      },
    ),
  );

  it.effect("refuses an older or equal version, whatever the updater decided", () =>
    Effect.gen(function* () {
      for (const version of ["0.1.0", "0.0.9", "v9.9.9"]) {
        yield* run(
          (updates, fake) =>
            Effect.gen(function* () {
              yield* passFirstCheck;
              assert.strictEqual((yield* updates.view).status, "idle");
              assert.strictEqual(fake.downloads, 0);
            }),
          (fake) => {
            fake.check = Effect.succeed({ ...newerRelease, version });
          },
        );
      }
    }),
  );

  it.effect("refuses an update that names a file anywhere but the feed's folder", () =>
    run(
      (updates, fake) =>
        Effect.gen(function* () {
          yield* passFirstCheck;
          assert.strictEqual((yield* updates.view).status, "idle");
          assert.strictEqual(fake.downloads, 0);
        }),
      (fake) => {
        fake.check = Effect.succeed({
          ...newerRelease,
          fileUrls: ["https://evil.example/Zeke-0.2.0-arm64-mac.zip"],
        });
      },
    ),
  );

  it.effect("discards an archive that is not the app it announced", () =>
    Effect.gen(function* () {
      for (const archive of [
        // A genuine older Zeke, announced as newer.
        Effect.succeed(archiveOf("0.1.0")),
        Effect.succeed(archiveOf("0.2.0", ["Zeke.app/../evil"])),
        updaterFailed,
      ]) {
        yield* run(
          (updates, fake) =>
            Effect.gen(function* () {
              yield* passFirstCheck;
              assert.strictEqual((yield* updates.view).status, "idle");
              assert.isNull((yield* updates.view).notice);
              assert.deepStrictEqual(fake.discarded, [downloadedFile]);
              assert.isFalse(fake.views.some((view) => view.status === "ready"));
            }),
          (fake) => {
            fake.archive = archive;
          },
        );
      }
    }),
  );

  it.effect("restarts to update only when asked, and shows restarting meanwhile", () =>
    run((updates, fake) =>
      Effect.gen(function* () {
        yield* updates.installUpdate;
        yield* settle;
        assert.strictEqual(fake.installs, 0);

        yield* passFirstCheck;
        yield* updates.installUpdate;
        yield* settle;
        assert.strictEqual(fake.installs, 1);
        assert.strictEqual((yield* updates.view).status, "restarting");
        assert.strictEqual((yield* updates.view).newVersion, "0.2.0");
        // Asking again does not hand it over twice.
        yield* updates.installUpdate;
        yield* settle;
        assert.strictEqual(fake.installs, 1);
      }),
    ),
  );

  it.effect("says so when the update could not be installed, until the next check", () =>
    run(
      (updates) =>
        Effect.gen(function* () {
          yield* passFirstCheck;
          yield* updates.installUpdate;
          yield* settle;
          assert.deepStrictEqual(yield* updates.view, {
            _tag: "UpdatesView",
            status: "idle",
            runningVersion,
            newVersion: null,
            notice: notices.installFailed,
          });
          yield* passInterval;
          assert.strictEqual((yield* updates.view).status, "ready");
          assert.isNull((yield* updates.view).notice);
        }),
      (fake) => {
        fake.install = updaterFailed;
      },
    ),
  );

  it.effect("counts an install that never finishes as failed", () =>
    run((updates) =>
      Effect.gen(function* () {
        yield* passFirstCheck;
        yield* updates.installUpdate;
        yield* settle;
        yield* TestClock.adjust(stepTimeouts.install);
        yield* settle;
        assert.strictEqual((yield* updates.view).notice, notices.installFailed);
      }),
    ),
  );
});

describe("Check for Updates… in the menu", () => {
  it.effect("says the app is up to date", () =>
    run(
      (updates, fake) =>
        Effect.gen(function* () {
          yield* updates.checkFromMenu;
          assert.deepStrictEqual(fake.answers, [{ kind: "up-to-date", runningVersion }]);
        }),
      (fake) => {
        fake.check = Effect.succeed(undefined);
      },
    ),
  );

  it.effect("says it could not check", () =>
    run(
      (updates, fake) =>
        Effect.gen(function* () {
          yield* updates.checkFromMenu;
          assert.deepStrictEqual(fake.answers, [{ kind: "failed" }]);
        }),
      (fake) => {
        fake.check = updaterFailed;
      },
    ),
  );

  it.effect("says a newer version is being downloaded, without waiting for it", () =>
    run(
      (updates, fake) =>
        Effect.gen(function* () {
          yield* updates.checkFromMenu;
          assert.deepStrictEqual(fake.answers, [{ kind: "downloading", version: "0.2.0" }]);
        }),
      (fake) => {
        fake.download = Effect.never;
      },
    ),
  );

  it.effect("offers to restart when one is ready, and restarts only if the person chooses", () =>
    run((updates, fake) =>
      Effect.gen(function* () {
        yield* passFirstCheck;
        yield* updates.checkFromMenu;
        yield* settle;
        assert.deepStrictEqual(fake.answers, [{ kind: "ready", version: "0.2.0" }]);
        assert.strictEqual(fake.installs, 0);
        assert.strictEqual(fake.checks, 1);

        fake.restartFromPrompt = true;
        yield* updates.checkFromMenu;
        yield* settle;
        assert.strictEqual(fake.installs, 1);
      }),
    ),
  );

  it.effect("waits for a check already running rather than starting another", () =>
    Effect.gen(function* () {
      const answer = yield* Deferred.make<void>();
      yield* run(
        (updates, fake) =>
          Effect.gen(function* () {
            yield* passFirstCheck;
            const menu = yield* Effect.forkChild(updates.checkFromMenu);
            yield* settle;
            assert.deepStrictEqual(fake.answers, []);
            yield* Deferred.succeed(answer, undefined);
            yield* Fiber.join(menu);
            assert.strictEqual(fake.checks, 1);
            assert.deepStrictEqual(fake.answers, [{ kind: "up-to-date", runningVersion }]);
          }),
        (fake) => {
          fake.check = Deferred.await(answer).pipe(Effect.as(undefined));
        },
      );
    }),
  );
});

describe("Updates in a run that never updates itself", () => {
  it.effect("says updates are not available here, and does nothing", () =>
    Effect.gen(function* () {
      const updates = yield* Updates;
      yield* updates.installUpdate;
      yield* updates.checkFromMenu;
      assert.deepStrictEqual(yield* updates.view, {
        _tag: "UpdatesView",
        status: "unavailable",
        runningVersion,
        newVersion: null,
        notice: null,
      });
    }).pipe(Effect.provide(Layer.fresh(Updates.inert(runningVersion)))),
  );
});
