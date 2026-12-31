import { assert, describe, it } from "@effect/vitest";
import {
  addChannelMember,
  changeMemberRole,
  createChannel,
  createWorkspace,
  Database,
  findAgentConnection,
  findChannelAccess,
  findWorkspaceMember,
  hideConversation,
  leaveWorkspace,
  setConnectedAgentsEnabled,
  startConversation,
} from "@zeke/db";
import {
  addWorkspaceMemberForTests,
  connectAgentForTests,
  endGuestAccessForTests,
} from "@zeke/db/testing";
import { localServerOrigin } from "@zeke/shared";
import {
  ConnectedAgentDetails,
  connectedAgentDmPath,
  connectedAgentPath,
  ConnectedAgents,
  ConnectedAgentSaved,
  connectedAgentsPath,
  connectedAgentWorkspacesPath,
  workspaceConnectedAgentsPath,
} from "@zeke/shared/Server";
import { Effect, Schema } from "effect";
import { createSignedInUser, deleteUser, makeTestHandler } from "./testBetterAuth.ts";
import { callback, makeAgentsServer, readJson, resource, timeout } from "./testConnectedAgents.ts";

/**
 * Settings › Connected agents, through the Worker's own handler: a person's
 * own connections and nobody else's, and the workspace's switch.
 */

const list = Schema.decodeUnknownEffect(ConnectedAgents);
const details = Schema.decodeUnknownEffect(ConnectedAgentDetails);
const saved = Schema.decodeUnknownEffect(ConnectedAgentSaved);

/** Ada owns Fernhill, where Bob and Cleo are; Bob owns Marlow, where Ada is. */
const makeTeam = Effect.gen(function* () {
  const server = yield* makeAgentsServer();
  const db = <A, E>(effect: Effect.Effect<A, E, Database>) =>
    effect.pipe(Effect.provideService(Database, server.database));
  const [ada, bob, cleo] = yield* Effect.all([
    createSignedInUser(server.betterAuth, "Ada"),
    createSignedInUser(server.betterAuth, "Bob"),
    createSignedInUser(server.betterAuth, "Cleo"),
  ]);
  const create = (name: string, userId: string) =>
    Effect.map(db(createWorkspace({ name, userId })), (workspace) => workspace.id);
  const fernhill = yield* create("Fernhill Labs", ada.user.id);
  const marlow = yield* create("Marlow Studio", bob.user.id);
  const add = (workspaceId: string, userId: string, role: "member" | "guest" = "member") =>
    db(addWorkspaceMemberForTests({ workspaceId, userId, role }));
  yield* add(fernhill, bob.user.id);
  yield* add(fernhill, cleo.user.id);
  yield* add(marlow, ada.user.id);

  const connect = (userId: string, workspaces: "all" | ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const answer = yield* server.register({ client_name: "Notes", redirect_uris: [callback] });
      const clientId = String((yield* readJson(answer))["client_id"]);
      const connection = yield* db(
        connectAgentForTests({
          userId,
          clientId,
          choice: { workspaces, canSend: false, canEdit: true },
        }),
      );
      return connection.id;
    });

  const member = (workspaceId: string, userId: string) =>
    db(findWorkspaceMember({ workspaceId, userId }));

  const send = (cookie: string, method: string, path: string, body?: object) =>
    server.fetch(path, {
      method,
      headers: {
        cookie,
        origin: localServerOrigin,
        ...(method === "GET" ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  /** The status, and the refusal's tag when it is one. */
  const said = (cookie: string, method: string, path: string, body?: object) =>
    Effect.gen(function* () {
      const answer = yield* send(cookie, method, path, body);
      return [answer.status, (yield* readJson(answer))["_tag"]];
    });

  const read = (cookie: string, path: string) =>
    Effect.flatMap(send(cookie, "GET", path), readJson);

  return {
    ...server,
    db,
    ada,
    bob,
    cleo,
    fernhill,
    marlow,
    add,
    connect,
    member,
    send,
    said,
    read,
    dm: (workspaceId: string, from: string, to: string) =>
      Effect.gen(function* () {
        const started = yield* db(startConversation(yield* member(workspaceId, from), [to]));
        return started.conversation.id;
      }),
    cleanUp: Effect.forEach([ada, bob, cleo], (person) =>
      deleteUser(server.betterAuth, person.user.id),
    ),
  };
});

const notFound = [404, "ConnectedAgentNotFound"];
const changed = [409, "ConnectedAgentWorkspaceChanged"];

describe("a person's connected agents", () => {
  it.live(
    "are listed with this server's address, read, changed and disconnected",
    () =>
      Effect.gen(function* () {
        const t = yield* makeTeam;
        const { cookie } = t.ada;
        const empty = yield* list(yield* t.read(cookie, connectedAgentsPath));
        assert.deepStrictEqual([empty.address, empty.agents.length], [resource, 0]);

        const id = yield* t.connect(t.ada.user.id, [t.fernhill]);
        const answer = yield* t.send(cookie, "GET", connectedAgentsPath);
        assert.strictEqual(answer.headers.get("cache-control"), "no-store");
        const [agent] = (yield* list(yield* readJson(answer))).agents;
        assert.isDefined(agent);
        assert.strictEqual(agent.id, id);
        assert.strictEqual(agent.name, "Notes");
        assert.deepStrictEqual(agent.verified, { kind: "self-registered" });
        assert.deepStrictEqual(
          [agent.canSend, agent.canEdit, agent.allWorkspaces, agent.lastUsedAt],
          [false, true, false, null],
        );
        assert.deepStrictEqual(
          agent.workspaces.map((one) => [one.name, one.allowed]),
          [
            ["Fernhill Labs", true],
            ["Marlow Studio", false],
          ],
        );

        const sends = yield* saved(
          yield* Effect.flatMap(
            t.send(cookie, "PATCH", connectedAgentPath(id), {
              canSend: true,
              placesSeen: agent.placesSeen,
            }),
            readJson,
          ),
        );
        assert.deepStrictEqual([sends.agent.canSend, sends.agent.canEdit], [true, true]);
        const everywhere = yield* saved(
          yield* Effect.flatMap(
            t.send(cookie, "PUT", connectedAgentWorkspacesPath(id), {
              workspaces: "all",
              allowAgain: [],
              seen: sends.agent.seen,
            }),
            readJson,
          ),
        );
        assert.isTrue(everywhere.agent.allWorkspaces);
        assert.isTrue(everywhere.agent.workspaces.every((one) => one.allowed));

        assert.deepStrictEqual(yield* t.said(cookie, "DELETE", connectedAgentPath(id)), [
          200,
          "ConnectedAgentEnded",
        ]);
        // Another window still shows it: nothing there brings it back.
        for (const [method, path, body] of [
          ["GET", connectedAgentPath(id), undefined],
          ["PATCH", connectedAgentPath(id), { canSend: true, placesSeen: "" }],
          [
            "PUT",
            connectedAgentWorkspacesPath(id),
            { workspaces: "all", allowAgain: [], seen: "" },
          ],
          ["DELETE", connectedAgentPath(id), undefined],
        ] as const) {
          assert.deepStrictEqual(yield* t.said(cookie, method, path, body), notFound);
        }
        assert.lengthOf((yield* list(yield* t.read(cookie, connectedAgentsPath))).agents, 0);
        assert.notInclude(t.logLines.join("\n"), "Notes");
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "do not exist for anybody else, nor without a session",
    () =>
      Effect.gen(function* () {
        const t = yield* makeTeam;
        const id = yield* t.connect(t.ada.user.id, [t.fernhill]);
        const dm = yield* t.dm(t.fernhill, t.ada.user.id, t.bob.user.id);
        const routes = [
          ["GET", connectedAgentPath(id), undefined],
          ["PATCH", connectedAgentPath(id), { canSend: true, placesSeen: "" }],
          [
            "PUT",
            connectedAgentWorkspacesPath(id),
            { workspaces: "all", allowAgain: [], seen: "" },
          ],
          ["PUT", connectedAgentDmPath(id, t.fernhill, dm), undefined],
          ["DELETE", connectedAgentDmPath(id, t.fernhill, dm), undefined],
          ["DELETE", connectedAgentPath(id), undefined],
        ] as const;
        for (const [method, path, body] of routes) {
          assert.deepStrictEqual(yield* t.said(t.bob.cookie, method, path, body), notFound);
          assert.deepStrictEqual(yield* t.said("", method, path, body), [401, "NotSignedIn"]);
        }
        assert.lengthOf((yield* list(yield* t.read(t.bob.cookie, connectedAgentsPath))).agents, 0);
        const kept = yield* t.db(findAgentConnection({ connectionId: id, userId: t.ada.user.id }));
        assert.deepStrictEqual([kept.canSend, kept.allWorkspaces], [false, false]);
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "take only a JSON request that says what it may",
    () =>
      Effect.gen(function* () {
        const t = yield* makeTeam;
        const id = yield* t.connect(t.ada.user.id, [t.fernhill]);
        const { cookie } = t.ada;
        assert.deepStrictEqual(
          yield* t.said(cookie, "PATCH", connectedAgentPath(id), {
            canSend: "yes",
            placesSeen: "",
          }),
          [400, "InvalidWorkspaceRequest"],
        );
        assert.deepStrictEqual(
          yield* t.said(cookie, "PUT", connectedAgentWorkspacesPath(id), { workspaces: "all" }),
          [400, "InvalidWorkspaceRequest"],
        );
        // What a form on another site could send.
        const plain = yield* t.fetch(connectedAgentPath(id), {
          method: "DELETE",
          headers: { cookie, origin: localServerOrigin },
        });
        assert.isAtLeast(plain.status, 400);
        for (const path of [
          `${connectedAgentPath(id)}/more`,
          `${connectedAgentWorkspacesPath(id)}/${t.fernhill}`,
        ]) {
          assert.strictEqual((yield* t.send(cookie, "GET", path)).status, 404);
        }
        assert.lengthOf((yield* list(yield* t.read(cookie, connectedAgentsPath))).agents, 1);
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "are the ordinary 404 while the feature is off",
    () =>
      Effect.gen(function* () {
        const t = yield* makeTeam;
        const off = makeTestHandler(t.auth);
        for (const path of [
          connectedAgentsPath,
          connectedAgentPath("x"),
          workspaceConnectedAgentsPath(t.fernhill),
        ]) {
          const answer = yield* Effect.promise(() =>
            off(path, { headers: { cookie: t.ada.cookie } }),
          );
          assert.strictEqual(answer.status, 404);
          assert.notInclude(yield* Effect.promise(() => answer.text()), "_tag");
        }
        yield* t.cleanUp;
      }),
    timeout,
  );
});

describe("where an agent works", () => {
  it.live(
    "is only ever a workspace the person is in, and one that must be allowed again waits for them",
    () =>
      Effect.gen(function* () {
        const t = yield* makeTeam;
        const { cookie } = t.ada;
        const foreign = (yield* t.db(createWorkspace({ name: "Bob's", userId: t.bob.user.id }))).id;
        const id = yield* t.connect(t.ada.user.id, [t.fernhill, t.marlow]);
        const seenNow = Effect.map(
          Effect.flatMap(t.read(cookie, connectedAgentPath(id)), details),
          ({ agent }) => agent.seen,
        );
        const pick = (
          workspaces: "all" | ReadonlyArray<string> | undefined,
          again: ReadonlyArray<string>,
          seen?: string,
        ) =>
          Effect.gen(function* () {
            return yield* t.said(cookie, "PUT", connectedAgentWorkspacesPath(id), {
              ...(workspaces === undefined ? {} : { workspaces }),
              allowAgain: again,
              seen: seen ?? (yield* seenNow),
            });
          });
        const allowed = Effect.gen(function* () {
          const { agent } = yield* details(yield* t.read(cookie, connectedAgentPath(id)));
          return agent.workspaces
            .filter((one) => one.allowed && !one.turnedOff)
            .map((one) => one.id);
        });
        assert.deepStrictEqual(yield* pick([t.fernhill, foreign], []), changed);
        assert.deepStrictEqual(yield* pick([], []), changed);
        assert.deepStrictEqual(yield* allowed, [t.fernhill, t.marlow]);

        const bobInMarlow = yield* t.member(t.marlow, t.bob.user.id);
        const beforeSwitch = yield* seenNow;
        yield* t.db(setConnectedAgentsEnabled(bobInMarlow, false));
        assert.deepStrictEqual(yield* allowed, [t.fernhill]);
        yield* t.db(setConnectedAgentsEnabled(bobInMarlow, true));
        const [, marlow] = (yield* details(yield* t.read(cookie, connectedAgentPath(id)))).agent
          .workspaces;
        assert.deepStrictEqual([marlow?.allowed, marlow?.mustAllowAgain], [false, true]);

        // Neither a screen from before, another setting nor "all" allows it unasked.
        assert.deepStrictEqual(
          yield* pick([t.fernhill, t.marlow], [t.marlow], beforeSwitch),
          changed,
        );
        const { placesSeen } = (yield* details(yield* t.read(cookie, connectedAgentPath(id))))
          .agent;
        const send = (seen: string) =>
          t.said(cookie, "PATCH", connectedAgentPath(id), { canSend: true, placesSeen: seen });
        assert.deepStrictEqual(yield* send(`${placesSeen} elsewhere`), changed);
        assert.deepStrictEqual(yield* send(placesSeen), [200, "ConnectedAgentSaved"]);
        // Someone in hundreds of workspaces can turn it off too.
        const inMany = `true ${`${t.fernhill}:yes `.repeat(1_000)}`;
        const off = { canSend: false, placesSeen: inMany };
        assert.deepStrictEqual(yield* t.said(cookie, "PATCH", connectedAgentPath(id), off), [
          200,
          "ConnectedAgentSaved",
        ]);
        assert.deepStrictEqual(yield* send(placesSeen), [200, "ConnectedAgentSaved"]);
        assert.deepStrictEqual(yield* pick([t.fernhill, t.marlow], []), changed);
        assert.deepStrictEqual(yield* pick("all", []), [200, "ConnectedAgentSaved"]);
        assert.deepStrictEqual(yield* allowed, [t.fernhill]);
        assert.deepStrictEqual(yield* pick(undefined, [t.marlow]), [200, "ConnectedAgentSaved"]);
        assert.deepStrictEqual(yield* allowed, [t.fernhill, t.marlow]);

        yield* t.db(leaveWorkspace(yield* t.member(t.marlow, t.ada.user.id)));
        assert.deepStrictEqual(yield* allowed, [t.fernhill]);
        assert.deepStrictEqual(yield* pick([t.fernhill, t.marlow], [t.marlow]), changed);
        yield* t.cleanUp;
      }),
    timeout,
  );
});

describe("the DMs opened to an agent", () => {
  it.live(
    "are the person's own, one by one, where it works",
    () =>
      Effect.gen(function* () {
        const t = yield* makeTeam;
        const { cookie } = t.ada;
        const [ada, bob, cleo] = [t.ada.user.id, t.bob.user.id, t.cleo.user.id];
        const id = yield* t.connect(ada, [t.fernhill]);
        const withBob = yield* t.dm(t.fernhill, ada, bob);
        const elsewhere = yield* t.dm(t.marlow, ada, bob);
        const theirs = yield* t.dm(t.fernhill, bob, cleo);
        const channel = yield* t.db(
          createChannel(yield* t.member(t.fernhill, ada), { name: "plans", visibility: "public" }),
        );
        const put = (workspaceId: string, conversationId: string) =>
          t.said(cookie, "PUT", connectedAgentDmPath(id, workspaceId, conversationId));
        const dms = Effect.map(
          Effect.flatMap(t.read(cookie, connectedAgentPath(id)), details),
          (all) => all.dms,
        );

        const before = yield* dms;
        assert.deepStrictEqual(
          before.map((one) => one.workspaceId),
          [t.fernhill],
        );
        const mine = before[0]?.conversations.find((one) => one.id === withBob);
        assert.isDefined(mine);
        assert.isFalse(mine.isOpen);
        assert.include(
          mine.people.map((person) => person.name),
          "Bob",
        );
        assert.isUndefined(before[0]?.conversations.find((one) => one.id === theirs));

        assert.deepStrictEqual(yield* put(t.fernhill, theirs), [404, "ChannelNotFound"]);
        assert.deepStrictEqual(yield* put(t.fernhill, channel.id), [404, "ChannelNotFound"]);
        assert.deepStrictEqual(yield* put(t.fernhill, elsewhere), [404, "ChannelNotFound"]);
        assert.deepStrictEqual(yield* put(t.marlow, elsewhere), changed);

        const open = Effect.map(dms, (all) =>
          all.flatMap((one) =>
            one.conversations.filter((conversation) => conversation.isOpen).map(({ id: dm }) => dm),
          ),
        );
        assert.deepStrictEqual(yield* open, []);
        const told = yield* t.send(cookie, "PUT", connectedAgentDmPath(id, t.fernhill, withBob));
        assert.deepStrictEqual(yield* readJson(told), {
          _tag: "ConnectedAgentDmSaved",
          isOpen: true,
        });
        assert.deepStrictEqual(yield* open, [withBob]);
        yield* t.said(cookie, "DELETE", connectedAgentDmPath(id, t.fernhill, withBob));
        assert.deepStrictEqual(yield* open, []);
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "still show, to be closed, when an open one is hidden and empty",
    () =>
      Effect.gen(function* () {
        const t = yield* makeTeam;
        const [ada, bob, cleo] = [t.ada.user.id, t.bob.user.id, t.cleo.user.id];
        const id = yield* t.connect(ada, [t.fernhill]);
        const opened = yield* t.dm(t.fernhill, ada, bob);
        const notOpened = yield* t.dm(t.fernhill, ada, cleo);
        const path = connectedAgentDmPath(id, t.fernhill, opened);
        yield* t.said(t.ada.cookie, "PUT", path);
        const member = yield* t.member(t.fernhill, ada);
        for (const dm of [opened, notOpened]) {
          yield* t.db(Effect.flatMap(findChannelAccess(member, dm), hideConversation));
        }
        const shown = Effect.map(
          Effect.flatMap(t.read(t.ada.cookie, connectedAgentPath(id)), details),
          (all) =>
            all.dms.flatMap((one) =>
              one.conversations
                .filter((dm) => dm.id === opened || dm.id === notOpened)
                .map((dm) => [dm.id, dm.isOpen]),
            ),
        );
        assert.deepStrictEqual(yield* shown, [[opened, true]]);
        yield* t.said(t.ada.cookie, "DELETE", path);
        assert.deepStrictEqual(yield* shown, []);
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "are out of reach once the person's own access ended",
    () =>
      Effect.gen(function* () {
        const t = yield* makeTeam;
        const [ada, bob] = [t.ada.user.id, t.bob.user.id];
        const { id: workspaceId } = yield* t.db(createWorkspace({ name: "Visit", userId: bob }));
        yield* t.add(workspaceId, ada, "guest");
        const bobThere = yield* t.member(workspaceId, bob);
        const { id: shared } = yield* t.db(
          createChannel(bobThere, { name: "visit", visibility: "public" }),
        );
        yield* t.db(
          Effect.flatMap(findChannelAccess(bobThere, shared), (access) =>
            addChannelMember(access, ada),
          ),
        );
        const id = yield* t.connect(ada, "all");
        const dm = yield* t.dm(workspaceId, bob, ada);
        const path = connectedAgentDmPath(id, workspaceId, dm);
        assert.deepStrictEqual(yield* t.said(t.ada.cookie, "PUT", path), [
          200,
          "ConnectedAgentDmSaved",
        ]);
        yield* t.db(endGuestAccessForTests({ workspaceId, userId: ada }));
        assert.deepStrictEqual(yield* t.said(t.ada.cookie, "PUT", path), [
          404,
          "WorkspaceNotFound",
        ]);
        const now = yield* details(yield* t.read(t.ada.cookie, connectedAgentPath(id)));
        assert.notInclude(
          [...now.dms.map((one) => one.workspaceId), ...now.agent.workspaces.map((one) => one.id)],
          workspaceId,
        );
        yield* t.cleanUp;
      }),
    timeout,
  );
});

describe("the workspace's switch", () => {
  it.live(
    "is for owners and admins, and tells them only how many people",
    () =>
      Effect.gen(function* () {
        const t = yield* makeTeam;
        const path = workspaceConnectedAgentsPath(t.fernhill);
        const [ada, bob] = [t.ada.user.id, t.bob.user.id];
        yield* t.connect(bob, [t.fernhill]);
        yield* t.connect(bob, "all");
        assert.deepStrictEqual(yield* t.read(t.ada.cookie, path), {
          _tag: "WorkspaceConnectedAgents",
          enabled: true,
          people: 1,
        });

        const refused = [403, "WorkspaceActionNotAllowed"];
        const set = (cookie: string, enabled: boolean, people = 1) =>
          t.said(cookie, "PATCH", path, enabled ? { enabled } : { enabled, people });
        assert.deepStrictEqual(yield* t.said(t.ada.cookie, "PATCH", path, { enabled: false }), [
          400,
          "InvalidWorkspaceRequest",
        ]);
        assert.deepStrictEqual(yield* set(t.ada.cookie, false, 0), changed);
        assert.deepStrictEqual(yield* t.said(t.bob.cookie, "GET", path), refused);
        assert.deepStrictEqual(yield* set(t.bob.cookie, false), refused);
        const role = (name: "admin" | "member") =>
          Effect.gen(function* () {
            yield* t.db(changeMemberRole(yield* t.member(t.fernhill, ada), bob, name));
          });
        yield* role("admin");
        assert.deepStrictEqual(yield* set(t.bob.cookie, false), [200, "WorkspaceConnectedAgents"]);
        yield* role("member");
        assert.deepStrictEqual(yield* set(t.bob.cookie, true), refused);
        assert.deepStrictEqual(yield* t.read(t.ada.cookie, path), {
          _tag: "WorkspaceConnectedAgents",
          enabled: false,
          people: 0,
        });

        const elsewhere = workspaceConnectedAgentsPath(t.marlow);
        assert.deepStrictEqual(yield* t.said(t.cleo.cookie, "GET", elsewhere), [
          404,
          "WorkspaceNotFound",
        ]);
        assert.deepStrictEqual(yield* t.said("", "GET", path), [401, "NotSignedIn"]);
        yield* t.cleanUp;
      }),
    timeout,
  );
});
