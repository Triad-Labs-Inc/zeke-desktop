import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { base64UrlEncode } from "../src/lib/base64url.ts";
import type { SecureStorage } from "../src/lib/authStore.ts";
import type { SqliteDriver } from "../src/lib/cacheDb.ts";
import type { DocSocketFactory } from "../src/lib/docConnection.ts";
import type {
  AppActivity,
  AppActivityState,
  LiveServices,
  SetTimer,
  WebSocketFactory,
} from "../src/lib/liveRoom.ts";
import type { CryptoProvider } from "../src/lib/pkce.ts";
import type { PushPermission } from "../src/lib/pushNotifications.ts";
import type { PushPlatform, PushTap } from "../src/state/pushController.ts";

/** Node's randomness and SHA-256, as `expo-crypto` gives them on the phone. */
export const nodeCrypto: CryptoProvider = {
  randomBytes: (length) => Uint8Array.from(randomBytes(length)),
  sha256: (bytes) => Promise.resolve(Uint8Array.from(createHash("sha256").update(bytes).digest())),
};

/** The Keychain as a `Map`, which the test can look into. */
export const memoryStorage = (): SecureStorage & { readonly items: Map<string, string> } => {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (key) => Promise.resolve(items.get(key) ?? null),
    setItem: (key, value) => {
      items.set(key, value);
      return Promise.resolve();
    },
    deleteItem: (key) => {
      items.delete(key);
      return Promise.resolve();
    },
  };
};

/** A real SQLite database in memory, through Node's `node:sqlite`. */
export const nodeSqliteDriver = (database = new DatabaseSync(":memory:")): SqliteDriver => ({
  exec: (sql) => {
    database.exec(sql);
    return Promise.resolve();
  },
  run: (sql, params = []) => {
    const result = database.prepare(sql).run(...params);
    return Promise.resolve({
      changes: Number(result.changes),
      lastInsertRowId: Number(result.lastInsertRowid),
    });
  },
  all: (sql, params = []) => Promise.resolve(database.prepare(sql).all(...params)),
  close: () => {
    database.close();
    return Promise.resolve();
  },
});

/** A sign-in code as the server's sign-in page hands it over. */
export const signInCodeFor = (identifier: string, state: string) =>
  base64UrlEncode(new TextEncoder().encode(JSON.stringify({ identifier, state })));

export interface RecordedRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
  /** A raw body (a file's piece), copied as it was sent. */
  readonly bytes?: Uint8Array;
  /** The request's own cancel signal. */
  readonly signal?: AbortSignal;
}

export type FakeRoute = (request: RecordedRequest) => Response | Promise<Response>;

/**
 * A `fetch` that answers from `route` and keeps every request. A route that
 * throws is a network failure, as `fetch` rejects then.
 */
export const fakeFetch = (route: FakeRoute) => {
  const requests: Array<RecordedRequest> = [];
  const fetch = async (input: string, init: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const request: RecordedRequest = {
      url: input,
      method: init.method ?? "GET",
      headers,
      body: typeof init.body === "string" ? init.body : undefined,
      ...(init.body instanceof Uint8Array ? { bytes: Uint8Array.from(init.body) } : {}),
      ...(init.signal === undefined || init.signal === null ? {} : { signal: init.signal }),
    };
    requests.push(request);
    return route(request);
  };
  return { fetch, requests };
};

export const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export const noWait = () => Promise.resolve();

export const ada = { id: "adaUser01", name: "Ada", email: "ada@acme.example" };
export const bram = { id: "bramUser02", name: "Bram", email: "bram@acme.example" };

export const acmeWorkspace = {
  _tag: "Workspace",
  id: "0b6f8f9e-3c1d-4d5e-9a7b-1c2d3e4f5a6b",
  name: "Acme",
  role: "owner",
} as const;

export const designWorkspace = {
  _tag: "Workspace",
  id: "1c7a9b0f-4d2e-4e6f-8b8c-2d3e4f5a6b7c",
  name: "Acme Design",
  role: "member",
} as const;

/** A clock whose timers run only when the test moves time on. */
export const fakeClock = (start = 1_700_000_000_000) => {
  let now = start;
  let nextId = 0;
  const timers = new Map<number, { readonly at: number; readonly callback: () => void }>();
  const setTimer: SetTimer = (callback, ms) => {
    nextId += 1;
    const id = nextId;
    timers.set(id, { at: now + ms, callback });
    return () => {
      timers.delete(id);
    };
  };
  /** Moves time on by `ms`, running each timer that falls due, in order, and the promises it starts. */
  const advance = async (ms: number) => {
    const end = now + ms;
    for (;;) {
      const due = [...timers.entries()]
        .filter(([, timer]) => timer.at <= end)
        .toSorted(([idA, a], [idB, b]) => a.at - b.at || idA - idB)[0];
      if (due === undefined) {
        break;
      }
      const [id, timer] = due;
      timers.delete(id);
      now = Math.max(now, timer.at);
      timer.callback();
      await settle();
    }
    now = end;
    await settle();
  };
  return { now: () => now, setTimer, advance, pending: () => timers.size };
};

/** Lets every promise already settled run its callbacks. */
export const settle = async () => {
  for (let round = 0; round < 20; round += 1) {
    await Promise.resolve();
  }
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
};

export interface FakeSocket {
  readonly url: string;
  readonly token: string;
  readonly sent: Array<string>;
  /** The close code this app asked for, or `undefined` while it did not close it. */
  closedWith: number | undefined;
  readonly open: () => void;
  readonly receive: (notice: unknown) => void;
  readonly receiveText: (text: string) => void;
  /** The server or the network closed it. */
  readonly drop: (code: number) => void;
}

/**
 * A socket factory that keeps every socket it made, for the test to drive.
 * With `autoPong`, each `ping` is answered at once, as the runtime does.
 */
export const fakeSockets = (options: { readonly autoPong?: boolean } = {}) => {
  const sockets: Array<FakeSocket> = [];
  const openSocket: WebSocketFactory = (url, token, handlers) => {
    const socket: FakeSocket = {
      url,
      token,
      sent: [],
      closedWith: undefined,
      open: () => handlers.onOpen(),
      receive: (notice) => handlers.onMessage(JSON.stringify(notice)),
      receiveText: (text) => handlers.onMessage(text),
      drop: (code) => handlers.onClose(code),
    };
    sockets.push(socket);
    return {
      send: (text) => {
        socket.sent.push(text);
        if (options.autoPong === true && text === "ping") {
          handlers.onMessage("pong");
        }
      },
      close: (code) => {
        socket.closedWith = code ?? 1000;
      },
    };
  };
  return { sockets, openSocket, last: () => sockets.at(-1) };
};

/** iOS's app state, which the test moves. */
export const fakeAppActivity = (initial: AppActivityState = "active") => {
  let state = initial;
  const listeners = new Set<(state: AppActivityState) => void>();
  const activity: AppActivity = {
    current: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return {
    activity,
    set: (next: AppActivityState) => {
      state = next;
      for (const listener of listeners) {
        listener(next);
      }
    },
  };
};

/** Doc sockets that never open: for tests about other things. */
export const inertDocSockets: DocSocketFactory = () => ({
  sendBinary: () => undefined,
  sendText: () => undefined,
  close: () => undefined,
});

/** Live services whose sockets never open and whose timers never run: for tests about other things. */
export const inertLive = (): LiveServices => ({
  openSocket: () => ({ send: () => undefined, close: () => undefined }),
  appActivity: fakeAppActivity().activity,
  setTimer: () => () => undefined,
  random: () => 0.5,
});

export interface HeldRequest {
  readonly request: RecordedRequest;
  /** The request's body as JSON, or `undefined`. */
  readonly body: unknown;
  /** Whether the app aborted it (its signal fired) before it was answered. */
  readonly aborted: () => boolean;
  readonly answer: (status: number, body: unknown) => void;
  /** No answer: the network failed. */
  readonly fail: () => void;
}

/**
 * A `fetch` whose every request waits until the test answers it, in any
 * order, so a test can play out answers that arrive late or out of order.
 * An aborted request rejects at once, as `fetch` does.
 */
export const scriptedFetch = (serverOrigin: string) => {
  const waiting: Array<HeldRequest> = [];
  const requests: Array<RecordedRequest> = [];
  const keyOf = (request: RecordedRequest) =>
    `${request.method} ${request.url.slice(serverOrigin.length)}`;
  const fetch = (input: string, init: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const request: RecordedRequest = {
      url: input,
      method: init.method ?? "GET",
      headers,
      body: typeof init.body === "string" ? init.body : undefined,
    };
    requests.push(request);
    return new Promise<Response>((resolve, reject) => {
      let aborted = false;
      const held: HeldRequest = {
        request,
        body: request.body === undefined ? undefined : JSON.parse(request.body),
        aborted: () => aborted,
        answer: (status, body) => {
          waiting.splice(waiting.indexOf(held), 1);
          resolve(json(status, body));
        },
        fail: () => {
          waiting.splice(waiting.indexOf(held), 1);
          reject(new TypeError("Network request failed"));
        },
      };
      const signal = init.signal;
      if (signal !== undefined && signal !== null) {
        signal.addEventListener("abort", () => {
          aborted = true;
          const index = waiting.indexOf(held);
          if (index !== -1) {
            waiting.splice(index, 1);
          }
          reject(new DOMException("Aborted", "AbortError"));
        });
      }
      waiting.push(held);
    });
  };
  /** The waiting requests whose method and path start with `prefix`, oldest first. */
  const held = (prefix: string) =>
    waiting.filter((entry) => keyOf(entry.request).startsWith(prefix));
  /** The oldest waiting request whose method and path start with `prefix`; fails the test if none. */
  const next = (prefix: string): HeldRequest => {
    const [entry] = held(prefix);
    if (entry === undefined) {
      throw new Error(
        `No waiting request for ${prefix}; waiting: ${waiting.map((item) => keyOf(item.request)).join(", ")}`,
      );
    }
    return entry;
  };
  /** The requests made so far whose method and path start with `prefix`. */
  const asked = (prefix: string) => requests.filter((request) => keyOf(request).startsWith(prefix));
  return { fetch, requests, waiting, held, next, asked };
};

/** A synthetic APNs device token: 64 hexadecimal characters. */
export const testDeviceToken = "ab".repeat(32);

/** A synthetic case-sensitive FCM registration token. */
export const testFcmDeviceToken = "dK9x-Example_Token.1234:APA91bF9zQ7mN2pL8vR4wX6yT0cH3jK5nM8qB";

/** Phone notifications (iOS by default, or Android), which the test drives. */
export const fakePushPlatform = (
  options: {
    readonly permission?: PushPermission;
    readonly isDevRuntime?: boolean;
    readonly devicePlatform?: "ios" | "android";
    readonly token?: string;
  } = {},
) => {
  const devicePlatform = options.devicePlatform ?? "ios";
  const token =
    options.token ?? (devicePlatform === "android" ? testFcmDeviceToken : testDeviceToken);
  let permission: PushPermission = options.permission ?? "granted";
  let decide: ((data: unknown) => boolean) | null = null;
  const tapListeners = new Set<(tap: PushTap) => void>();
  const badges: Array<number> = [];
  let tokenReads = 0;
  let firstTap: PushTap | null = null;
  const platform: PushPlatform = {
    available: true,
    devicePlatform,
    isDevRuntime: options.isDevRuntime ?? false,
    permission: () => Promise.resolve(permission),
    requestPermission: () => {
      permission = "granted";
      return Promise.resolve(permission);
    },
    readToken: () => {
      tokenReads += 1;
      return Promise.resolve(token);
    },
    setBadge: (count) => {
      badges.push(count);
      return Promise.resolve();
    },
    setPresenter: (next) => {
      decide = next;
    },
    subscribeTaps: (onTap) => {
      tapListeners.add(onTap);
      return () => {
        tapListeners.delete(onTap);
      };
    },
    lastTap: () => Promise.resolve(firstTap),
    openSettings: () => Promise.resolve(),
  };
  return {
    platform,
    badges,
    tokenReads: () => tokenReads,
    setPermission: (next: PushPermission) => {
      permission = next;
    },
    setFirstTap: (tap: PushTap) => {
      firstTap = tap;
    },
    tap: (tap: PushTap) => {
      for (const listener of tapListeners) {
        listener(tap);
      }
    },
    presents: (data: unknown) => decide?.(data) ?? true,
  };
};
