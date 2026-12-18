import { assert, describe, it } from "@effect/vitest";
import {
  attachDocLinkPreview,
  claimLinkPreviewPages,
  createDocImage,
  docImageRemovalGraceMinutes,
  docImageStoringMinutes,
  findDocAccess,
  findWorkspaceMember,
  listDocLinkPreviewPagesForUrls,
  listRemovingDocImages,
  projectDocBlocks,
  saveLinkPreviewPage,
} from "@zeke/db";
import {
  ageDocImagesForTests,
  setWorkspaceStorageForTests,
  workspaceStorageForTests,
} from "@zeke/db/testing";
import {
  collectDocImageIdsFromYjsUpdate,
  collectDocLinkPreviewUrlsFromYjsUpdate,
  commentMarkAttrKey,
  docYjsFragmentName,
} from "@zeke/doc-format";
import {
  Doc,
  DocActionNotAllowed,
  DocDetails,
  DocImageNotFound,
  docImagePath,
  docImagesPath,
  DocImageUploaded,
  DocLiveChecked,
  docLiveCheckPath,
  DocNotFound,
  docPublicLinkPath,
  docVersionCopyPath,
  DocVersionList,
  docVersionsPath,
  InvalidWorkspaceRequest,
  publicDocImagePath,
  StoragePoolFull,
  WorkspaceNotFound,
  WorkspacesUnavailable,
} from "@zeke/shared";
import { docImageMaxBytes, docImageStoreKey } from "@zeke/shared/docImageRules";
import { docMediaFormatVersion, isValidDocPublicLinkToken } from "@zeke/shared/docRules";
import { Deferred, Effect, Fiber } from "effect";
import * as Y from "yjs";
import { DocMedia } from "../src/DocMedia.ts";
import { makeSweepBudget } from "../src/sweepBudget.ts";
import type { TestSession } from "./testBetterAuth.ts";
import { createDoc, detailsOf, get, listOf, send, shared, user } from "./testDocRoutes.ts";
import {
  bearer,
  bodyText,
  expectJson,
  onDatabase,
  type Team,
  timeout,
  withTeam,
} from "./testRoutes.ts";

/**
 * A doc's images through the routes, against the real local Postgres
 * with real sessions (see `testRoutes.ts`) and the in-memory file store:
 * Linus owns the doc, Ada may edit it, Grace (an admin) may comment, Vic
 * may only view, Mary (a guest) has no entry, and Eve is outside the
 * team. Also the images on the doc's public page, in a version's copy,
 * and the hourly sweep. The doc rooms are recorded (`testDocRooms.ts`).
 */

/** A PNG's signature and `IHDR` chunk, `width` by `height`: enough for its kind and size. */
const png = (width = 64, height = 32) => {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
};

const octetHeaders = (token: string) => ({
  ...bearer(token),
  "content-type": "application/octet-stream",
});

const upload = (
  team: Team,
  session: TestSession,
  docId: string,
  bytes: Uint8Array,
  headers: Record<string, string> = octetHeaders(session.token),
) =>
  team.fetch(docImagesPath(team.workspaceId, docId), {
    method: "POST",
    headers,
    body: bytes.slice(),
  });

const uploaded = (team: Team, session: TestSession, docId: string, bytes = png()) =>
  Effect.flatMap(upload(team, session, docId, bytes), (answer) =>
    expectJson(answer, 200, DocImageUploaded),
  );

/** Linus's doc, shared as the top of this file says, with Vic. */
const sharedDoc = (team: Team) =>
  Effect.gen(function* () {
    const vic = yield* team.signIn("Vic");
    yield* team.add(vic, "member");
    const doc = yield* createDoc(team, team.linus, { title: "Launch plan" });
    yield* shared(team, team.linus, doc.id, user(team.ada), "edit");
    yield* shared(team, team.linus, doc.id, user(team.grace), "comment");
    yield* shared(team, team.linus, doc.id, user(vic), "view");
    team.recordedRooms.told.splice(0);
    return { docId: doc.id, vic };
  });

/** `session`'s `DocAccess` to `docId`, read as the routes read it. */
const accessOf = (team: Team, session: TestSession, docId: string) =>
  onDatabase(
    team.database,
    Effect.flatMap(
      findWorkspaceMember({ workspaceId: team.workspaceId, userId: session.user.id }),
      (member) => findDocAccess(member, docId),
    ),
  );

/** The images `removing`, whether or not their grace has passed. */
const removingImages = (team: Team) =>
  onDatabase(
    team.database,
    listRemovingDocImages({ limit: 100, onlyWorkspaceIds: [team.workspaceId], graceMinutes: 0 }),
  );

/** Moves the removing images' clocks past the sweep's grace. */
const pastRemovalGrace = (team: Team) =>
  Effect.gen(function* () {
    const removing = yield* removingImages(team);
    yield* onDatabase(
      team.database,
      ageDocImagesForTests({
        imageIds: removing.map((image) => image.imageId),
        removingMinutesAgo: docImageRemovalGraceMinutes + 1,
      }),
    );
  });

/** The workspace's storage total, as the triggers keep it. */
const storageOf = (team: Team) =>
  onDatabase(team.database, workspaceStorageForTests(team.workspaceId));

/** A sweep of this team's workspace alone. */
const sweeperOf = (team: Team) =>
  DocMedia.fromDatabase(team.database, team.memoryFiles.store, { sweepOnly: [team.workspaceId] });

/** A whole Yjs state: a paragraph with a comment over "Launch", each image, then each preview. */
const stateWith = (imageIds: ReadonlyArray<string>, previewUrls: ReadonlyArray<string> = []) => {
  const ydoc = new Y.Doc();
  const paragraph = new Y.XmlElement("paragraph");
  const text = new Y.XmlText();
  const images = imageIds.map((imageId, index) => {
    const image = new Y.XmlElement("docImage");
    image.setAttribute("imageId", imageId);
    image.setAttribute("caption", `Picture ${index + 1}`);
    image.setAttribute("blockId", `b-image-${index}`);
    return image;
  });
  const previews = previewUrls.map((url, index) => {
    const preview = new Y.XmlElement("docLinkPreview");
    preview.setAttribute("url", url);
    preview.setAttribute("blockId", `b-preview-${index}`);
    return preview;
  });
  ydoc.transact(() => {
    ydoc.getXmlFragment(docYjsFragmentName).insert(0, [paragraph, ...images, ...previews]);
    paragraph.setAttribute("blockId", "b-1");
    paragraph.insert(0, [text]);
    text.insert(0, "Launch plan");
    text.format(0, 6, { [commentMarkAttrKey("c-1")]: { commentId: "c-1" } });
  });
  return Y.encodeStateAsUpdate(ydoc);
};

const readAll = (response: Response) =>
  Effect.promise(async () => new Uint8Array(await response.arrayBuffer()));

describe("doc image routes", () => {
  it.live(
    "lets the owner and editors add images, raising the doc's format, and anyone with the doc read them",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const { docId, vic } = yield* sharedDoc(team);
          const bytes = png(640, 480);
          const added = yield* uploaded(team, team.ada, docId, bytes);
          assert.strictEqual(added.formatVersion, docMediaFormatVersion);
          assert.deepStrictEqual(
            { ...added.image, id: "" },
            {
              _tag: "DocImage",
              id: "",
              docId,
              contentType: "image/png",
              size: bytes.length,
              width: 640,
              height: 480,
            },
          );
          assert.deepStrictEqual(
            team.memoryFiles.objects.get(docImageStoreKey(team.workspaceId, added.image.id)),
            bytes,
          );
          // The doc's room heard it once, so connected older apps turn read-only.
          assert.deepStrictEqual(team.recordedDocRooms.formatChanges, [
            { workspaceId: team.workspaceId, docId, formatVersion: docMediaFormatVersion },
          ]);
          const details = yield* detailsOf(team, team.linus, docId);
          assert.strictEqual(details.formatVersion, docMediaFormatVersion);

          // Every upload tells the room again, before its answer: another
          // upload that raised the format may not have told it yet.
          const second = yield* uploaded(team, team.linus, docId, png(10, 10));
          assert.strictEqual(second.formatVersion, docMediaFormatVersion);
          assert.deepStrictEqual(team.recordedDocRooms.formatChanges, [
            { workspaceId: team.workspaceId, docId, formatVersion: docMediaFormatVersion },
            { workspaceId: team.workspaceId, docId, formatVersion: docMediaFormatVersion },
          ]);

          // A live check reads the format again and hands it to the room.
          const checked = yield* expectJson(
            yield* send(team, vic, "POST", docLiveCheckPath(team.workspaceId, docId), {}),
            200,
            DocLiveChecked,
          );
          assert.strictEqual(checked.formatVersion, docMediaFormatVersion);
          assert.strictEqual(
            team.recordedDocRooms.checks.at(-1)?.input.formatVersion,
            docMediaFormatVersion,
          );

          for (const reader of [team.linus, team.ada, team.grace, vic]) {
            const served = yield* get(
              team,
              reader,
              docImagePath(team.workspaceId, docId, added.image.id),
            );
            assert.strictEqual(served.status, 200);
            assert.strictEqual(served.headers.get("content-type"), "image/png");
            assert.strictEqual(served.headers.get("x-content-type-options"), "nosniff");
            assert.strictEqual(
              served.headers.get("cache-control"),
              "private, max-age=31536000, immutable, no-transform",
            );
            assert.match(served.headers.get("content-security-policy") ?? "", /sandbox/);
            assert.deepStrictEqual(yield* readAll(served), bytes);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "refuses commenters, viewers and outsiders, and bytes that are not a doc's image",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const { docId, vic } = yield* sharedDoc(team);
          for (const refused of [team.grace, vic]) {
            yield* expectJson(yield* upload(team, refused, docId, png()), 403, DocActionNotAllowed);
          }
          yield* expectJson(yield* upload(team, team.mary, docId, png()), 404, DocNotFound);
          yield* expectJson(yield* upload(team, team.eve, docId, png()), 404, WorkspaceNotFound);

          // The CSRF rule: raw bytes say so.
          yield* expectJson(
            yield* upload(team, team.ada, docId, png(), {
              ...bearer(team.ada.token),
              "content-type": "application/json",
            }),
            400,
            InvalidWorkspaceRequest,
          );
          const svg = new TextEncoder().encode(
            `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`,
          );
          const html = new TextEncoder().encode("<!doctype html><script>alert(1)</script>");
          for (const bytes of [svg, html, new Uint8Array([0x4d, 0x5a, 0x90, 0, 3])]) {
            yield* expectJson(
              yield* upload(team, team.ada, docId, bytes),
              400,
              InvalidWorkspaceRequest,
            );
          }
          yield* expectJson(
            yield* upload(team, team.ada, docId, png(10_000, 10_000)),
            400,
            InvalidWorkspaceRequest,
          );
          yield* expectJson(
            yield* upload(team, team.ada, docId, new Uint8Array(docImageMaxBytes + 1)),
            400,
            InvalidWorkspaceRequest,
          );
          yield* expectJson(
            yield* upload(team, team.ada, docId, new Uint8Array()),
            400,
            InvalidWorkspaceRequest,
          );
          assert.strictEqual(team.memoryFiles.objects.size, 0);
          assert.deepStrictEqual(team.recordedDocRooms.formatChanges, []);
          assert.strictEqual((yield* detailsOf(team, team.linus, docId)).formatVersion, 1);
        }),
      ),
    timeout,
  );

  it.live(
    "answers the one 404 for another doc's image, and to anyone who cannot open the doc",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const { docId } = yield* sharedDoc(team);
          const other = yield* createDoc(team, team.ada, { title: "Ada's own" });
          const own = yield* uploaded(team, team.ada, other.id);
          const image = yield* uploaded(team, team.linus, docId);

          yield* expectJson(
            yield* get(team, team.ada, docImagePath(team.workspaceId, docId, own.image.id)),
            404,
            DocImageNotFound,
          );
          for (const id of ["not-a-uuid", crypto.randomUUID()]) {
            yield* expectJson(
              yield* get(team, team.ada, docImagePath(team.workspaceId, docId, id)),
              404,
              DocImageNotFound,
            );
          }
          yield* expectJson(
            yield* get(team, team.mary, docImagePath(team.workspaceId, docId, image.image.id)),
            404,
            DocNotFound,
          );
          yield* expectJson(
            yield* get(team, team.eve, docImagePath(team.workspaceId, docId, image.image.id)),
            404,
            WorkspaceNotFound,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "refuses an image the storage pool cannot take, and undoes the row when the store fails",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const doc = yield* createDoc(team, team.linus, { title: "Full" });
          yield* onDatabase(team.database, setWorkspaceStorageForTests(team.workspaceId, 1e15));
          yield* expectJson(yield* upload(team, team.linus, doc.id, png()), 409, StoragePoolFull);
          assert.strictEqual(team.memoryFiles.objects.size, 0);
          assert.deepStrictEqual(yield* removingImages(team), []);

          yield* onDatabase(team.database, setWorkspaceStorageForTests(team.workspaceId, 0));
          team.memoryFiles.failNext("put");
          yield* expectJson(
            yield* upload(team, team.linus, doc.id, png()),
            503,
            WorkspacesUnavailable,
          );
          assert.strictEqual(team.memoryFiles.objects.size, 0);
          const removing = yield* removingImages(team);
          assert.strictEqual(removing.length, 1);
          assert.strictEqual(yield* storageOf(team), 0);

          // The sweep deletes whatever was stored, then the row, once its grace has passed.
          yield* sweeperOf(team).sweep(makeSweepBudget(10));
          assert.strictEqual((yield* removingImages(team)).length, 1);
          yield* pastRemovalGrace(team);
          yield* sweeperOf(team).sweep(makeSweepBudget(10));
          assert.deepStrictEqual(yield* removingImages(team), []);
        }),
      ),
    timeout,
  );

  it.live(
    "undoes the row of an upload cut off while its bytes were stored",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const doc = yield* createDoc(team, team.linus, { title: "Cut off" });
          yield* onDatabase(team.database, setWorkspaceStorageForTests(team.workspaceId, 0));
          const access = yield* accessOf(team, team.linus, doc.id);
          const storing = yield* Deferred.make<void>();
          const media = DocMedia.fromDatabase(team.database, {
            ...team.memoryFiles.store,
            put: () => Effect.andThen(Deferred.succeed(storing, undefined), Effect.never),
          });
          const fiber = yield* Effect.forkChild(media.addImage(access, png()));
          yield* Deferred.await(storing);
          assert.strictEqual(yield* storageOf(team), png().length);
          yield* Fiber.interrupt(fiber);
          assert.strictEqual((yield* removingImages(team)).length, 1);
          assert.strictEqual(yield* storageOf(team), 0);
        }),
      ),
    timeout,
  );

  it.live(
    "answers 404 for an upload whose doc was deleted while its bytes were stored",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const doc = yield* createDoc(team, team.linus, { title: "Gone meanwhile" });
          const access = yield* accessOf(team, team.linus, doc.id);
          const media = DocMedia.fromDatabase(team.database, {
            ...team.memoryFiles.store,
            put: (key, bytes) =>
              send(
                team,
                team.linus,
                "DELETE",
                `/api/workspaces/${team.workspaceId}/docs/${doc.id}`,
              ).pipe(Effect.orDie, Effect.andThen(team.memoryFiles.store.put(key, bytes))),
          });
          const failure = yield* Effect.flip(media.addImage(access, png()));
          assert.instanceOf(failure, DocNotFound);
          // The bytes landed after the doc's deletion marked the row: the
          // grace keeps them for the sweep, which then deletes both.
          assert.strictEqual(team.memoryFiles.objects.size, 1);
          assert.strictEqual((yield* removingImages(team)).length, 1);
          yield* sweeperOf(team).sweep(makeSweepBudget(10));
          assert.strictEqual(team.memoryFiles.objects.size, 1);
          yield* pastRemovalGrace(team);
          yield* sweeperOf(team).sweep(makeSweepBudget(10));
          assert.strictEqual(team.memoryFiles.objects.size, 0);
          assert.deepStrictEqual(yield* removingImages(team), []);
        }),
      ),
    timeout,
  );

  it.live(
    "sweeps an image left storing too long, as when an upload's undo failed too",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const doc = yield* createDoc(team, team.linus, { title: "Left storing" });
          yield* onDatabase(team.database, setWorkspaceStorageForTests(team.workspaceId, 0));
          const access = yield* accessOf(team, team.linus, doc.id);
          const bytes = png();
          const { image } = yield* onDatabase(
            team.database,
            createDocImage(access, {
              mimeType: "image/png",
              size: bytes.length,
              width: 64,
              height: 32,
            }),
          );
          yield* team.memoryFiles.store.put(image.r2Key, bytes);
          // Never read while storing.
          yield* expectJson(
            yield* get(team, team.linus, docImagePath(team.workspaceId, doc.id, image.id)),
            404,
            DocImageNotFound,
          );

          // A fresh one is left alone: its upload may still be running.
          yield* sweeperOf(team).sweep(makeSweepBudget(10));
          assert.deepStrictEqual(yield* removingImages(team), []);
          assert.strictEqual(yield* storageOf(team), bytes.length);

          yield* onDatabase(
            team.database,
            ageDocImagesForTests({
              imageIds: [image.id],
              createdMinutesAgo: docImageStoringMinutes + 1,
            }),
          );
          yield* sweeperOf(team).sweep(makeSweepBudget(10));
          assert.strictEqual((yield* removingImages(team)).length, 1);
          assert.strictEqual(yield* storageOf(team), 0);
          assert.isTrue(team.memoryFiles.objects.has(image.r2Key));

          yield* pastRemovalGrace(team);
          yield* sweeperOf(team).sweep(makeSweepBudget(10));
          assert.isFalse(team.memoryFiles.objects.has(image.r2Key));
          assert.deepStrictEqual(yield* removingImages(team), []);
        }),
      ),
    timeout,
  );
});

describe("doc images on the public page", () => {
  it.live(
    "draws the doc's images at the page's own address, and serves only that doc's",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const { docId } = yield* sharedDoc(team);
          const image = yield* uploaded(team, team.linus, docId, png(320, 200));
          const other = yield* createDoc(team, team.linus, { title: "Other" });
          const otherImage = yield* uploaded(team, team.linus, other.id);
          const details = yield* expectJson(
            yield* send(team, team.linus, "POST", docPublicLinkPath(team.workspaceId, docId), {
              enabled: true,
            }),
            200,
            DocDetails,
          );
          const token = new URL(details.publicLink?.url ?? "http://x/p/").pathname.slice(3);
          assert.isTrue(isValidDocPublicLinkToken(token));
          team.recordedDocRooms.snapshots.set(docId, {
            workspaceId: team.workspaceId,
            docId,
            formatVersion: docMediaFormatVersion,
            update: stateWith([image.image.id]),
            updatedAt: Date.now(),
            kind: "doc",
          });

          const page = yield* team.fetch(`/p/${token}`, {});
          assert.strictEqual(page.status, 200);
          const policy = page.headers.get("content-security-policy") ?? "";
          assert.include(policy, "img-src 'self'");
          assert.include(policy, "style-src 'self'");
          assert.notInclude(policy, "unsafe-inline");
          assert.notInclude(policy, "script-src");
          const html = yield* bodyText(page);
          assert.include(
            html,
            `<figure class="doc-image doc-image-align-center"><img src="${publicDocImagePath(token, image.image.id)}" alt="" loading="lazy" decoding="async"><figcaption class="doc-image-caption">Picture 1</figcaption></figure>`,
          );
          assert.notInclude(html, "style=");
          // A whole word: a random id on the page may hold "c-1" inside it.
          assert.notMatch(html, /\bc-1\b/);

          const served = yield* team.fetch(publicDocImagePath(token, image.image.id), {});
          assert.strictEqual(served.status, 200);
          assert.strictEqual(served.headers.get("content-type"), "image/png");
          assert.strictEqual(served.headers.get("x-content-type-options"), "nosniff");
          assert.strictEqual(served.headers.get("cache-control"), "no-store");
          assert.strictEqual(served.headers.get("referrer-policy"), "no-referrer");
          assert.strictEqual(served.headers.get("x-robots-tag"), "noindex, nofollow");
          assert.deepStrictEqual(yield* readAll(served), png(320, 200));

          for (const path of [
            publicDocImagePath(token, otherImage.image.id),
            publicDocImagePath(token, crypto.randomUUID()),
            publicDocImagePath(token, "not-a-uuid"),
            `/p/${token}/images/${image.image.id}/more`,
            `/p/${token}/elsewhere/${image.image.id}`,
            publicDocImagePath("A".repeat(22), image.image.id),
          ]) {
            const refused = yield* team.fetch(path, {});
            assert.strictEqual(refused.status, 404);
            assert.strictEqual(refused.headers.get("x-robots-tag"), "noindex, nofollow");
          }

          // The link off: the images go with the page.
          yield* send(team, team.linus, "POST", docPublicLinkPath(team.workspaceId, docId), {
            enabled: false,
          });
          const gone = yield* team.fetch(publicDocImagePath(token, image.image.id), {});
          assert.strictEqual(gone.status, 404);
        }),
      ),
    timeout,
  );
});

/** Keeps a version of `docId` from `snapshot`, as the projection does. */
const keepVersion = (team: Team, docId: string, snapshot: Uint8Array) =>
  onDatabase(
    team.database,
    projectDocBlocks({
      kind: "doc",
      workspaceId: team.workspaceId,
      docId,
      formatVersion: docMediaFormatVersion,
      blocks: [{ blockId: "b-1", kind: "paragraph", text: "Launch plan" }],
      editedAt: new Date(),
      snapshot,
      versionMinIntervalMs: 0,
    }),
  );

const onlyVersionOf = (team: Team, session: TestSession, docId: string) =>
  Effect.gen(function* () {
    const listed = yield* expectJson(
      yield* get(team, session, docVersionsPath(team.workspaceId, docId)),
      200,
      DocVersionList,
    );
    const [version] = listed.versions;
    assert.isDefined(version);
    return version?.id ?? "";
  });

const copyVersion = (team: Team, session: TestSession, docId: string, versionId: string) =>
  send(team, session, "POST", docVersionCopyPath(team.workspaceId, docId, versionId), {});

describe("doc images in a version's copy", () => {
  it.live(
    "copies the version's images under new ids, and lists its link previews on the copy",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const { docId } = yield* sharedDoc(team);
          const first = yield* uploaded(team, team.linus, docId, png(100, 50));
          const second = yield* uploaded(team, team.ada, docId, png(30, 30));
          const url = "https://kestrel.example.com/";
          const source = yield* accessOf(team, team.linus, docId);
          yield* onDatabase(
            team.database,
            Effect.gen(function* () {
              yield* claimLinkPreviewPages(team.workspaceId, [url]);
              yield* saveLinkPreviewPage(team.workspaceId, url, { title: "Kestrel" });
              yield* attachDocLinkPreview(source, url);
            }),
          );
          const stranger = crypto.randomUUID();
          yield* keepVersion(
            team,
            docId,
            stateWith([first.image.id, second.image.id, stranger], [url]),
          );
          const versionId = yield* onlyVersionOf(team, team.ada, docId);

          const copy = yield* expectJson(
            yield* copyVersion(team, team.ada, docId, versionId),
            200,
            Doc,
          );
          assert.strictEqual(copy.formatVersion, docMediaFormatVersion);
          const [seed] = team.recordedDocRooms.seeds;
          assert.strictEqual(seed?.docId, copy.id);
          assert.strictEqual(seed?.formatVersion, docMediaFormatVersion);
          const copiedIds = collectDocImageIdsFromYjsUpdate(seed?.update ?? new Uint8Array());
          assert.strictEqual(copiedIds.length, 2);
          for (const id of copiedIds) {
            assert.notInclude([first.image.id, second.image.id, stranger], id);
          }
          assert.deepStrictEqual(
            collectDocLinkPreviewUrlsFromYjsUpdate(seed?.update ?? new Uint8Array()),
            [url],
          );
          // The comment stays with the original.
          const ydoc = new Y.Doc();
          Y.applyUpdate(ydoc, seed?.update ?? new Uint8Array());
          // A whole word: a copied image's new random id may hold "c-1" inside it.
          assert.notMatch(
            JSON.stringify(ydoc.getXmlFragment(docYjsFragmentName).toJSON()),
            /\bc-1\b/,
          );
          ydoc.destroy();

          // Each copy has its own bytes, read through the copy only.
          const [firstCopy = "", secondCopy = ""] = copiedIds;
          assert.deepStrictEqual(
            team.memoryFiles.objects.get(docImageStoreKey(team.workspaceId, firstCopy)),
            png(100, 50),
          );
          const served = yield* get(
            team,
            team.ada,
            docImagePath(team.workspaceId, copy.id, secondCopy),
          );
          assert.strictEqual(served.status, 200);
          assert.deepStrictEqual(yield* readAll(served), png(30, 30));
          yield* expectJson(
            yield* get(team, team.ada, docImagePath(team.workspaceId, docId, firstCopy)),
            404,
            DocImageNotFound,
          );
          const target = yield* accessOf(team, team.ada, copy.id);
          const listed = yield* onDatabase(
            team.database,
            listDocLinkPreviewPagesForUrls(target, [url]),
          );
          assert.deepStrictEqual(
            listed.map((page) => page.url),
            [url],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "leaves no copy behind when the pool cannot take its images or the store fails",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const { docId } = yield* sharedDoc(team);
          const image = yield* uploaded(team, team.linus, docId);
          yield* keepVersion(team, docId, stateWith([image.image.id]));
          const versionId = yield* onlyVersionOf(team, team.ada, docId);
          const before = (yield* listOf(team, team.ada)).docs.map((doc) => doc.id).toSorted();

          yield* onDatabase(team.database, setWorkspaceStorageForTests(team.workspaceId, 1e15));
          yield* expectJson(
            yield* copyVersion(team, team.ada, docId, versionId),
            409,
            StoragePoolFull,
          );
          assert.deepStrictEqual(
            (yield* listOf(team, team.ada)).docs.map((doc) => doc.id).toSorted(),
            before,
          );
          assert.deepStrictEqual(team.recordedDocRooms.seeds, []);

          yield* onDatabase(team.database, setWorkspaceStorageForTests(team.workspaceId, 0));
          team.memoryFiles.failNext("read");
          yield* expectJson(
            yield* copyVersion(team, team.ada, docId, versionId),
            503,
            WorkspacesUnavailable,
          );
          assert.deepStrictEqual(
            (yield* listOf(team, team.ada)).docs.map((doc) => doc.id).toSorted(),
            before,
          );
          assert.deepStrictEqual(team.recordedDocRooms.seeds, []);
          // The clone's row waits for the sweep; the original's image is untouched.
          assert.strictEqual((yield* removingImages(team)).length, 1);
          const original = yield* get(
            team,
            team.linus,
            docImagePath(team.workspaceId, docId, image.image.id),
          );
          assert.strictEqual(original.status, 200);
        }),
      ),
    timeout,
  );
});

describe("a version's copy of a newer format", () => {
  it.live(
    "keeps the version's format on the copy, even with no image left to copy",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const { docId } = yield* sharedDoc(team);
          yield* uploaded(team, team.linus, docId);
          // An image id of no image of the doc: nothing to copy, but the
          // text still holds an image block an older app cannot read.
          yield* keepVersion(team, docId, stateWith([crypto.randomUUID()]));
          const versionId = yield* onlyVersionOf(team, team.ada, docId);
          const copy = yield* expectJson(
            yield* copyVersion(team, team.ada, docId, versionId),
            200,
            Doc,
          );
          assert.strictEqual(copy.formatVersion, docMediaFormatVersion);
          assert.strictEqual(team.recordedDocRooms.seeds[0]?.formatVersion, docMediaFormatVersion);
          assert.strictEqual(
            (yield* detailsOf(team, team.ada, copy.id)).formatVersion,
            docMediaFormatVersion,
          );
          assert.deepStrictEqual(
            collectDocImageIdsFromYjsUpdate(
              team.recordedDocRooms.seeds[0]?.update ?? new Uint8Array(),
            ),
            [],
          );
        }),
      ),
    timeout,
  );
});

describe("the doc images sweep", () => {
  it.live(
    "deletes the bytes and rows of a deleted doc's images, within the run's budget",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const doc = yield* createDoc(team, team.linus, { title: "Gone soon" });
          const image = yield* uploaded(team, team.linus, doc.id);
          const key = docImageStoreKey(team.workspaceId, image.image.id);
          yield* send(
            team,
            team.linus,
            "DELETE",
            `/api/workspaces/${team.workspaceId}/docs/${doc.id}`,
          );
          assert.strictEqual((yield* removingImages(team)).length, 1);
          assert.isTrue(team.memoryFiles.objects.has(key));

          const media = sweeperOf(team);
          // Within the grace nothing is deleted: a store for it may still be running.
          yield* media.sweep(makeSweepBudget(5));
          assert.isTrue(team.memoryFiles.objects.has(key));
          assert.strictEqual((yield* removingImages(team)).length, 1);
          yield* pastRemovalGrace(team);

          // A run with nothing left of its budget leaves them for the next.
          yield* media.sweep(makeSweepBudget(0));
          assert.isTrue(team.memoryFiles.objects.has(key));
          assert.strictEqual((yield* removingImages(team)).length, 1);

          // A store that fails keeps the rows, so no byte is left unnamed.
          team.memoryFiles.failNext("remove");
          const budget = makeSweepBudget(5);
          yield* media.sweep(budget);
          assert.strictEqual(budget.left(), 4);
          assert.strictEqual((yield* removingImages(team)).length, 1);

          yield* media.sweep(makeSweepBudget(5));
          assert.isFalse(team.memoryFiles.objects.has(key));
          assert.deepStrictEqual(yield* removingImages(team), []);
        }),
      ),
    timeout,
  );
});
