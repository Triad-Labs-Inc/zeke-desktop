import { assert, describe, it } from "@effect/vitest";
import {
  applyWorkbookCommentAnchorToYDoc,
  readWorkbookCommentAnchors,
  workbookFromYjsUpdate,
  workbookRootNames,
  workbookToYjsUpdate,
} from "@zeke/doc-format/workbookEditing";
import { docSendDelayMillis } from "@zeke/doc-sync";
import { Doc } from "@zeke/shared";
import type { StudioSheetsWorkbook } from "@zeke/shared/studioSheets";
import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { afterEach } from "vitest";
import * as Y from "yjs";
import type { DocSessionEvent } from "../src/docsIpc.ts";
import { DocSync } from "../src/main/docs/DocSync.ts";
import type { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import { ada, settle } from "./accountsFakes.ts";
import { removeCacheFolders } from "./cacheFakes.ts";
import type { FakeDoc } from "./docsFakes.ts";
import { adaWorld, gracesDoc, openAsAda, run, type Setup, waitForState } from "./docSyncFakes.ts";
import { fakeDoc } from "./fakeDocs.ts";

/**
 * A workbook's unsent edits saved as a new private workbook after access
 * was removed (`DocSync.saveUnsentDocCopy`, `docRescue.ts`): the copy
 * keeps every sheet and cell, and none of the old workbook's comment
 * anchors, whose comments stay with the old workbook; edits whose anchors
 * cannot be left out make no copy at all.
 */

afterEach(removeCacheFolders);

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

const listedWorkbook = (doc: FakeDoc): Doc =>
  Schema.decodeSync(Doc)(
    fakeDoc(doc.id, doc.title, {
      kind: "sheets",
      spaceId: null,
      ownerId: doc.ownerId,
      ownerName: "Owner",
      isOwner: false,
      isShared: true,
      role: "edit",
    }),
  );

/** The id of the last snapshot's session the window heard. */
const sessionIdOf = (events: ReadonlyArray<DocSessionEvent>) => {
  const snapshot = events.findLast((event) => event.kind === "snapshot");
  if (snapshot?.kind !== "snapshot") throw new Error("No snapshot");
  return snapshot.sessionId;
};

/**
 * Grace's workbook "Budget", shared with Ada; Ada's window makes `edit`,
 * which the room never takes, then loses access. Runs `then` with the
 * workbook, which saves the edits as a copy unless `rescueStays`.
 */
const rescueWorkbook = (
  edit: Uint8Array,
  then: (setup: Setup, book: FakeDoc) => Effect.Effect<void, never, DocSync | Workspaces>,
  options: { readonly rescueStays?: boolean } = {},
) =>
  Effect.gen(function* () {
    const setup = adaWorld();
    const book = gracesDoc(setup, "edit");
    book.kind = "sheets";
    yield* run(setup, (events) =>
      Effect.gen(function* () {
        const docSync = yield* DocSync;
        setup.room.noAcks = true;
        yield* openAsAda(setup, book);
        yield* docSync.docsListed(ada.id, setup.engine, [listedWorkbook(book)]);
        yield* waitForState(events, "live", (state) => state.status === "live");
        yield* docSync.applyLocalUpdate(sessionIdOf(events), edit);
        yield* settle;
        yield* TestClock.adjust(docSendDelayMillis);
        yield* settle;
        yield* waitForState(events, "one unsent edit", (state) => state.unsentCount === 1);
        setup.room.setRole(book.id, ada.id, null);
        yield* waitForState(events, "access ended", (state) => state.status === "access-ended");
        setup.room.noAcks = false;
        yield* then(setup, book);
        yield* options.rescueStays === true
          ? waitForState(events, "rescue kept", (state) => state.hasUnsentRescue)
          : waitForState(events, "no rescue", (state) => !state.hasUnsentRescue);
      }),
    );
  });

const saveCopy = (setup: Setup, book: FakeDoc) =>
  Effect.gen(function* () {
    const docSync = yield* DocSync;
    return yield* docSync.saveUnsentDocCopy(ada.id, setup.engine, book.id, "Budget");
  });

describe("Saving a workbook's unsent edits as a new private workbook", () => {
  it.effect("leaves the old workbook's comment anchors out of the copy, keeping its cells", () => {
    const cellComment = "c0ffee00-1111-4222-8333-444444444444";
    const rangeComment = "c0ffee00-5555-4666-8777-888888888888";
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, workbookToYjsUpdate(workbook));
    assert.isNotNull(
      applyWorkbookCommentAnchorToYDoc(ydoc, { sheetId: "sheet-1", start: "B1" }, cellComment),
    );
    assert.isNotNull(
      applyWorkbookCommentAnchorToYDoc(
        ydoc,
        { sheetId: "sheet-1", start: "A1", end: "B2" },
        rangeComment,
      ),
    );
    assert.strictEqual(readWorkbookCommentAnchors(ydoc).size, 2);
    const edit = Y.encodeStateAsUpdate(ydoc);
    ydoc.destroy();
    return rescueWorkbook(edit, (setup, book) =>
      Effect.gen(function* () {
        const saved = yield* saveCopy(setup, book);
        if (saved.status !== "done") throw new Error(saved.message);
        assert.strictEqual(saved.value.doc.kind, "sheets");
        const copied = Y.encodeStateAsUpdate(setup.room.ydocOf(saved.value.doc.id));
        const copy = new Y.Doc();
        Y.applyUpdate(copy, copied);
        assert.isFalse(copy.share.has(workbookRootNames.commentAnchors));
        for (const id of [cellComment, rangeComment]) {
          assert.isFalse(Buffer.from(copied).toString("latin1").includes(id));
        }
        assert.deepStrictEqual(
          workbookFromYjsUpdate(copied),
          workbookFromYjsUpdate(workbookToYjsUpdate(workbook)),
        );
      }),
    );
  });

  it.effect("fails, making no copy, when the workbook's anchors cannot be left out", () => {
    // A second anchor of one writer without its first: Yjs keeps it waiting,
    // comment id and all, so the edits cannot be read without it.
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, workbookToYjsUpdate(workbook));
    const commentId = "c0ffee00-9999-4aaa-8bbb-cccccccccccc";
    assert.isNotNull(
      applyWorkbookCommentAnchorToYDoc(ydoc, { sheetId: "sheet-1", start: "A1" }, "first"),
    );
    const afterFirst = Y.encodeStateVector(ydoc);
    assert.isNotNull(
      applyWorkbookCommentAnchorToYDoc(ydoc, { sheetId: "sheet-1", start: "B1" }, commentId),
    );
    const edit = Y.encodeStateAsUpdate(ydoc, afterFirst);
    ydoc.destroy();
    return rescueWorkbook(
      edit,
      (setup, book) =>
        Effect.gen(function* () {
          const docsBefore = [...setup.routes.docs];
          const uploadsBefore = setup.routes.uploads.length;
          const failed = yield* saveCopy(setup, book);
          assert.deepStrictEqual(failed, {
            status: "error",
            message: "Zeke could not save a copy. Try again in a moment.",
          });
          assert.deepStrictEqual(
            setup.routes.docs.filter((doc) => !docsBefore.includes(doc)),
            [],
          );
          assert.strictEqual(setup.routes.uploads.length, uploadsBefore);
        }),
      { rescueStays: true },
    );
  });
});
