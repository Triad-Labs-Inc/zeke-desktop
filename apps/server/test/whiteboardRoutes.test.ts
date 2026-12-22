import { assert, describe, it } from "@effect/vitest";
import { projectDocBlocks } from "@zeke/db";
import {
  addWhiteboardItems,
  applyWhiteboardCommentAnchorToYDoc,
  readWhiteboardCommentAnchors,
  readWhiteboardFromYDoc,
} from "@zeke/doc-format/whiteboard";
import {
  Doc,
  DocActionNotAllowed,
  DocComment,
  docCommentsPath,
  docImagesPath,
  DocImageUploaded,
  DocList,
  DocNotFound,
  docPath,
  docPublicLinkPath,
  docVersionCopyPath,
  DocVersionList,
  docVersionsPath,
  InvalidWorkspaceRequest,
  spaceDocsPath,
  workspaceDocsPath,
} from "@zeke/shared";
import { docStartFormatVersion, withDocKinds } from "@zeke/shared/docRules";
import { Effect } from "effect";
import { Base64 } from "effect/encoding";
import * as Y from "yjs";
import { get, send } from "./testDocRoutes.ts";
import { bearer, expectJson, onDatabase, timeout } from "./testRoutes.ts";
import { withAllKinds, withSpace } from "./testSpaceRoutes.ts";

/**
 * Whiteboards through the server's routes, against the real local Postgres
 * with real sessions: created empty or seeded, unknown to an app that
 * never named the kind, commented on at an item or a spot, and copied from
 * a version with their pictures. The doc rooms are recorded
 * (`testDocRooms.ts`).
 */

const boardWith = (assetIds: ReadonlyArray<string>) => {
  const ydoc = new Y.Doc();
  addWhiteboardItems(ydoc, [
    { id: "note", type: "sticky", box: [0, 0, 160, 160], color: "yellow", text: "Ship it" },
    ...assetIds.map((assetId) => ({
      type: "picture" as const,
      box: [200, 0, 100, 50] as const,
      assetId,
    })),
  ]);
  return ydoc;
};

/** A PNG's signature and `IHDR` chunk, 100 by 50. */
const png = () => {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, 100);
  view.setUint32(20, 50);
  return bytes;
};

const olderApp = (path: string) => withDocKinds(path, ["doc", "slides", "sheets"]);

describe("a whiteboard through the routes", () => {
  it.live(
    "is made empty or seeded, and an app that never named the kind neither lists nor opens it",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const inSpace = yield* expectJson(
            yield* send(team, people.editor, "POST", spaceDocsPath(team.workspaceId, spaceId), {
              title: "Ideas",
              kind: "whiteboard",
            }),
            200,
            Doc,
          );
          const seeded = yield* expectJson(
            yield* send(team, people.editor, "POST", workspaceDocsPath(team.workspaceId), {
              kind: "whiteboard",
              seed: { snapshot: Base64.encode(Y.encodeStateAsUpdate(boardWith([]))) },
            }),
            200,
            Doc,
          );
          assert.strictEqual(seeded.formatVersion, docStartFormatVersion);
          assert.deepStrictEqual(
            team.recordedDocRooms.seeds.map((seed) => [seed.docId, seed.kind]),
            [[seeded.id, "whiteboard"]],
          );
          const listed = (path: string) =>
            Effect.flatMap(get(team, people.editor, path), (answer) =>
              Effect.map(expectJson(answer, 200, DocList), (list) =>
                list.docs.map((doc) => doc.id).toSorted(),
              ),
            );
          const listPath = workspaceDocsPath(team.workspaceId);
          assert.deepStrictEqual(yield* listed(olderApp(listPath)), []);
          assert.deepStrictEqual(
            yield* listed(withAllKinds(listPath)),
            [inSpace.id, seeded.id].toSorted(),
          );
          const path = docPath(team.workspaceId, inSpace.id);
          yield* expectJson(yield* get(team, people.editor, olderApp(path)), 404, DocNotFound);
          assert.strictEqual((yield* get(team, people.editor, withAllKinds(path))).status, 200);
          // Pictures belong to another doc.
          yield* expectJson(
            yield* send(team, people.editor, "POST", listPath, {
              kind: "whiteboard",
              seed: {
                snapshot: Base64.encode(Y.encodeStateAsUpdate(boardWith([crypto.randomUUID()]))),
              },
            }),
            400,
            InvalidWorkspaceRequest,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "takes a comment at an item or a spot, never another kind's anchor, and has no public link",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const board = yield* expectJson(
            yield* send(team, people.editor, "POST", spaceDocsPath(team.workspaceId, spaceId), {
              kind: "whiteboard",
            }),
            200,
            Doc,
          );
          const comment = (anchor: unknown) =>
            send(
              team,
              people.commenter,
              "POST",
              withAllKinds(docCommentsPath(team.workspaceId, board.id)),
              { body: "Why?", quote: "Ship it", anchor },
            );
          yield* expectJson(yield* comment({ kind: "board", itemId: "note" }), 200, DocComment);
          yield* expectJson(
            yield* comment({ kind: "board", point: { x: 4, y: -8.5 } }),
            200,
            DocComment,
          );
          assert.deepStrictEqual(
            team.recordedDocRooms.commentMarks.map((mark) => "anchor" in mark && mark.anchor),
            [
              { kind: "board", place: { itemId: "note" } },
              { kind: "board", place: { x: 4, y: -8.5 } },
            ],
          );
          for (const anchor of [
            { kind: "slide", slideId: "note" },
            { kind: "board" },
            { kind: "board", itemId: "note", point: { x: 0, y: 0 } },
            { kind: "board", point: { x: 1e9, y: 0 } },
          ]) {
            yield* expectJson(yield* comment(anchor), 400, InvalidWorkspaceRequest);
          }
          yield* expectJson(
            yield* send(
              team,
              people.editor,
              "POST",
              withAllKinds(docPublicLinkPath(team.workspaceId, board.id)),
              { enabled: true },
            ),
            403,
            DocActionNotAllowed,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "is copied from a version with its pictures under new ids and no comment anchor",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const board = yield* expectJson(
            yield* send(team, people.editor, "POST", spaceDocsPath(team.workspaceId, spaceId), {
              title: "Ideas",
              kind: "whiteboard",
            }),
            200,
            Doc,
          );
          const uploaded = yield* expectJson(
            yield* team.fetch(withAllKinds(docImagesPath(team.workspaceId, board.id)), {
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
          assert.strictEqual(uploaded.formatVersion, docStartFormatVersion);
          const kept = boardWith([uploaded.image.id]);
          applyWhiteboardCommentAnchorToYDoc(kept, { itemId: "note" }, crypto.randomUUID());
          yield* onDatabase(
            team.database,
            projectDocBlocks({
              workspaceId: team.workspaceId,
              docId: board.id,
              formatVersion: docStartFormatVersion,
              kind: "whiteboard",
              blocks: [{ blockId: "note", kind: "paragraph", text: "Ship it" }],
              editedAt: new Date(Date.now() + 60_000),
              snapshot: Y.encodeStateAsUpdate(kept),
            }),
          );
          const { versions } = yield* expectJson(
            yield* get(
              team,
              people.editor,
              withAllKinds(docVersionsPath(team.workspaceId, board.id)),
            ),
            200,
            DocVersionList,
          );
          const copy = yield* expectJson(
            yield* send(
              team,
              people.editor,
              "POST",
              withAllKinds(docVersionCopyPath(team.workspaceId, board.id, versions[0]!.id)),
              {},
            ),
            200,
            Doc,
          );
          assert.strictEqual(copy.kind, "whiteboard");
          const [seed] = team.recordedDocRooms.seeds;
          assert.strictEqual(seed?.docId, copy.id);
          const copied = new Y.Doc();
          Y.applyUpdate(copied, seed!.update);
          assert.strictEqual(readWhiteboardCommentAnchors(copied).size, 0);
          const [note, picture] = readWhiteboardFromYDoc(copied).items;
          assert.deepInclude(note, { id: "note", text: "Ship it" });
          assert.isTrue(picture?.type === "picture" && picture.assetId !== uploaded.image.id);
        }),
      ),
    timeout,
  );
});
