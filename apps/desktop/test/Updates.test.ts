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
import { maxArchiveSize } from "../src/main/updates/updateRules.ts";
import {
  archiveOf,
  digestOf,
  downloadedFile,
  downloadOf,
  type FakeUpdater,
  machOHeaders,
  makeFakeUpdater,
  newerRelease,
  releaseOf,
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
      for (const size of [undefined, maxArchiveSize + 1]) {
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
        // It asked the feed once more, and downloaded nothing again.
        assert.strictEqual(fake.checks, 2);
        assert.strictEqual(fake.downloads, 1);
        // It read the archive through again just before the hand-over.
        assert.deepStrictEqual(fake.archivesMeasured, [downloadedFile]);
        assert.deepStrictEqual(fake.archivesRead, [downloadedFile, downloadedFile]);
        // Asking again does not hand it over twice.
        yield* updates.installUpdate;
        yield* settle;
        assert.strictEqual(fake.installs, 1);
      }),
    ),
  );

  it.effect("stops updating for this run after a failed install, and says so", () =>
    run(
      (updates, fake) =>
        Effect.gen(function* () {
          yield* passFirstCheck;
          yield* updates.installUpdate;
          yield* settle;
          assert.deepStrictEqual(yield* updates.view, {
            _tag: "UpdatesView",
            status: "stopped",
            runningVersion,
            newVersion: null,
            notice: notices.installFailed,
          });
          assert.deepStrictEqual(fake.discarded, [downloadedFile]);
          assert.strictEqual(fake.installs, 1);
        }),
      (fake) => {
        fake.install = updaterFailed;
      },
    ),
  );

  // Squirrel.Mac may have staged the first update before failing, and would
  // install it again at any later install, whatever was downloaded since.
  it.effect("never downloads or installs another version after a failed install", () =>
    run(
      (updates, fake) =>
        Effect.gen(function* () {
          yield* passFirstCheck;
          yield* updates.installUpdate;
          yield* settle;
          const checks = fake.checks;

          fake.check = Effect.succeed(releaseOf("0.3.0"));
          fake.download = Effect.succeed(downloadOf("0.3.0"));
          fake.archive = Effect.succeed(archiveOf("0.3.0"));
          fake.install = Effect.never;
          yield* passInterval;
          yield* passInterval;
          yield* updates.installUpdate;
          yield* settle;
          fake.restartFromPrompt = true;
          yield* updates.checkFromMenu;
          yield* settle;

          assert.strictEqual(fake.checks, checks);
          assert.strictEqual(fake.downloads, 1);
          assert.strictEqual(fake.installs, 1);
          assert.deepStrictEqual(fake.answers, [{ kind: "stopped" }]);
          assert.strictEqual((yield* updates.view).status, "stopped");
        }),
      (fake) => {
        fake.install = updaterFailed;
      },
    ),
  );

  it.effect("shows restarting until Squirrel.Mac answers, however late", () =>
    run(
      (updates) =>
        Effect.gen(function* () {
          yield* passFirstCheck;
          yield* updates.installUpdate;
          yield* settle;
          yield* TestClock.adjust(Duration.minutes(30));
          yield* settle;
          assert.strictEqual((yield* updates.view).status, "restarting");
          assert.isNull((yield* updates.view).notice);
          yield* TestClock.adjust(Duration.minutes(30));
          yield* settle;
          assert.strictEqual((yield* updates.view).notice, notices.installFailed);
        }),
      (fake) => {
        fake.install = Effect.sleep(Duration.hours(1)).pipe(Effect.andThen(updaterFailed));
      },
    ),
  );

  it.effect("drops a ready update the feed no longer announces, instead of installing it", () =>
    run((updates, fake) =>
      Effect.gen(function* () {
        yield* passFirstCheck;
        // The release was withdrawn: the feed names the running version again.
        fake.check = Effect.undefined;
        yield* updates.installUpdate;
        yield* settle;
        assert.strictEqual(fake.installs, 0);
        assert.deepStrictEqual(fake.discarded, [downloadedFile]);
        assert.deepStrictEqual(yield* updates.view, {
          _tag: "UpdatesView",
          status: "idle",
          runningVersion,
          newVersion: null,
          notice: notices.withdrawn,
        });
      }),
    ),
  );

  it.effect("drops a ready update for the newer one the feed announces now", () =>
    run((updates, fake) =>
      Effect.gen(function* () {
        yield* passFirstCheck;
        const newer = Deferred.makeUnsafe<void>();
        fake.check = Effect.succeed(releaseOf("0.3.0"));
        fake.download = Deferred.await(newer).pipe(Effect.as(downloadOf("0.3.0")));
        fake.archive = Effect.succeed(archiveOf("0.3.0"));
        yield* updates.installUpdate;
        yield* settle;
        assert.strictEqual(fake.installs, 0);
        assert.deepStrictEqual(fake.discarded, [downloadedFile]);
        assert.deepStrictEqual(
          [(yield* updates.view).status, (yield* updates.view).newVersion],
          ["downloading", "0.3.0"],
        );
        assert.strictEqual((yield* updates.view).notice, notices.newer("0.3.0"));
        yield* Deferred.succeed(newer, undefined);
        yield* settle;
        assert.deepStrictEqual(
          [(yield* updates.view).status, (yield* updates.view).newVersion],
          ["ready", "0.3.0"],
        );
        assert.isNull((yield* updates.view).notice);
        assert.strictEqual(fake.installs, 0);
      }),
    ),
  );

  it.effect("says the update was replaced when the feed now names an older newer version", () =>
    run((updates, fake) =>
      Effect.gen(function* () {
        yield* passFirstCheck;
        // 0.2.0 was withdrawn, and the feed put back 0.1.5.
        fake.check = Effect.succeed(releaseOf("0.1.5"));
        fake.download = Effect.never;
        yield* updates.installUpdate;
        yield* settle;
        assert.deepStrictEqual(fake.discarded, [downloadedFile]);
        assert.strictEqual((yield* updates.view).newVersion, "0.1.5");
        assert.strictEqual((yield* updates.view).notice, notices.replaced("0.1.5"));
      }),
    ),
  );

  it.effect("drops a ready update whose archive the feed now announces with other bytes", () =>
    run((updates, fake) =>
      Effect.gen(function* () {
        yield* passFirstCheck;
        fake.check = Effect.succeed({
          ...newerRelease,
          files: newerRelease.files.map((file) => ({ ...file, sha512: "other" })),
        });
        fake.download = Effect.never;
        yield* updates.installUpdate;
        yield* settle;
        assert.strictEqual(fake.installs, 0);
        assert.deepStrictEqual(fake.discarded, [downloadedFile]);
        assert.strictEqual(fake.downloads, 2);
        assert.deepStrictEqual(
          [(yield* updates.view).status, (yield* updates.view).newVersion],
          ["downloading", "0.2.0"],
        );
      }),
    ),
  );

  // electron-updater hands Squirrel.Mac the file by its path, with no digest.
  it.effect("downloads again, installing nothing, when the file changed after it was checked", () =>
    Effect.gen(function* () {
      for (const [digest, archive] of [
        [Effect.succeed({ ...digestOf("0.2.0"), sha512: "other" }), archiveOf("0.2.0")],
        [Effect.succeed({ ...digestOf("0.2.0"), size: 1 }), archiveOf("0.2.0")],
        // A genuine archive of another version, of the announced size and SHA-512 even.
        [Effect.succeed(digestOf("0.2.0")), archiveOf("0.1.5")],
        [updaterFailed, archiveOf("0.2.0")],
      ] as const) {
        yield* run((updates, fake) =>
          Effect.gen(function* () {
            yield* passFirstCheck;
            fake.digest = digest;
            fake.archive = Effect.succeed(archive);
            const later = Deferred.makeUnsafe<void>();
            fake.download = Deferred.await(later).pipe(Effect.as(downloadOf("0.2.0")));
            fake.restartFromPrompt = true;
            yield* updates.checkFromMenu;
            yield* settle;
            assert.strictEqual(fake.installs, 0);
            assert.deepStrictEqual(fake.discarded, [downloadedFile]);
            assert.deepStrictEqual(fake.told, [notices.changed]);
            assert.deepStrictEqual(yield* updates.view, {
              _tag: "UpdatesView",
              status: "downloading",
              runningVersion,
              newVersion: "0.2.0",
              notice: notices.changed,
            });
            assert.strictEqual(fake.downloads, 2);
          }),
        );
      }
    }),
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

  it.effect("answers the menu and installs when telling the window dies", () =>
    run(
      (updates, fake) =>
        Effect.gen(function* () {
          yield* passFirstCheck;
          assert.strictEqual((yield* updates.view).status, "ready");
          fake.restartFromPrompt = true;
          yield* Effect.forkChild(updates.checkFromMenu);
          yield* settle;
          assert.deepStrictEqual(fake.answers, [{ kind: "ready", version: "0.2.0" }]);
          assert.strictEqual(fake.installs, 1);
          assert.strictEqual((yield* updates.view).status, "restarting");
        }),
      (fake) => {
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

  it.effect("deletes the new archive, not the old one again, when a replacement dies", () =>
    run((updates, fake) =>
      Effect.gen(function* () {
        yield* passFirstCheck;
        fake.check = Effect.succeed(releaseOf("0.3.0"));
        fake.download = Effect.succeed(downloadOf("0.3.0"));
        fake.archive = Effect.die("unexpected");
        yield* updates.installUpdate;
        yield* settle;
        assert.deepStrictEqual(fake.discarded, [downloadedFile, downloadOf("0.3.0").file]);
        assert.strictEqual((yield* updates.view).status, "idle");
        assert.strictEqual(fake.installs, 0);
      }),
    ),
  );

  it.effect("stops for this run when an install dies, since it may have reached Squirrel.Mac", () =>
    run((updates, fake) =>
      Effect.gen(function* () {
        yield* passFirstCheck;
        fake.check = Effect.die("unexpected");
        yield* updates.installUpdate;
        yield* settle;
        assert.deepStrictEqual(fake.discarded, [downloadedFile]);
        assert.deepStrictEqual(yield* updates.view, {
          _tag: "UpdatesView",
          status: "stopped",
          runningVersion,
          newVersion: null,
          notice: notices.installFailed,
        });
      }),
    ),
  );

  it.effect("keeps a ready update, uninstalled, when the feed cannot confirm it", () =>
    run((updates, fake) =>
      Effect.gen(function* () {
        yield* passFirstCheck;
        fake.check = updaterFailed;
        yield* updates.installUpdate;
        yield* settle;
        assert.strictEqual(fake.installs, 0);
        assert.deepStrictEqual(fake.discarded, []);
        assert.deepStrictEqual(yield* updates.view, {
          _tag: "UpdatesView",
          status: "ready",
          runningVersion,
          newVersion: "0.2.0",
          notice: notices.notConfirmed,
        });
        // Once the feed answers again, the person can restart.
        fake.check = Effect.succeed(newerRelease);
        yield* updates.installUpdate;
        yield* settle;
        assert.strictEqual(fake.installs, 1);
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

// Whoever can write the feed could announce a withdrawn release's genuine archives again.
describe("A withdrawn version", () => {
  it.effect(
    "is asked about after the feed announces it, and downloads only when not withdrawn",
    () =>
      run((updates, fake) =>
        Effect.gen(function* () {
          yield* passFirstCheck;
          assert.deepStrictEqual(fake.withdrawalsAsked, ["0.2.0"]);
          assert.strictEqual(fake.downloads, 1);
          assert.strictEqual((yield* updates.view).status, "ready");
        }),
      ),
  );

  it.effect("never downloads, and counts as nothing newer at a check", () =>
    run(
      (updates, fake) =>
        Effect.gen(function* () {
          yield* passFirstCheck;
          assert.strictEqual(fake.downloads, 0);
          assert.deepStrictEqual(yield* updates.view, {
            _tag: "UpdatesView",
            status: "idle",
            runningVersion,
            newVersion: null,
            notice: null,
          });
          yield* updates.checkFromMenu;
          assert.deepStrictEqual(fake.answers, [{ kind: "up-to-date", runningVersion }]);
          assert.strictEqual(fake.downloads, 0);
          // Asked afresh each time, never remembered.
          assert.deepStrictEqual(fake.withdrawalsAsked, ["0.2.0", "0.2.0"]);
        }),
      (fake) => {
        fake.withdrawal = Effect.succeed("withdrawn");
      },
    ),
  );

  it.effect("downloads nothing, and the check failed, when the server does not say", () =>
    Effect.gen(function* () {
      for (const withdrawal of [
        Effect.succeed("unknown" as const),
        // No answer within the check's time counts as none.
        Effect.never,
      ]) {
        yield* run(
          (updates, fake) =>
            Effect.gen(function* () {
              yield* passFirstCheck;
              yield* TestClock.adjust(stepTimeouts.check);
              yield* settle;
              assert.strictEqual(fake.downloads, 0);
              assert.strictEqual((yield* updates.view).status, "idle");
              assert.isNull((yield* updates.view).notice);
              fake.withdrawal = Effect.succeed("unknown");
              yield* updates.checkFromMenu;
              assert.deepStrictEqual(fake.answers, [{ kind: "failed" }]);
            }),
          (fake) => {
            fake.withdrawal = withdrawal;
          },
        );
      }
    }),
  );

  it.effect("asks again at Restart, and installs when still not withdrawn", () =>
    run((updates, fake) =>
      Effect.gen(function* () {
        yield* passFirstCheck;
        yield* updates.installUpdate;
        yield* settle;
        assert.deepStrictEqual(fake.withdrawalsAsked, ["0.2.0", "0.2.0"]);
        assert.strictEqual(fake.installs, 1);
      }),
    ),
  );

  it.effect("is dropped, unread, when Check for Updates… finds the one ready withdrawn", () =>
    run((updates, fake) =>
      Effect.gen(function* () {
        yield* passFirstCheck;
        fake.withdrawal = Effect.succeed("withdrawn");
        fake.restartFromPrompt = true;
        yield* updates.checkFromMenu;
        yield* settle;
        assert.deepStrictEqual(fake.answers, [{ kind: "up-to-date", runningVersion }]);
        assert.strictEqual(fake.installs, 0);
        assert.deepStrictEqual(fake.discarded, [downloadedFile]);
        assert.deepStrictEqual(fake.archivesMeasured, []);
        assert.strictEqual((yield* updates.view).status, "idle");
      }),
    ),
  );

  it.effect("is dropped at Restart with the withdrawn notice", () =>
    run((updates, fake) =>
      Effect.gen(function* () {
        yield* passFirstCheck;
        fake.withdrawal = Effect.succeed("withdrawn");
        yield* updates.installUpdate;
        yield* settle;
        assert.strictEqual(fake.installs, 0);
        assert.deepStrictEqual(fake.discarded, [downloadedFile]);
        assert.deepStrictEqual(fake.archivesMeasured, []);
        assert.deepStrictEqual(yield* updates.view, {
          _tag: "UpdatesView",
          status: "idle",
          runningVersion,
          newVersion: null,
          notice: notices.withdrawn,
        });
      }),
    ),
  );

  it.effect("stays ready at Restart, uninstalled, when the server does not say", () =>
    run((updates, fake) =>
      Effect.gen(function* () {
        yield* passFirstCheck;
        fake.withdrawal = Effect.succeed("unknown");
        yield* updates.installUpdate;
        yield* settle;
        assert.strictEqual(fake.installs, 0);
        assert.deepStrictEqual(fake.discarded, []);
        assert.deepStrictEqual(yield* updates.view, {
          _tag: "UpdatesView",
          status: "ready",
          runningVersion,
          newVersion: "0.2.0",
          notice: notices.notConfirmed,
        });
      }),
    ),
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
