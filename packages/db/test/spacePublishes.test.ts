import { assert, describe, it } from "@effect/vitest";
import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, drizzleOf, toDatabaseError } from "../src/Database.ts";
import {
  createSpace,
  deleteSpace,
  deleteWorkspace,
  type DocBlockInput,
  dropSpacePublish,
  finishSpacePublish,
  leaveSpace,
  leaveWorkspace,
  listDocBlocks,
  listSpaceDocs,
  NoSpaceAccess,
  removeSpaceMember,
  removeWorkspaceMember,
  type SearchDocHitDetails,
  searchWorkspace,
  type SpaceAccess,
  SpacePublishDropped,
  SpacePublishRequestReused,
  SpaceRoleNotAllowed,
  setSpaceMember,
  startSpacePublish,
  sweepAbandonedSpacePublishes,
} from "../src/index.ts";
import { makeSpaceTeam } from "./spaceFixtures.ts";
import { atLocalDatabase, timeout } from "./testDatabase.ts";

/**
 * Publishing into a Space under a client's request id
 * (`spacePublishes.ts`), against the real local Postgres: simultaneous
 * requests make one doc, every step stopped and retried converges on it,
 * nothing shows in the Space until the doc is whole and searchable, the
 * `edit` role is checked when the doc is written, and a request id never
 * reaches another person's or another Space's publish.
 */

const blocks: ReadonlyArray<DocBlockInput> = [
  { blockId: "sheet:Forecast", kind: "heading1", text: "Forecast" },
  { blockId: "cell:Forecast!A1", kind: "paragraph", text: "Quarterly zebracorn revenue" },
];

const snapshot = new Uint8Array([1, 2, 3, 4]);

const finishInput = (requestId: string, docId: string, title = "Plan") => ({
  requestId,
  docId,
  kind: "sheets" as const,
  title,
  formatVersion: 1,
  blocks,
  editedAt: new Date(Date.now() - 1000),
  snapshot,
});

const sheetsIn = (access: SpaceAccess) =>
  Effect.map(listSpaceDocs(access, { kinds: ["sheets"] }), (docs) => docs.map((doc) => doc.id));

const pendingOf = (started: Effect.Success<ReturnType<typeof startSpacePublish>>) => {
  assert.strictEqual(started.kind, "pending");
  return started.kind === "pending" ? started.docId : "";
};

/** Makes the unfinished publish of `docId` look started two days ago. */
const abandon = (docId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .execute(
        sql`update space_publishes set created_at = now() - interval '2 days'
          where doc_id = ${docId}::uuid`,
      )
      .pipe(Effect.mapError(toDatabaseError));
  });

/** Starts a publish into `access`'s Space and answers its doc id, unfinished. */
const startOne = (access: SpaceAccess) =>
  Effect.map(
    startSpacePublish(access, { requestId: crypto.randomUUID(), kind: "sheets" }),
    pendingOf,
  );

/** Starts and finishes a publish into `access`'s Space, answering its doc's id. */
const publishOne = (access: SpaceAccess) =>
  Effect.gen(function* () {
    const requestId = crypto.randomUUID();
    const docId = pendingOf(yield* startSpacePublish(access, { requestId, kind: "sheets" }));
    return (yield* finishSpacePublish(access, finishInput(requestId, docId))).doc.id;
  });

const makePublishTeam = Effect.gen(function* () {
  const team = yield* makeSpaceTeam("Publishers");
  const editor = yield* team.add("Edda");
  const commenter = yield* team.add("Cora");
  const viewer = yield* team.add("Vic");
  const admin = yield* team.add("Ada", "admin");
  const { space } = yield* createSpace(yield* team.memberOf(editor), { name: "Finance" });
  const { space: other } = yield* createSpace(yield* team.memberOf(editor), { name: "Other" });
  const editorSpace = yield* team.spaceOf(editor, space.id);
  yield* setSpaceMember(editorSpace, { userId: commenter, role: "comment" });
  yield* setSpaceMember(editorSpace, { userId: viewer, role: "view" });
  return { ...team, editor, commenter, viewer, admin, spaceId: space.id, otherId: other.id };
});

describe("publishing into a Space", () => {
  it.live(
    "makes one doc from six simultaneous publishes with one request id",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makePublishTeam;
          const access = yield* team.spaceOf(team.editor, team.spaceId);
          const requestId = crypto.randomUUID();
          const started = yield* Effect.all(
            Array.from({ length: 6 }, () =>
              startSpacePublish(access, { requestId, kind: "sheets" }),
            ),
            { concurrency: "unbounded" },
          );
          const docIds = new Set(started.map(pendingOf));
          assert.strictEqual(docIds.size, 1);
          const [docId = ""] = docIds;
          const finished = yield* Effect.all(
            Array.from({ length: 6 }, () =>
              finishSpacePublish(access, finishInput(requestId, docId)),
            ),
            { concurrency: "unbounded" },
          );
          assert.deepStrictEqual(new Set(finished.map((done) => done.doc.id)), docIds);
          // Only the one that made it tells the Space's people.
          assert.strictEqual(finished.filter((done) => done.affectedUserIds.length > 0).length, 1);
          assert.deepStrictEqual(yield* sheetsIn(access), [...docIds]);
        }),
      ),
    timeout,
  );

  it.live(
    "picks up every stopped step with the same request id, and shows nothing until it is finished",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makePublishTeam;
          const access = yield* team.spaceOf(team.editor, team.spaceId);
          const viewerAccess = yield* team.spaceOf(team.viewer, team.spaceId);
          const requestId = crypto.randomUUID();

          // Stopped after starting: the doc id is kept, nothing shows.
          const docId = pendingOf(yield* startSpacePublish(access, { requestId, kind: "sheets" }));
          assert.deepStrictEqual(yield* sheetsIn(access), []);
          assert.deepStrictEqual(yield* sheetsIn(viewerAccess), []);

          // Retried (the room was seeded meanwhile, or is now): the same id.
          assert.strictEqual(
            pendingOf(yield* startSpacePublish(access, { requestId, kind: "sheets" })),
            docId,
          );
          assert.deepStrictEqual(yield* sheetsIn(access), []);

          const finished = yield* finishSpacePublish(access, finishInput(requestId, docId));
          assert.strictEqual(finished.doc.id, docId);
          assert.strictEqual(finished.doc.kind, "sheets");
          assert.strictEqual(finished.doc.spaceId, team.spaceId);
          assert.strictEqual(finished.doc.title, "Plan");

          // Stopped before the answer: a retry answers the same doc.
          const again = yield* startSpacePublish(access, { requestId, kind: "sheets" });
          assert.strictEqual(again.kind, "finished");
          assert.strictEqual(again.kind === "finished" ? again.doc?.id : undefined, docId);
          const finishedAgain = yield* finishSpacePublish(access, finishInput(requestId, docId));
          assert.strictEqual(finishedAgain.doc.id, docId);
          assert.deepStrictEqual(finishedAgain.affectedUserIds, []);
          // A failure elsewhere never drops a finished publish.
          assert.strictEqual(yield* dropSpacePublish(access, { requestId, docId }), "finished");
          assert.deepStrictEqual(yield* sheetsIn(viewerAccess), [docId]);
        }),
      ),
    timeout,
  );

  it.live(
    "is found by search and read as soon as it is published, without anyone opening it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makePublishTeam;
          const access = yield* team.spaceOf(team.editor, team.spaceId);
          const requestId = crypto.randomUUID();
          const docId = pendingOf(yield* startSpacePublish(access, { requestId, kind: "sheets" }));
          const { doc } = yield* finishSpacePublish(
            access,
            finishInput(requestId, docId, "Budget"),
          );

          const viewerDoc = yield* team.docOf(team.viewer, doc.id);
          assert.deepStrictEqual(
            (yield* listDocBlocks(viewerDoc)).map((block) => block.text),
            blocks.map((block) => block.text),
          );
          for (const text of ["zebracorn", "Forecast", "Budget"]) {
            const results = yield* searchWorkspace(yield* team.memberOf(team.viewer), {
              tab: "docs",
              text,
              hasFile: false,
              hasLink: false,
              fileType: "all",
              sort: "newest",
              limit: 50,
              docKinds: ["sheets"],
            });
            const hits = results.hits.filter(
              (hit): hit is SearchDocHitDetails => hit.kind === "doc",
            );
            assert.deepStrictEqual(
              hits.map((hit) => hit.docId),
              [doc.id],
              text,
            );
          }
        }),
      ),
    timeout,
  );

  it.live(
    "needs the edit role when it starts and again when the doc is written",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makePublishTeam;
          for (const userId of [team.viewer, team.commenter]) {
            const access = yield* team.spaceOf(userId, team.spaceId);
            assert.instanceOf(
              yield* startSpacePublish(access, {
                requestId: crypto.randomUUID(),
                kind: "sheets",
              }).pipe(Effect.flip),
              SpaceRoleNotAllowed,
            );
          }
          // The workspace's owner and an admin outside the Space have no access to publish with.
          for (const userId of [team.owner, team.admin]) {
            assert.instanceOf(
              yield* team.spaceOf(userId, team.spaceId).pipe(Effect.flip),
              NoSpaceAccess,
            );
          }

          // Lowered to viewer between starting and writing the doc.
          const access = yield* team.spaceOf(team.editor, team.spaceId);
          const lowered = crypto.randomUUID();
          const loweredDocId = pendingOf(
            yield* startSpacePublish(access, { requestId: lowered, kind: "sheets" }),
          );
          const second = yield* team.add("Second editor");
          yield* setSpaceMember(access, { userId: second, role: "edit" });
          const secondAccess = yield* team.spaceOf(second, team.spaceId);
          yield* setSpaceMember(secondAccess, { userId: team.editor, role: "view" });
          assert.instanceOf(
            yield* finishSpacePublish(access, finishInput(lowered, loweredDocId)).pipe(Effect.flip),
            SpaceRoleNotAllowed,
          );
          assert.strictEqual(
            yield* dropSpacePublish(access, { requestId: lowered, docId: loweredDocId }),
            "dropped",
          );
          assert.deepStrictEqual(yield* sheetsIn(secondAccess), []);

          // Taken out of the Space between starting and writing the doc.
          yield* setSpaceMember(secondAccess, { userId: team.editor, role: "edit" });
          const removed = crypto.randomUUID();
          const removedDocId = pendingOf(
            yield* startSpacePublish(access, { requestId: removed, kind: "sheets" }),
          );
          // Removal drops their unfinished publish with them, for its room to be wiped.
          const removal = yield* removeSpaceMember(secondAccess, { userId: team.editor });
          assert.deepStrictEqual(removal.droppedPublishDocIds, [removedDocId]);
          assert.instanceOf(
            yield* finishSpacePublish(access, finishInput(removed, removedDocId)).pipe(Effect.flip),
            NoSpaceAccess,
          );
          assert.strictEqual(
            yield* dropSpacePublish(access, { requestId: removed, docId: removedDocId }),
            "gone",
          );
          assert.deepStrictEqual(yield* sheetsIn(secondAccess), []);

          // A dropped publish cannot be finished by a straggler.
          assert.instanceOf(
            yield* finishSpacePublish(
              secondAccess,
              finishInput(crypto.randomUUID(), crypto.randomUUID()),
            ).pipe(Effect.flip),
            SpacePublishDropped,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "keeps a request id to its own person, Space and kind",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makePublishTeam;
          const access = yield* team.spaceOf(team.editor, team.spaceId);
          const otherSpace = yield* team.spaceOf(team.editor, team.otherId);
          const requestId = crypto.randomUUID();
          const docId = pendingOf(yield* startSpacePublish(access, { requestId, kind: "sheets" }));
          const { doc } = yield* finishSpacePublish(access, finishInput(requestId, docId));

          assert.instanceOf(
            yield* startSpacePublish(otherSpace, { requestId, kind: "sheets" }).pipe(Effect.flip),
            SpacePublishRequestReused,
          );
          assert.instanceOf(
            yield* finishSpacePublish(otherSpace, finishInput(requestId, docId)).pipe(Effect.flip),
            SpacePublishRequestReused,
          );
          assert.instanceOf(
            yield* startSpacePublish(access, { requestId, kind: "slides" }).pipe(Effect.flip),
            SpacePublishRequestReused,
          );
          assert.deepStrictEqual(yield* sheetsIn(otherSpace), []);

          // Another editor's same request id is their own publish.
          const second = yield* team.add("Second editor");
          yield* setSpaceMember(access, { userId: second, role: "edit" });
          const secondAccess = yield* team.spaceOf(second, team.spaceId);
          const theirs = pendingOf(
            yield* startSpacePublish(secondAccess, { requestId, kind: "sheets" }),
          );
          assert.notStrictEqual(theirs, doc.id);
          assert.strictEqual(
            yield* dropSpacePublish(secondAccess, { requestId, docId: theirs }),
            "dropped",
          );
          assert.strictEqual(
            yield* dropSpacePublish(secondAccess, { requestId, docId: theirs }),
            "gone",
          );
          assert.deepStrictEqual(yield* sheetsIn(access), [doc.id]);
        }),
      ),
    timeout,
  );

  it.live(
    "drops the publisher's abandoned publishes when they publish again",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makePublishTeam;
          const access = yield* team.spaceOf(team.editor, team.spaceId);
          const stale = crypto.randomUUID();
          const staleDocId = pendingOf(
            yield* startSpacePublish(access, { requestId: stale, kind: "sheets" }),
          );
          yield* abandon(staleDocId);
          const fresh = yield* startSpacePublish(access, {
            requestId: crypto.randomUUID(),
            kind: "sheets",
          });
          assert.deepStrictEqual(fresh.abandonedDocIds, [staleDocId]);
          assert.strictEqual(
            yield* dropSpacePublish(access, { requestId: stale, docId: staleDocId }),
            "gone",
          );
        }),
      ),
    timeout,
  );

  it.live(
    "never lets a failed attempt drop a newer attempt with the same request id",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makePublishTeam;
          const access = yield* team.spaceOf(team.editor, team.spaceId);
          const requestId = crypto.randomUUID();
          const older = pendingOf(yield* startSpacePublish(access, { requestId, kind: "sheets" }));
          assert.strictEqual(
            yield* dropSpacePublish(access, { requestId, docId: older }),
            "dropped",
          );
          const newer = pendingOf(yield* startSpacePublish(access, { requestId, kind: "sheets" }));
          assert.notStrictEqual(newer, older);
          // The older attempt fails late: the newer one is not its to drop.
          assert.strictEqual(yield* dropSpacePublish(access, { requestId, docId: older }), "gone");
          const { doc } = yield* finishSpacePublish(access, finishInput(requestId, newer));
          assert.strictEqual(doc.id, newer);
          assert.deepStrictEqual(yield* sheetsIn(access), [newer]);
        }),
      ),
    timeout,
  );

  it.live(
    "never lets an older attempt finish a newer attempt's doc with its own snapshot",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makePublishTeam;
          const access = yield* team.spaceOf(team.editor, team.spaceId);
          const requestId = crypto.randomUUID();
          const older = pendingOf(yield* startSpacePublish(access, { requestId, kind: "sheets" }));
          // Another request sharing the attempt fails and drops it; a retry starts over.
          assert.strictEqual(
            yield* dropSpacePublish(access, { requestId, docId: older }),
            "dropped",
          );
          const newer = pendingOf(yield* startSpacePublish(access, { requestId, kind: "sheets" }));
          assert.notStrictEqual(newer, older);

          // The older request reaches the finish late, with its old snapshot.
          assert.instanceOf(
            yield* finishSpacePublish(access, finishInput(requestId, older, "Old")).pipe(
              Effect.flip,
            ),
            SpacePublishDropped,
          );
          // No doc was made, and the newer attempt is still its own to finish.
          assert.deepStrictEqual(yield* sheetsIn(access), []);
          assert.strictEqual(
            pendingOf(yield* startSpacePublish(access, { requestId, kind: "sheets" })),
            newer,
          );
          const { doc } = yield* finishSpacePublish(access, finishInput(requestId, newer, "New"));
          assert.strictEqual(doc.id, newer);
          assert.strictEqual(doc.title, "New");
          assert.deepStrictEqual(yield* sheetsIn(access), [newer]);
        }),
      ),
    timeout,
  );

  it.live(
    "drops the Space's unfinished publishes, anyone's, when the Space is deleted",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makePublishTeam;
          const access = yield* team.spaceOf(team.editor, team.spaceId);
          const second = yield* team.add("Second editor");
          yield* setSpaceMember(access, { userId: second, role: "edit" });
          const secondAccess = yield* team.spaceOf(second, team.spaceId);
          const finished = yield* publishOne(access);
          const mine = yield* startOne(access);
          const theirs = yield* startOne(secondAccess);
          const elsewhere = yield* startOne(yield* team.spaceOf(team.editor, team.otherId));

          const deleted = yield* deleteSpace(access);
          assert.deepStrictEqual(deleted.droppedPublishDocIds, [mine, theirs].toSorted());
          // The finished one is a real doc, moved out of the Space as every other.
          assert.deepStrictEqual(deleted.docIds, [finished]);
          // Another Space's publish is left alone: only it is left to sweep.
          yield* Effect.forEach([mine, theirs, elsewhere], abandon, { discard: true });
          assert.deepStrictEqual(
            yield* sweepAbandonedSpacePublishes({ onlyWorkspaceIds: [team.workspaceId] }),
            [elsewhere],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "drops only a person's unfinished publishes when they leave or are removed from the Space",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makePublishTeam;
          const access = yield* team.spaceOf(team.editor, team.spaceId);
          const second = yield* team.add("Second editor");
          yield* setSpaceMember(access, { userId: second, role: "edit" });
          const secondAccess = yield* team.spaceOf(second, team.spaceId);

          const keptDoc = yield* publishOne(secondAccess);
          const secondPending = yield* startOne(secondAccess);
          const editorPending = yield* startOne(access);
          const removal = yield* removeSpaceMember(access, { userId: second });
          assert.deepStrictEqual(removal.droppedPublishDocIds, [secondPending]);

          yield* setSpaceMember(access, { userId: second, role: "edit" });
          const left = yield* leaveSpace(access);
          assert.deepStrictEqual(left.droppedPublishDocIds, [editorPending]);

          // Their finished publish stays in the Space, whole.
          assert.deepStrictEqual(yield* sheetsIn(yield* team.spaceOf(second, team.spaceId)), [
            keptDoc,
          ]);
        }),
      ),
    timeout,
  );

  it.live(
    "drops a person's unfinished publishes when they leave or are removed from the workspace",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makePublishTeam;
          const access = yield* team.spaceOf(team.editor, team.spaceId);
          const second = yield* team.add("Second editor");
          yield* setSpaceMember(access, { userId: second, role: "edit" });
          const secondAccess = yield* team.spaceOf(second, team.spaceId);

          const keptDoc = yield* publishOne(secondAccess);
          const secondPending = yield* startOne(secondAccess);
          const editorPending = yield* startOne(access);
          const removed = yield* removeWorkspaceMember(yield* team.memberOf(team.owner), second);
          assert.deepStrictEqual(removed.droppedPublishDocIds, [secondPending]);

          const left = yield* leaveWorkspace(yield* team.memberOf(team.editor));
          assert.deepStrictEqual(left.droppedPublishDocIds, [editorPending]);

          // The finished publish is the Space's doc, and stays.
          assert.deepStrictEqual(yield* sheetsIn(yield* team.spaceOf(team.viewer, team.spaceId)), [
            keptDoc,
          ]);
        }),
      ),
    timeout,
  );

  it.live(
    "hands back the rooms of unfinished publishes when the workspace is deleted",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makePublishTeam;
          const access = yield* team.spaceOf(team.editor, team.spaceId);
          const finished = yield* publishOne(access);
          const pending = yield* startOne(access);
          const deleted = yield* deleteWorkspace(yield* team.memberOf(team.owner));
          assert.sameMembers([...deleted.docIds], [finished, pending]);
        }),
      ),
    timeout,
  );

  it.live(
    "sweeps abandoned publishes of every person, leaving fresh and finished ones",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makePublishTeam;
          const access = yield* team.spaceOf(team.editor, team.spaceId);
          const second = yield* team.add("Second editor");
          yield* setSpaceMember(access, { userId: second, role: "edit" });
          const secondAccess = yield* team.spaceOf(second, team.spaceId);

          const mine = yield* startOne(access);
          const theirs = yield* startOne(secondAccess);
          const freshRequest = crypto.randomUUID();
          const fresh = pendingOf(
            yield* startSpacePublish(access, { requestId: freshRequest, kind: "sheets" }),
          );
          const finishedRequest = crypto.randomUUID();
          const finished = pendingOf(
            yield* startSpacePublish(access, { requestId: finishedRequest, kind: "sheets" }),
          );
          yield* finishSpacePublish(access, finishInput(finishedRequest, finished));
          for (const docId of [mine, theirs, finished]) {
            yield* abandon(docId);
          }

          // Another workspace's sweep never reaches this one's.
          assert.deepStrictEqual(
            yield* sweepAbandonedSpacePublishes({ onlyWorkspaceIds: [crypto.randomUUID()] }),
            [],
          );
          const only = { onlyWorkspaceIds: [team.workspaceId] };
          assert.deepStrictEqual(yield* sweepAbandonedSpacePublishes({ ...only, limit: 0 }), []);
          assert.deepStrictEqual(
            yield* sweepAbandonedSpacePublishes(only),
            [mine, theirs].toSorted(),
          );
          assert.deepStrictEqual(yield* sweepAbandonedSpacePublishes(only), []);
          // The fresh one is still there to finish, and the finished doc stays.
          assert.strictEqual(
            pendingOf(
              yield* startSpacePublish(access, { requestId: freshRequest, kind: "sheets" }),
            ),
            fresh,
          );
          assert.deepStrictEqual(yield* sheetsIn(access), [finished]);
        }),
      ),
    timeout,
  );
});
