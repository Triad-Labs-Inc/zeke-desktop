import { assert, describe, it } from "@effect/vitest";
import { Duration, Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { notices, problems, stepTimeouts, Updates } from "../src/main/updates/Updates.ts";
import {
  archiveOf,
  digestOf,
  downloadedFile,
  downloadOf,
  passFirstCheck,
  passInterval,
  releaseOf,
  run,
  runningVersion,
  settle,
  startView,
  summaryOf,
  updaterFailed,
} from "./updatesFakes.ts";

// A withdrawn version, a failed install, and a run that never updates itself.

describe("After a failed install", () => {
  it.effect("stops updating for this run after a failed install, and says so", () =>
    run(
      (updates, fake) =>
        Effect.gen(function* () {
          yield* passFirstCheck;
          yield* updates.installUpdate;
          yield* settle;
          assert.deepStrictEqual(summaryOf(yield* updates.view), {
            status: "stopped",
            newVersion: null,
            notice: notices.installFailed,
            problem: null,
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
          yield* updates.checkNow;
          yield* updates.downloadAvailable;
          yield* updates.setAutomaticDownloads(true);
          yield* settle;

          assert.strictEqual(fake.checks, checks);
          assert.strictEqual(fake.downloads, 1);
          assert.strictEqual(fake.installs, 1);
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

  it.effect(
    "stops for this run when an install dies, since it cannot tell whether it reached Squirrel.Mac",
    () =>
      run((updates, fake) =>
        Effect.gen(function* () {
          yield* passFirstCheck;
          fake.check = Effect.die("unexpected");
          yield* updates.installUpdate;
          yield* settle;
          assert.deepStrictEqual(fake.discarded, [downloadedFile]);
          assert.deepStrictEqual(summaryOf(yield* updates.view), {
            status: "stopped",
            newVersion: null,
            notice: notices.installFailed,
            problem: null,
          });
        }),
      ),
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
          assert.deepStrictEqual(summaryOf(yield* updates.view), {
            status: "idle",
            newVersion: null,
            notice: null,
            problem: null,
          });
          yield* updates.checkNow;
          yield* settle;
          assert.strictEqual((yield* updates.view).status, "idle");
          // The server answered: that counts as a check answered.
          assert.isNotNull((yield* updates.view).lastCheckedAt);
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
              assert.isNull((yield* updates.view).problem);
              fake.withdrawal = Effect.succeed("unknown");
              yield* updates.checkNow;
              yield* settle;
              assert.deepStrictEqual((yield* updates.view).problem, problems.check);
              assert.isNull((yield* updates.view).lastCheckedAt);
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

  it.effect("is dropped, unread, when a check asked for finds the one ready withdrawn", () =>
    run((updates, fake) =>
      Effect.gen(function* () {
        yield* passFirstCheck;
        fake.withdrawal = Effect.succeed("withdrawn");
        yield* updates.checkNow;
        yield* settle;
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
        assert.deepStrictEqual(fake.archivesMeasured, [downloadedFile]);
        assert.deepStrictEqual(summaryOf(yield* updates.view), {
          status: "idle",
          newVersion: null,
          notice: notices.withdrawn,
          problem: null,
        });
      }),
    ),
  );

  it.effect("is dropped at Restart when withdrawn while the archive is read through", () =>
    run((updates, fake) =>
      Effect.gen(function* () {
        yield* passFirstCheck;
        // The marker appears during rule 5's read; the feed and the marker are asked after it.
        fake.digest = Effect.sync(() => {
          fake.withdrawal = Effect.succeed("withdrawn");
          return digestOf("0.2.0");
        });
        yield* updates.installUpdate;
        yield* settle;
        assert.strictEqual(fake.installs, 0);
        assert.deepStrictEqual(fake.withdrawalsAsked, ["0.2.0", "0.2.0"]);
        assert.deepStrictEqual(fake.discarded, [downloadedFile]);
        assert.strictEqual((yield* updates.view).notice, notices.withdrawn);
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
        assert.deepStrictEqual(summaryOf(yield* updates.view), {
          status: "ready",
          newVersion: "0.2.0",
          notice: notices.notConfirmed,
          problem: null,
        });
      }),
    ),
  );
});

describe("Updates in a run that never updates itself", () => {
  it.effect(
    "says updates are not available here, with the version and chip, and does nothing",
    () =>
      Effect.gen(function* () {
        const updates = yield* Updates;
        yield* updates.installUpdate;
        yield* updates.checkNow;
        yield* updates.downloadAvailable;
        yield* updates.setAutomaticDownloads(false);
        assert.deepStrictEqual(yield* updates.view, {
          ...startView,
          status: "unavailable",
          platform: "linux",
          chip: "x64",
        });
      }).pipe(
        Effect.provide(
          Layer.fresh(Updates.inert(runningVersion, { platform: "linux", chip: "x64" })),
        ),
      ),
  );
});
