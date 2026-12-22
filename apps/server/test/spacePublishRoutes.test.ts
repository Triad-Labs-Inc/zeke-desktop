import { assert, describe, it } from "@effect/vitest";
import {
  docImageRemovalGraceMinutes,
  findSpaceAccessForUser,
  listRemovingDocImages,
  stageSpacePublishImage,
  startSpacePublish,
} from "@zeke/db";
import {
  ageDocImagesForTests,
  ageSpacePublishesForTests,
  setWorkspaceStorageForTests,
  workspaceStorageForTests,
} from "@zeke/db/testing";
import { docYjsFragmentName } from "@zeke/doc-format";
import {
  applyDeckCommentAnchorToYDoc,
  collectDeckImageIdsFromYjsUpdate,
  deckRootNames,
  writeDeckToYDoc,
} from "@zeke/doc-format/deck";
import { workbookToYjsUpdate } from "@zeke/doc-format/workbook";
import {
  Doc,
  DocDetails,
  docImagePath,
  docImagesPath,
  DocImageUploaded,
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
  SpacePublishImageResult,
  spacePublishImagePath,
  spacePublishPath,
  spacePublishRequestPath,
  StoragePoolFull,
  workspaceMemberPath,
  workspacePath,
  workspaceSearchPath,
  WorkspacesUnavailable,
} from "@zeke/shared";
import { docImageStoreKey, docMaxImagesPerPublish } from "@zeke/shared/docImageRules";
import {
  docMediaFormatVersion,
  docStartFormatVersion,
  newestDocFormatVersionOf,
} from "@zeke/shared/docRules";
import { defaultStudioSlideTheme, type StudioSlidesDeck } from "@zeke/shared/studioSlides";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import { storagePoolMinimumBytes } from "@zeke/shared/storagePool";
import { Deferred, Effect, Fiber, Option, Predicate } from "effect";
import { Base64 } from "effect/encoding";
import * as Y from "yjs";
import { decodeDocConnectRequest, docConnectionHeader } from "../src/docs/docRoomProtocol.ts";
import { DocMedia } from "../src/DocMedia.ts";
import { DocRooms, type DocRoomTransport } from "../src/DocRooms.ts";
import { seededCreateMaxBodySize } from "../src/docSeeding.ts";
import { Rooms } from "../src/Rooms.ts";
import { publishDropped, publishImageMissing, Spaces } from "../src/Spaces.ts";
import { publishToSpace } from "../src/spacePublish.ts";
import { abandonedPublishesSweep } from "../src/spacesSweep.ts";
import { makeSweepBudget } from "../src/sweepBudget.ts";
import type { TestSession } from "./testBetterAuth.ts";
import { makeRecordingDocRooms } from "./testDocRooms.ts";
import { createDoc, get, remove, send } from "./testDocRoutes.ts";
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

/**
 * The route's steps as `session`, with `docRooms` for the doc rooms.
 * `beforeImagesRead` runs between finding the publish pending and reading
 * its staged images.
 */
const publishWith = (
  team: Team,
  session: TestSession,
  spaceId: string,
  body: PublishToSpaceRequest,
  docRooms: DocRooms["Service"],
  beforeImagesRead: Effect.Effect<unknown> = Effect.void,
) =>
  Effect.gen(function* () {
    const media = DocMedia.fromDatabase(team.database, team.memoryFiles.store);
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
      Effect.provideService(
        DocMedia,
        DocMedia.of({
          ...media,
          stagedPublishImageIds: (staging, docId) =>
            Effect.andThen(beforeImagesRead, media.stagedPublishImageIds(staging, docId)),
        }),
      ),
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

/** A PNG's signature and `IHDR` chunk, `width` by `height`: enough for its kind and size. */
const png = (width = 64, height = 32) => {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
};

/** A prose doc's whole state: a paragraph, then each image. */
const proseWith = (imageIds: ReadonlyArray<string>) => {
  const ydoc = new Y.Doc();
  const paragraph = new Y.XmlElement("paragraph");
  const text = new Y.XmlText();
  const images = imageIds.map((imageId, index) => {
    const image = new Y.XmlElement("docImage");
    image.setAttribute("imageId", imageId);
    image.setAttribute("blockId", `b-image-${index}`);
    return image;
  });
  ydoc.transact(() => {
    ydoc.getXmlFragment(docYjsFragmentName).insert(0, [paragraph, ...images]);
    paragraph.setAttribute("blockId", "b-1");
    paragraph.insert(0, [text]);
    text.insert(0, "Zebracorn gallery");
  });
  return Y.encodeStateAsUpdate(ydoc);
};

const proseBody = (requestId: string, imageIds: ReadonlyArray<string>) =>
  ({
    requestId,
    kind: "doc",
    title: "Gallery",
    seed: { snapshot: Base64.encode(proseWith(imageIds)) },
  }) satisfies PublishToSpaceRequest;

const stage = (
  team: Team,
  session: TestSession,
  spaceId: string,
  requestId: string,
  slotId: string,
  bytes: Uint8Array = png(),
  contentType = "application/octet-stream",
) =>
  team.fetch(spacePublishImagePath(team.workspaceId, spaceId, requestId, slotId, "doc"), {
    method: "POST",
    headers: { ...bearer(session.token), "content-type": contentType },
    body: bytes.slice(),
  });

/** Stages an image and answers its id. */
const staged = (
  team: Team,
  session: TestSession,
  spaceId: string,
  requestId: string,
  slotId: string,
  bytes: Uint8Array = png(),
) =>
  Effect.gen(function* () {
    const answer = yield* expectJson(
      yield* stage(team, session, spaceId, requestId, slotId, bytes),
      200,
      SpacePublishImageResult,
    );
    assert.isTrue(Predicate.isTagged(answer, "SpacePublishImageStaged"));
    return "imageId" in answer ? answer.imageId : "";
  });

const readImage = (team: Team, session: TestSession, docId: string, imageId: string) =>
  team.fetch(docImagePath(team.workspaceId, docId, imageId), { headers: bearer(session.token) });

const removingIds = (team: Team) =>
  Effect.map(
    onDatabase(
      team.database,
      listRemovingDocImages({ limit: 100, onlyWorkspaceIds: [team.workspaceId], graceMinutes: 0 }),
    ),
    (rows) => rows.map((row) => row.imageId),
  );

const storageOf = (team: Team) =>
  onDatabase(team.database, workspaceStorageForTests(team.workspaceId));

/** The pending publish of `requestId` by `session`, as the database holds it. */
const pendingDocIdOf = (team: Team, session: TestSession, spaceId: string, requestId: string) =>
  onDatabase(
    team.database,
    Effect.gen(function* () {
      const { access } = yield* findSpaceAccessForUser({
        workspaceId: team.workspaceId,
        userId: session.user.id,
        spaceId,
      });
      const started = yield* startSpacePublish(access, { requestId, kind: "doc" });
      return started.kind === "pending" ? started.docId : "";
    }),
  ).pipe(Effect.orDie);

describe("publishing a document with images into a Space", () => {
  it.live(
    "stages images for editors only, moves the named ones to the doc, and lets the rest go",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          team.recordedDocRooms.keepsSeeds.current = true;
          const requestId = crypto.randomUUID();
          const slotA = crypto.randomUUID();
          const named = yield* staged(team, people.editor, spaceId, requestId, slotA);
          // The same slot again answers the same image, stored once.
          assert.strictEqual(yield* staged(team, people.editor, spaceId, requestId, slotA), named);
          const unnamed = yield* staged(
            team,
            people.editor,
            spaceId,
            requestId,
            crypto.randomUUID(),
            png(10, 10),
          );
          assert.strictEqual(yield* storageOf(team), 66);

          // Viewers, commenters and people outside the Space stage nothing.
          for (const session of [people.viewer, people.commenter]) {
            yield* expectJson(
              yield* stage(team, session, spaceId, crypto.randomUUID(), crypto.randomUUID()),
              403,
              SpaceActionNotAllowed,
            );
          }
          for (const session of [people.outsider, team.ada]) {
            yield* expectJson(
              yield* stage(team, session, spaceId, crypto.randomUUID(), crypto.randomUUID()),
              404,
              SpaceNotFound,
            );
          }
          // Only raw bytes of a picture, under uuids. A refused picture
          // drops its publish (tested below), so these go to another one.
          const refusedRequest = crypto.randomUUID();
          for (const refused of [
            stage(
              team,
              people.editor,
              spaceId,
              refusedRequest,
              crypto.randomUUID(),
              png(),
              "text/plain",
            ),
            stage(
              team,
              people.editor,
              spaceId,
              refusedRequest,
              crypto.randomUUID(),
              new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"),
            ),
            stage(
              team,
              people.editor,
              spaceId,
              refusedRequest,
              crypto.randomUUID(),
              new Uint8Array(),
            ),
          ]) {
            yield* expectJson(yield* refused, 400, InvalidWorkspaceRequest);
          }
          // A slot or request id that is not a uuid says so, never that the picture is wrong.
          for (const refused of [
            stage(team, people.editor, spaceId, requestId, "not-a-uuid"),
            stage(team, people.editor, spaceId, "not-a-uuid", crypto.randomUUID()),
          ]) {
            const answer = yield* expectJson(yield* refused, 400, InvalidWorkspaceRequest);
            assert.include(answer.message, "uuids for both ids");
          }
          assert.strictEqual(yield* storageOf(team), 66);

          const doc = yield* published(team, people.editor, spaceId, proseBody(requestId, [named]));
          assert.strictEqual(doc.kind, "doc");
          assert.strictEqual(doc.formatVersion, docMediaFormatVersion);
          const read = yield* readImage(team, people.viewer, doc.id, named);
          assert.strictEqual(read.status, 200);
          assert.deepStrictEqual(
            new Uint8Array(yield* Effect.promise(() => read.arrayBuffer())),
            png(),
          );
          assert.strictEqual((yield* readImage(team, people.viewer, doc.id, unnamed)).status, 404);
          assert.deepStrictEqual(yield* removingIds(team), [unnamed]);
          assert.strictEqual(yield* storageOf(team), 33);

          // After it finished, staging stores nothing, and the publish answers the same doc.
          const late = yield* expectJson(
            yield* stage(team, people.editor, spaceId, requestId, crypto.randomUUID()),
            200,
            SpacePublishImageResult,
          );
          assert.isTrue(Predicate.isTagged(late, "SpacePublishImageFinished"));
          const again = yield* published(
            team,
            people.editor,
            spaceId,
            proseBody(requestId, [named]),
          );
          assert.strictEqual(again.id, doc.id);
          assert.strictEqual(yield* storageOf(team), 33);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses a seed naming an image not staged for that publish by its publisher, seeding nothing",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          team.recordedDocRooms.keepsSeeds.current = true;
          const requestId = crypto.randomUUID();
          const own = yield* staged(team, people.editor, spaceId, requestId, crypto.randomUUID());
          // Another doc's image, another person's staged image, another publish's.
          const otherDoc = yield* createDoc(team, people.editor, { title: "Elsewhere" });
          const otherDocImage = yield* expectJson(
            yield* team.fetch(docImagesPath(team.workspaceId, otherDoc.id), {
              method: "POST",
              headers: {
                ...bearer(people.editor.token),
                "content-type": "application/octet-stream",
              },
              body: png(),
            }),
            200,
            DocImageUploaded,
          );
          const theirs = yield* staged(
            team,
            people.creator,
            spaceId,
            crypto.randomUUID(),
            crypto.randomUUID(),
          );
          const otherPublish = yield* staged(
            team,
            people.editor,
            spaceId,
            crypto.randomUUID(),
            crypto.randomUUID(),
          );
          for (const foreign of [
            otherDocImage.image.id,
            theirs,
            otherPublish,
            crypto.randomUUID(),
          ]) {
            const refused = yield* expectJson(
              yield* publish(team, people.editor, spaceId, proseBody(requestId, [own, foreign])),
              400,
              InvalidWorkspaceRequest,
            );
            assert.strictEqual(refused.message, publishImageMissing.message);
          }
          assert.deepStrictEqual(team.recordedDocRooms.seeds, []);
          assert.deepStrictEqual(yield* docsInSpace(team, people.creator, spaceId), []);
          // A doc made without staging is refused too, as a create with images always is.
          yield* expectJson(
            yield* publish(team, people.editor, spaceId, proseBody(crypto.randomUUID(), [own])),
            400,
            InvalidWorkspaceRequest,
          );
          const doc = yield* published(team, people.editor, spaceId, proseBody(requestId, [own]));
          assert.strictEqual((yield* readImage(team, people.viewer, doc.id, own)).status, 200);
          assert.strictEqual(
            (yield* readImage(team, people.viewer, doc.id, otherPublish)).status,
            404,
          );
          // Another person's finished publish under the same request id is never answered.
          const refused = yield* expectJson(
            yield* publish(team, people.creator, spaceId, proseBody(requestId, [own])),
            400,
            InvalidWorkspaceRequest,
          );
          assert.strictEqual(refused.message, publishImageMissing.message);
        }),
      ),
    timeout,
  );

  it.live(
    "makes one document and one set of images from six simultaneous publishes",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          team.recordedDocRooms.keepsSeeds.current = true;
          const requestId = crypto.randomUUID();
          const slots = [crypto.randomUUID(), crypto.randomUUID()];
          const ids = yield* Effect.forEach(slots, (slot) =>
            staged(team, people.editor, spaceId, requestId, slot),
          );
          const docs = yield* Effect.all(
            Array.from({ length: 6 }, () =>
              Effect.gen(function* () {
                // Each try stages its images again, as the app does, then publishes.
                for (const [index, slot] of slots.entries()) {
                  const answer = yield* expectJson(
                    yield* stage(team, people.editor, spaceId, requestId, slot),
                    200,
                    SpacePublishImageResult,
                  );
                  if ("imageId" in answer) {
                    assert.strictEqual(answer.imageId, ids[index]);
                  }
                }
                return yield* published(team, people.editor, spaceId, proseBody(requestId, ids));
              }),
            ),
            { concurrency: "unbounded" },
          );
          assert.strictEqual(new Set(docs.map((doc) => doc.id)).size, 1);
          const [doc] = docs;
          for (const imageId of ids) {
            assert.strictEqual(
              (yield* readImage(team, people.viewer, doc?.id ?? "", imageId)).status,
              200,
            );
          }
          assert.strictEqual(yield* storageOf(team), 66);
          assert.deepStrictEqual(yield* removingIds(team), []);
        }),
      ),
    timeout,
  );

  it.live(
    "answers the finished document when a simultaneous publish takes the images first",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          team.recordedDocRooms.keepsSeeds.current = true;
          const requestId = crypto.randomUUID();
          const imageId = yield* staged(
            team,
            people.editor,
            spaceId,
            requestId,
            crypto.randomUUID(),
          );
          const body = proseBody(requestId, [imageId]);
          const first = yield* Deferred.make<string>();
          const second = yield* publishWith(
            team,
            people.editor,
            spaceId,
            body,
            roomsSharing(team, {}),
            published(team, people.editor, spaceId, body).pipe(
              Effect.flatMap((doc) => Deferred.succeed(first, doc.id)),
              Effect.orDie,
            ),
          );
          assert.strictEqual(second.id, yield* Deferred.await(first));
          assert.deepStrictEqual(yield* docsInSpace(team, people.creator, spaceId), [second.id]);
          assert.strictEqual(
            (yield* readImage(team, people.viewer, second.id, imageId)).status,
            200,
          );
          assert.deepStrictEqual(yield* removingIds(team), []);
          assert.deepStrictEqual(team.recordedDocRooms.deleted, []);
        }),
      ),
    timeout,
  );

  it.live(
    "asks for a retry when a simultaneous publish is dropped with the images",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          team.recordedDocRooms.keepsSeeds.current = true;
          const requestId = crypto.randomUUID();
          const slot = crypto.randomUUID();
          const imageId = yield* staged(team, people.editor, spaceId, requestId, slot);
          const body = proseBody(requestId, [imageId]);
          const refused = yield* publishWith(
            team,
            people.editor,
            spaceId,
            body,
            roomsSharing(team, {}),
            publishWith(
              team,
              people.editor,
              spaceId,
              body,
              roomsSharing(team, { seedSnapshot: () => Effect.fail("down") }),
            ).pipe(Effect.flip, Effect.orDie),
          ).pipe(Effect.flip);
          assert.strictEqual(refused, publishDropped);
          assert.deepStrictEqual(yield* docsInSpace(team, people.creator, spaceId), []);

          const again = yield* staged(team, people.editor, spaceId, requestId, slot);
          const doc = yield* published(team, people.editor, spaceId, proseBody(requestId, [again]));
          assert.deepStrictEqual(yield* docsInSpace(team, people.creator, spaceId), [doc.id]);
        }),
      ),
    timeout,
  );

  it.live(
    "a failed publish leaves no doc and lets its images go; a retry stages them afresh",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          team.recordedDocRooms.keepsSeeds.current = true;
          const requestId = crypto.randomUUID();
          const slot = crypto.randomUUID();
          const first = yield* staged(team, people.editor, spaceId, requestId, slot);
          const failed = yield* publishWith(
            team,
            people.editor,
            spaceId,
            proseBody(requestId, [first]),
            roomsSharing(team, { seedSnapshot: () => Effect.fail("down") }),
          ).pipe(Effect.flip);
          assert.instanceOf(failed, WorkspacesUnavailable);
          assert.deepStrictEqual(yield* docsInSpace(team, people.creator, spaceId), []);
          assert.deepStrictEqual(yield* removingIds(team), [first]);
          assert.strictEqual(yield* storageOf(team), 0);

          const second = yield* staged(team, people.editor, spaceId, requestId, slot);
          assert.notStrictEqual(second, first);
          const doc = yield* published(
            team,
            people.editor,
            spaceId,
            proseBody(requestId, [second]),
          );
          assert.strictEqual((yield* readImage(team, people.viewer, doc.id, second)).status, 200);
          assert.strictEqual((yield* readImage(team, people.viewer, doc.id, first)).status, 404);
          assert.strictEqual(yield* storageOf(team), 33);
        }),
      ),
    timeout,
  );

  it.live(
    "a retry after stopping between seeding and finishing reuses the staged images",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          team.recordedDocRooms.keepsSeeds.current = true;
          const requestId = crypto.randomUUID();
          const slot = crypto.randomUUID();
          const imageId = yield* staged(team, people.editor, spaceId, requestId, slot);
          const seeded = yield* Deferred.make<string>();
          const stopped = yield* Effect.forkChild(
            publishWith(
              team,
              people.editor,
              spaceId,
              proseBody(requestId, [imageId]),
              roomsSharing(team, {
                seedSnapshot: (input) =>
                  Effect.sync(() => storeSeed(team, input)).pipe(
                    Effect.andThen(Deferred.succeed(seeded, input.docId)),
                    Effect.andThen(Effect.never),
                  ),
              }),
            ),
          );
          const docId = yield* Deferred.await(seeded);
          yield* Fiber.interrupt(stopped);
          assert.deepStrictEqual(yield* docsInSpace(team, people.creator, spaceId), []);

          assert.strictEqual(yield* staged(team, people.editor, spaceId, requestId, slot), imageId);
          const doc = yield* published(
            team,
            people.editor,
            spaceId,
            proseBody(requestId, [imageId]),
          );
          assert.strictEqual(doc.id, docId);
          assert.strictEqual((yield* readImage(team, people.viewer, doc.id, imageId)).status, 200);
          assert.strictEqual(yield* storageOf(team), 33);
        }),
      ),
    timeout,
  );

  it.live(
    "lets a publisher's staged images go when they are removed from the Space mid-publish",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          team.recordedDocRooms.keepsSeeds.current = true;
          const requestId = crypto.randomUUID();
          const imageId = yield* staged(
            team,
            people.editor,
            spaceId,
            requestId,
            crypto.randomUUID(),
          );
          const gone = yield* publishWith(
            team,
            people.editor,
            spaceId,
            proseBody(requestId, [imageId]),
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
          assert.deepStrictEqual(yield* removingIds(team), [imageId]);
          assert.strictEqual(yield* storageOf(team), 0);
        }),
      ),
    timeout,
  );

  it.live(
    "the hourly sweeps drop an abandoned publish and delete its staged images' bytes",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const requestId = crypto.randomUUID();
          const imageId = yield* staged(
            team,
            people.editor,
            spaceId,
            requestId,
            crypto.randomUUID(),
          );
          const key = docImageStoreKey(team.workspaceId, imageId);
          assert.isTrue(team.memoryFiles.objects.has(key));
          const docId = yield* pendingDocIdOf(team, people.editor, spaceId, requestId);
          yield* onDatabase(
            team.database,
            ageSpacePublishesForTests({ docIds: [docId], hoursAgo: 48 }),
          ).pipe(Effect.orDie);
          const spaces = Spaces.fromDatabase(team.database, { sweepOnly: [team.workspaceId] });
          yield* abandonedPublishesSweep(spaces, makeSweepBudget(10)).pipe(
            Effect.provideService(DocRooms, team.recordedDocRooms.docRooms),
          );
          assert.deepStrictEqual(team.recordedDocRooms.deleted, [docId]);
          assert.deepStrictEqual(yield* removingIds(team), [imageId]);
          assert.strictEqual(yield* storageOf(team), 0);

          yield* onDatabase(
            team.database,
            ageDocImagesForTests({
              imageIds: [imageId],
              removingMinutesAgo: docImageRemovalGraceMinutes + 1,
            }),
          ).pipe(Effect.orDie);
          yield* DocMedia.fromDatabase(team.database, team.memoryFiles.store, {
            sweepOnly: [team.workspaceId],
          }).sweep(makeSweepBudget(10));
          assert.isFalse(team.memoryFiles.objects.has(key));
          assert.deepStrictEqual(yield* removingIds(team), []);
        }),
      ),
    timeout,
  );

  it.live(
    "a refused image drops its whole unfinished publish and frees the pool at once",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          // Bytes that are not a picture.
          const notAPicture = crypto.randomUUID();
          const first = yield* staged(team, people.editor, spaceId, notAPicture, uuid());
          assert.strictEqual(yield* storageOf(team), 33);
          yield* expectJson(
            yield* stage(team, people.editor, spaceId, notAPicture, uuid(), new Uint8Array([1, 2])),
            400,
            InvalidWorkspaceRequest,
          );
          assert.deepStrictEqual(yield* removingIds(team), [first]);
          assert.strictEqual(yield* storageOf(team), 0);

          // The pool full.
          const full = crypto.randomUUID();
          const second = yield* staged(team, people.editor, spaceId, full, uuid());
          yield* onDatabase(
            team.database,
            setWorkspaceStorageForTests(team.workspaceId, storagePoolMinimumBytes * 10),
          ).pipe(Effect.orDie);
          yield* expectJson(
            yield* stage(team, people.editor, spaceId, full, uuid()),
            409,
            StoragePoolFull,
          );
          assert.sameMembers([...(yield* removingIds(team))], [first, second]);
          yield* onDatabase(team.database, setWorkspaceStorageForTests(team.workspaceId, 0)).pipe(
            Effect.orDie,
          );

          // Too many images for one publish.
          const many = crypto.randomUUID();
          const { access } = yield* accessOf(team, people.editor, spaceId);
          yield* Effect.forEach(
            Array.from({ length: docMaxImagesPerPublish }),
            () =>
              onDatabase(
                team.database,
                stageSpacePublishImage(access, {
                  requestId: many,
                  kind: "doc",
                  slot: uuid(),
                  mimeType: "image/png",
                  size: 1,
                  width: 1,
                  height: 1,
                }),
              ).pipe(Effect.orDie),
            { discard: true },
          );
          assert.strictEqual(yield* storageOf(team), docMaxImagesPerPublish);
          yield* expectJson(
            yield* stage(team, people.editor, spaceId, many, uuid()),
            400,
            InvalidWorkspaceRequest,
          );
          assert.strictEqual(yield* storageOf(team), 0);
          assert.deepStrictEqual(team.recordedDocRooms.seeds, []);
        }),
      ),
    timeout * 2,
  );

  it.live(
    "a staging whose bytes fail to store drops its publish; abandoned rooms are wiped first",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const old = crypto.randomUUID();
          const oldImage = yield* staged(team, people.editor, spaceId, old, uuid());
          const oldDocId = yield* pendingDocIdOf(team, people.editor, spaceId, old);
          yield* onDatabase(
            team.database,
            ageSpacePublishesForTests({ docIds: [oldDocId], hoursAgo: 48 }),
          ).pipe(Effect.orDie);

          const requestId = crypto.randomUUID();
          team.memoryFiles.failNext("put");
          yield* expectJson(
            yield* stage(team, people.editor, spaceId, requestId, uuid()),
            503,
            WorkspacesUnavailable,
          );
          // The abandoned publish was dropped and its room wiped before the store failed.
          assert.include(team.recordedDocRooms.deleted, oldDocId);
          assert.include([...(yield* removingIds(team))], oldImage);
          assert.strictEqual(yield* storageOf(team), 0);

          // The failed publish is gone too: staging again starts it afresh.
          const first = yield* staged(team, people.editor, spaceId, requestId, uuid());
          team.memoryFiles.failNext("put");
          yield* expectJson(
            yield* stage(team, people.editor, spaceId, requestId, uuid()),
            503,
            WorkspacesUnavailable,
          );
          assert.include([...(yield* removingIds(team))], first);
          assert.strictEqual(yield* storageOf(team), 0);
        }),
      ),
    timeout,
  );

  it.live(
    "a slow try of a slot that a retry replaced never drops the publish the retry staged",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          team.recordedDocRooms.keepsSeeds.current = true;
          const requestId = crypto.randomUUID();
          const slot = uuid();
          const reachedPut = yield* Deferred.make<void>();
          const resumePut = yield* Deferred.make<void>();
          team.memoryFiles.holdNextPut(
            Deferred.succeed(reachedPut, undefined).pipe(Effect.andThen(Deferred.await(resumePut))),
          );
          const slow = yield* Effect.forkChild(
            stage(team, people.editor, spaceId, requestId, slot),
          );
          yield* Deferred.await(reachedPut);

          // The retry lets the slow try's row go and stores the slot afresh.
          const imageId = yield* staged(team, people.editor, spaceId, requestId, slot);
          yield* Deferred.succeed(resumePut, undefined);
          // The slow try's bytes land after its row was let go: a 503, the publish kept.
          yield* expectJson(yield* Fiber.join(slow), 503, WorkspacesUnavailable);
          assert.deepStrictEqual(team.recordedDocRooms.deleted, []);
          assert.notInclude([...(yield* removingIds(team))], imageId);
          assert.strictEqual(yield* storageOf(team), 33);
          // A retry of the slow try finds the retry's image.
          assert.strictEqual(yield* staged(team, people.editor, spaceId, requestId, slot), imageId);

          const doc = yield* published(
            team,
            people.editor,
            spaceId,
            proseBody(requestId, [imageId]),
          );
          assert.strictEqual((yield* readImage(team, people.viewer, doc.id, imageId)).status, 200);
          assert.strictEqual(yield* storageOf(team), 33);
        }),
      ),
    timeout,
  );

  it.live(
    "DELETE drops the caller's own unfinished publish, never a finished one or another's",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          team.recordedDocRooms.keepsSeeds.current = true;
          const requestId = crypto.randomUUID();
          const imageId = yield* staged(team, people.editor, spaceId, requestId, uuid());
          const docId = yield* pendingDocIdOf(team, people.editor, spaceId, requestId);

          // Another person's DELETE of the same request id reaches nothing of theirs.
          assert.strictEqual(
            (yield* dropRequest(team, people.creator, spaceId, requestId)).status,
            204,
          );
          assert.strictEqual(yield* storageOf(team), 33);
          // Outside the Space, or without the JSON content type, nothing happens.
          yield* expectJson(
            yield* dropRequest(team, people.outsider, spaceId, requestId),
            404,
            SpaceNotFound,
          );
          assert.notStrictEqual(
            (yield* dropRequest(team, people.editor, spaceId, requestId, "text/plain")).status,
            204,
          );
          yield* expectJson(
            yield* dropRequest(team, people.editor, spaceId, "not-a-uuid"),
            400,
            InvalidWorkspaceRequest,
          );
          assert.strictEqual(yield* storageOf(team), 33);

          assert.strictEqual(
            (yield* dropRequest(team, people.editor, spaceId, requestId)).status,
            204,
          );
          assert.deepStrictEqual(yield* removingIds(team), [imageId]);
          assert.strictEqual(yield* storageOf(team), 0);
          assert.deepStrictEqual(team.recordedDocRooms.deleted, [docId]);
          // Again: nothing left, still 204.
          assert.strictEqual(
            (yield* dropRequest(team, people.editor, spaceId, requestId)).status,
            204,
          );

          // A finished publish stays, its images and room too.
          const done = crypto.randomUUID();
          const kept = yield* staged(team, people.editor, spaceId, done, uuid());
          const doc = yield* published(team, people.editor, spaceId, proseBody(done, [kept]));
          assert.strictEqual((yield* dropRequest(team, people.editor, spaceId, done)).status, 204);
          assert.strictEqual((yield* readImage(team, people.viewer, doc.id, kept)).status, 200);
          assert.notInclude(team.recordedDocRooms.deleted, doc.id);
          assert.deepStrictEqual(yield* docsInSpace(team, people.viewer, spaceId), [doc.id]);
          assert.strictEqual(yield* storageOf(team), 33);
        }),
      ),
    timeout,
  );
});

const uuid = () => crypto.randomUUID();

const dropRequest = (
  team: Team,
  session: TestSession,
  spaceId: string,
  requestId: string,
  contentType = "application/json",
) =>
  team.fetch(spacePublishRequestPath(team.workspaceId, spaceId, requestId), {
    method: "DELETE",
    headers: { ...bearer(session.token), "content-type": contentType },
  });

const accessOf = (team: Team, session: TestSession, spaceId: string) =>
  onDatabase(
    team.database,
    findSpaceAccessForUser({ workspaceId: team.workspaceId, userId: session.user.id, spaceId }),
  ).pipe(Effect.orDie);

/** A deck showing `background` behind its first slide and `picture` on it, with a planted comment anchor. */
const deckWith = (background: string, picture: string) => {
  const deck: StudioSlidesDeck = {
    schemaVersion: 2,
    width: 1280,
    height: 720,
    theme: defaultStudioSlideTheme,
    slides: [
      {
        id: "slide-1",
        title: "Competitor pricing",
        notes: "Northbeam doesn't publish prices.",
        background: { assetId: background },
        elements: [
          {
            id: "title",
            kind: "text",
            x: 96,
            y: 40,
            width: 1088,
            height: 100,
            paragraphs: [{ runs: [{ text: "Quokkaplan pricing tiers" }] }],
          },
          { id: "photo", kind: "image", x: 40, y: 200, width: 320, height: 200, assetId: picture },
        ],
      },
    ],
  };
  const ydoc = new Y.Doc();
  try {
    writeDeckToYDoc(ydoc, deck);
    // A Studio seed never holds one; a copy leaves any out all the same.
    applyDeckCommentAnchorToYDoc(ydoc, { slideId: "slide-1", elementId: "title" }, uuid());
    assert.strictEqual(ydoc.getMap(deckRootNames.commentAnchors).size, 1);
    return Y.encodeStateAsUpdate(ydoc);
  } finally {
    ydoc.destroy();
  }
};

const deckBody = (requestId: string, background: string, picture: string) =>
  ({
    requestId,
    kind: "slides",
    title: "Leadership deck",
    seed: { snapshot: Base64.encode(deckWith(background, picture)) },
  }) satisfies PublishToSpaceRequest;

/** Stages a deck's picture and answers its id, or its slot's once the publish finished, as the app sends. */
const stagedForDeck = (
  team: Team,
  session: TestSession,
  spaceId: string,
  requestId: string,
  slotId: string,
) =>
  Effect.gen(function* () {
    const answer = yield* expectJson(
      yield* team.fetch(
        spacePublishImagePath(team.workspaceId, spaceId, requestId, slotId, "slides"),
        {
          method: "POST",
          headers: { ...bearer(session.token), "content-type": "application/octet-stream" },
          body: png(),
        },
      ),
      200,
      SpacePublishImageResult,
    );
    return "imageId" in answer ? answer.imageId : slotId;
  });

const readDeckImage = (team: Team, session: TestSession, docId: string, imageId: string) =>
  team.fetch(withAllKinds(docImagePath(team.workspaceId, docId, imageId)), {
    headers: bearer(session.token),
  });

const searchDecks = (team: Team, session: TestSession, q: string) =>
  Effect.flatMap(
    get(
      team,
      session,
      workspaceSearchPath(team.workspaceId, { q, tab: "docs", kinds: ["slides"] }),
    ),
    (answer) =>
      Effect.map(expectJson(answer, 200, SearchResults), (results) =>
        results.hits.flatMap((hit) => (Predicate.isTagged(hit, "SearchDocHit") ? [hit.docId] : [])),
      ),
  );

describe("publishing a deck with pictures into a Space", () => {
  it.live(
    "stays at the deck's first format, without comment anchors, readable and found by search at once",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          team.recordedDocRooms.keepsSeeds.current = true;
          const requestId = uuid();
          const background = yield* stagedForDeck(team, people.editor, spaceId, requestId, uuid());
          const picture = yield* stagedForDeck(team, people.editor, spaceId, requestId, uuid());
          const unused = yield* stagedForDeck(team, people.editor, spaceId, requestId, uuid());

          const doc = yield* published(
            team,
            people.editor,
            spaceId,
            deckBody(requestId, background, picture),
          );
          assert.strictEqual(doc.kind, "slides");
          assert.strictEqual(doc.formatVersion, docStartFormatVersion);
          // Not newer than a deck build knows, so it opens for editing.
          assert.isAtMost(doc.formatVersion, newestDocFormatVersionOf("slides"));

          // The room took the deck without its comment anchor, naming both pictures.
          const [seed] = team.recordedDocRooms.seeds;
          assert.strictEqual(seed?.kind, "slides");
          assert.strictEqual(seed?.formatVersion, docStartFormatVersion);
          const room = new Y.Doc();
          Y.applyUpdate(room, seed?.update ?? new Uint8Array());
          assert.strictEqual(room.getMap(deckRootNames.commentAnchors).size, 0);
          room.destroy();
          assert.deepStrictEqual(
            collectDeckImageIdsFromYjsUpdate(seed?.update ?? new Uint8Array()),
            [background, picture],
          );

          for (const imageId of [background, picture]) {
            assert.strictEqual(
              (yield* readDeckImage(team, people.viewer, doc.id, imageId)).status,
              200,
            );
          }
          assert.strictEqual(
            (yield* readDeckImage(team, people.viewer, doc.id, unused)).status,
            404,
          );
          assert.deepStrictEqual(yield* removingIds(team), [unused]);
          assert.deepStrictEqual(yield* searchDecks(team, people.viewer, "quokkaplan"), [doc.id]);

          const details = yield* expectJson(
            yield* get(team, people.viewer, withAllKinds(docPath(team.workspaceId, doc.id))),
            200,
            DocDetails,
          );
          assert.strictEqual(details.formatVersion, docStartFormatVersion);
          yield* team.fetch(withAllKinds(docLiveSocketPath(team.workspaceId, doc.id)), {
            headers: { ...bearer(people.viewer.token), upgrade: "websocket" },
          });
          const request = decodeDocConnectRequest(
            team.recordedDocRooms.connects[0]?.headers[docConnectionHeader] ?? "",
          );
          assert.isTrue(Option.isSome(request) && request.value.kind === "slides");
        }),
      ),
    timeout,
  );

  it.live(
    "makes one deck from six simultaneous publishes with one request id",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          team.recordedDocRooms.keepsSeeds.current = true;
          const requestId = uuid();
          const slots = [uuid(), uuid()];
          // Stored first: of tries storing one slot at once, only the newest is kept.
          yield* Effect.forEach(slots, (slot) =>
            stagedForDeck(team, people.editor, spaceId, requestId, slot),
          );
          const docs = yield* Effect.all(
            Array.from({ length: 6 }, () =>
              Effect.gen(function* () {
                const [background, picture] = yield* Effect.forEach(slots, (slot) =>
                  stagedForDeck(team, people.editor, spaceId, requestId, slot),
                );
                return yield* published(
                  team,
                  people.editor,
                  spaceId,
                  deckBody(requestId, background ?? "", picture ?? ""),
                );
              }),
            ),
            { concurrency: "unbounded" },
          );
          assert.strictEqual(new Set(docs.map((doc) => doc.id)).size, 1);
          assert.deepStrictEqual(yield* docsInSpace(team, people.creator, spaceId), [docs[0]?.id]);
          assert.strictEqual(yield* storageOf(team), 66);
          assert.deepStrictEqual(yield* removingIds(team), []);
        }),
      ),
    timeout,
  );

  it.live(
    "converges on one deck when stopped after staging or after seeding, and Try again finishes it",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          team.recordedDocRooms.keepsSeeds.current = true;
          // Stopped after staging, before the seed was sent.
          const requestId = uuid();
          const slots = [uuid(), uuid()];
          const stageAll = Effect.forEach(slots, (slot) =>
            stagedForDeck(team, people.editor, spaceId, requestId, slot),
          );
          const [background, picture] = yield* stageAll;
          assert.deepStrictEqual(yield* docsInSpace(team, people.creator, spaceId), []);

          // Then stopped after the room took the seed.
          const body = deckBody(requestId, background ?? "", picture ?? "");
          const seeded = yield* Deferred.make<string>();
          const stopped = yield* Effect.forkChild(
            publishWith(
              team,
              people.editor,
              spaceId,
              body,
              roomsSharing(team, {
                seedSnapshot: (input) =>
                  Effect.sync(() => storeSeed(team, input)).pipe(
                    Effect.andThen(Deferred.succeed(seeded, input.docId)),
                    Effect.andThen(Effect.never),
                  ),
              }),
            ),
          );
          const docId = yield* Deferred.await(seeded);
          yield* Fiber.interrupt(stopped);
          assert.deepStrictEqual(yield* docsInSpace(team, people.creator, spaceId), []);

          // Try again stages the same slots (the same images) and sends the same seed.
          assert.deepStrictEqual(yield* stageAll, [background, picture]);
          const doc = yield* published(team, people.editor, spaceId, body);
          assert.strictEqual(doc.id, docId);
          assert.strictEqual(doc.formatVersion, docStartFormatVersion);
          assert.deepStrictEqual(yield* docsInSpace(team, people.creator, spaceId), [docId]);
          assert.deepStrictEqual(team.recordedDocRooms.deleted, []);
          assert.strictEqual(yield* storageOf(team), 66);
        }),
      ),
    timeout,
  );

  it.live(
    "is refused when the publisher's role is taken away mid-publish, leaving nothing and no pictures",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          team.recordedDocRooms.keepsSeeds.current = true;
          const requestId = uuid();
          const background = yield* stagedForDeck(team, people.editor, spaceId, requestId, uuid());
          const picture = yield* stagedForDeck(team, people.editor, spaceId, requestId, uuid());
          const refused = yield* publishWith(
            team,
            people.editor,
            spaceId,
            deckBody(requestId, background, picture),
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
          assert.sameMembers(yield* removingIds(team), [background, picture]);
          assert.strictEqual(yield* storageOf(team), 0);
          const [wiped] = team.recordedDocRooms.deleted;
          assert.isFalse(team.recordedDocRooms.snapshots.has(wiped ?? ""));
        }),
      ),
    timeout,
  );

  it.live(
    "a failed or cancelled deck publish leaves nothing and lets its pictures go",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          team.recordedDocRooms.keepsSeeds.current = true;
          const failedRequest = uuid();
          const failedPicture = yield* stagedForDeck(
            team,
            people.editor,
            spaceId,
            failedRequest,
            uuid(),
          );
          const failed = yield* publishWith(
            team,
            people.editor,
            spaceId,
            deckBody(failedRequest, failedPicture, failedPicture),
            roomsSharing(team, { seedSnapshot: () => Effect.fail("down") }),
          ).pipe(Effect.flip);
          assert.instanceOf(failed, WorkspacesUnavailable);

          // Cancelled after staging: the app drops the publish.
          const cancelledRequest = uuid();
          const cancelledPicture = yield* stagedForDeck(
            team,
            people.editor,
            spaceId,
            cancelledRequest,
            uuid(),
          );
          assert.strictEqual(
            (yield* dropRequest(team, people.editor, spaceId, cancelledRequest)).status,
            204,
          );

          assert.deepStrictEqual(yield* docsInSpace(team, people.creator, spaceId), []);
          assert.sameMembers(yield* removingIds(team), [failedPicture, cancelledPicture]);
          assert.strictEqual(yield* storageOf(team), 0);
        }),
      ),
    timeout,
  );
});
