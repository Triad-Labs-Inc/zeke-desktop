import { Database } from "@zeke/db";
import { deleteWorkspacesOfUserForTests } from "@zeke/db/testing";
import {
  acceptInvitePath,
  Channel,
  ChannelList,
  channelMembersPath,
  channelMessagesPath,
  CreatedInvite,
  type LiveNotice,
  liveCheckPath,
  liveCloseCodes,
  liveHeartbeatSeconds,
  livePing,
  livePong,
  liveSocketUrl,
  localServerOrigin,
  readLiveNotice,
  Workspace,
  workspaceChannelsPath,
  workspaceInvitesPath,
  workspaceMemberPath,
  workspacesPath,
  writeLiveClientMessage,
} from "@zeke/shared";
import { Effect, Predicate, Schema } from "effect";
import {
  createSignedInUser,
  deleteUser,
  makeTestBetterAuth,
  makeTestDatabase,
  type TestSession,
} from "../test/testBetterAuth.ts";

/**
 * Proves live delivery against a running `pnpm alchemy dev`: real routes,
 * the real Durable Object, the real local runtime. A developer-only
 * test-support tool, never shipped or deployed, which is why it may import
 * the tests' helpers.
 *
 * 1. Ada, Grace and Linus join one workspace through the routes; Ada
 *    creates #secret, a private channel, and adds Grace.
 * 2. All three open the live WebSocket and get `Hello`, and ping every
 *    `liveHeartbeatSeconds` as the app does. Ada also opens a second
 *    socket that never pings: a laptop that went to sleep.
 * 3. A message in general reaches all three as `ChannelMessage`; a message
 *    in #secret reaches Grace and not Linus; so does Ada typing there.
 * 4. Every socket stays open and idle (only pinging, which the runtime
 *    answers by itself) long enough for the runtime to evict the room
 *    (hibernation). The room logs "A room woke up with 3
 *    open connections." at debug level when the next event arrives (see
 *    `docs/operations/live-check.md` for how to see it).
 * 5. The same routing holds after the wake, which rebuilt the room from
 *    the sockets' attachments and its storage; `ping` is still answered.
 * 6. With at least 90 idle seconds, a new connection makes the room sweep,
 *    and the sleeping socket, silent past three heartbeats, closes with
 *    4002; the pinging ones stay open.
 * 7. A check succeeds and sends Linus's socket a fresh `Hello`. Grace says
 *    `Away` and at once `Active`: the others hear she is away, and the
 *    `Active` is ignored (the room's interval for state changes).
 * 8. Removing Linus closes his socket with 4001.
 *
 * The users and sessions are made as the tests make them, through Better
 * Auth's internal adapter on the local Postgres (`test/testBetterAuth.ts`):
 * shipped code has no sign-in besides Google. Their sessions are plain
 * bearer tokens, which the Worker accepts with its own secret, so this
 * script never needs it. Everything it creates is deleted at the end.
 *
 * Run while `pnpm alchemy dev` is running (`docs/operations/live-check.md`):
 *
 *   pnpm --filter @zeke/server live:check [idleSeconds]
 */

const idleSeconds = Number(process.argv[2] ?? "30");
const origin = localServerOrigin;

const log = (line: string) => {
  console.log(`[${new Date().toISOString()}] ${line}`);
};

const sleep = (milliseconds: number) =>
  new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });

/** Calls a route as `session` and decodes a 200 answer with `schema`. */
const call = async <A>(
  session: TestSession,
  method: string,
  path: string,
  schema: Schema.Decoder<A>,
  body?: unknown,
): Promise<A> => {
  const response = await fetch(new URL(path, origin), {
    method,
    headers: { authorization: `Bearer ${session.token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (response.status !== 200) {
    throw new Error(`${method} ${path} answered ${response.status}`);
  }
  const json: unknown = await response.json();
  return Schema.decodeUnknownSync(schema)(json);
};

/** A connected app: its socket, and every notice and raw text it got, in order. */
interface Client {
  readonly name: string;
  readonly socket: WebSocket;
  readonly notices: Array<LiveNotice>;
  readonly texts: Array<string>;
  closeCode: number | undefined;
}

/** How long a socket must stay silent before the room counts it gone: three heartbeats. */
const silenceSeconds = 3 * liveHeartbeatSeconds;

/**
 * Opens `session`'s live connection, with the token in the Authorization
 * header as the desktop app sends it, and pings every
 * `liveHeartbeatSeconds` unless `pings` is false. Node's WebSocket
 * (undici) takes `headers` as an extension the standard type does not
 * declare.
 */
const connect = (
  name: string,
  session: TestSession,
  workspaceId: string,
  options: { readonly pings: boolean } = { pings: true },
): Promise<Client> =>
  new Promise((resolve, reject) => {
    const init: unknown = { headers: { authorization: `Bearer ${session.token}` } };
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- undici's own extension
    const socket = new WebSocket(liveSocketUrl(origin, workspaceId), init as string[]);
    const client: Client = { name, socket, notices: [], texts: [], closeCode: undefined };
    const heartbeat = options.pings
      ? setInterval(() => socket.send(livePing), liveHeartbeatSeconds * 1000)
      : undefined;
    socket.addEventListener("message", (event) => {
      const text = String(event.data);
      client.texts.push(text);
      const notice = readLiveNotice(text);
      if (notice !== undefined) {
        client.notices.push(notice);
      }
    });
    socket.addEventListener("close", (event) => {
      clearInterval(heartbeat);
      client.closeCode = event.code;
      log(`${name}: socket closed (code ${event.code}, reason "${event.reason}")`);
    });
    socket.addEventListener("open", () => resolve(client), { once: true });
    socket.addEventListener("error", () => reject(new Error(`${name} could not connect`)), {
      once: true,
    });
  });

/** Waits up to five seconds for a notice `matches` accepts, removes it and answers it. */
const expectNotice = async (
  client: Client,
  label: string,
  matches: (notice: LiveNotice) => boolean,
): Promise<LiveNotice> => {
  for (let waited = 0; waited < 5_000; waited += 50) {
    const index = client.notices.findIndex(matches);
    if (index !== -1) {
      const [notice] = client.notices.splice(index, 1);
      if (notice !== undefined) {
        log(`PASS ${client.name} got ${label}: ${JSON.stringify(notice)}`);
        return notice;
      }
    }
    await sleep(50);
  }
  throw new Error(`${client.name} got no ${label} within 5 s`);
};

/** Waits a second and a half, and fails if a notice `matches` accepts arrived. */
const expectNoNotice = async (
  client: Client,
  label: string,
  matches: (notice: LiveNotice) => boolean,
) => {
  await sleep(1_500);
  if (client.notices.some(matches)) {
    throw new Error(`${client.name} got ${label}, which it must not`);
  }
  log(`PASS ${client.name} got no ${label}`);
};

const isMessageIn = (channelId: string) => (notice: LiveNotice) =>
  Predicate.isTagged(notice, "ChannelMessage") && notice.channelId === channelId;

const isTypingIn = (channelId: string) => (notice: LiveNotice) =>
  Predicate.isTagged(notice, "Typing") && notice.channelId === channelId;

const main = async () => {
  const betterAuth = await Effect.runPromise(makeTestBetterAuth());
  const database = await Effect.runPromise(makeTestDatabase());
  const sessions: Array<TestSession> = [];
  const signIn = async (name: string) => {
    const session = await Effect.runPromise(createSignedInUser(betterAuth, name));
    sessions.push(session);
    return session;
  };
  const clients: Array<Client> = [];
  try {
    const ada = await signIn("Ada");
    const grace = await signIn("Grace");
    const linus = await signIn("Linus");

    // The workspace, its members and #secret, through the routes.
    const workspace = await call(ada, "POST", workspacesPath, Workspace, { name: "Live check" });
    for (const session of [grace, linus]) {
      const invite = await call(ada, "POST", workspaceInvitesPath(workspace.id), CreatedInvite, {
        role: "member",
      });
      await call(session, "POST", acceptInvitePath, Schema.Unknown, {
        code: new URL(invite.link).hash.slice(1),
      });
    }
    const channels = await call(ada, "GET", workspaceChannelsPath(workspace.id), ChannelList);
    const generalId = channels.channels.find((channel) => channel.isGeneral)?.id ?? "";
    const secret = await call(ada, "POST", workspaceChannelsPath(workspace.id), Channel, {
      name: "secret",
      visibility: "private",
    });
    await call(ada, "POST", channelMembersPath(workspace.id, secret.id), Schema.Unknown, {
      userId: grace.user.id,
    });
    log("Ada, Grace and Linus are in the workspace; Ada and Grace are in #secret");

    const send = (channelId: string, text: string) =>
      call(ada, "POST", channelMessagesPath(workspace.id, channelId), Schema.Unknown, {
        clientMessageId: crypto.randomUUID(),
        text,
      });

    const a = await connect("Ada", ada, workspace.id);
    const g = await connect("Grace", grace, workspace.id);
    const l = await connect("Linus", linus, workspace.id);
    const sleeper = await connect("Ada's sleeping laptop", ada, workspace.id, { pings: false });
    clients.push(a, g, l, sleeper);
    for (const client of [a, g, l, sleeper]) {
      await expectNotice(client, "Hello", (notice) => Predicate.isTagged(notice, "Hello"));
    }

    /** The routing checks, run before and after the room hibernates. */
    const checkRouting = async (when: string) => {
      log(`--- routing ${when} ---`);
      await send(generalId, `general, ${when}`);
      for (const client of [a, g, l]) {
        await expectNotice(client, "ChannelMessage(general)", isMessageIn(generalId));
      }
      await send(secret.id, `secret, ${when}`);
      await expectNotice(g, "ChannelMessage(#secret)", isMessageIn(secret.id));
      await expectNoNotice(l, "ChannelMessage(#secret)", isMessageIn(secret.id));
      a.socket.send(writeLiveClientMessage({ _tag: "Typing", channelId: secret.id, typing: true }));
      await expectNotice(g, "Typing(#secret)", isTypingIn(secret.id));
      await expectNoNotice(l, "Typing(#secret)", isTypingIn(secret.id));
      a.socket.send(
        writeLiveClientMessage({ _tag: "Typing", channelId: secret.id, typing: false }),
      );
      await expectNotice(g, "Typing(#secret) stopped", isTypingIn(secret.id));
      // No notice ever carries a message's text.
      for (const client of [a, g, l]) {
        if (client.texts.some((text) => text.includes(when))) {
          throw new Error(`${client.name} got a message's text`);
        }
      }
    };

    await checkRouting("before idling");

    log(`every socket stays open and idle for ${idleSeconds} s, so the room can hibernate`);
    await sleep(idleSeconds * 1000);

    await checkRouting("after idling");
    const pongsBefore = a.texts.filter((text) => text === livePong).length;
    a.socket.send(livePing);
    for (
      let waited = 0;
      a.texts.filter((text) => text === livePong).length === pongsBefore;
      waited += 50
    ) {
      if (waited > 5_000) throw new Error("Ada got no pong");
      await sleep(50);
    }
    log("PASS Ada got pong for ping");

    if (idleSeconds >= silenceSeconds) {
      // Connecting makes the room sweep for silent sockets first.
      const another = await connect("Ada again", ada, workspace.id);
      clients.push(another);
      // Under `alchemy dev` the close event comes about ten seconds late (see below).
      for (let waited = 0; sleeper.closeCode === undefined; waited += 50) {
        if (waited > 15_000) throw new Error("The sleeping socket was not closed");
        await sleep(50);
      }
      if (sleeper.closeCode !== liveCloseCodes.checkAgain) {
        throw new Error(`The sleeping socket closed with ${sleeper.closeCode}, not 4002`);
      }
      if ([a, g, l, another].some((client) => client.closeCode !== undefined)) {
        throw new Error("A socket that pings was closed");
      }
      log("PASS the socket that never pinged closed with 4002; those that ping stayed open");
    } else {
      log(`SKIP the sweep for silent sockets: it needs at least ${silenceSeconds} idle seconds`);
    }

    await call(linus, "POST", liveCheckPath(workspace.id), Schema.Unknown);
    log("PASS Linus's check answered 200");
    await expectNotice(l, "Hello after the check", (notice) => Predicate.isTagged(notice, "Hello"));

    const isGracePresence = (presence: string) => (notice: LiveNotice) =>
      Predicate.isTagged(notice, "Presence") &&
      notice.userId === grace.user.id &&
      notice.presence === presence;
    // Ada heard Grace come online when Grace connected; forget that one.
    a.notices.splice(0, a.notices.length);
    g.socket.send(writeLiveClientMessage({ _tag: "Away" }));
    g.socket.send(writeLiveClientMessage({ _tag: "Active" }));
    await expectNotice(a, "Presence(Grace away)", isGracePresence("away"));
    await expectNoNotice(
      a,
      "Presence(Grace online) within the interval",
      isGracePresence("online"),
    );

    await call(ada, "DELETE", workspaceMemberPath(workspace.id, linus.user.id), Schema.Unknown);
    // The close frame reaches the client at once (its readyState turns
    // CLOSING), but under `alchemy dev` its `close` event, which carries the
    // code, fires about ten seconds later, after the local runtime ends the
    // connection; the room has finished the closing handshake by then.
    const removedAt = Date.now();
    for (let waited = 0; l.closeCode === undefined; waited += 50) {
      if (waited > 15_000) throw new Error("Linus's socket did not close after his removal");
      await sleep(50);
    }
    if (l.closeCode !== liveCloseCodes.accessEnded) {
      throw new Error(`Linus's socket closed with ${l.closeCode}, not 4001`);
    }
    log(`(the close event came ${Date.now() - removedAt} ms after the removal)`);
    log("PASS Linus's socket closed with 4001 when Ada removed him");
    await expectNotice(g, "MembersChanged", (notice) =>
      Predicate.isTagged(notice, "MembersChanged"),
    );
    await expectNotice(
      g,
      "Presence(Linus offline)",
      (notice) =>
        Predicate.isTagged(notice, "Presence") &&
        notice.userId === linus.user.id &&
        notice.presence === "offline",
    );
    log("RESULT: every check passed");
  } finally {
    for (const client of clients) {
      client.socket.close(1000, "check done");
    }
    await sleep(200);
    for (const session of sessions) {
      await Effect.runPromise(
        deleteWorkspacesOfUserForTests(session.user.id).pipe(
          Effect.provideService(Database, database),
          Effect.scoped,
          Effect.andThen(deleteUser(betterAuth, session.user.id)),
        ),
      );
    }
  }
};

await main();
