import type { WorkspacesView } from "@zeke/shared";
import { Effect, Random } from "effect";
import { describe, expect, it } from "vitest";
import { asPosition } from "../src/main/cache/messageRuns.ts";
import {
  checkDelayMillis,
  connectionDown,
  connectionKey,
  type LiveConnection,
  liveForView,
  newConnection,
  presenceFromHello,
  reactionToClose,
  startTyping,
  stopTyping,
  typersIn,
  wantedConnections,
  withoutExpired,
  withoutTypersWhoPosted,
  withPresence,
} from "../src/main/live/liveLists.ts";
import {
  pauseBeforeReconnect,
  reconnectDelayMillis,
} from "../src/main/sockets/connectionTimings.ts";

/** `count` numbers between 0 and 1 from a seeded generator: the same every run. */
const seededRandoms = (seed: string, count: number) =>
  Effect.runSync(
    Effect.forEach(Array.from({ length: count }), () => Random.next).pipe(Random.withSeed(seed)),
  );

const engine = "00000000-0000-4000-8000-000000000001";
const compilers = "00000000-0000-4000-8000-000000000002";
const general = "20000000-0000-4000-8000-000000000001";
const inGeneral = { channelId: general, parentMessageId: null };
const parentId = "30000000-0000-4000-8000-000000000001";
const inThread = { channelId: general, parentMessageId: parentId };

const workspacesView: WorkspacesView = {
  _tag: "WorkspacesView",
  accounts: [
    {
      accountId: "ada",
      status: "loaded",
      workspaces: [
        { id: engine, name: "Analytical Engine", role: "owner" },
        { id: compilers, name: "Compilers", role: "member" },
      ],
    },
    {
      accountId: "grace",
      status: "unconfirmed",
      workspaces: [{ id: compilers, name: "Compilers", role: "owner" }],
    },
  ],
  selected: { accountId: "ada", workspaceId: engine },
  notice: null,
};

describe("Which connections the app holds", () => {
  it("holds one per workspace of each signed-in account, with its token", () => {
    expect(
      wantedConnections(workspacesView, [{ accountId: "ada", token: "t-ada" }], new Set()),
    ).toEqual([
      { key: connectionKey("ada", engine), accountId: "ada", workspaceId: engine, token: "t-ada" },
      {
        key: connectionKey("ada", compilers),
        accountId: "ada",
        workspaceId: compilers,
        token: "t-ada",
      },
    ]);
  });

  it("holds none for an account that is not signed in, or a token the server refused", () => {
    // Grace's list is kept from before, but she is not signed-in: no session.
    expect(wantedConnections(workspacesView, [], new Set())).toEqual([]);
    expect(
      wantedConnections(workspacesView, [{ accountId: "ada", token: "t-ada" }], new Set(["t-ada"])),
    ).toEqual([]);
  });

  it("opens connections only for the active account even when two accounts share workspaces", () => {
    const sessions = [
      { accountId: "ada", token: "t-ada" },
      { accountId: "grace", token: "t-grace" },
    ];
    const forAda = wantedConnections(
      { ...workspacesView, activeAccountId: "ada" },
      sessions,
      new Set(),
    );
    expect(forAda.map((connection) => connection.key)).toEqual([
      connectionKey("ada", engine),
      connectionKey("ada", compilers),
    ]);
    // Switching activeAccountId flips live connections exclusively to Grace.
    const forGrace = wantedConnections(
      {
        ...workspacesView,
        activeAccountId: "grace",
        selected: { accountId: "grace", workspaceId: compilers },
      },
      sessions,
      new Set(),
    );
    expect(forGrace.map((connection) => connection.key)).toEqual([
      connectionKey("grace", compilers),
    ]);
  });
});

describe("Reconnecting", () => {
  it("waits one second doubling up to thirty, give or take half", () => {
    const randoms = seededRandoms("backoff", 200);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const base = Math.min(30_000, 1000 * 2 ** attempt);
      for (const random of randoms) {
        const delay = reconnectDelayMillis(attempt, random);
        expect(delay).toBeGreaterThanOrEqual(base * 0.5);
        expect(delay).toBeLessThanOrEqual(base * 1.5);
      }
    }
    expect(reconnectDelayMillis(0, 0.5)).toBe(1000);
    expect(reconnectDelayMillis(3, 0.5)).toBe(8000);
    expect(reconnectDelayMillis(50, 0.5)).toBe(30_000);
    expect(reconnectDelayMillis(50, 0)).toBe(15_000);
  });

  it("spreads the pauses of apps that dropped together", () => {
    const delays = seededRandoms("spread", 50).map((random) => reconnectDelayMillis(4, random));
    expect(new Set(delays).size).toBeGreaterThan(40);
  });

  it("checks between 80% and 100% of the interval, well before the room's deadline", () => {
    for (const random of seededRandoms("checks", 100)) {
      const delay = checkDelayMillis(random);
      expect(delay).toBeGreaterThanOrEqual(480_000);
      expect(delay).toBeLessThanOrEqual(600_000);
    }
  });

  it("answers each close code", () => {
    expect(reactionToClose(4002)).toBe("reconnect-now");
    expect(reactionToClose(4001)).toBe("access-ended");
    expect(reactionToClose(4003)).toBe("session-ended");
    // Made room for another of the person's connections: no reconnect by itself.
    expect(reactionToClose(4004)).toBe("stopped");
    for (const code of [1008, 1000, 1001, 1006, 1011, 4999]) {
      expect(reactionToClose(code)).toBe("reconnect-later");
    }
  });

  it("reconnects at once after the room's deadline only the first time in a row", () => {
    expect(pauseBeforeReconnect(true, 0, 0.9)).toBe(0);
    expect(pauseBeforeReconnect(true, 1, 0.5)).toBe(2000);
    expect(pauseBeforeReconnect(false, 0, 0.5)).toBe(1000);
  });
});

describe("Presence", () => {
  it("starts from the Hello snapshot and follows each change", () => {
    const hello = presenceFromHello({
      _tag: "Hello",
      protocolVersion: 1,
      people: [
        { userId: "ada", presence: "online" },
        { userId: "grace", presence: "away" },
      ],
    });
    const later = withPresence(withPresence(hello, "grace", "online"), "linus", "offline");
    expect([...later]).toEqual([
      ["ada", "online"],
      ["grace", "online"],
      ["linus", "offline"],
    ]);
    // The snapshot itself is not changed.
    expect(hello.get("grace")).toBe("away");
  });

  it("forgets someone the room says is hidden, rather than showing them offline", () => {
    const hello = presenceFromHello({
      _tag: "Hello",
      protocolVersion: 1,
      people: [
        { userId: "mary", presence: "online" },
        { userId: "linus", presence: "online" },
      ],
    });
    expect([...withPresence(hello, "linus", "hidden")]).toEqual([["mary", "online"]]);
    // Someone not known stays unknown.
    expect([...withPresence(hello, "grace", "hidden")]).toEqual([...hello]);
  });
});

describe("Typing", () => {
  it("lasts six seconds after the last typing: true, keeping where it started", () => {
    const first = startTyping([], inGeneral, "grace", 1000, asPosition(7));
    const again = startTyping(first, inGeneral, "grace", 4000, asPosition(9));
    expect(again).toEqual([
      {
        channelId: general,
        parentMessageId: null,
        userId: "grace",
        expiresAt: 10_000,
        sincePosition: asPosition(7),
      },
    ]);
    expect(withoutExpired(again, 9999)).toHaveLength(1);
    expect(withoutExpired(again, 10_000)).toEqual([]);
  });

  it("ends on typing: false, for that person and channel only", () => {
    const entries = startTyping(
      startTyping([], inGeneral, "grace", 0, asPosition(1)),
      inGeneral,
      "linus",
      0,
      asPosition(1),
    );
    expect(typersIn(stopTyping(entries, inGeneral, "grace"), inGeneral, "ada")).toEqual(["linus"]);
  });

  it("ends when a message from that person lands after they started", () => {
    const entries = startTyping(
      startTyping([], inGeneral, "grace", 0, asPosition(5)),
      inGeneral,
      "linus",
      0,
      asPosition(5),
    );
    expect(
      typersIn(
        // Each author's newest loaded message: Linus's is from before he started.
        withoutTypersWhoPosted(
          entries,
          general,
          new Map([
            [
              null,
              new Map([
                ["linus", asPosition(5)],
                ["grace", asPosition(6)],
              ]),
            ],
          ]),
        ),
        inGeneral,
        "ada",
      ),
    ).toEqual(["linus"]);
    // Not known where they started: only time or typing: false ends it.
    const unknown = startTyping([], inGeneral, "grace", 0, asPosition(Number.POSITIVE_INFINITY));
    expect(
      withoutTypersWhoPosted(
        unknown,
        general,
        new Map([[null, new Map([["grace", asPosition(99)]])]]),
      ),
    ).toEqual(unknown);
  });

  it("ends typing only in the text box the message was written in", () => {
    const entries = startTyping(
      startTyping([], inGeneral, "grace", 0, asPosition(5)),
      inThread,
      "grace",
      0,
      asPosition(5),
    );
    // A reply in the thread (also one sent to the main list too) ends her
    // typing there, not in the channel's own box.
    const afterReply = withoutTypersWhoPosted(
      entries,
      general,
      new Map([[inThread.parentMessageId, new Map([["grace", asPosition(6)]])]]),
    );
    expect(typersIn(afterReply, inGeneral, "ada")).toEqual(["grace"]);
    expect(typersIn(afterReply, inThread, "ada")).toEqual([]);
    // A message of the main list ends it in the channel's box only.
    const afterMessage = withoutTypersWhoPosted(
      entries,
      general,
      new Map([[null, new Map([["grace", asPosition(6)]])]]),
    );
    expect(typersIn(afterMessage, inGeneral, "ada")).toEqual([]);
    expect(typersIn(afterMessage, inThread, "ada")).toEqual(["grace"]);
  });

  it("keeps typing in a thread apart from typing in the channel, either way", () => {
    let entries = startTyping([], inGeneral, "grace", 0, asPosition(1));
    entries = startTyping(entries, inThread, "linus", 0, asPosition(1));
    entries = startTyping(entries, inThread, "ada", 0, asPosition(1));
    expect(typersIn(entries, inGeneral, "ada")).toEqual(["grace"]);
    expect(typersIn(entries, inThread, "ada")).toEqual(["linus"]);
    // Grace stopping in the thread she is not typing in ends nothing.
    expect(stopTyping(entries, inThread, "grace")).toEqual(entries);
    // The view keeps them apart too, each thread by its parent.
    const view = liveForView(
      {
        ...newConnection({ key: "k", accountId: "ada", workspaceId: engine, token: "t" }),
        status: "open",
        typing: entries,
      },
      { isGuest: false, channelOnScreen: general },
    );
    expect(view?.typing).toEqual({
      channelId: general,
      userIds: ["grace"],
      threads: [{ parentMessageId: parentId, userIds: ["linus"] }],
    });
  });

  it("never lists the person themselves, and keeps the order they started in", () => {
    let entries = startTyping([], inGeneral, "linus", 0, asPosition(1));
    entries = startTyping(entries, inGeneral, "ada", 0, asPosition(1));
    entries = startTyping(entries, inGeneral, "grace", 0, asPosition(1));
    entries = startTyping(
      entries,
      { channelId: "elsewhere", parentMessageId: null },
      "alan",
      0,
      asPosition(1),
    );
    expect(typersIn(entries, inGeneral, "ada")).toEqual(["linus", "grace"]);
  });
});

describe("The window's view", () => {
  const wanted = {
    key: connectionKey("ada", engine),
    accountId: "ada",
    workspaceId: engine,
    token: "t",
  };
  const open: LiveConnection = {
    ...newConnection(wanted),
    status: "open",
    presence: new Map([["grace", "online"]]),
    typing: startTyping([], inGeneral, "grace", 0, asPosition(1)),
  };

  it("shows presence and typing while open, and no token", () => {
    const view = liveForView(open, { isGuest: false, channelOnScreen: general });
    expect(view).toEqual({
      accountId: "ada",
      workspaceId: engine,
      connection: "connected",
      presence: [{ userId: "grace", presence: "online" }],
      othersOffline: true,
      typing: { channelId: general, userIds: ["grace"], threads: [] },
    });
    expect(JSON.stringify(view)).not.toContain('"t"');
  });

  it("tells a guest that someone missing is not known", () => {
    expect(liveForView(open, { isGuest: true, channelOnScreen: undefined })).toMatchObject({
      othersOffline: false,
      typing: null,
    });
  });

  it("shows a guest dots only for people who are connected, never offline", () => {
    const withOffline: LiveConnection = {
      ...open,
      presence: new Map([
        ["grace", "online"],
        ["linus", "offline"],
      ]),
    };
    expect(
      liveForView(withOffline, { isGuest: true, channelOnScreen: undefined })?.presence,
    ).toEqual([{ userId: "grace", presence: "online" }]);
    expect(
      liveForView(withOffline, { isGuest: false, channelOnScreen: undefined })?.presence,
    ).toEqual([
      { userId: "grace", presence: "online" },
      { userId: "linus", presence: "offline" },
    ]);
  });

  it("never says reconnecting for a stopped connection: nothing is trying", () => {
    const stopped = { ...connectionDown(open, "stopped"), downForLong: true };
    expect(liveForView(stopped, { isGuest: false, channelOnScreen: general })?.connection).toBe(
      "connecting",
    );
  });

  it("forgets presence and typing when the connection drops, and says reconnecting only after the grace", () => {
    const down = connectionDown(open, "waiting");
    expect(liveForView(down, { isGuest: false, channelOnScreen: general })).toEqual({
      accountId: "ada",
      workspaceId: engine,
      connection: "connecting",
      presence: null,
      othersOffline: false,
      typing: { channelId: general, userIds: [], threads: [] },
    });
    expect(
      liveForView({ ...down, downForLong: true }, { isGuest: false, channelOnScreen: general })
        ?.connection,
    ).toBe("reconnecting");
    expect(liveForView(undefined, { isGuest: false, channelOnScreen: general })).toBeNull();
  });
});
