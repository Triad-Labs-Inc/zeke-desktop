import { describe, expect, it } from "vitest";
import {
  collectDeckImageIdsFromYjsUpdate,
  deckFormatVersionKey,
  deckFromYjsUpdate,
  deckRootNames,
  deckToYjsUpdate,
} from "@zeke/doc-format/deck";
import {
  addWhiteboardItems,
  whiteboardFormatVersionKey,
  whiteboardRootNames,
} from "@zeke/doc-format/whiteboard";
import {
  readWorkbookCommentAnchors,
  workbookFormatVersionKey,
  workbookFromYjsUpdate,
  workbookRootNames,
  workbookSearchTextMaxLength,
  workbookToYjsUpdate,
} from "@zeke/doc-format/workbook";
import type { DocCommentRequestAnchor } from "@zeke/shared";
import type { DocKind } from "@zeke/shared/docRules";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import { defaultStudioSlideTheme } from "@zeke/shared/studioSlides";
import * as Y from "yjs";
import { readCommentAnchorFor } from "../src/docs/docCommentAnchors.ts";
import { docKindFormats, readWholeState } from "../src/docs/docKindFormats.ts";

/** A workbook-like state: one cell in a Yjs map. */
const cell = () => {
  const doc = new Y.Doc();
  doc.getMap("cells").set("A1", "Revenue");
  return Y.encodeStateAsUpdate(doc);
};

describe("reading a whole state for a new doc's copy", () => {
  it("answers it without its anchors, with its images and link previews", () => {
    const update = cell();
    expect(readWholeState(docKindFormats.sheets, update)).toEqual({
      stripped: update,
      imageIds: [],
      previewUrls: [],
    });
  });

  it("refuses bytes Yjs cannot apply", () => {
    expect(readWholeState(docKindFormats.sheets, Uint8Array.from([255, 1, 2, 3]))).toBeNull();
  });

  it("refuses a state that grows past the size limit once its anchors are off", () => {
    const growing = {
      ...docKindFormats.doc,
      stripCommentAnchors: () => new Uint8Array(docMaxEncodedBytes + 1),
    };
    expect(readWholeState(growing, cell())).toBeNull();
    const atLimit = {
      ...docKindFormats.doc,
      stripCommentAnchors: () => new Uint8Array(docMaxEncodedBytes),
    };
    expect(readWholeState(atLimit, cell())?.stripped.byteLength).toBe(docMaxEncodedBytes);
  });
});

describe("a workbook's format", () => {
  const workbook = workbookToYjsUpdate({
    schemaVersion: 1,
    sheets: [
      {
        sheetId: "sheet-1",
        name: "Budget",
        index: 0,
        cells: {
          A1: { input: "Revenue", style: { bold: true } },
          B1: { input: "42" },
          C1: { input: "=B1*2" },
        },
      },
    ],
    charts: [],
  });

  it("reads its cell text into one block per sheet", () => {
    expect(docKindFormats.sheets.readBlocks(workbook)).toEqual([
      { blockId: "sheet-1", kind: "table", position: 0, text: "Budget\nRevenue\t42" },
    ]);
  });

  it("reads no blocks from Yjs that is not a workbook, and none from bytes that are not Yjs", () => {
    expect(docKindFormats.sheets.readBlocks(cell())).toEqual([]);
    expect(docKindFormats.sheets.readBlocks(Uint8Array.from([255, 1, 2, 3]))).toBeNull();
  });

  it("checks the stored format an update needs", () => {
    expect(docKindFormats.sheets.inspectUpdate(workbook)).toEqual({
      empty: false,
      requiredFormatVersion: 1,
    });
    const newer = new Y.Doc();
    // A version newer than this code knows would turn the workbook read-only for good.
    newer.getMap(workbookRootNames.meta).set(workbookFormatVersionKey(2), true);
    expect(docKindFormats.sheets.inspectUpdate(Y.encodeStateAsUpdate(newer))).toBeNull();
    expect(docKindFormats.sheets.inspectUpdate(Uint8Array.from([255, 1, 2, 3]))).toBeNull();
  });

  it("bounds the text it reads for search", () => {
    const cells = Object.fromEntries(
      Array.from({ length: 3_000 }, (_, index) => [`A${index + 1}`, { input: "x".repeat(60) }]),
    );
    const blocks = docKindFormats.sheets.readBlocks(
      workbookToYjsUpdate({
        schemaVersion: 1,
        sheets: [{ sheetId: "sheet-1", name: "Long", index: 0, cells }],
        charts: [],
      }),
    );
    expect(blocks?.[0]?.text.length).toBe(workbookSearchTextMaxLength);
  });

  it("is copied whole when it has no anchors, with no images or link previews", () => {
    expect(readWholeState(docKindFormats.sheets, workbook)).toEqual({
      stripped: workbook,
      imageIds: [],
      previewUrls: [],
    });
    expect(docKindFormats.sheets.commentAnchors).not.toBeNull();
    expect(docKindFormats.sheets.hasPublicPage).toBe(false);
  });

  it("is copied without its comment anchors", () => {
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, workbook);
    const commentId = "c0ffee00-1111-4222-8333-444444444444";
    const anchored = docKindFormats.sheets.commentAnchors!.apply(
      ydoc,
      { anchor: { kind: "cell", sheetId: "sheet-1", start: "C1", end: "A1" } },
      commentId,
    );
    expect(anchored).not.toBeNull();
    expect(readWorkbookCommentAnchors(ydoc).get(commentId)).toEqual({
      sheetId: "sheet-1",
      start: "A1",
      end: "C1",
    });
    const whole = readWholeState(docKindFormats.sheets, Y.encodeStateAsUpdate(ydoc));
    expect(whole).not.toBeNull();
    expect(whole!.imageIds).toEqual([]);
    expect(Buffer.from(whole!.stripped).toString("latin1")).not.toContain(commentId);
    expect(workbookFromYjsUpdate(whole!.stripped)).toEqual(workbookFromYjsUpdate(workbook));
  });

  it("anchors only a cell of a sheet it holds, never another kind's anchor", () => {
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, workbook);
    const before = Y.encodeStateAsUpdate(ydoc);
    const apply = docKindFormats.sheets.commentAnchors!.apply;
    const commentId = "c0ffee00-1111-4222-8333-444444444444";
    expect(
      apply(ydoc, { anchor: { kind: "cell", sheetId: "sheet-2", start: "A1" } }, commentId),
    ).toBeNull();
    expect(apply(ydoc, { anchor: { kind: "slide", slideId: "sheet-1" } }, commentId)).toBeNull();
    expect(
      apply(ydoc, { anchorStart: new Uint8Array([1]), anchorEnd: new Uint8Array([2]) }, commentId),
    ).toBeNull();
    expect(Y.encodeStateAsUpdate(ydoc)).toEqual(before);
  });
});

describe("a deck's format", () => {
  const imageId = "8b4c55d6-61ac-4c7a-9f56-1c0c3ab0f002";
  const deck = deckToYjsUpdate({
    schemaVersion: 2,
    width: 1280,
    height: 720,
    theme: defaultStudioSlideTheme,
    slides: [
      {
        id: "slide-1",
        title: "Kickoff",
        notes: "Mention the budget.",
        elements: [
          {
            id: "title",
            kind: "text",
            x: 0,
            y: 0,
            width: 600,
            height: 100,
            paragraphs: [{ runs: [{ text: "Launch " }, { text: "plan", bold: true }] }],
          },
          {
            id: "photo",
            kind: "image",
            x: 0,
            y: 200,
            width: 300,
            height: 200,
            assetId: imageId,
            alt: "Team photo",
          },
        ],
      },
    ],
  });

  it("reads its slides' text and notes into one block per slide", () => {
    expect(docKindFormats.slides.readBlocks(deck)).toEqual([
      {
        blockId: "slide-1",
        kind: "paragraph",
        position: 0,
        text: "Kickoff\nLaunch plan\nTeam photo\nMention the budget.",
      },
    ]);
  });

  it("reads no blocks from Yjs that is not a deck, and none from bytes that are not Yjs", () => {
    expect(docKindFormats.slides.readBlocks(cell())).toEqual([]);
    expect(docKindFormats.slides.readBlocks(Uint8Array.from([255, 1, 2, 3]))).toBeNull();
  });

  it("checks the stored format an update needs", () => {
    expect(docKindFormats.slides.inspectUpdate(deck)).toEqual({
      empty: false,
      requiredFormatVersion: 1,
    });
    const newer = new Y.Doc();
    // A version newer than this code knows would turn the deck read-only for good.
    newer.getMap(deckRootNames.meta).set(deckFormatVersionKey(2), true);
    expect(docKindFormats.slides.inspectUpdate(Y.encodeStateAsUpdate(newer))).toBeNull();
    expect(docKindFormats.slides.inspectUpdate(Uint8Array.from([255, 1, 2, 3]))).toBeNull();
  });

  it("is copied with its pictures' images, anchors comments, and has no public page", () => {
    expect(readWholeState(docKindFormats.slides, deck)).toEqual({
      stripped: deck,
      imageIds: [imageId],
      previewUrls: [],
    });
    const copiedId = "0f0f0f0f-1111-4222-8333-444444444444";
    const copied = docKindFormats.slides.rewriteImageIds(deck, new Map([[imageId, copiedId]]));
    expect(collectDeckImageIdsFromYjsUpdate(copied)).toEqual([copiedId]);
    expect(deckFromYjsUpdate(copied).slides[0]?.elements[1]).toMatchObject({ assetId: copiedId });
    expect(docKindFormats.slides.commentAnchors).not.toBeNull();
    expect(docKindFormats.slides.hasPublicPage).toBe(false);
  });

  it("is copied without its comment anchors", () => {
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, deck);
    const commentId = "c0ffee00-1111-4222-8333-444444444444";
    const anchored = docKindFormats.slides.commentAnchors!.apply(
      ydoc,
      { anchor: { kind: "slide", slideId: "slide-1", elementId: "photo" } },
      commentId,
    );
    expect(anchored).not.toBeNull();
    const whole = readWholeState(docKindFormats.slides, Y.encodeStateAsUpdate(ydoc));
    expect(whole?.imageIds).toEqual([imageId]);
    expect(Buffer.from(whole?.stripped ?? []).toString("latin1")).not.toContain(commentId);
    expect(deckFromYjsUpdate(whole?.stripped ?? deck)).toEqual(deckFromYjsUpdate(deck));
  });
});

const boardDoc = () => {
  const ydoc = new Y.Doc();
  addWhiteboardItems(ydoc, [
    { id: "note", type: "sticky", box: [0, 0, 10, 10], color: "yellow", text: "Ship it" },
  ]);
  return ydoc;
};

describe("a whiteboard's format", () => {
  it("reads its items' text, and never an empty copy of a board it cannot read", () => {
    const ydoc = boardDoc();
    const read = () => docKindFormats.whiteboard.readBlocks(Y.encodeStateAsUpdate(ydoc));
    expect(read()).toEqual([{ blockId: "note", kind: "paragraph", position: 0, text: "Ship it" }]);
    const items = ydoc.getMap<Y.Map<unknown>>(whiteboardRootNames.items);
    items.get("note")!.set("type", "hologram");
    expect(read()).toBeNull();
    items.delete("note");
    expect(read()).toEqual([]);
    expect(docKindFormats.whiteboard.readBlocks(Uint8Array.from([255, 1, 2, 3]))).toBeNull();
  });

  it("checks the stored format an update needs, and has no public page", () => {
    const update = Y.encodeStateAsUpdate(boardDoc());
    expect(docKindFormats.whiteboard.inspectUpdate(update)).toEqual({
      empty: false,
      requiredFormatVersion: 1,
    });
    const newer = new Y.Doc();
    newer.getMap(whiteboardRootNames.meta).set(whiteboardFormatVersionKey(2), true);
    expect(docKindFormats.whiteboard.inspectUpdate(Y.encodeStateAsUpdate(newer))).toBeNull();
    expect(docKindFormats.whiteboard.hasPublicPage).toBe(false);
  });

  it("anchors only on an item it holds, or a spot, never another kind's anchor", () => {
    const { apply } = docKindFormats.whiteboard.commentAnchors!;
    const ydoc = boardDoc();
    expect(apply(ydoc, { anchor: { kind: "board", place: { itemId: "gone" } } }, "c")).toBeNull();
    expect(apply(ydoc, { anchor: { kind: "slide", slideId: "note" } }, "c")).toBeNull();
    expect(
      apply(ydoc, { anchorStart: new Uint8Array([1]), anchorEnd: new Uint8Array([2]) }, "c"),
    ).toBeNull();
    expect(
      apply(ydoc, { anchor: { kind: "board", place: { itemId: "note" } } }, "c"),
    ).toBeInstanceOf(Uint8Array);
  });
});

const readerOf = (kind: DocKind) => (anchor: DocCommentRequestAnchor) =>
  readCommentAnchorFor(docKindFormats[kind].commentAnchors, anchor);

describe("a new comment's anchor, by kind", () => {
  const range = { start: btoa("\u0001\u0002"), end: btoa("\u0003") };
  const slide = { kind: "slide", slideId: "slide-1" } as const;
  const onCell = { kind: "cell", sheetId: "sheet-1", start: "B3" } as const;
  const onRange = { ...onCell, end: "D7" } as const;
  const readDoc = readerOf("doc");
  const readSlides = readerOf("slides");
  const readSheets = readerOf("sheets");

  it("is a text range on a prose doc, a slide anchor on a deck, and a cell on a workbook", () => {
    expect(readDoc(range)).toEqual({
      anchorStart: new Uint8Array([1, 2]),
      anchorEnd: new Uint8Array([3]),
    });
    expect(readDoc(slide)).toBe("other-kind");
    expect(readDoc({ start: "", end: "AQ==" })).toBe("invalid");

    expect(readSlides(slide)).toEqual({ anchor: slide });
    expect(readSlides({ ...slide, elementId: "title", range })).toEqual({
      anchor: {
        ...slide,
        elementId: "title",
        range: { start: new Uint8Array([1, 2]), end: new Uint8Array([3]) },
      },
    });
    expect(readSlides(range)).toBe("other-kind");

    expect(readSheets(onCell)).toEqual({ anchor: onCell });
    expect(readSheets(onRange)).toEqual({ anchor: onRange });
    expect(readSheets(slide)).toBe("other-kind");
    expect(readSheets(range)).toBe("other-kind");
    expect(readSheets({ start: "", end: "AQ==" })).toBe("other-kind");
    // A cell anchor on a prose doc or a deck.
    expect(readDoc(onCell)).toBe("other-kind");
    expect(readSlides(onRange)).toBe("other-kind");
  });

  it("is a cell or range of the workbook's room to check, built from its fields alone", () => {
    const anchor = { ...onRange, extra: "SECRET" } as DocCommentRequestAnchor;
    expect(readSheets(anchor)).toEqual({ anchor: onRange });
  });

  it("stands on blocks only in a prose doc", () => {
    expect(docKindFormats.doc.commentsOnBlocks).toBe(true);
    expect(docKindFormats.slides.commentsOnBlocks).toBe(false);
    expect(docKindFormats.sheets.commentsOnBlocks).toBe(false);
    expect(docKindFormats.whiteboard.commentsOnBlocks).toBe(false);
  });
});
