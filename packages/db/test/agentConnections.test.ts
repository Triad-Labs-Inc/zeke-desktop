import { assert, describe, it } from "@effect/vitest";
import { sql } from "drizzle-orm";
import { Deferred, Effect, Fiber } from "effect";
import {
  Database,
  drizzleOf,
  inTransaction,
  toDatabaseError,
  type Transaction,
} from "../src/Database.ts";
import { agentConnectionsQuery } from "../src/agentConnections.ts";
import {
  AgentAccessChanged,
  agentAccessSeen,
  agentPlacesSeen,
  AgentWorkspaceNotAllowed,
  allowAgentMore,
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
  listAgentConnections,
  listOpenAgentConversations,
  listWorkspacesForAgent,
  noteAgentConnectionUsed,
  readConnectedAgentsSetting,
  saveAgentConnection,
  setAgentConnectionAccess,
  setAgentConnectionWorkspaces,
  setAgentConversationOpen,
  setConnectedAgentsEnabled,
  setGuestAccessEnd,
  startConversation,
  undoNewAgentConnection,
} from "../src/index.ts";
import {
  addSpentOAuthTokenForTests,
  addWorkspaceMemberForTests,
  ageOAuthClientForTests,
  connectAgentForTests,
  endGuestAccessForTests,
} from "../src/testing.ts";
import {
  analyzePlanDatabase,
  atLocalDatabase,
  atPlanDatabase,
  decodeExplained,
  insertUser,
  planNodes,
  planTestTimeout,
  timeout,
} from "./testDatabase.ts";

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
  connectAgentForTests({
    userId,
    clientId,
    choice: { workspaces, canSend: false, canEdit: true, ...access },
  });

const seenBy = (connection: AgentConnection) =>
  Effect.gen(function* () {
    const { id: connectionId, userId } = connection;
    const present = yield* findAgentConnection({ connectionId, userId });
    return agentAccessSeen(present, yield* listWorkspacesForAgent({ userId, connection: present }));
  });

/** Turns sending or editing on from a screen that is up to date. */
const turnOn = (
  connection: AgentConnection,
  access: { readonly canSend?: true; readonly canEdit?: true },
) =>
  Effect.gen(function* () {
    const { userId } = connection;
    const shown = yield* listWorkspacesForAgent({ userId, connection });
    return yield* setAgentConnectionAccess(connection, {
      ...access,
      placesSeen: agentPlacesSeen(connection, shown),
    });
  });

/** A choice of workspaces from a screen that is up to date. */
const changeWorkspaces = (
  connection: AgentConnection,
  choice: {
    readonly workspaces?: "all" | ReadonlyArray<string>;
    readonly allowAgain: ReadonlyArray<string>;
  },
) =>
  Effect.flatMap(seenBy(connection), (seen) =>
    setAgentConnectionWorkspaces(connection, { ...choice, seen }),
  );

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

/**
 * Runs `write` in a transaction of its own, starts `other`, waits until that
 * one is blocked by it, then runs `then` in the first and commits.
 */
const whileBlocked = <A, E>(
  write: (tx: Transaction) => Effect.Effect<unknown, unknown>,
  other: Effect.Effect<A, E, Database>,
  then: (tx: Transaction) => Effect.Effect<unknown, unknown> = () => Effect.void,
) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const holding = yield* Deferred.make<number>();
    const goOn = yield* Deferred.make<void>();
    const holder = yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* write(tx);
        const { rows } = yield* tx.execute<{ readonly pid: number }>(
          sql`select pg_backend_pid()::int as pid`,
        );
        yield* Deferred.succeed(holding, rows[0]?.pid ?? 0);
        yield* Deferred.await(goOn);
        yield* then(tx);
      }).pipe(Effect.orDie),
    ).pipe(Effect.forkChild);
    const pid = yield* Deferred.await(holding);
    const waiting = yield* other.pipe(Effect.exit, Effect.forkChild);
    const isBlocked = drizzle
      .execute(
        sql`select 1 from pg_stat_activity
          where datname = current_database() and ${pid}::int = any(pg_blocking_pids(pid))`,
      )
      .pipe(
        Effect.map((result) => result.rows.length > 0),
        Effect.mapError(toDatabaseError),
      );
    let blocked = yield* isBlocked;
    for (let tries = 0; !blocked && tries < 300; tries += 1) {
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)));
      blocked = yield* isBlocked;
    }
    assert.isTrue(blocked);
    yield* Deferred.succeed(goOn, undefined);
    yield* Fiber.join(holder);
    return yield* yield* Fiber.join(waiting);
  });

describe("a connection", () => {
  it.effect(
    "is one per person and app, and a new one after a disconnect",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { ada, bob, fernhill, marlow, clientId } = yield* makeTeam;
          const first = yield* connect(ada, clientId, [fernhill]);
          const second = yield* connect(ada, clientId, [fernhill]);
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
          yield* turnOn(before, { canSend: true });
          const { connection } = yield* findAgentWorkspace(before, fernhill);
          assert.isTrue(connection.canSend);
          assert.isFalse(connection.canEdit);
          yield* endAgentConnection(before);
          const ended = yield* turnOn(before, { canEdit: true }).pipe(Effect.flip);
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
                  // Refused when the admin came first: the next page offers only the other one.
                  Effect.catchTags({
                    AgentWorkspaceNotAllowed: () => connect(bob, clientId, [marlow]),
                    AgentAccessChanged: () => connect(bob, clientId, [marlow]),
                  }),
                ),
                // The admin approving one of their own at the same moment must not deadlock.
                connect(ada, clientId, "all").pipe(
                  Effect.catchTag("AgentAccessChanged", () => connect(ada, clientId, "all")),
                ),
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

describe("a choice made on a page", () => {
  it.effect(
    "is refused once anything the page showed has changed",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { ada, bob, fernhill, marlow, clientId } = yield* makeTeam;
          const seenNow = Effect.gen(function* () {
            const connection = yield* findAgentConnectionToApp({ userId: bob, clientId });
            const shown = yield* listWorkspacesForAgent({ userId: bob, connection });
            return agentAccessSeen(connection, shown);
          });
          const save = (seen: string, workspaces: "all" | ReadonlyArray<string>) =>
            saveAgentConnection({
              userId: bob,
              clientId,
              choice: { workspaces, canSend: true, canEdit: true },
              seen,
            });
          const isRefused = (seen: string, workspaces: "all" | ReadonlyArray<string>) =>
            Effect.gen(function* () {
              const refused = yield* save(seen, workspaces).pipe(Effect.flip);
              assert.instanceOf(refused, AgentAccessChanged);
            });

          // Of two first approvals, one is saved and the other must look again.
          const first = yield* seenNow;
          const both = yield* Effect.all(
            [save(first, "all"), save(first, [marlow])].map((one) =>
              one.pipe(
                Effect.as("saved"),
                Effect.catchTag("AgentAccessChanged", () => Effect.succeed("look again")),
              ),
            ),
            { concurrency: 2 },
          );
          assert.sameMembers(both, ["saved", "look again"]);
          const connection = yield* connect(bob, clientId, "all");

          // An admin's off and on under an open page, for both ways to choose.
          const admin = yield* adminOf(fernhill, ada);
          const open = yield* seenNow;
          yield* setConnectedAgentsEnabled(admin, false);
          yield* isRefused(open, "all");
          yield* setConnectedAgentsEnabled(admin, true);
          yield* isRefused(open, "all");
          yield* isRefused(open, [fernhill]);
          assert.strictEqual(yield* reach(connection, fernhill), "not allowed");
          assert.strictEqual(yield* reach(connection, marlow), "works");

          // The same while the save already waits for the admin's transaction.
          const beforeSwitch = yield* seenNow;
          const late = yield* whileBlocked(
            (tx) =>
              tx.execute(sql`with off as (
                  update workspaces set connected_agents_enabled = true where id = ${marlow}::uuid
                )
                insert into agent_connection_workspaces (connection_id, workspace_id, user_id, allowed)
                values (${connection.id}, ${marlow}::uuid, ${bob}, false)`),
            save(beforeSwitch, "all").pipe(Effect.flip),
          );
          assert.instanceOf(late, AgentAccessChanged);
          assert.strictEqual(yield* reach(connection, marlow), "not allowed");

          // Settings changed elsewhere, also while the save is on its way, then the app disconnected.
          const beforeEdit = yield* seenNow;
          const overtaken = yield* whileBlocked(
            (tx) =>
              tx.execute(
                sql`update agent_connections set can_edit = false where id = ${connection.id}`,
              ),
            save(beforeEdit, "all").pipe(Effect.flip),
          );
          assert.instanceOf(overtaken, AgentAccessChanged);
          yield* isRefused(beforeEdit, "all");

          // More was allowed for all but Marlow and Fernhill; then the app moved to Marlow.
          const beforeMove = yield* seenNow;
          const moved = yield* whileBlocked(
            (tx) =>
              tx.execute(sql`with one as (
                  update agent_connections set all_workspaces = false where id = ${connection.id}
                )
                update agent_connection_workspaces set allowed = true
                where connection_id = ${connection.id} and workspace_id = ${marlow}::uuid`),
            allowAgentMore(connection, { more: { canEdit: true }, seen: beforeMove }).pipe(
              Effect.flip,
            ),
          );
          assert.instanceOf(moved, AgentAccessChanged);
          assert.isFalse(
            (yield* findAgentConnection({ userId: bob, connectionId: connection.id })).canEdit,
          );
          yield* allowAgentMore(connection, { more: { canEdit: true }, seen: yield* seenNow });
          assert.isTrue(
            (yield* findAgentConnection({ userId: bob, connectionId: connection.id })).canEdit,
          );
          const beforeEnd = yield* seenNow;
          yield* endAgentConnection(connection);
          yield* isRefused(beforeEnd, "all");
          assert.isUndefined(yield* findAgentConnectionToApp({ userId: bob, clientId }));
        }),
      ),
    timeout,
  );
});

describe("a new connection that could not be finished", () => {
  it.effect(
    "is taken back, but not once another approval finished on it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { ada, fernhill, clientId } = yield* makeTeam;
          const alone = yield* connect(ada, clientId, [fernhill]);
          yield* undoNewAgentConnection(alone);
          assert.strictEqual(yield* reach(alone, fernhill), "ended");

          const connection = yield* connect(ada, clientId, [fernhill]);
          // The other approval's consent is written, not committed yet, when the undo starts.
          yield* whileBlocked(
            (tx) =>
              tx.execute(sql`insert into oauth_consents
                (id, client_id, user_id, reference_id, scopes, created_at, updated_at)
                values (${crypto.randomUUID()}, ${clientId}, ${ada}, ${connection.id},
                  array['read'], now(), now())`),
            undoNewAgentConnection(connection),
          );
          assert.strictEqual(yield* reach(connection, fernhill), "works");
        }),
      ),
    timeout,
  );
});

describe("turning connected agents off", () => {
  it.effect(
    "waits for a member's own write that goes on to the workspace, without deadlock",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { ada, bob, fernhill, clientId } = yield* makeTeam;
          const connection = yield* connect(bob, clientId, "all");
          // As turning on a doc's public link does: the own member row, then the workspace.
          const { changed } = yield* whileBlocked(
            (tx) =>
              tx.execute(sql`select 1 from workspace_members
                where workspace_id = ${fernhill}::uuid and user_id = ${bob} for update`),
            setConnectedAgentsEnabled(yield* adminOf(fernhill, ada), false),
            (tx) =>
              tx.execute(sql`select 1 from workspaces where id = ${fernhill}::uuid for share`),
          );
          assert.isTrue(changed);
          assert.strictEqual(yield* reach(connection, fernhill), "turned off");
        }),
      ),
    timeout,
  );

  it.effect(
    "is not forgotten by an approval made while a guest's access has ended",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { ada, fernhill, marlow, clientId } = yield* makeTeam;
          const guest = yield* insertUser("Gus");
          const own = (yield* createWorkspace({ name: "Gus's", userId: guest })).id;
          for (const workspaceId of [fernhill, marlow]) {
            yield* addWorkspaceMemberForTests({ workspaceId, userId: guest, role: "guest" });
          }
          const all = yield* connect(guest, clientId, "all");
          const pickedId = yield* makeApp;
          const picked = yield* connect(guest, pickedId, [own, fernhill, marlow]);
          const admin = yield* adminOf(fernhill, ada);
          yield* setConnectedAgentsEnabled(admin, false);
          yield* setConnectedAgentsEnabled(admin, true);
          for (const workspaceId of [fernhill, marlow]) {
            yield* endGuestAccessForTests({ workspaceId, userId: guest });
          }
          yield* connect(guest, pickedId, [own]);
          yield* connect(guest, pickedId, "all");
          yield* connect(guest, clientId, "all");

          const later = new Date(Date.now() + 86_400_000);
          yield* setGuestAccessEnd(admin, guest, later);
          yield* setGuestAccessEnd(yield* adminOf(marlow, ada), guest, later);
          for (const connection of [all, picked]) {
            assert.strictEqual(yield* reach(connection, fernhill), "not allowed");
            assert.strictEqual(yield* reach(connection, marlow), "works");
          }
          // Now that they see it, choosing everything allows it.
          yield* connect(guest, clientId, "all");
          assert.strictEqual(yield* reach(all, fernhill), "works");
        }),
      ),
    timeout,
  );
});

/** Each of the person's workspaces by name, as Settings shows it for the connection. */
const shown = (connection: AgentConnection) =>
  listWorkspacesForAgent({ userId: connection.userId, connection }).pipe(
    Effect.map((all) =>
      Object.fromEntries(
        all.map((one) => [
          one.name,
          one.turnedOff ? "off" : one.allowed ? "works" : one.mustAllowAgain ? "again" : "no",
        ]),
      ),
    ),
  );

describe("changing where a connection works", () => {
  it.effect(
    "saves the choice, and refuses none, another's workspace and one turned off",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { ada, bob, fernhill, marlow, clientId } = yield* makeTeam;
          const carols = (yield* createWorkspace({
            name: "Carol's",
            userId: yield* insertUser("Carol"),
          })).id;
          const connection = yield* connect(bob, clientId, [fernhill], { canSend: true });
          const change = (workspaces: "all" | ReadonlyArray<string>) =>
            changeWorkspaces(connection, { workspaces, allowAgain: [] });

          const inFernhill = yield* findAgentWorkspace(connection, fernhill);
          const { conversation } = yield* startConversation(inFernhill.member, [ada]);
          const dm = yield* findChannelAccess(inFernhill.member, conversation.id);
          yield* setAgentConversationOpen(inFernhill, dm, true);

          yield* change([fernhill, marlow]);
          assert.deepStrictEqual(yield* shown(connection), {
            "Fernhill Labs": "works",
            "Marlow Studio": "works",
          });
          assert.deepStrictEqual(yield* listOpenAgentConversations(inFernhill), [dm.channelId]);
          yield* change("all");
          const saved = yield* findAgentConnection({ userId: bob, connectionId: connection.id });
          assert.isTrue(saved.allWorkspaces && saved.canSend && saved.canEdit);
          yield* change([marlow]);
          assert.deepStrictEqual(yield* shown(connection), {
            "Fernhill Labs": "no",
            "Marlow Studio": "works",
          });
          assert.deepStrictEqual(yield* listOpenAgentConversations(inFernhill), []);

          yield* setConnectedAgentsEnabled(yield* adminOf(fernhill, ada), false);
          for (const picked of [[], [carols], [marlow, carols], [marlow, fernhill], ["x"]]) {
            assert.instanceOf(yield* change(picked).pipe(Effect.flip), AgentWorkspaceNotAllowed);
          }
          assert.strictEqual(yield* reach(connection, marlow), "works");
        }),
      ),
    timeout,
  );

  it.effect(
    "allows a workspace again only when the person said so",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { ada, bob, fernhill, marlow, clientId } = yield* makeTeam;
          const all = yield* connect(bob, clientId, "all");
          const picked = yield* connect(bob, yield* makeApp, [fernhill, marlow]);
          const never = yield* connect(bob, yield* makeApp, [marlow]);
          const admin = yield* adminOf(fernhill, ada);
          yield* setConnectedAgentsEnabled(admin, false);
          const early = yield* changeWorkspaces(all, { allowAgain: [fernhill] }).pipe(Effect.flip);
          assert.instanceOf(early, AgentWorkspaceNotAllowed);
          yield* setConnectedAgentsEnabled(admin, true);

          const again = { "Fernhill Labs": "again", "Marlow Studio": "works" };
          assert.deepStrictEqual(yield* shown(all), again);
          assert.deepStrictEqual(yield* shown(picked), again);
          assert.deepStrictEqual(yield* shown(never), {
            "Fernhill Labs": "no",
            "Marlow Studio": "works",
          });

          // Other changes, and a choice made from a page that is out of date.
          yield* turnOn(all, { canSend: true });
          yield* changeWorkspaces(all, { workspaces: "all", allowAgain: [] });
          assert.deepStrictEqual(yield* shown(all), again);
          yield* changeWorkspaces(picked, { workspaces: [marlow], allowAgain: [] });
          assert.deepStrictEqual(yield* shown(picked), again);
          const outOfDate = yield* changeWorkspaces(picked, {
            workspaces: [fernhill, marlow],
            allowAgain: [],
          }).pipe(Effect.flip);
          assert.instanceOf(outOfDate, AgentWorkspaceNotAllowed);
          assert.deepStrictEqual(yield* shown(picked), again);
          // Naming one that was never allowed allows nothing.
          yield* changeWorkspaces(never, { allowAgain: [fernhill] });
          assert.strictEqual(yield* reach(never, fernhill), "not allowed");

          yield* changeWorkspaces(all, { allowAgain: [fernhill] });
          yield* changeWorkspaces(picked, {
            workspaces: [fernhill, marlow],
            allowAgain: [fernhill],
          });
          for (const connection of [all, picked]) {
            assert.strictEqual(yield* reach(connection, fernhill), "works");
            assert.strictEqual(yield* reach(connection, marlow), "works");
          }
        }),
      ),
    timeout,
  );

  it.effect(
    "never makes a connection that ended meanwhile, nor changes another person's",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { ada, bob, fernhill, marlow, clientId } = yield* makeTeam;
          const connection = yield* connect(bob, clientId, [fernhill]);
          const adas = yield* connect(ada, clientId, [fernhill]);
          const ended = yield* whileBlocked(
            (tx) => tx.execute(sql`delete from agent_connections where id = ${connection.id}`),
            changeWorkspaces(connection, {
              workspaces: [fernhill, marlow],
              allowAgain: [],
            }).pipe(Effect.flip),
          );
          assert.instanceOf(ended, AgentAccessChanged);
          assert.deepStrictEqual(yield* listAgentConnections(bob), []);
          assert.strictEqual(yield* reach(adas, marlow), "not allowed");
        }),
      ),
    timeout,
  );

  it.effect(
    "waits for an admin's switch, and then has to be allowed again",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { bob, fernhill, marlow, clientId } = yield* makeTeam;
          const connection = yield* connect(bob, clientId, [fernhill]);
          const refused = yield* whileBlocked(
            (tx) =>
              tx.execute(sql`select 1 from workspace_members
                where workspace_id = ${fernhill}::uuid order by user_id for update`),
            changeWorkspaces(connection, {
              workspaces: [fernhill, marlow],
              allowAgain: [],
            }).pipe(Effect.flip),
            (tx) =>
              tx.execute(sql`update agent_connection_workspaces set allowed = false
                where workspace_id = ${fernhill}::uuid`),
          );
          assert.instanceOf(refused, AgentAccessChanged);
          assert.deepStrictEqual(yield* shown(connection), {
            "Fernhill Labs": "again",
            "Marlow Studio": "no",
          });
        }),
      ),
    timeout,
  );

  it.effect(
    "is refused from a screen that is out of date, and changes nothing",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { ada, bob, fernhill, marlow, clientId } = yield* makeTeam;
          const admin = yield* adminOf(fernhill, ada);
          const connection = yield* connect(bob, clientId, "all");
          const isRefused = (seen: string) =>
            Effect.gen(function* () {
              const before = yield* shown(connection);
              for (const choice of [
                { workspaces: "all" as const, allowAgain: [fernhill] },
                { workspaces: [marlow], allowAgain: [] },
                { allowAgain: [fernhill] },
              ]) {
                const refused = yield* setAgentConnectionWorkspaces(connection, {
                  ...choice,
                  seen,
                }).pipe(Effect.flip);
                assert.instanceOf(refused, AgentAccessChanged);
              }
              assert.deepStrictEqual(yield* shown(connection), before);
            });

          const beforeSwitch = yield* seenBy(connection);
          yield* setConnectedAgentsEnabled(admin, false);
          yield* isRefused(beforeSwitch);
          yield* setConnectedAgentsEnabled(admin, true);
          yield* isRefused(beforeSwitch);
          // The person's own change, on another computer.
          const beforeChange = yield* seenBy(connection);
          yield* turnOn(connection, { canSend: true });
          yield* isRefused(beforeChange);

          yield* setAgentConnectionWorkspaces(connection, {
            allowAgain: [fernhill],
            seen: yield* seenBy(connection),
          });
          assert.strictEqual(yield* reach(connection, fernhill), "works");
        }),
      ),
    timeout,
  );
});

describe("the lists Settings shows", () => {
  it.effect(
    "have the person's own connections, last used first",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { ada, bob, fernhill, marlow, clientId } = yield* makeTeam;
          const first = yield* connect(bob, clientId, [fernhill]);
          const second = yield* connect(bob, yield* makeApp, "all");
          yield* connect(ada, clientId, "all");
          yield* noteAgentConnectionUsed(first);
          const listed = yield* listAgentConnections(bob);
          assert.deepStrictEqual(
            listed.map((one) => one.connection.id),
            [first.id, second.id],
          );
          for (const { connection, workspaces } of listed) {
            assert.deepStrictEqual(
              workspaces,
              yield* listWorkspacesForAgent({ userId: bob, connection }),
            );
            assert.deepStrictEqual(
              workspaces.map((one) => one.id),
              [fernhill, marlow],
            );
          }
        }),
      ),
    timeout,
  );

  it.effect(
    "find a person's connections through an index",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const bob = yield* insertUser("Bob");
          const drizzle = drizzleOf(yield* Database);
          for (let index = 0; index < 3; index++) {
            yield* connect(bob, yield* makeApp, "all");
          }
          const crowded = yield* makeApp;
          yield* drizzle.execute(sql`
            with people as (
              insert into users (id, name, email)
              select 'plan-' || n, 'Someone', 'plan-' || n || '@example.com'
              from generate_series(1, 3000) as n returning id
            )
            insert into agent_connections (user_id, client_id, can_send, can_edit, all_workspaces)
            select id, ${crowded}, false, true, true from people`);
          yield* analyzePlanDatabase;
          const result = yield* drizzle.execute(
            sql`explain (analyze, format json) ${agentConnectionsQuery(drizzle, bob).getSQL()}`,
          );
          const [
            {
              "QUERY PLAN": [explained],
            },
          ] = decodeExplained(result.rows);
          const scans = planNodes(explained.Plan).filter(
            (node) => node["Relation Name"] === "agent_connections",
          );
          assert.isNotEmpty(scans);
          for (const scan of scans) {
            assert.notStrictEqual(scan["Node Type"], "Seq Scan");
            assert.isAtMost(Number(scan["Actual Rows"]), 3);
          }
        }),
      ),
    planTestTimeout,
  );

  it.effect(
    "tell owners and admins only how many people have an agent at work",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { ada, bob, fernhill, marlow, clientId } = yield* makeTeam;
          const admin = yield* adminOf(fernhill, ada);
          const setting = readConnectedAgentsSetting(admin);
          assert.deepStrictEqual(yield* setting, { enabled: true, people: 0 });
          yield* connect(bob, clientId, "all");
          yield* connect(bob, yield* makeApp, [fernhill]);
          yield* connect(ada, clientId, [marlow]);
          assert.deepStrictEqual(yield* setting, { enabled: true, people: 1 });
          yield* setConnectedAgentsEnabled(admin, false);
          assert.deepStrictEqual(yield* setting, { enabled: false, people: 0 });
          // Works everywhere else: that is not this workspace's to tell.
          yield* connect(ada, yield* makeApp, "all");
          const newcomer = yield* insertUser("Cleo");
          yield* connect(newcomer, clientId, "all");
          yield* addWorkspaceMemberForTests({
            workspaceId: fernhill,
            userId: newcomer,
            role: "member",
          });
          assert.deepStrictEqual(yield* setting, { enabled: false, people: 0 });
          const refused = yield* readConnectedAgentsSetting(yield* adminOf(fernhill, bob)).pipe(
            Effect.flip,
          );
          assert.instanceOf(refused, WorkspaceRoleNotAllowed);
        }),
      ),
    timeout,
  );
});

describe("a switch turned from a screen that is out of date", () => {
  it.effect(
    "never gives sending or editing where the person was not shown it works",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { ada, fernhill, marlow, clientId } = yield* makeTeam;
          const connection = yield* connect(ada, clientId, [fernhill], { canEdit: false });
          const placesSeen = agentPlacesSeen(
            connection,
            yield* listWorkspacesForAgent({ userId: ada, connection }),
          );
          // Two switches of one screen, one after the other, are no conflict.
          yield* setAgentConnectionAccess(connection, { canEdit: true, placesSeen });
          yield* setAgentConnectionAccess(connection, { canEdit: false });
          yield* changeWorkspaces(connection, { workspaces: [fernhill, marlow], allowAgain: [] });
          const refused = yield* setAgentConnectionAccess(connection, {
            canSend: true,
            placesSeen,
          }).pipe(Effect.flip);
          assert.instanceOf(refused, AgentAccessChanged);
          const kept = yield* findAgentConnection({ userId: ada, connectionId: connection.id });
          assert.deepStrictEqual([kept.canSend, kept.canEdit], [false, false]);
          assert.isTrue((yield* turnOn(connection, { canSend: true })).canSend);
          // Taking away needs no such care.
          const off = yield* setAgentConnectionAccess(connection, { canSend: false });
          assert.isFalse(off.canSend);
        }),
      ),
    timeout,
  );

  it.effect(
    "never stops more people than the admin was told of",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { ada, bob, fernhill, clientId } = yield* makeTeam;
          const admin = yield* adminOf(fernhill, ada);
          const { people } = yield* readConnectedAgentsSetting(admin);
          const connection = yield* connect(bob, clientId, [fernhill]);
          const refused = yield* setConnectedAgentsEnabled(admin, false, {
            peopleSeen: people,
          }).pipe(Effect.flip);
          assert.instanceOf(refused, AgentAccessChanged);
          assert.strictEqual(yield* reach(connection, fernhill), "works");
          yield* setConnectedAgentsEnabled(admin, false, { peopleSeen: people + 1 });
          assert.strictEqual(yield* reach(connection, fernhill), "turned off");
        }),
      ),
    timeout,
  );
});

describe("opened DMs", () => {
  it.effect(
    "are refused in the words of what went away meanwhile",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const { ada, bob, fernhill, clientId } = yield* makeTeam;
          const connection = yield* connect(bob, clientId, "all");
          const workspace = yield* findAgentWorkspace(connection, fernhill);
          const { conversation } = yield* startConversation(workspace.member, [ada]);
          const access = yield* findChannelAccess(workspace.member, conversation.id);
          const open = setAgentConversationOpen(workspace, access, true).pipe(Effect.flip);
          const ended = yield* whileBlocked(
            (tx) => tx.execute(sql`delete from agent_connections where id = ${connection.id}`),
            open,
          );
          assert.instanceOf(ended, NoAgentConnection);

          yield* connect(bob, clientId, "all");
          const again = yield* findAgentConnectionToApp({ userId: bob, clientId });
          assert.isDefined(again);
          const gone = yield* whileBlocked(
            (tx) => tx.execute(sql`delete from channels where id = ${conversation.id}::uuid`),
            setAgentConversationOpen(yield* findAgentWorkspace(again, fernhill), access, true).pipe(
              Effect.flip,
            ),
          );
          assert.instanceOf(gone, NoChannelAccess);
        }),
      ),
    timeout,
  );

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
