import { assert, describe, it } from "@effect/vitest";
import type { StudioRun, TelemetryView } from "@zeke/shared";
import { Deferred, Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { IpcChannel } from "../src/ipc.ts";
import { makeShutdownCoordinator } from "../src/main/studio/ShutdownCoordinator.ts";
import {
  makePostHogTransport,
  type TelemetryFetch,
} from "../src/main/telemetry/postHogTransport.ts";
import { makeStudioRunAnalytics } from "../src/main/telemetry/studioRunEvents.ts";
import {
  Telemetry,
  TelemetryFile,
  TelemetryListener,
  type TelemetrySetup,
  TelemetryTransport,
} from "../src/main/telemetry/Telemetry.ts";
import { makeTelemetryIpcHandlers } from "../src/main/telemetry/telemetryIpc.ts";
import type { CommittedRunEventDetail } from "../src/main/studio/runnerEventCommitter.ts";
import type { SupervisedStudioEvent } from "../src/main/studio/runnerSupervisorTypes.ts";
import { SelectionFileFailed } from "../src/main/workspaces/SelectionFile.ts";
import {
  noTelemetryBuild,
  telemetryBuildSettingsFrom,
  telemetryConnectOrigins,
  telemetryIngestUrlFor,
} from "../src/telemetryBuild.ts";
import { contentSecurityPolicyFor } from "../src/windowContentSecurityPolicy.ts";

const ingestUrl = "https://work.zeke.so/ingest";

const releaseSetup: TelemetrySetup = {
  token: "phc_testproject123",
  ingestUrl,
  appVersion: "1.2.3",
  platform: "desktop-mac",
  environment: "production",
  osVersion: "15.1",
  arch: "arm64",
};

const installId = "0f8fad5b-d9cb-469f-a165-70867728950e";

interface Sent {
  readonly url: string;
  readonly body: Record<string, unknown>;
}

/** `value` as a record, or the test fails. */
const recordOf = (value: unknown): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Expected a record, got ${JSON.stringify(value)}`);
  }
  return Object.fromEntries(Object.entries(value));
};

/** `value` as an array of records, or the test fails. */
const recordsOf = (value: unknown): Array<Record<string, unknown>> => {
  if (!Array.isArray(value)) {
    throw new Error(`Expected an array, got ${JSON.stringify(value)}`);
  }
  return value.map(recordOf);
};

const parsed = (text: string | undefined): Record<string, unknown> => {
  const value: unknown = JSON.parse(text ?? "null");
  return recordOf(value);
};

/**
 * Diagnostics without Electron: an in-memory `telemetry.json`, a listener
 * that records each view, and a transport that records each body (and can
 * be held, to test `flush`).
 */
const makeWorld = (setup: TelemetrySetup, contents?: string) => {
  const file = { contents, failRead: false, failWrite: false, writes: 0, reads: 0 };
  const views: Array<TelemetryView> = [];
  const sent: Array<Sent> = [];
  const hold: { gate: Deferred.Deferred<void> | undefined } = { gate: undefined };
  const layer = Telemetry.layer(setup).pipe(
    Layer.provide([
      Layer.succeed(
        TelemetryFile,
        TelemetryFile.of({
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
        TelemetryListener,
        TelemetryListener.of({ changed: (view) => Effect.sync(() => void views.push(view)) }),
      ),
      Layer.succeed(
        TelemetryTransport,
        TelemetryTransport.of({
          send: (url, body) =>
            Effect.gen(function* () {
              if (hold.gate !== undefined) {
                yield* Deferred.await(hold.gate);
              }
              sent.push({ url, body: parsed(body) });
            }),
        }),
      ),
    ]),
  );
  return { file, views, sent, hold, layer };
};

/** Lets the forked sends run. */
const settle = Effect.gen(function* () {
  const telemetry = yield* Telemetry;
  yield* telemetry.flush("1 second");
});

const viewOf = Effect.gen(function* () {
  return yield* (yield* Telemetry).view;
});

const propertiesOf = (sent: Sent | undefined) => recordOf(sent?.body["properties"]);

describe("Telemetry in a build without a PostHog token", () => {
  it.effect("is unavailable, reads and writes nothing, and sends nothing", () =>
    Effect.gen(function* () {
      const world = makeWorld({ ...releaseSetup, token: "" });
      yield* Effect.gen(function* () {
        const telemetry = yield* Telemetry;
        const view = yield* telemetry.view;
        assert.strictEqual(view.available, false);
        assert.strictEqual(view.enabled, false);
        assert.strictEqual(view.ingestUrl, null);
        yield* telemetry.capture("app_opened", { cold_start: true });
        yield* telemetry.captureException(new Error("boom"), { source: "main" });
        yield* telemetry.setEnabled(true);
        yield* settle;
        assert.strictEqual(yield* telemetry.isEnabled, false);
      }).pipe(Effect.provide(world.layer));
      assert.deepStrictEqual(world.sent, []);
      assert.strictEqual(world.file.reads, 0);
      assert.strictEqual(world.file.writes, 0);
      assert.deepStrictEqual(world.views, []);
    }),
  );

  it.effect("is unavailable without a server to send to", () =>
    Effect.gen(function* () {
      const world = makeWorld({ ...releaseSetup, ingestUrl: undefined });
      const view = yield* viewOf.pipe(Effect.provide(world.layer));
      assert.strictEqual(view.available, false);
    }),
  );
});

describe("Telemetry in a release build", () => {
  it.effect("is on at first, and remembers a new installation id", () =>
    Effect.gen(function* () {
      const world = makeWorld(releaseSetup);
      const view = yield* viewOf.pipe(Effect.provide(world.layer));
      assert.deepStrictEqual(view, {
        _tag: "TelemetryView",
        available: true,
        enabled: true,
        // Masked replay is only ever asked for.
        sessionReplayEnabled: false,
        accountId: null,
        ingestUrl,
        appVersion: "1.2.3",
        notice: null,
      });
      assert.strictEqual(world.file.writes, 1);
      const written = parsed(world.file.contents);
      assert.strictEqual(written["version"], 1);
      assert.strictEqual(written["enabled"], true);
      assert.match(String(written["installId"]), /^[0-9a-f-]{36}$/);
    }),
  );

  it.effect("sends events to the server's /ingest, about the app and never a person", () =>
    Effect.gen(function* () {
      const world = makeWorld(
        releaseSetup,
        JSON.stringify({ version: 1, enabled: true, installId }),
      );
      yield* Effect.gen(function* () {
        const telemetry = yield* Telemetry;
        yield* telemetry.capture("studio_run_failed", {
          harness: "codex",
          failure_kind: "timeout",
          // Not in the event's type: a caller that slipped would still be scrubbed.
          ...({ user_email: "ada@example.com", prompt: "secret plans" } as object),
        });
        yield* settle;
      }).pipe(Effect.provide(world.layer));
      assert.strictEqual(world.sent.length, 1);
      const [sent] = world.sent;
      assert.strictEqual(sent?.url, `${ingestUrl}/i/v0/e/`);
      assert.strictEqual(sent?.body["api_key"], releaseSetup.token);
      assert.strictEqual(sent?.body["event"], "studio_run_failed");
      assert.strictEqual(sent?.body["distinct_id"], installId);
      const properties = propertiesOf(sent);
      assert.strictEqual(properties["harness"], "codex");
      assert.strictEqual(properties["failure_kind"], "timeout");
      assert.strictEqual(properties["$process_person_profile"], false);
      assert.strictEqual(properties["platform"], "desktop-mac");
      assert.strictEqual(properties["app_version"], "1.2.3");
      assert.strictEqual(properties["os_version"], "15.1");
      assert.strictEqual(properties["arch"], "arm64");
      assert.isFalse("user_email" in properties);
      assert.isFalse("prompt" in properties);
    }),
  );

  it.effect("scrubs exceptions: no email, no home folder, no token", () =>
    Effect.gen(function* () {
      const world = makeWorld(
        releaseSetup,
        JSON.stringify({ version: 1, enabled: true, installId }),
      );
      const error = new Error(
        "Could not open /Users/ada/Documents/plans.txt for ada@example.com with token=abcdef1234567890",
      );
      error.stack = [
        "Error: Could not open /Users/ada/Documents/plans.txt",
        "    at readPlans (/Users/ada/Applications/Zeke.app/Contents/Resources/app.asar/out/main/index.js:10:5)",
      ].join("\n");
      yield* Effect.gen(function* () {
        const telemetry = yield* Telemetry;
        yield* telemetry.captureException(error, { source: "main" });
        yield* settle;
      }).pipe(Effect.provide(world.layer));
      const [sent] = world.sent;
      assert.strictEqual(sent?.body["event"], "$exception");
      const properties = propertiesOf(sent);
      assert.strictEqual(properties["$exception_source"], "main");
      assert.strictEqual(properties["$exception_level"], "fatal");
      const list = recordsOf(properties["$exception_list"]);
      const text = JSON.stringify(list);
      assert.notInclude(text, "ada@example.com");
      assert.notInclude(text, "/Users/ada");
      assert.notInclude(text, "abcdef1234567890");
      assert.strictEqual(list[0]?.["type"], "Error");
      const frames = recordsOf(recordOf(list[0]?.["stacktrace"])["frames"]);
      assert.strictEqual(frames[0]?.["function"], "readPlans");
      assert.strictEqual(frames[0]?.["lineno"], 10);
      assert.include(String(frames[0]?.["filename"]), "/Users/[user]/");
    }),
  );

  it.effect("stops sending once turned off, and remembers it for the next run", () =>
    Effect.gen(function* () {
      const world = makeWorld(
        releaseSetup,
        JSON.stringify({ version: 1, enabled: true, installId }),
      );
      yield* Effect.gen(function* () {
        const telemetry = yield* Telemetry;
        yield* telemetry.setEnabled(false);
        yield* telemetry.capture("app_opened", { cold_start: true });
        yield* telemetry.captureException(new Error("boom"), { source: "main" });
        yield* settle;
        assert.strictEqual(yield* telemetry.isEnabled, false);
      }).pipe(Effect.provide(world.layer));
      assert.deepStrictEqual(world.sent, [], "turning off sends nothing, not even that");
      assert.deepStrictEqual(parsed(world.file.contents), {
        version: 1,
        enabled: false,
        installId,
        sessionReplayEnabled: false,
        accountId: null,
        accounts: {},
      });
      assert.strictEqual(world.views.at(-1)?.enabled, false);

      // The next run starts off.
      const next = makeWorld(releaseSetup, world.file.contents);
      yield* Effect.gen(function* () {
        const telemetry = yield* Telemetry;
        assert.strictEqual((yield* telemetry.view).enabled, false);
        yield* telemetry.capture("app_opened", { cold_start: true });
        yield* settle;
      }).pipe(Effect.provide(next.layer));
      assert.deepStrictEqual(next.sent, []);
    }),
  );

  it.effect("resumes once turned back on, and says so once", () =>
    Effect.gen(function* () {
      const world = makeWorld(
        releaseSetup,
        JSON.stringify({ version: 1, enabled: false, installId }),
      );
      yield* Effect.gen(function* () {
        const telemetry = yield* Telemetry;
        yield* telemetry.setEnabled(true);
        yield* telemetry.capture("app_opened", { cold_start: false });
        yield* settle;
      }).pipe(Effect.provide(world.layer));
      assert.deepStrictEqual(
        world.sent.map((sent) => sent.body["event"]),
        ["telemetry_preference_changed", "app_opened"],
      );
      assert.strictEqual(propertiesOf(world.sent[0])["enabled"], true);
      assert.strictEqual(world.views.at(-1)?.enabled, true);
    }),
  );

  it.effect("keeps an undecodable file as it is and stays off for the run", () =>
    Effect.gen(function* () {
      const world = makeWorld(releaseSetup, "{ not json");
      yield* Effect.gen(function* () {
        const telemetry = yield* Telemetry;
        assert.strictEqual((yield* telemetry.view).enabled, false);
        yield* telemetry.capture("app_opened", { cold_start: true });
        yield* settle;
      }).pipe(Effect.provide(world.layer));
      assert.deepStrictEqual(world.sent, []);
      assert.strictEqual(world.file.writes, 0);
      assert.strictEqual(world.file.contents, "{ not json");
    }),
  );

  it.effect("stays off for the run when the file cannot be read, and leaves it alone", () =>
    Effect.gen(function* () {
      const contents = JSON.stringify({ version: 1, enabled: false, installId });
      const world = makeWorld(releaseSetup, contents);
      world.file.failRead = true;
      yield* Effect.gen(function* () {
        const telemetry = yield* Telemetry;
        assert.strictEqual((yield* telemetry.view).enabled, false);
        yield* telemetry.capture("app_opened", { cold_start: true });
        yield* settle;
      }).pipe(Effect.provide(world.layer));
      assert.deepStrictEqual(world.sent, []);
      assert.strictEqual(world.file.writes, 0);
      assert.strictEqual(world.file.contents, contents);
    }),
  );

  it.effect("changes nothing and says nothing when set to what it already is", () =>
    Effect.gen(function* () {
      const world = makeWorld(
        releaseSetup,
        JSON.stringify({ version: 1, enabled: false, installId }),
      );
      yield* Effect.gen(function* () {
        const telemetry = yield* Telemetry;
        yield* telemetry.setEnabled(true);
        yield* telemetry.setEnabled(true);
        yield* telemetry.setEnabled(false);
        yield* telemetry.setEnabled(false);
        yield* settle;
      }).pipe(Effect.provide(world.layer));
      assert.deepStrictEqual(
        world.sent.map((sent) => sent.body["event"]),
        ["telemetry_preference_changed"],
      );
      assert.strictEqual(world.file.writes, 2);
      assert.deepStrictEqual(
        world.views.map((view) => view.enabled),
        [true, false],
      );
    }),
  );

  it.effect(
    "keeps diagnostics off when saving fails, shows a notice, and allows retrying the save",
    () =>
      Effect.gen(function* () {
        const world = makeWorld(
          releaseSetup,
          JSON.stringify({ version: 1, enabled: true, installId }),
        );
        world.file.failWrite = true;
        yield* Effect.gen(function* () {
          const telemetry = yield* Telemetry;
          yield* telemetry.setEnabled(false);
          yield* telemetry.capture("app_opened", { cold_start: true });
          yield* settle;
          const failedView = yield* telemetry.view;
          assert.strictEqual(failedView.enabled, false);
          assert.isNotNull(failedView.notice);
          assert.include(failedView.notice ?? "", "could not save");

          // Retrying the same choice once storage works again saves it and clears the notice.
          world.file.failWrite = false;
          yield* telemetry.setEnabled(false);
          const savedView = yield* telemetry.view;
          assert.strictEqual(savedView.enabled, false);
          assert.isNull(savedView.notice);
        }).pipe(Effect.provide(world.layer));
        assert.deepStrictEqual(world.sent, []);
        assert.deepStrictEqual(parsed(world.file.contents), {
          version: 1,
          enabled: false,
          installId,
          sessionReplayEnabled: false,
          accountId: null,
          accounts: {},
        });
      }),
  );

  it.effect("records replay only when asked, and never with diagnostics off", () =>
    Effect.gen(function* () {
      const world = makeWorld(
        releaseSetup,
        JSON.stringify({ version: 1, enabled: true, installId }),
      );
      yield* Effect.gen(function* () {
        const telemetry = yield* Telemetry;
        assert.isFalse((yield* telemetry.view).sessionReplayEnabled);
        yield* telemetry.setSessionReplayEnabled(true);
        assert.isTrue((yield* telemetry.view).sessionReplayEnabled);
      }).pipe(Effect.provide(world.layer));

      // Remembered for the next run, until diagnostics go off.
      const next = makeWorld(releaseSetup, world.file.contents);
      yield* Effect.gen(function* () {
        const telemetry = yield* Telemetry;
        assert.isTrue((yield* telemetry.view).sessionReplayEnabled);
        yield* telemetry.setEnabled(false);
        assert.isFalse((yield* telemetry.view).sessionReplayEnabled);
        yield* telemetry.setSessionReplayEnabled(true);
        assert.isFalse((yield* telemetry.view).sessionReplayEnabled);
        yield* telemetry.setEnabled(true);
        assert.isFalse((yield* telemetry.view).sessionReplayEnabled);
      }).pipe(Effect.provide(next.layer));
      assert.strictEqual(parsed(next.file.contents)["sessionReplayEnabled"], false);
    }),
  );

  it.effect("sends nothing while an account that opted out is in use", () =>
    Effect.gen(function* () {
      const world = makeWorld(
        releaseSetup,
        JSON.stringify({ version: 1, enabled: true, installId }),
      );
      yield* Effect.gen(function* () {
        const telemetry = yield* Telemetry;
        yield* telemetry.heard("ada", false);
        yield* telemetry.accountActive("ada");
        assert.isFalse(yield* telemetry.isEnabled);
        yield* telemetry.capture("app_opened", { cold_start: true });
        yield* settle;
        assert.deepStrictEqual(world.sent, []);
        // Not a choice about this computer: nobody signed in is on again.
        yield* telemetry.accountActive(null);
        assert.isTrue(yield* telemetry.isEnabled);
      }).pipe(Effect.provide(world.layer));
      // The next run holds it before the server is asked.
      assert.deepStrictEqual(parsed(world.file.contents)["accounts"], {
        ada: { enabled: false, delivered: true },
      });
    }),
  );

  for (const { before, start } of [
    { before: "ada", start: "an account that allowed them" },
    { before: null, start: "nobody signed in" },
  ]) {
    it.effect(`sends nothing for a new account until its choice is known, after ${start}`, () =>
      Effect.gen(function* () {
        for (const allowed of [true, false]) {
          const world = makeWorld(
            releaseSetup,
            JSON.stringify({ version: 1, enabled: true, installId }),
          );
          yield* Effect.gen(function* () {
            const telemetry = yield* Telemetry;
            const sendBoth = Effect.gen(function* () {
              yield* telemetry.capture("studio_run_started", { harness: "codex" });
              yield* telemetry.captureException(new Error("boom"), { source: "main" });
              yield* settle;
            });
            if (before !== null) {
              yield* telemetry.heard(before, true);
            }
            yield* telemetry.accountActive(before);
            yield* sendBoth;
            assert.lengthOf(world.sent, 2);

            yield* telemetry.accountActive("bram");
            const waiting = yield* telemetry.view;
            assert.strictEqual(waiting.accountId, before, "the window sees the mismatch too");
            assert.isFalse(yield* telemetry.isEnabled);
            yield* sendBoth;
            // The answer alone is not enough: it counts once it is settled.
            yield* telemetry.heard("bram", allowed);
            yield* sendBoth;
            assert.lengthOf(world.sent, 2);

            yield* telemetry.accountSettled("bram");
            assert.strictEqual(yield* telemetry.isEnabled, allowed);
            yield* sendBoth;
            assert.lengthOf(world.sent, allowed ? 4 : 2);
          }).pipe(Effect.provide(world.layer));
        }
      }),
    );
  }

  it.effect(
    "takes a choice made while the account's own is not known, and sends from then on",
    () =>
      Effect.gen(function* () {
        const world = makeWorld(
          releaseSetup,
          JSON.stringify({ version: 1, enabled: true, installId }),
        );
        yield* Effect.gen(function* () {
          const telemetry = yield* Telemetry;
          yield* telemetry.accountActive("bram");
          yield* telemetry.setEnabled(true);
          assert.strictEqual((yield* telemetry.view).accountId, "bram");
          yield* settle;
        }).pipe(Effect.provide(world.layer));
        assert.deepStrictEqual(
          world.sent.map((sent) => sent.body["event"]),
          ["telemetry_preference_changed"],
        );
      }),
  );

  it.effect("starts off for an account whose choice was not known when the last run ended", () =>
    Effect.gen(function* () {
      const world = makeWorld(
        releaseSetup,
        JSON.stringify({ version: 1, enabled: true, installId }),
      );
      yield* Effect.gen(function* () {
        const telemetry = yield* Telemetry;
        yield* telemetry.heard("ada", true);
        yield* telemetry.accountActive("ada");
        yield* telemetry.accountActive("bram");
      }).pipe(Effect.provide(world.layer));
      const next = makeWorld(releaseSetup, world.file.contents);
      yield* Effect.gen(function* () {
        const telemetry = yield* Telemetry;
        yield* telemetry.captureException(new Error("boom"), { source: "main-startup" });
        yield* settle;
      }).pipe(Effect.provide(next.layer));
      assert.deepStrictEqual(next.sent, []);
    }),
  );

  it.effect("says nothing when only what it learned cannot be saved", () =>
    Effect.gen(function* () {
      const world = makeWorld(
        releaseSetup,
        JSON.stringify({ version: 1, enabled: true, installId }),
      );
      yield* Effect.gen(function* () {
        const telemetry = yield* Telemetry;
        world.file.failWrite = true;
        yield* telemetry.heard("ada", true);
        yield* telemetry.accountActive("ada");
        assert.isNull((yield* telemetry.view).notice);
        // The person's own choice does say so, until any write works.
        yield* telemetry.setEnabled(false);
        assert.include((yield* telemetry.view).notice ?? "", "Diagnostics are off");
        world.file.failWrite = false;
        yield* telemetry.heard("bram", true);
        assert.isNull((yield* telemetry.view).notice);
      }).pipe(Effect.provide(world.layer));
      assert.isFalse(parsed(world.file.contents)["enabled"]);
    }),
  );

  it.effect("says when the session replay choice could not be saved, and saves it again", () =>
    Effect.gen(function* () {
      const world = makeWorld(
        releaseSetup,
        JSON.stringify({ version: 1, enabled: true, installId }),
      );
      yield* Effect.gen(function* () {
        const telemetry = yield* Telemetry;
        for (const retry of [telemetry.setSessionReplayEnabled(true), telemetry.retrySave]) {
          world.file.failWrite = true;
          yield* telemetry.setSessionReplayEnabled(false);
          yield* telemetry.setSessionReplayEnabled(true);
          const failed = yield* telemetry.view;
          assert.isTrue(failed.sessionReplayEnabled);
          assert.include(failed.notice ?? "", "session replay");
          yield* retry;
          assert.isNotNull((yield* telemetry.view).notice, "still not saved");
          world.file.failWrite = false;
          yield* retry;
          assert.isNull((yield* telemetry.view).notice);
          assert.isTrue(parsed(world.file.contents)["sessionReplayEnabled"]);
        }
      }).pipe(Effect.provide(world.layer));
      assert.deepStrictEqual(world.sent, [], "a retry is not a new choice");
    }),
  );

  it.effect("takes replay back when the account changes or opted out elsewhere", () =>
    Effect.gen(function* () {
      const world = makeWorld(
        releaseSetup,
        JSON.stringify({ version: 1, enabled: true, installId }),
      );
      yield* Effect.gen(function* () {
        const telemetry = yield* Telemetry;
        const recordsReplay = Effect.map(telemetry.view, (view) => view.sessionReplayEnabled);
        yield* telemetry.heard("ada", true);
        yield* telemetry.heard("bram", true);
        for (const next of ["bram", "never-heard-of", null]) {
          yield* telemetry.accountActive("ada");
          yield* telemetry.setSessionReplayEnabled(true);
          yield* telemetry.accountActive("ada");
          assert.isTrue(yield* recordsReplay, "the same account again changes nothing");
          yield* telemetry.accountActive(next);
          assert.isFalse(yield* recordsReplay);
          yield* telemetry.accountActive("ada");
          assert.isFalse(yield* recordsReplay, "it does not come back with her");
        }

        yield* telemetry.setSessionReplayEnabled(true);
        yield* telemetry.heard("bram", false);
        assert.isTrue(yield* recordsReplay, "another account's opt-out is not hers");
        yield* telemetry.heard("ada", false);
        yield* telemetry.heard("ada", true);
        const back = yield* telemetry.view;
        assert.isTrue(back.enabled);
        assert.isFalse(back.sessionReplayEnabled);
      }).pipe(Effect.provide(world.layer));
      assert.isFalse(parsed(world.file.contents)["sessionReplayEnabled"]);
    }),
  );

  it.effect("forgets the choice of an account that signed out, once the server has it", () =>
    Effect.gen(function* () {
      const world = makeWorld(
        releaseSetup,
        JSON.stringify({ version: 1, enabled: true, installId }),
      );
      const kept = () => parsed(world.file.contents)["accounts"];
      yield* Effect.gen(function* () {
        const telemetry = yield* Telemetry;
        yield* telemetry.accountsSignedIn(["ada", "bram"]);
        yield* telemetry.heard("bram", true);
        yield* telemetry.accountActive("ada");
        yield* telemetry.setEnabled(false);
        yield* telemetry.accountActive(null);
        yield* telemetry.accountsSignedIn([]);
        // Signed out while the opt-out was on its way: kept until the server has it.
        assert.deepStrictEqual(kept(), { ada: { enabled: false, delivered: false } });
        yield* telemetry.heard("ada", false, false);
        assert.deepStrictEqual(kept(), {});
        // An answer to a read that arrives after the sign-out leaves nothing either.
        yield* telemetry.heard("bram", true);
        assert.deepStrictEqual(kept(), {});
      }).pipe(Effect.provide(world.layer));
    }),
  );

  it.effect("ignores an answer for an account no longer in use", () =>
    Effect.gen(function* () {
      const world = makeWorld(
        releaseSetup,
        JSON.stringify({ version: 1, enabled: true, installId }),
      );
      yield* Effect.gen(function* () {
        const telemetry = yield* Telemetry;
        yield* telemetry.accountActive("ada");
        yield* telemetry.accountActive("bram");
        yield* telemetry.accountSettled("ada");
        assert.isNull((yield* telemetry.view).accountId);
        yield* telemetry.accountSettled("bram");
        assert.strictEqual((yield* telemetry.view).accountId, "bram");
        assert.isFalse(yield* telemetry.isEnabled, "nothing known of him counts as off");
      }).pipe(Effect.provide(world.layer));
    }),
  );

  it.effect("names each frame's uploaded source map, when the release injected them", () =>
    Effect.gen(function* () {
      const world = makeWorld(
        releaseSetup,
        JSON.stringify({ version: 1, enabled: true, installId }),
      );
      const file = "/Applications/Zeke.app/Contents/Resources/app.asar/out/main/index.js";
      const other = "/Applications/Zeke.app/Contents/Resources/app.asar/out/main/runner.js";
      // What `posthog-cli sourcemap inject` adds to each built file records.
      Reflect.set(globalThis, "_posthogChunkIds", {
        [`Error\n    at ${file}:1:42\n    at Module._compile (node:internal/modules/cjs/loader:1:1)`]:
          "chunk-main",
      });
      const error = new Error("boom");
      error.stack = [
        "Error: boom",
        `    at readPlans (${file}:10:5)`,
        `    at runPlans (${other}:3:7)`,
      ].join("\n");
      try {
        yield* Effect.gen(function* () {
          const telemetry = yield* Telemetry;
          yield* telemetry.captureException(error, { source: "main" });
          yield* settle;
        }).pipe(Effect.provide(world.layer));
      } finally {
        Reflect.deleteProperty(globalThis, "_posthogChunkIds");
      }
      const list = recordsOf(propertiesOf(world.sent[0])["$exception_list"]);
      const frames = recordsOf(recordOf(list[0]?.["stacktrace"])["frames"]);
      const frameOf = (name: string) => frames.find((frame) => frame["function"] === name) ?? {};
      assert.strictEqual(frameOf("readPlans")["chunk_id"], "chunk-main");
      assert.isFalse("chunk_id" in frameOf("runPlans"));
    }),
  );

  it.effect("waits for sends in flight only as long as flush's bound", () =>
    Effect.gen(function* () {
      const world = makeWorld(
        releaseSetup,
        JSON.stringify({ version: 1, enabled: true, installId }),
      );
      world.hold.gate = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const telemetry = yield* Telemetry;
        yield* telemetry.capture("app_opened", { cold_start: true });
        const flushing = yield* Effect.forkChild(telemetry.flush("1500 millis"));
        yield* TestClock.adjust("1 second");
        assert.isUndefined(flushing.pollUnsafe());
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(flushing);
        assert.deepStrictEqual(world.sent, [], "a stuck send never holds the quit");
      }).pipe(Effect.provide(world.layer));
    }),
  );

  it.effect("answers the window's calls, and ignores a malformed one", () =>
    Effect.gen(function* () {
      const world = makeWorld(
        releaseSetup,
        JSON.stringify({ version: 1, enabled: true, installId }),
      );
      yield* Effect.gen(function* () {
        const handlers = yield* makeTelemetryIpcHandlers;
        const first = yield* handlers[IpcChannel.getTelemetry](undefined);
        assert.strictEqual(first.enabled, true);
        const off = yield* handlers[IpcChannel.setTelemetryEnabled]({ on: false });
        assert.strictEqual(off.enabled, false);
        for (const input of [undefined, "off", { on: "false" }, { enabled: true }]) {
          const unchanged = yield* handlers[IpcChannel.setTelemetryEnabled](input);
          assert.strictEqual(unchanged.enabled, false);
        }
        yield* handlers[IpcChannel.setTelemetryEnabled]({ on: true });
        const replay = yield* handlers[IpcChannel.setSessionReplayEnabled]({ on: true });
        assert.strictEqual(replay.sessionReplayEnabled, true);
        const same = yield* handlers[IpcChannel.setSessionReplayEnabled]("off");
        assert.strictEqual(same.sessionReplayEnabled, true);
      }).pipe(Effect.provide(world.layer));
      assert.strictEqual(world.file.writes, 3);
    }),
  );
});

const refusingFetch: TelemetryFetch = () => Promise.resolve(new Response(null, { status: 302 }));
const unreachableFetch: TelemetryFetch = () => Promise.reject(new TypeError("fetch failed"));

describe("PostHog's transport", () => {
  it.effect("posts JSON, follows no redirect, and never fails", () =>
    Effect.gen(function* () {
      const calls: Array<{ input: string; init: RequestInit }> = [];
      const ok: TelemetryFetch = (input, init) => {
        calls.push({ input, init });
        return Promise.resolve(new Response(null, { status: 200 }));
      };
      yield* makePostHogTransport(ok).send(`${ingestUrl}/i/v0/e/`, "{}");
      assert.strictEqual(calls[0]?.input, `${ingestUrl}/i/v0/e/`);
      assert.strictEqual(calls[0]?.init.method, "POST");
      assert.strictEqual(calls[0]?.init.redirect, "manual");
      assert.strictEqual(calls[0]?.init.body, "{}");

      yield* makePostHogTransport(refusingFetch).send(ingestUrl, "{}");
      yield* makePostHogTransport(unreachableFetch).send(ingestUrl, "{}");
    }),
  );
});

describe("The build's telemetry settings", () => {
  it("are off without a token", () => {
    assert.deepStrictEqual(telemetryBuildSettingsFrom({}), noTelemetryBuild);
    assert.deepStrictEqual(
      telemetryBuildSettingsFrom({ ZEKE_POSTHOG_TOKEN: "  " }),
      noTelemetryBuild,
    );
  });

  it("take a project token, and refuse a secret key", () => {
    assert.deepStrictEqual(telemetryBuildSettingsFrom({ ZEKE_POSTHOG_TOKEN: "phc_abc12345" }), {
      token: "phc_abc12345",
      ingestUrl: "",
    });
    assert.throws(() => telemetryBuildSettingsFrom({ ZEKE_POSTHOG_TOKEN: "phs_secret12345" }));
    assert.throws(() => telemetryBuildSettingsFrom({ ZEKE_POSTHOG_TOKEN: "phx_personal12345" }));
    assert.throws(() => telemetryBuildSettingsFrom({ ZEKE_POSTHOG_TOKEN: "not-a-token" }));
  });

  it("take an ingest override only as a plain https URL", () => {
    assert.strictEqual(
      telemetryBuildSettingsFrom({
        ZEKE_POSTHOG_TOKEN: "phc_abc12345",
        ZEKE_POSTHOG_INGEST_URL: "https://example.trycloudflare.com/ingest/",
      }).ingestUrl,
      "https://example.trycloudflare.com/ingest",
    );
    for (const bad of [
      "http://example.com/ingest",
      "https://user:pw@example.com/ingest",
      "https://example.com/ingest?x=1",
      "nope",
    ]) {
      assert.throws(() =>
        telemetryBuildSettingsFrom({
          ZEKE_POSTHOG_TOKEN: "phc_abc12345",
          ZEKE_POSTHOG_INGEST_URL: bad,
        }),
      );
    }
  });

  it("send an installed build only to the production server", () => {
    const settings = { token: "phc_abc12345", ingestUrl: "https://example.com/ingest" };
    assert.strictEqual(
      telemetryIngestUrlFor(settings, { installed: true, serverAddress: "http://localhost:1337" }),
      "https://work.zeke.so/ingest",
    );
    assert.strictEqual(
      telemetryIngestUrlFor(settings, { installed: false, serverAddress: "http://localhost:1337" }),
      "https://example.com/ingest",
    );
    assert.strictEqual(
      telemetryIngestUrlFor(
        { ...settings, ingestUrl: "" },
        { installed: false, serverAddress: "http://localhost:1337" },
      ),
      "http://localhost:1337/ingest",
    );
    assert.isUndefined(
      telemetryIngestUrlFor(noTelemetryBuild, { installed: true, serverAddress: undefined }),
    );
  });
});

describe("The window's Content Security Policy", () => {
  const base =
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: zeke-file:; media-src blob: zeke-file:; worker-src blob:";

  it("stays exactly as it was in a build without telemetry", () => {
    assert.strictEqual(contentSecurityPolicyFor(noTelemetryBuild), base);
    assert.deepStrictEqual(telemetryConnectOrigins(noTelemetryBuild), []);
  });

  it("lets a build with telemetry connect to the server, and never load scripts from it", () => {
    const policy = contentSecurityPolicyFor({ token: "phc_abc12345", ingestUrl: "" });
    assert.strictEqual(policy, `${base}; connect-src 'self' https://work.zeke.so`);
    assert.include(policy, "script-src 'self';");
    assert.strictEqual(
      contentSecurityPolicyFor({
        token: "phc_abc12345",
        ingestUrl: "https://example.trycloudflare.com/ingest",
      }),
      `${base}; connect-src 'self' https://work.zeke.so https://example.trycloudflare.com`,
    );
  });
});

const run = (overrides: Partial<StudioRun>): StudioRun => ({
  runId: "run-1",
  chatId: "chat-1",
  userMessageId: "message-1",
  assistantMessageId: null,
  clientRequestId: "request-1",
  requestHash: "hash-1",
  target: {
    providerInstanceId: "provider-1",
    provider: "claude-code",
    model: "model-1",
    options: { permissionMode: "supervised" },
  },
  origin: "studio",
  parentRunId: null,
  recoveryOfRunId: null,
  providerSessionId: null,
  status: "running",
  plan: null,
  errorCode: null,
  errorMessage: "/Users/ada/secret prompt text",
  createdAt: "2026-01-01T00:00:00.000Z",
  startedAt: "2026-01-01T00:00:01.000Z",
  finishedAt: null,
  suspendedAt: null,
  ...overrides,
});

const committed = (detail: CommittedRunEventDetail): SupervisedStudioEvent => ({
  kind: "committed",
  scope: { accountId: "a", workspaceId: "w" },
  chatId: "chat-1",
  runId: "run-1",
  detail,
});

const finished = (finishedRun: StudioRun): CommittedRunEventDetail => ({
  kind: "run_finished",
  run: finishedRun,
  assistantMessage: null,
  settledApprovals: [],
  returnedThreadMessages: [],
  questionsForPerson: [],
  reopenedQuestions: [],
  reports: [],
});

describe("Studio's run analytics", () => {
  it("say a run started once, and how it ended, with no prompt or message", () => {
    const analytics = makeStudioRunAnalytics();
    assert.deepStrictEqual(analytics(committed({ kind: "run_updated", run: run({}) })), {
      event: "studio_run_started",
      properties: { harness: "claude-code" },
    });
    assert.isNull(analytics(committed({ kind: "run_updated", run: run({}) })));
    assert.isNull(
      analytics(
        committed({
          kind: "text_delta",
          messageId: "message-2",
          delta: "hello",
          createdAt: "2026-01-01T00:00:02.000Z",
        }),
      ),
    );
    assert.deepStrictEqual(
      analytics(
        committed(finished(run({ status: "completed", finishedAt: "2026-01-01T00:00:03.500Z" }))),
      ),
      { event: "studio_run_completed", properties: { harness: "claude-code", duration_ms: 2_500 } },
    );
    const failed = analytics(
      committed(
        finished(
          run({
            status: "failed",
            errorCode: "Something with /Users/ada in it",
            finishedAt: "2026-01-01T00:00:02.000Z",
          }),
        ),
      ),
    );
    assert.deepStrictEqual(failed, {
      event: "studio_run_failed",
      properties: { harness: "claude-code", duration_ms: 1_000, failure_kind: "failed" },
    });
    assert.deepStrictEqual(
      analytics(committed(finished(run({ status: "failed", errorCode: "codex_timeout" }))))
        ?.properties,
      { harness: "claude-code", failure_kind: "codex_timeout" },
    );
    assert.isNull(analytics(committed(finished(run({ status: "cancelled" })))));
  });
});

describe("The quit's shutdown barrier", () => {
  it("sends the diagnostics in flight before the app quits", async () => {
    const order: Array<string> = [];
    const coordinator = makeShutdownCoordinator({
      getActiveRunCount: () => 0,
      needsDocSave: () => false,
      confirmActiveRuns: () => Promise.resolve(true),
      saveDocSync: () => Promise.resolve(),
      shutdownRunner: () => Promise.resolve(),
      flushTelemetry: () => {
        order.push("flush");
        return Promise.resolve();
      },
      checkpointStudio: () => Promise.resolve(),
      quit: () => order.push("quit"),
      onQuittingChanged: () => {},
      withinMillis: 1_000,
    });
    coordinator.onBeforeQuit({ preventDefault: () => {} });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepStrictEqual(order, ["flush", "quit"]);
  });
});
