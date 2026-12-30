import { describe, expect, it } from "vitest";
import { createApiClient } from "../src/lib/apiClient.ts";
import { createPartKeeper, createRowKeeper } from "../src/lib/keepUnchanged.ts";
import { othersOffline } from "../src/lib/liveRoom.ts";
import {
  createDmRows,
  createHomeSections,
  defaultViewOptions,
  dmRows,
  homeSections,
  relativeTimeLabel,
  type SidebarRow,
  type ViewOptions,
} from "../src/lib/sidebarModel.ts";
import { createWorkspaceController } from "../src/state/workspaceController.ts";
import { dmsPart, homePart, inboxPart, tabsPart } from "../src/state/workspaceParts.ts";
import { uuidOf } from "./chatSamples.ts";
import {
  acmeWorkspace,
  ada,
  designWorkspace,
  fakeAppActivity,
  fakeClock,
  fakeFetch,
  fakeSockets,
  json,
  noWait,
  settle,
} from "./fakes.ts";

/**
 * How often Home and what lies beside it are drawn, counted as React counts:
 * a screen is drawn when its part of the workspace is another object, and a
 * memoized row when one of the values it is given is.
 */

const serverOrigin = "https://work.zeke.so";
const lastEntryAt = "2023-11-14T20:00:00.000Z";

const personOf = (id: string, name: string) => ({
  userId: id,
  name,
  image: null,
  isInWorkspace: true,
});

const colleague = (n: number) => `colleague${n}`;
const channelId = (n: number) => uuidOf(n, 5);
const dmId = (n: number) => uuidOf(n, 6);

/** A server with `size` rows of Home, three in ten of them one-to-ones, and everything read. */
const serverWith = (size: number) => {
  const dms = Math.round(size * 0.3);
  const state = {
    channels: Array.from({ length: size - dms }, (_, n) => ({
      _tag: "Channel",
      id: channelId(n),
      name: `project-${n}`,
      visibility: "public",
      isGeneral: n === 0,
      memberCount: 12,
      isFavorite: n === 1,
      slack: null,
      archivedAt: null as string | null,
    })),
    conversations: Array.from({ length: dms }, (_, n) => ({
      _tag: "Conversation",
      id: dmId(n),
      people: [personOf(ada.id, ada.name), personOf(colleague(n), `Person ${n}`)],
      lastEntryAt,
      isNotes: false,
      isFavorite: false,
      lastEntryPreview: {
        kind: "message",
        text: "See you at ten",
        authorName: `Person ${n}`,
        isSelf: false,
      },
    })),
    hiddenIds: new Set<string>(),
    muted: new Set<string>(),
    sequences: new Map<string, { latest: number; unread: number; mentions: number }>(),
  };
  const route = (request: { readonly url: string; readonly method: string }) => {
    const tail = /^\/api\/workspaces\/[^/]+(\/.*)$/.exec(request.url.slice(serverOrigin.length));
    const inAcme = request.url.includes(acmeWorkspace.id);
    const path = `${request.method} ${tail?.[1] ?? ""}`;
    if (path === "GET /channels") {
      return json(200, {
        _tag: "ChannelList",
        channels: inAcme ? state.channels : state.channels.slice(0, 1),
        conversations: inAcme
          ? state.conversations.filter(({ id }) => !state.hiddenIds.has(id))
          : [],
        unlistedConversationIds: [...state.hiddenIds],
        hiddenConversations: state.conversations.filter(({ id }) => state.hiddenIds.has(id)),
      });
    }
    if (path === "GET /channel-sequences") {
      return json(200, {
        _tag: "ChannelSequences",
        channels: [...state.channels, ...state.conversations].map(({ id }) => {
          const known = state.sequences.get(id) ?? { latest: 100, unread: 0, mentions: 0 };
          return {
            channelId: id,
            latestSequence: known.latest,
            lastReadSequence: known.latest - known.unread,
            unreadCount: known.unread,
            mentionCount: known.mentions,
            notifySetting: state.muted.has(id) ? "nothing" : "usual",
          };
        }),
        unlistedConversationIds: [],
      });
    }
    if (path === "GET /members") {
      return json(200, { _tag: "MemberList", members: [] });
    }
    const hidden = /^POST \/conversations\/([^/]+)\/hide$/.exec(path)?.[1];
    if (hidden !== undefined) {
      state.hiddenIds.add(hidden);
      return json(200, { _tag: "ConversationHidden" });
    }
    const starred = /^PUT \/channels\/([^/]+)\/favorite$/.exec(path)?.[1];
    if (starred !== undefined) {
      state.channels = state.channels.map((channel) =>
        channel.id === starred ? { ...channel, isFavorite: true } : channel,
      );
      return json(200, { _tag: "ChannelFavoriteSaved", channelId: starred, favorite: true });
    }
    return json(404, {});
  };
  return { state, route };
};

/** Counts a screen's draws: `select` is what it hears of the workspace. */
const screenOf = <Part extends object>(
  workspace: ReturnType<typeof createWorkspaceController>,
  select: (snapshot: ReturnType<typeof workspace.getSnapshot>) => Part,
) => {
  const keep = createPartKeeper<Part>();
  const read = () => keep(select(workspace.getSnapshot()));
  let shown = read();
  const screen = { draws: 0, part: () => shown, draw: () => undefined as void };
  workspace.subscribe(() => {
    const next = read();
    if (next !== shown) {
      shown = next;
      screen.draws += 1;
      screen.draw();
    }
  });
  return screen;
};

const setup = async (size: number) => {
  const { state: server, route } = serverWith(size);
  const clock = fakeClock();
  const sockets = fakeSockets({ autoPong: true });
  const activity = fakeAppActivity();
  const workspace = createWorkspaceController({
    api: createApiClient({
      serverOrigin,
      scheme: "zeke-mobile",
      fetch: fakeFetch(route).fetch,
      sleep: noWait,
      getRetries: 0,
    }),
    serverOrigin,
    cache: () => null,
    live: {
      openSocket: sockets.openSocket,
      appActivity: activity.activity,
      setTimer: clock.setTimer,
      random: () => 0.5,
    },
    now: clock.now,
    onSessionEnded: () => undefined,
    onWorkspacesChanged: () => undefined,
  });

  const home = screenOf(workspace, homePart);
  const sectionsOf = createHomeSections();
  let view: ViewOptions = defaultViewOptions;
  let now = clock.now();
  let drawn = new Map<string, ReadonlyArray<unknown>>();
  let rowDraws: Array<string> = [];
  const homeInput = () => {
    const part = home.part();
    return {
      ...part,
      viewerId: part.accountId ?? "",
      othersOffline: othersOffline(part, "owner"),
    };
  };
  const drawHome = () => {
    const input = homeInput();
    const sections = sectionsOf(input, view);
    // Kept rows only ever say what new ones would.
    expect(sections).toEqual(homeSections(input, view));
    const hidden = new Set(input.hiddenConversations.map(({ id }) => id));
    const next = new Map<string, ReadonlyArray<unknown>>();
    for (const { key, rows } of sections) {
      for (const row of rows) {
        const place = `${key} ${row.id}`;
        const given = [
          row,
          row.activityAt === null ? null : relativeTimeLabel(row.activityAt, now),
          hidden.has(row.id),
        ];
        const before = drawn.get(place);
        if (
          before === undefined ||
          given.some((value, index) => !Object.is(value, before[index]))
        ) {
          rowDraws.push(row.id);
        }
        next.set(place, given);
      }
    }
    drawn = next;
  };
  home.draw = drawHome;

  const say = (notice: unknown) => {
    const socket = sockets.last();
    if (socket === undefined) {
      throw new Error("No socket was opened.");
    }
    socket.receive(notice);
  };
  const connect = async () => {
    sockets.last()?.open();
    say({
      _tag: "Hello",
      protocolVersion: 1,
      people: [{ userId: colleague(0), presence: "online" }],
    });
    await settle();
  };
  const bindTo = async (workspaceId: string) => {
    workspace.bind({ accountId: ada.id, workspaceId, token: "ada-token" });
    await settle();
    await connect();
  };
  await bindTo(acmeWorkspace.id);

  let sequence = 100;
  return {
    server,
    clock,
    sockets,
    workspace,
    home,
    say,
    connect,
    bindTo,
    message: (id: string, mentionsMe = false) => {
      sequence += 1;
      say({
        _tag: "ChannelMessage",
        channelId: id,
        sequence,
        authorUserId: colleague(0),
        inMainList: true,
        isReply: false,
        mentions: { userIds: mentionsMe ? [ada.id] : [], channel: false, here: false },
      });
    },
    setView: (change: Partial<ViewOptions>) => {
      view = { ...view, ...change };
      drawHome();
    },
    minutePasses: () => {
      now += 60_000;
      drawHome();
    },
    /** The ids of the rows drawn since the last call. */
    rowsDrawn: () => {
      const ids = rowDraws;
      rowDraws = [];
      return ids;
    },
    /** Home as it reads now: each section's rows. */
    shown: () => {
      const sections = homeSections(homeInput(), view);
      return Object.fromEntries(sections.map(({ key, rows }) => [key, rows.map(({ id }) => id)]));
    },
    row: (id: string): SidebarRow | undefined =>
      homeSections(homeInput(), view)
        .flatMap(({ rows }) => rows)
        .find((row) => row.id === id),
  };
};

describe.each([50, 300, 1000])("Home with %i rows", (size) => {
  it("is not drawn while people type, and neither are the other tabs", async () => {
    const { workspace, home, say, rowsDrawn } = await setup(size);
    const others = [
      screenOf(workspace, dmsPart),
      screenOf(workspace, inboxPart),
      screenOf(workspace, tabsPart),
    ];
    home.draws = 0;
    rowsDrawn();
    let heard = 0;
    workspace.subscribe(() => {
      heard += 1;
    });
    for (let n = 0; n < 20; n += 1) {
      say({ _tag: "Typing", channelId: channelId(2), userId: colleague(n), typing: n % 2 === 0 });
    }
    expect(heard).toBe(20);
    expect(home.draws).toBe(0);
    expect(rowsDrawn()).toEqual([]);
    expect(others.map(({ draws }) => draws)).toEqual([0, 0, 0]);
  });

  it("draws one row for one person's presence, and none for someone it does not list", async () => {
    const { say, rowsDrawn, row } = await setup(size);
    rowsDrawn();
    for (let n = 0; n < 20; n += 1) {
      say({ _tag: "Presence", userId: `stranger${n}`, presence: "online" });
    }
    expect(rowsDrawn()).toEqual([]);
    say({ _tag: "Presence", userId: colleague(1), presence: "online" });
    expect(rowsDrawn()).toEqual([dmId(1)]);
    expect(row(dmId(1))?.presence).toBe("online");
    say({ _tag: "Presence", userId: colleague(1), presence: "offline" });
    expect(rowsDrawn()).toEqual([dmId(1)]);
    expect(row(dmId(1))?.presence).toBe("offline");
  });

  it("draws only the row a message is for, once for each of a burst", async () => {
    const { message, rowsDrawn, shown, row } = await setup(size);
    rowsDrawn();
    for (let n = 0; n < 20; n += 1) {
      message(channelId(2));
    }
    // One in its section turned one in Unread; the rest of the burst says nothing new of it.
    expect(rowsDrawn()).toEqual([channelId(2)]);
    expect(shown()["unread"]).toEqual([channelId(2)]);
    message(channelId(2), true);
    expect(rowsDrawn()).toEqual([channelId(2)]);
    expect(row(channelId(2))).toMatchObject({ unread: true, mentionCount: 1 });
  });

  it("draws no row when a reconnect loads everything again and nothing changed", async () => {
    const { sockets, clock, connect, rowsDrawn, row, say, server } = await setup(size);
    say({ _tag: "Presence", userId: colleague(1), presence: "online" });
    rowsDrawn();
    const conversations = server.conversations.length;
    sockets.last()?.drop(1006);
    // Nobody's presence is known now: every one-to-one loses "online" or "offline".
    expect(new Set(rowsDrawn()).size).toBe(conversations);
    expect(row(dmId(1))?.presence).toBeNull();
    await clock.advance(60_000);
    sockets.last()?.open();
    await settle();
    expect(rowsDrawn()).toEqual([]);
    await connect();
    expect(new Set(rowsDrawn()).size).toBe(conversations);
    expect(row(dmId(1))?.presence).toBe("offline");
  });
});

describe("Home's kept rows", () => {
  it("still show every change, each drawing its own row", async () => {
    const phone = await setup(50);
    const { server, say, rowsDrawn, shown, row, workspace } = phone;
    rowsDrawn();

    phone.message(channelId(2), true);
    expect(rowsDrawn()).toEqual([channelId(2)]);
    expect(shown()).toMatchObject({ unread: [channelId(2)] });
    expect(shown()["channels"]).not.toContain(channelId(2));
    workspace.noteChannelRead(channelId(2), 101);
    expect(rowsDrawn()).toEqual([channelId(2)]);
    expect(shown()["channels"]).toContain(channelId(2));
    expect(row(channelId(2))).toMatchObject({ unread: false, mentionCount: 0 });

    await workspace.toggleFavorite(channelId(3));
    expect(rowsDrawn()).toEqual([channelId(3)]);
    expect(shown()["favorites"]).toEqual([channelId(1), channelId(3)]);

    server.muted.add(channelId(4));
    say({ _tag: "ChannelNotifyChanged", channelId: channelId(4), setting: "nothing" });
    expect(rowsDrawn()).toEqual([channelId(4)]);
    expect(row(channelId(4))?.muted).toBe(true);

    await workspace.hideConversation(dmId(2));
    expect(rowsDrawn()).toEqual([]);
    expect(row(dmId(2))).toBeUndefined();
    server.sequences.set(dmId(2), { latest: 102, unread: 1, mentions: 0 });
    server.hiddenIds.delete(dmId(2));
    say({ _tag: "ChannelsChanged" });
    await settle();
    expect(new Set(rowsDrawn())).toEqual(new Set([dmId(2)]));
    expect(shown()["unread"]).toEqual([dmId(2)]);

    server.channels = server.channels.map((channel) =>
      channel.id === channelId(5)
        ? { ...channel, name: "renamed" }
        : channel.id === channelId(6)
          ? { ...channel, archivedAt: lastEntryAt }
          : channel,
    );
    say({ _tag: "ChannelsChanged" });
    await settle();
    expect(rowsDrawn()).toEqual([channelId(5)]);
    expect(row(channelId(5))?.title).toBe("renamed");
    expect(row(channelId(6))).toBeUndefined();
  });

  it("move their time on with the clock", async () => {
    const { message, minutePasses, rowsDrawn } = await setup(50);
    message(channelId(2));
    rowsDrawn();
    minutePasses();
    // The one-to-ones are hours old and keep their label for this minute.
    expect(rowsDrawn()).toEqual([channelId(2)]);
  });

  it("follow the view options and folded sections", async () => {
    const { message, setView, rowsDrawn, shown } = await setup(50);
    message(channelId(2));
    rowsDrawn();
    setView({ sort: "recent" });
    expect(rowsDrawn()).toEqual([]);
    setView({ collapsed: new Set(["channels"]) });
    expect(shown()["channels"]).toEqual([]);
    expect(rowsDrawn()).toEqual([]);
    setView({ collapsed: new Set() });
    expect(rowsDrawn()).toHaveLength(33);
    setView({ filter: "unreads" });
    expect(shown()).toEqual({ channels: [channelId(2)] });
  });

  it("are the new workspace's after a switch, and gone after signing out", async () => {
    const { bindTo, shown, workspace } = await setup(50);
    await bindTo(designWorkspace.id);
    expect(shown()).toEqual({ channels: [channelId(0)], dms: [] });
    workspace.bind(null);
    expect(shown()).toEqual({ channels: [], dms: [] });
  });

  it("show the line's trouble at once", async () => {
    const { sockets, home, workspace } = await setup(50);
    expect(home.part().liveStatus).toBe("connected");
    sockets.last()?.drop(1006);
    expect(home.part().liveStatus).toBe("reconnecting");
    expect(home.part()).toEqual(homePart(workspace.getSnapshot()));
  });

  it("are kept in the DMs tab too", async () => {
    const { workspace, say } = await setup(50);
    const rowsOf = createDmRows();
    const read = () => {
      const part = dmsPart(workspace.getSnapshot());
      const input = { ...part, viewerId: ada.id, othersOffline: true };
      const rows = rowsOf(input, part.conversations);
      expect(rows).toEqual(dmRows(input, part.conversations));
      return new Map(rows.map((row) => [row.id, row]));
    };
    const before = read();
    say({ _tag: "Presence", userId: colleague(1), presence: "online" });
    const after = read();
    expect([...after].filter(([id, row]) => before.get(id) !== row).map(([id]) => id)).toEqual([
      dmId(1),
    ]);
  });
});

describe("keeping what did not change", () => {
  it("compares every field a row has, whatever its name, and lists inside it", () => {
    const row = { id: "a", people: [{ id: "x", name: "Ada" }], later: 1 };
    const startOver = createRowKeeper<{ id: string; people: Array<object>; later?: number }>();
    expect(startOver()(row)).toBe(row);
    expect(startOver()(structuredClone(row))).toBe(row);
    for (const changed of [
      { ...row, later: 2 },
      { ...row, people: [{ id: "x", name: "Ada B" }] },
      { ...row, people: [] },
      { id: "a", people: row.people },
    ]) {
      expect(startOver()(changed)).toBe(changed);
      startOver()(row);
    }
  });

  it("forgets a row left out", () => {
    const startOver = createRowKeeper<{ id: string }>();
    const row = { id: "a" };
    startOver()(row);
    startOver();
    const again = { id: "a" };
    expect(startOver()(again)).toBe(again);
  });
});
