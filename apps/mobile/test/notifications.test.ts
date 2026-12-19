import { DatabaseSync } from "node:sqlite";
import { channelNotifyValues, pausedUntilOf } from "@zeke/shared/notifySettings";
import { describe, expect, it } from "vitest";
import { createApiClient } from "../src/lib/apiClient.ts";
import { openCacheDb } from "../src/lib/cacheDb.ts";
import {
  channelNotifyShortLabels,
  pauseLabel,
  pushStatusOf,
  saveRequestOf,
  shownSettings,
} from "../src/lib/notificationSettingsModel.ts";
import { homeSections, defaultViewOptions, tabBadges } from "../src/lib/sidebarModel.ts";
import {
  readServerNotificationSettings,
  type ServerNotificationSettings,
} from "../src/lib/wire.ts";
import {
  createNotificationSettingsController,
  saveProblem,
} from "../src/state/notificationSettingsController.ts";
import {
  createWorkspaceController,
  sidebarInputOf,
  type WorkspaceBinding,
} from "../src/state/workspaceController.ts";
import {
  acmeWorkspace,
  ada,
  fakeAppActivity,
  fakeClock,
  fakeSockets,
  nodeSqliteDriver,
  noWait,
  scriptedFetch,
  settle,
} from "./fakes.ts";
import { generalChannel, slackDm } from "./shellSamples.ts";

const serverOrigin = "https://work.zeke.so";
const settingsPath = "/api/me/notification-settings";

const serverSettings = (change: Record<string, unknown> = {}) => ({
  _tag: "NotificationSettings",
  notifyAbout: "direct-and-mentions",
  showMessage: true,
  playSound: true,
  notifyReactions: true,
  pausedUntil: null,
  ...change,
});

const server = (body: unknown): ServerNotificationSettings => {
  const read = readServerNotificationSettings(body);
  if (read === undefined) {
    throw new Error("Not notification settings.");
  }
  return read;
};

describe("notification settings model", () => {
  it("shows a missing field as its default, and saves only what the server sent or the person changed", () => {
    const older = server({
      _tag: "NotificationSettings",
      notifyAbout: "all",
      showMessage: false,
      playSound: true,
    });
    expect(shownSettings(older)).toEqual({
      notifyAbout: "all",
      showMessage: false,
      playSound: true,
      notifyReactions: true,
      pausedUntil: null,
    });
    // An older server never hears of reactions or a pause it did not send.
    expect(saveRequestOf(older, { playSound: false })).toEqual({
      notifyAbout: "all",
      showMessage: false,
      playSound: false,
    });
    expect(saveRequestOf(older, { pausedUntil: null })).toEqual({
      notifyAbout: "all",
      showMessage: false,
      playSound: true,
      pausedUntil: null,
    });
  });

  it("hands back the fields of a newer server untouched", () => {
    const newer = server(serverSettings({ quietWeekends: true, digest: { hour: 9 } }));
    expect(newer.extra).toEqual({ quietWeekends: true, digest: { hour: 9 } });
    expect(saveRequestOf(newer, { showMessage: false })).toEqual({
      quietWeekends: true,
      digest: { hour: 9 },
      notifyAbout: "direct-and-mentions",
      showMessage: false,
      playSound: true,
      notifyReactions: true,
      pausedUntil: null,
    });
    // A field named like an object's prototype is never carried.
    const tricky = server(
      JSON.parse(
        '{"_tag":"NotificationSettings","notifyAbout":"all","showMessage":true,"playSound":true,"__proto__":{"polluted":1}}',
      ),
    );
    expect(Object.getPrototypeOf(tricky.extra)).toBe(Object.prototype);
    expect(saveRequestOf(tricky, {})).not.toHaveProperty("polluted");
  });

  it("says when a pause ends in the phone's own time, and nothing once it has", () => {
    // Built from local times, so the words are the same in every time zone.
    const now = new Date(2026, 11, 9, 10, 0).getTime();
    expect(pauseLabel(null, now)).toBeNull();
    expect(pauseLabel(new Date(2026, 11, 9, 9, 59).toISOString(), now)).toBeNull();
    expect(pauseLabel(new Date(2026, 11, 9, 10, 30).toISOString(), now)).toBe(
      "Paused until 10:30 AM",
    );
    expect(pauseLabel(new Date(2026, 11, 9, 23, 5).toISOString(), now)).toBe(
      "Paused until 11:05 PM",
    );
    expect(pauseLabel(pausedUntilOf("tomorrow", now), now)).toBe(
      "Paused until tomorrow at 9:00 AM",
    );
    expect(pauseLabel(new Date(2026, 11, 12, 0, 5).toISOString(), now)).toBe(
      "Paused until Sat, Dec 12 at 12:05 AM",
    );
  });

  it("offers the one push action that helps", () => {
    const base = { available: true, registered: false, registering: false } as const;
    expect(pushStatusOf({ ...base, available: false, permission: null })).toEqual({
      message: "Push notifications aren't available on this device.",
      action: null,
    });
    expect(pushStatusOf({ ...base, permission: "undetermined" }).action).toEqual({
      kind: "request",
      label: "Turn on",
    });
    expect(pushStatusOf({ ...base, permission: "denied" })).toEqual({
      message: "Notifications for Zeke are off in device settings.",
      action: {
        kind: "open-settings",
        label: "Open Settings",
      },
    });
    expect(pushStatusOf({ ...base, permission: "granted" }).action).toEqual({
      kind: "retry",
      label: "Try again",
    });
    expect(pushStatusOf({ ...base, permission: "granted", registering: true }).action).toBeNull();
    expect(pushStatusOf({ ...base, permission: "granted", registered: true })).toEqual({
      message: "This phone gets push notifications.",
      action: null,
    });
  });
});

const settingsSetup = async () => {
  const net = scriptedFetch(serverOrigin);
  const api = createApiClient({
    serverOrigin,
    scheme: "zeke-mobile",
    fetch: net.fetch,
    getRetries: 0,
    sleep: noWait,
  });
  const sessionEnded: Array<string> = [];
  const controller = createNotificationSettingsController({
    api,
    onSessionEnded: (accountId) => sessionEnded.push(accountId),
  });
  const shown: Array<ReturnType<typeof controller.getSnapshot>["settings"]> = [];
  controller.subscribe(() => shown.push(controller.getSnapshot().settings));
  controller.bind({ accountId: ada.id, token: "token-1" });
  controller.ensureLoaded();
  await settle();
  net.next(`GET ${settingsPath}`).answer(200, serverSettings({ futureField: "kept" }));
  await settle();
  expect(controller.getSnapshot()).toMatchObject({ status: "ready", saving: false });
  return { net, controller, shown, sessionEnded };
};

describe("notification settings controller", () => {
  it("keeps every quick edit through a save in flight and a settings notice, one PUT at a time", async () => {
    const { net, controller, shown } = await settingsSetup();
    controller.edit({ showMessage: false });
    await settle();
    const first = net.next(`PUT ${settingsPath}`);
    expect(first.body).toMatchObject({ showMessage: false, playSound: true, futureField: "kept" });

    // Another device saved: read again only once this phone's saves are done.
    controller.heard({ _tag: "NotificationSettingsChanged" });
    controller.liveStatus("reconnecting");
    controller.liveStatus("connected");
    controller.edit({ playSound: false });
    controller.edit({ notifyAbout: "all" });
    await settle();
    expect(net.held(`PUT ${settingsPath}`)).toHaveLength(1);
    expect(net.held(`GET ${settingsPath}`)).toHaveLength(0);
    expect(controller.getSnapshot().settings).toMatchObject({
      showMessage: false,
      playSound: false,
      notifyAbout: "all",
    });

    first.answer(200, serverSettings({ showMessage: false, futureField: "kept" }));
    await settle();
    // Edits 2 and 3 still show after the first save's answer, and go together next.
    expect(controller.getSnapshot().settings).toMatchObject({
      showMessage: false,
      playSound: false,
      notifyAbout: "all",
    });
    const second = net.next(`PUT ${settingsPath}`);
    expect(second.body).toMatchObject({
      showMessage: false,
      playSound: false,
      notifyAbout: "all",
      futureField: "kept",
    });
    expect(net.held(`GET ${settingsPath}`)).toHaveLength(0);
    second.answer(
      200,
      serverSettings({ showMessage: false, playSound: false, notifyAbout: "all" }),
    );
    await settle();
    // Then one clean read, for the notice and the reconnect it held back.
    net
      .next(`GET ${settingsPath}`)
      .answer(200, serverSettings({ showMessage: false, playSound: false, notifyAbout: "all" }));
    await settle();
    expect(net.asked(`PUT ${settingsPath}`)).toHaveLength(2);
    expect(net.asked(`GET ${settingsPath}`)).toHaveLength(2);
    expect(controller.getSnapshot()).toMatchObject({
      saving: false,
      settings: { showMessage: false, playSound: false, notifyAbout: "all" },
    });
    // Once edited, nothing shown ever went back to an older value.
    const afterFirstEdit = shown.slice(shown.findIndex((value) => value?.showMessage === false));
    expect(afterFirstEdit.every((value) => value?.showMessage === false)).toBe(true);
  });

  it("drops a read that was in flight when an edit started, then reads once more", async () => {
    const { net, controller, shown } = await settingsSetup();
    controller.heard({ _tag: "NotificationSettingsChanged" });
    await settle();
    const staleRead = net.next(`GET ${settingsPath}`);
    controller.edit({ playSound: false });
    await settle();
    const save = net.next(`PUT ${settingsPath}`);
    // The read answers with what the server had before the save.
    staleRead.answer(200, serverSettings());
    await settle();
    expect(controller.getSnapshot().settings?.playSound).toBe(false);
    save.answer(200, serverSettings({ playSound: false }));
    await settle();
    net.next(`GET ${settingsPath}`).answer(200, serverSettings({ playSound: false }));
    await settle();
    const afterEdit = shown.slice(shown.findIndex((value) => value?.playSound === false));
    expect(afterEdit.every((value) => value?.playSound === false)).toBe(true);
  });

  it("reads again when a read that overlapped a save answers after it", async () => {
    const { net, controller } = await settingsSetup();
    controller.heard({ _tag: "NotificationSettingsChanged" });
    await settle();
    const staleRead = net.next(`GET ${settingsPath}`);
    controller.edit({ showMessage: false });
    await settle();
    net.next(`PUT ${settingsPath}`).answer(200, serverSettings({ showMessage: false }));
    await settle();
    staleRead.answer(200, serverSettings());
    await settle();
    expect(controller.getSnapshot().settings?.showMessage).toBe(false);
    net.next(`GET ${settingsPath}`).answer(200, serverSettings({ showMessage: false }));
    await settle();
    expect(controller.getSnapshot().settings?.showMessage).toBe(false);
  });

  it("reads again on a live reconnect, and not before a screen asked", async () => {
    const net = scriptedFetch(serverOrigin);
    const controller = createNotificationSettingsController({
      api: createApiClient({
        serverOrigin,
        scheme: "zeke-mobile",
        fetch: net.fetch,
        getRetries: 0,
      }),
      onSessionEnded: () => undefined,
    });
    controller.bind({ accountId: ada.id, token: "token-1" });
    controller.heard({ _tag: "NotificationSettingsChanged" });
    controller.liveStatus("connected");
    await settle();
    expect(net.requests).toHaveLength(0);
    controller.ensureLoaded();
    await settle();
    net.next(`GET ${settingsPath}`).answer(200, serverSettings());
    await settle();
    controller.liveStatus("reconnecting");
    controller.liveStatus("connected");
    await settle();
    net.next(`GET ${settingsPath}`).answer(200, serverSettings({ playSound: false }));
    await settle();
    expect(controller.getSnapshot().settings?.playSound).toBe(false);
  });

  it("never overlaps a PUT of an earlier token with this one's reads or saves", async () => {
    const { net, controller } = await settingsSetup();
    controller.edit({ showMessage: false });
    await settle();
    const oldSave = net.next(`PUT ${settingsPath}`);
    expect(oldSave.request.headers["authorization"]).toBe("Bearer token-1");
    controller.bind({ accountId: ada.id, token: "token-2" });
    expect(controller.getSnapshot()).toMatchObject({ status: "idle", settings: null });
    await settle();
    // The new binding reads only after the old PUT is answered.
    expect(net.held(`GET ${settingsPath}`)).toHaveLength(0);
    oldSave.answer(200, serverSettings({ showMessage: false }));
    await settle();
    const read = net.next(`GET ${settingsPath}`);
    expect(read.request.headers["authorization"]).toBe("Bearer token-2");
    read.answer(200, serverSettings({ showMessage: false }));
    await settle();
    expect(controller.getSnapshot().settings?.showMessage).toBe(false);
    controller.edit({ playSound: false });
    await settle();
    expect(net.next(`PUT ${settingsPath}`).request.headers["authorization"]).toBe("Bearer token-2");
  });

  it("drops another account's settings at once and never shows its late answer", async () => {
    const { net, controller } = await settingsSetup();
    controller.edit({ notifyAbout: "nothing" });
    await settle();
    const adaSave = net.next(`PUT ${settingsPath}`);
    controller.bind({ accountId: "bramUser02", token: "bram-token" });
    controller.ensureLoaded();
    await settle();
    adaSave.answer(200, serverSettings({ notifyAbout: "nothing" }));
    await settle();
    net.next(`GET ${settingsPath}`).answer(200, serverSettings({ notifyAbout: "all" }));
    await settle();
    expect(controller.getSnapshot().settings?.notifyAbout).toBe("all");
  });

  it("puts back a refused save, says so, and keeps later edits", async () => {
    const { net, controller, sessionEnded } = await settingsSetup();
    controller.edit({ showMessage: false });
    await settle();
    const refused = net.next(`PUT ${settingsPath}`);
    controller.edit({ playSound: false });
    refused.answer(503, {});
    await settle();
    expect(controller.getSnapshot()).toMatchObject({
      problem: saveProblem,
      settings: { showMessage: true, playSound: false },
    });
    net.next(`PUT ${settingsPath}`).answer(401, {});
    await settle();
    expect(sessionEnded).toEqual([ada.id]);
  });
});

const adaInAcme: WorkspaceBinding = {
  accountId: ada.id,
  workspaceId: acmeWorkspace.id,
  token: "ada-token",
};
const workspacePath = `/api/workspaces/${acmeWorkspace.id}`;
const generalNotifyPath = `${workspacePath}/channels/${generalChannel.id}/notification-setting`;

const sequencesWith = (notifySetting: string) => ({
  _tag: "ChannelSequences",
  channels: [
    {
      channelId: generalChannel.id,
      latestSequence: 3,
      lastReadSequence: 1,
      unreadCount: 2,
      mentionCount: 1,
      notifySetting,
    },
  ],
  unlistedConversationIds: [],
});

const workspaceSetup = async () => {
  const net = scriptedFetch(serverOrigin);
  const cache = await openCacheDb(nodeSqliteDriver(new DatabaseSync(":memory:")));
  const sockets = fakeSockets({ autoPong: true });
  const clock = fakeClock();
  const controller = createWorkspaceController({
    api: createApiClient({
      serverOrigin,
      scheme: "zeke-mobile",
      fetch: net.fetch,
      sleep: noWait,
      getRetries: 0,
    }),
    serverOrigin,
    cache: () => cache,
    live: {
      openSocket: sockets.openSocket,
      appActivity: fakeAppActivity().activity,
      setTimer: clock.setTimer,
      random: () => 0.5,
    },
    now: clock.now,
    onSessionEnded: () => undefined,
    onWorkspacesChanged: () => undefined,
  });
  controller.bind(adaInAcme);
  await settle();
  net.next(`GET ${workspacePath}/members`).answer(200, { _tag: "MemberList", members: [] });
  net.next(`GET ${workspacePath}/channels`).answer(200, {
    _tag: "ChannelList",
    channels: [generalChannel],
    conversations: [slackDm],
    unlistedConversationIds: [],
  });
  await settle();
  net.next(`GET ${workspacePath}/channel-sequences`).answer(200, sequencesWith("mentions"));
  await settle();
  return { net, cache, controller, sockets };
};

describe("a channel's own notification setting", () => {
  it("reads it with the read state, keeps it in the cache, and mutes a row while keeping its mentions", async () => {
    const { controller, cache } = await workspaceSetup();
    expect(controller.getSnapshot().notify.get(generalChannel.id)).toBe("mentions");
    const rows = await cache.listChannels(ada.id, acmeWorkspace.id);
    expect(rows.find(({ id }) => id === generalChannel.id)?.notify).toBe("mentions");

    const muted = sidebarInputOf({
      ...controller.getSnapshot(),
      notify: new Map([[generalChannel.id, "nothing"]]),
    });
    // A mention still lifts the muted channel into Home's Unread.
    const [unread] = homeSections(muted, defaultViewOptions);
    expect(unread?.key).toBe("unread");
    expect(unread?.rows[0]).toMatchObject({ muted: true, unread: false, mentionCount: 1 });
    expect(tabBadges(muted, [], 0).home).toEqual({ unread: false, mentionCount: 1 });
    // "Unreads only" keeps a muted row only for its mentions.
    const [kept] = homeSections(muted, { ...defaultViewOptions, filter: "unreads" });
    expect(kept?.rows.map(({ id }) => id)).toEqual([generalChannel.id]);
  });

  it("changes it at once, and an older read state answer never undoes it", async () => {
    const { net, controller, cache } = await workspaceSetup();
    void controller.refresh();
    await settle();
    net.next(`GET ${workspacePath}/members`).answer(200, { _tag: "MemberList", members: [] });
    net.next(`GET ${workspacePath}/channels`).answer(200, {
      _tag: "ChannelList",
      channels: [generalChannel],
      conversations: [slackDm],
      unlistedConversationIds: [],
    });
    await settle();
    const staleSequences = net.next(`GET ${workspacePath}/channel-sequences`);

    const saving = controller.setChannelNotify(generalChannel.id, "nothing");
    expect(controller.getSnapshot().notify.get(generalChannel.id)).toBe("nothing");
    await settle();
    const put = net.next(`PUT ${generalNotifyPath}`);
    expect(put.body).toEqual({ setting: "nothing" });
    staleSequences.answer(200, sequencesWith("mentions"));
    await settle();
    expect(controller.getSnapshot().notify.get(generalChannel.id)).toBe("nothing");

    // A read state asked after the change but answered before it is saved leaves it too.
    void controller.refresh();
    await settle();
    net.next(`GET ${workspacePath}/members`).answer(200, { _tag: "MemberList", members: [] });
    net.next(`GET ${workspacePath}/channels`).answer(200, {
      _tag: "ChannelList",
      channels: [generalChannel],
      conversations: [slackDm],
      unlistedConversationIds: [],
    });
    await settle();
    net.next(`GET ${workspacePath}/channel-sequences`).answer(200, sequencesWith("mentions"));
    await settle();
    expect(controller.getSnapshot().notify.get(generalChannel.id)).toBe("nothing");

    put.answer(200, {
      _tag: "ChannelNotifySaved",
      channelId: generalChannel.id,
      setting: "nothing",
    });
    expect(await saving).toEqual({ ok: true, value: undefined });
    await settle();
    const rows = await cache.listChannels(ada.id, acmeWorkspace.id);
    expect(rows.find(({ id }) => id === generalChannel.id)?.notify).toBe("nothing");
  });

  it("follows another device at once, and goes back when the server refuses", async () => {
    const { net, controller, sockets } = await workspaceSetup();
    const socket = sockets.last();
    socket?.open();
    socket?.receive({ _tag: "Hello", protocolVersion: 1, people: [] });
    socket?.receive({ _tag: "ChannelNotifyChanged", channelId: generalChannel.id, setting: "all" });
    expect(controller.getSnapshot().notify.get(generalChannel.id)).toBe("all");

    const refused = controller.setChannelNotify(generalChannel.id, "nothing");
    await settle();
    net.next(`PUT ${generalNotifyPath}`).answer(503, {});
    expect(await refused).toMatchObject({ ok: false });
    expect(controller.getSnapshot().notify.get(generalChannel.id)).toBe("all");

    // A refusal never undoes a later change heard live.
    const late = controller.setChannelNotify(generalChannel.id, "mentions");
    await settle();
    socket?.receive({
      _tag: "ChannelNotifyChanged",
      channelId: generalChannel.id,
      setting: "nothing",
    });
    net.next(`PUT ${generalNotifyPath}`).answer(503, {});
    await late;
    expect(controller.getSnapshot().notify.get(generalChannel.id)).toBe("nothing");
  });

  it("serializes quick changes per channel, coalescing middle taps, and rolls back on failure", async () => {
    const { net, controller } = await workspaceSetup();
    expect(controller.getSnapshot().notify.get(generalChannel.id)).toBe("mentions");

    // Three quick taps send strictly one PUT at a time: "all", then "nothing" (skipping "usual").
    const tap1 = controller.setChannelNotify(generalChannel.id, "all");
    const tap2 = controller.setChannelNotify(generalChannel.id, "usual");
    const tap3 = controller.setChannelNotify(generalChannel.id, "nothing");
    await settle();
    expect(controller.getSnapshot().notify.get(generalChannel.id)).toBe("nothing");
    expect(net.held(`PUT ${generalNotifyPath}`)).toHaveLength(1);
    const putAll = net.next(`PUT ${generalNotifyPath}`);
    expect(putAll.body).toEqual({ setting: "all" });
    putAll.answer(200, {
      _tag: "ChannelNotifySaved",
      channelId: generalChannel.id,
      setting: "all",
    });
    await settle();
    expect(net.held(`PUT ${generalNotifyPath}`)).toHaveLength(1);
    const putNothing = net.next(`PUT ${generalNotifyPath}`);
    expect(putNothing.body).toEqual({ setting: "nothing" });
    putNothing.answer(200, {
      _tag: "ChannelNotifySaved",
      channelId: generalChannel.id,
      setting: "nothing",
    });
    expect(await Promise.all([tap1, tap2, tap3])).toEqual([
      { ok: true, value: undefined },
      { ok: true, value: undefined },
      { ok: true, value: undefined },
    ]);
    expect(controller.getSnapshot().notify.get(generalChannel.id)).toBe("nothing");

    // Two consecutive failed changes roll back to the last server-confirmed setting ("nothing").
    const fail1 = controller.setChannelNotify(generalChannel.id, "all");
    const fail2 = controller.setChannelNotify(generalChannel.id, "mentions");
    await settle();
    expect(controller.getSnapshot().notify.get(generalChannel.id)).toBe("mentions");
    expect(net.held(`PUT ${generalNotifyPath}`)).toHaveLength(1);
    net.next(`PUT ${generalNotifyPath}`).answer(503, {});
    await settle();
    expect(controller.getSnapshot().notify.get(generalChannel.id)).toBe("mentions");
    net.next(`PUT ${generalNotifyPath}`).answer(503, {});
    const [r1, r2] = await Promise.all([fail1, fail2]);
    expect(r1.ok).toBe(false);
    expect(r2.ok).toBe(false);
    expect(controller.getSnapshot().notify.get(generalChannel.id)).toBe("nothing");
  });

  it("reconciles with the server if another device changes the setting while a save is in flight", async () => {
    const { net, controller, sockets } = await workspaceSetup();
    const socket = sockets.last();
    socket?.open();
    socket?.receive({ _tag: "Hello", protocolVersion: 1, people: [] });

    const saving = controller.setChannelNotify(generalChannel.id, "all");
    await settle();
    const put = net.next(`PUT ${generalNotifyPath}`);
    // Another device mutes the channel after the phone's PUT, before the phone hears its response.
    socket?.receive({
      _tag: "ChannelNotifyChanged",
      channelId: generalChannel.id,
      setting: "nothing",
    });
    put.answer(200, {
      _tag: "ChannelNotifySaved",
      channelId: generalChannel.id,
      setting: "all",
    });
    expect(await saving).toEqual({ ok: true, value: undefined });
    await settle();
    // Draining after a differing live notice reconciles with the server's final setting.
    net.next(`GET ${workspacePath}/channel-sequences`).answer(200, sequencesWith("nothing"));
    await settle();
    expect(controller.getSnapshot().notify.get(generalChannel.id)).toBe("nothing");
  });
});

describe("a place's own notification setting", () => {
  it("names every choice in a word for the header's options", () => {
    expect(channelNotifyValues.map((choice) => channelNotifyShortLabels[choice])).toEqual([
      "Usual",
      "Every message",
      "Mentions",
      "Muted",
    ]);
  });
});
