import { assert, describe, it } from "@effect/vitest";
import { docImageMaxBytes } from "@zeke/shared/docImageRules";
import { docMediaFormatVersion } from "@zeke/shared/docRules";
import { storagePoolMinimumBytes } from "@zeke/shared/storagePool";
import { sql } from "drizzle-orm";
import { Effect, Predicate, Result } from "effect";
import { Database, drizzleOf, toDatabaseError } from "../src/Database.ts";
import {
  cloneDocImagesForCopy,
  createDoc,
  createDocImage,
  createWorkspace,
  deleteDoc,
  deleteRemovedDocImages,
  deleteWorkspace,
  type DocAccess,
  DocImageNotFound,
  DocImageNotValid,
  DocRoleNotAllowed,
  findDocAccess,
  findDocImage,
  findPublicDocImage,
  findWorkspaceMember,
  docImageRemovalGraceMinutes,
  docImageStoringMinutes,
  listRemovingDocImages,
  markDocImageReady,
  markDocImagesReady,
  markDocImagesRemoving,
  markOrphanDocImagesRemoving,
  markStaleStoringDocImagesRemoving,
  NoDocAccess,
  setDocPublicLink,
  setWorkspacePublicDocLinks,
  shareDoc,
} from "../src/index.ts";
import {
  addWorkspaceMemberForTests,
  ageDocImagesForTests,
  setWorkspaceStorageForTests,
  workspaceStorageForTests,
} from "../src/testing.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

/**
 * Doc images against the real local Postgres (`docImages.ts`): who may add
 * and read them, that each read stays inside its doc and workspace, the
 * storage pool's count and refusal, the doc's stored format, deleting the
 * doc or the workspace, the sweep's steps, a version copy's clones, and
 * the public link's reads.
 */

const makeTeam = (name = "Fernhill") =>
  Effect.gen(function* () {
    const founder = yield* insertUser(`${name} founder`);
    const workspace = yield* createWorkspace({ name, userId: founder });
    const add = (userName: string) =>
      Effect.gen(function* () {
        const userId = yield* insertUser(userName);
        yield* addWorkspaceMemberForTests({ workspaceId: workspace.id, userId, role: "member" });
        return userId;
      });
    const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
    const docOf = (userId: string, docId: string) =>
      Effect.flatMap(memberOf(userId), (member) => findDocAccess(member, docId));
    const owned = (userId: string, title = "Field notes") =>
      Effect.gen(function* () {
        const doc = yield* createDoc(yield* memberOf(userId), { title });
        return yield* docOf(userId, doc.id);
      });
    return { workspace, founder, add, memberOf, docOf, owned };
  });

const png = { mimeType: "image/png", size: 1000, width: 640, height: 480 } as const;

const user = (userId: string) => ({ kind: "user", userId }) as const;

/** An image added and marked ready, as the server does once its bytes are stored. */
const addReady = (access: DocAccess, input: Parameters<typeof createDocImage>[1]) =>
  Effect.tap(createDocImage(access, input), (created) =>
    markDocImageReady(access, created.image.id),
  );

/** The rows `removing`, past no grace: what the sweep takes once the grace has passed. */
const removingNow = (workspaceId: string, limit = 10) =>
  listRemovingDocImages({ limit, onlyWorkspaceIds: [workspaceId], graceMinutes: 0 });

/** The image rows of `workspaceId`, read past every capability. */
const imageRowsOf = (workspaceId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const result = yield* drizzle
      .execute<{
        id: string;
        doc_id: string | null;
        status: string;
        removing_at: Date | null;
        r2_key: string;
      }>(
        sql`select id, doc_id, status, removing_at, r2_key from doc_images
          where workspace_id = ${workspaceId}::uuid order by created_at, id`,
      )
      .pipe(Effect.mapError(toDatabaseError));
    return result.rows;
  });

const formatOf = (docId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const result = yield* drizzle
      .execute<{ format_version: number }>(
        sql`select format_version from docs where id = ${docId}::uuid`,
      )
      .pipe(Effect.mapError(toDatabaseError));
    return result.rows[0]?.format_version;
  });

const failureOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.result(effect), (result) =>
    Result.isFailure(result) ? result.failure : undefined,
  );

describe("doc images", () => {
  it.live(
    "lets the owner and editors add images, raising the doc's format once, and anyone with the doc read them",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          const maya = yield* team.add("Maya");
          const eli = yield* team.add("Eli");
          const cora = yield* team.add("Cora");
          const vic = yield* team.add("Vic");
          const owner = yield* team.owned(maya);
          yield* shareDoc(owner, { target: user(eli), role: "edit" });
          yield* shareDoc(owner, { target: user(cora), role: "comment" });
          yield* shareDoc(owner, { target: user(vic), role: "view" });
          const editor = yield* team.docOf(eli, owner.docId);

          const first = yield* addReady(owner, png);
          assert.strictEqual(first.formatVersion, docMediaFormatVersion);
          assert.isTrue(first.formatVersionUpgraded);
          assert.strictEqual(first.image.docId, owner.docId);
          assert.strictEqual(first.image.workspaceId, team.workspace.id);
          assert.strictEqual(
            first.image.r2Key,
            `doc-images/${team.workspace.id}/${first.image.id}`,
          );
          assert.strictEqual(yield* formatOf(owner.docId), docMediaFormatVersion);

          // The editor's access was read before the format rose: the lock reads it again.
          const second = yield* addReady(editor, { ...png, mimeType: "image/webp" });
          assert.isFalse(second.formatVersionUpgraded);
          assert.strictEqual(second.formatVersion, docMediaFormatVersion);

          for (const reader of [cora, vic, maya]) {
            const access = yield* team.docOf(reader, owner.docId);
            const found = yield* findDocImage(access, first.image.id);
            assert.deepStrictEqual(found, first.image);
          }

          for (const refused of [cora, vic]) {
            const access = yield* team.docOf(refused, owner.docId);
            const failure = yield* failureOf(createDocImage(access, png));
            assert.instanceOf(failure, DocRoleNotAllowed);
          }
          assert.lengthOf(yield* imageRowsOf(team.workspace.id), 2);
        }),
      ),
    timeout,
  );

  it.live("refuses a kind, a size or sides a doc does not take", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam();
        const doc = yield* team.owned(team.founder);
        for (const input of [
          { ...png, mimeType: "image/svg+xml" },
          { ...png, mimeType: "text/html" },
          { ...png, size: 0 },
          { ...png, size: docImageMaxBytes + 1 },
          { ...png, width: 0 },
          { ...png, width: 10_000, height: 5_001 },
        ]) {
          const failure = yield* failureOf(createDocImage(doc, input));
          assert.instanceOf(failure, DocImageNotValid);
        }
        assert.lengthOf(yield* imageRowsOf(team.workspace.id), 0);
        assert.strictEqual(yield* formatOf(doc.docId), 1);
      }),
    ),
  );

  it.live("keeps every read inside its doc and workspace", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam();
        const other = yield* makeTeam("Kestrel");
        const doc = yield* team.owned(team.founder);
        const sibling = yield* team.owned(team.founder, "Sibling");
        const foreign = yield* other.owned(other.founder);
        const { image } = yield* addReady(doc, png);
        const { image: foreignImage } = yield* addReady(foreign, png);

        for (const [access, imageId] of [
          [sibling, image.id],
          [foreign, image.id],
          [doc, foreignImage.id],
          [doc, "not-a-uuid"],
          [doc, crypto.randomUUID()],
        ] as const) {
          const failure = yield* failureOf(findDocImage(access, imageId));
          assert.instanceOf(failure, DocImageNotFound);
        }
        yield* markDocImagesRemoving(doc, [image.id]);
        assert.instanceOf(yield* failureOf(findDocImage(doc, image.id)), DocImageNotFound);
      }),
    ),
  );

  it.live("counts images toward the workspace's pool, and refuses one it cannot take", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam();
        const doc = yield* team.owned(team.founder);
        yield* setWorkspaceStorageForTests(team.workspace.id, 500);
        const { image } = yield* addReady(doc, png);
        assert.strictEqual(yield* workspaceStorageForTests(team.workspace.id), 1500);

        yield* setWorkspaceStorageForTests(team.workspace.id, storagePoolMinimumBytes - 999);
        const failure = yield* failureOf(createDocImage(doc, png));
        assert.isTrue(Predicate.isTagged(failure, "StoragePoolFull"));
        assert.lengthOf(yield* imageRowsOf(team.workspace.id), 1);

        yield* setWorkspaceStorageForTests(team.workspace.id, 1000);
        // Marking it removing takes its size away; deleting the row then changes nothing.
        assert.strictEqual(yield* markDocImagesRemoving(doc, [image.id, image.id]), 1);
        assert.strictEqual(yield* workspaceStorageForTests(team.workspace.id), 0);
        assert.strictEqual(yield* deleteRemovedDocImages([image.id]), 1);
        assert.strictEqual(yield* workspaceStorageForTests(team.workspace.id), 0);
      }),
    ),
  );

  it.live(
    "marks a deleted doc's images removing, keeps their rows for the sweep, and frees their space",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          const doc = yield* team.owned(team.founder);
          const kept = yield* team.owned(team.founder, "Kept");
          const { image: one } = yield* addReady(doc, png);
          const { image: two } = yield* addReady(doc, { ...png, size: 2000 });
          const { image: other } = yield* addReady(kept, { ...png, size: 30 });
          assert.strictEqual(yield* workspaceStorageForTests(team.workspace.id), 3030);

          yield* deleteDoc(yield* team.memberOf(team.founder), doc.docId);
          const rows = yield* imageRowsOf(team.workspace.id);
          const byId = new Map(rows.map((row) => [row.id, row]));
          for (const id of [one.id, two.id]) {
            assert.strictEqual(byId.get(id)?.status, "removing");
            assert.isNull(byId.get(id)?.doc_id ?? null);
            assert.isNotNull(byId.get(id)?.removing_at ?? null);
          }
          assert.strictEqual(byId.get(other.id)?.status, "ready");
          assert.strictEqual(yield* workspaceStorageForTests(team.workspace.id), 30);

          const removing = yield* removingNow(team.workspace.id);
          assert.sameMembers(
            removing.map((row) => row.imageId),
            [one.id, two.id],
          );
          assert.deepInclude(removing, {
            imageId: one.id,
            workspaceId: team.workspace.id,
            r2Key: one.r2Key,
          });
          assert.lengthOf(yield* removingNow(team.workspace.id, 1), 1);
          assert.lengthOf(
            yield* listRemovingDocImages({ limit: 10, onlyWorkspaceIds: [], graceMinutes: 0 }),
            0,
          );
          // A ready row is never deleted.
          assert.strictEqual(yield* deleteRemovedDocImages([other.id, one.id, two.id]), 2);
          assert.deepStrictEqual(
            (yield* imageRowsOf(team.workspace.id)).map((row) => row.id),
            [other.id],
          );
          assert.strictEqual(yield* workspaceStorageForTests(team.workspace.id), 30);
        }),
      ),
    timeout,
  );

  it.live("marks images a doc deleted by an older Worker left ready removing", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam();
        const doc = yield* team.owned(team.founder);
        const { image } = yield* addReady(doc, png);
        const drizzle = drizzleOf(yield* Database);
        // A Worker from before images deletes the doc row alone.
        yield* drizzle
          .execute(sql`delete from docs where id = ${doc.docId}::uuid`)
          .pipe(Effect.mapError(toDatabaseError));
        const [orphan] = yield* imageRowsOf(team.workspace.id);
        assert.strictEqual(orphan?.status, "ready");
        assert.isNull(orphan?.doc_id ?? null);
        assert.strictEqual(yield* workspaceStorageForTests(team.workspace.id), 1000);

        assert.strictEqual(
          yield* markOrphanDocImagesRemoving({ limit: 10, onlyWorkspaceIds: [team.workspace.id] }),
          1,
        );
        assert.strictEqual(
          yield* markOrphanDocImagesRemoving({ limit: 10, onlyWorkspaceIds: [team.workspace.id] }),
          0,
        );
        assert.strictEqual((yield* imageRowsOf(team.workspace.id))[0]?.status, "removing");
        assert.strictEqual(yield* workspaceStorageForTests(team.workspace.id), 0);
        assert.strictEqual(yield* deleteRemovedDocImages([image.id]), 1);
      }),
    ),
  );

  it.live("marks a deleted workspace's images removing, for the sweep", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam();
        const doc = yield* team.owned(team.founder);
        const { image } = yield* addReady(doc, png);
        yield* deleteWorkspace(yield* team.memberOf(team.founder));
        const [row] = yield* imageRowsOf(team.workspace.id);
        assert.strictEqual(row?.id, image.id);
        assert.strictEqual(row?.status, "removing");
        assert.isNull(row?.doc_id ?? null);
        assert.isNull(yield* workspaceStorageForTests(team.workspace.id));
        const removing = yield* removingNow(team.workspace.id);
        assert.deepStrictEqual(
          removing.map((item) => item.imageId),
          [image.id],
        );
        assert.strictEqual(yield* deleteRemovedDocImages([image.id]), 1);
      }),
    ),
  );

  it.live(
    "clones a version's images into a new doc, counted toward the pool, for an editor of both",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          const maya = yield* team.add("Maya");
          const vic = yield* team.add("Vic");
          const source = yield* team.owned(maya);
          const { image: one } = yield* addReady(source, png);
          const { image: two } = yield* addReady(source, {
            ...png,
            mimeType: "image/gif",
            size: 2000,
          });
          const { image: gone } = yield* addReady(source, png);
          yield* markDocImagesRemoving(source, [gone.id]);
          const elsewhere = yield* team.owned(maya, "Elsewhere");
          const { image: foreign } = yield* addReady(elsewhere, png);
          const target = yield* team.owned(maya, "Copy");
          yield* setWorkspaceStorageForTests(team.workspace.id, 0);

          const cloned = yield* cloneDocImagesForCopy(source, target, [
            two.id,
            one.id,
            two.id,
            gone.id,
            foreign.id,
            "not-a-uuid",
            crypto.randomUUID(),
          ]);
          assert.deepStrictEqual(
            cloned.clones.map((clone) => clone.sourceImageId),
            [two.id, one.id],
          );
          // Storing until the server copied the bytes: read by nobody yet, counted already.
          for (const clone of cloned.clones) {
            assert.instanceOf(
              yield* failureOf(findDocImage(target, clone.targetImageId)),
              DocImageNotFound,
            );
          }
          assert.strictEqual(
            yield* markDocImagesReady(
              target,
              cloned.clones.map((clone) => clone.targetImageId),
            ),
            2,
          );
          assert.isTrue(cloned.formatVersionUpgraded);
          assert.strictEqual(cloned.formatVersion, docMediaFormatVersion);
          assert.strictEqual(yield* formatOf(target.docId), docMediaFormatVersion);
          assert.strictEqual(yield* workspaceStorageForTests(team.workspace.id), 3000);
          for (const clone of cloned.clones) {
            const original = clone.sourceImageId === one.id ? one : two;
            assert.notStrictEqual(clone.targetImageId, clone.sourceImageId);
            assert.strictEqual(clone.sourceR2Key, original.r2Key);
            assert.strictEqual(
              clone.targetR2Key,
              `doc-images/${team.workspace.id}/${clone.targetImageId}`,
            );
            assert.strictEqual(clone.mimeType, original.mimeType);
            assert.strictEqual(clone.size, original.size);
            const copied = yield* findDocImage(target, clone.targetImageId);
            assert.strictEqual(copied.r2Key, clone.targetR2Key);
            assert.strictEqual(copied.docId, target.docId);
          }

          // A copy whose bytes failed goes to the sweep.
          const [failed] = cloned.clones;
          assert.strictEqual(
            yield* markDocImagesRemoving(target, [failed?.targetImageId ?? ""]),
            1,
          );
          assert.strictEqual(yield* workspaceStorageForTests(team.workspace.id), 1000);

          const none = yield* cloneDocImagesForCopy(source, target, []);
          assert.deepStrictEqual(none.clones, []);
          assert.isFalse(none.formatVersionUpgraded);

          // The person must edit both docs, in one workspace.
          yield* shareDoc(source, { target: user(vic), role: "view" });
          const viewer = yield* team.docOf(vic, source.docId);
          // Another user on the doc cannot mark someone else's image removing.
          assert.strictEqual(yield* markDocImagesRemoving(viewer, [one.id]), 0);
          assert.deepStrictEqual(yield* findDocImage(source, one.id), one);
          const vicsCopy = yield* team.owned(vic, "Vic's copy");
          assert.instanceOf(
            yield* failureOf(cloneDocImagesForCopy(viewer, vicsCopy, [one.id])),
            DocRoleNotAllowed,
          );
          assert.instanceOf(
            yield* failureOf(cloneDocImagesForCopy(source, vicsCopy, [one.id])),
            NoDocAccess,
          );
          const other = yield* makeTeam("Kestrel");
          const foreignTarget = yield* other.owned(other.founder);
          assert.instanceOf(
            yield* failureOf(cloneDocImagesForCopy(source, foreignTarget, [one.id])),
            NoDocAccess,
          );
        }),
      ),
    timeout,
  );

  it.live("refuses clones the pool cannot take, writing nothing", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam();
        const source = yield* team.owned(team.founder);
        const { image } = yield* addReady(source, png);
        const target = yield* team.owned(team.founder, "Copy");
        yield* setWorkspaceStorageForTests(team.workspace.id, storagePoolMinimumBytes - 999);
        const failure = yield* failureOf(cloneDocImagesForCopy(source, target, [image.id]));
        assert.isTrue(Predicate.isTagged(failure, "StoragePoolFull"));
        assert.lengthOf(yield* imageRowsOf(team.workspace.id), 1);
        assert.strictEqual(yield* formatOf(target.docId), 1);
      }),
    ),
  );

  it.live("serves a doc's images by its public link's token while the link is on", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam();
        const doc = yield* team.owned(team.founder);
        const sibling = yield* team.owned(team.founder, "Sibling");
        const { image } = yield* addReady(doc, png);
        const { image: siblingImage } = yield* addReady(sibling, png);
        const changed = yield* setDocPublicLink(doc, true);
        const token = changed.doc.publicLink?.token ?? "";

        assert.deepStrictEqual(yield* findPublicDocImage(token, image.id), image);
        assert.isNull(yield* findPublicDocImage(token, siblingImage.id));
        assert.isNull(yield* findPublicDocImage(token, "not-a-uuid"));
        assert.isNull(yield* findPublicDocImage("not-a-token", image.id));

        yield* setWorkspacePublicDocLinks(yield* team.memberOf(team.founder), false);
        assert.isNull(yield* findPublicDocImage(token, image.id));
      }),
    ),
  );

  it.live(
    "keeps a new image storing, counted but read by nobody, until its bytes are stored",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          const doc = yield* team.owned(team.founder);
          const changed = yield* setDocPublicLink(doc, true);
          const token = changed.doc.publicLink?.token ?? "";
          yield* setWorkspaceStorageForTests(team.workspace.id, 0);

          const { image } = yield* createDocImage(doc, png);
          assert.strictEqual((yield* imageRowsOf(team.workspace.id))[0]?.status, "storing");
          assert.strictEqual(yield* workspaceStorageForTests(team.workspace.id), 1000);
          assert.instanceOf(yield* failureOf(findDocImage(doc, image.id)), DocImageNotFound);
          assert.isNull(yield* findPublicDocImage(token, image.id));

          // Only the uploader's own row of this doc, once.
          const other = yield* team.add("Other");
          yield* shareDoc(doc, { target: user(other), role: "edit" });
          assert.strictEqual(
            yield* markDocImageReady(yield* team.docOf(other, doc.docId), image.id),
            0,
          );
          const sibling = yield* team.owned(team.founder, "Sibling");
          assert.strictEqual(yield* markDocImageReady(sibling, image.id), 0);

          assert.strictEqual(yield* markDocImageReady(doc, image.id), 1);
          assert.strictEqual(yield* markDocImageReady(doc, image.id), 0);
          assert.strictEqual(yield* workspaceStorageForTests(team.workspace.id), 1000);
          assert.deepStrictEqual(yield* findDocImage(doc, image.id), image);
          assert.deepStrictEqual(yield* findPublicDocImage(token, image.id), image);
        }),
      ),
    timeout,
  );

  it.live("never marks ready an image whose doc was deleted while its bytes were stored", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam();
        const doc = yield* team.owned(team.founder);
        const { image } = yield* createDocImage(doc, png);
        assert.strictEqual(yield* workspaceStorageForTests(team.workspace.id), 1000);
        yield* deleteDoc(yield* team.memberOf(team.founder), doc.docId);
        const [row] = yield* imageRowsOf(team.workspace.id);
        assert.strictEqual(row?.status, "removing");
        assert.isNull(row?.doc_id ?? null);
        assert.strictEqual(yield* workspaceStorageForTests(team.workspace.id), 0);
        assert.strictEqual(yield* markDocImageReady(doc, image.id), 0);
        assert.strictEqual(yield* markDocImagesRemoving(doc, [image.id]), 0);
        assert.strictEqual((yield* imageRowsOf(team.workspace.id))[0]?.status, "removing");
      }),
    ),
  );

  it.live("undoes a storing image, and the sweep marks one left storing too long", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam();
        const doc = yield* team.owned(team.founder);
        yield* setWorkspaceStorageForTests(team.workspace.id, 0);
        const { image: undone } = yield* createDocImage(doc, png);
        const { image: stale } = yield* createDocImage(doc, png);
        const { image: fresh } = yield* createDocImage(doc, png);
        assert.strictEqual(yield* workspaceStorageForTests(team.workspace.id), 3000);

        // A store that failed: the server's undo takes a storing row too.
        assert.strictEqual(yield* markDocImagesRemoving(doc, [undone.id]), 1);
        assert.strictEqual(yield* workspaceStorageForTests(team.workspace.id), 2000);

        // An undo that failed as well: the row waits for the sweep.
        yield* ageDocImagesForTests({
          imageIds: [stale.id],
          createdMinutesAgo: docImageStoringMinutes + 1,
        });
        yield* ageDocImagesForTests({
          imageIds: [fresh.id],
          createdMinutesAgo: docImageStoringMinutes - 1,
        });
        const only = { limit: 10, onlyWorkspaceIds: [team.workspace.id] };
        assert.strictEqual(yield* markStaleStoringDocImagesRemoving(only), 1);
        assert.strictEqual(yield* markStaleStoringDocImagesRemoving(only), 0);
        const byId = new Map((yield* imageRowsOf(team.workspace.id)).map((row) => [row.id, row]));
        assert.strictEqual(byId.get(stale.id)?.status, "removing");
        assert.strictEqual(byId.get(fresh.id)?.status, "storing");
        assert.strictEqual(yield* workspaceStorageForTests(team.workspace.id), 1000);
        // A store finishing after the sweep took its row never makes it ready.
        assert.strictEqual(yield* markDocImageReady(doc, stale.id), 0);
        assert.strictEqual(
          yield* markStaleStoringDocImagesRemoving({ ...only, olderThanMinutes: 0 }),
          1,
        );
        assert.strictEqual(yield* workspaceStorageForTests(team.workspace.id), 0);
      }),
    ),
  );

  it.live("lists an image's bytes for deletion only once its removal's grace has passed", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam();
        const doc = yield* team.owned(team.founder);
        const { image: old } = yield* addReady(doc, png);
        const { image: recent } = yield* addReady(doc, png);
        assert.strictEqual(yield* markDocImagesRemoving(doc, [old.id, recent.id]), 2);
        const only = { limit: 10, onlyWorkspaceIds: [team.workspace.id] };
        // Just marked: a store or a copy for the row may still be running.
        assert.deepStrictEqual(yield* listRemovingDocImages(only), []);

        yield* ageDocImagesForTests({
          imageIds: [old.id],
          removingMinutesAgo: docImageRemovalGraceMinutes + 1,
        });
        yield* ageDocImagesForTests({
          imageIds: [recent.id],
          removingMinutesAgo: docImageRemovalGraceMinutes - 1,
        });
        assert.deepStrictEqual(
          (yield* listRemovingDocImages(only)).map((row) => row.imageId),
          [old.id],
        );
        assert.sameMembers(
          (yield* removingNow(team.workspace.id)).map((row) => row.imageId),
          [old.id, recent.id],
        );
      }),
    ),
  );
});
