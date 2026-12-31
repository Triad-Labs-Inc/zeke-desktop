import { assert, describe, it } from "@effect/vitest";
import { type SQL, sql } from "drizzle-orm";
import { Deferred, type Duration, Effect, Exit, Fiber } from "effect";
import { Database, drizzleOf, inTransaction, toDatabaseError } from "../src/Database.ts";
import {
  addChannelMember,
  type AgentChannel,
  AgentMayNot,
  AgentWorkspaceNotAllowed,
  ConnectedAgentsTurnedOff,
  createChannel,
  createWorkspace,
  endAgentConnection,
  findAgentChannel,
  findAgentWorkspace,
  findChannelAccess,
  findWorkspaceMember,
  joinChannel,
  leaveChannel,
  leaveWorkspace,
  listMessagesBefore,
  NoAgentConnection,
  NoChannelAccess,
  NotAWorkspaceMember,
  removeChannelMember,
  sendMessage,
  sendMessageAsAgent,
  setAgentConnectionAccess,
  setAgentConversationOpen,
  setConnectedAgentsEnabled,
  startConversation,
} from "../src/index.ts";
import {
  addWorkspaceMemberForTests,
  ageOAuthClientForTests,
  connectAgentForTests,
} from "../src/testing.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

/**
 * What a connected agent sends, against the real local Postgres: nothing may
 * land once the person or an admin has taken the permission away, even when
 * both happen at the same moment.
 */

/** Bob's workspace, with Ada in #plans and in a DM with him that is open to her agent. */
const makeTeam = Effect.gen(function* () {
  const bob = yield* insertUser("Bob");
  const ada = yield* insertUser("Ada");
  const workspaceId = (yield* createWorkspace({ name: "Harbor", userId: bob })).id;
  yield* addWorkspaceMemberForTests({ workspaceId, userId: ada, role: "member" });
  const elsewhere = (yield* createWorkspace({ name: "Elsewhere", userId: ada })).id;
  const clientId = `app-${crypto.randomUUID()}`;
  yield* ageOAuthClientForTests(clientId, 0);
  const connection = yield* connectAgentForTests({
    userId: ada,
    clientId,
    choice: { workspaces: [workspaceId], canSend: true, canEdit: false },
  });
  const owner = yield* findWorkspaceMember({ workspaceId, userId: bob });
  const plans = yield* createChannel(owner, { name: "plans", visibility: "private" });
  const ownersPlans = yield* findChannelAccess(owner, plans.id);
  yield* addChannelMember(ownersPlans, ada);
  const { conversation } = yield* startConversation(owner, [ada]);
  const workspace = yield* findAgentWorkspace(connection, workspaceId);
  const open = yield* createChannel(owner, { name: "open", visibility: "public" });
  const adasOpen = yield* findChannelAccess(workspace.member, open.id);
  yield* joinChannel(adasOpen);
  const adasDm = yield* findChannelAccess(workspace.member, conversation.id);
  yield* setAgentConversationOpen(workspace, adasDm, true);
  return {
    workspaceId,
    elsewhere,
    bob,
    ada,
    clientId,
    connection,
    owner,
    ownersPlans,
    workspace,
    adasDm,
    adasOpen,
    open: yield* findAgentChannel(workspace, open.id),
    plans: yield* findAgentChannel(workspace, plans.id),
    dm: yield* findAgentChannel(workspace, conversation.id),
  };
});
type Team = Effect.Success<typeof makeTeam>;

const sendFrom = (
  team: Team,
  channel: AgentChannel,
  clientMessageId: string = crypto.randomUUID(),
  waitAtMost: Duration.Input = "10 seconds",
) =>
  sendMessageAsAgent(team.workspace, channel, {
    clientMessageId,
    text: "The check passed",
    reply: null,
    sentByAgent: "Notes (not verified)",
    waitAtMost,
  });

/** How many messages of an agent the channel holds, as Bob reads it. */
const landedIn = (team: Team, channel: AgentChannel) =>
  Effect.gen(function* () {
    const access = yield* findChannelAccess(team.owner, channel.access.channelId);
    const { messages } = yield* listMessagesBefore(access, { before: undefined, limit: 50 });
    return messages.filter(({ sentByAgent }) => sentByAgent !== null).length;
  });

/**
 * Holds what `lock` locks, starts `first` and then `second` once `first`
 * waits for it, and lets both go when both wait: Postgres serves them in
 * the order they came.
 */
const inOrder = <A, E, B, F>(
  lock: SQL,
  first: Effect.Effect<A, E, Database>,
  second: Effect.Effect<B, F, Database>,
  /** How long both go on waiting. */
  held: Duration.Input = 0,
) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const holding = yield* Deferred.make<number>();
    const goOn = yield* Deferred.make<void>();
    const holder = yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        yield* tx.execute(lock);
        const { rows } = yield* tx.execute<{ readonly pid: number }>(
          sql`select pg_backend_pid()::int as pid`,
        );
        yield* Deferred.succeed(holding, rows[0]?.pid ?? 0);
        yield* Deferred.await(goOn);
      }).pipe(Effect.orDie),
    ).pipe(Effect.forkChild);
    const pid = yield* Deferred.await(holding);
    const waitFor = (count: number) =>
      Effect.gen(function* () {
        for (let tries = 0; tries < 300; tries += 1) {
          const { rows } = yield* drizzle
            .execute<{ readonly waiting: number }>(
              sql`with recursive behind(pid) as (
                  select ${pid}::int
                  union
                  select activity.pid from pg_stat_activity as activity
                    join behind on behind.pid = any(pg_blocking_pids(activity.pid))
                  where activity.datname = current_database()
                )
                select count(*)::int - 1 as waiting from behind`,
            )
            .pipe(Effect.mapError(toDatabaseError));
          if ((rows[0]?.waiting ?? 0) >= count) {
            return;
          }
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)));
        }
        assert.fail(`${count} did not wait.`);
      });
    const letGo = Deferred.succeed(goOn, undefined);
    const one = yield* first.pipe(Effect.exit, Effect.forkChild);
    yield* waitFor(1).pipe(Effect.onError(() => letGo));
    const other = yield* second.pipe(Effect.exit, Effect.forkChild);
    yield* waitFor(2).pipe(Effect.andThen(Effect.sleep(held)), Effect.ensuring(letGo));
    yield* Fiber.join(holder);
    return [yield* Fiber.join(one), yield* Fiber.join(other)] as const;
  });

const connectionRow = ({ connection }: Team) =>
  sql`select 1 from agent_connections where id = ${connection.id} for update`;
const memberRow = ({ workspaceId, ada }: Team) =>
  sql`select 1 from workspace_members
    where workspace_id = ${workspaceId}::uuid and user_id = ${ada} for update`;

/** Every way the permission to send ends, and what both writes meet at. */
const endings: ReadonlyArray<{
  readonly name: string;
  readonly end: (team: Team) => Effect.Effect<unknown, unknown, Database>;
  readonly lock: (team: Team) => SQL;
  readonly refusal: Parameters<typeof assert.instanceOf<object>>[1];
  readonly into?: "dm" | "open";
}> = [
  {
    name: "turned sending off",
    end: ({ connection }) => setAgentConnectionAccess(connection, { canSend: false }),
    lock: connectionRow,
    refusal: AgentMayNot,
  },
  {
    name: "disconnected the agent",
    end: ({ connection }) => endAgentConnection(connection),
    lock: connectionRow,
    refusal: NoAgentConnection,
  },
  {
    name: "closed the DM to the agent",
    end: ({ workspace, adasDm }) => setAgentConversationOpen(workspace, adasDm, false),
    lock: ({ connection, adasDm }) =>
      sql`select 1 from agent_connection_conversations
        where connection_id = ${connection.id} and channel_id = ${adasDm.channelId}::uuid
        for update`,
    refusal: NoChannelAccess,
    into: "dm",
  },
  {
    name: "took the workspace from the agent",
    end: ({ ada, clientId, elsewhere }) =>
      connectAgentForTests({
        userId: ada,
        clientId,
        choice: { workspaces: [elsewhere], canSend: true, canEdit: false },
      }),
    lock: connectionRow,
    refusal: AgentWorkspaceNotAllowed,
  },
  {
    name: "left the workspace",
    end: ({ workspace }) => leaveWorkspace(workspace.member),
    lock: memberRow,
    refusal: NotAWorkspaceMember,
  },
  {
    name: "was taken out of the channel",
    end: ({ ownersPlans, ada }) => removeChannelMember(ownersPlans, ada),
    lock: ({ plans }) =>
      sql`select 1 from channels where id = ${plans.access.channelId}::uuid for update`,
    refusal: NoChannelAccess,
  },
  {
    // They could still read it, but the agent can't.
    name: "left the public channel",
    end: ({ adasOpen }) => leaveChannel(adasOpen),
    lock: ({ adasOpen }) =>
      sql`select 1 from channels where id = ${adasOpen.channelId}::uuid for update`,
    refusal: NoChannelAccess,
    into: "open",
  },
  {
    name: "had agents turned off by an admin",
    end: ({ owner }) => setConnectedAgentsEnabled(owner, false),
    lock: memberRow,
    refusal: ConnectedAgentsTurnedOff,
  },
];

describe("an agent's message", () => {
  it.effect.each(endings)(
    "never lands after the person $name, and does not stop it",
    ({ end, lock, refusal, into }) =>
      atLocalDatabase(
        Effect.gen(function* () {
          // The change came first, and the send was on its way.
          const late = yield* makeTeam;
          const place = late[into ?? "plans"];
          const [ended, sent] = yield* inOrder(
            lock(late),
            end(late),
            sendFrom(late, place).pipe(Effect.flip),
          );
          assert.isTrue(Exit.isSuccess(ended));
          assert.instanceOf(yield* sent, refusal);
          assert.strictEqual(yield* landedIn(late, place), 0);

          // The send came first: it is in, and the next one is not.
          const early = yield* makeTeam;
          const there = early[into ?? "plans"];
          const [before, after] = yield* inOrder(lock(early), sendFrom(early, there), end(early));
          assert.isTrue((yield* before).inserted);
          assert.isTrue(Exit.isSuccess(after));
          assert.instanceOf(yield* sendFrom(early, there).pipe(Effect.flip), refusal);
          assert.strictEqual(yield* landedIn(early, there), 1);
        }),
      ),
    timeout,
  );

  it.effect(
    "is saved once for one id, also by two sends at once, and is the person's own",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const id = crypto.randomUUID();
          const both = yield* Effect.all(
            [1, 2].map(() => sendFrom(team, team.plans, id)),
            {
              concurrency: 2,
            },
          );
          assert.sameMembers(
            both.map(({ inserted }) => inserted),
            [true, false],
          );
          assert.strictEqual(both[0]?.message.id, both[1]?.message.id);
          assert.strictEqual(both[0]?.message.author?.userId, team.ada);
          assert.strictEqual(both[0]?.message.sentByAgent, "Notes (not verified)");
          // The same id is another message in another channel, and for another person.
          assert.isTrue((yield* sendFrom(team, team.dm, id)).inserted);
          const bobs = yield* sendMessage(team.ownersPlans, {
            clientMessageId: id,
            text: "Mine",
            reply: null,
          });
          assert.isTrue(bobs.inserted);
          assert.strictEqual(yield* landedIn(team, team.plans), 1);
        }),
      ),
    timeout,
  );

  it.live.each([
    {
      name: "its call ends while it waits",
      // As `apps/server` runs it: nothing but the wait for the locks can be stopped.
      stop: (team: Team) =>
        sendFrom(team, team.plans).pipe(Effect.uninterruptible, Effect.timeout("200 millis")),
    },
    {
      name: "it waits too long",
      stop: (team: Team) =>
        Effect.uninterruptible(sendFrom(team, team.plans, crypto.randomUUID(), "200 millis")),
    },
  ])(
    "is not saved when $name",
    ({ stop }) =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const [stopped] = yield* inOrder(
            memberRow(team),
            stop(team),
            setAgentConnectionAccess(team.connection, { canEdit: false }).pipe(
              Effect.andThen(sendFrom(team, team.dm)),
              Effect.andThen(Effect.sleep("300 millis")),
            ),
            "400 millis",
          );
          assert.isTrue(Exit.isFailure(stopped));
          assert.strictEqual(yield* landedIn(team, team.plans), 0);
          assert.strictEqual(yield* landedIn(team, team.dm), 1);
        }),
      ),
    timeout,
  );

  it.effect(
    "takes no channel of another person or workspace, whatever it is given with",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const other = yield* makeTeam;
          for (const channel of [other.plans, { ...team.plans, access: team.ownersPlans }]) {
            assert.instanceOf(yield* sendFrom(team, channel).pipe(Effect.flip), NoChannelAccess);
          }
          // An opened DM is one of this connection alone.
          const clientId = `app-${crypto.randomUUID()}`;
          yield* ageOAuthClientForTests(clientId, 0);
          const second = yield* connectAgentForTests({
            userId: team.ada,
            clientId,
            choice: { workspaces: [team.workspaceId], canSend: true, canEdit: false },
          });
          const workspace = yield* findAgentWorkspace(second, team.workspaceId);
          assert.instanceOf(
            yield* sendFrom({ ...team, workspace }, team.dm).pipe(Effect.flip),
            NoChannelAccess,
          );
        }),
      ),
    timeout,
  );
});
