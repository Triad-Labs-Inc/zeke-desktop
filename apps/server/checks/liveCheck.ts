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
 * the real Durable Object, the real local runtime.
 *
 * 1. Ada, Grace and Linus join one workspace through the routes; Ada
 *    creates #secret, a private channel, and adds Grace.
 * 2. All three open the live WebSocket and get `Hello`.
 * 3. A message in general reaches all three as `ChannelMessage`; a message
 *    in #secret reaches Grace and not Linus; so does Ada typing there.
 * 4. Every socket stays open and silent long enough for the runtime to
 *    evict the room (hibernation). The room logs "A room woke up with 3
 *    open connections." at debug level when the next event arrives (see
 *    `docs/operations/live-check.md` for how to see it).
 * 5. The same routing holds after the wake, which rebuilt the room from
 *    the sockets' attachments and its storage; `ping` is still answered.
 * 6. A check succeeds, and removing Linus closes his socket with 4001.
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

/**
 * Opens `session`'s live connection, with the token in the Authorization
 * header as the desktop app sends it. Node's WebSocket (undici) takes
 * `headers` as an extension the standard type does not declare.
 */
const connect = (name: string, session: TestSession, workspaceId: string): Promise<Client> =>
  new Promise((resolve, reject) => {
    const init: unknown = { headers: { authorization: `Bearer ${session.token}` } };
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- undici's own extension
    const socket = new WebSocket(liveSocketUrl(origin, workspaceId), init as string[]);
    const client: Client = { name, socket, notices: [], texts: [], closeCode: undefined };
    socket.addEventListener("message", (event) => {
      const text = String(event.data);
      client.texts.push(text);
      const notice = readLiveNotice(text);
      if (notice !== undefined) {
        client.notices.push(notice);
      }
    });
    socket.addEventListener("close", (event) => {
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
    clients.push(a, g, l);
    for (const client of [a, g, l]) {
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

    log(`every socket stays open and silent for ${idleSeconds} s, so the room can hibernate`);
    await sleep(idleSeconds * 1000);

    await checkRouting("after idling");
    a.socket.send(livePing);
    for (let waited = 0; !a.texts.includes(livePong); waited += 50) {
      if (waited > 5_000) throw new Error("Ada got no pong");
      await sleep(50);
    }
    log("PASS Ada got pong for ping");

    await call(linus, "POST", liveCheckPath(workspace.id), Schema.Unknown);
    log("PASS Linus's check answered 200");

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
