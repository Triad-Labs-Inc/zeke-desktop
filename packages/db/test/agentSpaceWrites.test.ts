import { assert, describe, it } from "@effect/vitest";
import { eq, sql } from "drizzle-orm";
import { type Duration, Effect } from "effect";
import { Database, drizzleOf, type Transaction } from "../src/Database.ts";
import {
  connectedAgentRunKey,
  docAgentMaxBytesPerDoc,
  docAgentMaxRunsPerDoc,
} from "../src/docAgentRuns.ts";
import {
  type AgentWorkspace,
  createDoc,
  createDocAsAgent,
  createDocInSpace,
  createSpace,
  createWorkspace,
  deleteDoc,
  type AgentDocPlace,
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
  removeWorkspaceMember,
  renameDoc,
  setAgentConnectionAccess,
  setConnectedAgentsEnabled,
  setSpaceMember,
  shareDoc,
  settleDocAgentWork,
  sweepAgentWritesDone,
} from "../src/index.ts";
import { agentConnections, docs, workspaceMembers } from "../src/schema.ts";
import {
  addWorkspaceMemberForTests,
  ageAgentWritesDoneForTests,
  ageOAuthClientForTests,
  connectAgentForTests,
  docAgentCallsForTests,
} from "../src/testing.ts";
import { atLocalDatabase, insertUser, timeout, turnOn, whileBlocked } from "./testDatabase.ts";

/**
 * What a connected agent writes in Spaces and Personal, against the real local Postgres:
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

/** A call for a change that is meant for `spaceId`, or for Personal. */
const openAs = (agent: AgentWorkspace, access: DocAccess, spaceId: string | null) =>
  openDocCallAsAgent(agent, access, {
    callId: crypto.randomUUID(),
    turn: 1,
    agent: "Notes",
    spaceId,
    waitAtMost: "10 seconds",
  });

const docsOwnedBy = (userId: string) =>
  Effect.gen(function* () {
    const own = drizzleOf(yield* Database).$count(docs, eq(docs.ownerId, userId));
    return yield* own;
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

describe("what a connected agent writes", () => {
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
          assert.deepInclude((yield* create(own.id)).doc, { id: own.id, spaceId: null });
          const hidden = yield* make;
          const vault = yield* spaceWith([team.bob]);
          yield* moveDocToSpace(hidden.access, vault);
          const bobs = yield* findSpaceAccess(yield* team.memberOf(team.bob), vault.spaceId);
          yield* removeSpaceMember(bobs, { userId: team.ada });
          const deleted = yield* make;
          yield* deleteDoc(ada, deleted.id);
          const before = yield* counted(team);
          for (const { id } of [hidden, deleted, deleted]) {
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
            yield* Effect.forEach([hidden, recent, own, kept], ({ id }) => tagOf(create(id))),
            ["AgentDocMadeBefore", "AgentDocMadeBefore", "done", "done"],
          );
          // They go with the connection too.
          yield* endAgentConnection(team.connection);
          assert.strictEqual(yield* ageAgentWritesDoneForTests(team.connection.id, 0), 0);
        }),
      ),
    timeout,
  );

  it.live(
    "goes to Personal once for one id, wherever the doc is by then",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const ada = yield* team.memberOf(team.ada);
          const space = yield* team.spaceOf(team.ada);
          const make = (id: string, place: AgentDocPlace = "personal", folderId?: string) =>
            createDocAsAgent(team.agent, place, {
              id,
              title: "Mine",
              kind: "slides",
              waitAtMost: "10 seconds",
              ...(folderId === undefined ? {} : { folderId }),
            });
          const id = crypto.randomUUID();
          const made = yield* Effect.all([make(id), make(id), make(id)], {
            concurrency: "unbounded",
          });
          for (const { doc } of made) {
            assert.deepInclude(doc, { id, spaceId: null, ownerId: team.ada, kind: "slides" });
          }
          assert.deepStrictEqual(
            made.flatMap(({ affectedUserIds }) => affectedUserIds),
            [team.ada],
          );
          assert.strictEqual(
            yield* tagOf(make(crypto.randomUUID(), "personal", crypto.randomUUID())),
            "SpaceFolderNotFound",
          );

          const access = yield* findDocAccess(ada, id, { kinds: ["slides"] });
          yield* moveDocToSpace(access, space);
          assert.deepInclude((yield* make(id)).doc, { id, spaceId: space.spaceId });
          yield* removeSpaceMember(team.bobs, { userId: team.ada });
          assert.strictEqual(yield* tagOf(make(id)), "AgentDocMadeBefore");
          const gone = crypto.randomUUID();
          yield* make(gone);
          yield* deleteDoc(ada, gone, { kinds: ["slides"] });
          assert.strictEqual(yield* tagOf(make(gone)), "AgentDocMadeBefore");
        }),
      ),
    timeout,
  );

  it.live(
    "is refused in Personal too, with nothing written, once it may not",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const cases = [
            {
              tags: ["AgentMayNot", "AgentMayNot"],
              lose: (team: Team) => setAgentConnectionAccess(team.connection, { canEdit: false }),
            },
            {
              tags: ["ConnectedAgentsTurnedOff", "ConnectedAgentsTurnedOff"],
              lose: (team: Team) =>
                Effect.flatMap(team.memberOf(team.bob), (admin) =>
                  setConnectedAgentsEnabled(admin, false),
                ),
            },
            {
              tags: ["NotAWorkspaceMember", "NotAWorkspaceMember"],
              lose: (team: Team) =>
                Effect.flatMap(team.memberOf(team.bob), (admin) =>
                  removeWorkspaceMember(admin, team.ada),
                ),
            },
          ];
          for (const { tags, lose } of cases) {
            const team = yield* makeTeam;
            const own = yield* createDoc(yield* team.memberOf(team.ada), { title: "Own" });
            const access = yield* findDocAccess(yield* team.memberOf(team.ada), own.id);
            const create = () =>
              createDocAsAgent(team.agent, "personal", {
                id: crypto.randomUUID(),
                title: "New",
                waitAtMost: "10 seconds",
              });
            const open = () => openAs(team.agent, access, null);
            assert.deepStrictEqual(
              [yield* tagOf(create()), yield* tagOf(open())],
              ["done", "done"],
            );
            const ofAda = Effect.all([docsOwnedBy(team.ada), docAgentCallsForTests(own.id)]);
            const before = yield* ofAda;
            yield* lose(team);
            const after = [yield* tagOf(create()), yield* tagOf(open())];
            assert.deepStrictEqual(after, tags);
            assert.deepStrictEqual(yield* ofAda, before);
          }
        }),
      ),
    30_000,
  );

  it.live(
    "never lands where the doc has moved to since, or in a doc that was shared with the person",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const ada = yield* team.memberOf(team.ada);
          const space = yield* team.spaceOf(team.ada);
          const { id } = yield* createDoc(ada, { title: "Own" });
          const own = yield* findDocAccess(ada, id);
          assert.strictEqual(
            yield* tagOf(openAs(team.agent, own, space.spaceId)),
            "DocPlaceChanged",
          );
          assert.strictEqual(yield* tagOf(openAs(team.agent, own, null)), "done");
          yield* moveDocToSpace(own, space);
          assert.strictEqual(yield* tagOf(openAs(team.agent, own, null)), "DocPlaceChanged");
          const inSpace = yield* findDocAccess(ada, id);
          assert.strictEqual(yield* tagOf(openAs(team.agent, inSpace, space.spaceId)), "done");
          yield* makeDocPrivate(inSpace);
          assert.strictEqual(
            yield* tagOf(openAs(team.agent, inSpace, space.spaceId)),
            "DocPlaceChanged",
          );

          const bob = yield* team.memberOf(team.bob);
          const bobsDoc = yield* createDoc(bob, { title: "Bob's" });
          yield* shareDoc(yield* findDocAccess(bob, bobsDoc.id), {
            target: { kind: "user", userId: team.ada },
            role: "edit",
          });
          const shared = yield* findDocAccess(ada, bobsDoc.id);
          assert.strictEqual(yield* tagOf(openAs(team.agent, shared, null)), "NoDocAccess");
          assert.strictEqual(yield* docAgentCallsForTests(bobsDoc.id), 0);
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
