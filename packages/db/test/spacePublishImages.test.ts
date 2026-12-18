import { assert, describe, it } from "@effect/vitest";
import { docMediaFormatVersion, docStartFormatVersion, type DocKind } from "@zeke/shared/docRules";
import { storagePoolMinimumBytes } from "@zeke/shared/storagePool";
import { sql } from "drizzle-orm";
import { Effect, Predicate, Result } from "effect";
import { Database, drizzleOf, toDatabaseError } from "../src/Database.ts";
import {
  createDoc,
  createDocImage,
  createSpace,
  deleteSpace,
  type DocBlockInput,
  dropAbandonedSpacePublishes,
  dropSpacePublish,
  dropUnfinishedSpacePublish,
  findDocAccess,
  findDocImage,
  findPublicDocImage,
  finishSpacePublish,
  listDocBlocks,
  listStagedPublishImageIds,
  markDocImageReady,
  markOrphanDocImagesRemoving,
  markStagedPublishImageReady,
  markStagedPublishImagesRemoving,
  removeSpaceMember,
  searchWorkspace,
  setDocPublicLink,
  setSpaceMember,
  type SpaceAccess,
  stageSpacePublishImage,
  startSpacePublish,
  sweepAbandonedSpacePublishes,
} from "../src/index.ts";
import { setWorkspaceStorageForTests, workspaceStorageForTests } from "../src/testing.ts";
import { makeSpaceTeam } from "./spaceFixtures.ts";
import { atLocalDatabase, timeout } from "./testDatabase.ts";

/**
 * Images staged for a Space publish (`spacePublishImages.ts`) against the
 * real local Postgres: only the Space's editors stage them, the pool counts
 * them, a retry of a slot finds its image, nobody reads one before the
 * publish finishes, finishing moves exactly the images the doc names, and
 * every way a publish is dropped lets its images go.
 */

const png = { mimeType: "image/png", size: 1000, width: 64, height: 48 } as const;

const blocks: ReadonlyArray<DocBlockInput> = [
  { blockId: "p1", kind: "paragraph", text: "Quarterly zebracorn photos" },
];

const finishInput = (requestId: string, docId: string, imageIds: ReadonlyArray<string>) => ({
  requestId,
  docId,
  kind: "doc" as const,
  title: "Photos",
  formatVersion: 1,
  blocks,
  editedAt: new Date(Date.now() - 1000),
  snapshot: new Uint8Array([1, 2, 3]),
  imageIds,
});

const makeTeam = Effect.gen(function* () {
  const team = yield* makeSpaceTeam("Stagers");
  const editor = yield* team.add("Edda");
  const second = yield* team.add("Second");
  const viewer = yield* team.add("Vic");
  const commenter = yield* team.add("Cora");
  const admin = yield* team.add("Ada", "admin");
  const { space } = yield* createSpace(yield* team.memberOf(editor), { name: "Photos" });
  const access = yield* team.spaceOf(editor, space.id);
  yield* setSpaceMember(access, { userId: second, role: "edit" });
  yield* setSpaceMember(access, { userId: viewer, role: "view" });
  yield* setSpaceMember(access, { userId: commenter, role: "comment" });
  return { ...team, editor, second, viewer, commenter, admin, spaceId: space.id, access };
});

/** Stages one image in `slot` and marks it ready, as the server does once its bytes are stored. */
const stageReady = (
  access: SpaceAccess,
  requestId: string,
  slot = crypto.randomUUID(),
  kind: DocKind = "doc",
) =>
  Effect.gen(function* () {
    const staged = yield* stageSpacePublishImage(access, {
      requestId,
      kind,
      slot,
      ...png,
    });
    assert.notStrictEqual(staged.kind, "finished");
    if (staged.kind === "finished") return yield* Effect.die(new Error("finished"));
    if (staged.kind === "store") {
      assert.strictEqual(
        yield* markStagedPublishImageReady(access, staged.docId, staged.image.id),
        1,
      );
    }
    return { docId: staged.docId, imageId: staged.image.id, slot };
  });

/** Each image row of the workspace, read past every capability. */
const rowsOf = (workspaceId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const result = yield* drizzle
      .execute<{
        id: string;
        doc_id: string | null;
        publish_doc_id: string | null;
        status: string;
      }>(
        sql`select id, doc_id, publish_doc_id, status from doc_images
          where workspace_id = ${workspaceId}::uuid order by id`,
      )
      .pipe(Effect.mapError(toDatabaseError));
    return result.rows;
  });

const statusOf = (workspaceId: string, imageId: string) =>
  Effect.map(rowsOf(workspaceId), (rows) => rows.find((row) => row.id === imageId)?.status);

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

const failureOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.result(effect), (result) =>
    Result.isFailure(result) ? result.failure : undefined,
  );

describe("images staged for a Space publish", () => {
  it.live(
    "editors only; a slot staged again answers its image; the pool counts it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const requestId = crypto.randomUUID();
          const first = yield* stageReady(team.access, requestId);
          assert.strictEqual(yield* workspaceStorageForTests(team.workspaceId), png.size);

          const again = yield* stageSpacePublishImage(team.access, {
            requestId,
            kind: "doc",
            slot: first.slot.toUpperCase(),
            ...png,
          });
          assert.strictEqual(again.kind, "stored");
          assert.strictEqual(again.kind === "stored" ? again.image.id : "", first.imageId);
          assert.strictEqual(yield* workspaceStorageForTests(team.workspaceId), png.size);
          assert.deepStrictEqual(yield* listStagedPublishImageIds(team.access, first.docId), [
            first.imageId,
          ]);
          // The same publish as `startSpacePublish` finds.
          const started = yield* startSpacePublish(team.access, { requestId, kind: "doc" });
          assert.strictEqual(started.kind === "pending" ? started.docId : "", first.docId);

          for (const userId of [team.viewer, team.commenter]) {
            const failure = yield* failureOf(
              stageSpacePublishImage(yield* team.spaceOf(userId, team.spaceId), {
                requestId: crypto.randomUUID(),
                kind: "doc",
                slot: crypto.randomUUID(),
                ...png,
              }),
            );
            assert.isTrue(Predicate.isTagged(failure, "SpaceRoleNotAllowed"));
          }
          // An admin of the workspace outside the Space has no access at all.
          assert.isTrue(
            Predicate.isTagged(
              yield* failureOf(team.spaceOf(team.admin, team.spaceId)),
              "NoSpaceAccess",
            ),
          );
          // Another kind or Space under the same request id is refused.
          assert.isTrue(
            Predicate.isTagged(
              yield* failureOf(
                stageSpacePublishImage(team.access, {
                  requestId,
                  kind: "sheets",
                  slot: crypto.randomUUID(),
                  ...png,
                }),
              ),
              "SpacePublishRequestReused",
            ),
          );
          // Bytes not of a doc's kinds or sizes are never staged.
          for (const bad of [
            { ...png, mimeType: "image/svg+xml" },
            { ...png, width: 0 },
            { ...png, slot: "not-a-uuid" },
          ]) {
            assert.isTrue(
              Predicate.isTagged(
                yield* failureOf(
                  stageSpacePublishImage(team.access, {
                    requestId,
                    kind: "doc",
                    slot: crypto.randomUUID(),
                    ...bad,
                  }),
                ),
                "DocImageNotValid",
              ),
            );
          }
          assert.strictEqual((yield* rowsOf(team.workspaceId)).length, 1);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses an image the pool cannot take, and a slot whose store failed is staged afresh",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const requestId = crypto.randomUUID();
          yield* setWorkspaceStorageForTests(team.workspaceId, storagePoolMinimumBytes * 10);
          const full = yield* failureOf(
            stageSpacePublishImage(team.access, {
              requestId,
              kind: "doc",
              slot: crypto.randomUUID(),
              ...png,
            }),
          );
          assert.isTrue(Predicate.isTagged(full, "StoragePoolFull"));
          yield* setWorkspaceStorageForTests(team.workspaceId, 0);

          const slot = crypto.randomUUID();
          const stuck = yield* stageSpacePublishImage(team.access, {
            requestId,
            kind: "doc",
            slot,
            ...png,
          });
          assert.strictEqual(stuck.kind, "store");
          if (stuck.kind !== "store") return;
          // A retry while the first row is still `storing` lets it go and stores again.
          const retry = yield* stageSpacePublishImage(team.access, {
            requestId,
            kind: "doc",
            slot,
            ...png,
          });
          assert.strictEqual(retry.kind, "store");
          if (retry.kind !== "store") return;
          assert.notStrictEqual(retry.image.id, stuck.image.id);
          assert.strictEqual(yield* statusOf(team.workspaceId, stuck.image.id), "removing");
          assert.strictEqual(
            yield* markStagedPublishImageReady(team.access, stuck.docId, stuck.image.id),
            0,
          );
          assert.strictEqual(yield* workspaceStorageForTests(team.workspaceId), png.size);
          // A failed store turns removing and frees the pool.
          assert.strictEqual(
            yield* markStagedPublishImagesRemoving(team.access, retry.docId, [retry.image.id]),
            1,
          );
          assert.strictEqual(yield* workspaceStorageForTests(team.workspaceId), 0);
          // Another editor can never mark someone's staged image.
          const theirs = yield* team.spaceOf(team.second, team.spaceId);
          const ready = yield* stageReady(team.access, requestId);
          assert.strictEqual(
            yield* markStagedPublishImagesRemoving(theirs, ready.docId, [ready.imageId]),
            0,
          );
          assert.strictEqual(yield* statusOf(team.workspaceId, ready.imageId), "ready");
        }),
      ),
    timeout,
  );

  it.live(
    "nobody reads a staged image; finishing moves only the images named and raises the format",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const requestId = crypto.randomUUID();
          const named = yield* stageReady(team.access, requestId);
          const unnamed = yield* stageReady(team.access, requestId);

          // Another doc's access, its public link, an admin's: none reach it.
          const ownerMember = yield* team.memberOf(team.owner);
          const otherDoc = yield* createDoc(ownerMember, { title: "Other" });
          const otherAccess = yield* findDocAccess(ownerMember, otherDoc.id);
          const ownImage = yield* createDocImage(otherAccess, png);
          yield* markDocImageReady(otherAccess, ownImage.image.id);
          assert.isTrue(
            Predicate.isTagged(
              yield* failureOf(findDocImage(otherAccess, named.imageId)),
              "DocImageNotFound",
            ),
          );
          const link = yield* setDocPublicLink(otherAccess, true);
          const token = link.doc.publicLink?.token ?? "";
          assert.isNotNull(yield* findPublicDocImage(token, ownImage.image.id));
          assert.isNull(yield* findPublicDocImage(token, named.imageId));
          assert.isTrue(
            Predicate.isTagged(
              yield* failureOf(findDocAccess(ownerMember, named.docId)),
              "NoDocAccess",
            ),
          );
          // The orphan sweep leaves a live publish's images alone.
          yield* markOrphanDocImagesRemoving({ limit: 10, onlyWorkspaceIds: [team.workspaceId] });
          assert.strictEqual(yield* statusOf(team.workspaceId, named.imageId), "ready");

          // An image of another doc, of another publish or person, or none: refused, nothing made.
          const theirs = yield* team.spaceOf(team.second, team.spaceId);
          const theirImage = yield* stageReady(theirs, crypto.randomUUID());
          const otherPublish = yield* stageReady(team.access, crypto.randomUUID());
          for (const foreign of [
            ownImage.image.id,
            theirImage.imageId,
            otherPublish.imageId,
            crypto.randomUUID(),
            "not-a-uuid",
          ]) {
            const failure = yield* failureOf(
              finishSpacePublish(team.access, finishInput(requestId, named.docId, [foreign])),
            );
            assert.isTrue(Predicate.isTagged(failure, "SpacePublishImageMissing"));
          }
          assert.isTrue(
            Predicate.isTagged(
              yield* failureOf(findDocAccess(ownerMember, named.docId)),
              "NoDocAccess",
            ),
          );

          const finished = yield* finishSpacePublish(
            team.access,
            finishInput(requestId, named.docId, [named.imageId, named.imageId.toUpperCase()]),
          );
          assert.strictEqual(finished.doc.id, named.docId);
          assert.strictEqual(finished.doc.formatVersion, docMediaFormatVersion);
          const rows = yield* rowsOf(team.workspaceId);
          const row = (id: string) => rows.find((candidate) => candidate.id === id);
          assert.deepStrictEqual(row(named.imageId), {
            id: named.imageId,
            doc_id: named.docId,
            publish_doc_id: null,
            status: "ready",
          });
          assert.strictEqual(row(unnamed.imageId)?.status, "removing");
          assert.strictEqual(row(theirImage.imageId)?.status, "ready");
          assert.strictEqual(row(otherPublish.imageId)?.status, "ready");
          // Readable now by everyone in the Space, viewers too.
          const viewerDoc = yield* team.docOf(team.viewer, named.docId);
          assert.strictEqual((yield* findDocImage(viewerDoc, named.imageId)).docId, named.docId);
          // A staging after the publish finished stores nothing.
          const late = yield* stageSpacePublishImage(team.access, {
            requestId,
            kind: "doc",
            slot: crypto.randomUUID(),
            ...png,
          });
          assert.strictEqual(late.kind, "finished");
          // Named, theirs, other publish, the other doc's: the unnamed one no longer counts.
          assert.strictEqual(yield* workspaceStorageForTests(team.workspaceId), png.size * 4);
        }),
      ),
    timeout,
  );

  it.live(
    "dropping a publish in any way lets its staged images go and frees the pool",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const theirs = yield* team.spaceOf(team.second, team.spaceId);

          // Dropped after a failure.
          const failedRequest = crypto.randomUUID();
          const failed = yield* stageReady(team.access, failedRequest);
          assert.strictEqual(
            yield* dropSpacePublish(team.access, { requestId: failedRequest, docId: failed.docId }),
            "dropped",
          );
          assert.strictEqual(yield* statusOf(team.workspaceId, failed.imageId), "removing");

          // Abandoned, then dropped by the publisher's next publish.
          const old = yield* stageReady(team.access, crypto.randomUUID());
          yield* abandon(old.docId);
          assert.deepStrictEqual(yield* dropAbandonedSpacePublishes(team.access), [old.docId]);
          assert.strictEqual(yield* statusOf(team.workspaceId, old.imageId), "removing");

          // Abandoned, then swept.
          const swept = yield* stageReady(theirs, crypto.randomUUID());
          yield* abandon(swept.docId);
          assert.deepStrictEqual(
            yield* sweepAbandonedSpacePublishes({ onlyWorkspaceIds: [team.workspaceId] }),
            [swept.docId],
          );
          assert.strictEqual(yield* statusOf(team.workspaceId, swept.imageId), "removing");

          // Removed from the Space.
          const removed = yield* stageReady(theirs, crypto.randomUUID());
          const removal = yield* removeSpaceMember(team.access, { userId: team.second });
          assert.deepStrictEqual(removal.droppedPublishDocIds, [removed.docId]);
          assert.strictEqual(yield* statusOf(team.workspaceId, removed.imageId), "removing");

          // The Space deleted.
          const pending = yield* stageReady(team.access, crypto.randomUUID());
          const deleted = yield* deleteSpace(team.access);
          assert.include([...deleted.droppedPublishDocIds], pending.docId);
          assert.strictEqual(yield* statusOf(team.workspaceId, pending.imageId), "removing");

          assert.strictEqual(yield* workspaceStorageForTests(team.workspaceId), 0);
          for (const row of yield* rowsOf(team.workspaceId)) {
            assert.strictEqual(row.status, "removing");
            assert.isNull(row.doc_id);
          }
        }),
      ),
    timeout,
  );
  it.live(
    "dropping an unfinished publish by its request id frees its images, never a finished one's",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const otherSpace = yield* team.spaceOf(
            team.editor,
            (yield* createSpace(yield* team.memberOf(team.editor), { name: "Other" })).space.id,
          );

          const refused = crypto.randomUUID();
          const first = yield* stageReady(team.access, refused);
          const second = yield* stageReady(team.access, refused);
          assert.strictEqual(yield* workspaceStorageForTests(team.workspaceId), png.size * 2);
          // Only in the Space the publish is in.
          assert.deepStrictEqual(yield* dropUnfinishedSpacePublish(otherSpace, refused), {
            kind: "gone",
          });
          assert.deepStrictEqual(yield* dropUnfinishedSpacePublish(team.access, refused), {
            kind: "dropped",
            docId: first.docId,
          });
          assert.strictEqual(yield* statusOf(team.workspaceId, first.imageId), "removing");
          assert.strictEqual(yield* statusOf(team.workspaceId, second.imageId), "removing");
          assert.strictEqual(yield* workspaceStorageForTests(team.workspaceId), 0);
          assert.deepStrictEqual(yield* dropUnfinishedSpacePublish(team.access, refused), {
            kind: "gone",
          });
          assert.deepStrictEqual(yield* dropUnfinishedSpacePublish(team.access, "not-a-uuid"), {
            kind: "gone",
          });

          const done = crypto.randomUUID();
          const kept = yield* stageReady(team.access, done);
          yield* finishSpacePublish(team.access, finishInput(done, kept.docId, [kept.imageId]));
          assert.deepStrictEqual(yield* dropUnfinishedSpacePublish(team.access, done), {
            kind: "finished",
          });
          assert.strictEqual(yield* statusOf(team.workspaceId, kept.imageId), "ready");
          assert.strictEqual(yield* workspaceStorageForTests(team.workspaceId), png.size);
        }),
      ),
    timeout,
  );
  it.live(
    "a deck's pictures keep it at its first format, readable and found by search at once",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const requestId = crypto.randomUUID();
          const picture = yield* stageReady(team.access, requestId, undefined, "slides");
          const slideBlocks: ReadonlyArray<DocBlockInput> = [
            { blockId: "slide-1", kind: "paragraph", text: "Competitor pricing quokkaplan" },
          ];
          const finished = yield* finishSpacePublish(team.access, {
            ...finishInput(requestId, picture.docId, [picture.imageId]),
            kind: "slides",
            title: "Leadership deck",
            blocks: slideBlocks,
          });
          // A deck's layout holds pictures at its first format: an app that
          // knows only that one still edits it.
          assert.strictEqual(finished.doc.formatVersion, docStartFormatVersion);
          assert.strictEqual(finished.doc.kind, "slides");
          const rows = yield* rowsOf(team.workspaceId);
          assert.strictEqual(rows.find((row) => row.id === picture.imageId)?.doc_id, picture.docId);
          const viewerDoc = yield* team.docOf(team.viewer, picture.docId);
          assert.deepStrictEqual(
            (yield* listDocBlocks(viewerDoc)).map((block) => block.text),
            ["Competitor pricing quokkaplan"],
          );
          const results = yield* searchWorkspace(yield* team.memberOf(team.viewer), {
            tab: "docs",
            text: "quokkaplan",
            hasFile: false,
            hasLink: false,
            fileType: "all",
            sort: "newest",
            limit: 50,
            docKinds: ["slides"],
          });
          assert.deepStrictEqual(
            results.hits.flatMap((hit) => (hit.kind === "doc" ? [hit.docId] : [])),
            [picture.docId],
          );

          // A prose doc's images still raise it to the media format.
          const docRequest = crypto.randomUUID();
          const image = yield* stageReady(team.access, docRequest);
          const doc = yield* finishSpacePublish(
            team.access,
            finishInput(docRequest, image.docId, [image.imageId]),
          );
          assert.strictEqual(doc.doc.formatVersion, docMediaFormatVersion);
        }),
      ),
    timeout,
  );
});
