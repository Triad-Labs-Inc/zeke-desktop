import { describe, expect, it } from "vitest";
import { createApiClient } from "../src/lib/apiClient.ts";
import {
  isApnsDeviceToken,
  isFcmDeviceToken,
  isPushDeviceToken,
  pushEnvironmentOf,
  type PushPermission,
  type PushTarget,
  pushTargetOf,
  pushTargetPath,
  sameDocCommentOf,
  shouldPresent,
} from "../src/lib/pushNotifications.ts";
import {
  createPushController,
  noPushPlatform,
  unregisterTimeoutMs,
} from "../src/state/pushController.ts";
import { uuidOf } from "./chatSamples.ts";
import {
  fakeAppActivity,
  fakeClock,
  fakePushPlatform,
  noWait,
  scriptedFetch,
  settle,
  testDeviceToken as deviceToken,
  testFcmDeviceToken as fcmDeviceToken,
} from "./fakes.ts";

const serverOrigin = "https://work.zeke.so";
const devicesPath = "/api/push/devices?kinds=doc,slides,sheets,whiteboard";
const workspaceId = uuidOf(1, 1);
const channelId = uuidOf(2, 2);
const messageId = uuidOf(3, 3);
const parentMessageId = uuidOf(4, 3);
const docId = uuidOf(5, 8);
const commentId = uuidOf(6, 8);

const ada = { accountId: "adaUser01", token: "ada-token" };
const bram = { accountId: "bramUser02", token: "bram-token" };

const registered = { _tag: "PushDeviceRegistered" };
const unregistered = { _tag: "PushDeviceUnregistered" };

const setup = (
  options: {
    readonly permission?: PushPermission;
    readonly isDevRuntime?: boolean;
    readonly devicePlatform?: "ios" | "android";
    readonly token?: string;
    readonly bundleId?: string;
  } = {},
) => {
  const net = scriptedFetch(serverOrigin);
  const api = createApiClient({
    serverOrigin,
    scheme: "zeke-mobile",
    fetch: net.fetch,
    getRetries: 0,
    sleep: noWait,
  });
  const device = fakePushPlatform(options);
  const clock = fakeClock();
  const activity = fakeAppActivity();
  const taps: Array<unknown> = [];
  const sessionEnded: Array<string> = [];
  let promptDismissals = 0;
  let pushesArrived = 0;
  const push = createPushController({
    api,
    bundleId: options.bundleId ?? "so.zeke.mobile",
    platform: device.platform,
    setTimer: clock.setTimer,
    appActivity: activity.activity,
    onSessionEnded: (accountId) => sessionEnded.push(accountId),
    onTap: (target) => taps.push(target),
    onPushArrived: () => {
      pushesArrived += 1;
    },
    rememberPromptDismissed: () => {
      promptDismissals += 1;
    },
  });
  return {
    net,
    device,
    clock,
    activity,
    push,
    taps,
    sessionEnded,
    promptDismissals: () => promptDismissals,
    pushesArrived: () => pushesArrived,
  };
};

const authOf = (entry: { readonly request: { readonly headers: Record<string, string> } }) =>
  entry.request.headers["authorization"];

describe("push rules", () => {
  it("takes only valid APNs or FCM token shapes, and picks the gateway by the run", () => {
    expect(isApnsDeviceToken(deviceToken)).toBe(true);
    expect(isApnsDeviceToken("AB".repeat(100))).toBe(true);
    expect(isApnsDeviceToken("ab".repeat(31))).toBe(false);
    expect(isApnsDeviceToken("a".repeat(201))).toBe(false);
    expect(isApnsDeviceToken(`${"ab".repeat(31)}zz`)).toBe(false);
    expect(isApnsDeviceToken(undefined)).toBe(false);
    expect(isFcmDeviceToken(fcmDeviceToken)).toBe(true);
    expect(isFcmDeviceToken("a".repeat(31))).toBe(false);
    expect(isFcmDeviceToken("a".repeat(32))).toBe(true);
    expect(isFcmDeviceToken("a".repeat(512))).toBe(true);
    expect(isFcmDeviceToken("a".repeat(513))).toBe(false);
    expect(isFcmDeviceToken("short")).toBe(false);
    expect(isFcmDeviceToken(`${fcmDeviceToken} space`)).toBe(false);
    expect(isFcmDeviceToken(undefined)).toBe(false);
    expect(isPushDeviceToken("ios", deviceToken)).toBe(true);
    expect(isPushDeviceToken("ios", fcmDeviceToken)).toBe(false);
    expect(isPushDeviceToken("android", fcmDeviceToken)).toBe(true);
    expect(isPushDeviceToken("android", "short")).toBe(false);
    expect(pushEnvironmentOf(true)).toBe("sandbox");
    expect(pushEnvironmentOf(false)).toBe("production");
  });

  it("registers and unregisters an Android FCM token preserving exact case", async () => {
    const { net, push } = setup({ devicePlatform: "android", token: fcmDeviceToken });
    push.bindAccount(ada);
    await settle();
    const post = net.next(`POST ${devicesPath}`);
    expect(post.body).toEqual({
      platform: "android",
      token: fcmDeviceToken,
      environment: "production",
      bundleId: "so.zeke.mobile",
    });
    post.answer(200, registered);
    await settle();
    expect(push.getSnapshot().registered).toBe(true);

    const removing = push.unregister(ada.token);
    await settle();
    const del = net.next(`DELETE ${devicesPath}`);
    expect(del.body).toEqual({
      platform: "android",
      token: fcmDeviceToken,
      environment: "production",
    });
    del.answer(200, unregistered);
    await removing;

    // Development Android build sends sandbox environment and rejects malformed tokens.
    const dev = setup({
      devicePlatform: "android",
      isDevRuntime: true,
      bundleId: "so.zeke.mobile.dev",
      token: fcmDeviceToken,
    });
    dev.push.bindAccount(ada);
    await settle();
    const devPost = dev.net.next(`POST ${devicesPath}`);
    expect(devPost.body).toEqual({
      platform: "android",
      token: fcmDeviceToken,
      environment: "sandbox",
      bundleId: "so.zeke.mobile.dev",
    });
    devPost.answer(200, registered);
    await settle();

    const invalid = setup({ devicePlatform: "android", token: "short" });
    invalid.push.bindAccount(ada);
    await settle();
    expect(invalid.net.requests).toHaveLength(0);
    expect(invalid.push.getSnapshot().problem).toMatch(/couldn't set up push notifications/i);
  });

  it("reads a tap's target only from UUIDs, and opens it at the message, a reply in its thread", () => {
    const target = pushTargetOf({ workspaceId, channelId, messageId, aps: {} });
    expect(target).toEqual({
      kind: "message",
      workspaceId,
      channelId,
      messageId,
      parentMessageId: null,
    });
    expect(target === undefined ? undefined : pushTargetPath(target)).toBe(
      `/channel/${channelId}?messageId=${messageId}`,
    );
    const reply = pushTargetOf({ workspaceId, channelId, messageId, parentMessageId });
    expect(reply === undefined ? undefined : pushTargetPath(reply)).toBe(
      `/channel/${channelId}/thread/${parentMessageId}?messageId=${messageId}`,
    );
    for (const data of [
      null,
      "text",
      { workspaceId, channelId },
      { workspaceId, channelId: "../sign-in", messageId },
      { workspaceId, channelId, messageId, parentMessageId: "x" },
      { kind: "file", workspaceId, channelId, messageId },
    ]) {
      expect(pushTargetOf(data)).toBeUndefined();
    }
  });

  it("reads a doc's tap, and opens the doc at its comment", () => {
    const commented = pushTargetOf({ kind: "doc", workspaceId, docId, commentId, aps: {} });
    expect(commented).toEqual({ kind: "doc", workspaceId, docId, commentId });
    expect(commented === undefined ? undefined : pushTargetPath(commented)).toBe(
      `/doc/${docId}?commentId=${commentId}`,
    );
    const linked = pushTargetOf({ kind: "doc", workspaceId, docId });
    expect(linked).toEqual({ kind: "doc", workspaceId, docId, commentId: null });
    expect(linked === undefined ? undefined : pushTargetPath(linked)).toBe(`/doc/${docId}`);
    for (const data of [
      { kind: "doc", workspaceId, docId: "../sign-in" },
      { kind: "doc", workspaceId, docId, commentId: "x" },
      { kind: "doc", docId, commentId },
      { kind: "doc", workspaceId: "w", docId },
      // A doc's ids under a message's keys are not a doc push.
      { workspaceId, docId, commentId },
    ]) {
      expect(pushTargetOf(data)).toBeUndefined();
    }
  });

  it("moves the doc on screen to a tap's comment instead of opening it twice", () => {
    const docPath = `/doc/${docId}`;
    expect(sameDocCommentOf(docPath, `${docPath}?commentId=${commentId}`)).toBe(commentId);
    expect(sameDocCommentOf(docPath, docPath)).toBeNull();
    expect(sameDocCommentOf(`/doc/${uuidOf(9, 8)}`, docPath)).toBeUndefined();
    expect(sameDocCommentOf(`/channel/${channelId}`, `/channel/${channelId}`)).toBeUndefined();
    expect(sameDocCommentOf("/inbox", docPath)).toBeUndefined();
  });

  it("keeps a banner quiet only for the exact channel, thread or doc on screen", () => {
    const inChannel: PushTarget = {
      kind: "message",
      workspaceId,
      channelId,
      messageId,
      parentMessageId: null,
    };
    const inThread: PushTarget = { ...inChannel, parentMessageId };
    const onDoc: PushTarget = { kind: "doc", workspaceId, docId, commentId };
    const channelFocus = { kind: "channel", channelId, parentMessageId: null } as const;
    expect(shouldPresent(inChannel, null)).toBe(true);
    expect(shouldPresent(inChannel, channelFocus)).toBe(false);
    expect(shouldPresent(inThread, channelFocus)).toBe(true);
    expect(shouldPresent(inThread, { ...channelFocus, parentMessageId })).toBe(false);
    expect(shouldPresent(inChannel, { ...channelFocus, channelId: uuidOf(9, 2) })).toBe(true);
    expect(shouldPresent(undefined, channelFocus)).toBe(true);
    // A doc's push is quiet only on that very doc; a message's push shows on a doc.
    expect(shouldPresent(onDoc, { kind: "doc", docId })).toBe(false);
    expect(shouldPresent({ ...onDoc, commentId: null }, { kind: "doc", docId })).toBe(false);
    expect(shouldPresent(onDoc, { kind: "doc", docId: uuidOf(9, 8) })).toBe(true);
    expect(shouldPresent(onDoc, channelFocus)).toBe(true);
    expect(shouldPresent(inChannel, { kind: "doc", docId })).toBe(true);
  });
});

describe("push controller", () => {
  it("registers the raw APNs token with this build's bundle ID and gateway", async () => {
    const { net, push } = setup({ isDevRuntime: true, bundleId: "so.zeke.mobile.dev" });
    push.bindAccount(ada);
    await settle();
    const post = net.next(`POST ${devicesPath}`);
    expect(authOf(post)).toBe("Bearer ada-token");
    expect(post.body).toEqual({
      platform: "ios",
      token: deviceToken,
      environment: "sandbox",
      bundleId: "so.zeke.mobile.dev",
    });
    post.answer(200, registered);
    await settle();
    expect(push.getSnapshot()).toMatchObject({ permission: "granted", registered: true });
    // The same binding again sends nothing.
    push.bindAccount({ ...ada });
    await settle();
    expect(net.asked(`POST ${devicesPath}`)).toHaveLength(1);
  });

  it("asks iOS only when the person turns pushes on, and never registers without permission", async () => {
    const { net, push, device, promptDismissals } = setup({ permission: "undetermined" });
    push.bindAccount(ada);
    await settle();
    expect(net.requests).toHaveLength(0);
    expect(push.getSnapshot().permission).toBe("undetermined");
    push.dismissPrompt();
    expect(push.getSnapshot().promptDismissed).toBe(true);
    expect(promptDismissals()).toBe(1);
    void push.requestPermission();
    await settle();
    net.next(`POST ${devicesPath}`).answer(200, registered);
    await settle();
    expect(push.getSnapshot()).toMatchObject({ permission: "granted", registered: true });
    expect(device.tokenReads()).toBe(1);
  });

  it("aborts a POST in flight when the account changes, and registers for the new one", async () => {
    const { net, push } = setup();
    push.bindAccount(ada);
    await settle();
    const adaPost = net.next(`POST ${devicesPath}`);
    push.bindAccount(bram);
    expect(adaPost.aborted()).toBe(true);
    await settle();
    const bramPost = net.next(`POST ${devicesPath}`);
    expect(authOf(bramPost)).toBe("Bearer bram-token");
    bramPost.answer(200, registered);
    await settle();
    expect(push.getSnapshot().registered).toBe(true);
    expect(net.asked(`DELETE ${devicesPath}`)).toHaveLength(0);
  });

  it("aborts a POST in flight on sign-out, then sends its DELETE", async () => {
    const { net, push } = setup();
    push.bindAccount(ada);
    await settle();
    const post = net.next(`POST ${devicesPath}`);
    const unregistering = push.unregister(ada.token);
    expect(post.aborted()).toBe(true);
    await settle();
    const del = net.next(`DELETE ${devicesPath}`);
    expect(authOf(del)).toBe("Bearer ada-token");
    expect(del.body).toEqual({ platform: "ios", token: deviceToken, environment: "production" });
    del.answer(200, unregistered);
    await unregistering;
    expect(push.getSnapshot().registered).toBe(false);
  });

  it("runs device writes one at a time: POST, then DELETE, then the next account's POST", async () => {
    const { net, push } = setup();
    push.bindAccount(ada);
    await settle();
    net.next(`POST ${devicesPath}`).answer(200, registered);
    await settle();
    const unregistering = push.unregister(ada.token);
    push.bindAccount(bram);
    await settle();
    const del = net.next(`DELETE ${devicesPath}`);
    // Bram's POST waits behind Ada's DELETE.
    expect(net.held(`POST ${devicesPath}`)).toHaveLength(0);
    del.answer(200, unregistered);
    await unregistering;
    await settle();
    const bramPost = net.next(`POST ${devicesPath}`);
    expect(authOf(bramPost)).toBe("Bearer bram-token");
    expect(net.requests.map((request) => request.method)).toEqual(["POST", "DELETE", "POST"]);
  });

  it("undoes a POST answered ok after the account changed, before the next write", async () => {
    const { net, push } = setup();
    push.bindAccount(ada);
    await settle();
    // The answer arrives in the same moment the person switches account.
    net.next(`POST ${devicesPath}`).answer(200, registered);
    push.bindAccount(bram);
    await settle();
    const cleanup = net.next(`DELETE ${devicesPath}`);
    expect(authOf(cleanup)).toBe("Bearer ada-token");
    expect(net.held(`POST ${devicesPath}`)).toHaveLength(0);
    cleanup.answer(200, unregistered);
    await settle();
    net.next(`POST ${devicesPath}`).answer(200, registered);
    await settle();
    // Ada's session is clean already: signing it out sends no second DELETE.
    const unregistering = push.unregister(ada.token);
    await unregistering;
    expect(net.asked(`DELETE ${devicesPath}`)).toHaveLength(1);
  });

  it("tries a failed cleanup DELETE again when that session signs out", async () => {
    const { net, push } = setup();
    push.bindAccount(ada);
    await settle();
    net.next(`POST ${devicesPath}`).answer(200, registered);
    push.bindAccount(bram);
    await settle();
    net.next(`DELETE ${devicesPath}`).answer(503, {});
    await settle();
    net.next(`POST ${devicesPath}`).answer(200, registered);
    await settle();
    const unregistering = push.unregister(ada.token);
    await settle();
    const retried = net.next(`DELETE ${devicesPath}`);
    expect(authOf(retried)).toBe("Bearer ada-token");
    retried.answer(200, unregistered);
    await unregistering;
  });

  it("caps a sign-out's wait, sending the DELETE at once halfway when an earlier write holds the queue", async () => {
    const { net, push, clock } = setup();
    push.bindAccount(ada);
    await settle();
    net.next(`POST ${devicesPath}`).answer(200, registered);
    push.bindAccount(bram);
    await settle();
    // Ada's cleanup DELETE hangs, holding the write queue.
    const stuck = net.next(`DELETE ${devicesPath}`);
    push.bindAccount(null);
    let done = false;
    const unregistering = push.unregister(bram.token);
    if (unregistering === null) {
      throw new Error("A phone with pushes unregisters.");
    }
    void unregistering.then(() => {
      done = true;
    });
    await settle();
    expect(net.held(`DELETE ${devicesPath}`)).toHaveLength(1);
    await clock.advance(Math.floor(unregisterTimeoutMs / 2) - 1);
    expect(net.held(`DELETE ${devicesPath}`)).toHaveLength(1);
    await clock.advance(1);
    const fallback = net.held(`DELETE ${devicesPath}`).find((entry) => entry !== stuck);
    expect(fallback === undefined ? undefined : authOf(fallback)).toBe("Bearer bram-token");
    fallback?.answer(200, unregistered);
    await settle();
    // The fallback answered, but the earlier write still holds the queue: no early end.
    expect(done).toBe(false);
    await clock.advance(unregisterTimeoutMs - Math.floor(unregisterTimeoutMs / 2) - 1);
    expect(done).toBe(false);
    await clock.advance(1);
    expect(done).toBe(true);
    // When the stuck write ends, the queued DELETE is skipped: the fallback cleaned that session.
    stuck.answer(200, unregistered);
    await settle();
    expect(net.asked(`DELETE ${devicesPath}`)).toHaveLength(2);
  });

  it("reads the token to unregister even when alerts were turned off in iOS Settings", async () => {
    const { net, push, device } = setup({ permission: "denied" });
    push.bindAccount(ada);
    await settle();
    expect(net.requests).toHaveLength(0);
    const unregistering = push.unregister(ada.token);
    await settle();
    expect(device.tokenReads()).toBe(1);
    net.next(`DELETE ${devicesPath}`).answer(200, unregistered);
    await unregistering;
  });

  it("answers null at once on a device without pushes", () => {
    const push = createPushController({
      api: createApiClient({
        serverOrigin,
        scheme: "zeke-mobile",
        fetch: () => Promise.reject(new Error("No network in this test.")),
      }),
      bundleId: "so.zeke.mobile",
      platform: noPushPlatform,
      setTimer: () => () => undefined,
      appActivity: fakeAppActivity().activity,
      onSessionEnded: () => undefined,
      onTap: () => undefined,
      onPushArrived: () => undefined,
      rememberPromptDismissed: () => undefined,
    });
    push.bindAccount(ada);
    expect(push.unregister(ada.token)).toBeNull();
    expect(push.getSnapshot().available).toBe(false);
  });

  it("keeps banners quiet for the screen in front, hears each tap once, and keeps the badge", async () => {
    const { push, device, taps, pushesArrived } = setup();
    device.setFirstTap({ id: "cold", data: { workspaceId, channelId, messageId } });
    push.start();
    await settle();
    device.tap({ id: "cold", data: { workspaceId, channelId, messageId } });
    device.tap({ id: "bad", data: { channelId } });
    device.tap({ id: "warm", data: { workspaceId, channelId, messageId, parentMessageId } });
    device.tap({ id: "doc", data: { kind: "doc", workspaceId, docId, commentId } });
    expect(taps).toEqual([
      { kind: "message", workspaceId, channelId, messageId, parentMessageId: null },
      { kind: "message", workspaceId, channelId, messageId, parentMessageId },
      { kind: "doc", workspaceId, docId, commentId },
    ]);

    const inChannel = { workspaceId, channelId, messageId };
    const inThread = { ...inChannel, parentMessageId };
    expect(device.presents(inChannel)).toBe(true);
    const releaseChannel = push.claimFocus({ kind: "channel", channelId, parentMessageId: null });
    expect(device.presents(inChannel)).toBe(false);
    expect(device.presents(inThread)).toBe(true);
    const releaseThread = push.claimFocus({ kind: "channel", channelId, parentMessageId });
    expect(device.presents(inThread)).toBe(false);
    expect(device.presents(inChannel)).toBe(true);
    releaseThread();
    expect(device.presents(inChannel)).toBe(false);
    releaseChannel();
    expect(device.presents(inChannel)).toBe(true);

    // The doc in front quiets its own pushes, never another doc's or a channel's.
    const onDoc = { kind: "doc", workspaceId, docId, commentId };
    const releaseDoc = push.claimFocus({ kind: "doc", docId });
    expect(device.presents(onDoc)).toBe(false);
    expect(device.presents({ ...onDoc, docId: uuidOf(9, 8) })).toBe(true);
    expect(device.presents(inChannel)).toBe(true);
    releaseDoc();
    expect(device.presents(onDoc)).toBe(true);

    // A push that arrives while the app is open asks for the badge again.
    const arrivedBefore = pushesArrived();
    device.presents(inChannel);
    expect(pushesArrived()).toBe(arrivedBefore + 1);

    // Always set: pushes may have changed the icon since the last count.
    push.syncBadge(3);
    push.syncBadge(3);
    push.syncBadge(0);
    expect(device.badges).toEqual([3, 3, 0]);
  });

  it("registers when the person comes back from turning notifications on in iOS Settings", async () => {
    const { net, push, device, activity } = setup({ permission: "denied" });
    push.start();
    push.bindAccount(ada);
    await settle();
    expect(push.getSnapshot().permission).toBe("denied");
    device.setPermission("granted");
    activity.set("background");
    activity.set("active");
    await settle();
    net.next(`POST ${devicesPath}`).answer(200, registered);
    await settle();
    expect(push.getSnapshot()).toMatchObject({ permission: "granted", registered: true });
  });

  it("says when registering failed, offers it again, and checks a session the server ended", async () => {
    const { net, push, sessionEnded } = setup();
    push.bindAccount(ada);
    await settle();
    net.next(`POST ${devicesPath}`).answer(503, {});
    await settle();
    expect(push.getSnapshot()).toMatchObject({ registered: false });
    expect(push.getSnapshot().problem).not.toBeNull();
    void push.retry();
    await settle();
    net.next(`POST ${devicesPath}`).answer(401, {});
    await settle();
    expect(sessionEnded).toEqual([ada.accountId]);
  });

  it("caps unregister even when iOS never answers readToken, and skips a late DELETE", async () => {
    const net = scriptedFetch(serverOrigin);
    const api = createApiClient({
      serverOrigin,
      scheme: "zeke-mobile",
      fetch: net.fetch,
      getRetries: 0,
      sleep: noWait,
    });
    const device = fakePushPlatform();
    const clock = fakeClock();
    let resolveToken: ((token: string) => void) | null = null;
    const push = createPushController({
      api,
      bundleId: "so.zeke.mobile",
      platform: {
        ...device.platform,
        readToken: () =>
          new Promise<string>((resolve) => {
            resolveToken = resolve;
          }),
      },
      setTimer: clock.setTimer,
      appActivity: fakeAppActivity().activity,
      onSessionEnded: () => undefined,
      onTap: () => undefined,
      onPushArrived: () => undefined,
      rememberPromptDismissed: () => undefined,
    });
    push.bindAccount(ada);
    await settle();
    let done = false;
    const unregistering = push.unregister(ada.token)?.then(() => {
      done = true;
    });
    await settle();
    expect(done).toBe(false);
    await clock.advance(unregisterTimeoutMs);
    await unregistering;
    expect(done).toBe(true);
    // Even if iOS later resolves readToken after timeout, no stale DELETE is sent.
    if (resolveToken !== null) {
      (resolveToken as (token: string) => void)(deviceToken);
    }
    await settle();
    expect(net.requests).toHaveLength(0);
  });
});
