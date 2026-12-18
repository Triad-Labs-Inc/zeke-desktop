import { assert, describe, it } from "@effect/vitest";
import { projectDocBlocks } from "@zeke/db";
import {
  collectDeckImageIdsFromYjsUpdate,
  deckFromYjsUpdate,
  deckToYjsUpdate,
} from "@zeke/doc-format/deck";
import {
  Doc,
  DocActionNotAllowed,
  DocDetails,
  DocList,
  DocNotFound,
  docImagePath,
  docImagesPath,
  DocImageUploaded,
  docPath,
  docPublicLinkPath,
  docVersionCopyPath,
  DocVersionDetail,
  DocVersionList,
  docVersionPath,
  docVersionsPath,
  spaceDocsPath,
  workspaceDocsPath,
} from "@zeke/shared";
import { docImageStoreKey } from "@zeke/shared/docImageRules";
import { docStartFormatVersion } from "@zeke/shared/docRules";
import { defaultStudioSlideTheme, type StudioSlidesDeck } from "@zeke/shared/studioSlides";
import { Effect, Result } from "effect";
import { Base64 } from "effect/encoding";
import type { TestSession } from "./testBetterAuth.ts";
import { createDoc, get, send } from "./testDocRoutes.ts";
import { bearer, expectJson, onDatabase, type Team, timeout } from "./testRoutes.ts";
import { withAllKinds, withSpace } from "./testSpaceRoutes.ts";

/**
 * A deck's pictures, versions and links through the routes, against the
 * real local Postgres with real sessions and the in-memory file store:
 * pictures are the deck's doc images, a version's copy takes them under
 * new ids, and no deck has a public link. The doc rooms are recorded
 * (`testDocRooms.ts`).
 */

/** A PNG's signature and `IHDR` chunk, `width` by `height`: enough for its kind and size. */
const png = (width: number, height: number) => {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
};

const uploaded = (team: Team, session: TestSession, docId: string, bytes: Uint8Array) =>
  Effect.flatMap(
    team.fetch(withAllKinds(docImagesPath(team.workspaceId, docId)), {
      method: "POST",
      headers: { ...bearer(session.token), "content-type": "application/octet-stream" },
      body: bytes.slice(),
    }),
    (answer) => expectJson(answer, 200, DocImageUploaded),
  );

const createInSpace = (team: Team, session: TestSession, spaceId: string) =>
  Effect.flatMap(
    send(team, session, "POST", spaceDocsPath(team.workspaceId, spaceId), {
      title: "Roadmap",
      kind: "slides",
    }),
    (answer) => expectJson(answer, 200, Doc),
  );

const setLink = (team: Team, session: TestSession, docId: string) =>
  send(team, session, "POST", withAllKinds(docPublicLinkPath(team.workspaceId, docId)), {
    enabled: true,
  });

/** A deck whose first slide shows `backgroundId` behind it and `imageIds` as pictures. */
const deckShowing = (backgroundId: string, imageIds: ReadonlyArray<string>): StudioSlidesDeck => ({
  schemaVersion: 2,
  width: 1280,
  height: 720,
  theme: defaultStudioSlideTheme,
  slides: [
    {
      id: "slide-1",
      title: "Roadmap",
      notes: "Say when each part ships.",
      background: { color: "#ffffff", assetId: backgroundId },
      elements: [
        {
          id: "title",
          kind: "text",
          x: 96,
          y: 40,
          width: 1088,
          height: 100,
          paragraphs: [{ runs: [{ text: "Roadmap", bold: true }] }],
        },
        ...imageIds.map((assetId, index) => ({
          id: `picture-${index}`,
          kind: "image" as const,
          x: 96 + index * 320,
          y: 200,
          width: 300,
          height: 200,
          assetId,
          alt: `Picture ${index + 1}`,
        })),
      ],
    },
  ],
});

/** Keeps a version of `docId` showing `deck`, as the projection does. */
const keepDeckVersion = (team: Team, docId: string, deck: StudioSlidesDeck) =>
  onDatabase(
    team.database,
    projectDocBlocks({
      workspaceId: team.workspaceId,
      docId,
      formatVersion: docStartFormatVersion,
      kind: "slides",
      blocks: [{ blockId: "slide-1", kind: "paragraph", text: "Roadmap" }],
      editedAt: new Date(Date.now() + 60_000),
      snapshot: deckToYjsUpdate(deck),
    }),
  );

/** A deck's details, as its editor reads them. */
const deckDetailsOf = (team: Team, session: TestSession, docId: string) =>
  Effect.flatMap(get(team, session, withAllKinds(docPath(team.workspaceId, docId))), (answer) =>
    expectJson(answer, 200, DocDetails),
  );

const decodeSnapshot = (base64: string) => {
  const decoded = Base64.decode(base64);
  if (Result.isFailure(decoded)) {
    throw new Error("The snapshot is not base64.");
  }
  return decoded.success;
};

describe("a deck's pictures", () => {
  it.live(
    "are the deck's doc images, which leave its stored format as it was",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const deck = yield* createInSpace(team, people.editor, spaceId);
          const picture = yield* uploaded(team, people.editor, deck.id, png(100, 50));
          assert.strictEqual(picture.formatVersion, docStartFormatVersion);
          // A viewer of the Space reads it through the deck.
          const served = yield* get(
            team,
            people.viewer,
            withAllKinds(docImagePath(team.workspaceId, deck.id, picture.image.id)),
          );
          assert.strictEqual(served.status, 200);
        }),
      ),
    timeout,
  );
});

describe("copying a deck's version", () => {
  it.live(
    "opens it as a new private deck with its pictures copied under new ids",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const deck = yield* createInSpace(team, people.editor, spaceId);
          const background = yield* uploaded(team, people.editor, deck.id, png(1280, 720));
          const photo = yield* uploaded(team, people.editor, deck.id, png(300, 200));
          // Another deck's picture is never copied, and the copy does not name it.
          const stranger = crypto.randomUUID();
          const kept = deckShowing(background.image.id, [photo.image.id, stranger]);
          yield* keepDeckVersion(team, deck.id, kept);
          const deckBefore = yield* deckDetailsOf(team, people.editor, deck.id);
          const versions = yield* expectJson(
            yield* get(
              team,
              people.editor,
              withAllKinds(docVersionsPath(team.workspaceId, deck.id)),
            ),
            200,
            DocVersionList,
          );
          const [version] = versions.versions;
          if (version === undefined) {
            throw new Error("No version was kept.");
          }
          const copy = yield* expectJson(
            yield* send(
              team,
              people.editor,
              "POST",
              withAllKinds(docVersionCopyPath(team.workspaceId, deck.id, version.id)),
              {},
            ),
            200,
            Doc,
          );
          assert.strictEqual(copy.kind, "slides");
          assert.strictEqual(copy.spaceId, null);
          assert.isNull(copy.folderId);
          assert.strictEqual(copy.ownerId, people.editor.user.id);
          assert.isTrue(copy.isOwner);
          assert.isFalse(copy.isShared);
          assert.strictEqual(copy.role, "edit");
          assert.strictEqual(copy.title, "Roadmap (copy)");
          assert.strictEqual(copy.formatVersion, docStartFormatVersion);
          // Only the new deck's room was seeded: the live deck's was never reached.
          assert.strictEqual(team.recordedDocRooms.seeds.length, 1);
          assert.deepStrictEqual(team.recordedDocRooms.connects, []);
          assert.deepStrictEqual(team.recordedDocRooms.deleted, []);

          const [seed] = team.recordedDocRooms.seeds;
          assert.strictEqual(seed?.docId, copy.id);
          assert.strictEqual(seed?.kind, "slides");
          assert.strictEqual(seed?.formatVersion, docStartFormatVersion);
          const update = seed?.update ?? new Uint8Array();
          const copiedIds = collectDeckImageIdsFromYjsUpdate(update);
          assert.strictEqual(copiedIds.length, 2);
          for (const id of copiedIds) {
            assert.notInclude([background.image.id, photo.image.id, stranger], id);
          }
          const [copiedBackground = "", copiedPhoto = ""] = copiedIds;
          // The same deck, naming the copies; the stranger's picture is gone.
          assert.deepStrictEqual(
            deckFromYjsUpdate(update),
            deckShowing(copiedBackground, [copiedPhoto]),
          );

          // Each copy has its own bytes, read through the copy only.
          assert.deepStrictEqual(
            team.memoryFiles.objects.get(docImageStoreKey(team.workspaceId, copiedPhoto)),
            png(300, 200),
          );
          const served = yield* get(
            team,
            people.editor,
            withAllKinds(docImagePath(team.workspaceId, copy.id, copiedBackground)),
          );
          assert.strictEqual(served.status, 200);
          const elsewhere = yield* get(
            team,
            people.editor,
            withAllKinds(docImagePath(team.workspaceId, deck.id, copiedPhoto)),
          );
          assert.strictEqual(elsewhere.status, 404);

          // The live deck, its pictures and its version are as they were.
          assert.deepStrictEqual(yield* deckDetailsOf(team, people.editor, deck.id), deckBefore);
          for (const id of [background.image.id, photo.image.id]) {
            const original = yield* get(
              team,
              people.editor,
              withAllKinds(docImagePath(team.workspaceId, deck.id, id)),
            );
            assert.strictEqual(original.status, 200);
          }
          const reread = yield* expectJson(
            yield* get(
              team,
              people.editor,
              withAllKinds(docVersionPath(team.workspaceId, deck.id, version.id)),
            ),
            200,
            DocVersionDetail,
          );
          assert.deepStrictEqual(deckFromYjsUpdate(decodeSnapshot(reread.snapshot)), kept);

          // The copy is the editor's alone: nobody else in the Space lists it.
          const creatorList = yield* expectJson(
            yield* get(team, people.creator, withAllKinds(workspaceDocsPath(team.workspaceId))),
            200,
            DocList,
          );
          assert.isFalse(creatorList.docs.some((doc) => doc.id === copy.id));
        }),
      ),
    timeout,
  );
});

describe("a deck's History", () => {
  it.live(
    "is for who may edit: viewers and commenters are refused, outsiders never see it",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const deck = yield* createInSpace(team, people.editor, spaceId);
          const kept = deckShowing(crypto.randomUUID(), []);
          yield* keepDeckVersion(team, deck.id, kept);
          const listPath = withAllKinds(docVersionsPath(team.workspaceId, deck.id));
          const listed = yield* expectJson(
            yield* get(team, people.editor, listPath),
            200,
            DocVersionList,
          );
          const [version] = listed.versions;
          if (version === undefined) {
            throw new Error("No version was kept.");
          }
          const readPath = withAllKinds(docVersionPath(team.workspaceId, deck.id, version.id));
          const copyPath = withAllKinds(docVersionCopyPath(team.workspaceId, deck.id, version.id));
          // The editor and the Space's creator read the version as it was kept.
          for (const session of [people.editor, people.creator]) {
            const detail = yield* expectJson(
              yield* get(team, session, readPath),
              200,
              DocVersionDetail,
            );
            assert.deepStrictEqual(deckFromYjsUpdate(decodeSnapshot(detail.snapshot)), kept);
          }
          for (const session of [people.viewer, people.commenter]) {
            yield* expectJson(yield* get(team, session, listPath), 403, DocActionNotAllowed);
            yield* expectJson(yield* get(team, session, readPath), 403, DocActionNotAllowed);
            yield* expectJson(
              yield* send(team, session, "POST", copyPath, {}),
              403,
              DocActionNotAllowed,
            );
          }
          yield* expectJson(yield* get(team, people.outsider, listPath), 404, DocNotFound);
          yield* expectJson(yield* get(team, people.outsider, readPath), 404, DocNotFound);
          yield* expectJson(
            yield* send(team, people.outsider, "POST", copyPath, {}),
            404,
            DocNotFound,
          );
          assert.deepStrictEqual(team.recordedDocRooms.seeds, []);
        }),
      ),
    timeout,
  );
});

describe("a deck's public link", () => {
  it.live(
    "is refused, in a Space or private, to its owner and the Space's creator",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const inSpace = yield* createInSpace(team, people.editor, spaceId);
          const own = yield* createDoc(team, people.editor, { title: "Mine", kind: "slides" });
          for (const [session, docId] of [
            [people.editor, inSpace.id],
            [people.creator, inSpace.id],
            [people.editor, own.id],
          ] as const) {
            yield* expectJson(yield* setLink(team, session, docId), 403, DocActionNotAllowed);
          }
          assert.strictEqual(inSpace.hasPublicLink, false);
          assert.strictEqual(own.hasPublicLink, false);
        }),
      ),
    timeout,
  );
});
