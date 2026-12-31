import { assert, describe, it } from "@effect/vitest";
import { eq, sql } from "drizzle-orm";
import { type Duration, Effect } from "effect";
import { type Transaction } from "../src/Database.ts";
import {
  connectedAgentRunKey,
  docAgentMaxBytesPerDoc,
  docAgentMaxRunsPerDoc,
} from "../src/docAgentRuns.ts";
import {
  type AgentWorkspace,
  createDocAsAgent,
  createDocInSpace,
  createSpace,
  createWorkspace,
  deleteDoc,
  type DocAccess,
  dropDocAgentCalls,
  endAgentConnection,
  findAgentWorkspace,
  findDocAccess,
  findSpaceAccess,
  findWorkspaceMember,
  listSpaceDocs,
  makeDocPrivate,
  moveDocToSpace,
  openDocAgentCall,
  openDocCallAsAgent,
  removeSpaceMember,
  renameDoc,
  setAgentConnectionAccess,
  setConnectedAgentsEnabled,
  setSpaceMember,
  settleDocAgentWork,
  sweepAgentWritesDone,
} from "../src/index.ts";
import { agentConnections, workspaceMembers } from "../src/schema.ts";
import {
  addWorkspaceMemberForTests,
  ageAgentWritesDoneForTests,
  ageOAuthClientForTests,
  connectAgentForTests,
  docAgentCallsForTests,
} from "../src/testing.ts";
import { atLocalDatabase, insertUser, timeout, turnOn, whileBlocked } from "./testDatabase.ts";

/**
 * What a connected agent writes in Spaces, against the real local Postgres:
 * whether it may is read again in the write itself. The tools over it are
 * tested in `apps/server/test/connectedAgentsEditing.test.ts`.
 */

/** Ada edits in Bob's Space, and lets an app of hers do so too. */
const makeTeam = Effect.gen(function* () {
  const ada = yield* insertUser("Ada");
  const bob = yield* insertUser("Bob");
  const workspaceId = (yield* createWorkspace({ name: "Harbor", userId: bob })).id;
  yield* addWorkspaceMemberForTests({ workspaceId, userId: ada, role: "member" });
  const memberOf = (userId: string) => findWorkspaceMember({ workspaceId, userId });
  const clientId = `app-${crypto.randomUUID()}`;
  yield* ageOAuthClientForTests(clientId, 0);
  const connection = yield* connectAgentForTests({
    userId: ada,
    clientId,
    choice: { workspaces: [workspaceId], canSend: false, canEdit: true },
  });
  const agent = yield* findAgentWorkspace(connection, workspaceId);
  const { space } = yield* createSpace(yield* memberOf(bob), {
    name: "Launch",
    members: { userIds: [ada], role: "edit" },
  });
  const spaceOf = (userId: string) =>
    Effect.flatMap(memberOf(userId), (member) => findSpaceAccess(member, space.id));
  const bobs = yield* spaceOf(bob);
  const { doc } = yield* createDocInSpace(bobs, { title: "Notes" });
  const access = yield* findDocAccess(yield* memberOf(ada), doc.id);
  return {
    ada,
    bob,
    workspaceId,
    memberOf,
    connection,
    agent,
    spaceOf,
    bobs,
    docId: doc.id,
    access,
  };
});
type Team = Effect.Success<typeof makeTeam>;

const tagOf = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.as("done"),
    // oxlint-disable-next-line no-underscore-dangle -- the tag is what is tested
    Effect.catch((error) => Effect.succeed(error._tag)),
  );

/** With what the call found before anything changed. */
const attempts = (
  team: Team,
  space: Effect.Success<ReturnType<Team["spaceOf"]>>,
  waitAtMost: Duration.Input = "10 seconds",
) => ({
  create: (id: string = crypto.randomUUID()) =>
    createDocAsAgent(team.agent, space, { id, title: "New", kind: "doc", waitAtMost }),
  open: (callId: string = crypto.randomUUID(), turn = 1) =>
    openDocCallAsAgent(team.agent, team.access, {
      callId,
      turn,
      agent: "Notes",
      spaceId: space.spaceId,
      waitAtMost,
    }),
});

/** The room did the call, which changed so many bytes. */
const settled = (
  access: DocAccess,
  { callId, runId }: { readonly callId: string; readonly runId: string },
  bytes = 1,
) =>
  settleDocAgentWork(
    access,
    {
      calls: [{ callId, runId, seq: 1, title: null, changes: () => "x".repeat(bytes) }],
      undos: [],
    },
    () => "changed",
  );

const counted = (team: Team) =>
  Effect.all([
    Effect.map(listSpaceDocs(team.bobs, { kinds: ["doc"] }), (all) => all.length),
    docAgentCallsForTests(team.docId),
  ]);

describe("what a connected agent writes in Spaces", () => {
  it.live(
    "is refused, with nothing written, whatever ended since the call was checked",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const cases = [
            {
              tags: ["AgentMayNot", "AgentMayNot"],
              lose: (team: Team) => setAgentConnectionAccess(team.connection, { canEdit: false }),
            },
            {
              tags: ["NoAgentConnection", "NoAgentConnection"],
              lose: (team: Team) => endAgentConnection(team.connection),
            },
            {
              tags: ["ConnectedAgentsTurnedOff", "ConnectedAgentsTurnedOff"],
              lose: (team: Team) =>
                Effect.flatMap(team.memberOf(team.bob), (admin) =>
                  setConnectedAgentsEnabled(admin, false),
                ),
            },
            {
              tags: ["SpaceRoleNotAllowed", "DocRoleNotAllowed"],
              lose: (team: Team) =>
                setSpaceMember(team.bobs, { userId: team.ada, role: "comment" }),
            },
            {
              tags: ["NoSpaceAccess", "NoDocAccess"],
              lose: (team: Team) => removeSpaceMember(team.bobs, { userId: team.ada }),
            },
          ];
          for (const { tags, lose } of cases) {
            const team = yield* makeTeam;
            const { create, open } = attempts(team, yield* team.spaceOf(team.ada));
            assert.deepStrictEqual(
              [yield* tagOf(create()), yield* tagOf(open())],
              ["done", "done"],
            );
            const before = yield* counted(team);
            yield* lose(team);
            assert.deepStrictEqual([yield* tagOf(create()), yield* tagOf(open())], tags);
            assert.deepStrictEqual(yield* counted(team), before);
          }
        }),
      ),
    30_000,
  );

  it.live(
    "waits for a change of the settings that came first, and goes by it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const { create, open } = attempts(team, yield* team.spaceOf(team.ada));
          const before = yield* counted(team);
          const theirs = eq(agentConnections.id, team.connection.id);
          const turnOff = (tx: Transaction) =>
            tx.update(agentConnections).set({ canEdit: false }).where(theirs);
          for (const write of [tagOf(create()), tagOf(open())]) {
            yield* turnOn(team.connection, { canEdit: true });
            assert.strictEqual(yield* whileBlocked(turnOff, write), "AgentMayNot");
          }
          yield* turnOn(team.connection, { canEdit: true });
          // The admin's switch takes every member row first.
          const admin = yield* team.memberOf(team.bob);
          const holdMembers = (tx: Transaction) =>
            tx
              .select({ id: workspaceMembers.userId })
              .from(workspaceMembers)
              .where(eq(workspaceMembers.workspaceId, admin.workspaceId))
              .for("update");
          const turnAgentsOff = (tx: Transaction) =>
            tx.execute(
              sql`update workspaces set connected_agents_enabled = false where id = ${admin.workspaceId}`,
            );
          assert.strictEqual(
            yield* whileBlocked(holdMembers, tagOf(open()), turnAgentsOff),
            "ConnectedAgentsTurnedOff",
          );
          assert.deepStrictEqual(yield* counted(team), before);
        }),
      ),
    timeout,
  );

  it.live(
    "is not written once it waited too long, or its call ended while it waited",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const space = yield* team.spaceOf(team.ada);
          const before = yield* counted(team);
          const holdMember = (tx: Transaction) =>
            tx
              .select({ id: workspaceMembers.userId })
              .from(workspaceMembers)
              .where(eq(workspaceMembers.userId, team.ada))
              .for("update");
          const patient = attempts(team, space);
          const hasty = attempts(team, space, "200 millis");
          for (const write of [
            // As `apps/server` runs them: nothing but the wait can be stopped.
            tagOf(Effect.uninterruptible(hasty.create())),
            tagOf(Effect.uninterruptible(hasty.open())),
            tagOf(patient.create().pipe(Effect.uninterruptible, Effect.timeout("200 millis"))),
            tagOf(patient.open().pipe(Effect.uninterruptible, Effect.timeout("200 millis"))),
          ]) {
            const stopped = yield* whileBlocked(holdMember, write, () =>
              Effect.sleep("400 millis"),
            );
            assert.strictEqual(stopped, "TimeoutError");
          }
          assert.deepStrictEqual(yield* counted(team), before);
        }),
      ),
    timeout,
  );

  it.live(
    "never waits in a circle with the person and the admin changing their minds",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const { create, open } = attempts(team, yield* team.spaceOf(team.ada));
          const admin = yield* team.memberOf(team.bob);
          for (let round = 0; round < 6; round += 1) {
            yield* Effect.all(
              [
                tagOf(create()),
                tagOf(open()),
                // What was seen may not be so any more, which is refused, and that is fine here.
                round % 2 === 0
                  ? tagOf(turnOn(team.connection, { canEdit: true }))
                  : setAgentConnectionAccess(team.connection, { canEdit: false }),
                setConnectedAgentsEnabled(admin, round % 2 === 1),
                tagOf(create()),
              ],
              { concurrency: "unbounded" },
            );
          }
        }),
      ),
    timeout,
  );

  it.live(
    "is made once for one id, however often it is asked and even at once",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const space = yield* team.spaceOf(team.ada);
          const { create } = attempts(team, space);
          const [docsBefore] = yield* counted(team);
          const id = crypto.randomUUID();
          const made = yield* Effect.all([create(id), create(id), create(id)], {
            concurrency: "unbounded",
          });
          assert.deepStrictEqual(
            made.map(({ doc }) => doc.id),
            [id, id, id],
          );
          // Only the one that made it has somebody to tell.
          assert.lengthOf(
            made.filter(({ affectedUserIds }) => affectedUserIds.length > 0),
            1,
          );
          assert.strictEqual((yield* counted(team))[0], docsBefore + 1);
          yield* deleteDoc(yield* team.memberOf(team.bob), id);
        }),
      ),
    timeout,
  );

  it.live(
    "asked again for a doc it can open no more, makes and tells nothing",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const ada = yield* team.memberOf(team.ada);
          const space = yield* team.spaceOf(team.ada);
          const { create } = attempts(team, space);
          const spaceWith = (people: ReadonlyArray<string>) =>
            Effect.gen(function* () {
              const { space: made } = yield* createSpace(ada, {
                name: "Other",
                members: { userIds: people, role: "edit" },
              });
              return yield* findSpaceAccess(ada, made.id);
            });
          const make = Effect.gen(function* () {
            const id = crypto.randomUUID();
            yield* create(id);
            return { id, access: yield* findDocAccess(ada, id) };
          });

          // Where the agent may still read it, it is the same doc, as it is called now.
          const moved = yield* make;
          yield* moveDocToSpace(moved.access, yield* spaceWith([team.bob]));
          yield* renameDoc(moved.access, { title: "Renamed" });
          const again = yield* create(moved.id);
          assert.deepInclude(again.doc, { id: moved.id, title: "Renamed" });
          assert.deepStrictEqual(again.affectedUserIds, []);

          const own = yield* make;
          yield* makeDocPrivate(own.access);
          const hidden = yield* make;
          const vault = yield* spaceWith([team.bob]);
          yield* moveDocToSpace(hidden.access, vault);
          const bobs = yield* findSpaceAccess(yield* team.memberOf(team.bob), vault.spaceId);
          yield* removeSpaceMember(bobs, { userId: team.ada });
          const deleted = yield* make;
          yield* deleteDoc(ada, deleted.id);
          const before = yield* counted(team);
          for (const { id } of [own, hidden, deleted, deleted]) {
            assert.strictEqual(yield* tagOf(create(id)), "AgentDocMadeBefore");
          }
          assert.deepStrictEqual(yield* counted(team), before);

          // The notes go after a month. A doc that is still there needs none.
          const kept = yield* make;
          yield* ageAgentWritesDoneForTests(team.connection.id, 31);
          const recent = yield* make;
          yield* deleteDoc(ada, recent.id);
          assert.isAtLeast(yield* sweepAgentWritesDone, 5);
          assert.deepStrictEqual(
            yield* Effect.forEach([own, hidden, recent, kept], ({ id }) => tagOf(create(id))),
            ["AgentDocMadeBefore", "AgentDocMadeBefore", "AgentDocMadeBefore", "done"],
          );
          // They go with the connection too.
          yield* endAgentConnection(team.connection);
          assert.strictEqual(yield* ageAgentWritesDoneForTests(team.connection.id, 0), 0);
        }),
      ),
    timeout,
  );

  it.live(
    "takes only the person's own access, in the agent's own workspace",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const other = yield* makeTeam;
          const { docId, bobs } = team;
          const bobsDoc = yield* findDocAccess(yield* team.memberOf(team.bob), docId);
          const call = {
            callId: crypto.randomUUID(),
            turn: 1,
            agent: "Notes",
            spaceId: bobs.spaceId,
            waitAtMost: "1 second",
          } as const;
          const make = { id: crypto.randomUUID(), title: "New", waitAtMost: "1 second" } as const;
          const agent: AgentWorkspace = other.agent;
          assert.deepStrictEqual(
            [
              yield* tagOf(openDocCallAsAgent(team.agent, bobsDoc, call)),
              yield* tagOf(openDocCallAsAgent(agent, team.access, call)),
              yield* tagOf(createDocAsAgent(team.agent, bobs, make)),
              yield* tagOf(createDocAsAgent(agent, yield* team.spaceOf(team.ada), make)),
            ],
            ["NoDocAccess", "NoDocAccess", "NoSpaceAccess", "NoSpaceAccess"],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "is not done again once its run is forgotten, for a month",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          for (const limit of ["runs", "bytes"] as const) {
            const team = yield* makeTeam;
            const { open } = attempts(team, yield* team.spaceOf(team.ada));
            const bobs = yield* findDocAccess(yield* team.memberOf(team.bob), team.docId);
            const byBob = (runKey: string, bytes?: number) =>
              Effect.gen(function* () {
                const callId = crypto.randomUUID();
                const { runId } = yield* openDocAgentCall(bobs, {
                  callId,
                  runKey,
                  agent: "Codex",
                  spaceId: bobs.spaceId ?? "",
                });
                yield* settled(bobs, { callId, runId }, bytes);
              });
            const [first, waiting, refused] = Array.from({ length: 3 }, () => crypto.randomUUID());
            // Another person's own app gives the key it likes: that is not the connection's.
            yield* byBob(connectedAgentRunKey(team.connection.id, 9));
            yield* settled(team.access, { callId: first!, ...(yield* open(first, 1)) });
            const { runId } = yield* open(waiting, 2);
            yield* open(refused, 3);
            yield* dropDocAgentCalls(team.access, [refused!]);
            assert.isNotNull((yield* open(first, 1)).settledChanges);

            if (limit === "runs") {
              yield* Effect.forEach(Array.from({ length: docAgentMaxRunsPerDoc }), (_, at) =>
                byBob(`bob ${at}`),
              );
            } else {
              yield* byBob("large", docAgentMaxBytesPerDoc);
            }
            const before = yield* counted(team);
            assert.strictEqual(yield* tagOf(open(first, 5)), "AgentEditDoneBefore", limit);
            assert.deepStrictEqual(yield* counted(team), before);
            // On its way yet, or refused, a call is not done.
            assert.deepInclude(yield* open(waiting, 5), { runId, settledChanges: null });
            assert.isNull((yield* open(refused, 5)).settledChanges);

            assert.strictEqual(yield* ageAgentWritesDoneForTests(team.connection.id, 29), 1);
            yield* sweepAgentWritesDone;
            assert.strictEqual(yield* ageAgentWritesDoneForTests(team.connection.id, 31), 1);
            yield* sweepAgentWritesDone;
            assert.strictEqual(yield* ageAgentWritesDoneForTests(team.connection.id, 0), 0);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "is noted when only the room knows that it was done",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const { open } = attempts(team, yield* team.spaceOf(team.ada));
          const [known, unknown] = Array.from({ length: 2 }, () => crypto.randomUUID());
          yield* open(known);
          yield* open(unknown);
          assert.isFalse(yield* dropDocAgentCalls(team.access, [unknown!]));
          assert.isTrue(yield* dropDocAgentCalls(team.access, [known!], { areDone: true }));
          assert.strictEqual(yield* tagOf(open(known)), "AgentEditDoneBefore");
          assert.strictEqual(yield* tagOf(open(unknown)), "done");
          // Studio's own calls leave no note.
          const callId = crypto.randomUUID();
          const spaceId = team.access.spaceId ?? "";
          const asked = { callId, runKey: "turn-1", agent: "Codex", spaceId };
          yield* openDocAgentCall(team.access, asked);
          assert.isFalse(yield* dropDocAgentCalls(team.access, [callId], { areDone: true }));
          assert.isNull((yield* openDocAgentCall(team.access, asked)).settledChanges);
        }),
      ),
    timeout,
  );
});
