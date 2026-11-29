import { assert, describe, it } from "@effect/vitest";
import { Deferred, Duration, Effect } from "effect";
import { TestClock } from "effect/testing";
import { notices, progressPublishInterval } from "../src/main/updates/Updates.ts";
import {
  archiveOf,
  automaticDownloadsOff,
  downloadedFile,
  downloadOf,
  type FakeUpdater,
  newerRelease,
  passFirstCheck,
  passInterval,
  releaseOf,
  run,
  settle,
  summaryOf,
  updaterFailed,
} from "./updatesFakes.ts";

// Automatic downloads off, a download asked for, the setting's file and a download's progress.

/** Starts with automatic downloads off, as `updates.json` remembers them. */
const offByFile = (fake: FakeUpdater) => {
  fake.settingsFile = automaticDownloadsOff;
};

describe("With automatic downloads off", () => {
  it.effect("stops at available, downloading nothing, after a check that finds a version", () =>
    run(
      (updates, fake) =>
        Effect.gen(function* () {
          yield* passFirstCheck;
          assert.deepStrictEqual(summaryOf(yield* updates.view), {
            status: "available",
            newVersion: "0.2.0",
            notice: null,
            problem: null,
          });
          assert.isFalse((yield* updates.view).automaticDownloads);
          assert.strictEqual(fake.downloads, 0);
          assert.deepStrictEqual(fake.withdrawalsAsked, ["0.2.0"]);
        }),
      offByFile,
    ),
  );

  it.effect("downloads when asked, after asking the feed and the server afresh", () =>
    run(
      (updates, fake) =>
        Effect.gen(function* () {
          yield* passFirstCheck;
          yield* updates.downloadAvailable;
          // A second ask while the first runs starts nothing more.
          yield* updates.downloadAvailable;
          yield* settle;
          assert.deepStrictEqual(summaryOf(yield* updates.view), {
            status: "ready",
            newVersion: "0.2.0",
            notice: null,
            problem: null,
          });
          assert.strictEqual(fake.checks, 2);
          assert.deepStrictEqual(fake.withdrawalsAsked, ["0.2.0", "0.2.0"]);
          assert.strictEqual(fake.downloads, 1);
          assert.deepStrictEqual(fake.archivesRead, [downloadedFile]);
          assert.strictEqual(fake.installs, 0);
          // Still off: the setting is not changed by one download.
          assert.isFalse((yield* updates.view).automaticDownloads);
        }),
      offByFile,
    ),
  );

  it.effect(
    "downloads nothing when the feed no longer announces a version, or it was withdrawn",
    () =>
      Effect.gen(function* () {
        for (const change of [
          (fake: FakeUpdater) => {
            fake.check = Effect.undefined;
          },
          (fake: FakeUpdater) => {
            fake.withdrawal = Effect.succeed("withdrawn");
          },
        ]) {
          yield* run(
            (updates, fake) =>
              Effect.gen(function* () {
                yield* passFirstCheck;
                change(fake);
                yield* updates.downloadAvailable;
                yield* settle;
                assert.strictEqual((yield* updates.view).status, "idle");
                assert.strictEqual(fake.downloads, 0);
              }),
            offByFile,
          );
        }
      }),
  );

  it.effect("stays available, and says it could not check, when the feed is unreachable", () =>
    run(
      (updates, fake) =>
        Effect.gen(function* () {
          yield* passFirstCheck;
          fake.check = updaterFailed;
          yield* updates.downloadAvailable;
          yield* settle;
          assert.deepStrictEqual(summaryOf(yield* updates.view), {
            status: "available",
            newVersion: "0.2.0",
            notice: null,
            problem: "check",
          });
          assert.strictEqual(fake.downloads, 0);
        }),
      offByFile,
    ),
  );

  it.effect("downloads what the feed announces now when asked, a newer version too", () =>
    run(
      (updates, fake) =>
        Effect.gen(function* () {
          yield* passFirstCheck;
          fake.check = Effect.succeed(releaseOf("0.3.0"));
          fake.download = Effect.succeed(downloadOf("0.3.0"));
          fake.archive = Effect.succeed(archiveOf("0.3.0"));
          yield* updates.downloadAvailable;
          yield* settle;
          assert.deepStrictEqual(
            [(yield* updates.view).status, (yield* updates.view).newVersion],
            ["ready", "0.3.0"],
          );
        }),
      offByFile,
    ),
  );

  it.effect("checks again from available at the next hour, following each answer", () =>
    run(
      (updates, fake) =>
        Effect.gen(function* () {
          yield* passFirstCheck;
          // No answer: still available, and nothing red, since nobody asked.
          fake.check = updaterFailed;
          yield* passInterval;
          assert.deepStrictEqual(summaryOf(yield* updates.view), {
            status: "available",
            newVersion: "0.2.0",
            notice: null,
            problem: null,
          });
          // A newer version: that one is available now.
          fake.check = Effect.succeed(releaseOf("0.3.0"));
          yield* passInterval;
          assert.deepStrictEqual(
            [(yield* updates.view).status, (yield* updates.view).newVersion],
            ["available", "0.3.0"],
          );
          // Nothing newer any more: back to idle.
          fake.check = Effect.undefined;
          yield* passInterval;
          assert.strictEqual((yield* updates.view).status, "idle");
          assert.strictEqual(fake.checks, 4);
          assert.strictEqual(fake.downloads, 0);
        }),
      offByFile,
    ),
  );

  it.effect("checks from available when asked, showing the version while it checks", () =>
    Effect.gen(function* () {
      const answer = yield* Deferred.make<void>();
      yield* run(
        (updates, fake) =>
          Effect.gen(function* () {
            yield* passFirstCheck;
            fake.check = Deferred.await(answer).pipe(Effect.andThen(updaterFailed));
            yield* updates.checkNow;
            yield* settle;
            assert.deepStrictEqual(
              [(yield* updates.view).status, (yield* updates.view).newVersion],
              ["checking", "0.2.0"],
            );
            yield* Deferred.succeed(answer, undefined);
            yield* settle;
            assert.deepStrictEqual(summaryOf(yield* updates.view), {
              status: "available",
              newVersion: "0.2.0",
              notice: null,
              problem: "check",
            });
            assert.strictEqual(fake.downloads, 0);
          }),
        offByFile,
      );
    }),
  );

  it.effect("makes the version found available after a check asked for while one is ready", () =>
    run((updates, fake) =>
      Effect.gen(function* () {
        yield* passFirstCheck;
        yield* updates.setAutomaticDownloads(false);
        fake.check = Effect.succeed(releaseOf("0.3.0"));
        yield* updates.checkNow;
        yield* settle;
        assert.deepStrictEqual(fake.discarded, [downloadedFile]);
        assert.deepStrictEqual(
          [(yield* updates.view).status, (yield* updates.view).newVersion],
          ["available", "0.3.0"],
        );
        assert.strictEqual(fake.downloads, 1);
      }),
    ),
  );

  // The person asked to update: the replacement is what they asked for.
  it.effect("still downloads the newer version found at Restart", () =>
    run((updates, fake) =>
      Effect.gen(function* () {
        yield* passFirstCheck;
        yield* updates.setAutomaticDownloads(false);
        fake.check = Effect.succeed(releaseOf("0.3.0"));
        fake.download = Effect.never;
        yield* updates.installUpdate;
        yield* settle;
        assert.strictEqual(fake.installs, 0);
        assert.deepStrictEqual(summaryOf(yield* updates.view), {
          status: "downloading",
          newVersion: "0.3.0",
          notice: notices.newer("0.3.0"),
          problem: null,
        });
      }),
    ),
  );
});

describe("A failed download with automatic downloads off", () => {
  it.effect("goes back to available with the problem, and Download works again", () =>
    run(
      (updates, fake) =>
        Effect.gen(function* () {
          yield* passFirstCheck;
          fake.download = updaterFailed;
          yield* updates.downloadAvailable;
          yield* settle;
          assert.deepStrictEqual(summaryOf(yield* updates.view), {
            status: "available",
            newVersion: "0.2.0",
            notice: null,
            problem: "download",
          });

          fake.download = Effect.succeed(downloadOf("0.2.0"));
          yield* updates.downloadAvailable;
          yield* settle;
          assert.deepStrictEqual(summaryOf(yield* updates.view), {
            status: "ready",
            newVersion: "0.2.0",
            notice: null,
            problem: null,
          });
          assert.strictEqual(fake.downloads, 2);
          // Each Download asked the feed afresh.
          assert.strictEqual(fake.checks, 3);
        }),
      offByFile,
    ),
  );

  it.effect("goes back to available after an archive that is not the app announced", () =>
    run(
      (updates, fake) =>
        Effect.gen(function* () {
          yield* passFirstCheck;
          fake.archive = Effect.succeed(archiveOf("0.1.0"));
          yield* updates.downloadAvailable;
          yield* settle;
          assert.deepStrictEqual(fake.discarded, [downloadedFile]);
          assert.deepStrictEqual(
            [(yield* updates.view).status, (yield* updates.view).problem],
            ["available", "download"],
          );
        }),
      offByFile,
    ),
  );
});

describe("The automatic downloads setting", () => {
  it.effect("is on by default, and with no file a check downloads at once", () =>
    run((updates, fake) =>
      Effect.gen(function* () {
        assert.isTrue((yield* updates.view).automaticDownloads);
        yield* passFirstCheck;
        assert.strictEqual((yield* updates.view).status, "ready");
        assert.deepStrictEqual(fake.settingsWrites, []);
      }),
    ),
  );

  it.effect("is on when the file cannot be read or is not one Zeke wrote", () =>
    Effect.gen(function* () {
      for (const setUp of [
        (fake: FakeUpdater) => {
          fake.settingsFileReadFails = true;
        },
        (fake: FakeUpdater) => {
          fake.settingsFile = "{not json";
        },
        (fake: FakeUpdater) => {
          fake.settingsFile = JSON.stringify({ version: 2, automaticDownloads: false });
        },
      ]) {
        yield* run(
          (updates) =>
            Effect.gen(function* () {
              assert.isTrue((yield* updates.view).automaticDownloads);
            }),
          setUp,
        );
      }
    }),
  );

  it.effect("is remembered when changed, and tells the window", () =>
    run((updates, fake) =>
      Effect.gen(function* () {
        yield* updates.setAutomaticDownloads(false);
        assert.isFalse((yield* updates.view).automaticDownloads);
        assert.isFalse(fake.views.at(-1)?.automaticDownloads);
        yield* updates.setAutomaticDownloads(true);
        assert.deepStrictEqual(fake.settingsWrites, [
          automaticDownloadsOff,
          JSON.stringify({ version: 1, automaticDownloads: true }),
        ]);
      }),
    ),
  );

  it.effect("downloads the version available when turned on", () =>
    run(
      (updates, fake) =>
        Effect.gen(function* () {
          yield* passFirstCheck;
          assert.strictEqual((yield* updates.view).status, "available");
          yield* updates.setAutomaticDownloads(true);
          yield* settle;
          assert.strictEqual((yield* updates.view).status, "ready");
          assert.strictEqual(fake.checks, 2);
          assert.strictEqual(fake.downloads, 1);
        }),
      offByFile,
    ),
  );

  it.effect("downloads what a check under way finds once turned on meanwhile", () =>
    Effect.gen(function* () {
      const answer = yield* Deferred.make<void>();
      yield* run(
        (updates, fake) =>
          Effect.gen(function* () {
            yield* passFirstCheck;
            yield* updates.setAutomaticDownloads(true);
            yield* settle;
            assert.strictEqual(fake.checks, 1);
            yield* Deferred.succeed(answer, undefined);
            yield* settle;
            assert.strictEqual((yield* updates.view).status, "ready");
            assert.strictEqual(fake.checks, 1);
          }),
        (fake) => {
          offByFile(fake);
          fake.check = Deferred.await(answer).pipe(Effect.as(newerRelease));
        },
      );
    }),
  );

  it.effect("never stops a download under way when turned off", () =>
    Effect.gen(function* () {
      const finished = yield* Deferred.make<void>();
      yield* run(
        (updates, fake) =>
          Effect.gen(function* () {
            yield* passFirstCheck;
            assert.strictEqual((yield* updates.view).status, "downloading");
            yield* updates.setAutomaticDownloads(false);
            yield* Deferred.succeed(finished, undefined);
            yield* settle;
            assert.strictEqual((yield* updates.view).status, "ready");
            assert.strictEqual(fake.downloads, 1);
          }),
        (fake) => {
          fake.download = Deferred.await(finished).pipe(Effect.as(downloadOf("0.2.0")));
        },
      );
    }),
  );
});

describe("A download's progress", () => {
  it.effect("reaches the window at most every half second, then goes once it is done", () =>
    Effect.gen(function* () {
      const finished = yield* Deferred.make<void>();
      yield* run(
        (updates, fake) =>
          Effect.gen(function* () {
            yield* passFirstCheck;
            const before = fake.views.length;
            // Nothing counted yet, and the size not known.
            assert.deepStrictEqual((yield* updates.view).download, {
              receivedBytes: 0,
              totalBytes: null,
            });

            yield* fake.reportProgress({ received: 1_000, total: 98_000_000 });
            yield* fake.reportProgress({ received: 2_000, total: 98_000_000 });
            yield* fake.reportProgress({ received: 62_000_000, total: 98_000_000 });
            // The view has the latest at once; the window hears nothing yet.
            assert.strictEqual((yield* updates.view).download?.receivedBytes, 62_000_000);
            assert.strictEqual(fake.views.length, before);

            yield* TestClock.adjust(progressPublishInterval);
            yield* settle;
            assert.strictEqual(fake.views.length, before + 1);
            assert.deepStrictEqual(fake.views.at(-1)?.download, {
              receivedBytes: 62_000_000,
              totalBytes: 98_000_000,
            });

            // Nothing new: nothing sent.
            yield* TestClock.adjust(Duration.seconds(5));
            yield* settle;
            assert.strictEqual(fake.views.length, before + 1);

            yield* Deferred.succeed(finished, undefined);
            yield* settle;
            assert.strictEqual((yield* updates.view).status, "ready");
            assert.isNull((yield* updates.view).download);
          }),
        (fake) => {
          fake.download = Deferred.await(finished).pipe(Effect.as(downloadOf("0.2.0")));
        },
      );
    }),
  );
});
