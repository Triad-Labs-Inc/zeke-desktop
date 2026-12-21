import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { createApiClient } from "../src/lib/apiClient.ts";
import { type CacheDb, openCacheDb } from "../src/lib/cacheDb.ts";
import { isRecord } from "../src/lib/wire.ts";
import {
  createWorkspaceController,
  type WorkspaceBinding,
} from "../src/state/workspaceController.ts";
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
import {
  bramDm,
  designChannel,
  generalChannel,
  groupConversation,
  notesConversation,
  partnersChannel,
  slackDm,
} from "./shellSamples.ts";

const serverOrigin = "https://work.zeke.so";

type Body = Record<string, unknown>;

/**
 * Our server's workspace shell routes, per workspace, with a switch for
 * going offline and a way to hold one route's answer until the test lets
 * it go.
 */
const fakeServer = () => {
  const lists = new Map<
    string,
    { channels: Array<Body>; conversations: Array<Body>; hidden: Array<Body> }
  >();
  const sequences = new Map<string, Array<Body>>();
  const members = new Map<string, Array<Body>>();
  const tokens = new Map<string, string>([
    ["ada-token", ada.id],
    ["bram-token", bram.id],
  ]);
  const held = new Map<string, Array<() => void>>();
  const holding = new Set<string>();
  const refusing = new Map<string, Response>();
  let offline = false;

  const answer = (method: string, path: string, workspaceId: string, body: Body): Response => {
    const list = lists.get(workspaceId) ?? { channels: [], conversations: [], hidden: [] };
    const tail = path.slice(`/api/workspaces/${workspaceId}`.length);
    switch (`${method} ${tail}`) {
      case "GET /channels":
        return json(200, {
          _tag: "ChannelList",
          channels: list.channels,
          conversations: list.conversations,
          unlistedConversationIds: list.hidden.map(({ id }) => id),
          hiddenConversations: list.hidden,
        });
      case "GET /channel-sequences":
        return json(200, {
          _tag: "ChannelSequences",
          channels: sequences.get(workspaceId) ?? [],
          unlistedConversationIds: [],
        });
      case "GET /members":
        return json(200, { _tag: "MemberList", members: members.get(workspaceId) ?? [] });
      case "GET /conversation-candidates":
        return json(200, { _tag: "ConversationCandidateList", people: [] });
      case "POST /conversations/find":
        return json(200, {
          _tag: "FoundConversation",
          conversation:
            list.conversations.find(
              (conversation) =>
                JSON.stringify(body["userIds"]) === JSON.stringify([bram.id]) &&
                conversation["id"] === bramDm.id,
            ) ?? null,
        });
      case "POST /conversations":
        list.conversations.push(groupConversation);
        return json(200, {
          _tag: "OpenedConversation",
          conversation: groupConversation,
          created: true,
        });
      default: {
        const hide = /^\/conversations\/([^/]+)\/hide$/.exec(tail);
        if (method === "POST" && hide !== null) {
          const moved = list.conversations.find(({ id }) => id === hide[1]);
          list.conversations = list.conversations.filter(({ id }) => id !== hide[1]);
          if (moved !== undefined) {
            list.hidden.push(moved);
          }
          return json(200, { _tag: "ConversationHidden" });
        }
        const favorite = /^\/channels\/([^/]+)\/favorite$/.exec(tail);
        if (method === "PUT" && favorite !== null) {
          return json(200, {
            _tag: "ChannelFavoriteSaved",
            channelId: favorite[1],
            favorite: body["favorite"],
          });
        }
        return json(404, {});
      }
    }
  };

  const route = async (request: RecordedRequest): Promise<Response> => {
    if (offline) {
      throw new TypeError("Network request failed");
    }
    const path = request.url.slice(serverOrigin.length);
    const user = tokens.get(request.headers["authorization"]?.replace("Bearer ", "") ?? "");
    if (user === undefined) {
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
    const workspaceId = /^\/api\/workspaces\/([^/]+)/.exec(path)?.[1] ?? "";
    const parsed: unknown = request.body === undefined ? {} : JSON.parse(request.body);
    const body: Body = isRecord(parsed) ? parsed : {};
    return answer(request.method, path, workspaceId, body);
  };

  return {
    route,
    lists,
    sequences,
    members,
    tokens,
    setOffline: (value: boolean) => {
      offline = value;
    },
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
  };
};

const setup = async (
  options: { readonly server?: ReturnType<typeof fakeServer>; readonly cache?: CacheDb } = {},
) => {
  const server = options.server ?? fakeServer();
  if (options.server === undefined) {
    server.lists.set(acmeWorkspace.id, {
      channels: [generalChannel, designChannel, partnersChannel],
      conversations: [notesConversation, bramDm, groupConversation],
      hidden: [slackDm],
    });
    server.sequences.set(acmeWorkspace.id, [
      {
        channelId: generalChannel.id,
        latestSequence: 5,
        lastReadSequence: 3,
        unreadCount: 2,
        mentionCount: 0,
      },
      {
        channelId: bramDm.id,
        latestSequence: 2,
        lastReadSequence: 2,
        unreadCount: 0,
        mentionCount: 0,
      },
    ]);
    server.members.set(acmeWorkspace.id, [
      {
        _tag: "Member",
        userId: bram.id,
        name: bram.name,
        email: bram.email,
        image: null,
        role: "member",
        accessEndsAt: null,
        joinedAt: "2026-01-01T00:00:00.000Z",
      },
    ]);
  }
  const cache =
    options.cache ?? (await openCacheDb(nodeSqliteDriver(new DatabaseSync(":memory:"))));
  const { fetch, requests } = fakeFetch(server.route);
  const clock = fakeClock();
  const sockets = fakeSockets({ autoPong: true });
  const activity = fakeAppActivity();
  const events = { sessionEnded: [] as Array<string>, workspacesChanged: 0 };
  const controller = createWorkspaceController({
    api: createApiClient({
      serverOrigin,
      scheme: "zeke-mobile",
      fetch,
      sleep: noWait,
      getRetries: 0,
    }),
    serverOrigin,
    cache: () => cache,
    live: {
      openSocket: sockets.openSocket,
      appActivity: activity.activity,
      setTimer: clock.setTimer,
      random: () => 0.5,
    },
    now: clock.now,
    onSessionEnded: (accountId) => events.sessionEnded.push(accountId),
    onWorkspacesChanged: () => {
      events.workspacesChanged += 1;
    },
  });
  const socket = () => {
    const last = sockets.last();
    if (last === undefined) {
      throw new Error("No socket was opened.");
    }
    return last;
  };
  return { server, cache, controller, requests, clock, sockets, socket, events };
};

const adaInAcme: WorkspaceBinding = {
  accountId: ada.id,
  workspaceId: acmeWorkspace.id,
  token: "ada-token",
};

const names = (controller: ReturnType<typeof createWorkspaceController>) => {
  const snapshot = controller.getSnapshot();
  return {
    channels: snapshot.channels.map(({ name }) => name),
    conversations: snapshot.conversations.map(({ id }) => id),
    hidden: snapshot.hiddenConversations.map(({ id }) => id),
  };
};

describe("workspace controller", () => {
  it("loads channels, read state and people, and keeps them in the cache", async () => {
    const { controller, cache } = await setup();
    controller.bind(adaInAcme);
    expect(controller.getSnapshot().status).toBe("loading");
    await settle();
    const snapshot = controller.getSnapshot();
    expect(snapshot).toMatchObject({
      status: "ready",
      problem: null,
      workspaceId: acmeWorkspace.id,
    });
    expect(names(controller)).toEqual({
      channels: ["general", "design", "partners"],
      conversations: [notesConversation.id, bramDm.id, groupConversation.id],
      hidden: [slackDm.id],
    });
    expect(snapshot.readState.get(generalChannel.id)).toMatchObject({
      unreadCount: 2,
      latestSequence: 5,
    });
    expect(snapshot.members.map(({ name }) => name)).toEqual(["Bram"]);
    const rows = await cache.listChannels(ada.id, acmeWorkspace.id);
    expect(rows.map(({ id, isHidden }) => [id, isHidden])).toContainEqual([slackDm.id, true]);
    expect(rows.find(({ id }) => id === generalChannel.id)).toMatchObject({
      unreadCount: 2,
      lastReadSequence: 3,
    });
  });

  it("shows a member write's answer at once, and drops a list of people asked for before it", async () => {
    const { controller, server, cache } = await setup();
    controller.bind(adaInAcme);
    await settle();
    const membersPath = `GET /api/workspaces/${acmeWorkspace.id}/members`;
    const before = controller.getSnapshot().members[0];
    if (before === undefined) {
      throw new Error("Bram should be listed.");
    }
    // A list asked for before the write, which still says Bram is a member.
    server.hold(membersPath);
    void controller.refresh();
    await settle();
    const guest = { ...before, role: "guest" as const, accessEndsAt: "2027-01-31T23:59:59.999Z" };
    controller.putMember(guest);
    expect(controller.getSnapshot().members).toEqual([guest]);
    // The older list answers Bram as a member; the load the write asked for waits.
    server.release(membersPath);
    server.hold(membersPath);
    await settle();
    expect(controller.getSnapshot().members).toEqual([guest]);
    server.members.set(acmeWorkspace.id, [guest]);
    server.release(membersPath);
    await settle();
    expect(controller.getSnapshot().members).toEqual([guest]);
    const rows = await cache.listMembers(ada.id, acmeWorkspace.id);
    expect(
      rows.map(({ payload }) => {
        const member: unknown = JSON.parse(payload);
        return isRecord(member) ? member["role"] : undefined;
      }),
    ).toEqual(["guest"]);

    server.members.set(acmeWorkspace.id, []);
    controller.putMembers([]);
    expect(controller.getSnapshot().members).toEqual([]);
    await settle();
    expect(controller.getSnapshot().members).toEqual([]);
  });

  it("opens from the cache offline, then takes the server's lists when it answers", async () => {
    const first = await setup();
    first.controller.bind(adaInAcme);
    await settle();
    first.controller.bind(null);

    const server = fakeServer();
    server.setOffline(true);
    const { controller } = await setup({ server, cache: first.cache });
    controller.bind(adaInAcme);
    await settle();
    expect(controller.getSnapshot()).toMatchObject({
      status: "ready",
      problem: "You're offline. Check your connection and try again.",
    });
    expect(names(controller).channels).toEqual(["general", "design", "partners"]);
    expect(controller.getSnapshot().readState.get(generalChannel.id)?.unreadCount).toBe(2);
    expect(controller.getSnapshot().members.map(({ name }) => name)).toEqual(["Bram"]);

    server.setOffline(false);
    server.lists.set(acmeWorkspace.id, {
      channels: [generalChannel],
      conversations: [],
      hidden: [],
    });
    await controller.refresh();
    expect(controller.getSnapshot().problem).toBeNull();
    expect(names(controller)).toEqual({ channels: ["general"], conversations: [], hidden: [] });
  });

  it("hides a conversation at once and puts it back where it was if the server refuses", async () => {
    const { controller, server } = await setup();
    controller.bind(adaInAcme);
    await settle();
    const hidePath = `POST /api/workspaces/${acmeWorkspace.id}/conversations/${bramDm.id}/hide`;
    server.hold(hidePath);
    server.refuse(
      hidePath,
      json(403, { _tag: "WorkspaceActionNotAllowed", message: "Your notes stay in your list." }),
    );
    const hiding = controller.hideConversation(bramDm.id);
    expect(names(controller).conversations).toEqual([notesConversation.id, groupConversation.id]);
    expect(names(controller).hidden).toEqual([bramDm.id, slackDm.id]);
    server.release(hidePath);
    expect(await hiding).toEqual({ ok: false, problem: "Your notes stay in your list." });
    expect(names(controller).conversations).toEqual([
      notesConversation.id,
      bramDm.id,
      groupConversation.id,
    ]);
    expect(names(controller).hidden).toEqual([slackDm.id]);
    expect(await controller.hideConversation(notesConversation.id)).toMatchObject({ ok: false });
  });

  it("keeps a hide in flight through a list that arrives before its answer", async () => {
    const { controller, server, cache } = await setup();
    controller.bind(adaInAcme);
    await settle();
    const hidePath = `POST /api/workspaces/${acmeWorkspace.id}/conversations/${groupConversation.id}/hide`;
    server.hold(hidePath);
    const hiding = controller.hideConversation(groupConversation.id);
    await controller.refresh();
    expect(names(controller).conversations).not.toContain(groupConversation.id);
    server.release(hidePath);
    expect(await hiding).toEqual({ ok: true, value: undefined });
    await controller.refresh();
    expect(names(controller).hidden).toContain(groupConversation.id);
    const rows = await cache.listChannels(ada.id, acmeWorkspace.id);
    expect(rows.find(({ id }) => id === groupConversation.id)?.isHidden).toBe(true);
  });

  it("stars at once, takes the server's answer, and flips back on a refusal", async () => {
    const { controller, server } = await setup();
    controller.bind(adaInAcme);
    await settle();
    const starring = controller.toggleFavorite(generalChannel.id);
    expect(controller.getSnapshot().channels[0]?.isFavorite).toBe(true);
    expect(await starring).toEqual({ ok: true, value: undefined });
    expect(controller.getSnapshot().channels[0]?.isFavorite).toBe(true);

    server.refuse(
      `PUT /api/workspaces/${acmeWorkspace.id}/channels/${bramDm.id}/favorite`,
      json(404, { _tag: "ChannelNotFound", message: "No such channel." }),
    );
    expect(await controller.toggleFavorite(bramDm.id)).toEqual({
      ok: false,
      problem: "That conversation isn't available any more.",
    });
    expect(controller.getSnapshot().conversations[1]?.isFavorite).not.toBe(true);
  });

  it("counts live messages, reads, and presence, and reloads what a notice says changed", async () => {
    const { controller, socket, requests } = await setup();
    controller.bind(adaInAcme);
    await settle();
    socket().open();
    socket().receive({
      _tag: "Hello",
      protocolVersion: 1,
      people: [{ userId: bram.id, presence: "online" }],
    });
    expect(controller.getSnapshot().live).toMatchObject({ status: "connected" });
    expect(controller.getSnapshot().live.presence.get(bram.id)).toBe("online");

    socket().receive({
      _tag: "ChannelMessage",
      channelId: generalChannel.id,
      sequence: 6,
      authorUserId: bram.id,
      inMainList: true,
      mentions: { userIds: [ada.id], channel: false, here: false },
    });
    socket().receive({
      _tag: "ChannelMessage",
      channelId: generalChannel.id,
      sequence: 7,
      authorUserId: ada.id,
      inMainList: true,
    });
    expect(controller.getSnapshot().readState.get(generalChannel.id)).toMatchObject({
      latestSequence: 7,
      unreadCount: 3,
      mentionCount: 1,
    });
    socket().receive({ _tag: "ChannelRead", channelId: generalChannel.id, lastReadSequence: 7 });
    expect(controller.getSnapshot().readState.get(generalChannel.id)).toMatchObject({
      lastReadSequence: 7,
      unreadCount: 0,
      mentionCount: 0,
    });

    const channelLoads = () =>
      requests.filter(({ url }) => url.endsWith(`/${acmeWorkspace.id}/channels`)).length;
    const before = channelLoads();
    socket().receive({ _tag: "SlackChanged", linksChanged: false });
    await settle();
    expect(channelLoads()).toBe(before);
    socket().receive({ _tag: "SlackChanged", linksChanged: true });
    await settle();
    expect(channelLoads()).toBe(before + 1);
    socket().receive({ _tag: "ChannelsChanged" });
    await settle();
    expect(channelLoads()).toBe(before + 2);
  });

  it("reloads people and workspaces on MembersChanged, and counts again on a counted delete", async () => {
    const { controller, socket, requests, events } = await setup();
    controller.bind(adaInAcme);
    await settle();
    socket().open();
    const loads = (suffix: string) => requests.filter(({ url }) => url.endsWith(suffix)).length;
    const members = loads("/members");
    socket().receive({ _tag: "MembersChanged" });
    await settle();
    expect(loads("/members")).toBe(members + 1);
    expect(events.workspacesChanged).toBe(1);
    const sequences = loads("/channel-sequences");
    socket().receive({
      _tag: "MessagesChanged",
      channelId: generalChannel.id,
      change: 3,
      countsChanged: true,
      deletedSequence: 2,
    });
    await settle();
    expect(loads("/channel-sequences")).toBe(sequences);
    socket().receive({
      _tag: "MessagesChanged",
      channelId: generalChannel.id,
      change: 4,
      countsChanged: true,
      deletedSequence: 5,
    });
    await settle();
    expect(loads("/channel-sequences")).toBe(sequences + 1);
  });

  it("drops a late answer for a workspace or account it no longer shows", async () => {
    const server = fakeServer();
    server.lists.set(acmeWorkspace.id, {
      channels: [generalChannel],
      conversations: [],
      hidden: [],
    });
    server.lists.set(designWorkspace.id, {
      channels: [designChannel],
      conversations: [],
      hidden: [],
    });
    const { controller, cache, sockets } = await setup({ server });
    const acmePath = `GET /api/workspaces/${acmeWorkspace.id}/channels`;
    server.hold(acmePath);
    controller.bind(adaInAcme);
    await settle();
    controller.bind({ accountId: ada.id, workspaceId: designWorkspace.id, token: "ada-token" });
    await settle();
    server.release(acmePath);
    await settle();
    expect(controller.getSnapshot().workspaceId).toBe(designWorkspace.id);
    expect(names(controller).channels).toEqual(["design"]);
    expect(await cache.listChannels(ada.id, acmeWorkspace.id)).toEqual([]);
    expect(sockets.sockets[0]?.closedWith).toBe(1000);
    // A notice from the first room never reaches the second workspace.
    sockets.sockets[0]?.receive({
      _tag: "ChannelMessage",
      channelId: generalChannel.id,
      sequence: 9,
      authorUserId: bram.id,
      inMainList: true,
    });
    expect(controller.getSnapshot().readState.has(generalChannel.id)).toBe(false);

    server.hold(`GET /api/workspaces/${designWorkspace.id}/channels`);
    controller.bind({ accountId: bram.id, workspaceId: designWorkspace.id, token: "bram-token" });
    controller.bind(null);
    server.release(`GET /api/workspaces/${designWorkspace.id}/channels`);
    await settle();
    expect(controller.getSnapshot()).toMatchObject({ status: "idle", channels: [] });
    expect(await cache.listChannels(bram.id, designWorkspace.id)).toEqual([]);
  });

  it("says when the session or the workspace ended", async () => {
    const server = fakeServer();
    server.lists.set(acmeWorkspace.id, {
      channels: [generalChannel],
      conversations: [],
      hidden: [],
    });
    server.tokens.delete("ada-token");
    const { controller, events } = await setup({ server });
    controller.bind(adaInAcme);
    await settle();
    expect(events.sessionEnded).toContain(ada.id);

    server.tokens.set("ada-token", ada.id);
    server.refuse(
      `GET /api/workspaces/${acmeWorkspace.id}/channels`,
      json(404, { _tag: "WorkspaceNotFound", message: "No such workspace." }),
    );
    await controller.refresh();
    expect(events.workspacesChanged).toBeGreaterThan(0);
    expect(controller.getSnapshot().problem).toBe("You're no longer in this workspace.");
  });

  it("opens the conversation people have, or starts one and lists it", async () => {
    const { controller, requests } = await setup();
    controller.bind(adaInAcme);
    await settle();
    expect(await controller.openConversation([bram.id])).toEqual({ ok: true, value: bramDm.id });
    expect(
      requests.some(({ url, method }) => method === "POST" && url.endsWith("/conversations")),
    ).toBe(false);

    controller.bind(null);
    const fresh = await setup({
      server: (() => {
        const server = fakeServer();
        server.lists.set(acmeWorkspace.id, { channels: [], conversations: [], hidden: [] });
        return server;
      })(),
    });
    fresh.controller.bind(adaInAcme);
    await settle();
    const opened = await fresh.controller.openConversation([bram.id, "graceUser03"]);
    expect(opened).toEqual({ ok: true, value: groupConversation.id });
    expect(names(fresh.controller).conversations).toEqual([groupConversation.id]);
    const start = fresh.requests.find(
      ({ url, method }) => method === "POST" && url.endsWith("/conversations"),
    );
    expect(start?.body).toBe(JSON.stringify({ userIds: [bram.id, "graceUser03"] }));
  });

  it("catches up when the live connection comes back", async () => {
    const { controller, socket, clock, requests } = await setup();
    controller.bind(adaInAcme);
    await settle();
    socket().open();
    const loads = () => requests.filter(({ url }) => url.endsWith("/channels")).length;
    const before = loads();
    socket().drop(1006);
    expect(controller.getSnapshot().live.status).toBe("reconnecting");
    await clock.advance(1000);
    socket().open();
    await settle();
    expect(loads()).toBe(before + 1);
  });

  it("keeps a healthy live socket open when reconnect is called after a list failure", async () => {
    const { controller, socket, sockets, requests } = await setup();
    controller.bind(adaInAcme);
    await settle();
    socket().open();
    expect(sockets.sockets).toHaveLength(1);
    const loadsBefore = requests.filter(({ url }) => url.endsWith("/channels")).length;

    controller.reconnect();
    await settle();
    expect(sockets.sockets).toHaveLength(1);
    expect(controller.getSnapshot().live.status).toBe("connected");
    expect(requests.filter(({ url }) => url.endsWith("/channels")).length).toBe(loadsBefore + 1);
  });

  it("resumes with backoff after sessionConfirmed following a 4003 close", async () => {
    const { controller, socket, sockets, clock } = await setup();
    controller.bind(adaInAcme);
    await settle();
    socket().open();
    socket().drop(4003);
    expect(controller.getSnapshot().live.status).toBe("offline");

    controller.sessionConfirmed();
    expect(sockets.sockets).toHaveLength(1);
    await clock.advance(1_500);
    expect(sockets.sockets).toHaveLength(2);
  });

  it("restores cached Slack conversations offline, counts null-author Slack messages, and persists live read state", async () => {
    const first = await setup();
    first.controller.bind(adaInAcme);
    await settle();
    first.socket().open();
    await settle();
    // Slack-only author (`authorUserId: null`) must count as unread and be saved to cache.
    first.socket().receive({
      _tag: "ChannelMessage",
      channelId: generalChannel.id,
      sequence: 6,
      authorUserId: null,
      inMainList: true,
      mentions: { userIds: [ada.id], channel: false, here: false },
    });
    await settle();
    expect(first.controller.getSnapshot().readState.get(generalChannel.id)).toMatchObject({
      latestSequence: 6,
      unreadCount: 3,
      mentionCount: 1,
    });
    first.controller.bind(null);

    // Reopen offline from the same cache: Slack DM (`slackDm`) and live unread state survive.
    const offlineServer = fakeServer();
    offlineServer.setOffline(true);
    const second = await setup({ server: offlineServer, cache: first.cache });
    second.controller.bind(adaInAcme);
    await settle();
    expect(names(second.controller).hidden).toContain(slackDm.id);
    expect(second.controller.getSnapshot().readState.get(generalChannel.id)).toMatchObject({
      latestSequence: 6,
      unreadCount: 3,
      mentionCount: 1,
    });
  });

  it("refreshes sequences on skipped message sequences and refreshes DM lists on MessagesChanged", async () => {
    const { controller, socket, requests } = await setup();
    controller.bind(adaInAcme);
    await settle();
    socket().open();

    const seqBefore = requests.filter(({ url }) => url.endsWith("/channel-sequences")).length;
    socket().receive({
      _tag: "ChannelMessage",
      channelId: generalChannel.id,
      sequence: 8,
      authorUserId: bram.id,
      inMainList: true,
    });
    await settle();
    expect(requests.filter(({ url }) => url.endsWith("/channel-sequences")).length).toBeGreaterThan(
      seqBefore,
    );

    const channelsBefore = requests.filter(({ url }) => url.endsWith("/channels")).length;
    socket().receive({
      _tag: "MessagesChanged",
      channelId: bramDm.id,
      change: 2,
      countsChanged: false,
    });
    await settle();
    expect(requests.filter(({ url }) => url.endsWith("/channels")).length).toBeGreaterThan(
      channelsBefore,
    );
  });

  it("keeps a found conversation in local state when lists were stale", async () => {
    const { controller, server } = await setup();
    server.setOffline(true);
    controller.bind(adaInAcme);
    await settle();
    expect(names(controller).conversations).toEqual([]);

    server.setOffline(false);
    const result = await controller.openConversation([bram.id]);
    expect(result).toEqual({ ok: true, value: bramDm.id });
    expect(names(controller).conversations).toContain(bramDm.id);
  });

  it("merges sequence refreshes per channel without clobbering newer live counts or looping", async () => {
    const { controller, server, socket, requests } = await setup();
    controller.bind(adaInAcme);
    await settle();
    socket().open();
    await settle();

    // Hold the next /channel-sequences fetch while a live message arrives on #general.
    const key = `GET /api/workspaces/${acmeWorkspace.id}/channel-sequences`;
    server.hold(key);
    const seqBefore = requests.filter(({ url }) => url.endsWith("/channel-sequences")).length;
    const refresh = controller.refresh();
    await settle();
    socket().receive({
      _tag: "ChannelMessage",
      channelId: generalChannel.id,
      sequence: 6,
      authorUserId: bram.id,
      inMainList: true,
    });

    // Release the older HTTP sequences (which still say #general is at sequence 5).
    server.release(key);
    await refresh;
    await settle();

    // #general keeps its newer live sequence 6 without looping additional sequence fetches.
    expect(controller.getSnapshot().readState.get(generalChannel.id)).toMatchObject({
      latestSequence: 6,
      unreadCount: 3,
    });
    expect(requests.filter(({ url }) => url.endsWith("/channel-sequences")).length).toBe(
      seqBefore + 1,
    );
  });

  it("refreshes sequences on unseen-channel gaps and notices missing counting fields without advancing sequence", async () => {
    const { controller, socket, requests } = await setup();
    controller.bind(adaInAcme);
    await settle();
    socket().open();
    await settle();

    // A notice without authorUserId / inMainList must NOT advance latestSequence locally, and must ask the server.
    const beforeMissing = requests.filter(({ url }) => url.endsWith("/channel-sequences")).length;
    socket().receive({
      _tag: "ChannelMessage",
      channelId: generalChannel.id,
      sequence: 9,
    });
    expect(controller.getSnapshot().readState.get(generalChannel.id)?.latestSequence).toBe(5);
    await settle();
    expect(requests.filter(({ url }) => url.endsWith("/channel-sequences")).length).toBeGreaterThan(
      beforeMissing,
    );

    // An unseen channel receiving sequence 7 (skipping 1..6) must also refresh sequences.
    const unseenChannelId = "00000000-0000-0000-0000-000000000999";
    const beforeUnseen = requests.filter(({ url }) => url.endsWith("/channel-sequences")).length;
    socket().receive({
      _tag: "ChannelMessage",
      channelId: unseenChannelId,
      sequence: 7,
      authorUserId: bram.id,
      inMainList: true,
    });
    await settle();
    expect(requests.filter(({ url }) => url.endsWith("/channel-sequences")).length).toBeGreaterThan(
      beforeUnseen,
    );
  });

  it("keeps a confirmed star when an older findConversation answer lands after toggleFavorite", async () => {
    const { controller, server, cache } = await setup();
    controller.bind(adaInAcme);
    await settle();
    expect(
      controller.getSnapshot().conversations.find(({ id }) => id === bramDm.id)?.isFavorite,
    ).toBeFalsy();

    // Start opening the DM while findConversation returns the older `isFavorite: false`.
    const findKey = `POST /api/workspaces/${acmeWorkspace.id}/conversations/find`;
    server.hold(findKey);
    const opening = controller.openConversation([bram.id]);
    await settle();

    // User dismisses the picker and stars the DM; the star finishes before findConversation returns.
    expect(await controller.toggleFavorite(bramDm.id)).toEqual({ ok: true, value: undefined });
    expect(
      controller.getSnapshot().conversations.find(({ id }) => id === bramDm.id)?.isFavorite,
    ).toBe(true);

    // Older findConversation response lands: the confirmed star must stay true in memory and SQLite.
    server.release(findKey);
    expect(await opening).toEqual({ ok: true, value: bramDm.id });
    await settle();
    expect(
      controller.getSnapshot().conversations.find(({ id }) => id === bramDm.id)?.isFavorite,
    ).toBe(true);
    const rows = await cache.listChannels(ada.id, acmeWorkspace.id);
    expect(rows.find(({ id }) => id === bramDm.id)?.isFavorite).toBe(true);
  });

  it("binds attached controllers with it, forwards the room's notices, and tells the room what is on screen", async () => {
    const { controller, socket, clock } = await setup();
    const bindings: Array<WorkspaceBinding | null> = [];
    const heard: Array<string> = [];
    const statuses: Array<string> = [];
    const detach = controller.attach({
      bind: (binding) => bindings.push(binding),
      heard: (notice) => heard.push(notice["_tag"]),
      liveStatus: (status) => statuses.push(status),
    });
    controller.bind(adaInAcme);
    await settle();
    socket().open();
    await settle();
    socket().receive({ _tag: "ChannelMessage", channelId: generalChannel.id, sequence: 9 });
    expect(bindings).toEqual([null, adaInAcme]);
    expect(heard).toEqual(["ChannelMessage"]);
    expect(statuses).toContain("connected");

    const viewed = () =>
      socket()
        .sent.filter((text) => text.startsWith("{"))
        .map((text): unknown => JSON.parse(text));
    controller.setViewing(generalChannel.id);
    controller.setViewing(designChannel.id);
    expect(viewed()).toEqual([{ _tag: "Viewing", channelId: generalChannel.id }]);
    await clock.advance(2500);
    expect(viewed().at(-1)).toEqual({ _tag: "Viewing", channelId: designChannel.id });
    // A thread over design claims it again: closing it keeps design viewed.
    controller.setViewing(designChannel.id);
    controller.stopViewing(designChannel.id);
    // Leaving a screen below the top one changes nothing the room hears.
    controller.stopViewing(generalChannel.id);
    await clock.advance(5000);
    expect(viewed()).toHaveLength(2);
    controller.stopViewing(designChannel.id);
    await clock.advance(5000);
    expect(viewed().at(-1)).toEqual({ _tag: "Viewing", channelId: null });
    expect(
      controller.sendLive({ _tag: "Typing", channelId: generalChannel.id, typing: true }),
    ).toBe(true);

    detach();
    socket().receive({ _tag: "ChannelMessage", channelId: generalChannel.id, sequence: 10 });
    controller.bind(null);
    expect(heard).toEqual(["ChannelMessage"]);
    expect(bindings).toEqual([null, adaInAcme]);
  });

  it("shows a channel a write answered and the lists a join or leave answered, and caches them", async () => {
    const { controller, cache } = await setup();
    controller.bind(adaInAcme);
    await settle();
    const launch = {
      _tag: "Channel",
      id: "4e9f0a1b-2c3d-4e4f-9a5b-8c9d0e1f2a3b",
      name: "launch",
      visibility: "public",
      isGeneral: false,
      isInChannel: true,
      isCreator: true,
      memberCount: 1,
      archivedAt: null,
      createdAt: "2026-12-01T10:00:00.000Z",
      createdByName: ada.name,
    } as const;
    controller.putChannel(launch);
    expect(names(controller).channels).toEqual(["general", "design", "launch", "partners"]);
    controller.putChannel({ ...launch, archivedAt: "2026-12-02T10:00:00.000Z" });
    expect(controller.getSnapshot().channels.find(({ id }) => id === launch.id)?.archivedAt).toBe(
      "2026-12-02T10:00:00.000Z",
    );
    // A public channel the person only sees is not added to their lists.
    controller.putChannel({
      ...launch,
      id: "5f0a1b2c-3d4e-4f5a-8b6c-9d0e1f2a3b4c",
      isInChannel: false,
    });
    expect(names(controller).channels).toHaveLength(4);
    await settle();
    const rows = await cache.listChannels(ada.id, acmeWorkspace.id);
    expect(JSON.parse(rows.find(({ id }) => id === launch.id)?.payload ?? "{}")).toMatchObject({
      isCreator: true,
      archivedAt: "2026-12-02T10:00:00.000Z",
      createdByName: ada.name,
    });

    controller.applyChannelList(
      {
        _tag: "ChannelList",
        channels: [generalChannel],
        conversations: [notesConversation],
        unlistedConversationIds: [],
      },
      controller.favoriteVersion(),
    );
    expect(names(controller)).toEqual({
      channels: ["general"],
      conversations: [notesConversation.id],
      hidden: [],
    });
  });

  it("preserves a newer star when applyChannelList delivers an older list from a join or leave", async () => {
    const { controller } = await setup();
    controller.bind(adaInAcme);
    await settle();
    const favBefore = controller.favoriteVersion();
    expect(await controller.toggleFavorite(generalChannel.id)).toEqual({
      ok: true,
      value: undefined,
    });
    expect(
      controller.getSnapshot().channels.find(({ id }) => id === generalChannel.id)?.isFavorite,
    ).toBe(true);
    // An older list captured before the star arrived must not clear the saved star.
    controller.applyChannelList(
      {
        _tag: "ChannelList",
        channels: [{ ...generalChannel, isFavorite: false }],
        conversations: [notesConversation],
        unlistedConversationIds: [],
      },
      favBefore,
    );
    expect(
      controller.getSnapshot().channels.find(({ id }) => id === generalChannel.id)?.isFavorite,
    ).toBe(true);
  });

  it("still opens from channels an older app cached without the newer fields", async () => {
    const { cache } = await setup();
    await cache.replaceChannels(ada.id, acmeWorkspace.id, [
      {
        id: designChannel.id,
        kind: "channel",
        name: designChannel.name,
        topic: null,
        unreadCount: 0,
        mentionCount: 0,
        isFavorite: true,
        isSlackLinked: false,
        isExternal: false,
        notify: null,
        payload: JSON.stringify(designChannel),
        latestSequence: 0,
        lastReadSequence: null,
        isHidden: false,
      },
    ]);
    const server = fakeServer();
    server.setOffline(true);
    const { controller } = await setup({ server, cache });
    controller.bind(adaInAcme);
    await settle();
    expect(controller.getSnapshot().channels).toEqual([designChannel]);
  });
});

describe("workspace controller: pins", () => {
  it("follows a channel's count of pins from the room, and draws it from the cache offline", async () => {
    const { controller, cache, socket } = await setup();
    controller.bind(adaInAcme);
    await settle();
    socket().open();
    // Connecting reads the lists again; the room's notices come after.
    await settle();
    socket().receive({ _tag: "PinsChanged", channelId: generalChannel.id, pinnedCount: 3 });
    socket().receive({ _tag: "PinsChanged", channelId: bramDm.id, pinnedCount: 1 });
    const pinnedCounts = () =>
      new Map(
        [...controller.getSnapshot().channels, ...controller.getSnapshot().conversations].map(
          (item) => [item.id, item.pinnedCount],
        ),
      );
    expect(pinnedCounts().get(generalChannel.id)).toBe(3);
    expect(pinnedCounts().get(bramDm.id)).toBe(1);
    // A pin's own answer moves it too.
    controller.setPinnedCount(generalChannel.id, 2);
    expect(pinnedCounts().get(generalChannel.id)).toBe(2);
    await settle();
    const rows = await cache.listChannels(ada.id, acmeWorkspace.id);
    expect(rows.find(({ id }) => id === generalChannel.id)?.pinnedCount).toBe(2);

    // Opened again with no server, the cache still says it.
    const server = fakeServer();
    server.setOffline(true);
    const offline = await setup({ server, cache });
    offline.controller.bind(adaInAcme);
    await settle();
    expect(
      offline.controller.getSnapshot().channels.find(({ id }) => id === generalChannel.id)
        ?.pinnedCount,
    ).toBe(2);
  });
});
