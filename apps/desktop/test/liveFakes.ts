import {
  type LiveClientMessage,
  type LiveNotice,
  type LiveView,
  type NotificationSettingsView,
  notificationSettingsPath,
  SaveNotificationSettingsRequest,
  type UnreadView,
  livePing,
  livePong,
  readLiveClientMessage,
  writeLiveNotice,
} from "@zeke/shared";
import {
  defaultNotificationSettings,
  type NotificationSettingsValues,
} from "@zeke/shared/notifySettings";
import { Effect, Layer, Option, Schema } from "effect";
import { Live, LiveListener } from "../src/main/live/Live.ts";
import { LiveSocket } from "../src/main/live/LiveSocket.ts";
import type { OpenRawSocket, RawSocketHandlers } from "../src/main/sockets/scopedSocket.ts";
import {
  NotificationSettings,
  NotificationSettingsListener,
} from "../src/main/notificationSettings/NotificationSettings.ts";
import type { NotificationContent } from "@zeke/shared/notificationRules";
import { Notifications, Notifier } from "../src/main/notifications/Notifications.ts";
import { CustomEmoji } from "../src/main/customEmoji/CustomEmoji.ts";
import {
  type CustomEmojiRoutes,
  installCustomEmojiRoutes,
  makeCustomEmojiListener,
} from "./customEmojiFakes.ts";
import { ServerApi } from "../src/main/ServerApi.ts";
import { Slack } from "../src/main/slack/Slack.ts";
import { UnreadListener } from "../src/main/unread/Unread.ts";
import {
  type FakeServer,
  isActiveMember,
  json,
  notFound,
  requestUrl,
  scheme,
  settle,
  type TestWorld,
} from "./accountsFakes.ts";
import { installSlackRoutes, makeSlackListener, type SlackRoutes } from "./slackFakes.ts";
import type { ChannelsWorld } from "./channelsFakes.ts";
import type { MembersWorld } from "./membersFakes.ts";
import { messagesLayer, type MessagesWorld } from "./messagesFakes.ts";
import { type AccountsOptions, serverAddressOf, type WorkspacesWorld } from "./workspacesFakes.ts";

/**
 * Stand-ins for the live side of the server: the check route on the fake
 * server (`accountsFakes.ts`), with the real one's checks in the real
 * order (`apps/server/src/liveRoutes.ts`), and a fake room behind
 * `LiveSocket.layerWith`, which plays the room's part on each socket the
 * app opens. Also a stand-in for the live view's window.
 */

/** Adds `POST /api/workspaces/<id>/live/check` to `server`, in front of whatever answers now. */
export const installLiveCheckRoute = (server: FakeServer) => {
  const answering = server.answer;
  server.answer = async (input, init) => {
    const url = requestUrl(input);
    const match = /^\/api\/workspaces\/([^/]+)\/live\/check$/.exec(url.pathname);
    if (match === null) {
      return answering(input, init);
    }
    const method = init?.method ?? "GET";
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = typeof init?.body === "string" ? init.body : undefined;
    server.requests.push({ method, path: url.pathname, headers, body });
    if (server.mode === "down") {
      throw new TypeError("fetch failed");
    }
    if (server.mode === "unavailable") {
      return json(503, { _tag: "WorkspacesUnavailable", message: "Not now." });
    }
    const bearer = headers["authorization"]?.replace(/^Bearer /, "");
    const user = bearer === undefined ? undefined : server.sessions.get(bearer);
    if (user === undefined) return json(401, { _tag: "NotSignedIn", message: "Sign in." });
    const workspace = server.workspaces.find(
      (candidate) => candidate.id === match[1] && isActiveMember(candidate, user.id),
    );
    if (workspace === undefined) return notFound("WorkspaceNotFound");
    if (method !== "POST") return new Response("Not found", { status: 404 });
    if (headers["content-type"] !== "application/json") {
      return json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." });
    }
    return json(200, { _tag: "LiveChecked" });
  };
};

/** One socket the app opened, as the fake room sees it. */
export interface FakeSocket {
  readonly url: string;
  readonly headers: Record<string, string>;
  /** What the app sent, `ping` included, in order. */
  readonly sent: Array<string>;
  /** Whether the room accepted it (the handshake answered 101). */
  readonly accepted: boolean;
  /** Whether the app closed it. */
  closedByApp: boolean;
  /** Whether the room closed it, or it failed. */
  closedByRoom: boolean;
  /** The room sends `notice` on it. */
  notify(notice: LiveNotice): void;
  /** The room closes it with `code`. */
  close(code: number): void;
}

/**
 * A fake room for every workspace. A socket opens when its token is a
 * session of the fake server whose person is an active member of the
 * workspace in its address, as the real Worker checks before handing the
 * upgrade to the room; otherwise it fails without opening, as a refused
 * handshake does. `ping` gets `pong`, unless `silent`. With `hang`, no
 * socket opens or fails: a network that swallows the handshake.
 */
export const makeFakeRoom = (server: FakeServer) => {
  const room = {
    sockets: [] as Array<FakeSocket>,
    silent: false,
    hang: false,
  };

  const open: OpenRawSocket = (url, headers, handlers: RawSocketHandlers) => {
    const workspaceId = /\/api\/workspaces\/([^/]+)\/live$/.exec(new URL(url).pathname)?.[1];
    const bearer = headers["authorization"]?.replace(/^Bearer /, "");
    const user = bearer === undefined ? undefined : server.sessions.get(bearer);
    const workspace = server.workspaces.find((candidate) => candidate.id === workspaceId);
    const accepted =
      !room.hang &&
      server.mode === "up" &&
      user !== undefined &&
      workspace !== undefined &&
      isActiveMember(workspace, user.id);
    const socket: FakeSocket = {
      url,
      headers,
      sent: [],
      accepted,
      closedByApp: false,
      closedByRoom: false,
      notify: (notice) => {
        if (!socket.closedByApp && !socket.closedByRoom)
          handlers.receivedText(writeLiveNotice(notice));
      },
      close: (code) => {
        if (socket.closedByApp || socket.closedByRoom) return;
        socket.closedByRoom = true;
        handlers.closed(code);
      },
    };
    room.sockets.push(socket);
    if (!room.hang) {
      if (accepted) {
        handlers.opened();
      } else {
        socket.closedByRoom = true;
        handlers.closed(1006);
      }
    }
    return {
      send: (text) => {
        // The live room takes text only.
        if (typeof text !== "string" || socket.closedByApp || socket.closedByRoom) return;
        socket.sent.push(text);
        if (text === livePing && !room.silent) handlers.receivedText(livePong);
      },
      close: () => {
        socket.closedByApp = true;
      },
    };
  };

  return Object.assign(room, {
    layer: LiveSocket.layerWith(open),
    /** The sockets still open, for `workspaceId` if given. */
    openSockets: (workspaceId?: string) =>
      room.sockets.filter(
        (socket) =>
          socket.accepted &&
          !socket.closedByApp &&
          !socket.closedByRoom &&
          (workspaceId === undefined || socket.url.includes(`/api/workspaces/${workspaceId}/`)),
      ),
  });
};

export type FakeRoom = ReturnType<typeof makeFakeRoom>;

/** The client messages the app sent on `socket`, without `ping`. */
export const clientMessagesOn = (socket: FakeSocket | undefined): Array<LiveClientMessage> =>
  (socket?.sent ?? []).flatMap((text) => {
    const message = readLiveClientMessage(text);
    return message === "not-json" || message === "ignored" ? [] : [message];
  });

/** Collects every live view the window would have been sent. */
export const makeLiveListener = () => {
  const views: Array<LiveView> = [];
  const layer = Layer.succeed(
    LiveListener,
    LiveListener.of({ changed: (view) => Effect.sync(() => views.push(view)) }),
  );
  return Object.assign(views, { layer });
};

/** Collects every unread view the window would have been sent. */
export const makeUnreadListener = () => {
  const views: Array<UnreadView> = [];
  const layer = Layer.succeed(
    UnreadListener,
    UnreadListener.of({ changed: (view) => Effect.sync(() => views.push(view)) }),
  );
  return Object.assign(views, { layer });
};

/** Collects every view of the notification settings the window would have been sent. */
export const makeNotificationSettingsListener = () => {
  const views: Array<NotificationSettingsView> = [];
  const layer = Layer.succeed(
    NotificationSettingsListener,
    NotificationSettingsListener.of({ changed: (view) => Effect.sync(() => views.push(view)) }),
  );
  return Object.assign(views, { layer });
};

const decodeSaveSettings = Schema.decodeUnknownOption(
  Schema.fromJsonString(SaveNotificationSettingsRequest),
);

/**
 * `GET` and `PUT /api/me/notification-settings` on the fake server, as the
 * real server answers them: per person, the defaults until they save, a
 * `PUT` only with `content-type: application/json` and a whole, valid body.
 * `settings` holds what each person saved, by user id, for a test to set
 * or read.
 */
export const installNotificationSettingsRoutes = (server: FakeServer) => {
  const settings = new Map<string, NotificationSettingsValues>();
  const answering = server.answer;
  server.answer = async (input, init) => {
    const url = requestUrl(input);
    if (url.pathname !== notificationSettingsPath) {
      return answering(input, init);
    }
    const method = init?.method ?? "GET";
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = typeof init?.body === "string" ? init.body : undefined;
    server.requests.push({ method, path: url.pathname, headers, body });
    if (server.mode === "down") {
      throw new TypeError("fetch failed");
    }
    if (server.mode === "unavailable") {
      return json(503, { _tag: "WorkspacesUnavailable", message: "Not now." });
    }
    const bearer = headers["authorization"]?.replace(/^Bearer /, "");
    const user = bearer === undefined ? undefined : server.sessions.get(bearer);
    if (user === undefined) return json(401, { _tag: "NotSignedIn", message: "Sign in." });
    if (method === "PUT") {
      const request =
        headers["content-type"] === "application/json" ? decodeSaveSettings(body) : Option.none();
      if (Option.isNone(request)) {
        return json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." });
      }
      // Left out (an older app), reactions and a pause keep what is stored, as the server does.
      const stored = settings.get(user.id) ?? defaultNotificationSettings;
      settings.set(user.id, {
        ...request.value,
        notifyReactions: request.value.notifyReactions ?? stored.notifyReactions,
        pausedUntil:
          request.value.pausedUntil === undefined ? stored.pausedUntil : request.value.pausedUntil,
      });
    } else if (method !== "GET") {
      return new Response("Not found", { status: 404 });
    }
    return json(200, {
      _tag: "NotificationSettings",
      ...(settings.get(user.id) ?? defaultNotificationSettings),
    });
  };
  return { settings };
};

/**
 * A stand-in for the system's notifications, the Dock and the window:
 * keeps what was shown, with its click, every badge set, and how often the
 * window was brought forward. With `refuses`, it shows nothing, as a
 * system the person told not to show notifications.
 */
export const makeFakeNotifier = () => {
  const shown: Array<
    NotificationContent & {
      readonly silent: boolean;
      /** The id it was shown with, which a replacement repeats; `undefined` for none. */
      readonly id?: string;
      readonly click: Effect.Effect<void>;
    }
  > = [];
  const badges: Array<string> = [];
  const state = { refuses: false, broughtForward: 0 };
  const layer = Layer.succeed(
    Notifier,
    Notifier.of({
      show: (content, { silent, id }, onClick) =>
        Effect.sync(() => {
          if (!state.refuses) {
            shown.push({ ...content, silent, ...(id === undefined ? {} : { id }), click: onClick });
          }
        }),
      setBadge: (text) => Effect.sync(() => badges.push(text)),
      bringWindowForward: Effect.sync(() => {
        state.broughtForward += 1;
      }),
    }),
  );
  return { shown, badges, state, layer };
};

export type FakeNotifier = ReturnType<typeof makeFakeNotifier>;

export interface LiveWorld {
  readonly room: FakeRoom;
  readonly liveViews: ReturnType<typeof makeLiveListener>;
  readonly unreadViews: ReturnType<typeof makeUnreadListener>;
  readonly settingsViews: ReturnType<typeof makeNotificationSettingsListener>;
  /** What each person saved as their notification settings on the fake server. */
  readonly savedSettings: Map<string, NotificationSettingsValues>;
  readonly notifier: FakeNotifier;
  readonly slackRoutes: SlackRoutes;
  readonly slackViews: ReturnType<typeof makeSlackListener>;
  readonly emojiRoutes: CustomEmojiRoutes;
  readonly emojiViews: ReturnType<typeof makeCustomEmojiListener>;
}

/** The live world over `world`'s server; installs the check, notification settings and Slack routes on it. */
export const makeLiveWorld = (world: TestWorld): LiveWorld => {
  installLiveCheckRoute(world.server);
  const { settings } = installNotificationSettingsRoutes(world.server);
  const slackRoutes = installSlackRoutes(world.server);
  const emojiRoutes = installCustomEmojiRoutes(world.server);
  return {
    emojiRoutes,
    emojiViews: makeCustomEmojiListener(),
    room: makeFakeRoom(world.server),
    liveViews: makeLiveListener(),
    unreadViews: makeUnreadListener(),
    settingsViews: makeNotificationSettingsListener(),
    savedSettings: settings,
    notifier: makeFakeNotifier(),
    slackRoutes,
    slackViews: makeSlackListener(),
  };
};

/**
 * `Live` on top of every other service, as the app builds them; every
 * service is provided. `Unread` starts as if no window had focus, as no
 * Electron tells it otherwise here: a test gives focus with
 * `Unread.windowFocusChanged`. Notifications go to `liveWorld.notifier`.
 */
export const liveLayer = (
  world: TestWorld,
  workspacesWorld: WorkspacesWorld,
  membersWorld: MembersWorld,
  channelsWorld: ChannelsWorld,
  messagesWorld: MessagesWorld,
  liveWorld: LiveWorld,
  options: { accounts?: AccountsOptions } = {},
) => {
  const address = serverAddressOf(options.accounts);
  const server = ServerApi.layer({ serverAddress: address, scheme, fetch: world.server.fetch });
  // `Unread` is built under `Messages`, which follows what it says the
  // person looks at.
  const messages = messagesLayer(
    world,
    workspacesWorld,
    membersWorld,
    channelsWorld,
    messagesWorld,
    { ...options, unreadViews: liveWorld.unreadViews.layer },
  );
  const notificationSettings = NotificationSettings.layer.pipe(
    Layer.provide([server, liveWorld.settingsViews.layer]),
    Layer.provideMerge(messages),
  );
  const notifications = Notifications.layer.pipe(
    Layer.provide([server, liveWorld.notifier.layer]),
    Layer.provideMerge(notificationSettings),
  );
  const slack = Slack.layer({ build: "development" }).pipe(
    Layer.provide([server, world.browser.layer, liveWorld.slackViews.layer]),
    Layer.provideMerge(notifications),
  );
  const customEmoji = CustomEmoji.layer.pipe(
    Layer.provide([server, liveWorld.emojiViews.layer]),
    Layer.provideMerge(slack),
  );
  return Live.layer({ serverAddress: address }).pipe(
    Layer.provide([server, liveWorld.room.layer, liveWorld.liveViews.layer]),
    Layer.provideMerge(customEmoji),
  );
};

/** Waits until `done` holds, letting background work run. */
export const waitUntil = (what: string, done: () => boolean) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 200 && !done(); attempt += 1) {
      yield* settle;
    }
    return yield* done() ? Effect.void : Effect.die(new Error(`Never happened: ${what}`));
  });

/** Waits until the live view satisfies `done`, letting background work run. */
export const waitForLive = (done: (view: LiveView) => boolean) =>
  Effect.gen(function* () {
    const live = yield* Live;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const view = yield* live.view;
      if (done(view)) return view;
      yield* settle;
    }
    return yield* Effect.die(
      new Error(
        `The live view never reached the expected state: ${JSON.stringify(yield* live.view)}`,
      ),
    );
  });
