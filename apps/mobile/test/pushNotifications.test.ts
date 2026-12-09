import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { createApiClient } from "../src/lib/apiClient.ts";
import { createAuthStore } from "../src/lib/authStore.ts";
import { metaKeys, openCacheDb } from "../src/lib/cacheDb.ts";
import {
  dismissActionIdentifier,
  type NotificationLike,
  type NotificationResponseLike,
  parsePushTarget,
  type PushPermission,
  pushEnvironmentOf,
  pushTargetOf,
  readApnsToken,
  shouldPresent,
} from "../src/lib/pushNotifications.ts";
import type { Workspace } from "../src/lib/wire.ts";
import {
  createPushController,
  type PushPlatform,
  unregisterTimeoutMs,
} from "../src/state/pushController.ts";
import { createSessionController } from "../src/state/sessionController.ts";
import { uuidOf } from "./chatSamples.ts";
import {
  acmeWorkspace,
  ada,
  bram,
  designWorkspace,
  fakeClock,
  fakeFetch,
  inertLive,
  json,
  memoryStorage,
  nodeCrypto,
  nodeSqliteDriver,
  noWait,
  type RecordedRequest,
  settle,
} from "./fakes.ts";
import { generalChannel } from "./shellSamples.ts";

const serverOrigin = "https://work.zeke.so";
const devicesPath = "/api/push/devices";

/** A device token as iOS hands it over: 32 bytes of hex, upper case here. */
const tokenA = "AB".repeat(32);
const tokenB = "cd".repeat(32);

const target = {
  workspaceId: designWorkspace.id,
  channelId: generalChannel.id,
  messageId: uuidOf(4, 1),
  parentMessageId: uuidOf(1, 1),
};

const notificationOf = (data: unknown, identifier = "note-1"): NotificationLike => ({
  request: { identifier, content: { data } },
});

const tapOf = (data: unknown, identifier = "note-1"): NotificationResponseLike => ({
  notification: notificationOf(data, identifier),
  actionIdentifier: "expo.modules.notifications.actions.DEFAULT",
});

/** iOS's notifications, which the test drives: permission, token, taps and the badge. */
const fakePlatform = (
  options: {
    readonly permission?: PushPermission;
    readonly grantOnRequest?: boolean;
    readonly isDevRuntime?: boolean;
    readonly launchedBy?: NotificationResponseLike | null;
    readonly token?: unknown;
  } = {},
) => {
  let permission = options.permission ?? "undetermined";
  let token: unknown = "token" in options ? options.token : tokenA;
  const tokenListeners = new Set<(data: unknown) => void>();
  const responseListeners = new Set<(response: NotificationResponseLike) => void>();
  const calls = { getPermission: 0, requestPermission: 0, getDeviceToken: 0, openSettings: 0 };
  const badges: Array<number> = [];
  let presenter: ((notification: NotificationLike) => boolean) | null = null;
  const platform: PushPlatform = {
    isDevRuntime: options.isDevRuntime ?? true,
    getPermission: () => {
      calls.getPermission += 1;
      return Promise.resolve(permission);
    },
    requestPermission: () => {
      calls.requestPermission += 1;
      permission = options.grantOnRequest === false ? "denied" : "granted";
      return Promise.resolve(permission);
    },
    getDeviceToken: () => {
      calls.getDeviceToken += 1;
      return Promise.resolve(token);
    },
    onTokenChange: (listener) => {
      tokenListeners.add(listener);
      return () => tokenListeners.delete(listener);
    },
    setBadgeCount: (count) => {
      badges.push(count);
      return Promise.resolve();
    },
    setForegroundPresenter: (decide) => {
      presenter = decide;
    },
    lastResponse: () => Promise.resolve(options.launchedBy ?? null),
    onResponse: (listener) => {
      responseListeners.add(listener);
      return () => responseListeners.delete(listener);
    },
    openSettings: () => {
      calls.openSettings += 1;
      return Promise.resolve();
    },
  };
  return {
    platform,
    calls,
    badges,
    presents: (notification: NotificationLike) => presenter?.(notification),
    rotate: (next: unknown) => {
      token = next;
      for (const listener of tokenListeners) {
        listener(next);
      }
    },
    tap: (response: NotificationResponseLike) => {
      for (const listener of responseListeners) {
        listener(response);
      }
    },
    setPermission: (next: PushPermission) => {
      permission = next;
    },
  };
};

/** The push device route and the J1 routes, per bearer token, with a switch to hold a route. */
const pushServer = () => {
  const tokens = new Map<string, string>([
    ["ada-token", ada.id],
    ["bram-token", bram.id],
  ]);
  const workspacesOf = new Map<string, Array<Workspace>>();
  const held = new Map<string, Array<() => void>>();
  const holding = new Set<string>();
  const failOnce = new Map<string, Response>();
  const route = async (request: RecordedRequest): Promise<Response> => {
    const path = request.url.slice(serverOrigin.length);
    const key = `${request.method} ${path}`;
    if (holding.has(key)) {
      await new Promise<void>((resolve) => {
        held.set(key, [...(held.get(key) ?? []), resolve]);
      });
    }
    const failed = failOnce.get(key);
    if (failed !== undefined) {
      failOnce.delete(key);
      return failed;
    }
    const user = tokens.get(request.headers["authorization"]?.replace("Bearer ", "") ?? "");
    if (user === undefined) {
      return json(401, {});
    }
    switch (key) {
      case "GET /api/workspaces":
        return json(200, { _tag: "WorkspaceList", workspaces: workspacesOf.get(user) ?? [] });
      case `POST ${devicesPath}`:
        return json(200, { _tag: "PushDeviceRegistered" });
      case `DELETE ${devicesPath}`:
        return json(200, { _tag: "PushDeviceUnregistered" });
      case "POST /api/auth/sign-out":
        return json(200, {});
      default:
        return json(404, {});
    }
  };
  return {
    route,
    workspacesOf,
    hold: (key: string) => {
      holding.add(key);
    },
    failNext: (key: string, response: Response) => {
      failOnce.set(key, response);
    },
    release: (key: string) => {
      holding.delete(key);
      for (const resolve of held.get(key) ?? []) {
        resolve();
      }
      held.delete(key);
    },
  };
};

const deviceCalls = (requests: ReadonlyArray<RecordedRequest>) =>
  requests
    .filter(({ url }) => url === `${serverOrigin}${devicesPath}`)
    .map(({ method, headers, body }) => ({
      method,
      session: headers["authorization"],
      body: JSON.parse(body ?? "{}") as unknown,
    }));

const pushSetup = (fake = fakePlatform(), server = pushServer()) => {
  const { fetch, requests } = fakeFetch(server.route);
  const api = createApiClient({ serverOrigin, scheme: "zeke-mobile", fetch, sleep: noWait });
  const clock = fakeClock();
  const targets: Array<unknown> = [];
  const push = createPushController({
    api,
    platform: fake.platform,
    setTimer: clock.setTimer,
    onTarget: (next) => targets.push(next),
  });
  return { fake, server, push, requests, clock, targets };
};

describe("push rules", () => {
  it("reads only an APNs token, in lower case, and picks the gateway of the run", () => {
    expect(readApnsToken(tokenA)).toBe("ab".repeat(32));
    expect(readApnsToken("ab".repeat(31))).toBeUndefined();
    expect(readApnsToken(`${"ab".repeat(32)}zz`)).toBeUndefined();
    expect(readApnsToken("ExponentPushToken[abc]")).toBeUndefined();
    expect(readApnsToken(42)).toBeUndefined();
    expect(pushEnvironmentOf(true)).toBe("sandbox");
    expect(pushEnvironmentOf(false)).toBe("production");
  });

  it("reads a push's target only when every id is a UUID", () => {
    expect(parsePushTarget(target)).toEqual(target);
    expect(parsePushTarget({ ...target, parentMessageId: undefined })).toEqual({
      ...target,
      parentMessageId: null,
    });
    for (const bad of [
      { ...target, workspaceId: "../../acme" },
      { ...target, channelId: 7 },
      { ...target, messageId: undefined },
      { ...target, parentMessageId: "not-a-uuid" },
      [target],
      null,
      "workspace",
    ]) {
      expect({ bad, read: parsePushTarget(bad) }).toEqual({ bad, read: undefined });
    }
    expect(pushTargetOf(notificationOf(target))).toEqual(target);
    expect(
      pushTargetOf({
        request: {
          identifier: "n",
          content: { data: {} },
          trigger: { type: "push", payload: { aps: { alert: "Hi" }, ...target } },
        },
      }),
    ).toEqual(target);
  });

  it("hides a banner only for the very channel or thread on screen", () => {
    const focus = { ...target };
    expect(shouldPresent(target, focus)).toBe(false);
    expect(shouldPresent(target, { ...focus, parentMessageId: null })).toBe(true);
    expect(shouldPresent(target, { ...focus, workspaceId: acmeWorkspace.id })).toBe(true);
    expect(shouldPresent(target, null)).toBe(true);
    expect(shouldPresent(undefined, focus)).toBe(true);
  });
});

describe("push controller", () => {
  it("never asks iOS before sign-in, and registers quietly when already allowed", async () => {
    const setup = pushSetup(fakePlatform({ permission: "undetermined" }));
    await setup.push.start();
    expect(setup.fake.calls).toMatchObject({ getPermission: 0, requestPermission: 0 });
    expect(await setup.push.enablePush()).toMatchObject({ ok: false });
    expect(setup.fake.calls.requestPermission).toBe(0);

    setup.push.bindAccount({ accountId: ada.id, token: "ada-token" });
    await settle();
    expect(setup.fake.calls).toMatchObject({
      getPermission: 1,
      requestPermission: 0,
      getDeviceToken: 0,
    });
    expect(setup.push.getSnapshot()).toMatchObject({
      permission: "undetermined",
      registered: false,
    });
    expect(deviceCalls(setup.requests)).toEqual([]);

    const granted = pushSetup(fakePlatform({ permission: "granted", isDevRuntime: false }));
    granted.push.bindAccount({ accountId: ada.id, token: "ada-token" });
    await settle();
    expect(granted.fake.calls.requestPermission).toBe(0);
    expect(deviceCalls(granted.requests)).toEqual([
      {
        method: "POST",
        session: "Bearer ada-token",
        body: {
          platform: "ios",
          token: "ab".repeat(32),
          environment: "production",
          bundleId: "so.zeke.mobile",
        },
      },
    ]);
    expect(granted.push.getSnapshot().registered).toBe(true);
  });

  it("asks iOS when the person turns notifications on, and says when iOS refused", async () => {
    const setup = pushSetup(fakePlatform());
    setup.push.bindAccount({ accountId: ada.id, token: "ada-token" });
    await settle();
    expect(await setup.push.enablePush()).toEqual({ ok: true, value: undefined });
    expect(setup.fake.calls.requestPermission).toBe(1);
    expect(deviceCalls(setup.requests)).toMatchObject([
      { method: "POST", body: { environment: "sandbox" } },
    ]);
    expect(setup.push.getSnapshot()).toMatchObject({ permission: "granted", registered: true });

    const refused = pushSetup(fakePlatform({ grantOnRequest: false }));
    refused.push.bindAccount({ accountId: ada.id, token: "ada-token" });
    await settle();
    expect(await refused.push.enablePush()).toMatchObject({ ok: false });
    expect(refused.push.getSnapshot()).toMatchObject({ permission: "denied", registered: false });
    await refused.push.openSettings();
    expect(refused.fake.calls.openSettings).toBe(1);
    expect(deviceCalls(refused.requests)).toEqual([]);
  });

  it("never sends a token that is not an APNs token", async () => {
    const setup = pushSetup(fakePlatform({ permission: "granted" }));
    setup.fake.rotate("ExponentPushToken[nope]");
    setup.push.bindAccount({ accountId: ada.id, token: "ada-token" });
    await settle();
    expect(deviceCalls(setup.requests)).toEqual([]);
    expect(setup.push.getSnapshot()).toMatchObject({ registered: false });
    expect(setup.push.getSnapshot().problem).toMatch(/couldn't set up notifications/);
  });

  it("registers for each account in turn and again when iOS rotates the token", async () => {
    const setup = pushSetup(fakePlatform({ permission: "granted" }));
    await setup.push.start();
    setup.push.bindAccount({ accountId: ada.id, token: "ada-token" });
    await settle();
    setup.push.bindAccount({ accountId: ada.id, token: "ada-token" });
    await settle();
    setup.push.bindAccount({ accountId: bram.id, token: "bram-token" });
    await settle();
    setup.fake.rotate(tokenB);
    await settle();
    setup.fake.rotate(tokenB);
    await settle();
    expect(deviceCalls(setup.requests)).toMatchObject([
      { session: "Bearer ada-token", body: { token: "ab".repeat(32) } },
      { session: "Bearer bram-token", body: { token: "ab".repeat(32) } },
      { session: "Bearer bram-token", body: { token: tokenB } },
    ]);
  });

  it("serializes device writes so an older account's POST never lands after a switch or sign-out DELETE", async () => {
    const setup = pushSetup(fakePlatform({ permission: "granted" }));
    setup.server.hold(`POST ${devicesPath}`);
    setup.push.bindAccount({ accountId: ada.id, token: "ada-token" });
    await settle();
    // Ada's POST is in flight; switch to Bram before it completes.
    setup.push.bindAccount({ accountId: bram.id, token: "bram-token" });
    await settle();
    // Only Ada's in-flight POST has been issued so far; Bram waits behind it.
    expect(deviceCalls(setup.requests)).toHaveLength(1);
    expect(deviceCalls(setup.requests)[0]?.session).toBe("Bearer ada-token");

    setup.server.release(`POST ${devicesPath}`);
    await settle();
    expect(deviceCalls(setup.requests).map((c) => `${c.method} ${c.session}`)).toEqual([
      "POST Bearer ada-token",
      "DELETE Bearer ada-token",
      "POST Bearer bram-token",
    ]);

    // Hold a new registration for Bram (via token rotation), then sign out before it finishes.
    setup.server.hold(`POST ${devicesPath}`);
    await setup.push.start();
    setup.fake.rotate(tokenB);
    await settle();
    const unregistering = setup.push.unregister("bram-token");
    await settle();
    // DELETE must wait until Bram's in-flight POST finishes so DELETE is always last.
    expect(deviceCalls(setup.requests).at(-1)?.method).toBe("POST");
    setup.server.release(`POST ${devicesPath}`);
    await unregistering;
    await settle();
    expect(
      deviceCalls(setup.requests)
        .slice(-2)
        .map((c) => `${c.method} ${c.session}`),
    ).toEqual(["POST Bearer bram-token", "DELETE Bearer bram-token"]);
  });

  it("cleans up a delayed POST after sign-out and sends fallback DELETE while the session is still valid", async () => {
    const setup = pushSetup(fakePlatform({ permission: "granted" }));
    setup.server.hold(`POST ${devicesPath}`);
    setup.push.bindAccount({ accountId: ada.id, token: "ada-token" });
    await settle();
    expect(deviceCalls(setup.requests).map((c) => c.method)).toEqual(["POST"]);

    let done = false;
    void setup.push.unregister("ada-token")?.then(() => {
      done = true;
    });
    await settle();
    // Waiting on the stalled POST: DELETE has not fired yet, and sign-out has not resolved.
    expect(done).toBe(false);
    expect(deviceCalls(setup.requests).map((c) => c.method)).toEqual(["POST"]);

    // Halfway through the unregister window, fallback sends DELETE directly while the session is valid,
    // and keeps waiting up to unregisterTimeoutMs in case the stalled POST resolves before sign-out.
    await setup.clock.advance(Math.floor(unregisterTimeoutMs / 2));
    await settle();
    expect(done).toBe(false);
    expect(deviceCalls(setup.requests).map((c) => `${c.method} ${c.session}`)).toEqual([
      "POST Bearer ada-token",
      "DELETE Bearer ada-token",
    ]);

    // At unregisterTimeoutMs, sign-out finishes without hanging.
    await setup.clock.advance(unregisterTimeoutMs - Math.floor(unregisterTimeoutMs / 2));
    expect(done).toBe(true);

    // If the delayed POST still returns ok after timeout, register still attempts cleanup DELETE.
    setup.server.release(`POST ${devicesPath}`);
    await settle();
    expect(deviceCalls(setup.requests).map((c) => `${c.method} ${c.session}`)).toEqual([
      "POST Bearer ada-token",
      "DELETE Bearer ada-token",
      "DELETE Bearer ada-token",
    ]);

    // If both a stalled POST and the fallback DELETE hang (offline), sign-out still caps at unregisterTimeoutMs.
    const offline = pushSetup(fakePlatform({ permission: "granted" }));
    offline.server.hold(`POST ${devicesPath}`);
    offline.server.hold(`DELETE ${devicesPath}`);
    offline.push.bindAccount({ accountId: ada.id, token: "ada-token" });
    await settle();
    let offlineDone = false;
    void offline.push.unregister("ada-token")?.then(() => {
      offlineDone = true;
    });
    await settle();
    await offline.clock.advance(Math.floor(unregisterTimeoutMs / 2));
    await settle();
    expect(offlineDone).toBe(false);
    expect(deviceCalls(offline.requests).map((c) => c.method)).toEqual(["POST", "DELETE"]);
    await offline.clock.advance(unregisterTimeoutMs - Math.floor(unregisterTimeoutMs / 2));
    expect(offlineDone).toBe(true);

    // If a stale POST's cleanup DELETE fails transiently, the queued unregister still retries DELETE.
    const retry = pushSetup(fakePlatform({ permission: "granted" }));
    retry.server.hold(`POST ${devicesPath}`);
    retry.push.bindAccount({ accountId: ada.id, token: "ada-token" });
    await settle();
    retry.server.failNext(`DELETE ${devicesPath}`, new Response(null, { status: 500 }));
    const retrying = retry.push.unregister("ada-token");
    await settle();
    retry.server.release(`POST ${devicesPath}`);
    await retrying;
    await settle();
    expect(deviceCalls(retry.requests).map((c) => `${c.method} ${c.session}`)).toEqual([
      "POST Bearer ada-token",
      "DELETE Bearer ada-token",
      "DELETE Bearer ada-token",
    ]);

    // If a stalled POST resolves after the fallback timer but before unregisterTimeoutMs,
    // it is cleaned up before unregister resolves and sign-out finishes immediately.
    const late = pushSetup(fakePlatform({ permission: "granted" }));
    late.server.hold(`POST ${devicesPath}`);
    late.push.bindAccount({ accountId: ada.id, token: "ada-token" });
    await settle();
    let lateDone = false;
    void late.push.unregister("ada-token")?.then(() => {
      lateDone = true;
    });
    await settle();
    await late.clock.advance(Math.floor(unregisterTimeoutMs / 2));
    await settle();
    expect(lateDone).toBe(false);
    late.server.release(`POST ${devicesPath}`);
    await settle();
    expect(lateDone).toBe(true);
    expect(deviceCalls(late.requests).map((c) => `${c.method} ${c.session}`)).toEqual([
      "POST Bearer ada-token",
      "DELETE Bearer ada-token",
      "DELETE Bearer ada-token",
    ]);
  });

  it("unregisters with the signing-out session (even when permission was turned off), and never waits past its time", async () => {
    // Even if permission was denied in iOS Settings (so syncQuietly never cached deviceToken),
    // unregister reads the APNs token from iOS and removes it on sign-out.
    const denied = pushSetup(fakePlatform({ permission: "denied" }));
    denied.push.bindAccount({ accountId: ada.id, token: "ada-token" });
    await settle();
    expect(deviceCalls(denied.requests)).toEqual([]);
    await denied.push.unregister("ada-token");
    expect(deviceCalls(denied.requests)).toEqual([
      {
        method: "DELETE",
        session: "Bearer ada-token",
        body: { platform: "ios", token: "ab".repeat(32), environment: "sandbox" },
      },
    ]);

    // When the device has no token at all, unregister finishes immediately with no network call.
    const noToken = pushSetup(fakePlatform({ permission: "denied", token: null }));
    await noToken.push.unregister("ada-token");
    expect(deviceCalls(noToken.requests)).toEqual([]);

    const setup = pushSetup(fakePlatform({ permission: "granted" }));
    setup.push.bindAccount({ accountId: ada.id, token: "ada-token" });
    await settle();
    await setup.push.unregister("ada-token");
    expect(deviceCalls(setup.requests).at(-1)).toEqual({
      method: "DELETE",
      session: "Bearer ada-token",
      body: { platform: "ios", token: "ab".repeat(32), environment: "sandbox" },
    });

    setup.server.hold(`DELETE ${devicesPath}`);
    let done = false;
    void setup.push.unregister("ada-token")?.then(() => {
      done = true;
    });
    await settle();
    expect(done).toBe(false);
    await setup.clock.advance(unregisterTimeoutMs);
    expect(done).toBe(true);
  });

  it("opens a tap once, the launching one included, and ignores a swipe away", async () => {
    const launching = tapOf(target, "launch");
    const setup = pushSetup(fakePlatform({ launchedBy: launching }));
    await setup.push.start();
    expect(setup.targets).toEqual([target]);
    setup.fake.tap(launching);
    setup.fake.tap({ ...tapOf(target, "other"), actionIdentifier: dismissActionIdentifier });
    setup.fake.tap(tapOf({ workspaceId: "nope" }, "bad"));
    expect(setup.targets).toEqual([target]);
    setup.fake.tap(tapOf({ ...target, parentMessageId: null }, "second"));
    expect(setup.targets).toEqual([target, { ...target, parentMessageId: null }]);
  });

  it("hides the banner of the place on screen, and sets the icon's number only when it changes", async () => {
    const setup = pushSetup();
    await setup.push.start();
    const release = setup.push.claimFocus({ ...target });
    expect(setup.fake.presents(notificationOf(target))).toBe(false);
    expect(setup.fake.presents(notificationOf({ ...target, parentMessageId: null }))).toBe(true);
    release();
    expect(setup.fake.presents(notificationOf(target))).toBe(true);

    await setup.push.syncBadge(3);
    await setup.push.syncBadge(3);
    await setup.push.syncBadge(5);
    setup.push.bindAccount({ accountId: ada.id, token: "ada-token" });
    setup.push.bindAccount(null);
    await settle();
    expect(setup.fake.badges).toEqual([3, 5, 0]);
  });
});

/** A session over `server` with Ada and Bram signed in on this phone, Bram active. */
const sessionSetup = async (fake = fakePlatform({ permission: "granted" })) => {
  const server = pushServer();
  server.workspacesOf.set(ada.id, [acmeWorkspace]);
  server.workspacesOf.set(bram.id, [acmeWorkspace, designWorkspace]);
  const { fetch, requests } = fakeFetch(server.route);
  const storage = memoryStorage();
  const authStore = createAuthStore(storage);
  await authStore.saveAccountSession({ token: "ada-token", user: ada });
  await authStore.saveAccountSession({ token: "bram-token", user: bram });
  const database = new DatabaseSync(":memory:");
  const seeded = await openCacheDb(nodeSqliteDriver(database));
  await seeded.setMeta(bram.id, metaKeys.lastWorkspaceId, acmeWorkspace.id);
  await seeded.setMeta(ada.id, metaKeys.lastWorkspaceId, acmeWorkspace.id);
  const controller = createSessionController({
    config: { build: "installed", scheme: "zeke-mobile", serverOrigin },
    api: createApiClient({ serverOrigin, scheme: "zeke-mobile", fetch, sleep: noWait }),
    authStore,
    openCache: () => openCacheDb(nodeSqliteDriver(database)),
    crypto: nodeCrypto,
    openAuthSession: () => Promise.resolve({ type: "closed" }),
    links: { initialUrl: () => Promise.resolve(null), subscribe: () => () => undefined },
    live: inertLive(),
    now: () => 1_700_000_000_000,
    push: fake.platform,
  });
  return { server, requests, controller, fake };
};

describe("push in the session", () => {
  it("opens a cold-launch tap once the account's workspaces load, entering its workspace", async () => {
    const fake = fakePlatform({ permission: "granted", launchedBy: tapOf(target, "launch") });
    const setup = await sessionSetup(fake);
    setup.server.hold("GET /api/workspaces");
    const starting = setup.controller.start();
    await settle();
    expect(setup.controller.getSnapshot().pushNavigation).toBeNull();
    setup.server.release("GET /api/workspaces");
    await starting;
    await settle();
    const snapshot = setup.controller.getSnapshot();
    expect(snapshot.enteredWorkspaceId).toBe(designWorkspace.id);
    expect(snapshot.pushNavigation).toEqual({
      id: 1,
      workspaceId: designWorkspace.id,
      path: `/channel/${generalChannel.id}/thread/${uuidOf(1, 1)}`,
    });
    setup.controller.pushNavigated(1);
    expect(setup.controller.getSnapshot().pushNavigation).toBeNull();
    // The same tap delivered again by the listener opens nothing more.
    fake.tap(tapOf(target, "launch"));
    expect(setup.controller.getSnapshot().pushNavigation).toBeNull();
  });

  it("drops a tap for a workspace the account is not in, without a word", async () => {
    const setup = await sessionSetup();
    await setup.controller.start();
    await setup.controller.switchAccount(ada.id);
    await settle();
    expect(setup.controller.getSnapshot().enteredWorkspaceId).toBe(acmeWorkspace.id);
    setup.fake.tap(tapOf(target, "for-bram"));
    await settle();
    expect(setup.controller.getSnapshot()).toMatchObject({
      enteredWorkspaceId: acmeWorkspace.id,
      pushNavigation: null,
    });
    setup.fake.tap(tapOf({ ...target, workspaceId: acmeWorkspace.id }, "for-ada"));
    expect(setup.controller.getSnapshot().pushNavigation).toMatchObject({
      workspaceId: acmeWorkspace.id,
      path: `/channel/${generalChannel.id}/thread/${uuidOf(1, 1)}`,
    });
  });

  it("forgets a waiting tap when the account changes", async () => {
    const setup = await sessionSetup();
    // Ada is in the tap's workspace too: only forgetting it keeps it closed.
    setup.server.workspacesOf.set(ada.id, [acmeWorkspace, designWorkspace]);
    setup.server.hold("GET /api/workspaces");
    const starting = setup.controller.start();
    await settle();
    setup.fake.tap(tapOf(target, "waiting"));
    const switching = setup.controller.switchAccount(ada.id);
    setup.server.release("GET /api/workspaces");
    await Promise.all([starting, switching]);
    await settle();
    expect(setup.controller.getSnapshot()).toMatchObject({
      pushNavigation: null,
      enteredWorkspaceId: acmeWorkspace.id,
    });
  });

  it("registers on sign-in and on a switch, and unregisters before signing out", async () => {
    const setup = await sessionSetup();
    await setup.controller.start();
    await settle();
    await setup.controller.switchAccount(ada.id);
    await settle();
    await setup.controller.signOut();
    await settle();
    const calls = setup.requests
      .filter(({ url }) => url.endsWith(devicesPath) || url.endsWith("/api/auth/sign-out"))
      .map(
        ({ method, url, headers }) =>
          `${method} ${url.slice(serverOrigin.length)} ${headers["authorization"] ?? ""}`,
      );
    expect(calls).toEqual([
      `POST ${devicesPath} Bearer bram-token`,
      `POST ${devicesPath} Bearer ada-token`,
      `DELETE ${devicesPath} Bearer ada-token`,
      "POST /api/auth/sign-out Bearer ada-token",
      // Bram is still signed in on this phone: the token moves back to him.
      `POST ${devicesPath} Bearer bram-token`,
    ]);
    expect(setup.controller.getSnapshot().account?.id).toBe(bram.id);
    expect(setup.fake.calls.requestPermission).toBe(0);

    await setup.controller.signOut();
    await settle();
    expect(setup.controller.getSnapshot().phase).toBe("signed-out");
    expect(setup.fake.badges.at(-1)).toBe(0);
  });
});
