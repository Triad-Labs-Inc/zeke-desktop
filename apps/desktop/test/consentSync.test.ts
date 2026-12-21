import { assert, describe, it } from "@effect/vitest";
import {
  analyticsPreferencePath,
  SaveAnalyticsPreferenceRequest,
  type TelemetryView,
} from "@zeke/shared";
import { Effect, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { ServerApi } from "../src/main/ServerApi.ts";
import { followAnalyticsConsent } from "../src/main/telemetry/consentSync.ts";
import {
  Telemetry,
  TelemetryFile,
  TelemetryListener,
  TelemetryTransport,
} from "../src/main/telemetry/Telemetry.ts";
import { Accounts } from "../src/main/accounts/Accounts.ts";
import { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import {
  ada,
  grace,
  holdRequests,
  json,
  makeWorld,
  requestUrl,
  scheme,
  sealForTest,
  serverAddress,
  settle,
  type TestUser,
} from "./accountsFakes.ts";
import { makeWorkspacesWorld, waitForWorkspaces, workspacesLayer } from "./workspacesFakes.ts";

const decodeSave = Schema.decodeUnknownSync(Schema.fromJsonString(SaveAnalyticsPreferenceRequest));

const installId = "0f8fad5b-d9cb-469f-a165-70867728950e";

/** `people` signed in on this computer, the first on screen, and `telemetry.json` as `file` holds it. */
const consentWorld = (
  people: ReadonlyArray<TestUser>,
  file: { contents: string | undefined } = { contents: undefined },
) => {
  const world = makeWorld();
  const tokens = people.map((person) => world.server.addSession(person));
  world.file.contents = JSON.stringify({
    version: 1,
    accounts: people.map((person, index) => ({
      ...person,
      encryptedToken: sealForTest(tokens[index] ?? ""),
    })),
  });
  const workspaceIds = people.map((person) =>
    world.server.addWorkspace(`${person.name}'s`, [[person, "owner"]]),
  );
  /** Each account's choice on the server, by user id: on when missing. */
  const choices = new Map<string, boolean>();
  const calls: Array<string> = [];
  /** `downFor`: the calls of that one account fail. */
  const control = { down: false, downFor: undefined as TestUser | undefined };
  const isDown = (user: TestUser) => control.down || control.downFor?.id === user.id;
  const answering = world.server.answer;
  world.server.answer = async (input, init) => {
    if (requestUrl(input).pathname !== analyticsPreferencePath) {
      return answering(input, init);
    }
    const bearer = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "") ?? "";
    const user = world.server.sessions.get(bearer);
    if (user === undefined) {
      return json(401, { _tag: "NotSignedIn", message: "Sign in." });
    }
    if (init?.method === "PUT") {
      const { enabled } = decodeSave(init.body);
      calls.push(`put ${user.name} ${enabled}`);
      if (isDown(user)) throw new TypeError("fetch failed");
      choices.set(user.id, enabled);
    } else {
      calls.push(`get ${user.name}`);
      if (isDown(user)) throw new TypeError("fetch failed");
    }
    return json(200, { _tag: "AnalyticsPreference", enabled: choices.get(user.id) ?? true });
  };
  const listener = { changed: (_view: TelemetryView): void => undefined };
  const telemetry = Telemetry.layer({
    token: "phc_testproject123",
    ingestUrl: "https://work.zeke.so/ingest",
    appVersion: "1.2.3",
    platform: "desktop-mac",
    environment: "production",
    osVersion: "15.1",
    arch: "arm64",
  }).pipe(
    Layer.provide([
      Layer.succeed(
        TelemetryFile,
        TelemetryFile.of({
          read: Effect.sync(() => file.contents),
          write: (text) =>
            Effect.sync(() => {
              file.contents = text;
            }),
        }),
      ),
      Layer.succeed(
        TelemetryListener,
        TelemetryListener.of({ changed: (view) => Effect.sync(() => listener.changed(view)) }),
      ),
      Layer.succeed(TelemetryTransport, TelemetryTransport.of({ send: () => Effect.void })),
    ]),
  );
  const layer = Layer.effectDiscard(followAnalyticsConsent).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        telemetry,
        ServerApi.layer({ serverAddress, scheme, fetch: world.server.fetch }),
        workspacesLayer(world, makeWorkspacesWorld()),
      ),
    ),
  );
  return { world, layer, file, choices, calls, control, listener, workspaceIds };
};

const viewOf = Effect.flatMap(Telemetry, (telemetry) => telemetry.view);

/** Waits until `done` holds, letting background work run. */
const until = (what: string, done: Effect.Effect<boolean, never, Telemetry>) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (yield* done) return undefined;
      yield* settle;
    }
    return yield* Effect.die(new Error(`Never happened: ${what}`));
  });

const speaksFor = (person: TestUser, enabled: boolean) =>
  until(
    `diagnostics ${enabled ? "on" : "off"} for ${person.name}`,
    Effect.map(viewOf, (view) => view.accountId === person.id && view.enabled === enabled),
  );

const callsReach = (calls: ReadonlyArray<string>, count: number) =>
  until(
    `${count} calls`,
    Effect.sync(() => calls.length >= count),
  );

/** Ada opts out while her calls fail, then Grace is on screen with diagnostics on. */
const adaOptsOutThenGrace = (run: ReturnType<typeof consentWorld>) =>
  Effect.gen(function* () {
    const telemetry = yield* Telemetry;
    yield* speaksFor(ada, true);
    yield* waitForWorkspaces((view) =>
      view.accounts.every((account) => account.status === "loaded"),
    );
    run.control.downFor = ada;
    yield* telemetry.setEnabled(false);
    yield* callsReach(run.calls, 2);
    yield* (yield* Workspaces).select(grace.id, run.workspaceIds[1] ?? "");
    yield* speaksFor(grace, false);
    // The computer was off, so she is too until she says otherwise.
    yield* telemetry.setEnabled(true);
    yield* speaksFor(grace, true);
  });

const putsOf = (calls: ReadonlyArray<string>, person: TestUser) =>
  calls.filter((call) => call.startsWith(`put ${person.name}`));

describe("The diagnostics choice and the server's", () => {
  it.effect("says nothing about an account until the server answered", () =>
    Effect.gen(function* () {
      const run = consentWorld([ada]);
      const held = holdRequests(run.world, analyticsPreferencePath);
      yield* Effect.gen(function* () {
        yield* until(
          "the read",
          Effect.sync(() => held.held() === 1),
        );
        assert.isNull((yield* viewOf).accountId);
        held.release();
        yield* speaksFor(ada, true);
        yield* settle;
        assert.deepStrictEqual(run.calls, ["get Ada"], "read once for the session");
      }).pipe(Effect.provide(run.layer));
    }),
  );

  it.effect("follows an opt-out made on another device, for that account alone", () =>
    Effect.gen(function* () {
      const run = consentWorld([ada, grace]);
      run.choices.set(ada.id, false);
      yield* Effect.gen(function* () {
        yield* speaksFor(ada, false);
        const workspaces = yield* Workspaces;
        yield* waitForWorkspaces((view) =>
          view.accounts.every((account) => account.status === "loaded"),
        );
        yield* workspaces.select(grace.id, run.workspaceIds[1] ?? "");
        yield* speaksFor(grace, true);
        yield* workspaces.select(ada.id, run.workspaceIds[0] ?? "");
        yield* speaksFor(ada, false);
      }).pipe(Effect.provide(run.layer));
    }),
  );

  it.effect("holds an opt-out made offline over the server's old answer, and sends it later", () =>
    Effect.gen(function* () {
      const file: { contents: string | undefined } = { contents: undefined };
      const run = consentWorld([ada], file);
      yield* Effect.gen(function* () {
        yield* speaksFor(ada, true);
        run.control.down = true;
        yield* (yield* Telemetry).setEnabled(false);
        assert.isFalse((yield* viewOf).enabled);
        yield* callsReach(run.calls, 2);
      }).pipe(Effect.provide(run.layer));

      // The next run, still offline at first, while the server still says yes.
      const next = consentWorld([ada], file);
      next.control.down = true;
      yield* Effect.gen(function* () {
        assert.isFalse((yield* viewOf).enabled);
        yield* callsReach(next.calls, 1);
        yield* settle;
        assert.isFalse((yield* viewOf).enabled);
        next.control.down = false;
        // Longer than the first two pauses: the session's confirmation may have spent one.
        yield* TestClock.adjust("30 seconds");
        yield* until(
          "the opt-out on the server",
          Effect.sync(() => next.choices.get(ada.id) === false),
        );
        assert.isFalse((yield* viewOf).enabled);
        assert.deepStrictEqual([...new Set(next.calls)], ["put Ada false"]);
      }).pipe(Effect.provide(next.layer));
    }),
  );

  it.effect("stays off when the server cannot say, until it can", () =>
    Effect.gen(function* () {
      const run = consentWorld([ada]);
      run.control.down = true;
      yield* Effect.gen(function* () {
        yield* speaksFor(ada, false);
        run.control.down = false;
        yield* TestClock.adjust("30 seconds");
        yield* speaksFor(ada, true);
      }).pipe(Effect.provide(run.layer));
    }),
  );

  it.effect("opts an account out on the server when it signs in on a computer that is off", () =>
    Effect.gen(function* () {
      const run = consentWorld([ada], {
        contents: JSON.stringify({ version: 1, enabled: false, installId }),
      });
      yield* Effect.gen(function* () {
        yield* speaksFor(ada, false);
        yield* until(
          "the opt-out on the server",
          Effect.sync(() => run.choices.get(ada.id) === false),
        );
        yield* (yield* Telemetry).setEnabled(true);
        yield* until(
          "the opt-in on the server",
          Effect.sync(() => run.choices.get(ada.id) === true),
        );
        yield* settle;
        assert.deepStrictEqual(run.calls, ["put Ada false", "put Ada true"]);
      }).pipe(Effect.provide(run.layer));
    }),
  );

  it.effect("tells the server nothing when this computer's own file cannot be read", () =>
    Effect.gen(function* () {
      const run = consentWorld([ada], { contents: "{ not json" });
      yield* Effect.gen(function* () {
        yield* speaksFor(ada, false);
        yield* waitForWorkspaces((view) => view.accounts[0]?.status === "loaded");
        yield* settle;
        assert.deepStrictEqual(run.calls, []);
        assert.strictEqual(run.file.contents, "{ not json");
      }).pipe(Effect.provide(run.layer));
    }),
  );

  it.effect("gives a choice made before the server answered to the account in use", () =>
    Effect.gen(function* () {
      const run = consentWorld([ada, grace]);
      yield* Effect.gen(function* () {
        const telemetry = yield* Telemetry;
        yield* speaksFor(ada, true);
        yield* waitForWorkspaces((view) => view.accounts[0]?.status === "loaded");
        const held = holdRequests(run.world, analyticsPreferencePath, { count: 1 });
        yield* (yield* Workspaces).select(grace.id, run.workspaceIds[1] ?? "");
        yield* until(
          "Grace's read",
          Effect.sync(() => held.held() === 1),
        );
        // Hers is not known yet, so the view still speaks for Ada.
        assert.strictEqual((yield* viewOf).accountId, ada.id);
        yield* telemetry.setSessionReplayEnabled(true);
        assert.isFalse((yield* viewOf).sessionReplayEnabled);
        yield* telemetry.setEnabled(false);
        const chosen = yield* viewOf;
        assert.strictEqual(chosen.accountId, grace.id);
        assert.isFalse(chosen.enabled);
        // The server's older yes never undoes it.
        held.release();
        yield* until(
          "the opt-out on the server",
          Effect.sync(() => run.choices.get(grace.id) === false),
        );
        yield* settle;
        assert.isFalse((yield* viewOf).enabled);
        assert.isFalse(run.choices.has(ada.id), "Ada chose nothing");
      }).pipe(Effect.provide(run.layer));
    }),
  );

  it.effect("never goes back to an account left while the server was asked about it", () =>
    Effect.gen(function* () {
      const run = consentWorld([ada, grace]);
      const held = holdRequests(run.world, analyticsPreferencePath, { count: 1 });
      yield* Effect.gen(function* () {
        const telemetry = yield* Telemetry;
        yield* until(
          "Ada's read",
          Effect.sync(() => held.held() === 1),
        );
        yield* waitForWorkspaces((view) => view.accounts[0]?.status === "loaded");
        yield* (yield* Workspaces).select(grace.id, run.workspaceIds[1] ?? "");
        const spokenFor: Array<string | null> = [];
        run.listener.changed = (view) => void spokenFor.push(view.accountId);
        held.release();
        yield* speaksFor(grace, true);
        assert.notInclude(spokenFor, ada.id);
        yield* telemetry.setEnabled(false);
        yield* until(
          "the opt-out on the server",
          Effect.sync(() => run.choices.get(grace.id) === false),
        );
        assert.isFalse(run.choices.has(ada.id));
      }).pipe(Effect.provide(run.layer));
    }),
  );

  it.effect("gives a choice to the new account while the last one's read is still out", () =>
    Effect.gen(function* () {
      const run = consentWorld([ada, grace]);
      const held = holdRequests(run.world, analyticsPreferencePath, { count: 1 });
      yield* Effect.gen(function* () {
        yield* until(
          "Ada's read",
          Effect.sync(() => held.held() === 1),
        );
        yield* waitForWorkspaces((view) => view.accounts[0]?.status === "loaded");
        yield* (yield* Workspaces).select(grace.id, run.workspaceIds[1] ?? "");
        yield* (yield* Telemetry).setEnabled(false);
        assert.strictEqual((yield* viewOf).accountId, grace.id);
        held.release();
        yield* until(
          "the opt-out on the server",
          Effect.sync(() => run.choices.get(grace.id) === false),
        );
        yield* settle;
        assert.isFalse((yield* viewOf).enabled);
        assert.isFalse(run.choices.has(ada.id));
      }).pipe(Effect.provide(run.layer));
    }),
  );

  it.effect("sends nothing for an account that opted out elsewhere while signed out here", () =>
    Effect.gen(function* () {
      const run = consentWorld([ada]);
      yield* Effect.gen(function* () {
        yield* speaksFor(ada, true);
        yield* (yield* Telemetry).setSessionReplayEnabled(true);
        yield* (yield* Accounts).signOut(ada.id);
        yield* until(
          "nobody signed in",
          Effect.map(viewOf, (view) => view.accountId === null),
        );
        assert.isFalse((yield* viewOf).sessionReplayEnabled);
      }).pipe(Effect.provide(run.layer));
      assert.notInclude(run.file.contents ?? "", ada.id);

      // Signed in again, over the same file, after an opt-out on her phone.
      const next = consentWorld([ada], run.file);
      next.choices.set(ada.id, false);
      const held = holdRequests(next.world, analyticsPreferencePath);
      yield* Effect.gen(function* () {
        yield* until(
          "the read",
          Effect.sync(() => held.held() === 1),
        );
        const waiting = yield* viewOf;
        assert.isFalse(waiting.accountId === ada.id && waiting.enabled);
        held.release();
        yield* speaksFor(ada, false);
      }).pipe(Effect.provide(next.layer));
    }),
  );

  it.effect("forgets accounts that are no longer on this computer when it starts", () =>
    Effect.gen(function* () {
      const run = consentWorld([ada], {
        contents: JSON.stringify({
          version: 1,
          enabled: true,
          installId,
          sessionReplayEnabled: true,
          accountId: ada.id,
          accounts: {
            [ada.id]: { enabled: true, delivered: true },
            [grace.id]: { enabled: true, delivered: true },
          },
        }),
      });
      yield* Effect.gen(function* () {
        yield* speaksFor(ada, true);
        yield* until(
          "Grace forgotten",
          Effect.sync(() => run.file.contents?.includes(grace.id) === false),
        );
        assert.isTrue((yield* viewOf).sessionReplayEnabled, "Ada's own replay choice stays");
      }).pipe(Effect.provide(run.layer));
    }),
  );

  it.effect("sends an opt-out made offline after its account left the screen", () =>
    Effect.gen(function* () {
      const run = consentWorld([ada, grace]);
      yield* Effect.gen(function* () {
        yield* adaOptsOutThenGrace(run);
        run.control.down = true;
        yield* settle;
        const spokenFor: Array<string | null> = [];
        run.listener.changed = (view) => void spokenFor.push(view.accountId);
        run.control.down = false;
        run.control.downFor = undefined;
        yield* TestClock.adjust("2 minutes");
        yield* until(
          "Ada's opt-out on the server",
          Effect.sync(() => run.choices.get(ada.id) === false),
        );
        yield* settle;
        assert.notInclude(spokenFor, ada.id);
        const view = yield* viewOf;
        assert.strictEqual(view.accountId, grace.id);
        assert.isTrue(view.enabled);
        assert.isTrue(run.choices.get(grace.id));
        assert.notInclude(run.calls, "put Ada true");
      }).pipe(Effect.provide(run.layer));
    }),
  );

  it.effect("tries again for an account not in use while the one in use is in step", () =>
    Effect.gen(function* () {
      const run = consentWorld([ada, grace]);
      yield* Effect.gen(function* () {
        yield* adaOptsOutThenGrace(run);
        // Ada's failing calls hold back none of Grace's.
        yield* until(
          "Grace's choice on the server",
          Effect.sync(() => run.choices.get(grace.id) === true),
        );
        yield* settle;
        const gracesCalls = () => run.calls.filter((call) => call.includes("Grace")).length;
        const inStep = gracesCalls();
        for (let round = 0; round < 3; round += 1) {
          const tried = putsOf(run.calls, ada).length;
          yield* TestClock.adjust("10 minutes");
          yield* until(
            "another try for Ada",
            Effect.sync(() => putsOf(run.calls, ada).length > tried),
          );
        }
        assert.isFalse(run.choices.has(ada.id));
        assert.strictEqual(gracesCalls(), inStep);

        run.control.downFor = undefined;
        yield* TestClock.adjust("10 minutes");
        yield* until(
          "Ada's opt-out on the server",
          Effect.sync(() => run.choices.get(ada.id) === false),
        );
        yield* settle;
        const settledCalls = run.calls.length;
        yield* TestClock.adjust("1 hour");
        yield* settle;
        assert.strictEqual(run.calls.length, settledCalls, "nothing left to send");
      }).pipe(Effect.provide(run.layer));
    }),
  );

  it.effect("keeps the opt-out of an account that signed out, for when it signs in again", () =>
    Effect.gen(function* () {
      const run = consentWorld([ada, grace]);
      yield* Effect.gen(function* () {
        yield* adaOptsOutThenGrace(run);
        yield* (yield* Accounts).signOut(ada.id);
        yield* settle;
        const tried = putsOf(run.calls, ada).length;
        run.control.downFor = undefined;
        yield* TestClock.adjust("1 hour");
        yield* settle;
        assert.strictEqual(putsOf(run.calls, ada).length, tried);
        assert.isFalse(run.choices.has(ada.id));
      }).pipe(Effect.provide(run.layer));

      // Signed in again, with Grace still on screen.
      const next = consentWorld([grace, ada], run.file);
      yield* Effect.gen(function* () {
        yield* until(
          "Ada's opt-out on the server",
          Effect.sync(() => next.choices.get(ada.id) === false),
        );
        yield* speaksFor(grace, true);
      }).pipe(Effect.provide(next.layer));
    }),
  );

  it.effect("goes back to the computer's own choice once nobody is signed in", () =>
    Effect.gen(function* () {
      const run = consentWorld([ada]);
      run.choices.set(ada.id, false);
      yield* Effect.gen(function* () {
        yield* speaksFor(ada, false);
        yield* (yield* Accounts).signOut(ada.id);
        yield* until(
          "nobody signed in",
          Effect.map(viewOf, (view) => view.accountId === null && view.enabled),
        );
      }).pipe(Effect.provide(run.layer));
    }),
  );
});
