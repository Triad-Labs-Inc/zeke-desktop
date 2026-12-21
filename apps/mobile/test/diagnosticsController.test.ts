import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { ApiFailure, ApiResult } from "../src/lib/apiClient.ts";
import { type CacheDb, deviceMetaKeys, openCacheDb } from "../src/lib/cacheDb.ts";
import { createDiagnosticsController } from "../src/state/diagnosticsController.ts";
import { fakeClock, nodeSqliteDriver, settle } from "./fakes.ts";

const offline: ApiFailure = { kind: "offline", reason: "network" };

/** Tokens are `<account>-token`. */
const accountOf = (token: string) => token.replace("-token", "");

/** The phone's diagnostics over a real cache, with a server that keeps each account's choice. */
const setup = async (
  options: {
    readonly kept?: Readonly<Record<string, string>>;
    readonly server?: Readonly<Record<string, boolean>>;
  } = {},
) => {
  const cache = await openCacheDb(nodeSqliteDriver(new DatabaseSync(":memory:")));
  if (options.kept !== undefined) {
    await cache.setDeviceMetaEntries(options.kept);
  }
  const server = new Map(Object.entries(options.server ?? {}));
  const calls: Array<string> = [];
  const ended: Array<string> = [];
  const clock = fakeClock();
  /** Whose token the Keychain has, beside the one `bind` is given. */
  const signedIn = new Set<string>();
  let failure: ApiFailure | undefined;
  /** The only account whose calls fail, or everyone's. */
  let failingId: string | undefined;
  let gate: Promise<void> | undefined;
  const opened: { cache: CacheDb | null } = { cache };
  const answer = async (call: string, run: () => boolean): Promise<ApiResult<boolean>> => {
    calls.push(call);
    await gate;
    return failure === undefined || (failingId !== undefined && call.split(" ")[1] !== failingId)
      ? { ok: true, value: run() }
      : { ok: false, error: failure };
  };
  const start = async () => {
    const controller = createDiagnosticsController({
      available: true,
      api: {
        getAnalyticsPreference: (token) =>
          answer(`get ${accountOf(token)}`, () => server.get(accountOf(token)) ?? true),
        saveAnalyticsPreference: (token, enabled) =>
          answer(`put ${accountOf(token)} ${enabled}`, () => {
            server.set(accountOf(token), enabled);
            return enabled;
          }),
      },
      sessionToken: (accountId) =>
        Promise.resolve(signedIn.has(accountId) ? `${accountId}-token` : null),
      cache: () => opened.cache,
      setTimer: clock.setTimer,
      onSessionEnded: (accountId) => ended.push(accountId),
      onChanged: () => undefined,
    });
    await controller.start();
    return controller;
  };
  return {
    start,
    cache,
    opened,
    server,
    calls,
    ended,
    clock,
    signedIn,
    fail: (next: ApiFailure | undefined, accountId?: string) => {
      failure = next;
      failingId = accountId;
    },
    /** Holds every answer until the returned function is called. */
    hold: () => {
      let open: (() => void) | undefined;
      gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      return () => {
        gate = undefined;
        open?.();
      };
    },
  };
};

/** Ada opts out offline, then Bram is in use, with diagnostics on. */
const adaOptsOutThenBram = async (world: Awaited<ReturnType<typeof setup>>) => {
  world.signedIn.add("ada").add("bram");
  const controller = await world.start();
  controller.bind("ada", "ada-token");
  await settle();
  world.fail(offline);
  await controller.setEnabled(false);
  await settle();
  controller.bind("bram", "bram-token");
  // The phone was off, so he is too until he says otherwise.
  expect(controller.getSnapshot().telemetryEnabled).toBe(false);
  await controller.setEnabled(true);
  await settle();
  return controller;
};
const bramIsOn = { telemetryEnabled: true, telemetryAccountId: "bram" };

describe("diagnostics on the phone", () => {
  it("are on at first and record no session replay", async () => {
    const { start } = await setup();
    expect((await start()).getSnapshot()).toEqual({
      telemetryEnabled: true,
      telemetryAccountId: null,
      sessionReplayEnabled: false,
      telemetrySaveProblem: null,
    });
  });

  it("speak for a new account only once the server answered", async () => {
    const world = await setup({ server: { ada: true, bram: false } });
    const controller = await world.start();
    const release = world.hold();
    controller.bind("ada", "ada-token");
    expect(controller.getSnapshot().telemetryAccountId).toBeNull();
    release();
    await settle();
    expect(controller.getSnapshot()).toMatchObject({
      telemetryEnabled: true,
      telemetryAccountId: "ada",
    });
    // Bram opted out on another device: off for him, and on again for Ada.
    controller.bind("bram", "bram-token");
    await settle();
    expect(controller.getSnapshot()).toMatchObject({
      telemetryEnabled: false,
      telemetryAccountId: "bram",
    });
    controller.bind("ada", "ada-token");
    expect(controller.getSnapshot().telemetryEnabled).toBe(true);
  });

  it("keep an opt-out made offline, and send it once the server answers again", async () => {
    const world = await setup({ server: { ada: true } });
    const first = await world.start();
    first.bind("ada", "ada-token");
    await settle();
    world.fail(offline);
    expect(await first.setEnabled(false)).toBe(true);
    await settle();
    expect(first.getSnapshot().telemetryEnabled).toBe(false);
    first.stop();

    // The next launch, still offline: off, though the server still says yes.
    const next = await world.start();
    next.bind("ada", "ada-token");
    await settle();
    expect(next.getSnapshot().telemetryEnabled).toBe(false);
    expect(world.server.get("ada")).toBe(true);

    world.fail(undefined);
    await world.clock.advance(5_000);
    expect(world.server.get("ada")).toBe(false);
    expect(next.getSnapshot().telemetryEnabled).toBe(false);
    expect(world.calls).not.toContain("put ada true");
  });

  it("stay off for an account the server could not answer for, until it does", async () => {
    const world = await setup();
    const controller = await world.start();
    world.fail(offline);
    controller.bind("ada", "ada-token");
    await settle();
    expect(controller.getSnapshot()).toMatchObject({
      telemetryEnabled: false,
      telemetryAccountId: "ada",
    });
    world.fail(undefined);
    await world.clock.advance(5_000);
    expect(controller.getSnapshot().telemetryEnabled).toBe(true);
    expect(world.calls).toEqual(["get ada", "get ada"]);
  });

  it("send choices made during a call in order, the last one last", async () => {
    const world = await setup({ server: { ada: true } });
    const controller = await world.start();
    const release = world.hold();
    controller.bind("ada", "ada-token");
    void controller.setEnabled(false);
    void controller.setEnabled(true);
    void controller.setEnabled(false);
    // The answer to the read still says yes: it never undoes the choice.
    release();
    await settle();
    expect(world.calls).toEqual(["get ada", "put ada false"]);
    expect(world.server.get("ada")).toBe(false);
    expect(controller.getSnapshot().telemetryEnabled).toBe(false);
  });

  it("opt an account out on the server too when it signs in on a phone that is off", async () => {
    const world = await setup({ kept: { [deviceMetaKeys.telemetryEnabled]: "0" } });
    const controller = await world.start();
    controller.bind("ada", "ada-token");
    expect(controller.getSnapshot()).toMatchObject({
      telemetryEnabled: false,
      telemetryAccountId: "ada",
    });
    await settle();
    expect(world.calls).toEqual(["put ada false"]);
    expect(world.server.get("ada")).toBe(false);
  });

  it("ask for session replay apart, and drop it with diagnostics", async () => {
    const world = await setup();
    const controller = await world.start();
    expect(await controller.setSessionReplayEnabled(true)).toBe(true);
    expect((await world.start()).getSnapshot().sessionReplayEnabled).toBe(true);

    await controller.setEnabled(false);
    expect(controller.getSnapshot().sessionReplayEnabled).toBe(false);
    // Off, there is none to ask for.
    expect(await controller.setSessionReplayEnabled(true)).toBe(false);
    // On again, replay does not come back by itself.
    await controller.setEnabled(true);
    expect(controller.getSnapshot()).toMatchObject({
      telemetryEnabled: true,
      sessionReplayEnabled: false,
    });
    expect((await world.start()).getSnapshot().sessionReplayEnabled).toBe(false);
  });

  it("take session replay back when the account changes, for good", async () => {
    const world = await setup();
    const controller = await world.start();
    const recordsReplay = () => controller.getSnapshot().sessionReplayEnabled;
    // Asked for while nobody is signed in, it is not Ada's.
    await controller.setSessionReplayEnabled(true);
    controller.bind("ada", "ada-token");
    await settle();
    expect(recordsReplay()).toBe(false);

    for (const [id, token] of [
      ["bram", "bram-token"],
      [null, null],
    ] as const) {
      expect(await controller.setSessionReplayEnabled(true)).toBe(true);
      // Her token going away and back, as while signing out, is no change of account.
      controller.bind("ada", null);
      controller.bind("ada", "ada-token");
      expect(recordsReplay()).toBe(true);
      controller.bind(id, token);
      await settle();
      expect(recordsReplay()).toBe(false);
      controller.bind("ada", "ada-token");
      await settle();
      expect(controller.getSnapshot()).toMatchObject({
        telemetryEnabled: true,
        telemetryAccountId: "ada",
        sessionReplayEnabled: false,
      });
    }

    // Kept for the next launch, for her alone.
    await controller.setSessionReplayEnabled(true);
    const hers = await world.start();
    hers.bind("ada", "ada-token");
    expect(hers.getSnapshot().sessionReplayEnabled).toBe(true);
    await settle();
    const his = await world.start();
    expect(his.getSnapshot().sessionReplayEnabled).toBe(false);
    his.bind("bram", "bram-token");
    await settle();
    expect(his.getSnapshot()).toMatchObject({
      telemetryEnabled: true,
      sessionReplayEnabled: false,
    });
  });

  it("take session replay back when the account opted out on another device", async () => {
    const world = await setup();
    const controller = await world.start();
    controller.bind("ada", "ada-token");
    await settle();
    await controller.setSessionReplayEnabled(true);
    // Two new sessions of hers, each of which reads the choice again.
    for (const [token, enabled] of [
      ["ad-tokena", false],
      ["a-tokenda", true],
    ] as const) {
      world.server.set("ada", enabled);
      controller.bind("ada", token);
      await settle();
      expect(controller.getSnapshot()).toMatchObject({
        telemetryEnabled: enabled,
        sessionReplayEnabled: false,
      });
    }
    expect(await world.cache.getDeviceMeta(deviceMetaKeys.sessionReplayEnabled)).toBe("0");
  });

  it("forget an account that signed out before the server had its opt-out", async () => {
    const world = await setup();
    const controller = await world.start();
    const kept = () => world.cache.getDeviceMeta(deviceMetaKeys.telemetryAccounts);
    controller.bind("ada", "ada-token");
    await settle();
    const release = world.hold();
    void controller.setEnabled(false);
    await settle();
    expect(world.calls).toEqual(["get ada", "put ada false"]);
    // Told while she is still bound, as the session does.
    controller.bind("ada", null);
    controller.signedOut("ada");
    controller.bind(null, null);
    await settle();
    expect(await kept()).toBe('{"ada":{"enabled":false,"delivered":false}}');
    release();
    await settle();
    expect(world.server.get("ada")).toBe(false);
    expect(await kept()).toBe("{}");
  });

  it("keep what they know of an account that signed in again", async () => {
    const world = await setup();
    const controller = await world.start();
    world.fail(offline);
    controller.bind("ada", "ada-token");
    void controller.setEnabled(false);
    await settle();
    controller.bind(null, null);
    controller.signedOut("ada");
    world.fail(undefined);
    controller.bind("ada", "ada-token");
    await settle();
    controller.bind("bram", "bram-token");
    await settle();
    expect(
      JSON.parse((await world.cache.getDeviceMeta(deviceMetaKeys.telemetryAccounts)) ?? ""),
    ).toHaveProperty("ada", { enabled: false, delivered: true });
  });

  it("send an opt-out made offline after its account left the screen", async () => {
    const world = await setup({ server: { ada: true } });
    const controller = await adaOptsOutThenBram(world);
    expect(controller.getSnapshot()).toMatchObject(bramIsOn);
    expect(world.server.get("ada")).toBe(true);
    world.fail(undefined);
    await world.clock.advance(5_000);
    expect(world.server.get("ada")).toBe(false);
    expect(world.server.get("bram")).toBe(true);
    expect(controller.getSnapshot()).toMatchObject(bramIsOn);
    expect(world.calls).not.toContain("put ada true");
    expect(world.clock.pending()).toBe(0);
  });

  it("try again for an account not in use while the one in use is in step", async () => {
    const world = await setup();
    const controller = await adaOptsOutThenBram(world);
    world.fail(offline, "ada");
    await world.clock.advance(5_000);
    expect(world.server.get("bram")).toBe(true);
    const callsOf = (id: string) => world.calls.filter((call) => call.includes(id)).length;
    const bramsCalls = callsOf("bram");
    for (let round = 0; round < 3; round += 1) {
      const tried = callsOf("put ada");
      await world.clock.advance(10 * 60_000);
      expect(callsOf("put ada")).toBeGreaterThan(tried);
      expect(world.clock.pending()).toBe(1);
    }
    expect(callsOf("bram")).toBe(bramsCalls);
    world.fail(undefined);
    await world.clock.advance(10 * 60_000);
    expect(world.server.get("ada")).toBe(false);
    expect(world.clock.pending()).toBe(0);
    expect(controller.getSnapshot()).toMatchObject(bramIsOn);
  });

  it("keep the opt-out of an account that signed out, for when it signs in again", async () => {
    const world = await setup();
    const controller = await adaOptsOutThenBram(world);
    // Ada goes back, signs out while still offline, and Bram is in use again.
    controller.bind("ada", "ada-token");
    await settle();
    controller.bind("ada", null);
    world.signedIn.delete("ada");
    controller.signedOut("ada");
    controller.bind("bram", "bram-token");
    await settle();
    const adasCalls = () => world.calls.filter((call) => call.includes("ada")).length;
    const tried = adasCalls();
    world.fail(undefined);
    await world.clock.advance(60 * 60_000);
    expect(adasCalls()).toBe(tried);
    expect(world.clock.pending()).toBe(0);
    expect(world.server.has("ada")).toBe(false);

    world.signedIn.add("ada");
    controller.bind("ada", "ada-token");
    await settle();
    expect(world.server.get("ada")).toBe(false);
  });

  it("send what waits for an account at the next launch, with nobody in use", async () => {
    const world = await setup();
    (await adaOptsOutThenBram(world)).stop();
    world.fail(undefined);
    const next = await world.start();
    await settle();
    expect(world.server.get("ada")).toBe(false);
    expect(next.getSnapshot().telemetryAccountId).toBeNull();
  });

  it("stop at an ended session of an account not in use, and leave the one in use alone", async () => {
    const world = await setup();
    const controller = await adaOptsOutThenBram(world);
    world.fail({ kind: "unauthorized" }, "ada");
    await world.clock.advance(5_000);
    expect(world.ended).toEqual([]);
    expect(world.clock.pending()).toBe(0);
    expect(controller.getSnapshot()).toMatchObject(bramIsOn);
  });

  it("stay off and tell the server nothing when what the phone kept cannot be read", async () => {
    for (const text of ["{ not json", "[]", '{"ada":{"enabled":"yes"}}']) {
      const world = await setup({ kept: { [deviceMetaKeys.telemetryAccounts]: text } });
      const controller = await world.start();
      controller.bind("ada", "ada-token");
      await settle();
      expect(controller.getSnapshot().telemetryEnabled).toBe(false);
      expect(world.calls).toEqual([]);
      expect(await world.cache.getDeviceMeta(deviceMetaKeys.telemetryAccounts)).toBe(text);
      // Only the person's own choice replaces it.
      await controller.setEnabled(true);
      await settle();
      expect(controller.getSnapshot().telemetryEnabled).toBe(true);
      expect(world.server.get("ada")).toBe(true);
    }
  });

  it("say when a choice could not be saved, and save it on the next try", async () => {
    const world = await setup();
    const controller = await world.start();
    world.opened.cache = null;
    expect(await controller.setEnabled(false)).toBe(false);
    expect(controller.getSnapshot()).toMatchObject({ telemetryEnabled: false });
    expect(controller.getSnapshot().telemetrySaveProblem).toContain("could not save");
    world.opened.cache = world.cache;
    expect(await controller.retrySave()).toBe(true);
    expect(controller.getSnapshot().telemetrySaveProblem).toBeNull();
    expect((await world.start()).getSnapshot().telemetryEnabled).toBe(false);
  });

  it("report a session the server ended, and forget an account that signed out", async () => {
    const world = await setup({ server: { ada: false } });
    const controller = await world.start();
    controller.bind("ada", "ada-token");
    await settle();
    controller.bind(null, null);
    controller.signedOut("ada");
    await settle();
    expect(await world.cache.getDeviceMeta(deviceMetaKeys.telemetryAccounts)).toBe("{}");

    world.fail({ kind: "unauthorized" });
    controller.bind("bram", "bram-token");
    await settle();
    expect(world.ended).toEqual(["bram"]);
    await world.clock.advance(60_000);
    expect(world.calls.filter((call) => call.endsWith("bram"))).toEqual(["get bram"]);
  });
});
