import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { createApiClient } from "../src/lib/apiClient.ts";
import { type CacheDb, openCacheDb } from "../src/lib/cacheDb.ts";
import {
  laterFieldsOf,
  notificationSummary,
  pauseEndLabel,
  saveRequestOf,
  settingsValuesOf,
} from "../src/lib/notificationSettingsModel.ts";
import { appBadgeCount, channelRow, dmRows, tabBadges } from "../src/lib/sidebarModel.ts";
import { isRecord } from "../src/lib/wire.ts";
import { createNotificationSettingsController } from "../src/state/notificationSettingsController.ts";
import { createWorkspaceController, sidebarInputOf } from "../src/state/workspaceController.ts";
import { adaInAcme, fakeHub, workspaceSnapshot } from "./chatServer.ts";
import {
  acmeWorkspace,
  ada,
  bram,
  designWorkspace,
  fakeAppActivity,
  fakeClock,
  fakeFetch,
  fakeSockets,
  json,
  nodeSqliteDriver,
  noWait,
  type RecordedRequest,
  settle,
} from "./fakes.ts";
import { bramDm, generalChannel } from "./shellSamples.ts";

const serverOrigin = "https://work.zeke.so";
const settingsPath = "/api/me/notification-settings";
const workspacePath = `/api/workspaces/${acmeWorkspace.id}`;
const notifyPath = `${workspacePath}/channels/${generalChannel.id}/notification-setting`;

type Body = Record<string, unknown>;

/**
 * The account's settings route per account, and the workspace shell routes
 * a channel's own setting needs, with switches to hold or refuse a route.
 */
const notifyServer = () => {
  const tokens = new Map<string, string>([
    ["ada-token", ada.id],
    ["ada-token-2", ada.id],
    ["bram-token", bram.id],
  ]);
  const settings = new Map<string, Body>();
  const sequences: Array<Body> = [];
  const held = new Map<string, Array<() => void>>();
  const holding = new Set<string>();
  const refusing = new Map<string, Response>();

  const answer = (method: string, path: string, userId: string, body: Body): Response => {
    switch (`${method} ${path}`) {
      case `GET ${settingsPath}`:
        return json(200, settings.get(userId) ?? { _tag: "NotificationSettings", ...oldServer });
      case `PUT ${settingsPath}`: {
        const saved = { ...settings.get(userId), _tag: "NotificationSettings", ...body };
        settings.set(userId, saved);
        return json(200, saved);
      }
      case `PUT ${notifyPath}`:
        return json(200, {
          _tag: "ChannelNotifySaved",
          channelId: generalChannel.id,
          setting: body["setting"],
        });
      case `GET ${workspacePath}/channels`:
        return json(200, {
          _tag: "ChannelList",
          channels: [generalChannel],
          conversations: [bramDm],
          unlistedConversationIds: [],
        });
      case `GET ${workspacePath}/channel-sequences`:
        return json(200, {
          _tag: "ChannelSequences",
          channels: sequences,
          unlistedConversationIds: [],
        });
      case `GET ${workspacePath}/members`:
        return json(200, { _tag: "MemberList", members: [] });
      default:
        return json(404, {});
    }
  };

  const route = async (request: RecordedRequest): Promise<Response> => {
    const path = request.url.slice(serverOrigin.length);
    const userId = tokens.get(request.headers["authorization"]?.replace("Bearer ", "") ?? "");
    if (userId === undefined) {
      return json(401, {});
    }
    const key = `${request.method} ${path}`;
    if (holding.has(key)) {
      await new Promise<void>((resolve) => {
        held.set(key, [...(held.get(key) ?? []), resolve]);
      });
    }
    const refusal = refusing.get(key);
    if (refusal !== undefined) {
      return refusal.clone();
    }
    const parsed: unknown = request.body === undefined ? {} : JSON.parse(request.body);
    return answer(request.method, path, userId, isRecord(parsed) ? parsed : {});
  };

  return {
    route,
    settings,
    sequences,
    hold: (key: string) => {
      holding.add(key);
    },
    release: (key: string) => {
      holding.delete(key);
      for (const resolve of held.get(key) ?? []) {
        resolve();
      }
      held.delete(key);
    },
    refuse: (key: string, response: Response) => {
      refusing.set(key, response);
    },
    allow: (key: string) => {
      refusing.delete(key);
    },
  };
};

/** What a server from before `notifyReactions` and `pausedUntil` answers. */
const oldServer = {
  notifyAbout: "direct-and-mentions",
  showMessage: true,
  playSound: true,
} as const;

const localIso = (day: number, hour: number, minute = 0) =>
  new Date(2026, 11, day, hour, minute, 0, 0).toISOString();

const now = new Date(2026, 11, 9, 15, 0, 0, 0).getTime();

const settingsSetup = (server = notifyServer()) => {
  const { fetch, requests } = fakeFetch(server.route);
  const api = createApiClient({ serverOrigin, scheme: "zeke-mobile", fetch, sleep: noWait });
  const hub = fakeHub(workspaceSnapshot());
  const sessionEnded: Array<string> = [];
  const controller = createNotificationSettingsController({
    api,
    workspace: hub,
    onSessionEnded: (accountId) => sessionEnded.push(accountId),
    now: () => now,
  });
  controller.start();
  const saves = () =>
    requests
      .filter(({ method, url }) => method === "PUT" && url.endsWith(settingsPath))
      .map(({ body }) => JSON.parse(body ?? "{}") as unknown);
  const reads = () =>
    requests.filter(({ method, url }) => method === "GET" && url.endsWith(settingsPath)).length;
  return { server, hub, controller, requests, saves, reads, sessionEnded };
};

describe("account notification settings", () => {
  it("never writes fields an older server left out unless the person changes them", async () => {
    const setup = settingsSetup();
    setup.hub.bind(adaInAcme);
    await settle();
    expect(setup.controller.getSnapshot()).toMatchObject({
      status: "ready",
      settings: { ...oldServer, notifyReactions: true, pausedUntil: null },
    });

    await setup.controller.change({ notifyAbout: "all" });
    expect(setup.saves()).toEqual([{ ...oldServer, notifyAbout: "all" }]);

    await setup.controller.change({ notifyReactions: false });
    expect(setup.saves().at(-1)).toEqual({
      ...oldServer,
      notifyAbout: "all",
      notifyReactions: false,
    });
    expect(setup.controller.getSnapshot().settings?.notifyReactions).toBe(false);
  });

  it("saves every field a newer server sent, and resumes a pause with an explicit null", async () => {
    const server = notifyServer();
    server.settings.set(ada.id, {
      _tag: "NotificationSettings",
      ...oldServer,
      notifyReactions: false,
      pausedUntil: null,
    });
    const setup = settingsSetup(server);
    setup.hub.bind(adaInAcme);
    await settle();

    await setup.controller.pause("30-minutes");
    const halfHour = new Date(now + 30 * 60_000).toISOString();
    expect(setup.saves().at(-1)).toEqual({
      ...oldServer,
      notifyReactions: false,
      pausedUntil: halfHour,
    });
    expect(setup.controller.getSnapshot().settings?.pausedUntil).toBe(halfHour);
    expect(notificationSummary(setup.controller.getSnapshot().settings, now)).toBe(
      "Paused until 3:30 PM",
    );

    await setup.controller.pause("1-hour");
    expect(setup.controller.getSnapshot().settings?.pausedUntil).toBe(
      new Date(now + 60 * 60_000).toISOString(),
    );

    await setup.controller.resume();
    expect(setup.saves().at(-1)).toEqual({
      ...oldServer,
      notifyReactions: false,
      pausedUntil: null,
    });
    expect(notificationSummary(setup.controller.getSnapshot().settings, now)).toBe(
      "Direct messages and mentions",
    );
  });

  it("puts back what the server kept when a save is refused", async () => {
    const setup = settingsSetup();
    setup.hub.bind(adaInAcme);
    await settle();
    setup.server.refuse(`PUT ${settingsPath}`, json(503, {}));
    const saving = setup.controller.change({ playSound: false });
    expect(setup.controller.getSnapshot()).toMatchObject({
      saving: true,
      settings: { playSound: false },
    });
    expect(await saving).toMatchObject({ ok: false });
    expect(setup.controller.getSnapshot()).toMatchObject({
      saving: false,
      settings: { playSound: true },
      problem: "Zeke isn't available right now. Try again in a moment.",
    });
  });

  it("reads them again when another device saved them", async () => {
    const setup = settingsSetup();
    setup.hub.bind(adaInAcme);
    await settle();
    setup.server.settings.set(ada.id, {
      _tag: "NotificationSettings",
      ...oldServer,
      notifyAbout: "nothing",
      notifyReactions: true,
      pausedUntil: null,
    });
    setup.hub.emit({ _tag: "NotificationSettingsChanged" });
    await settle();
    expect(setup.controller.getSnapshot().settings?.notifyAbout).toBe("nothing");
    expect(setup.reads()).toBe(2);
  });

  it("serializes quick edits so an earlier save never overwrites a later one, and refreshes on reconnect", async () => {
    const setup = settingsSetup();
    setup.hub.bind(adaInAcme);
    await settle();

    setup.server.hold(`PUT ${settingsPath}`);
    const first = setup.controller.change({ playSound: false });
    await settle();
    // Only the first PUT is in flight; pause queues behind it and merges both changes.
    const second = setup.controller.pause("30-minutes");
    await settle();
    expect(setup.saves()).toHaveLength(1);

    setup.server.release(`PUT ${settingsPath}`);
    await Promise.all([first, second]);
    await settle();
    expect(setup.saves()).toHaveLength(2);
    expect(setup.saves()[1]).toMatchObject({
      playSound: false,
      pausedUntil: new Date(now + 30 * 60_000).toISOString(),
    });
    expect(setup.controller.getSnapshot().settings).toMatchObject({
      playSound: false,
      pausedUntil: new Date(now + 30 * 60_000).toISOString(),
    });

    // While disconnected, another device changes settings; reconnecting reloads them.
    setup.hub.setStatus("offline");
    setup.server.settings.set(ada.id, {
      _tag: "NotificationSettings",
      ...oldServer,
      notifyAbout: "all",
      notifyReactions: false,
      pausedUntil: null,
    });
    setup.hub.setStatus("connected");
    await settle();
    expect(setup.controller.getSnapshot().settings).toMatchObject({
      notifyAbout: "all",
      notifyReactions: false,
      pausedUntil: null,
    });
  });

  it("drops a read that a newer save overtook", async () => {
    const setup = settingsSetup();
    setup.hub.bind(adaInAcme);
    await settle();
    setup.server.hold(`GET ${settingsPath}`);
    setup.hub.emit({ _tag: "NotificationSettingsChanged" });
    await settle();
    await setup.controller.change({ showMessage: false });
    setup.server.settings.set(ada.id, { _tag: "NotificationSettings", ...oldServer });
    setup.server.release(`GET ${settingsPath}`);
    await settle();
    expect(setup.controller.getSnapshot().settings?.showMessage).toBe(false);
  });

  it("keeps each account's settings to itself, and one account's across its workspaces", async () => {
    const server = notifyServer();
    server.settings.set(bram.id, {
      _tag: "NotificationSettings",
      ...oldServer,
      notifyAbout: "all",
    });
    const setup = settingsSetup(server);
    server.hold(`GET ${settingsPath}`);
    setup.hub.bind(adaInAcme);
    await settle();
    // Ada's answer is late; Bram becomes active first.
    setup.hub.bind({ accountId: bram.id, workspaceId: designWorkspace.id, token: "bram-token" });
    expect(setup.controller.getSnapshot()).toMatchObject({ status: "loading", settings: null });
    server.release(`GET ${settingsPath}`);
    await settle();
    expect(setup.controller.getSnapshot().settings?.notifyAbout).toBe("all");

    setup.hub.bind({ accountId: bram.id, workspaceId: acmeWorkspace.id, token: "bram-token" });
    await settle();
    expect(setup.reads()).toBe(2);
    expect(setup.controller.getSnapshot().settings?.notifyAbout).toBe("all");

    setup.hub.bind(null);
    expect(setup.controller.getSnapshot()).toMatchObject({ status: "idle", settings: null });
  });

  it("reports a dead session", async () => {
    const setup = settingsSetup();
    setup.server.refuse(`GET ${settingsPath}`, json(401, {}));
    setup.hub.bind(adaInAcme);
    await settle();
    expect(setup.sessionEnded).toEqual([ada.id]);
    expect(setup.controller.getSnapshot().problem).toMatch(/Sign in again/);
  });
});

describe("notification settings model", () => {
  it("knows which later fields to send", () => {
    const old = { _tag: "NotificationSettings", ...oldServer } as const;
    expect(laterFieldsOf(old)).toEqual({ notifyReactions: false, pausedUntil: false });
    expect(saveRequestOf(settingsValuesOf(old), laterFieldsOf(old))).toEqual(oldServer);
    expect(
      saveRequestOf(
        { ...settingsValuesOf(old), pausedUntil: null },
        { notifyReactions: false, pausedUntil: true },
      ),
    ).toEqual({ ...oldServer, pausedUntil: null });
  });

  it("says when a pause ends, in the phone's time", () => {
    expect(pauseEndLabel(localIso(10, 9, 0), now)).toBe("tomorrow at 9:00 AM");
    expect(pauseEndLabel(localIso(9, 15, 30), now)).toBe("3:30 PM");
    expect(pauseEndLabel(localIso(12, 0, 5), now)).toBe("Dec 12 at 12:05 AM");
    // A pause that has ended says what the person is notified about again.
    expect(
      notificationSummary(
        {
          notifyAbout: "all",
          showMessage: true,
          playSound: true,
          notifyReactions: true,
          pausedUntil: localIso(9, 14, 0),
        },
        now,
      ),
    ).toBe("All new messages");
    expect(notificationSummary(null, now)).toBe("Notifications");
  });
});

const workspaceSetup = async (server = notifyServer(), cache?: CacheDb) => {
  const opened = cache ?? (await openCacheDb(nodeSqliteDriver(new DatabaseSync(":memory:"))));
  const { fetch, requests } = fakeFetch(server.route);
  const clock = fakeClock();
  const sockets = fakeSockets({ autoPong: true });
  const controller = createWorkspaceController({
    api: createApiClient({ serverOrigin, scheme: "zeke-mobile", fetch, sleep: noWait }),
    serverOrigin,
    cache: () => opened,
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
  const socket = () => {
    const last = sockets.last();
    if (last === undefined) {
      throw new Error("No socket was opened.");
    }
    return last;
  };
  return { server, controller, requests, cache: opened, socket };
};

describe("a channel's own notification setting", () => {
  it("reads the setting, greys a muted channel to its mentions, and keeps it in the cache", async () => {
    const server = notifyServer();
    server.sequences.push(
      {
        channelId: generalChannel.id,
        latestSequence: 9,
        lastReadSequence: 4,
        unreadCount: 5,
        mentionCount: 1,
        notifySetting: "nothing",
      },
      {
        channelId: bramDm.id,
        latestSequence: 3,
        lastReadSequence: 1,
        unreadCount: 2,
        mentionCount: 0,
        notifySetting: "usual",
      },
    );
    const { controller, cache } = await workspaceSetup(server);
    controller.bind(adaInAcme);
    await settle();
    const snapshot = controller.getSnapshot();
    expect([...snapshot.notify]).toEqual([[generalChannel.id, "nothing"]]);
    const row = channelRow(snapshot.channels[0] ?? generalChannel, sidebarInputOf(snapshot));
    expect(row).toMatchObject({ muted: true, unread: false, mentionCount: 1 });
    const badges = tabBadges(sidebarInputOf(snapshot), [], 3);
    expect(badges).toEqual({
      home: { unread: false, mentionCount: 1 },
      dms: { unread: true, mentionCount: 0 },
      inbox: { unread: true, mentionCount: 3 },
    });
    expect(appBadgeCount(sidebarInputOf(snapshot), snapshot.conversations, 3)).toBe(4);

    const rows = await cache.listChannels(ada.id, acmeWorkspace.id);
    expect(rows.find(({ id }) => id === generalChannel.id)?.notify).toBe("nothing");
    // The next launch opens muted from the cache, before the server answers.
    const offline = notifyServer();
    offline.hold(`GET ${workspacePath}/channels`);
    offline.hold(`GET ${workspacePath}/members`);
    const next = await workspaceSetup(offline, cache);
    next.controller.bind(adaInAcme);
    await settle();
    expect(next.controller.getSnapshot().notify.get(generalChannel.id)).toBe("nothing");
  });

  it("saves a channel's setting, and leaves it as it was when the server refuses", async () => {
    const { controller, server, requests } = await workspaceSetup();
    controller.bind(adaInAcme);
    await settle();
    expect(await controller.setChannelNotify(generalChannel.id, "mentions")).toEqual({
      ok: true,
      value: "mentions",
    });
    const put = requests.find(({ method, url }) => method === "PUT" && url.endsWith(notifyPath));
    expect(JSON.parse(put?.body ?? "{}")).toEqual({ setting: "mentions" });
    expect(controller.getSnapshot().notify.get(generalChannel.id)).toBe("mentions");

    server.refuse(
      `PUT ${notifyPath}`,
      json(403, { _tag: "WorkspaceActionNotAllowed", message: "Join the channel first." }),
    );
    expect(await controller.setChannelNotify(generalChannel.id, "nothing")).toEqual({
      ok: false,
      problem: "Join the channel first.",
    });
    expect(controller.getSnapshot().notify.get(generalChannel.id)).toBe("mentions");

    server.allow(`PUT ${notifyPath}`);
    await controller.setChannelNotify(generalChannel.id, "usual");
    expect(controller.getSnapshot().notify.has(generalChannel.id)).toBe(false);
  });

  it("follows a change from another device, over a list already in flight", async () => {
    const server = notifyServer();
    server.sequences.push({ channelId: generalChannel.id, latestSequence: 1 });
    const { controller, socket } = await workspaceSetup(server);
    controller.bind(adaInAcme);
    await settle();
    socket().open();
    await settle();
    server.hold(`GET ${workspacePath}/channel-sequences`);
    const refreshing = controller.refresh();
    await settle();
    socket().receive({
      _tag: "ChannelNotifyChanged",
      channelId: generalChannel.id,
      setting: "all",
    });
    expect(controller.getSnapshot().notify.get(generalChannel.id)).toBe("all");
    server.release(`GET ${workspacePath}/channel-sequences`);
    await refreshing;
    await settle();
    expect(controller.getSnapshot().notify.get(generalChannel.id)).toBe("all");

    const dms = dmRows(
      sidebarInputOf(controller.getSnapshot()),
      controller.getSnapshot().conversations,
    );
    expect(dms.map(({ muted }) => muted)).toEqual([false]);
  });
});
