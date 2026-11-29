import { assert, describe, it } from "@effect/vitest";
import { Deferred, Duration, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { firstCheckDelay, notices, stepTimeouts } from "../src/main/updates/Updates.ts";
import { macUpdateArchiveMaxBytes } from "@zeke/shared/desktopDownloads";
import {
  archiveOf,
  downloadedFile,
  downloadOf,
  machOHeaders,
  newerRelease,
  passFirstCheck,
  passInterval,
  run,
  runningVersion,
  settle,
  updaterFailed,
} from "./updatesFakes.ts";

// Checking for an update and downloading it; the shared fakes are in `updatesFakes.ts`.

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
        fake.check = Effect.undefined;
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
            // Downloaded, the archive being checked.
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

  it.effect("stops a check or a download that never ends, so later checks still run", () =>
    Effect.gen(function* () {
      let interrupted = 0;
      const stuck = Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => interrupted++)));
      yield* run(
        (updates, fake) =>
          Effect.gen(function* () {
            yield* passFirstCheck;
            yield* TestClock.adjust(stepTimeouts.check);
            yield* settle;
            assert.strictEqual((yield* updates.view).status, "idle");
            assert.strictEqual(interrupted, 1);

            fake.check = Effect.succeed(newerRelease);
            fake.download = stuck;
            yield* passInterval;
            assert.strictEqual((yield* updates.view).status, "downloading");
            yield* TestClock.adjust(stepTimeouts.download);
            yield* settle;
            assert.strictEqual((yield* updates.view).status, "idle");
            assert.isNull((yield* updates.view).notice);
            // The updater was told to stop each time, not left working.
            assert.strictEqual(interrupted, 2);
          }),
        (fake) => {
          fake.check = stuck;
        },
      );
    }),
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
          files: [
            {
              url: "https://evil.example/Zeke-0.2.0-arm64-mac.zip",
              sha512: undefined,
              size: undefined,
            },
          ],
        });
      },
    ),
  );

  it.effect("downloads nothing when the feed gives no size, or one too large to take", () =>
    Effect.gen(function* () {
      for (const size of [undefined, macUpdateArchiveMaxBytes + 1]) {
        yield* run(
          (updates, fake) =>
            Effect.gen(function* () {
              yield* passFirstCheck;
              assert.strictEqual((yield* updates.view).status, "idle");
              assert.strictEqual(fake.downloads, 0);
            }),
          (fake) => {
            fake.check = Effect.succeed({
              ...newerRelease,
              files: newerRelease.files.map((file) => ({ ...file, size })),
            });
          },
        );
      }
    }),
  );

  it.effect("discards an archive that is not the app it announced", () =>
    Effect.gen(function* () {
      for (const archive of [
        // A genuine older Zeke, announced as newer.
        Effect.succeed(archiveOf("0.1.0")),
        Effect.succeed(archiveOf("0.2.0", ["Zeke.app/../evil"])),
        // A genuine Intel app, where this arm64 run takes only arm64.
        Effect.succeed(archiveOf("0.2.0", [], machOHeaders.x64)),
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

  it.effect("discards an archive that is not the size the feed announced for it", () =>
    Effect.gen(function* () {
      for (const download of [
        { ...downloadOf("0.2.0"), size: 1 },
        // A file the feed never named.
        { file: "/caches/zeke-updater/pending/Other.zip", size: 116_681_288 },
      ]) {
        yield* run(
          (updates, fake) =>
            Effect.gen(function* () {
              yield* passFirstCheck;
              assert.strictEqual((yield* updates.view).status, "idle");
              assert.deepStrictEqual(fake.discarded, [download.file]);
            }),
          (fake) => {
            fake.download = Effect.succeed(download);
          },
        );
      }
    }),
  );

  it.effect("takes an arm64 app on an x64 run under Rosetta", () =>
    run(
      (updates) =>
        Effect.gen(function* () {
          yield* passFirstCheck;
          assert.strictEqual((yield* updates.view).status, "ready");
        }),
      (fake) => {
        fake.startableChips = ["x64", "arm64"];
      },
    ),
  );

  it.effect("keeps checking when telling the window dies", () =>
    run(
      (_updates, fake) =>
        Effect.gen(function* () {
          yield* passFirstCheck;
          yield* passInterval;
          assert.strictEqual(fake.checks, 2);
        }),
      (fake) => {
        fake.check = Effect.undefined;
        fake.listenerDies = true;
      },
    ),
  );

  it.effect("deletes the archive the state holds when a flow dies", () =>
    run(
      (updates, fake) =>
        Effect.gen(function* () {
          yield* passFirstCheck;
          assert.deepStrictEqual(fake.discarded, [downloadedFile]);
          assert.strictEqual((yield* updates.view).status, "idle");
        }),
      (fake) => {
        fake.archive = Effect.die("unexpected");
      },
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
        fake.check = Effect.undefined;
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

  it.effect("asks the feed again when one is ready, and restarts only if the person chooses", () =>
    run((updates, fake) =>
      Effect.gen(function* () {
        yield* passFirstCheck;
        yield* updates.checkFromMenu;
        yield* settle;
        assert.deepStrictEqual(fake.answers, [{ kind: "ready", version: "0.2.0" }]);
        assert.strictEqual(fake.installs, 0);
        assert.strictEqual(fake.checks, 2);
        assert.strictEqual(fake.downloads, 1);
        assert.strictEqual((yield* updates.view).status, "ready");

        fake.restartFromPrompt = true;
        // On success the app quits during the hand-over, so the menu's call never returns.
        yield* Effect.forkChild(updates.checkFromMenu);
        yield* settle;
        assert.strictEqual(fake.installs, 1);
        assert.deepStrictEqual(fake.told, []);
      }),
    ),
  );

  it.effect("says it is up to date when the feed no longer announces the one ready", () =>
    run((updates, fake) =>
      Effect.gen(function* () {
        yield* passFirstCheck;
        fake.check = Effect.undefined;
        fake.restartFromPrompt = true;
        yield* updates.checkFromMenu;
        yield* settle;
        assert.deepStrictEqual(fake.answers, [{ kind: "up-to-date", runningVersion }]);
        assert.deepStrictEqual(fake.discarded, [downloadedFile]);
        assert.strictEqual((yield* updates.view).status, "idle");
        assert.strictEqual(fake.installs, 0);
      }),
    ),
  );

  it.effect("says it could not check, and keeps the one ready, when the feed is unreachable", () =>
    run((updates, fake) =>
      Effect.gen(function* () {
        yield* passFirstCheck;
        fake.check = updaterFailed;
        yield* updates.checkFromMenu;
        yield* settle;
        assert.deepStrictEqual(fake.answers, [{ kind: "failed" }]);
        assert.deepStrictEqual(fake.discarded, []);
        assert.strictEqual((yield* updates.view).status, "ready");
      }),
    ),
  );

  it.effect("keeps the update in hand while it asks the feed about it", () =>
    Effect.gen(function* () {
      const answer = yield* Deferred.make<void>();
      yield* run((updates, fake) =>
        Effect.gen(function* () {
          yield* passFirstCheck;
          fake.check = Deferred.await(answer).pipe(Effect.as(newerRelease));
          const menu = yield* Effect.forkChild(updates.checkFromMenu);
          yield* settle;
          assert.deepStrictEqual(
            [(yield* updates.view).status, (yield* updates.view).newVersion],
            ["checking", "0.2.0"],
          );
          // Nothing to restart into while the feed is asked.
          yield* updates.installUpdate;
          yield* settle;
          assert.strictEqual(fake.installs, 0);
          assert.strictEqual(fake.checks, 2);
          yield* Deferred.succeed(answer, undefined);
          yield* Fiber.join(menu);
          assert.deepStrictEqual(fake.answers, [{ kind: "ready", version: "0.2.0" }]);
          assert.strictEqual((yield* updates.view).status, "ready");
        }),
      );
    }),
  );

  it.effect("says why, in a message box, when the restart chosen there did not happen", () =>
    Effect.gen(function* () {
      // The first check and the menu's find the update; the install's cannot reach the feed.
      for (const [atInstall, notice] of [
        [updaterFailed, notices.notConfirmed],
        [Effect.undefined, notices.withdrawn],
      ] as const) {
        yield* run((updates, fake) =>
          Effect.gen(function* () {
            yield* passFirstCheck;
            fake.check = Effect.suspend(() =>
              fake.checks === 2 ? Effect.succeed(newerRelease) : atInstall,
            );
            fake.restartFromPrompt = true;
            yield* updates.checkFromMenu;
            assert.deepStrictEqual(fake.answers, [{ kind: "ready", version: "0.2.0" }]);
            assert.strictEqual(fake.installs, 0);
            assert.deepStrictEqual(fake.told, [notice]);
          }),
        );
      }
    }),
  );

  it.effect("says it is restarting, offering nothing to click, while it restarts", () =>
    run(
      (updates, fake) =>
        Effect.gen(function* () {
          yield* passFirstCheck;
          yield* updates.installUpdate;
          yield* settle;
          fake.restartFromPrompt = true;
          yield* updates.checkFromMenu;
          assert.deepStrictEqual(fake.answers, [{ kind: "restarting", version: "0.2.0" }]);
          assert.strictEqual(fake.installs, 1);
          assert.strictEqual(fake.checks, 2);
        }),
      (fake) => {
        fake.install = Effect.never;
      },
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
