import { openWithinMillis, pongWithinMillis } from "@zeke/shared/reconnectTimings";
import { describe, expect, it } from "vitest";
import type { ApiResult } from "../src/lib/apiClient.ts";
import type { LiveNotice } from "../src/lib/liveNotices.ts";
import { createLiveRoom, othersOffline } from "../src/lib/liveRoom.ts";
import { webSocketFactoryOf } from "../src/platform/mobileWebSocket.ts";
import { acmeWorkspace, fakeAppActivity, fakeClock, fakeSockets } from "./fakes.ts";
import { generalChannel } from "./shellSamples.ts";

const serverOrigin = "https://work.zeke.so";
const token = "session-secret";
const channelId = generalChannel.id;

const checked: ApiResult<unknown> = { ok: true, value: { _tag: "LiveChecked" } };

const setup = (
  options: {
    readonly autoPong?: boolean;
    readonly check?: () => ApiResult<unknown>;
    readonly initial?: "active" | "background";
  } = {},
) => {
  const clock = fakeClock();
  const sockets = fakeSockets({ autoPong: options.autoPong ?? true });
  const activity = fakeAppActivity(options.initial);
  const checks: Array<{ readonly token: string; readonly workspaceId: string }> = [];
  const notices: Array<LiveNotice> = [];
  const events = { catchUps: 0, accessEnded: 0, sessionEnded: 0 };
  const room = createLiveRoom({
    serverOrigin,
    workspaceId: acmeWorkspace.id,
    token,
    services: {
      openSocket: sockets.openSocket,
      appActivity: activity.activity,
      setTimer: clock.setTimer,
      random: () => 0.5,
    },
    now: clock.now,
    checkLive: (checkToken, workspaceId) => {
      checks.push({ token: checkToken, workspaceId });
      return Promise.resolve(options.check?.() ?? checked);
    },
    onNotice: (notice) => notices.push(notice),
    onChange: () => undefined,
    onCatchUp: () => {
      events.catchUps += 1;
    },
    onAccessEnded: () => {
      events.accessEnded += 1;
    },
    onSessionEnded: () => {
      events.sessionEnded += 1;
    },
  });
  room.start();
  const socket = () => {
    const last = sockets.last();
    if (last === undefined) {
      throw new Error("No socket was opened.");
    }
    return last;
  };
  return { clock, sockets, activity, checks, notices, events, room, socket };
};

describe("live room", () => {
  it("connects to the workspace's wss address with the token only in the Authorization header", () => {
    type Listener = (event: { readonly data?: unknown; readonly code?: number }) => void;
    const made: Array<{ url: string; options: unknown }> = [];
    const listeners = new Map<string, Listener>();
    class FakeNativeSocket {
      constructor(url: string, _protocols: null, options: unknown) {
        made.push({ url, options });
      }
      addEventListener(type: string, listener: Listener) {
        listeners.set(type, listener);
      }
      send() {}
      close() {}
    }
    const heardTexts: Array<string> = [];
    const ends: Array<number> = [];
    webSocketFactoryOf(FakeNativeSocket)(
      `wss://work.zeke.so/api/workspaces/${acmeWorkspace.id}/live`,
      token,
      {
        onOpen: () => undefined,
        onMessage: (text) => heardTexts.push(text),
        onClose: (code) => ends.push(code),
      },
    );
    expect(made).toEqual([
      {
        url: `wss://work.zeke.so/api/workspaces/${acmeWorkspace.id}/live`,
        options: { headers: { Authorization: `Bearer ${token}`, "X-Zeke-Client": "mobile" } },
      },
    ]);
    listeners.get("message")?.({ data: "pong" });
    listeners.get("message")?.({ data: new ArrayBuffer(2) });
    listeners.get("error")?.({});
    listeners.get("close")?.({ code: 1006 });
    expect({ heardTexts, ends }).toEqual({ heardTexts: ["pong"], ends: [1006] });

    const { socket, room } = setup();
    expect(socket().url).toBe(`wss://work.zeke.so/api/workspaces/${acmeWorkspace.id}/live`);
    expect(socket().url).not.toContain(token);
    expect(socket().token).toBe(token);
    expect(room.getSnapshot().status).toBe("connecting");
    socket().open();
    expect(room.getSnapshot().status).toBe("connected");
  });

  it("pings every 30 seconds and reconnects when nothing answers", async () => {
    const { socket, sockets, clock, room } = setup({ autoPong: false });
    socket().open();
    await clock.advance(30_000);
    expect(socket().sent).toEqual(["ping"]);
    socket().receiveText("pong");
    await clock.advance(30_000);
    expect(socket().sent).toEqual(["ping", "ping"]);
    expect(socket().closedWith).toBeUndefined();
    await clock.advance(pongWithinMillis);
    expect(sockets.sockets[0]?.closedWith).toBe(1000);
    expect(room.getSnapshot().status).toBe("reconnecting");
    await clock.advance(1000);
    expect(sockets.sockets).toHaveLength(2);
  });

  it("checks the connection every ten minutes or so, with the token", async () => {
    const { socket, clock, checks } = setup();
    socket().open();
    await clock.advance(9 * 60_000);
    expect(checks).toEqual([{ token, workspaceId: acmeWorkspace.id }]);
    await clock.advance(9 * 60_000);
    expect(checks).toHaveLength(2);
    expect(socket().closedWith).toBeUndefined();
  });

  it("keeps presence and typing, and hands every other notice on", async () => {
    const { socket, clock, room, notices } = setup();
    socket().open();
    socket().receive({
      _tag: "Hello",
      protocolVersion: 1,
      people: [
        { userId: "graceUser03", presence: "online" },
        { userId: "bramUser02", presence: "away" },
      ],
    });
    socket().receive({ _tag: "Presence", userId: "bramUser02", presence: "hidden" });
    socket().receive({ _tag: "Presence", userId: "graceUser03", presence: "away" });
    expect([...room.getSnapshot().presence]).toEqual([["graceUser03", "away"]]);
    socket().receive({ _tag: "Typing", channelId, userId: "graceUser03", typing: true });
    expect(room.getSnapshot().typing.get(channelId)).toEqual(["graceUser03"]);
    await clock.advance(6_000);
    expect(room.getSnapshot().typing.has(channelId)).toBe(false);
    socket().receiveText("pong");
    socket().receive({ _tag: "SomethingNew" });
    socket().receive({ _tag: "ChannelsChanged" });
    socket().receive({ _tag: "ChannelMessage", channelId, sequence: 3 });
    expect(notices).toMatchObject([
      // Its counts of who has each document open go to the Spaces.
      { _tag: "Hello" },
      { _tag: "ChannelsChanged" },
      { _tag: "ChannelMessage", channelId, sequence: 3 },
    ]);
  });

  it("knows who is offline only once the room said who is connected, and never for a guest", async () => {
    const { socket, clock, room } = setup();
    const hello = { _tag: "Hello", protocolVersion: 1, people: [] };
    socket().open();
    expect(othersOffline(room.getSnapshot(), "member")).toBe(false);
    socket().receive(hello);
    expect(othersOffline(room.getSnapshot(), "member")).toBe(true);
    expect(othersOffline(room.getSnapshot(), "owner")).toBe(true);
    expect(othersOffline(room.getSnapshot(), "guest")).toBe(false);
    expect(othersOffline(room.getSnapshot(), null)).toBe(false);
    // Nobody was named, and the connection drops: nothing is known again until the next hello.
    socket().drop(1006);
    expect(othersOffline(room.getSnapshot(), "member")).toBe(false);
    await clock.advance(1000);
    socket().open();
    expect(othersOffline(room.getSnapshot(), "member")).toBe(false);
    socket().receive(hello);
    expect(othersOffline(room.getSnapshot(), "member")).toBe(true);
  });

  it("stops and reloads the workspaces when access ended (4001)", async () => {
    const { socket, sockets, clock, room, events } = setup();
    socket().open();
    socket().drop(4001);
    expect(events.accessEnded).toBe(1);
    expect(room.getSnapshot().status).toBe("offline");
    await clock.advance(10 * 60_000);
    expect(sockets.sockets).toHaveLength(1);
  });

  it("reconnects at once when asked to check again (4002), then backs off", async () => {
    const { socket, sockets, clock } = setup();
    socket().open();
    socket().drop(4002);
    expect(sockets.sockets).toHaveLength(2);
    socket().open();
    socket().drop(4002);
    expect(sockets.sockets).toHaveLength(2);
    await clock.advance(1999);
    expect(sockets.sockets).toHaveLength(2);
    await clock.advance(1);
    expect(sockets.sockets).toHaveLength(3);
  });

  it("stops and has the session checked when it ended (4003)", async () => {
    const { socket, sockets, clock, room, events } = setup();
    socket().open();
    socket().drop(4003);
    expect(events.sessionEnded).toBe(1);
    expect(room.getSnapshot().status).toBe("offline");
    room.retry();
    await clock.advance(60_000);
    expect(sockets.sockets).toHaveLength(1);
  });

  it("waits for the person to come back after too many connections (4004)", async () => {
    const { socket, sockets, clock, room, activity } = setup();
    socket().open();
    socket().drop(4004);
    expect(room.getSnapshot().status).toBe("offline");
    await clock.advance(10 * 60_000);
    expect(sockets.sockets).toHaveLength(1);
    activity.set("background");
    activity.set("active");
    expect(sockets.sockets).toHaveLength(2);
    socket().drop(4004);
    room.retry();
    expect(sockets.sockets).toHaveLength(3);
  });

  it("backs off with jitter after a policy violation (1008) or a dropped network (1006)", async () => {
    const { socket, sockets, clock, room } = setup();
    socket().open();
    socket().drop(1008);
    expect(room.getSnapshot().status).toBe("reconnecting");
    await clock.advance(999);
    expect(sockets.sockets).toHaveLength(1);
    await clock.advance(1);
    expect(sockets.sockets).toHaveLength(2);
    socket().open();
    socket().drop(1006);
    await clock.advance(1999);
    expect(sockets.sockets).toHaveLength(2);
    await clock.advance(1);
    expect(sockets.sockets).toHaveLength(3);
  });

  it("asks the check route why a socket never opened", async () => {
    const { socket, room, events, checks } = setup({
      check: () => ({ ok: false, error: { kind: "unauthorized" } }),
    });
    socket().drop(1006);
    await Promise.resolve();
    expect(checks).toHaveLength(1);
    expect(events.sessionEnded).toBe(1);
    expect(room.getSnapshot().status).toBe("offline");
  });

  it("gives up on a socket that does not open in time, and tries again", async () => {
    const { sockets, clock, checks } = setup();
    await clock.advance(openWithinMillis);
    expect(sockets.sockets[0]?.closedWith).toBe(1000);
    expect(checks).toHaveLength(1);
    await clock.advance(1000);
    expect(sockets.sockets).toHaveLength(2);
  });

  it("catches up on the first open and after it reconnects from a drop", async () => {
    const { socket, clock, events } = setup();
    socket().open();
    expect(events.catchUps).toBe(1);
    socket().drop(1006);
    await clock.advance(1000);
    socket().open();
    expect(events.catchUps).toBe(2);
  });

  it("disconnects in the background and reconnects with a catch-up on coming back", async () => {
    const { socket, sockets, clock, room, activity, events } = setup();
    socket().open();
    expect(events.catchUps).toBe(1);
    socket().receive({
      _tag: "Hello",
      protocolVersion: 1,
      people: [{ userId: "graceUser03", presence: "online" }],
    });
    activity.set("inactive");
    expect(socket().closedWith).toBeUndefined();
    activity.set("background");
    expect(socket().closedWith).toBe(1000);
    expect(room.getSnapshot()).toMatchObject({ status: "offline" });
    expect(room.getSnapshot().presence.size).toBe(0);
    await clock.advance(10 * 60_000);
    expect(sockets.sockets).toHaveLength(1);
    activity.set("active");
    expect(events.catchUps).toBe(2);
    expect(sockets.sockets).toHaveLength(2);
    expect(room.getSnapshot().status).toBe("connecting");
    socket().open();
    expect(events.catchUps).toBe(2);
  });

  it("waits to connect when it starts in the background, catches up on first open, and closes for good on stop", () => {
    const { socket, sockets, activity, room, events } = setup({ initial: "background" });
    expect(sockets.sockets).toHaveLength(0);
    activity.set("active");
    expect(sockets.sockets).toHaveLength(1);
    expect(events.catchUps).toBe(0);
    socket().open();
    expect(events.catchUps).toBe(1);
    room.stop();
    expect(sockets.sockets[0]?.closedWith).toBe(1000);
    activity.set("background");
    activity.set("active");
    expect(sockets.sockets).toHaveLength(1);
  });

  it("recovers from a 4003 session-ended halt on retry and when confirmed in the background", async () => {
    const { socket, sockets, clock, room, activity, events } = setup();
    socket().open();
    socket().drop(4003);
    expect(events.sessionEnded).toBe(1);
    expect(room.getSnapshot().status).toBe("offline");

    // Tapping "Try again" after a transient /api/me error asks to verify the session again.
    room.retry();
    expect(events.sessionEnded).toBe(2);

    // If /api/me answers while backgrounded, returning to the foreground reconnects.
    activity.set("background");
    room.resumeSession();
    expect(sockets.sockets).toHaveLength(1);
    activity.set("active");
    expect(sockets.sockets).toHaveLength(2);
    expect(room.getSnapshot().status).toBe("connecting");
    await clock.advance(0);
  });

  it("catches up on the first open after launching offline", async () => {
    const { socket, sockets, clock, events } = setup();
    // Initial socket never opens (offline launch).
    socket().drop(1006);
    await Promise.resolve();
    await clock.advance(1000);
    expect(sockets.sockets).toHaveLength(2);
    // Network returns and the first successful socket opens.
    socket().open();
    expect(events.catchUps).toBe(1);
  });
});
