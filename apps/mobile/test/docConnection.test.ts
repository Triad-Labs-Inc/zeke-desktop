import type { DocConnectionEnd } from "@zeke/doc-sync";
import { docHeartbeatMillis } from "@zeke/doc-sync";
import { mobileDocLiveSocketUrl } from "../src/lib/docKindsRoutes.ts";
import { docSyncCloseCodes } from "@zeke/shared/docSyncProtocol";
import {
  openWithinMillis,
  pauseBeforeReconnect,
  pongWithinMillis,
} from "@zeke/shared/reconnectTimings";
import { describe, expect, it } from "vitest";
import type { ApiResult } from "../src/lib/apiClient.ts";
import { createDocConnection } from "../src/lib/docConnection.ts";
import type { AppActivityState } from "../src/lib/liveRoom.ts";
import { docSocketFactoryOf } from "../src/platform/docWebSocket.ts";
import { fakeDocSockets, helloFrame } from "./docFakes.ts";
import { acmeWorkspace, fakeAppActivity, fakeClock, settle } from "./fakes.ts";

const serverOrigin = "https://work.zeke.so";
const token = "session-secret";
const docId = "2f6c1d5e-8a3b-4c7d-9e0f-1a2b3c4d5e6f";
const passed: ApiResult<unknown> = {
  ok: true,
  value: { _tag: "DocLiveChecked", role: "edit", formatVersion: 1 },
};
const unauthorized: ApiResult<unknown> = { ok: false, error: { kind: "unauthorized" } };
const docGone: ApiResult<unknown> = {
  ok: false,
  error: { kind: "refused", tag: "DocNotFound", status: 404 },
};
const offline: ApiResult<unknown> = {
  ok: false,
  error: { kind: "offline", reason: "network" },
};

const ignoreAnswer = (_result: ApiResult<unknown>) => undefined;

const setup = (
  options: {
    readonly autoPong?: boolean;
    readonly check?: () => ApiResult<unknown> | Promise<ApiResult<unknown>>;
    readonly token?: string | undefined;
    readonly tokenOf?: () => Promise<string | undefined>;
    readonly activity?: AppActivityState;
  } = {},
) => {
  const clock = fakeClock();
  const sockets = fakeDocSockets({ autoPong: options.autoPong ?? true });
  const activity = fakeAppActivity(options.activity);
  /** The app state listeners subscribed now. */
  let following = 0;
  const checks: Array<string> = [];
  const events: Array<string> = [];
  const heard: Array<Uint8Array> = [];
  const ends: Array<DocConnectionEnd> = [];
  const connection = createDocConnection({
    serverOrigin,
    workspaceId: acmeWorkspace.id,
    docId,
    tokenOf: options.tokenOf ?? (() => Promise.resolve("token" in options ? options.token : token)),
    checkDocLive: (checkToken) => {
      checks.push(checkToken);
      return Promise.resolve(options.check?.() ?? passed);
    },
    services: {
      openSocket: sockets.openSocket,
      appActivity: {
        current: activity.activity.current,
        subscribe: (listener) => {
          following += 1;
          const stop = activity.activity.subscribe(listener);
          return () => {
            following -= 1;
            stop();
          };
        },
      },
      setTimer: clock.setTimer,
      random: () => 0.5,
      now: clock.now,
    },
    hooks: {
      connecting: () => events.push("connecting"),
      opened: () => events.push("opened"),
      heard: (bytes) => heard.push(bytes),
      down: () => events.push("down"),
      ended: (end) => ends.push(end),
    },
  });
  return {
    clock,
    sockets,
    activity,
    checks,
    events,
    heard,
    ends,
    connection,
    following: () => following,
  };
};

/** Starts `connection` and lets its first try open its socket. */
const started = async (context: ReturnType<typeof setup>) => {
  context.connection.start();
  await settle();
  return context.sockets.last();
};

describe("doc WebSocket transport", () => {
  type Listener = (event: { readonly data?: unknown; readonly code?: number }) => void;

  const nativeSocket = () => {
    const made: Array<{ url: string; options: unknown; socket: { binaryType: string } }> = [];
    const listeners = new Map<string, Listener>();
    const sent: Array<unknown> = [];
    const closed: Array<number | undefined> = [];
    class FakeNativeSocket {
      binaryType = "blob";
      constructor(url: string, _protocols: null, options: unknown) {
        made.push({ url, options, socket: this });
      }
      addEventListener(type: string, listener: Listener) {
        listeners.set(type, listener);
      }
      send(data: unknown) {
        sent.push(data);
      }
      close(code?: number) {
        closed.push(code);
      }
    }
    const fire = (type: string, event: { readonly data?: unknown; readonly code?: number } = {}) =>
      listeners.get(type)?.(event);
    return { factory: docSocketFactoryOf(FakeNativeSocket), made, fire, sent, closed };
  };

  it("sends the token only in the Authorization header, and reads binary frames as bytes", () => {
    const native = nativeSocket();
    const url = mobileDocLiveSocketUrl(serverOrigin, acmeWorkspace.id, docId);
    const binary: Array<Uint8Array> = [];
    const text: Array<string> = [];
    const closes: Array<number> = [];
    const socket = native.factory(url, token, {
      onOpen: () => undefined,
      onBinary: (bytes) => binary.push(bytes),
      onText: (message) => text.push(message),
      onClose: (code) => closes.push(code),
    });
    expect(native.made).toEqual([
      {
        url: `wss://work.zeke.so/api/workspaces/${acmeWorkspace.id}/docs/${docId}/live?kinds=doc,slides,sheets,whiteboard`,
        options: { headers: { Authorization: `Bearer ${token}`, "X-Zeke-Client": "mobile" } },
        socket: expect.objectContaining({ binaryType: "arraybuffer" }) as unknown,
      },
    ]);
    expect(url).not.toContain(token);

    native.fire("message", { data: Uint8Array.from([1, 2, 3]).buffer });
    const backing = Uint8Array.from([9, 4, 5, 9]);
    native.fire("message", { data: new DataView(backing.buffer, 1, 2) });
    native.fire("message", { data: "pong" });
    native.fire("message", { data: 42 });
    expect(binary).toEqual([Uint8Array.from([1, 2, 3]), Uint8Array.from([4, 5])]);
    expect(text).toEqual(["pong"]);

    // A view's frame goes out as exactly its own bytes.
    socket.sendBinary(backing.subarray(1, 3));
    socket.sendText("ping");
    const frame = native.sent[0];
    expect(frame).toBeInstanceOf(ArrayBuffer);
    expect(frame instanceof ArrayBuffer ? new Uint8Array(frame) : frame).toEqual(
      Uint8Array.from([4, 5]),
    );
    expect(native.sent[1]).toBe("ping");

    // An error and the close after it end the socket once.
    native.fire("error");
    native.fire("close", { code: 1006 });
    expect(closes).toEqual([1006]);
    native.fire("message", { data: Uint8Array.from([7]).buffer });
    socket.sendText("ping");
    expect(binary).toHaveLength(2);
    expect(native.sent).toHaveLength(2);
  });

  it("ends once when this app closes it", () => {
    const native = nativeSocket();
    const closes: Array<number> = [];
    const socket = native.factory("wss://work.zeke.so/x", token, {
      onOpen: () => undefined,
      onBinary: () => undefined,
      onText: () => undefined,
      onClose: (code) => closes.push(code),
    });
    socket.close(1000);
    native.fire("close", { code: 1000 });
    expect(closes).toEqual([1000]);
    expect(native.closed).toEqual([1000]);
  });
});

describe("doc connection", () => {
  it("opens the doc's socket with the token, passes binary frames on, and keeps it with pings", async () => {
    const context = setup();
    const socket = await started(context);
    expect(socket.url).toBe(mobileDocLiveSocketUrl(serverOrigin, acmeWorkspace.id, docId));
    expect(socket.token).toBe(token);
    expect(context.events).toEqual(["connecting"]);
    socket.open();
    expect(context.events).toEqual(["connecting", "opened"]);
    expect(context.connection.send(Uint8Array.from([1]))).toBe(true);
    expect(socket.sentBinary).toEqual([Uint8Array.from([1])]);
    socket.receive(helloFrame("edit"));
    expect(context.heard).toHaveLength(1);

    await context.clock.advance(docHeartbeatMillis);
    expect(socket.sentText).toEqual(["ping"]);
    await context.clock.advance(docHeartbeatMillis * 3);
    expect(socket.sentText).toEqual(["ping", "ping", "ping", "ping"]);
    expect(socket.closedWith).toBeUndefined();
    // The regular check runs within the room's deadline, and passes.
    await context.clock.advance(3 * 60_000);
    expect(context.checks).toEqual([token]);
    expect(socket.closedWith).toBeUndefined();
    expect(context.sockets.sockets).toHaveLength(1);
  });

  it("drops a socket that hears nothing after a ping, and reconnects after a pause", async () => {
    const context = setup({ autoPong: false });
    const socket = await started(context);
    socket.open();
    await context.clock.advance(docHeartbeatMillis + pongWithinMillis);
    expect(socket.closedWith).toBe(1000);
    expect(context.events).toEqual(["connecting", "opened", "down"]);
    expect(context.sockets.sockets).toHaveLength(1);
    await context.clock.advance(60_000);
    expect(context.sockets.sockets.length).toBeGreaterThan(1);
    expect(context.connection.send(Uint8Array.from([1]))).toBe(false);
  });

  it("asks the check route about a socket that never opened, and ends for a lost session", async () => {
    const context = setup({ check: () => unauthorized });
    await started(context);
    await context.clock.advance(openWithinMillis);
    expect(context.checks).toEqual([token]);
    expect(context.ends).toEqual(["session-ended"]);
    await context.clock.advance(120_000);
    expect(context.sockets.sockets).toHaveLength(1);
  });

  it("ends for a doc the check no longer finds, and waits after a failed network", async () => {
    const gone = setup({ check: () => docGone });
    (await started(gone)).drop(1006);
    await settle();
    expect(gone.ends).toEqual(["access-ended"]);

    const down = setup({ check: () => offline });
    (await started(down)).drop(1006);
    await settle();
    expect(down.ends).toEqual([]);
    expect(down.events).toEqual(["connecting", "down"]);
    await down.clock.advance(60_000);
    expect(down.sockets.sockets.length).toBeGreaterThan(1);
  });

  it("answers the room's close codes as the shared rules say", async () => {
    const accessEnded = setup();
    const first = await started(accessEnded);
    first.open();
    first.drop(docSyncCloseCodes.accessEnded);
    await settle();
    expect(accessEnded.ends).toEqual(["access-ended"]);
    expect(accessEnded.checks).toEqual([]);

    const deleted = setup();
    const second = await started(deleted);
    second.open();
    second.drop(docSyncCloseCodes.docDeleted);
    await settle();
    expect(deleted.ends).toEqual(["deleted"]);

    const checkAgain = setup();
    const third = await started(checkAgain);
    third.open();
    third.drop(docSyncCloseCodes.checkAgain);
    await settle();
    expect(checkAgain.checks).toEqual([token]);
    // A passing check reconnects at once.
    expect(checkAgain.sockets.sockets).toHaveLength(2);
    expect(checkAgain.ends).toEqual([]);
  });

  it("ends when the regular check refuses the session", async () => {
    let answer: ApiResult<unknown> = passed;
    const context = setup({ check: () => answer });
    const socket = await started(context);
    socket.open();
    answer = unauthorized;
    await context.clock.advance(5 * 60_000);
    expect(socket.closedWith).toBe(1000);
    expect(context.ends).toEqual(["session-ended"]);
  });

  it("ends when the regular check no longer finds the doc", async () => {
    let answer: ApiResult<unknown> = passed;
    const context = setup({ check: () => answer });
    const socket = await started(context);
    socket.open();
    answer = docGone;
    await context.clock.advance(5 * 60_000);
    expect(socket.closedWith).toBe(1000);
    expect(context.ends).toEqual(["access-ended"]);
    // Ended for good: it no longer follows the app's state.
    expect(context.following()).toBe(0);
    context.activity.set("background");
    context.activity.set("active");
    await context.clock.advance(120_000);
    expect(context.sockets.sockets).toHaveLength(1);
  });

  it("waits for the app to come back when started in the background", async () => {
    const context = setup({ activity: "background" });
    context.connection.start();
    await settle();
    expect(context.events).toEqual(["down"]);
    expect(context.sockets.sockets).toHaveLength(0);
    context.activity.set("active");
    await settle();
    expect(context.sockets.sockets).toHaveLength(1);
    expect(context.events).toEqual(["down", "connecting"]);
  });

  it("drops a check's answer that comes after the app went to the background", async () => {
    let answer: (result: ApiResult<unknown>) => void = ignoreAnswer;
    const context = setup({
      check: () =>
        new Promise<ApiResult<unknown>>((resolve) => {
          answer = resolve;
        }),
    });
    await started(context);
    await context.clock.advance(openWithinMillis);
    expect(context.checks).toEqual([token]);
    context.activity.set("background");
    answer(unauthorized);
    await settle();
    expect(context.ends).toEqual([]);
    await context.clock.advance(120_000);
    expect(context.sockets.sockets).toHaveLength(1);
  });

  it("tries again later when the token could not be read", async () => {
    let reads = 0;
    const context = setup({
      tokenOf: () => {
        reads += 1;
        return reads === 1 ? Promise.reject(new Error("keychain")) : Promise.resolve(token);
      },
    });
    context.connection.start();
    await settle();
    expect(context.ends).toEqual([]);
    expect(context.events).toEqual(["down"]);
    expect(context.sockets.sockets).toHaveLength(0);
    await context.clock.advance(pauseBeforeReconnect(false, 0, 0.5));
    expect(context.sockets.sockets).toHaveLength(1);
    expect(context.ends).toEqual([]);
  });

  it("closes in the background and opens again at once on coming back", async () => {
    const context = setup();
    const socket = await started(context);
    socket.open();
    context.activity.set("inactive");
    expect(socket.closedWith).toBeUndefined();
    context.activity.set("background");
    expect(socket.closedWith).toBe(1000);
    expect(context.events).toEqual(["connecting", "opened", "down"]);
    // Nothing tries while in the background.
    await context.clock.advance(120_000);
    expect(context.sockets.sockets).toHaveLength(1);
    context.activity.set("active");
    await settle();
    expect(context.sockets.sockets).toHaveLength(2);
    expect(context.events.at(-1)).toBe("connecting");
  });

  it("ends without a session, and stops quietly", async () => {
    const signedOut = setup({ token: undefined });
    signedOut.connection.start();
    await settle();
    expect(signedOut.ends).toEqual(["no-session"]);
    expect(signedOut.sockets.sockets).toHaveLength(0);
    expect(signedOut.following()).toBe(0);

    const stopped = setup();
    const socket = await started(stopped);
    socket.open();
    stopped.connection.stop();
    expect(socket.closedWith).toBe(1000);
    await stopped.clock.advance(120_000);
    expect(stopped.events).toEqual(["connecting", "opened"]);
    expect(stopped.ends).toEqual([]);
  });
});
