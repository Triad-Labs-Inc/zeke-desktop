import type { WorkspacesView } from "@zeke/shared";
import { Effect, Random } from "effect";
import { describe, expect, it } from "vitest";
import {
  checkDelayMillis,
  connectionDown,
  connectionKey,
  type LiveConnection,
  liveForView,
  newConnection,
  pauseBeforeReconnect,
  presenceFromHello,
  reactionToClose,
  reconnectDelayMillis,
  startTyping,
  stopTyping,
  typersIn,
  wantedConnections,
  withoutExpired,
  withoutTypersWhoPosted,
  withPresence,
} from "../src/main/live/liveLists.ts";

/** `count` numbers between 0 and 1 from a seeded generator: the same every run. */
const seededRandoms = (seed: string, count: number) =>
  Effect.runSync(
    Effect.forEach(Array.from({ length: count }), () => Random.next).pipe(Random.withSeed(seed)),
  );

const engine = "00000000-0000-4000-8000-000000000001";
const compilers = "00000000-0000-4000-8000-000000000002";
const general = "20000000-0000-4000-8000-000000000001";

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

  it("gives the same workspace through two accounts two connections", () => {
    const keys = wantedConnections(
      workspacesView,
      [
        { accountId: "ada", token: "t-ada" },
        { accountId: "grace", token: "t-grace" },
      ],
      new Set(),
    ).map((connection) => connection.key);
    expect(keys).toContain(connectionKey("ada", compilers));
    expect(keys).toContain(connectionKey("grace", compilers));
    expect(new Set(keys).size).toBe(keys.length);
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
    expect(pauseBeforeReconnect("reconnect-now", 0, 0.9)).toBe(0);
    expect(pauseBeforeReconnect("reconnect-now", 1, 0.5)).toBe(2000);
    expect(pauseBeforeReconnect("reconnect-later", 0, 0.5)).toBe(1000);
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
    const first = startTyping([], general, "grace", 1000, 7);
    const again = startTyping(first, general, "grace", 4000, 9);
    expect(again).toEqual([
      { channelId: general, userId: "grace", expiresAt: 10_000, sinceSequence: 7 },
    ]);
    expect(withoutExpired(again, 9999)).toHaveLength(1);
    expect(withoutExpired(again, 10_000)).toEqual([]);
  });

  it("ends on typing: false, for that person and channel only", () => {
    const entries = startTyping(startTyping([], general, "grace", 0, 1), general, "linus", 0, 1);
    expect(typersIn(stopTyping(entries, general, "grace"), general, "ada")).toEqual(["linus"]);
  });

  it("ends when a message from that person lands after they started", () => {
    const entries = startTyping(startTyping([], general, "grace", 0, 5), general, "linus", 0, 5);
    expect(
      typersIn(
        // Each author's newest loaded message: Linus's is from before he started.
        withoutTypersWhoPosted(
          entries,
          general,
          new Map([
            ["linus", 5],
            ["grace", 6],
          ]),
        ),
        general,
        "ada",
      ),
    ).toEqual(["linus"]);
    // Not known where they started: only time or typing: false ends it.
    const unknown = startTyping([], general, "grace", 0, Number.POSITIVE_INFINITY);
    expect(withoutTypersWhoPosted(unknown, general, new Map([["grace", 99]]))).toEqual(unknown);
  });

  it("never lists the person themselves, and keeps the order they started in", () => {
    let entries = startTyping([], general, "linus", 0, 1);
    entries = startTyping(entries, general, "ada", 0, 1);
    entries = startTyping(entries, general, "grace", 0, 1);
    entries = startTyping(entries, "elsewhere", "alan", 0, 1);
    expect(typersIn(entries, general, "ada")).toEqual(["linus", "grace"]);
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
    typing: startTyping([], general, "grace", 0, 1),
  };

  it("shows presence and typing while open, and no token", () => {
    const view = liveForView(open, { isGuest: false, channelOnScreen: general });
    expect(view).toEqual({
      accountId: "ada",
      workspaceId: engine,
      connection: "connected",
      presence: [{ userId: "grace", presence: "online" }],
      othersOffline: true,
      typing: { channelId: general, userIds: ["grace"] },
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
      typing: { channelId: general, userIds: [] },
    });
    expect(
      liveForView({ ...down, downForLong: true }, { isGuest: false, channelOnScreen: general })
        ?.connection,
    ).toBe("reconnecting");
    expect(liveForView(undefined, { isGuest: false, channelOnScreen: general })).toBeNull();
  });
});
