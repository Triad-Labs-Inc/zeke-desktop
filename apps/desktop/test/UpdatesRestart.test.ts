import { assert, describe, it } from "@effect/vitest";
import { Deferred, Effect, Fiber } from "effect";
import { notices } from "../src/main/updates/Updates.ts";
import {
  archiveOf,
  digestOf,
  downloadedFile,
  downloadOf,
  newerRelease,
  passFirstCheck,
  passInterval,
  releaseOf,
  run,
  runningVersion,
  settle,
  updaterFailed,
} from "./updatesFakes.ts";

// Restart to update: asking the feed again, and the file read through again.

describe("Restart to update", () => {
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
        // It read the archive through again before asking the feed.
        assert.deepStrictEqual(fake.archivesMeasured, [downloadedFile]);
        assert.deepStrictEqual(fake.archivesRead, [downloadedFile, downloadedFile]);
        // Asking again does not hand it over twice.
        yield* updates.installUpdate;
        yield* settle;
        assert.strictEqual(fake.installs, 1);
      }),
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
        yield* updates.installUpdate;
        yield* settle;
        assert.strictEqual(fake.installs, 0);
        assert.deepStrictEqual(fake.discarded, [downloadedFile]);
        assert.deepStrictEqual(
          [(yield* updates.view).status, (yield* updates.view).newVersion],
          ["downloading", "0.3.0"],
        );
        assert.strictEqual((yield* updates.view).notice, notices.newer("0.3.0"));
        fake.archive = Effect.succeed(archiveOf("0.3.0"));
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
            // The first check, the menu's, and one asked afresh before the download again.
            assert.strictEqual(fake.checks, 3);
          }),
        );
      }
    }),
  );

  it.effect("downloads nothing after a changed file when the feed no longer announces it", () =>
    run((updates, fake) =>
      Effect.gen(function* () {
        yield* passFirstCheck;
        fake.digest = Effect.succeed({ ...digestOf("0.2.0"), sha512: "other" });
        fake.check = Effect.undefined;
        yield* updates.installUpdate;
        yield* settle;
        assert.strictEqual(fake.installs, 0);
        assert.deepStrictEqual(fake.discarded, [downloadedFile]);
        assert.strictEqual(fake.downloads, 1);
        assert.deepStrictEqual(yield* updates.view, {
          _tag: "UpdatesView",
          status: "idle",
          runningVersion,
          newVersion: null,
          notice: notices.changed,
        });
      }),
    ),
  );

  it.effect(
    "shows a check, not a restart, while the feed is asked again after a changed file",
    () =>
      run((updates, fake) =>
        Effect.gen(function* () {
          yield* passFirstCheck;
          fake.digest = Effect.succeed({ ...digestOf("0.2.0"), sha512: "other" });
          const answered = Deferred.makeUnsafe<void>();
          fake.check = Deferred.await(answered).pipe(Effect.as(undefined));
          yield* updates.installUpdate;
          yield* settle;
          assert.deepStrictEqual(fake.discarded, [downloadedFile]);
          assert.deepStrictEqual(yield* updates.view, {
            _tag: "UpdatesView",
            status: "checking",
            runningVersion,
            newVersion: null,
            notice: notices.changed,
          });
          // A check from the menu meanwhile waits for that check's answer.
          const menu = yield* Effect.forkChild(updates.checkFromMenu);
          yield* settle;
          assert.deepStrictEqual(fake.answers, []);
          yield* Deferred.succeed(answered, undefined);
          yield* Fiber.join(menu);
          assert.deepStrictEqual(fake.answers, [{ kind: "up-to-date", runningVersion }]);
          assert.strictEqual((yield* updates.view).status, "idle");
          assert.strictEqual(fake.installs, 0);
        }),
      ),
  );

  // electron-updater hands a file it downloaded this run back while it exists, unread.
  it.effect("stops for the run when the changed file cannot be deleted", () =>
    run((updates, fake) =>
      Effect.gen(function* () {
        yield* passFirstCheck;
        fake.digest = Effect.succeed({ ...digestOf("0.2.0"), sha512: "other" });
        fake.discardDeletes = false;
        fake.restartFromPrompt = true;
        yield* updates.checkFromMenu;
        yield* settle;
        assert.strictEqual(fake.installs, 0);
        assert.deepStrictEqual(fake.discarded, [downloadedFile]);
        assert.deepStrictEqual(fake.told, [notices.installFailed]);
        assert.deepStrictEqual(yield* updates.view, {
          _tag: "UpdatesView",
          status: "stopped",
          runningVersion,
          newVersion: null,
          notice: notices.installFailed,
        });

        const checks = fake.checks;
        yield* passInterval;
        assert.strictEqual(fake.checks, checks);
        assert.strictEqual(fake.downloads, 1);
        assert.strictEqual(fake.archivesRead.length, 2);
      }),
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

  it.effect("deletes the new archive, not the old one again, when a replacement dies", () =>
    run((updates, fake) =>
      Effect.gen(function* () {
        yield* passFirstCheck;
        fake.check = Effect.succeed(releaseOf("0.3.0"));
        // Reading the replacement dies; the archive in hand read through fine.
        fake.download = Effect.sync(() => {
          fake.archive = Effect.die("unexpected");
          return downloadOf("0.3.0");
        });
        yield* updates.installUpdate;
        yield* settle;
        assert.deepStrictEqual(fake.discarded, [downloadedFile, downloadOf("0.3.0").file]);
        assert.strictEqual((yield* updates.view).status, "idle");
        assert.strictEqual(fake.installs, 0);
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
