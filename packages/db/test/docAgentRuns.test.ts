import { assert, describe, it } from "@effect/vitest";
import type { DocKind } from "@zeke/shared/docRules";
import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, drizzleOf, toDatabaseError } from "../src/Database.ts";
import {
  docAgentMaxBytesPerRun,
  docAgentMaxRunsPerDoc,
  docAgentRunsQuery,
} from "../src/docAgentRuns.ts";
import {
  createDoc,
  createDocInSpace,
  createSpace,
  deleteDoc,
  type DocAccess,
  type DocAgentCallDone,
  DocAgentCallIdTaken,
  DocAgentRunFull,
  DocAgentRunNotFound,
  type DocAgentUndoDone,
  DocPlaceChanged,
  DocRoleNotAllowed,
  dropDocAgentCalls,
  findDocAccess,
  getDocAgentRun,
  listDocAgentRuns,
  moveDocToSpace,
  NoDocAccess,
  openDocAgentCall,
  readDocAgentCall,
  readDocAgentUndo,
  removeSpaceMember,
  makeDocPrivate,
  setSpaceMember,
  settleDocAgentWork,
  shareDoc,
} from "../src/index.ts";
import { makeSpaceTeam } from "./spaceFixtures.ts";
import {
  analyzePlanDatabase,
  atLocalDatabase,
  atPlanDatabase,
  decodeExplained,
  planNodes,
  planTestTimeout,
  timeout,
} from "./testDatabase.ts";

/** What agents changed in docs, against the real local Postgres. */

const makeAgentDoc = (name = "Fernhill") =>
  Effect.gen(function* () {
    const team = yield* makeSpaceTeam(name);
    const maya = yield* team.add("Maya");
    const jonah = yield* team.add("Jonah");
    const viewer = yield* team.add("Vic");
    const outsider = yield* team.add("Nell");
    const { space } = yield* createSpace(yield* team.memberOf(maya), { name: "Engineering" });
    const mayaSpace = yield* team.spaceOf(maya, space.id);
    yield* setSpaceMember(mayaSpace, { userId: jonah, role: "edit" });
    yield* setSpaceMember(mayaSpace, { userId: viewer, role: "view" });
    const { doc } = yield* createDocInSpace(mayaSpace, { title: "Plan" });
    return {
      ...team,
      maya,
      jonah,
      viewer,
      outsider,
      mayaSpace,
      docId: doc.id,
      mayas: yield* team.docOf(maya, doc.id),
      jonahs: yield* team.docOf(jonah, doc.id),
      viewers: yield* team.docOf(viewer, doc.id),
    };
  });

const open = (
  access: DocAccess,
  runKey = "turn-1",
  callId: string = crypto.randomUUID(),
  spaceId = access.spaceId,
) =>
  Effect.map(openDocAgentCall(access, { callId, runKey, agent: "Codex", spaceId }), (opened) => ({
    ...opened,
    callId,
  }));

const callDone = (
  { callId, runId }: { readonly callId: string; readonly runId: string },
  seq: number,
  options: { readonly text?: string; readonly title?: DocAgentCallDone["title"] } = {},
): DocAgentCallDone => ({
  callId,
  runId,
  seq,
  title: options.title ?? null,
  changes: (isRenamed) => `${options.text ?? `change ${seq}`}${isRenamed ? " renamed" : ""}`,
});

const undoDone = (
  runId: string,
  userId: string,
  options: Partial<DocAgentUndoDone> = {},
): DocAgentUndoDone => ({
  runId,
  userId,
  title: null,
  result: (isTitleBack) => (isTitleBack ? "undone, title back" : "undone"),
  marks: `marks of ${runId}`,
  editorIds: [],
  followChanges: (changes) => changes,
  followMarks: (marks) => marks,
  ...options,
});

const settle = (
  access: DocAccess,
  calls: ReadonlyArray<DocAgentCallDone>,
  undos: ReadonlyArray<DocAgentUndoDone> = [],
) => settleDocAgentWork(access, { calls, undos }, (changes) => changes.join(" + "));

const query = (statement: ReturnType<typeof sql>) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return (yield* drizzle.execute(statement).pipe(Effect.mapError(toDatabaseError))).rows;
  });

const countOf = (docId: string) =>
  Effect.map(
    query(
      sql`select (select count(*)::int from doc_agent_runs where doc_id = ${docId}) as runs,
                 (select count(*)::int from doc_agent_run_calls where doc_id = ${docId}) as calls`,
    ),
    ([row]) => row,
  );

describe("an agent's calls", () => {
  it.live(
    "belong to one run a turn, are settled once, and are told to everyone who has the doc",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeAgentDoc();
          const first = yield* open(team.mayas);
          assert.strictEqual(first.title, "Plan");
          const second = yield* open(team.mayas);
          assert.strictEqual(second.runId, first.runId);
          assert.strictEqual((yield* open(team.mayas, "turn-1", first.callId)).runId, first.runId);
          assert.notStrictEqual((yield* open(team.jonahs)).runId, first.runId);
          // Nothing is shown before the room did it.
          assert.deepStrictEqual((yield* listDocAgentRuns(team.viewers)).runs, []);

          // Settled out of order, the summary is still in the room's order.
          yield* settle(team.mayas, [callDone(second, 2)]);
          const settled = yield* settle(team.mayas, [callDone(first, 1)]);
          assert.isTrue(settled.isChanged);
          assert.sameMembers([...settled.audienceUserIds], [team.maya, team.jonah, team.viewer]);
          const again = yield* settle(team.mayas, [callDone(first, 1, { text: "twice" })]);
          assert.isFalse(again.isChanged);
          assert.deepStrictEqual(again.audienceUserIds, []);

          const { runs } = yield* listDocAgentRuns(team.viewers);
          assert.lengthOf(runs, 1);
          assert.deepInclude(runs[0], {
            id: first.runId,
            agent: "Codex",
            summary: "change 1 + change 2",
            person: { userId: team.maya, name: "Maya" },
            undone: null,
          });
          assert.deepStrictEqual((yield* getDocAgentRun(team.viewers, first.runId)).changes, [
            "change 1",
            "change 2",
          ]);
          assert.instanceOf(
            yield* Effect.flip(open(team.jonahs, "turn-1", first.callId)),
            DocAgentCallIdTaken,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "rename the doc only from the title the room read, whoever renamed it meanwhile",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeAgentDoc();
          const first = yield* open(team.mayas);
          const renamed = yield* settle(team.mayas, [
            callDone(first, 1, { title: { before: "Plan", after: "Plan B" } }),
          ]);
          assert.deepInclude(renamed, { title: "Plan B", isRenamed: true });
          const late = yield* open(team.mayas);
          const kept = yield* settle(team.mayas, [
            callDone(late, 2, { title: { before: "Plan", after: "Plan C" } }),
          ]);
          assert.deepInclude(kept, { title: "Plan B", isRenamed: false });
          assert.deepStrictEqual((yield* getDocAgentRun(team.mayas, first.runId)).changes, [
            "change 1 renamed",
            "change 2",
          ]);
          const back = yield* settle(
            team.mayas,
            [],
            [undoDone(first.runId, team.jonah, { title: { read: "Plan B", back: "Plan" } })],
          );
          assert.deepInclude(back, { title: "Plan", isRenamed: true });
        }),
      ),
    timeout,
  );

  it.live(
    "that the room never did are forgotten with their run, but not while they may be on their way",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeAgentDoc();
          const { callId } = yield* open(team.mayas);
          assert.deepStrictEqual((yield* listDocAgentRuns(team.mayas)).lateCallIds, []);
          yield* query(
            sql`update doc_agent_run_calls set created_at = now() - interval '10 seconds' where doc_id = ${team.docId}`,
          );
          assert.deepStrictEqual((yield* listDocAgentRuns(team.viewers)).lateCallIds, [callId]);
          yield* dropDocAgentCalls(team.viewers, [callId], { onlyOld: true });
          assert.deepStrictEqual(yield* countOf(team.docId), { runs: 1, calls: 1 });
          yield* dropDocAgentCalls(team.mayas, [callId]);
          assert.deepStrictEqual(yield* countOf(team.docId), { runs: 0, calls: 0 });

          // One forgotten while others of its turn are being opened takes none with it.
          const refused = yield* open(team.mayas);
          const [, ...opened] = yield* Effect.all(
            [
              dropDocAgentCalls(team.mayas, [refused.callId]),
              ...Array.from({ length: 5 }, () => open(team.mayas)),
            ],
            { concurrency: "unbounded" },
          );
          assert.deepInclude(yield* countOf(team.docId), { calls: opened.length });
          yield* query(sql`delete from doc_agent_runs where doc_id = ${team.docId}`);

          // A settled call is no longer anyone's to forget, and says so when it is opened again.
          const done = yield* open(team.mayas);
          assert.isNull(done.settledChanges);
          yield* settle(team.mayas, [callDone(done, 1)]);
          assert.deepInclude(yield* open(team.mayas, "turn-1", done.callId), {
            runId: done.runId,
            settledChanges: "change 1",
          });
          yield* dropDocAgentCalls(team.mayas, [done.callId]);
          assert.deepStrictEqual(yield* countOf(team.docId), { runs: 1, calls: 1 });
        }),
      ),
    timeout,
  );
});

describe("a doc that is in another Space than an agent's change is meant for", () => {
  it.live(
    "takes none, though the person may edit there too, but for what is settled already",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeAgentDoc();
          const meant = team.mayas.spaceId ?? "";
          const done = yield* open(team.mayas);
          yield* settle(team.mayas, [callDone(done, 1)]);
          const onItsWay = yield* open(team.mayas);
          const { space } = yield* createSpace(yield* team.memberOf(team.maya), { name: "Open" });
          yield* moveDocToSpace(team.mayas, yield* team.spaceOf(team.maya, space.id));

          // Whether the access was read before the move or after it.
          for (const access of [team.mayas, yield* team.docOf(team.maya, team.docId)]) {
            for (const callId of [crypto.randomUUID(), onItsWay.callId]) {
              assert.instanceOf(
                yield* Effect.flip(open(access, "turn-1", callId, meant)),
                DocPlaceChanged,
              );
            }
            assert.strictEqual(
              (yield* open(access, "turn-1", done.callId, meant)).settledChanges,
              "change 1",
            );
          }
          assert.deepStrictEqual(yield* countOf(team.docId), { runs: 1, calls: 2 });
          yield* open(team.mayas, "turn-1", crypto.randomUUID(), space.id.toUpperCase());
        }),
      ),
    timeout,
  );

  it.live(
    "takes none across Personal and a Space either way, but for what is settled already",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeAgentDoc();
          const spaceId = team.mayaSpace.spaceId;
          const maya = yield* team.memberOf(team.maya);
          const { id } = yield* createDoc(maya, { title: "Own" });
          const own = yield* findDocAccess(maya, id);
          const toSpace = moveDocToSpace(own, team.mayaSpace);
          const toPersonal = Effect.flatMap(findDocAccess(maya, id), makeDocPrivate);
          for (const [meant, move] of [
            [null, toSpace],
            [spaceId, toPersonal],
          ] as const) {
            const before = yield* findDocAccess(maya, id);
            const done = yield* open(before);
            yield* settle(before, [callDone(done, 1)]);
            const onItsWay = yield* open(before);
            yield* move;
            for (const access of [before, yield* findDocAccess(maya, id)]) {
              for (const callId of [crypto.randomUUID(), onItsWay.callId]) {
                assert.instanceOf(
                  yield* Effect.flip(open(access, "turn-1", callId, meant)),
                  DocPlaceChanged,
                );
              }
              assert.strictEqual(
                (yield* open(access, "turn-1", done.callId, meant)).settledChanges,
                "change 1",
              );
            }
          }
        }),
      ),
    timeout,
  );
});

describe("what is on record of a call", () => {
  it.live(
    "is told to the person whose it is alone",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeAgentDoc();
          const none = { kind: "none" } as const;
          const mine = yield* open(team.mayas);
          assert.deepStrictEqual(yield* readDocAgentCall(team.mayas, mine.callId), {
            kind: "unsettled",
            isInFlight: true,
          });
          yield* query(
            sql`update doc_agent_run_calls set created_at = now() - interval '2 minutes' where doc_id = ${team.docId}`,
          );
          assert.deepStrictEqual(yield* readDocAgentCall(team.mayas, mine.callId), {
            kind: "unsettled",
            isInFlight: false,
          });
          yield* settle(team.mayas, [callDone(mine, 1)]);
          assert.deepStrictEqual(yield* readDocAgentCall(team.mayas, mine.callId), {
            kind: "settled",
          });
          // Undone, it was done all the same.
          yield* settle(team.jonahs, [], [undoDone(mine.runId, team.jonah)]);
          assert.deepStrictEqual(yield* readDocAgentCall(team.mayas, mine.callId), {
            kind: "settled",
          });

          const { doc: second } = yield* createDocInSpace(team.mayaSpace, { title: "Second" });
          const elsewhere = yield* makeAgentDoc("Elsewhere");
          for (const access of [
            team.jonahs,
            team.viewers,
            yield* team.docOf(team.maya, second.id),
            elsewhere.mayas,
          ]) {
            assert.deepStrictEqual(yield* readDocAgentCall(access, mine.callId), none);
          }
          assert.deepStrictEqual(yield* readDocAgentCall(team.mayas, crypto.randomUUID()), none);
          assert.deepStrictEqual(yield* readDocAgentCall(team.mayas, "not-an-id"), none);
          const member = yield* team.memberOf(team.maya);
          const own = yield* findDocAccess(member, (yield* createDoc(member, { title: "Own" })).id);
          assert.deepStrictEqual(yield* readDocAgentCall(own, mine.callId), none);
        }),
      ),
    timeout,
  );
});

describe("undoing a run", () => {
  it.live(
    "is recorded once, ends the run, and brings the others along",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeAgentDoc();
          const first = yield* open(team.mayas);
          const other = yield* open(team.jonahs);
          const waiting = yield* open(team.mayas);
          yield* settle(team.mayas, [callDone(first, 1), callDone(other, 2)]);
          const read = yield* readDocAgentUndo(team.jonahs, first.runId);
          assert.isFalse(read.isUndone);
          assert.deepStrictEqual(
            read.calls.map(({ callId, seq, changes }) => ({ callId, seq, changes })),
            [
              { callId: first.callId, seq: 1, changes: "change 1" },
              { callId: other.callId, seq: 2, changes: "change 2" },
            ],
          );
          const undo = undoDone(first.runId, team.jonah, {
            editorIds: [team.viewer, "nobody"],
            followChanges: (changes) => `${changes} moved`,
          });
          const [one, two] = yield* Effect.all(
            [settle(team.jonahs, [], [undo]), settle(team.mayas, [], [undo])],
            { concurrency: 2 },
          );
          assert.notStrictEqual(one.isChanged, two.isChanged);

          const detail = yield* getDocAgentRun(team.viewers, first.runId);
          assert.deepInclude(detail.run.undone, {
            result: "undone",
            by: { userId: team.jonah, name: "Jonah" },
            editors: [{ userId: team.viewer, name: "Vic" }],
            hasMissingEditor: true,
          });
          assert.strictEqual(detail.undoneMarks, `marks of ${first.runId}`);
          assert.deepStrictEqual((yield* getDocAgentRun(team.viewers, other.runId)).changes, [
            "change 2 moved",
          ]);
          assert.isTrue((yield* readDocAgentUndo(team.jonahs, first.runId)).isUndone);

          // The call that was on its way, and the turn's next, are of a new run.
          const moved = yield* open(team.mayas, "turn-1", waiting.callId);
          assert.notStrictEqual(moved.runId, first.runId);
          assert.strictEqual((yield* open(team.mayas)).runId, moved.runId);
        }),
      ),
    timeout,
  );
});

describe("who reaches a doc's runs", () => {
  it.live(
    "whoever has the doc, only editors to change, and docs of every kind",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeAgentDoc();
          const mine = yield* open(team.mayas);
          yield* settle(team.mayas, [callDone(mine, 1)]);
          assert.instanceOf(yield* Effect.flip(team.docOf(team.outsider, team.docId)), NoDocAccess);
          assert.instanceOf(yield* Effect.flip(open(team.viewers)), DocRoleNotAllowed);
          assert.instanceOf(
            yield* Effect.flip(readDocAgentUndo(team.viewers, mine.runId)),
            DocRoleNotAllowed,
          );

          // Another workspace's doc, and another doc of this one.
          const elsewhere = yield* makeAgentDoc("Elsewhere");
          const { doc: second } = yield* createDocInSpace(team.mayaSpace, { title: "Second" });
          for (const access of [elsewhere.mayas, yield* team.docOf(team.maya, second.id)]) {
            assert.deepStrictEqual((yield* listDocAgentRuns(access)).runs, []);
            for (const id of [mine.runId, "not-an-id"]) {
              assert.instanceOf(
                yield* Effect.flip(getDocAgentRun(access, id)),
                DocAgentRunNotFound,
              );
              assert.instanceOf(
                yield* Effect.flip(readDocAgentUndo(access, id)),
                DocAgentRunNotFound,
              );
            }
            const told = yield* settle(access, [callDone(mine, 9)], [undoDone(mine.runId, "x")]);
            assert.isFalse(told.isChanged);
          }

          const member = yield* team.memberOf(team.maya);
          const docOf = (kind: DocKind) =>
            Effect.gen(function* () {
              const { doc } = yield* createDocInSpace(team.mayaSpace, { title: kind, kind });
              return yield* findDocAccess(member, doc.id, { kinds: [kind] });
            });
          // A Space's docs of every other kind take them as its prose docs do.
          for (const kind of ["whiteboard", "slides", "sheets"] as const) {
            const other = yield* docOf(kind);
            const done = yield* open(other);
            yield* settle(other, [callDone(done, 1)]);
            const { runs } = yield* listDocAgentRuns(other);
            assert.deepStrictEqual(
              runs.map(({ id, summary }) => [id, summary]),
              [[done.runId, "change 1"]],
            );
            assert.lengthOf((yield* readDocAgentUndo(other, done.runId)).calls, 1);
          }

          // An access from before they lost the Space says nothing now. What the
          // room did for them meanwhile is still put on record.
          const late = yield* open(team.jonahs);
          yield* removeSpaceMember(team.mayaSpace, { userId: team.jonah });
          assert.instanceOf(yield* Effect.flip(open(team.jonahs)), NoDocAccess);
          assert.instanceOf(
            yield* Effect.flip(readDocAgentUndo(team.jonahs, mine.runId)),
            NoDocAccess,
          );
          assert.isTrue((yield* settle(team.jonahs, [callDone(late, 2)])).isChanged);
        }),
      ),
    timeout,
  );

  it.live(
    "in Personal only its owner's agent to change, and those it is shared with to see and undo",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeAgentDoc();
          const maya = yield* team.memberOf(team.maya);
          for (const kind of ["doc", "slides", "sheets", "whiteboard"] as const) {
            const kinds = { kinds: [kind] };
            const accessOf = (userId: string) =>
              Effect.flatMap(team.memberOf(userId), (member) => findDocAccess(member, id, kinds));
            const { id } = yield* createDoc(maya, { title: "Own", kind });
            const own = yield* accessOf(team.maya);
            const run = yield* open(own);
            yield* settle(own, [callDone(run, 1)]);
            assert.instanceOf(yield* Effect.flip(accessOf(team.jonah)), NoDocAccess);
            assert.lengthOf((yield* listDocAgentRuns(own)).runs, 1);
            // One of another kind outside a Space can't be shared.
            if (kind !== "doc") continue;
            for (const [userId, role] of [
              [team.jonah, "edit"],
              [team.viewer, "view"],
            ] as const) {
              yield* shareDoc(own, { target: { kind: "user", userId }, role });
            }
            const jonahs = yield* accessOf(team.jonah);
            const viewers = yield* accessOf(team.viewer);
            assert.instanceOf(yield* Effect.flip(open(jonahs)), NoDocAccess);
            assert.instanceOf(yield* Effect.flip(open(viewers)), DocRoleNotAllowed);
            for (const access of [own, jonahs, viewers]) {
              const { runs } = yield* listDocAgentRuns(access);
              assert.deepStrictEqual(
                runs.map(({ id: runId }) => runId),
                [run.runId],
              );
            }
            assert.lengthOf((yield* readDocAgentUndo(jonahs, run.runId)).calls, 1);
            assert.instanceOf(
              yield* Effect.flip(readDocAgentUndo(viewers, run.runId)),
              DocRoleNotAllowed,
            );
          }
        }),
      ),
    timeout,
  );

  it.live(
    "goes with the doc, and outlives the accounts it names",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeAgentDoc();
          const run = yield* open(team.jonahs);
          yield* settle(team.jonahs, [callDone(run, 1)]);
          yield* settle(
            team.jonahs,
            [],
            [undoDone(run.runId, team.jonah, { editorIds: [team.jonah, team.maya] })],
          );
          const [before] = (yield* listDocAgentRuns(team.mayas)).runs;
          assert.isFalse(before?.undone?.hasMissingEditor);
          yield* query(sql`delete from users where id = ${team.jonah}`);
          const [kept] = (yield* listDocAgentRuns(team.mayas)).runs;
          assert.isNull(kept?.person);
          assert.isNull(kept?.undone?.by);
          assert.deepStrictEqual(kept?.undone?.editors, [{ userId: team.maya, name: "Maya" }]);
          assert.isTrue(kept?.undone?.hasMissingEditor);
          yield* deleteDoc(yield* team.memberOf(team.maya), team.docId);
          assert.deepStrictEqual(yield* countOf(team.docId), { runs: 0, calls: 0 });
          assert.instanceOf(
            yield* Effect.flip(settle(team.mayas, [callDone(run, 1)])),
            NoDocAccess,
          );
        }),
      ),
    timeout,
  );
});

describe("how much is kept", () => {
  it.live(
    "a run takes no more than can be undone, and a doc keeps its newest runs",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeAgentDoc();
          const large = yield* open(team.mayas, "large");
          yield* settle(team.mayas, [callDone(large, 1)]);
          yield* query(
            sql`update doc_agent_run_calls set byte_length = ${docAgentMaxBytesPerRun} where run_id = ${large.runId}`,
          );
          assert.instanceOf(yield* Effect.flip(open(team.mayas, "large")), DocAgentRunFull);

          // Two more of that size are more than the doc keeps: the oldest goes.
          const next = yield* open(team.mayas, "next");
          yield* settle(team.mayas, [callDone(next, 2)]);
          yield* query(
            sql`update doc_agent_run_calls set byte_length = ${docAgentMaxBytesPerRun} where run_id = ${next.runId}`,
          );
          const small = yield* open(team.mayas, "small");
          yield* settle(team.mayas, [callDone(small, 3)]);
          assert.deepStrictEqual(
            (yield* listDocAgentRuns(team.mayas)).runs.map(({ id }) => id),
            [small.runId, next.runId],
          );

          yield* query(
            sql`insert into doc_agent_runs (workspace_id, doc_id, user_id, run_key, agent, summary, changed_at)
                select ${team.workspaceId}, ${team.docId}, ${team.jonah}, 'old ' || n, 'Codex', 's', now() - interval '1 day'
                from generate_series(1, 40) as n`,
          );
          yield* open(team.jonahs, "newest");
          assert.deepInclude(yield* countOf(team.docId), { runs: docAgentMaxRunsPerDoc });
          assert.isTrue(
            (yield* listDocAgentRuns(team.mayas)).runs.some(({ id }) => id === small.runId),
          );
        }),
      ),
    timeout,
  );

  it.live(
    "a doc's runs are read through its index",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const team = yield* makeAgentDoc();
          yield* query(
            sql`insert into docs (workspace_id, owner_id, title)
                select ${team.workspaceId}::uuid, ${team.maya}, 'Doc ' || n from generate_series(1, 2000) as n`,
          );
          yield* query(
            sql`insert into doc_agent_runs (workspace_id, doc_id, user_id, run_key, agent, summary)
                select workspace_id, id, ${team.maya}, 'run ' || n, 'Codex', 's'
                from docs, generate_series(1, 5) as n where workspace_id = ${team.workspaceId}::uuid`,
          );
          yield* analyzePlanDatabase;
          const drizzle = drizzleOf(yield* Database);
          const rows = yield* query(
            sql`explain (analyze, format json) ${docAgentRunsQuery(drizzle, team.mayas).getSQL()}`,
          );
          const plan = decodeExplained(rows);
          const names = planNodes(plan[0]["QUERY PLAN"][0].Plan).map((node) => node["Node Type"]);
          assert.notInclude(names, "Seq Scan");
          assert.include(JSON.stringify(plan), "doc_agent_runs_doc_id_changed_at_idx");
        }),
      ),
    planTestTimeout,
  );
});
