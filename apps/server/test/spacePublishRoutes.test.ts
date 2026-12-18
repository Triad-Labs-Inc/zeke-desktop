import { assert, describe, it } from "@effect/vitest";
import { findSpaceAccessForUser, startSpacePublish } from "@zeke/db";
import { ageSpacePublishesForTests } from "@zeke/db/testing";
import { workbookToYjsUpdate } from "@zeke/doc-format/workbook";
import {
  Doc,
  DocDetails,
  docLiveSocketPath,
  docPath,
  InvalidWorkspaceRequest,
  leaveWorkspacePath,
  type PublishToSpaceRequest,
  SearchResults,
  SpaceActionNotAllowed,
  SpaceDocList,
  spaceDocsPath,
  spaceLeavePath,
  spacePath,
  SpaceNotFound,
  spacePublishPath,
  workspaceMemberPath,
  workspacePath,
  workspaceSearchPath,
  WorkspacesUnavailable,
} from "@zeke/shared";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import { Deferred, Effect, Fiber, Option, Predicate } from "effect";
import { Base64 } from "effect/encoding";
import { decodeDocConnectRequest, docConnectionHeader } from "../src/docs/docRoomProtocol.ts";
import { DocRooms, type DocRoomTransport } from "../src/DocRooms.ts";
import { seededCreateMaxBodySize } from "../src/docSeeding.ts";
import { Rooms } from "../src/Rooms.ts";
import { Spaces } from "../src/Spaces.ts";
import { publishToSpace } from "../src/spacePublish.ts";
import { abandonedPublishesSweep } from "../src/spacesSweep.ts";
import { makeSweepBudget } from "../src/sweepBudget.ts";
import type { TestSession } from "./testBetterAuth.ts";
import { makeRecordingDocRooms } from "./testDocRooms.ts";
import { get, remove, send } from "./testDocRoutes.ts";
import { bearer, expectJson, onDatabase, type Team, timeout } from "./testRoutes.ts";
import {
  createSpace,
  memberSet,
  removeMember,
  withAllKinds,
  withSpace,
} from "./testSpaceRoutes.ts";

/**
 * Publishing a workbook into a Space through the route
 * (`spacePublish.ts`), against the real local Postgres with real
 * sessions. The doc rooms are recorded and seed as a real room does
 * (`keepsSeeds` in `testDocRooms.ts`); a publish stopped halfway runs the
 * route's steps directly with rooms that never answer, and is interrupted
 * there, as a Worker that stops does.
 */

const workbook = {
  schemaVersion: 1 as const,
  sheets: [
    {
      sheetId: "sheet-1",
      name: "Zebracorn forecast",
      index: 0,
      frozenRows: 0,
      cells: { A1: { input: "Quarterly marmalade revenue" }, B1: { input: "42" } },
    },
  ],
  charts: [],
};

const publishBody = (requestId: string, kind: "sheets" | "slides" = "sheets") =>
  ({
    requestId,
    kind,
    title: "Budget",
    seed: { snapshot: Base64.encode(workbookToYjsUpdate(workbook)) },
  }) satisfies PublishToSpaceRequest;

const publish = (team: Team, session: TestSession, spaceId: string, body: unknown) =>
  send(team, session, "POST", spacePublishPath(team.workspaceId, spaceId), body);

const published = (team: Team, session: TestSession, spaceId: string, body: unknown) =>
  Effect.flatMap(publish(team, session, spaceId, body), (answer) => expectJson(answer, 200, Doc));

const docsInSpace = (team: Team, session: TestSession, spaceId: string) =>
  Effect.flatMap(
    get(team, session, withAllKinds(spaceDocsPath(team.workspaceId, spaceId))),
    (answer) =>
      Effect.map(expectJson(answer, 200, SpaceDocList), (list) => list.docs.map((doc) => doc.id)),
  );

const searchDocs = (team: Team, session: TestSession, q: string) =>
  Effect.flatMap(
    get(
      team,
      session,
      workspaceSearchPath(team.workspaceId, { q, tab: "docs", kinds: ["sheets"] }),
    ),
    (answer) =>
      Effect.map(expectJson(answer, 200, SearchResults), (results) =>
        results.hits.flatMap((hit) => (Predicate.isTagged(hit, "SearchDocHit") ? [hit.docId] : [])),
      ),
  );

/** A publish whose seed is `bytes` long once decoded. */
const tooLarge = (bytes: number) => ({
  ...publishBody(crypto.randomUUID()),
  seed: { snapshot: Base64.encode(new Uint8Array(bytes)) },
});

/**
 * Doc rooms over the team's recorded rooms' copies, so a later request
 * through the route sees what these stored, with `override` on top.
 */
const roomsSharing = (team: Team, override: Partial<DocRoomTransport>) => {
  const shared = team.recordedDocRooms;
  return makeRecordingDocRooms({
    readSnapshot: (docId) =>
      Effect.sync(() => {
        const copy = shared.snapshots.get(docId);
        return copy === undefined || copy === "unreachable" ? null : copy;
      }),
    docDeleted: (docId) =>
      Effect.sync(() => {
        shared.deleted.push(docId);
        shared.snapshots.delete(docId);
      }),
    ...override,
  }).docRooms;
};

/** The route's steps as `session`, with `docRooms` for the doc rooms. */
const publishWith = (
  team: Team,
  session: TestSession,
  spaceId: string,
  body: PublishToSpaceRequest,
  docRooms: DocRooms["Service"],
) =>
  Effect.gen(function* () {
    const { member, access } = yield* onDatabase(
      team.database,
      findSpaceAccessForUser({
        workspaceId: team.workspaceId,
        userId: session.user.id,
        spaceId,
      }),
    ).pipe(Effect.orDie);
    return yield* publishToSpace(member, access, body).pipe(
      Effect.provideService(Spaces, team.spaces),
      Effect.provideService(DocRooms, docRooms),
      Effect.provideService(Rooms, team.rooms),
    );
  });

/**
 * A publish by `session` started and stopped before seeding, as a Worker
 * that stops does: answers its doc id, whose room a clean-up must wipe.
 */
const startedOnly = (team: Team, session: TestSession, spaceId: string) =>
  onDatabase(
    team.database,
    Effect.gen(function* () {
      const { access } = yield* findSpaceAccessForUser({
        workspaceId: team.workspaceId,
        userId: session.user.id,
        spaceId,
      });
      const started = yield* startSpacePublish(access, {
        requestId: crypto.randomUUID(),
        kind: "sheets",
      });
      assert.strictEqual(started.kind, "pending");
      return started.kind === "pending" ? started.docId : "";
    }),
  ).pipe(Effect.orDie);

/** A write that answers 200, whatever its body. */
const answeredOk = (response: Response) =>
  Effect.sync(() => assert.strictEqual(response.status, 200));

/** A room copy for the seed `input`, as a real room stores it. */
const storeSeed = (team: Team, input: Parameters<DocRoomTransport["seedSnapshot"]>[0]) =>
  team.recordedDocRooms.snapshots.set(input.docId, {
    workspaceId: input.workspaceId,
    docId: input.docId,
    formatVersion: input.formatVersion,
    update: input.update,
    updatedAt: Date.now(),
    lastEditedBy: null,
    kind: input.kind,
  });

describe("publishing a workbook into a Space", () => {
  it.live(
    "makes one document from six simultaneous publishes with one request id",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          team.recordedDocRooms.keepsSeeds.current = true;
          const body = publishBody(crypto.randomUUID());
          const docs = yield* Effect.all(
            Array.from({ length: 6 }, () => published(team, people.editor, spaceId, body)),
            { concurrency: "unbounded" },
          );
          const ids = new Set(docs.map((doc) => doc.id));
          assert.strictEqual(ids.size, 1);
          assert.deepStrictEqual(yield* docsInSpace(team, people.creator, spaceId), [...ids]);
          assert.deepStrictEqual(team.recordedDocRooms.deleted, []);
          const [doc] = docs;
          assert.strictEqual(doc?.kind, "sheets");
          assert.strictEqual(doc?.spaceId, spaceId);
          assert.strictEqual(doc?.title, "Budget");
        }),
      ),
    timeout,
  );

  it.live(
    "converges on one whole document when stopped before seeding, after seeding, or before answering",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          team.recordedDocRooms.keepsSeeds.current = true;

          // Stopped while seeding, before the room took anything.
          const beforeSeed = publishBody(crypto.randomUUID());
          const reachedSeed = yield* Deferred.make<string>();
          const stoppedBeforeSeed = yield* Effect.forkChild(
            publishWith(
              team,
              people.editor,
              spaceId,
              beforeSeed,
              roomsSharing(team, {
                seedSnapshot: (input) =>
                  Deferred.succeed(reachedSeed, input.docId).pipe(Effect.andThen(Effect.never)),
              }),
            ),
          );
          const firstDocId = yield* Deferred.await(reachedSeed);
          yield* Fiber.interrupt(stoppedBeforeSeed);
          assert.deepStrictEqual(yield* docsInSpace(team, people.creator, spaceId), []);
          const first = yield* published(team, people.editor, spaceId, beforeSeed);
          assert.strictEqual(first.id, firstDocId);

          // Stopped after the room took the seed: the retry keeps that room.
          const afterSeed = publishBody(crypto.randomUUID());
          const seeded = yield* Deferred.make<string>();
          const stoppedAfterSeed = yield* Effect.forkChild(
            publishWith(
              team,
              people.editor,
              spaceId,
              afterSeed,
              roomsSharing(team, {
                seedSnapshot: (input) =>
                  Effect.sync(() => storeSeed(team, input)).pipe(
                    Effect.andThen(Deferred.succeed(seeded, input.docId)),
                    Effect.andThen(Effect.never),
                  ),
              }),
            ),
          );
          const secondDocId = yield* Deferred.await(seeded);
          yield* Fiber.interrupt(stoppedAfterSeed);
          assert.deepStrictEqual(yield* docsInSpace(team, people.creator, spaceId), [firstDocId]);
          const second = yield* published(team, people.editor, spaceId, afterSeed);
          assert.strictEqual(second.id, secondDocId);
          assert.deepStrictEqual(team.recordedDocRooms.deleted, []);

          // Stopped before the answer: the retry answers the same doc and seeds nothing.
          const seedsBefore = team.recordedDocRooms.seeds.length;
          const again = yield* published(team, people.editor, spaceId, afterSeed);
          assert.strictEqual(again.id, secondDocId);
          assert.strictEqual(team.recordedDocRooms.seeds.length, seedsBefore);

          assert.sameMembers(yield* docsInSpace(team, people.creator, spaceId), [
            firstDocId,
            secondDocId,
          ]);
          assert.sameMembers(yield* searchDocs(team, people.viewer, "marmalade"), [
            firstDocId,
            secondDocId,
          ]);
        }),
      ),
    timeout,
  );

  it.live(
    "leaves nothing in the Space when it fails, and a retry starts over",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          team.recordedDocRooms.keepsSeeds.current = true;
          const body = publishBody(crypto.randomUUID());
          const failed = yield* publishWith(
            team,
            people.editor,
            spaceId,
            body,
            roomsSharing(team, { seedSnapshot: () => Effect.fail("down") }),
          ).pipe(Effect.flip);
          assert.instanceOf(failed, WorkspacesUnavailable);
          assert.deepStrictEqual(yield* docsInSpace(team, people.creator, spaceId), []);
          const [wipedDocId] = team.recordedDocRooms.deleted;
          assert.isDefined(wipedDocId);
          const retried = yield* published(team, people.editor, spaceId, body);
          assert.notStrictEqual(retried.id, wipedDocId);
          assert.deepStrictEqual(yield* docsInSpace(team, people.creator, spaceId), [retried.id]);
        }),
      ),
    timeout,
  );

  it.live(
    "is refused when the publisher's role is lowered or taken away mid-publish, leaving nothing",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          team.recordedDocRooms.keepsSeeds.current = true;
          const lowered = publishBody(crypto.randomUUID());
          const refused = yield* publishWith(
            team,
            people.editor,
            spaceId,
            lowered,
            roomsSharing(team, {
              seedSnapshot: (input) =>
                Effect.sync(() => storeSeed(team, input)).pipe(
                  Effect.andThen(
                    memberSet(team, people.creator, spaceId, people.editor.user.id, "view"),
                  ),
                  Effect.as(true),
                ),
            }),
          ).pipe(Effect.flip);
          assert.instanceOf(refused, SpaceActionNotAllowed);
          assert.deepStrictEqual(yield* docsInSpace(team, people.creator, spaceId), []);
          const [loweredDocId] = team.recordedDocRooms.deleted;
          assert.isDefined(loweredDocId);
          assert.isFalse(team.recordedDocRooms.snapshots.has(loweredDocId ?? ""));
          // Still a viewer: the retry is refused before anything.
          yield* expectJson(
            yield* publish(team, people.editor, spaceId, lowered),
            403,
            SpaceActionNotAllowed,
          );

          yield* memberSet(team, people.creator, spaceId, people.editor.user.id, "edit");
          const removed = publishBody(crypto.randomUUID());
          const gone = yield* publishWith(
            team,
            people.editor,
            spaceId,
            removed,
            roomsSharing(team, {
              seedSnapshot: (input) =>
                Effect.sync(() => storeSeed(team, input)).pipe(
                  Effect.andThen(
                    removeMember(team, people.creator, spaceId, people.editor.user.id),
                  ),
                  Effect.as(true),
                ),
            }),
          ).pipe(Effect.flip);
          assert.instanceOf(gone, SpaceNotFound);
          assert.deepStrictEqual(yield* docsInSpace(team, people.creator, spaceId), []);
          // Wiped by the removal itself, and again by the failed publish.
          assert.strictEqual(new Set(team.recordedDocRooms.deleted).size, 2);

          // Given edit back, the same request id starts over with a new doc.
          yield* memberSet(team, people.creator, spaceId, people.editor.user.id, "edit");
          const retried = yield* published(team, people.editor, spaceId, lowered);
          assert.notStrictEqual(retried.id, loweredDocId);
          assert.deepStrictEqual(yield* docsInSpace(team, people.creator, spaceId), [retried.id]);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses a workbook over the size limit before anything is created, saying why",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          team.recordedDocRooms.keepsSeeds.current = true;
          // Just over the limit, and far over the largest body a publish may send.
          for (const bytes of [docMaxEncodedBytes + 1, Number(seededCreateMaxBodySize) + 1]) {
            const refused = yield* expectJson(
              yield* publish(team, people.editor, spaceId, tooLarge(bytes)),
              400,
              InvalidWorkspaceRequest,
            );
            assert.include(refused.message, "too large:");
            assert.notInclude(refused.message, "publish");
            assert.include(refused.message, `${docMaxEncodedBytes / 1_000_000} MB`);
          }
          assert.deepStrictEqual(team.recordedDocRooms.seeds, []);
          assert.deepStrictEqual(yield* docsInSpace(team, people.creator, spaceId), []);
        }),
      ),
    timeout,
  );

  it.live(
    "is found by search at once, by its title, sheet names and cell text, without anyone opening it",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          team.recordedDocRooms.keepsSeeds.current = true;
          const doc = yield* published(
            team,
            people.editor,
            spaceId,
            publishBody(crypto.randomUUID()),
          );
          assert.deepStrictEqual(team.recordedDocRooms.connects, []);
          for (const q of ["Budget", "Zebracorn", "marmalade"]) {
            assert.deepStrictEqual(yield* searchDocs(team, people.viewer, q), [doc.id], q);
          }
          // Nobody outside the Space finds it.
          assert.deepStrictEqual(yield* searchDocs(team, people.outsider, "marmalade"), []);
          assert.deepStrictEqual(yield* searchDocs(team, team.ada, "marmalade"), []);
        }),
      ),
    timeout,
  );

  it.live(
    "needs the edit role in the Space: viewers, commenters and people outside it are refused",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          team.recordedDocRooms.keepsSeeds.current = true;
          for (const session of [people.viewer, people.commenter]) {
            yield* expectJson(
              yield* publish(team, session, spaceId, publishBody(crypto.randomUUID())),
              403,
              SpaceActionNotAllowed,
            );
          }
          // The workspace's owner and admin, and a member, outside the Space.
          for (const session of [team.ada, team.grace, people.outsider]) {
            yield* expectJson(
              yield* publish(team, session, spaceId, publishBody(crypto.randomUUID())),
              404,
              SpaceNotFound,
            );
          }
          yield* expectJson(
            yield* team.fetch(spacePublishPath(team.workspaceId, spaceId), {
              method: "POST",
              headers: bearer(people.editor.token),
              body: JSON.stringify(publishBody(crypto.randomUUID())),
            }),
            400,
            InvalidWorkspaceRequest,
          );
          assert.deepStrictEqual(team.recordedDocRooms.seeds, []);
          assert.deepStrictEqual(yield* docsInSpace(team, people.creator, spaceId), []);
        }),
      ),
    timeout,
  );

  it.live(
    "keeps a request id to its sender, its Space and its kind",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          team.recordedDocRooms.keepsSeeds.current = true;
          const requestId = crypto.randomUUID();
          const mine = yield* published(team, people.editor, spaceId, publishBody(requestId));

          // Another editor's same id is their own publish, never this doc.
          const theirs = yield* published(team, people.creator, spaceId, publishBody(requestId));
          assert.notStrictEqual(theirs.id, mine.id);

          // The same person's id sent to another Space, or for another kind, is refused.
          const other = yield* createSpace(team, people.editor, "Other");
          yield* expectJson(
            yield* publish(team, people.editor, other.id, publishBody(requestId)),
            400,
            InvalidWorkspaceRequest,
          );
          yield* expectJson(
            yield* publish(team, people.editor, spaceId, publishBody(requestId, "slides")),
            400,
            InvalidWorkspaceRequest,
          );
          assert.deepStrictEqual(yield* docsInSpace(team, people.editor, other.id), []);
          assert.sameMembers(yield* docsInSpace(team, people.creator, spaceId), [
            mine.id,
            theirs.id,
          ]);
        }),
      ),
    timeout,
  );

  it.live(
    "can be read by a viewer of the Space, whole, through its live connection",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          team.recordedDocRooms.keepsSeeds.current = true;
          const doc = yield* published(
            team,
            people.editor,
            spaceId,
            publishBody(crypto.randomUUID()),
          );
          yield* expectJson(
            yield* get(team, people.viewer, withAllKinds(docPath(team.workspaceId, doc.id))),
            200,
            DocDetails,
          );
          yield* team.fetch(withAllKinds(docLiveSocketPath(team.workspaceId, doc.id)), {
            headers: { ...bearer(people.viewer.token), upgrade: "websocket" },
          });
          const [connect] = team.recordedDocRooms.connects;
          assert.strictEqual(connect?.docId, doc.id);
          const request = decodeDocConnectRequest(connect?.headers[docConnectionHeader] ?? "");
          assert.isTrue(Option.isSome(request));
          if (Option.isSome(request)) {
            assert.strictEqual(request.value.role, "view");
            assert.strictEqual(request.value.kind, "sheets");
          }
          // The room it reaches holds the published state.
          const copy = team.recordedDocRooms.snapshots.get(doc.id);
          assert.isTrue(copy !== undefined && copy !== "unreachable" && copy.kind === "sheets");
        }),
      ),
    timeout,
  );

  it.live(
    "refuses a bad title before anything is created or seeded",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          team.recordedDocRooms.keepsSeeds.current = true;
          for (const title of ["x".repeat(1000), "Bad\u0000title"]) {
            yield* expectJson(
              yield* publish(team, people.editor, spaceId, {
                ...publishBody(crypto.randomUUID()),
                title,
              }),
              400,
              InvalidWorkspaceRequest,
            );
          }
          assert.deepStrictEqual(team.recordedDocRooms.seeds, []);
          assert.deepStrictEqual(team.recordedDocRooms.deleted, []);
          assert.deepStrictEqual(yield* docsInSpace(team, people.creator, spaceId), []);
          // Nothing was started: the hourly sweep has nothing of it to drop.
          assert.deepStrictEqual(
            yield* Spaces.fromDatabase(team.database, {
              sweepOnly: [team.workspaceId],
            }).sweepAbandonedPublishes(100),
            [],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "wipes the rooms of unfinished publishes when the Space is deleted, never a finished one's",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          team.recordedDocRooms.keepsSeeds.current = true;
          const doc = yield* published(
            team,
            people.editor,
            spaceId,
            publishBody(crypto.randomUUID()),
          );
          const editorPending = yield* startedOnly(team, people.editor, spaceId);
          const creatorPending = yield* startedOnly(team, people.creator, spaceId);
          yield* answeredOk(
            yield* remove(team, people.creator, spacePath(team.workspaceId, spaceId)),
          );
          assert.sameMembers(team.recordedDocRooms.deleted, [editorPending, creatorPending]);
          assert.notInclude(team.recordedDocRooms.deleted, doc.id);
        }),
      ),
    timeout,
  );

  it.live(
    "wipes only a person's unfinished publishes when they leave or are removed from the Space",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          team.recordedDocRooms.keepsSeeds.current = true;
          const doc = yield* published(
            team,
            people.editor,
            spaceId,
            publishBody(crypto.randomUUID()),
          );
          const editorPending = yield* startedOnly(team, people.editor, spaceId);
          const creatorPending = yield* startedOnly(team, people.creator, spaceId);

          yield* answeredOk(
            yield* removeMember(team, people.creator, spaceId, people.editor.user.id),
          );
          assert.deepStrictEqual(team.recordedDocRooms.deleted, [editorPending]);

          yield* memberSet(team, people.creator, spaceId, people.editor.user.id, "edit");
          yield* answeredOk(
            yield* send(team, people.creator, "POST", spaceLeavePath(team.workspaceId, spaceId)),
          );
          assert.deepStrictEqual(team.recordedDocRooms.deleted, [editorPending, creatorPending]);
          // The finished publish is the Space's doc: it stays, room and all.
          assert.deepStrictEqual(yield* docsInSpace(team, people.editor, spaceId), [doc.id]);
        }),
      ),
    timeout,
  );

  it.live(
    "wipes a person's unfinished publishes when they leave or are removed from the workspace",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          team.recordedDocRooms.keepsSeeds.current = true;
          const doc = yield* published(
            team,
            people.editor,
            spaceId,
            publishBody(crypto.randomUUID()),
          );
          const editorPending = yield* startedOnly(team, people.editor, spaceId);
          const creatorPending = yield* startedOnly(team, people.creator, spaceId);

          yield* answeredOk(
            yield* remove(
              team,
              team.ada,
              workspaceMemberPath(team.workspaceId, people.editor.user.id),
            ),
          );
          assert.deepStrictEqual(team.recordedDocRooms.deleted, [editorPending]);

          yield* answeredOk(
            yield* send(team, people.creator, "POST", leaveWorkspacePath(team.workspaceId)),
          );
          assert.deepStrictEqual(team.recordedDocRooms.deleted, [editorPending, creatorPending]);
          assert.notInclude(team.recordedDocRooms.deleted, doc.id);
          assert.deepStrictEqual(yield* docsInSpace(team, people.viewer, spaceId), [doc.id]);
        }),
      ),
    timeout,
  );

  it.live(
    "wipes the rooms of unfinished publishes when the workspace is deleted",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          team.recordedDocRooms.keepsSeeds.current = true;
          const doc = yield* published(
            team,
            people.editor,
            spaceId,
            publishBody(crypto.randomUUID()),
          );
          const pending = yield* startedOnly(team, people.editor, spaceId);
          yield* answeredOk(yield* remove(team, team.ada, workspacePath(team.workspaceId)));
          assert.sameMembers(team.recordedDocRooms.deleted, [doc.id, pending]);
        }),
      ),
    timeout,
  );

  it.live(
    "wipes abandoned publishes of everyone in the hourly sweep, within the run's budget",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          team.recordedDocRooms.keepsSeeds.current = true;
          const doc = yield* published(
            team,
            people.editor,
            spaceId,
            publishBody(crypto.randomUUID()),
          );
          const editorOld = yield* startedOnly(team, people.editor, spaceId);
          const creatorOld = yield* startedOnly(team, people.creator, spaceId);
          const fresh = yield* startedOnly(team, people.editor, spaceId);
          yield* onDatabase(
            team.database,
            ageSpacePublishesForTests({ docIds: [editorOld, creatorOld, doc.id], hoursAgo: 48 }),
          ).pipe(Effect.orDie);
          const spaces = Spaces.fromDatabase(team.database, { sweepOnly: [team.workspaceId] });
          const sweep = (calls: number) =>
            Effect.gen(function* () {
              const budget = makeSweepBudget(calls);
              yield* abandonedPublishesSweep(spaces, budget).pipe(
                Effect.provideService(DocRooms, team.recordedDocRooms.docRooms),
              );
              return budget.left();
            });

          // A run with no calls left drops nothing, so no room goes unwiped.
          assert.strictEqual(yield* sweep(0), 0);
          assert.deepStrictEqual(team.recordedDocRooms.deleted, []);
          assert.strictEqual(yield* sweep(1), 0);
          assert.strictEqual(team.recordedDocRooms.deleted.length, 1);
          assert.strictEqual(yield* sweep(10), 9);
          assert.sameMembers(team.recordedDocRooms.deleted, [editorOld, creatorOld]);
          assert.notInclude(team.recordedDocRooms.deleted, fresh);
          assert.notInclude(team.recordedDocRooms.deleted, doc.id);
          assert.deepStrictEqual(yield* docsInSpace(team, people.viewer, spaceId), [doc.id]);
        }),
      ),
    timeout,
  );
});
