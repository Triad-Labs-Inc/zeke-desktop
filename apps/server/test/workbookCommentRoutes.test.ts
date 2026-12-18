import { assert, describe, it } from "@effect/vitest";
import { projectDocBlocks } from "@zeke/db";
import {
  applyWorkbookCommentAnchorToYDoc,
  workbookFromYjsUpdate,
  workbookRootNames,
  workbookToYjsUpdate,
} from "@zeke/doc-format/workbook";
import {
  Doc,
  DocActionNotAllowed,
  DocComment,
  DocCommentList,
  DocCommentReply,
  docCommentRepliesPath,
  docCommentResolvePath,
  docCommentsPath,
  DocNotFound,
  docVersionCopyPath,
  DocVersionList,
  docVersionsPath,
  InvalidWorkspaceRequest,
  spaceDocsPath,
  workspaceDocsPath,
} from "@zeke/shared";
import { docStartFormatVersion } from "@zeke/shared/docRules";
import type { StudioSheetsWorkbook } from "@zeke/shared/studioSheets";
import { Effect } from "effect";
import { Base64 } from "effect/encoding";
import * as Y from "yjs";
import type { RoomCommand } from "../src/live/roomProtocol.ts";
import type { TestSession } from "./testBetterAuth.ts";
import { get, send } from "./testDocRoutes.ts";
import { expectJson, onDatabase, type Team, timeout } from "./testRoutes.ts";
import { withAllKinds, withSpace } from "./testSpaceRoutes.ts";

/**
 * Comments on a Space workbook through the routes, against the real local
 * Postgres with real sessions (`withSpace`): a commenter comments on a
 * cell or a range, replies and resolves; the room is asked for the anchor
 * only (the doc rooms are recorded, `testDocRooms.ts`), never the text; an
 * anchor of another kind of document is refused; and a copy of the
 * workbook carries no anchor. The Inbox and phones of clients that never
 * asked for workbooks are in `packages/db/test/workbookComments.test.ts`.
 */

const workbook: StudioSheetsWorkbook = {
  schemaVersion: 1,
  sheets: [
    {
      sheetId: "sheet-1",
      name: "Budget",
      index: 0,
      cells: { A1: { input: "Revenue" }, B1: { input: "42" }, B2: { input: "=B1*2" } },
    },
  ],
  charts: [],
};

type CommentsChangedCommand = Extract<RoomCommand, { readonly kind: "DocCommentsChanged" }>;

/** Each `DocCommentsChanged` the routes told since the last call. */
const commentsTold = (team: Team) =>
  team.recordedRooms.told
    .splice(0)
    .map((entry) => entry.command)
    .filter((command): command is CommentsChangedCommand => command.kind === "DocCommentsChanged");

const commentBody = "Is 42 final? (a secret only commenters read)";

const createWorkbook = (team: Team, session: TestSession, spaceId: string) =>
  Effect.flatMap(
    send(team, session, "POST", spaceDocsPath(team.workspaceId, spaceId), {
      title: "Budget",
      kind: "sheets",
    }),
    (answer) => expectJson(answer, 200, Doc),
  );

const comments = (team: Team, docId: string) =>
  withAllKinds(docCommentsPath(team.workspaceId, docId));

const postComment = (team: Team, session: TestSession, docId: string, body: unknown) =>
  send(team, session, "POST", comments(team, docId), body);

/** `workbook` as a whole state holding anchors of two comments: a cell and a range. */
const anchoredWorkbook = (commentIds: readonly [string, string]) => {
  const ydoc = new Y.Doc();
  try {
    Y.applyUpdate(ydoc, workbookToYjsUpdate(workbook));
    assert.isNotNull(
      applyWorkbookCommentAnchorToYDoc(ydoc, { sheetId: "sheet-1", start: "B1" }, commentIds[0]),
    );
    assert.isNotNull(
      applyWorkbookCommentAnchorToYDoc(
        ydoc,
        { sheetId: "sheet-1", start: "A1", end: "B2" },
        commentIds[1],
      ),
    );
    return Y.encodeStateAsUpdate(ydoc);
  } finally {
    ydoc.destroy();
  }
};

const holdsAnchors = (update: Uint8Array, commentIds: ReadonlyArray<string>) => {
  const ydoc = new Y.Doc();
  try {
    Y.applyUpdate(ydoc, update);
    const bytes = Buffer.from(update).toString("latin1");
    return (
      ydoc.share.has(workbookRootNames.commentAnchors) ||
      commentIds.some((id) => bytes.includes(id))
    );
  } finally {
    ydoc.destroy();
  }
};

describe("commenting on a workbook", () => {
  it.live(
    "anchors a commenter's comment on a cell or a range, with replies and resolving",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const made = yield* createWorkbook(team, people.editor, spaceId);
          team.recordedRooms.told.splice(0);
          const anchors = [
            { kind: "cell", sheetId: "sheet-1", start: "B1" },
            { kind: "cell", sheetId: "sheet-1", start: "B2", end: "A1" },
          ] as const;
          const created: Array<DocComment> = [];
          for (const anchor of anchors) {
            created.push(
              yield* expectJson(
                yield* postComment(team, people.commenter, made.id, {
                  body: commentBody,
                  quote: "42",
                  anchor,
                  mentionedUserIds: [people.editor.user.id],
                }),
                200,
                DocComment,
              ),
            );
          }
          // The room is asked for each anchor alone, as sent: never the comment's text.
          assert.deepStrictEqual(
            team.recordedDocRooms.commentMarks,
            created.map((comment, index) => ({
              workspaceId: team.workspaceId,
              docId: made.id,
              commentId: comment.id,
              anchor: anchors[index]!,
            })),
          );
          assert.notInclude(JSON.stringify(team.recordedDocRooms.commentMarks), "secret");
          assert.isNull(created[0]?.targetBlockId ?? null);
          // Each new comment is told to the people with `comment` or `edit`, never a viewer.
          const told = commentsTold(team);
          assert.strictEqual(told.length, anchors.length);
          for (const each of told) {
            assert.strictEqual(each.docId, made.id);
            assert.include(each.userIds, people.commenter.user.id);
            assert.include(each.userIds, people.editor.user.id);
            assert.notInclude(each.userIds, people.viewer.user.id);
            assert.notInclude(each.userIds, people.outsider.user.id);
          }

          // An editor comments too, with no anchor: on the workbook as a whole.
          yield* expectJson(
            yield* postComment(team, people.editor, made.id, { body: "Looks good", quote: "" }),
            200,
            DocComment,
          );
          assert.strictEqual(team.recordedDocRooms.commentMarks.length, 2);

          const first = created[0]!;
          const reply = yield* expectJson(
            yield* send(
              team,
              people.commenter,
              "POST",
              withAllKinds(docCommentRepliesPath(team.workspaceId, made.id, first.id)),
              { body: "Asking again" },
            ),
            200,
            DocCommentReply,
          );
          assert.strictEqual(reply.commentId, first.id);
          const resolved = yield* expectJson(
            yield* send(
              team,
              people.commenter,
              "POST",
              withAllKinds(docCommentResolvePath(team.workspaceId, made.id, first.id)),
              { resolved: true },
            ),
            200,
            DocComment,
          );
          assert.strictEqual(resolved.resolvedByUserId, people.commenter.user.id);
          const listed = yield* expectJson(
            yield* get(team, people.editor, comments(team, made.id)),
            200,
            DocCommentList,
          );
          assert.strictEqual(listed.comments.length, 3);

          // A viewer is refused every comment route; someone outside the Space sees no workbook.
          for (const answer of [
            yield* get(team, people.viewer, comments(team, made.id)),
            yield* postComment(team, people.viewer, made.id, {
              body: "Hm",
              quote: "",
              anchor: anchors[0],
            }),
            yield* send(
              team,
              people.viewer,
              "POST",
              withAllKinds(docCommentRepliesPath(team.workspaceId, made.id, first.id)),
              { body: "Hm" },
            ),
            yield* send(
              team,
              people.viewer,
              "POST",
              withAllKinds(docCommentResolvePath(team.workspaceId, made.id, first.id)),
              { resolved: false },
            ),
          ]) {
            yield* expectJson(answer, 403, DocActionNotAllowed);
          }
          for (const answer of [
            yield* get(team, people.outsider, comments(team, made.id)),
            yield* postComment(team, people.outsider, made.id, {
              body: "Hm",
              quote: "",
              anchor: anchors[0],
            }),
          ]) {
            yield* expectJson(answer, 404, DocNotFound);
          }
          // An app that never asked for workbooks finds none to comment on.
          yield* expectJson(
            yield* send(
              team,
              people.commenter,
              "POST",
              docCommentsPath(team.workspaceId, made.id),
              {
                body: "Hm",
                quote: "",
                anchor: anchors[0],
              },
            ),
            404,
            DocNotFound,
          );
          assert.strictEqual(team.recordedDocRooms.commentMarks.length, 2);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses an anchor of another kind of document, a bad cell, and a block target, keeping nothing",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const made = yield* createWorkbook(team, people.editor, spaceId);
          const prose = yield* expectJson(
            yield* send(team, people.editor, "POST", workspaceDocsPath(team.workspaceId), {
              title: "Notes",
            }),
            200,
            Doc,
          );
          const deck = yield* expectJson(
            yield* send(team, people.editor, "POST", spaceDocsPath(team.workspaceId, spaceId), {
              kind: "slides",
            }),
            200,
            Doc,
          );
          const cell = { kind: "cell", sheetId: "sheet-1", start: "A1" } as const;
          const proseRange = { start: Base64.encode(new Uint8Array([1, 2, 3])), end: "AQID" };
          const refused: ReadonlyArray<readonly [string, TestSession, object]> = [
            [made.id, people.commenter, { anchor: proseRange }],
            [made.id, people.commenter, { anchor: { kind: "slide", slideId: "sheet-1" } }],
            [made.id, people.commenter, { anchor: { ...cell, start: "a1" } }],
            [made.id, people.commenter, { anchor: { ...cell, start: "A1", end: "$B$2" } }],
            [made.id, people.commenter, { anchor: { ...cell, start: "A50001" } }],
            [made.id, people.commenter, { anchor: { ...cell, sheetId: "sheet 1" } }],
            [made.id, people.commenter, { targetBlockId: "sheet-1" }],
            [made.id, people.commenter, { anchor: cell, targetBlockId: "sheet-1" }],
            [prose.id, people.editor, { anchor: cell }],
            [deck.id, people.commenter, { anchor: cell }],
          ];
          for (const [docId, session, body] of refused) {
            yield* expectJson(
              yield* postComment(team, session, docId, { body: "Hm", quote: "", ...body }),
              400,
              InvalidWorkspaceRequest,
            );
          }
          assert.deepStrictEqual(team.recordedDocRooms.commentMarks, []);
          for (const docId of [made.id, prose.id, deck.id]) {
            const listed = yield* expectJson(
              yield* get(team, people.editor, comments(team, docId)),
              200,
              DocCommentList,
            );
            assert.deepStrictEqual(listed.comments, []);
          }
        }),
      ),
    timeout,
  );
});

describe("a workbook's copy", () => {
  it.live(
    "carries no comment anchor, from a seed or from a kept version",
    () =>
      withSpace((team, people, spaceId) =>
        Effect.gen(function* () {
          const commentIds = [crypto.randomUUID(), crypto.randomUUID()] as const;
          const anchored = anchoredWorkbook(commentIds);
          assert.isTrue(holdsAnchors(anchored, commentIds));

          const seeded = yield* expectJson(
            yield* send(team, people.editor, "POST", spaceDocsPath(team.workspaceId, spaceId), {
              title: "Seeded",
              kind: "sheets",
              seed: { snapshot: Base64.encode(anchored) },
            }),
            200,
            Doc,
          );
          const [seed] = team.recordedDocRooms.seeds.splice(0);
          assert.strictEqual(seed?.docId, seeded.id);
          assert.isFalse(holdsAnchors(seed?.update ?? anchored, commentIds));
          assert.deepStrictEqual(
            workbookFromYjsUpdate(seed?.update ?? new Uint8Array()),
            workbookFromYjsUpdate(workbookToYjsUpdate(workbook)),
          );

          const made = yield* createWorkbook(team, people.editor, spaceId);
          yield* onDatabase(
            team.database,
            projectDocBlocks({
              workspaceId: team.workspaceId,
              docId: made.id,
              formatVersion: docStartFormatVersion,
              kind: "sheets",
              blocks: [{ blockId: "sheet-1", kind: "table", text: "Budget\nRevenue\t42" }],
              editedAt: new Date(Date.now() + 60_000),
              snapshot: anchored,
            }),
          );
          const versions = yield* expectJson(
            yield* get(
              team,
              people.editor,
              withAllKinds(docVersionsPath(team.workspaceId, made.id)),
            ),
            200,
            DocVersionList,
          );
          const [version] = versions.versions;
          if (version === undefined) throw new Error("No version was kept.");
          const copy = yield* expectJson(
            yield* send(
              team,
              people.editor,
              "POST",
              withAllKinds(docVersionCopyPath(team.workspaceId, made.id, version.id)),
              {},
            ),
            200,
            Doc,
          );
          const [copied] = team.recordedDocRooms.seeds;
          assert.strictEqual(copied?.docId, copy.id);
          assert.isFalse(holdsAnchors(copied?.update ?? anchored, commentIds));
          assert.deepStrictEqual(
            workbookFromYjsUpdate(copied?.update ?? new Uint8Array()),
            workbookFromYjsUpdate(workbookToYjsUpdate(workbook)),
          );
        }),
      ),
    timeout,
  );
});
