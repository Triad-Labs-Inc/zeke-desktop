import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  AgentWorkspaceNotAllowed,
  ConnectedAgentsTurnedOff,
  NoAgentConnection,
  NoChannelAccess,
  WorkspaceRoleNotAllowed,
  type AgentConnection,
  createWorkspace,
  endAgentConnection,
  findAgentConnection,
  findAgentConnectionByToken,
  findAgentConnectionToApp,
  findAgentWorkspace,
  findChannelAccess,
  findWorkspaceMember,
  leaveWorkspace,
  listOpenAgentConversations,
  listWorkspacesForAgent,
  noteAgentConnectionUsed,
  saveAgentConnection,
  setAgentConnectionAccess,
  setAgentConversationOpen,
  setConnectedAgentsEnabled,
  startConversation,
} from "../src/index.ts";
import {
  addSpentOAuthTokenForTests,
  addWorkspaceMemberForTests,
  ageOAuthClientForTests,
  endGuestAccessForTests,
} from "../src/testing.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

const makeApp = Effect.gen(function* () {
  const clientId = `app-${crypto.randomUUID()}`;
  yield* ageOAuthClientForTests(clientId, 0);
  return clientId;
});

/** Ada owns Fernhill and Marlow; Bob is an ordinary member of both. */
const makeTeam = Effect.gen(function* () {
  const ada = yield* insertUser("Ada");
  const bob = yield* insertUser("Bob");
  const fernhill = (yield* createWorkspace({ name: "Fernhill Labs", userId: ada })).id;
  const marlow = (yield* createWorkspace({ name: "Marlow Studio", userId: ada })).id;
  for (const workspaceId of [fernhill, marlow]) {
    yield* addWorkspaceMemberForTests({ workspaceId, userId: bob, role: "member" });
  }
  return { ada, bob, fernhill, marlow, clientId: yield* makeApp };
});

const connect = (
  userId: string,
  clientId: string,
  workspaces: "all" | ReadonlyArray<string>,
  access: { readonly canSend?: boolean; readonly canEdit?: boolean } = {},
) =>
  saveAgentConnection({
    userId,
    clientId,
    choice: { workspaces, canSend: false, canEdit: true, ...access },
  });

/** What a call naming the workspace is told: `works`, or the refusal's tag. */
const reach = (connection: AgentConnection, workspaceId: string) =>
  findAgentWorkspace(connection, workspaceId).pipe(
    Effect.as("works"),
    Effect.catchTags({
      NoAgentConnection: () => Effect.succeed("ended"),
      NotAWorkspaceMember: () => Effect.succeed("not a member"),
      ConnectedAgentsTurnedOff: () => Effect.succeed("turned off"),
      AgentWorkspaceNotAllowed: () => Effect.succeed("not allowed"),
    }),
  );

const adminOf = (workspaceId: string, userId: string) =>
  findWorkspaceMember({ workspaceId, userId });

const leave = (workspaceId: string, userId: string) =>
  Effect.gen(function* () {
    yield* leaveWorkspace(yield* findWorkspaceMember({ workspaceId, userId }));
  });

const find = (userId: string, connectionId: string) =>
  findAgentConnection({ userId, connectionId }).pipe(
    Effect.map((found) => found.id),
    Effect.catchTag("NoAgentConnection", () => Effect.undefined),
  );

const idOf = (tokenHash: string, resource = "https://zeke.test/mcp") =>
  findAgentConnectionByToken({ tokenHash, resource }).pipe(
    Effect.map((found) => found.connection.id),
    Effect.catchTag("NoAgentConnection", () => Effect.undefined),
  );

describe("a connection", () => {
  it.effect(
    "is one per person and app, and a new one after a disconnect",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { ada, bob, fernhill, marlow, clientId } = yield* makeTeam;
          const [first, second] = yield* Effect.all(
            [connect(ada, clientId, [fernhill]), connect(ada, clientId, [fernhill])],
            { concurrency: 2 },
          );
          assert.strictEqual(first.id, second.id);

          const changed = yield* connect(ada, clientId, [marlow], { canSend: true });
          assert.strictEqual(changed.id, first.id);
          assert.isTrue(changed.canSend);
          assert.strictEqual(yield* reach(first, fernhill), "not allowed");
          assert.strictEqual(yield* reach(first, marlow), "works");

          const bobs = yield* connect(bob, clientId, "all");
          yield* endAgentConnection(first);
          yield* endAgentConnection(first);
          assert.strictEqual(yield* reach(first, marlow), "ended");
          assert.isUndefined(yield* findAgentConnectionToApp({ userId: ada, clientId }));
          assert.strictEqual(yield* reach(bobs, marlow), "works");

          const again = yield* connect(ada, clientId, [marlow]);
          assert.notStrictEqual(again.id, first.id);
          assert.isFalse(again.canSend);
          assert.strictEqual(yield* reach(first, marlow), "ended");
        }),
      ),
    timeout,
  );

  it.effect(
    "is found only by its own person",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { ada, bob, clientId } = yield* makeTeam;
          const { id } = yield* connect(ada, clientId, "all");
          assert.strictEqual(yield* find(ada, id), id);
          assert.isUndefined(yield* find(bob, id));
          assert.isUndefined(yield* find(ada, "nothing"));
        }),
      ),
    timeout,
  );

  it.effect(
    "answers for a token that has not expired, for the right address, until it ends",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { ada, clientId } = yield* makeTeam;
          const connection = yield* connect(ada, clientId, "all");
          const add = (hours: number) =>
            addSpentOAuthTokenForTests({
              connectionId: connection.id,
              userId: ada,
              clientId,
              kind: "access",
              hours,
            });
          const live = yield* add(-1);
          assert.strictEqual(yield* idOf(live), connection.id);
          assert.isUndefined(yield* idOf(live, "https://other.test/mcp"));
          assert.isUndefined(yield* idOf(yield* add(1)));
          assert.isUndefined(yield* idOf("nothing"));

          yield* noteAgentConnectionUsed(connection);
          const used = yield* findAgentConnection({ userId: ada, connectionId: connection.id });
          assert.isNotNull(used.lastUsedAt);

          yield* endAgentConnection(connection);
          assert.isUndefined(yield* idOf(live));
          // What a renewal racing the disconnect would write: refused by Postgres.
          assert.isTrue(
            yield* add(-1).pipe(
              Effect.as(false),
              Effect.orElseSucceed(() => true),
            ),
          );
        }),
      ),
    timeout,
  );

  it.effect(
    "changes sending and editing apart, on the next call",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { ada, fernhill, clientId } = yield* makeTeam;
          const before = yield* connect(ada, clientId, [fernhill], { canEdit: false });
          yield* setAgentConnectionAccess(before, { canSend: true });
          const { connection } = yield* findAgentWorkspace(before, fernhill);
          assert.isTrue(connection.canSend);
          assert.isFalse(connection.canEdit);
          yield* endAgentConnection(before);
          const ended = yield* setAgentConnectionAccess(before, { canEdit: true }).pipe(
            Effect.flip,
          );
          assert.instanceOf(ended, NoAgentConnection);
        }),
      ),
    timeout,
  );
});

describe("where a connection works", () => {
  it.effect(
    "is refused at once for another's workspace, one turned off, or none",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { ada, bob, fernhill, marlow, clientId } = yield* makeTeam;
          const carol = yield* insertUser("Carol");
          const carols = (yield* createWorkspace({ name: "Carol's", userId: carol })).id;
          yield* setConnectedAgentsEnabled(yield* adminOf(marlow, ada), false);
          for (const picked of [[], [carols], [fernhill, carols], [marlow], ["not-an-id"]]) {
            const refused = yield* connect(bob, clientId, picked).pipe(Effect.flip);
            assert.instanceOf(refused, AgentWorkspaceNotAllowed);
          }
          assert.isUndefined(yield* findAgentConnectionToApp({ userId: bob, clientId }));
          const all = yield* connect(bob, clientId, "all");
          assert.strictEqual(yield* reach(all, carols), "not a member");
          assert.strictEqual(yield* reach(all, "not-an-id"), "not a member");
        }),
      ),
    timeout,
  );

  it.effect(
    "follows the person's membership: later ones only under all, and rejoining",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { ada, bob, fernhill, marlow, clientId } = yield* makeTeam;
          const picked = yield* connect(bob, clientId, [fernhill, marlow]);
          const all = yield* connect(bob, yield* makeApp, "all");
          const later = (yield* createWorkspace({ name: "Later", userId: ada })).id;
          yield* addWorkspaceMemberForTests({ workspaceId: later, userId: bob, role: "member" });
          assert.strictEqual(yield* reach(picked, later), "not allowed");
          assert.strictEqual(yield* reach(all, later), "works");

          yield* leave(fernhill, bob);
          for (const connection of [picked, all]) {
            assert.strictEqual(yield* reach(connection, fernhill), "not a member");
            assert.strictEqual(yield* reach(connection, marlow), "works");
          }
          yield* addWorkspaceMemberForTests({ workspaceId: fernhill, userId: bob, role: "member" });
          assert.strictEqual(yield* reach(picked, fernhill), "not allowed");
          assert.strictEqual(yield* reach(all, fernhill), "works");
        }),
      ),
    timeout,
  );

  it.effect(
    "ends with a guest's access",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { fernhill, clientId } = yield* makeTeam;
          const gus = yield* insertUser("Gus");
          yield* addWorkspaceMemberForTests({ workspaceId: fernhill, userId: gus, role: "guest" });
          const connection = yield* connect(gus, clientId, [fernhill]);
          assert.strictEqual(yield* reach(connection, fernhill), "works");
          yield* endGuestAccessForTests({ workspaceId: fernhill, userId: gus });
          assert.strictEqual(yield* reach(connection, fernhill), "not a member");
          assert.deepStrictEqual(yield* listWorkspacesForAgent({ userId: gus, connection }), []);
        }),
      ),
    timeout,
  );

  it.effect(
    "stops when an admin turns it off, and needs the person again after it is on",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { ada, bob, fernhill, marlow, clientId } = yield* makeTeam;
          const picked = yield* connect(bob, clientId, [fernhill, marlow]);
          const allId = yield* makeApp;
          const all = yield* connect(bob, allId, "all");
          const refused = yield* setConnectedAgentsEnabled(
            yield* adminOf(fernhill, bob),
            false,
          ).pipe(Effect.flip);
          assert.instanceOf(refused, WorkspaceRoleNotAllowed);

          const admin = yield* adminOf(fernhill, ada);
          assert.isFalse((yield* setConnectedAgentsEnabled(admin, true)).changed);
          assert.strictEqual(yield* reach(picked, fernhill), "works");
          assert.isTrue((yield* setConnectedAgentsEnabled(admin, false)).changed);
          // Someone who connects to everything while it is off has not allowed it either.
          const during = yield* connect(ada, clientId, "all");
          for (const connection of [picked, all, during]) {
            assert.strictEqual(yield* reach(connection, fernhill), "turned off");
            assert.strictEqual(yield* reach(connection, marlow), "works");
          }
          yield* setConnectedAgentsEnabled(admin, true);
          for (const connection of [picked, all, during]) {
            assert.strictEqual(yield* reach(connection, fernhill), "not allowed");
          }
          assert.deepStrictEqual(
            (yield* listWorkspacesForAgent({ userId: bob, connection: all })).map(
              ({ name, turnedOff, allowed }) => ({ name, turnedOff, allowed }),
            ),
            [
              { name: "Fernhill Labs", turnedOff: false, allowed: false },
              { name: "Marlow Studio", turnedOff: false, allowed: true },
            ],
          );
          yield* connect(bob, allId, "all");
          assert.strictEqual(yield* reach(all, fernhill), "works");
        }),
      ),
    timeout,
  );

  it.effect(
    "is never left allowed by an approval that races the admin",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { ada, bob, fernhill, marlow } = yield* makeTeam;
          const admin = yield* adminOf(fernhill, ada);
          for (let round = 0; round < 8; round += 1) {
            const clientId = yield* makeApp;
            const [connection] = yield* Effect.all(
              [
                connect(bob, clientId, round % 2 === 0 ? "all" : [fernhill]).pipe(
                  Effect.catchTag("AgentWorkspaceNotAllowed", () =>
                    connect(bob, clientId, [marlow]),
                  ),
                ),
                // The admin approving one of their own at the same moment must not deadlock.
                connect(ada, clientId, "all"),
                setConnectedAgentsEnabled(admin, false),
              ],
              { concurrency: "unbounded" },
            );
            assert.strictEqual(yield* reach(connection, fernhill), "turned off");
            yield* setConnectedAgentsEnabled(admin, true);
            assert.strictEqual(yield* reach(connection, fernhill), "not allowed");
          }
        }),
      ),
    timeout,
  );
});

describe("opened DMs", () => {
  it.effect(
    "are only the person's own, one by one, and close with the workspace",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { ada, bob, fernhill, marlow, clientId } = yield* makeTeam;
          const carol = yield* insertUser("Carol");
          yield* addWorkspaceMemberForTests({
            workspaceId: fernhill,
            userId: carol,
            role: "member",
          });
          const connection = yield* connect(bob, clientId, "all");
          const workspace = yield* findAgentWorkspace(connection, fernhill);
          const { member } = workspace;
          const dmWith = (userIds: ReadonlyArray<string>, as = member) =>
            Effect.gen(function* () {
              const { conversation } = yield* startConversation(as, userIds);
              return yield* findChannelAccess(as, conversation.id);
            });
          const withAda = yield* dmWith([ada]);
          const withCarol = yield* dmWith([carol]);
          const adaCarol = yield* dmWith([carol], yield* adminOf(fernhill, ada));
          const opened = listOpenAgentConversations(workspace);
          assert.deepStrictEqual(yield* opened, []);

          yield* setAgentConversationOpen(workspace, withAda, true);
          yield* setAgentConversationOpen(workspace, withAda, true);
          assert.deepStrictEqual(yield* opened, [withAda.channelId]);
          for (const other of [adaCarol, yield* dmWith([ada], yield* adminOf(marlow, bob))]) {
            const refused = yield* setAgentConversationOpen(workspace, other, true).pipe(
              Effect.flip,
            );
            assert.instanceOf(refused, NoChannelAccess);
          }
          yield* setAgentConversationOpen(workspace, withCarol, true);
          yield* setAgentConversationOpen(workspace, withCarol, false);
          assert.deepStrictEqual(yield* opened, [withAda.channelId]);

          const admin = yield* adminOf(fernhill, ada);
          yield* setConnectedAgentsEnabled(admin, false);
          const off = yield* setAgentConversationOpen(workspace, withAda, true).pipe(Effect.flip);
          assert.instanceOf(off, ConnectedAgentsTurnedOff);
          yield* setConnectedAgentsEnabled(admin, true);
          yield* connect(bob, clientId, "all");
          assert.deepStrictEqual(yield* opened, []);

          yield* setAgentConversationOpen(workspace, withAda, true);
          yield* connect(bob, clientId, [marlow]);
          yield* connect(bob, clientId, "all");
          assert.deepStrictEqual(yield* opened, []);

          yield* setAgentConversationOpen(workspace, withAda, true);
          yield* leave(fernhill, bob);
          yield* addWorkspaceMemberForTests({ workspaceId: fernhill, userId: bob, role: "member" });
          assert.deepStrictEqual(yield* opened, []);
        }),
      ),
    timeout,
  );
});
