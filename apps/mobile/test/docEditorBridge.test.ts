// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { runInThisContext } from "node:vm";
import editorHtml from "virtual:doc-editor-html";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { base64ToBytes, bytesToBase64 } from "../src/lib/base64.ts";
import {
  blockChoices,
  createEditorOutbox,
  type EditorConfig,
  type EditorToNativeMessage,
  encodeMessage,
  type FormatCommand,
  type NativeToEditorMessage,
  readEditorToNative,
  readNativeToEditor,
  type ToolbarState,
} from "../src/lib/docEditorBridge.ts";
import { initialToolbarState } from "../src/lib/docFormattingModel.ts";
import { localCursorThrottleMs } from "@zeke/doc-editor";
import { docMaxCommentsPerDoc } from "@zeke/shared/docRules";
import { docPresenceColorOf } from "@zeke/shared/docPresence";
import {
  docMaxCursorConnections,
  docMaxCursorPositionLength,
  docMaxPresenceIdLength,
  docMaxPresenceNameLength,
} from "@zeke/shared/docSyncProtocol";

const editConfig: EditorConfig = {
  mode: "edit",
  showComments: true,
  theme: "light",
  placeholder: "Start writing…",
  title: "Fernhill launch plan",
  meta: "# launch",
};

const viewConfig: EditorConfig = { ...editConfig, mode: "view", showComments: false };
const commentConfig: EditorConfig = { ...editConfig, mode: "comment" };

/** A Y.Doc holding one paragraph per line, as the room would send it. */
const docWith = (...lines: ReadonlyArray<string>) => {
  const ydoc = new Y.Doc();
  ydoc.getXmlFragment("default").push(
    lines.map((line) => {
      const paragraph = new Y.XmlElement("paragraph");
      paragraph.insert(0, [new Y.XmlText(line)]);
      return paragraph;
    }),
  );
  return ydoc;
};

const textOf = (ydoc: Y.Doc) =>
  ydoc
    .getXmlFragment("default")
    .toArray()
    .map((node) =>
      node instanceof Y.XmlElement
        ? node
            .toArray()
            .map((child) => (child instanceof Y.XmlText ? child.toJSON() : ""))
            .join("")
        : "",
    )
    .join("\n");

const snapshotOf = (ydoc: Y.Doc, config: EditorConfig = editConfig): string =>
  encodeMessage({ type: "snapshot", update: bytesToBase64(Y.encodeStateAsUpdate(ydoc)), config });

describe("base64", () => {
  it("round-trips empty and short inputs with standard padding", () => {
    expect(bytesToBase64(new Uint8Array())).toBe("");
    expect(base64ToBytes("")).toEqual(new Uint8Array());
    expect(bytesToBase64(Uint8Array.of(0x66))).toBe("Zg==");
    expect(bytesToBase64(Uint8Array.of(0x66, 0x6f))).toBe("Zm8=");
    expect(bytesToBase64(Uint8Array.of(0x66, 0x6f, 0x6f))).toBe("Zm9v");
    expect(base64ToBytes("Zm8=")).toEqual(Uint8Array.of(0x66, 0x6f));
  });

  it("round-trips every byte value, and matches Node's encoder", () => {
    const bytes = Uint8Array.from({ length: 256 * 3 + 2 }, (_, index) => (index * 7) % 256);
    const text = bytesToBase64(bytes);
    expect(text).toBe(Buffer.from(bytes).toString("base64"));
    expect(base64ToBytes(text)).toEqual(bytes);
  });

  it("round-trips a multi-KB Yjs update", () => {
    const ydoc = docWith(
      ...Array.from({ length: 400 }, (_, index) => `Line ${String(index)} of the Fernhill plan`),
    );
    const update = Y.encodeStateAsUpdate(ydoc);
    expect(update.length).toBeGreaterThan(8_000);
    const back = base64ToBytes(bytesToBase64(update));
    expect(back).toEqual(update);
    const copy = new Y.Doc();
    Y.applyUpdate(copy, back!);
    expect(textOf(copy)).toBe(textOf(ydoc));
  });

  it("refuses anything that is not standard, padded base64", () => {
    for (const bad of ["Zg", "Zg=", "Z===", "Zm9v!A==", "Zm-v", "Zm_v", "=Zm9", "Zm9v\n", "Zé9v"]) {
      expect(base64ToBytes(bad)).toBeUndefined();
    }
  });
});

const anchorEnd = "AQIDBAUGBwgJ";

const boldHeading: ToolbarState = {
  ...initialToolbarState,
  block: "heading2",
  bold: true,
  canComment: true,
};

describe("reading messages", () => {
  it("reads every screen-to-editor message and refuses malformed ones", () => {
    const messages: ReadonlyArray<NativeToEditorMessage> = [
      { type: "snapshot", update: "AAA=", config: editConfig },
      { type: "update", update: "AQID" },
      { type: "config", config: { ...editConfig, theme: "dark" } },
      { type: "blur" },
    ];
    for (const message of messages) {
      expect(readNativeToEditor(encodeMessage(message))).toEqual(message);
    }
    for (const bad of [
      "not json",
      "[]",
      "null",
      '{"type":"update","update":"!!"}',
      '{"type":"snapshot","update":"AAA="}',
      `{"type":"config","config":${JSON.stringify({ ...editConfig, mode: "owner" })}}`,
      `{"type":"config","config":${JSON.stringify({ ...editConfig, theme: "sepia" })}}`,
      `{"type":"config","config":${JSON.stringify({ ...editConfig, showComments: "yes" })}}`,
      '{"type":"presence"}',
    ]) {
      expect(readNativeToEditor(bad)).toBeUndefined();
    }
  });

  it("reads every editor-to-screen message and refuses malformed ones", () => {
    const messages: ReadonlyArray<EditorToNativeMessage> = [
      { type: "ready" },
      { type: "update", update: "AQID" },
      { type: "openLink", href: "https://fernhill.example/plan" },
      { type: "rename", title: "Fernhill launch plan v2" },
      { type: "focus", focused: true, body: false },
      { type: "error", reason: "render" },
    ];
    for (const message of messages) {
      expect(readEditorToNative(encodeMessage(message))).toEqual(message);
    }
    for (const bad of [
      '{"type":"update","update":"AQI"}',
      '{"type":"update","update":"A=QI"}',
      '{"type":"update","update":"AQ-_"}',
      '{"type":"openLink","href":""}',
      `{"type":"openLink","href":"${"a".repeat(5000)}"}`,
      '{"type":"rename","title":7}',
      '{"type":"focus","focused":"yes"}',
      '{"type":"error","reason":"Fernhill launch plan text"}',
      '{"type":"error","reason":"message"}',
      '{"type":"cursor"}',
    ]) {
      expect(readEditorToNative(bad)).toBeUndefined();
    }
  });

  it("reads every formatting and comment message from the screen", () => {
    const messages: ReadonlyArray<NativeToEditorMessage> = [
      ...(["bold", "italic", "strike", "code"] as const).map((mark): NativeToEditorMessage => ({
        type: "command",
        command: { kind: "mark", mark },
      })),
      ...blockChoices.map((block): NativeToEditorMessage => ({
        type: "command",
        command: { kind: "block", block },
      })),
      { type: "command", command: { kind: "setLink", href: "fernhill.example" } },
      { type: "command", command: { kind: "unsetLink" } },
      { type: "requestComment" },
      { type: "draftComment", range: { from: 3, to: 9 } },
      { type: "draftComment", range: null },
    ];
    for (const message of messages) {
      expect(readNativeToEditor(encodeMessage(message))).toEqual(message);
    }
    for (const bad of [
      '{"type":"command"}',
      '{"type":"command","command":{"kind":"mark","mark":"underline"}}',
      '{"type":"command","command":{"kind":"block","block":"heading4"}}',
      '{"type":"command","command":{"kind":"setLink"}}',
      `{"type":"command","command":{"kind":"setLink","href":"${"a".repeat(5000)}"}}`,
      '{"type":"command","command":{"kind":"run","script":"alert(1)"}}',
      '{"type":"draftComment"}',
      '{"type":"draftComment","range":{"from":9,"to":3}}',
      '{"type":"draftComment","range":{"from":-1,"to":3}}',
      '{"type":"draftComment","range":{"from":1.5,"to":3}}',
    ]) {
      expect(readNativeToEditor(bad)).toBeUndefined();
    }
  });

  it("reads every formatting and comment message from the page", () => {
    const messages: ReadonlyArray<EditorToNativeMessage> = [
      { type: "focus", focused: true, body: true },
      { type: "toolbarState", state: boldHeading },
      { type: "toolbarState", state: { ...initialToolbarState, link: "https://fernhill.example" } },
      {
        type: "commentRequested",
        selection: {
          from: 9,
          to: 16,
          text: "Freight",
          anchor: { start: anchorEnd, end: anchorEnd },
        },
      },
      { type: "commentRequested", selection: { from: 1, to: 4, text: "Kes", anchor: null } },
      { type: "commentUnavailable", reason: "empty" },
      { type: "commentUnavailable", reason: "code" },
      { type: "copyText", text: "Ship on Monday.\nTell the team." },
      { type: "linkRejected", message: "That link can’t be used." },
    ];
    for (const message of messages) {
      expect(readEditorToNative(encodeMessage(message))).toEqual(message);
    }
    // Older WebView messages omitting `inTable` default cleanly to `false`.
    const { inTable: _omit, ...legacyToolbarState } = boldHeading;
    expect(
      readEditorToNative(JSON.stringify({ type: "toolbarState", state: legacyToolbarState })),
    ).toEqual({ type: "toolbarState", state: { ...boldHeading, inTable: false } });
    for (const bad of [
      '{"type":"focus","focused":true}',
      `{"type":"toolbarState","state":${JSON.stringify({ ...boldHeading, block: "divider" })}}`,
      `{"type":"toolbarState","state":${JSON.stringify({ ...boldHeading, block: "table" })}}`,
      `{"type":"toolbarState","state":${JSON.stringify({ ...boldHeading, inTable: "yes" })}}`,
      `{"type":"toolbarState","state":${JSON.stringify({ ...boldHeading, bold: "yes" })}}`,
      `{"type":"toolbarState","state":${JSON.stringify({ ...boldHeading, link: 7 })}}`,
      '{"type":"commentRequested","selection":{"from":4,"to":4,"text":"","anchor":null}}',
      '{"type":"commentRequested","selection":{"from":1,"to":4,"text":"Kes"}}',
      `{"type":"commentRequested","selection":{"from":1,"to":4,"text":"Kes","anchor":{"start":"!!","end":"${anchorEnd}"}}}`,
      `{"type":"commentRequested","selection":{"from":1,"to":4,"text":"${"a".repeat(1001)}","anchor":null}}`,
      '{"type":"commentUnavailable","reason":"Kestrel Freight"}',
      '{"type":"copyText","text":7}',
      '{"type":"linkRejected"}',
    ]) {
      expect(readEditorToNative(bad)).toBeUndefined();
    }
  });
});

const priyaCursor = {
  connectionId: "conn-priya",
  userId: "priyaUser02",
  name: "Priya",
  anchor: "AQID",
  head: "BAUG",
};

/** A `cursors` message, as JSON, with whatever it is given. */
const listOf = (...cursors: ReadonlyArray<unknown>) => JSON.stringify({ type: "cursors", cursors });

/** A base64 Yjs relative position at `index` in the room's first paragraph. */
const positionIn = (room: Y.Doc, index: number) => {
  const paragraph = room.getXmlFragment("default").get(0);
  const text = paragraph instanceof Y.XmlElement ? paragraph.get(0) : undefined;
  if (!(text instanceof Y.XmlText)) throw new Error("No text in the room.");
  return bytesToBase64(
    Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(text, index)),
  );
};
const cursorsOf = (cursors: ReadonlyArray<typeof priyaCursor>) =>
  encodeMessage({ type: "cursors", cursors });
/** Past the editor's ten-a-second pace for the person's own cursor. */
const afterThrottle = () =>
  new Promise<void>((resolve) => setTimeout(resolve, localCursorThrottleMs + 50));

describe("presence messages", () => {
  it("reads the others' cursors from the screen, refusing any that is malformed or unbounded", () => {
    const messages: ReadonlyArray<NativeToEditorMessage> = [
      { type: "cursors", cursors: [] },
      { type: "cursors", cursors: [priyaCursor, { ...priyaCursor, connectionId: "conn-2" }] },
    ];
    for (const message of messages) {
      expect(readNativeToEditor(encodeMessage(message))).toEqual(message);
    }
    for (const bad of [
      '{"type":"cursors"}',
      '{"type":"cursors","cursors":{}}',
      listOf({ ...priyaCursor, anchor: null }),
      listOf({ ...priyaCursor, head: "!!" }),
      listOf({ ...priyaCursor, anchor: "A".repeat(docMaxCursorPositionLength + 1) }),
      listOf({ ...priyaCursor, connectionId: "" }),
      listOf({ ...priyaCursor, userId: "u".repeat(docMaxPresenceIdLength + 1) }),
      listOf({ ...priyaCursor, name: "n".repeat(docMaxPresenceNameLength + 1) }),
      listOf({ ...priyaCursor, name: 7 }),
      listOf(priyaCursor, "Priya"),
      listOf(...Array.from({ length: docMaxCursorConnections + 1 }, () => priyaCursor)),
    ]) {
      expect(readNativeToEditor(bad)).toBeUndefined();
    }
  });

  it("reads the page's own cursor, both positions or neither", () => {
    const messages: ReadonlyArray<EditorToNativeMessage> = [
      { type: "cursor", anchor: "AQID", head: "BAUG" },
      { type: "cursor", anchor: null, head: null },
    ];
    for (const message of messages) {
      expect(readEditorToNative(encodeMessage(message))).toEqual(message);
    }
    for (const bad of [
      '{"type":"cursor","anchor":"AQID"}',
      '{"type":"cursor","anchor":"AQID","head":null}',
      '{"type":"cursor","anchor":"!!","head":"AQID"}',
      '{"type":"cursor","anchor":"","head":""}',
      `{"type":"cursor","anchor":"${"A".repeat(docMaxCursorPositionLength + 4)}","head":"AQID"}`,
      '{"type":"cursor","anchor":3,"head":4}',
    ]) {
      expect(readEditorToNative(bad)).toBeUndefined();
    }
  });
});

const commentA = "7a1d2c3e-4b5f-4a6b-8c7d-9e0f1a2b3c4d";
const commentB = "8b2e3d4f-5c6a-4b7c-9d8e-0f1a2b3c4d5e";

/** A paragraph an agent's run changed, as the page draws it. */
const changeMark = {
  key: "0",
  kind: "changed",
  blockId: "12:3",
  before: { type: "paragraph", content: [{ type: "text", text: "Ship on Monday." }] },
  above: ["12:1"],
  below: [],
  group: "run-1",
  by: "Claude Code",
  isOpen: true,
  canCopy: false,
} as const;

/** A `comments` message, as JSON, with whatever it is given. */
const commentsJsonOf = (openIds: unknown, activeId: unknown) =>
  JSON.stringify({ type: "comments", openIds, activeId });

/** The comments the page draws: these open ones, and the selected one. */
const commentsOf = (
  openIds: ReadonlyArray<string>,
  activeId: string | null = null,
  blocks: ReadonlyArray<{
    readonly blockId: string;
    readonly commentIds: ReadonlyArray<string>;
  }> = [],
) => encodeMessage({ type: "comments", openIds, activeId, blocks });

/**
 * "Kestrel Freight ships on Friday" with "Kestrel" and "ships" marked as
 * comments A and B, as the doc's room marks them (the page never does).
 */
const commentedDoc = () => {
  const room = new Y.Doc();
  const line = new Y.XmlElement("paragraph");
  const words = new Y.XmlText();
  words.insert(0, "Kestrel Freight ships on Friday");
  words.format(0, 7, { comment: { commentId: commentA } });
  words.format(16, 5, { comment: { commentId: commentB } });
  line.insert(0, [words]);
  room.getXmlFragment("default").push([line]);
  return room;
};
const commented = (commentId: string) =>
  [...(body()?.querySelectorAll<HTMLElement>("[data-comment-id]") ?? [])].find(
    (element) => element.getAttribute("data-comment-id") === commentId,
  );
const tap = (element: Element | undefined) => {
  element?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  element?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
};

describe("comment messages", () => {
  it("reads the comments to draw and the comment to scroll to, refusing anything else", () => {
    const messages: ReadonlyArray<NativeToEditorMessage> = [
      { type: "comments", openIds: [], activeId: null, blocks: [] },
      { type: "comments", openIds: [commentA, commentB], activeId: commentB, blocks: [] },
      {
        type: "comments",
        openIds: [commentA, commentB],
        activeId: null,
        blocks: [{ blockId: "img-1", commentIds: [commentB] }],
      },
      { type: "scrollToComment", commentId: commentA },
      { type: "changeMarks", marks: [] },
      { type: "changeMarks", marks: [changeMark, { ...changeMark, blockId: null, before: null }] },
      { type: "scrollToChange", group: "run-1" },
    ];
    for (const message of messages) {
      expect(readNativeToEditor(encodeMessage(message))).toEqual(message);
    }
    for (const bad of [
      '{"type":"comments"}',
      commentsJsonOf([commentA], undefined),
      commentsJsonOf({}, null),
      commentsJsonOf(["c-9"], null),
      commentsJsonOf([commentA, 7], null),
      commentsJsonOf([`${commentA}"]`], null),
      commentsJsonOf([commentA], "<script>"),
      commentsOf(
        Array.from({ length: docMaxCommentsPerDoc + 1 }, () => commentA),
        null,
      ),
      '{"type":"changeMarks"}',
      `{"type":"changeMarks","marks":[${JSON.stringify({ ...changeMark, kind: "burnt" })}]}`,
      `{"type":"changeMarks","marks":[${JSON.stringify({ ...changeMark, above: [7] })}]}`,
      `{"type":"changeMarks","marks":[${JSON.stringify({ ...changeMark, isOpen: "yes" })}]}`,
      '{"type":"scrollToChange"}',
      '{"type":"scrollToComment"}',
      '{"type":"scrollToComment","commentId":"[data-comment-id]"}',
    ]) {
      expect(readNativeToEditor(bad)).toBeUndefined();
    }
  });

  it("reads a tapped comment from the page only by its id", () => {
    expect(
      readEditorToNative(encodeMessage({ type: "commentSelected", commentId: commentA })),
    ).toEqual({ type: "commentSelected", commentId: commentA });
    for (const bad of [
      '{"type":"commentSelected"}',
      '{"type":"commentSelected","commentId":7}',
      '{"type":"commentSelected","commentId":"Kestrel Freight"}',
    ]) {
      expect(readEditorToNative(bad)).toBeUndefined();
    }
  });
});

const imageA = "5f0c6a7e-8a3b-4c51-9b7e-2d4f1e6a9c10";
const imageB = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
const pageA = "c0ffee00-1234-4abc-9def-0123456789ab";
/** A tiny PNG's `data:` address, as the screen sends one. */
const pngDataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAAAwCAYAAAAAAAAA";
const imageInfoA = {
  blockId: "img-1",
  imageId: imageA,
  width: 800,
  height: 600,
  widthPercent: null,
  align: "center",
  caption: "Bay 4 van",
  alt: "",
  openCommentCount: 0,
} as const;
const previewA = {
  pageId: pageA,
  url: "https://kestrel.example/fleet",
  state: "ready",
  siteName: "Kestrel Freight",
  title: "Kestrel Freight — Fleet",
  description: "Vans and lorries.",
  hasImage: true,
  hasIcon: false,
  imageWidth: 1200,
  imageHeight: 630,
} as const;

describe("image and link preview messages", () => {
  it("reads every media message from the screen, refusing any other address than data:", () => {
    const messages: ReadonlyArray<NativeToEditorMessage> = [
      { type: "image", imageId: imageA, dataUrl: pngDataUrl },
      { type: "image", imageId: imageA, dataUrl: null },
      { type: "linkPreview", kind: "read", url: previewA.url, preview: previewA },
      { type: "linkPreview", kind: "resolve", url: previewA.url, preview: null },
      {
        type: "linkPreview",
        kind: "read",
        url: previewA.url,
        preview: {
          pageId: "",
          url: previewA.url,
          state: "loading",
          hasImage: false,
          hasIcon: false,
        },
      },
      { type: "picture", pageId: pageA, picture: "icon", dataUrl: pngDataUrl },
      { type: "picture", pageId: pageA, picture: "image", dataUrl: null },
      { type: "insertImage", image: { id: imageA, width: 800, height: 600 } },
      { type: "replaceImage", blockId: "img-1", image: { id: imageB, width: 640, height: 480 } },
      { type: "updateImage", blockId: "img-1", patch: { caption: "Bay 5", widthPercent: null } },
      { type: "updateImage", blockId: "img-1", patch: { align: "right", alt: "A van" } },
      { type: "deleteBlock", blockId: "img-1" },
      { type: "draftBlockComment", blockId: "img-1" },
      { type: "draftBlockComment", blockId: null },
    ];
    for (const message of messages) {
      expect(readNativeToEditor(encodeMessage(message))).toEqual(message);
    }
    for (const bad of [
      { type: "image", imageId: imageA, dataUrl: "https://evil.example/a.png" },
      { type: "image", imageId: imageA, dataUrl: "http://evil.example/a.png" },
      { type: "image", imageId: imageA, dataUrl: "data:image/svg+xml;base64,PHN2Zz4=" },
      { type: "image", imageId: imageA, dataUrl: "data:text/html;base64,PGI+" },
      { type: "image", imageId: imageA, dataUrl: "data:image/png;base64,not base64!" },
      { type: "image", imageId: "../../etc", dataUrl: null },
      { type: "picture", pageId: pageA, picture: "favicon", dataUrl: null },
      { type: "picture", pageId: pageA, picture: "icon", dataUrl: "blob:https://x/1" },
      { type: "linkPreview", kind: "fetch", url: previewA.url, preview: null },
      {
        type: "linkPreview",
        kind: "read",
        url: previewA.url,
        preview: { ...previewA, pageId: "" },
      },
      { type: "linkPreview", kind: "read", url: "", preview: null },
      { type: "insertImage", image: { id: imageA, width: 0, height: 600 } },
      { type: "insertImage", image: { id: "image", width: 1, height: 1 } },
      { type: "replaceImage", blockId: "img 1", image: { id: imageA, width: 1, height: 1 } },
      { type: "updateImage", blockId: "img-1", patch: {} },
      { type: "updateImage", blockId: "img-1", patch: { widthPercent: 7 } },
      { type: "updateImage", blockId: "img-1", patch: { align: "justify" } },
      { type: "updateImage", blockId: "img-1", patch: { caption: "x".repeat(2001) } },
      { type: "deleteBlock", blockId: "[data-block-id]" },
      // Native never scrolls to a block by its id: an image's comment scrolls to it.
      { type: "scrollToBlock", blockId: "img-1" },
    ]) {
      expect(readNativeToEditor(JSON.stringify(bad))).toBeUndefined();
    }
  });

  it("reads every media message from the page, by ids and links only", () => {
    const messages: ReadonlyArray<EditorToNativeMessage> = [
      { type: "imageRequested", imageId: imageA },
      { type: "linkPreviewRequested", url: previewA.url },
      { type: "linkPreviewResolveRequested", url: previewA.url },
      { type: "pictureRequested", pageId: pageA, picture: "image" },
      { type: "imageTapped", image: imageInfoA },
      {
        type: "imageTapped",
        image: { ...imageInfoA, width: null, height: null, widthPercent: 60 },
      },
      { type: "blockCommentRequested", blockId: "img-1", quote: "Bay 4 van" },
    ];
    for (const message of messages) {
      expect(readEditorToNative(encodeMessage(message))).toEqual(message);
    }
    for (const bad of [
      { type: "imageRequested", imageId: "img" },
      { type: "linkPreviewRequested", url: "x".repeat(2001) },
      { type: "pictureRequested", pageId: pageA, picture: "favicon" },
      { type: "imageTapped", image: { ...imageInfoA, blockId: "a b" } },
      { type: "imageTapped", image: { ...imageInfoA, widthPercent: 140 } },
      { type: "imageTapped", image: { ...imageInfoA, openCommentCount: -1 } },
      { type: "imageTapped", image: { ...imageInfoA, align: "middle" } },
      { type: "blockCommentRequested", blockId: "img-1" },
      { type: "blockCommentRequested", blockId: "img-1", quote: "x".repeat(1001) },
    ]) {
      expect(readEditorToNative(JSON.stringify(bad))).toBeUndefined();
    }
  });

  it("reads comments without blocks from an older screen as none", () => {
    expect(readNativeToEditor(commentsJsonOf([commentA], null))).toEqual({
      type: "comments",
      openIds: [commentA],
      activeId: null,
      blocks: [],
    });
    for (const blocks of [
      [{ blockId: "img-1", commentIds: [] }],
      [{ blockId: "img 1", commentIds: [commentA] }],
      [{ blockId: "img-1", commentIds: ["c-1"] }],
      {},
    ]) {
      expect(
        readNativeToEditor(
          JSON.stringify({ type: "comments", openIds: [], activeId: null, blocks }),
        ),
      ).toBeUndefined();
    }
  });

  it("keeps the latest block draft waiting past a snapshot, and drops media answers", () => {
    const posted: Array<string> = [];
    const outbox = createEditorOutbox((text) => posted.push(text));
    outbox.send({ type: "draftBlockComment", blockId: "img-1" });
    outbox.send({ type: "image", imageId: imageA, dataUrl: null });
    outbox.send({ type: "snapshot", update: "AAA=", config: editConfig });
    expect(outbox.pending()).toEqual([
      { type: "snapshot", update: "AAA=", config: editConfig },
      { type: "draftBlockComment", blockId: "img-1" },
    ]);
  });
});

describe("the screen's outbox", () => {
  it("keeps the latest changes to draw past a snapshot, and scrolls to one after both", () => {
    const outbox = createEditorOutbox(() => undefined);
    outbox.send({ type: "scrollToChange", group: "run-1" });
    outbox.send({ type: "changeMarks", marks: [] });
    outbox.send({ type: "changeMarks", marks: [changeMark] });
    outbox.send({ type: "snapshot", update: "AAA=", config: editConfig });
    expect(outbox.pending()).toEqual([
      { type: "snapshot", update: "AAA=", config: editConfig },
      { type: "changeMarks", marks: [changeMark] },
      { type: "scrollToChange", group: "run-1" },
    ]);
  });

  it("keeps only the latest comments waiting, past a snapshot, which they outlive", () => {
    const posted: Array<string> = [];
    const outbox = createEditorOutbox((text) => posted.push(text));
    outbox.send({ type: "comments", openIds: [commentA], activeId: null, blocks: [] });
    outbox.send({
      type: "comments",
      openIds: [commentA, commentB],
      activeId: commentB,
      blocks: [],
    });
    outbox.send({ type: "snapshot", update: "AAA=", config: editConfig });
    expect(outbox.pending()).toEqual([
      { type: "snapshot", update: "AAA=", config: editConfig },
      { type: "comments", openIds: [commentA, commentB], activeId: commentB, blocks: [] },
    ]);
    outbox.ready();
    expect(posted.map((text) => readNativeToEditor(text)?.type)).toEqual(["snapshot", "comments"]);
  });

  it("keeps the latest scroll waiting past a snapshot, and sends it after the doc and its comments", () => {
    const posted: Array<string> = [];
    const outbox = createEditorOutbox((text) => posted.push(text));
    outbox.send({ type: "scrollToComment", commentId: commentA });
    outbox.send({ type: "scrollToComment", commentId: commentB });
    outbox.send({ type: "snapshot", update: "AAA=", config: editConfig });
    outbox.send({
      type: "comments",
      openIds: [commentA, commentB],
      activeId: commentB,
      blocks: [],
    });
    expect(outbox.pending()).toEqual([
      { type: "snapshot", update: "AAA=", config: editConfig },
      { type: "comments", openIds: [commentA, commentB], activeId: commentB, blocks: [] },
      { type: "scrollToComment", commentId: commentB },
    ]);
    outbox.ready();
    expect(posted.map((text) => readNativeToEditor(text))).toEqual([
      { type: "snapshot", update: "AAA=", config: editConfig },
      { type: "comments", openIds: [commentA, commentB], activeId: commentB, blocks: [] },
      { type: "scrollToComment", commentId: commentB },
    ]);

    // A page that loads again scrolls nowhere until asked again.
    outbox.reset();
    outbox.send({ type: "scrollToComment", commentId: commentA });
    outbox.reset();
    expect(outbox.pending()).toEqual([]);
  });

  it("holds messages until ready, keeping only the latest snapshot and what follows it", () => {
    const posted: Array<string> = [];
    const outbox = createEditorOutbox((text) => posted.push(text));
    outbox.send({ type: "update", update: "AQID" });
    outbox.send({ type: "snapshot", update: "AAA=", config: editConfig });
    outbox.send({ type: "update", update: "BAUG" });
    outbox.send({ type: "snapshot", update: "AAE=", config: editConfig });
    outbox.send({ type: "update", update: "BwgJ" });
    outbox.send({ type: "config", config: { ...editConfig, theme: "dark" } });
    expect(posted).toEqual([]);
    expect(outbox.pending()).toEqual([
      { type: "snapshot", update: "AAE=", config: { ...editConfig, theme: "dark" } },
      { type: "update", update: "BwgJ" },
    ]);

    outbox.ready();
    expect(posted.map((text) => readNativeToEditor(text)?.type)).toEqual(["snapshot", "update"]);
    outbox.send({ type: "update", update: "CgsM" });
    expect(posted).toHaveLength(3);
  });

  it("keeps the latest cursors waiting, even past a snapshot, which they outlive", () => {
    const posted: Array<string> = [];
    const outbox = createEditorOutbox((text) => posted.push(text));
    outbox.send({ type: "cursors", cursors: [priyaCursor] });
    outbox.send({ type: "update", update: "AQID" });
    outbox.send({ type: "cursors", cursors: [] });
    outbox.send({ type: "snapshot", update: "AAA=", config: editConfig });
    outbox.send({ type: "config", config: viewConfig });
    expect(outbox.pending()).toEqual([
      { type: "snapshot", update: "AAA=", config: viewConfig },
      { type: "cursors", cursors: [] },
    ]);
    outbox.ready();
    expect(posted.map((text) => readNativeToEditor(text)?.type)).toEqual(["snapshot", "cursors"]);
  });

  it("keeps only the latest config when no snapshot waits, and holds again after a reset", () => {
    const posted: Array<string> = [];
    const outbox = createEditorOutbox((text) => posted.push(text));
    outbox.send({ type: "config", config: editConfig });
    outbox.send({ type: "config", config: viewConfig });
    expect(outbox.pending()).toEqual([{ type: "config", config: viewConfig }]);
    outbox.ready();
    expect(posted).toHaveLength(1);

    outbox.reset();
    outbox.send({ type: "update", update: "AQID" });
    expect(posted).toHaveLength(1);
    expect(outbox.pending()).toEqual([{ type: "update", update: "AQID" }]);
  });
});

describe("the page Metro serves", () => {
  it("is one self-contained HTML document that loads nothing from the network", () => {
    expect(editorHtml.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(editorHtml).toContain("default-src 'none'");
    // Images, previews' pictures included, draw from data: addresses only: never the network.
    const policy = /http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(editorHtml)?.[1];
    expect(policy).toContain("img-src data:");
    expect(policy).not.toMatch(/https?:|blob:|\*|connect-src|'self'/);
    expect(editorHtml).not.toMatch(/<(link|iframe)\b/i);
    expect(editorHtml).not.toMatch(/<script[^>]+src=/i);
    expect(editorHtml).not.toMatch(/url\(\s*["']?https?:/i);
    expect(editorHtml).not.toMatch(/@import/i);
    // One script and one style element: nothing closes either early.
    expect(editorHtml.match(/<\/script>/gi)).toHaveLength(1);
    expect(editorHtml.match(/<\/style>/gi)).toHaveLength(1);
  });

  it("runs only its own script, named by its hash, which holds nothing the HTML parser reads", () => {
    const script = /<script>([\s\S]*)<\/script>/.exec(editorHtml)?.[1] ?? "";
    expect(script).not.toMatch(/<!--|<\/?script/i);
    const policy = /http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(editorHtml)?.[1];
    const hash = createHash("sha256").update(script, "utf8").digest("base64");
    expect(policy?.split("; ")).toEqual([
      "default-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      `script-src 'sha256-${hash}'`,
      "style-src 'unsafe-inline'",
      "img-src data:",
      "font-src data:",
    ]);
  });
});

/** What the tests use of the Tiptap editor the page puts on its body's element. */
interface PageEditorNode {
  readonly type: { readonly name: string };
  readonly textContent: string;
  readonly firstChild: { readonly content: { readonly size: number } } | null;
}

interface PageEditor {
  readonly state: {
    readonly doc: {
      readonly content: { readonly size: number };
      readonly descendants: (f: (node: PageEditorNode, pos: number) => boolean | undefined) => void;
    };
    readonly selection: { readonly from: number; readonly to: number };
  };
  readonly commands: {
    readonly insertContent: (text: string) => boolean;
    readonly insertContentAt: (position: number, text: string) => boolean;
    readonly setTextSelection: (
      position: number | { readonly from: number; readonly to: number },
    ) => boolean;
  };
}

const isPageEditor = (value: unknown): value is PageEditor =>
  typeof value === "object" && value !== null && "commands" in value && "state" in value;

const root = () => document.getElementById("root")!;
const body = () => root().querySelector(".ProseMirror");
const send = (text: string) => window.dispatchEvent(new MessageEvent("message", { data: text }));
const editor = (): PageEditor => {
  const found: unknown = Reflect.get(body() ?? {}, "editor");
  if (!isPageEditor(found)) throw new Error("The editor is not on the page.");
  return found;
};
/** A paragraph of "See " and a link to `href` on "Fernhill site". */
const linkedDoc = (href: string) => {
  const room = new Y.Doc();
  const line = new Y.XmlElement("paragraph");
  const words = new Y.XmlText();
  words.insert(0, "See ");
  words.insert(4, "Fernhill site", { link: { href } });
  line.insert(0, [words]);
  room.getXmlFragment("default").push([line]);
  return room;
};
const linkChip = () => root().querySelector<HTMLElement>(".zeke-link-chip");
const linkChipOpen = () => linkChip()?.querySelector("button");
/** The body, focused or blurred as a tap does (Tiptap's own focus waits for a frame jsdom never draws). */
const bodyElement = () => {
  const found = body();
  if (!(found instanceof HTMLElement)) throw new Error("The body is not on the page.");
  return found;
};
/** The page's first text node in the body. */
const firstText = () => {
  const found = document.createTreeWalker(bodyElement(), NodeFilter.SHOW_TEXT).nextNode();
  if (!(found instanceof Text)) throw new Error("The body has no text.");
  return found;
};
/** Selects `start`..`end` of the first block's text on the page, as a long-press does. */
const selectOnPage = (start: number, end: number) => {
  const text = firstText();
  document.getSelection()?.setBaseAndExtent(text, start, text, end);
};
const command = (next: FormatCommand) => send(encodeMessage({ type: "command", command: next }));

/** Where a comment anchor's end points in the room's copy: the text, and the index in it. */
const anchorIn = (room: Y.Doc, base64: string) => {
  const bytes = base64ToBytes(base64);
  if (bytes === undefined) throw new Error("The anchor is not base64.");
  const absolute = Y.createAbsolutePositionFromRelativePosition(
    Y.decodeRelativePosition(bytes),
    room,
  );
  return {
    text: absolute?.type instanceof Y.XmlText ? absolute.type.toJSON() : undefined,
    index: absolute?.index,
  };
};
/** Lets the page post the edits of this task. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** A doc with a line, an image block and a link preview block, as the room would send it. */
const mediaDoc = (image: Record<string, unknown> = {}, url = "https://fernhill.example/depot") => {
  const room = new Y.Doc();
  const line = new Y.XmlElement("paragraph");
  line.insert(0, [new Y.XmlText("Fernhill depot")]);
  const figure = new Y.XmlElement("docImage");
  const attrs: Record<string, string | number> = {
    blockId: "img-1",
    imageId: imageA,
    width: 800,
    height: 600,
    align: "center",
    caption: "Bay 4 van",
    alt: "",
    ...image,
  };
  for (const [key, value] of Object.entries(attrs)) {
    // Sizes are numbers in the doc, as the editor writes them; Yjs's typing says text only.
    // oxlint-disable-next-line typescript/unbound-method -- applied with `figure` as `this`.
    Reflect.apply(figure.setAttribute, figure, [key, value]);
  }
  const card = new Y.XmlElement("docLinkPreview");
  card.setAttribute("blockId", "lp-1");
  card.setAttribute("url", url);
  room.getXmlFragment("default").push([line, figure, card]);
  return room;
};
const imageElement = () => root().querySelector<HTMLImageElement>(".zeke-doc-image__img");
/** The room's copy's image blocks, with their attributes, after the page's edits. */
const imagesIn = (room: Y.Doc) =>
  room
    .getXmlFragment("default")
    .toArray()
    .flatMap((node) =>
      node instanceof Y.XmlElement && node.nodeName === "docImage" ? [node.getAttributes()] : [],
    );

/**
 * The page Metro serves, run in jsdom as the WebView runs it: its one
 * script, bundled with one React and one Yjs, talks to a fake
 * `ReactNativeWebView` and hears the screen's messages as `message` events.
 */
describe("the editor's page", () => {
  const posted: Array<EditorToNativeMessage> = [];
  const updates = () =>
    posted.flatMap((message) =>
      message.type === "update" ? [base64ToBytes(message.update)!] : [],
    );

  beforeAll(() => {
    // jsdom does no layout; ProseMirror measures ranges to place the caret.
    Object.defineProperty(Range.prototype, "getBoundingClientRect", {
      configurable: true,
      value: () => new DOMRect(0, 0, 0, 0),
    });
    Object.defineProperty(Range.prototype, "getClientRects", {
      configurable: true,
      value: () => [],
    });
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => null });
    Reflect.set(window, "ReactNativeWebView", {
      postMessage: (text: string) => {
        const message = readEditorToNative(text);
        if (message !== undefined) posted.push(message);
      },
    });
    const container = document.createElement("div");
    container.id = "root";
    document.body.append(container);
    const script = /<script>([\s\S]*)<\/script>/.exec(editorHtml)?.[1];
    if (script === undefined) throw new Error("The page has no script.");
    // Run on the test's globals, which are jsdom's: a `<script>` element would
    // run in jsdom's own context, out of reach of the fake bridge.
    runInThisContext(script);
  });

  afterEach(() => {
    posted.length = 0;
  });

  it("says ready, and scrolls to a comment asked for before the first snapshot once it shows", () => {
    expect(posted).toEqual([{ type: "ready" }]);
    const scrolledTo: Array<string | null> = [];
    // jsdom has no `scrollIntoView`: this one notes which comment's text it was asked of.
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      value(this: Element) {
        scrolledTo.push(this.getAttribute("data-comment-id"));
      },
    });
    try {
      send(commentsOf([commentA, commentB]));
      send(encodeMessage({ type: "scrollToComment", commentId: commentB }));
      expect(scrolledTo).toEqual([]);
      send(snapshotOf(commentedDoc(), commentConfig));
      expect(scrolledTo).toEqual([commentB]);
      // Only once: a new copy of the doc keeps the reader where they are.
      send(snapshotOf(commentedDoc(), commentConfig));
      expect(scrolledTo).toEqual([commentB]);
    } finally {
      Reflect.deleteProperty(Element.prototype, "scrollIntoView");
      send(commentsOf([]));
    }
  });

  it("shows the snapshot with its title", () => {
    send(snapshotOf(docWith("Kestrel Freight ships on Friday")));
    expect(body()?.textContent).toBe("Kestrel Freight ships on Friday");
    expect(root().querySelector("textarea")?.value).toBe("Fernhill launch plan");
    expect(root().querySelector(".zeke-doc-meta")?.textContent).toBe("# launch");
  });

  it("posts a local edit as a Yjs update the room's copy can apply", async () => {
    const room = docWith("Kestrel Freight");
    send(snapshotOf(room));
    editor().commands.insertContentAt(editor().state.doc.content.size - 1, " ships");
    await settle();
    expect(updates()).toHaveLength(1);
    for (const update of updates()) {
      Y.applyUpdate(room, update);
    }
    expect(textOf(room)).toBe("Kestrel Freight ships");
  });

  it("applies the room's update without posting it back", async () => {
    const room = docWith("Kestrel Freight");
    send(snapshotOf(room));
    const before = Y.encodeStateVector(room);
    const line = new Y.XmlElement("paragraph");
    line.insert(0, [new Y.XmlText("Fernhill ships on Friday")]);
    room.getXmlFragment("default").push([line]);
    send(
      encodeMessage({
        type: "update",
        update: bytesToBase64(Y.encodeStateAsUpdate(room, before)),
      }),
    );
    await settle();
    expect(body()?.textContent).toBe("Kestrel FreightFernhill ships on Friday");
    expect(updates()).toEqual([]);
  });

  it("replaces the whole doc with a new snapshot", async () => {
    send(snapshotOf(docWith("Kestrel Freight")));
    send(snapshotOf(docWith("Fernhill ships on Friday")));
    await settle();
    expect(body()?.textContent).toBe("Fernhill ships on Friday");
    expect(updates()).toEqual([]);
  });

  it("keeps a viewer out of the doc and shows them no comments", async () => {
    send(snapshotOf(docWith("Kestrel Freight"), viewConfig));
    expect(body()?.getAttribute("contenteditable")).toBe("false");
    expect(root().querySelector(".zeke-doc-editor")?.hasAttribute("data-comments")).toBe(false);
    expect(root().querySelector("textarea")).toBeNull();
    expect(root().querySelector("h1.zeke-doc-title")?.textContent).toBe("Fernhill launch plan");
    editor().commands.insertContent("Fernhill");
    await settle();
    expect(updates()).toEqual([]);
    expect(body()?.textContent).toBe("Kestrel Freight");
  });

  it("switches to read-only with a config, keeping the same editor", async () => {
    send(snapshotOf(docWith("Kestrel Freight")));
    const before = body();
    send(encodeMessage({ type: "config", config: { ...commentConfig, theme: "dark" } }));
    expect(body()).toBe(before);
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(root().querySelector(".zeke-doc-editor")?.getAttribute("data-mode")).toBe("comment");
    editor().commands.insertContent("Fernhill");
    await settle();
    expect(updates()).toEqual([]);
    send(encodeMessage({ type: "config", config: editConfig }));
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });

  it("reports an unreadable snapshot without any of the doc's text", () => {
    send(
      encodeMessage({
        type: "snapshot",
        update: bytesToBase64(Uint8Array.of(9, 9, 9)),
        config: editConfig,
      }),
    );
    expect(posted).toEqual([{ type: "error", reason: "snapshot" }]);
  });

  it("asks the screen to open a tapped link, and to rename on Return in the title", () => {
    const room = new Y.Doc();
    const line = new Y.XmlElement("paragraph");
    const words = new Y.XmlText();
    words.insert(0, "Fernhill site", { link: { href: "https://fernhill.example" } });
    line.insert(0, [words]);
    room.getXmlFragment("default").push([line]);
    send(snapshotOf(room, viewConfig));
    root()
      .querySelector("a")
      ?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(posted).toContainEqual({ type: "openLink", href: "https://fernhill.example" });

    send(snapshotOf(room, editConfig));
    const title = root().querySelector("textarea")!;
    title.focus();
    title.value = "Fernhill launch plan v2";
    title.dispatchEvent(new Event("input", { bubbles: true }));
    title.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(posted).toContainEqual({ type: "rename", title: "Fernhill launch plan v2" });
  });

  it("offers an editor a tap to open the safe link under the caret, and only then", async () => {
    send(snapshotOf(linkedDoc("https://fernhill.example"), editConfig));
    expect(linkChip()?.hidden).toBe(true);
    bodyElement().focus();
    // Inside "Fernhill site": a tap there only places the caret while editing.
    editor().commands.setTextSelection(8);
    await settle();
    expect(linkChip()?.hidden).toBe(false);
    expect(linkChip()?.textContent).toContain("fernhill.example");
    // Tapping the chip keeps the caret, and the keyboard, where they are.
    const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    linkChipOpen()?.dispatchEvent(press);
    expect(press.defaultPrevented).toBe(true);
    linkChipOpen()?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(posted).toContainEqual({ type: "openLink", href: "https://fernhill.example" });

    // Out of the link, or out of the body: no chip.
    editor().commands.setTextSelection(2);
    await settle();
    expect(linkChip()?.hidden).toBe(true);
    editor().commands.setTextSelection(8);
    await settle();
    expect(linkChip()?.hidden).toBe(false);
    bodyElement().blur();
    await settle();
    expect(linkChip()?.hidden).toBe(true);

    // An address the doc never opens gets no chip.
    send(snapshotOf(linkedDoc("ftp://fernhill.example"), editConfig));
    bodyElement().focus();
    editor().commands.setTextSelection(8);
    await settle();
    expect(linkChip()?.hidden ?? true).toBe(true);

    // Whoever only reads opens a link with a plain tap, and gets no chip.
    send(snapshotOf(linkedDoc("https://fernhill.example"), commentConfig));
    expect(linkChip()).toBeNull();
  });

  it("never gives a viewer or a commenter the title's focus", async () => {
    for (const config of [viewConfig, commentConfig]) {
      send(snapshotOf(docWith("Kestrel Freight"), { ...config, title: "" }));
      const title = root().querySelector<HTMLElement>(".zeke-doc-title")!;
      expect(title.tagName).toBe("H1");
      expect(title.textContent).toBe("Untitled");
      title.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      title.focus();
      await settle();
      expect(document.activeElement).not.toBe(title);
    }
    expect(posted.some((message) => message.type === "focus" && message.focused)).toBe(false);
  });

  it("keeps an editor's title to 200 characters", () => {
    send(snapshotOf(docWith("Kestrel Freight")));
    expect(root().querySelector("textarea")?.maxLength).toBe(200);
  });

  it("renames nothing when the title is left unchanged, and shows a newer title then", async () => {
    send(snapshotOf(docWith("Kestrel Freight")));
    const title = root().querySelector("textarea")!;
    title.focus();
    // Someone else renamed the doc while the field had the focus.
    send(encodeMessage({ type: "config", config: { ...editConfig, title: "Kestrel plan" } }));
    expect(title.value).toBe("Fernhill launch plan");
    title.blur();
    await settle();
    expect(posted.filter((message) => message.type === "rename")).toEqual([]);
    expect(title.value).toBe("Kestrel plan");
  });

  it("renames to an empty title, once, on Return", async () => {
    send(snapshotOf(docWith("Kestrel Freight")));
    const title = root().querySelector("textarea")!;
    title.focus();
    title.value = "   ";
    title.dispatchEvent(new Event("input", { bubbles: true }));
    title.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    title.blur();
    await settle();
    expect(posted.filter((message) => message.type === "rename")).toEqual([
      { type: "rename", title: "" },
    ]);
  });

  const toolbarStates = () =>
    posted.flatMap((message) => (message.type === "toolbarState" ? [message.state] : []));
  const commentAnswers = () =>
    posted.filter(
      (message) => message.type === "commentRequested" || message.type === "commentUnavailable",
    );
  /** The room's copy after the page's edits: its XML, as y-tiptap writes it. */
  const roomAfterEdits = async (room: Y.Doc) => {
    await settle();
    for (const update of updates()) Y.applyUpdate(room, update);
    posted.length = 0;
    return room.getXmlFragment("default").toJSON();
  };

  it("runs every mark and block command on the body, keeping its focus", async () => {
    const room = docWith("Kestrel Freight ships on Friday");
    send(snapshotOf(room));
    bodyElement().focus();
    editor().commands.setTextSelection({ from: 1, to: 8 });
    for (const mark of ["bold", "italic", "strike"] as const) {
      command({ kind: "mark", mark });
      expect(document.activeElement).toBe(bodyElement());
    }
    const marked = await roomAfterEdits(room);
    for (const mark of ["bold", "italic", "strike"]) {
      expect(marked).toContain(`<${mark}>`);
    }
    // Inline code shuts out every other mark.
    command({ kind: "mark", mark: "code" });
    expect(document.activeElement).toBe(bodyElement());
    const coded = await roomAfterEdits(room);
    expect(coded).toContain("<code>Kestrel</code>");
    expect(coded).not.toContain("<bold>");

    const blockTags: Record<(typeof blockChoices)[number], string> = {
      paragraph: "<paragraph",
      heading1: 'level="1"',
      heading2: 'level="2"',
      heading3: 'level="3"',
      bulletList: "<bulletList",
      orderedList: "<orderedList",
      taskList: "<taskList",
      blockquote: "<blockquote",
      codeBlock: "<codeBlock",
      table: "<table",
      divider: "<horizontalRule",
    };
    for (const block of blockChoices.filter((choice) => choice !== "table")) {
      editor().commands.setTextSelection(3);
      command({ kind: "block", block });
      expect(document.activeElement).toBe(bodyElement());
      // `Y.XmlElement.toString` writes node names in lower case.
      expect(await roomAfterEdits(room)).toContain(blockTags[block].toLowerCase());
      if (block !== "divider" && block !== "paragraph") {
        command({ kind: "block", block: "paragraph" });
        await roomAfterEdits(room);
      }
    }
    const tableRoom = docWith("Intro");
    send(snapshotOf(tableRoom));
    bodyElement().focus();
    editor().commands.setTextSelection(6);
    command({ kind: "block", block: "table" });
    expect(document.activeElement).toBe(bodyElement());
    expect(await roomAfterEdits(tableRoom)).toContain(blockTags.table);
  });

  it("links the selection with a safe address, refuses an unsafe one, and removes it", async () => {
    const room = docWith("Kestrel Freight");
    send(snapshotOf(room));
    bodyElement().focus();
    editor().commands.setTextSelection({ from: 1, to: 8 });
    command({ kind: "setLink", href: "fernhill.example" });
    expect(await roomAfterEdits(room)).toContain('href="https://fernhill.example"');

    editor().commands.setTextSelection({ from: 9, to: 16 });
    command({ kind: "setLink", href: "javascript:alert(1)" });
    await settle();
    expect(posted).toContainEqual({
      type: "linkRejected",
      message: "That link can’t be used. Start it with https://, http:// or mailto:.",
    });
    expect(updates()).toEqual([]);

    editor().commands.setTextSelection(3);
    command({ kind: "unsetLink" });
    expect(await roomAfterEdits(room)).not.toContain("href");
    expect(document.activeElement).toBe(bodyElement());
  });

  it("posts the bar's state when it changes, and nothing while typing", async () => {
    send(snapshotOf(docWith("Kestrel Freight ships")));
    bodyElement().focus();
    editor().commands.setTextSelection(3);
    await settle();
    posted.length = 0;
    editor().commands.setTextSelection({ from: 1, to: 8 });
    expect(toolbarStates().at(-1)).toMatchObject({ canComment: true });
    command({ kind: "mark", mark: "bold" });
    expect(toolbarStates().at(-1)).toMatchObject({ bold: true });
    command({ kind: "mark", mark: "italic" });
    expect(toolbarStates().at(-1)).toMatchObject({ bold: true, italic: true });
    command({ kind: "block", block: "heading2" });
    expect(toolbarStates().at(-1)?.block).toBe("heading2");
    command({ kind: "block", block: "bulletList" });
    expect(toolbarStates().at(-1)?.block).toBe("bulletList");
    command({ kind: "setLink", href: "https://fernhill.example" });
    expect(toolbarStates().at(-1)?.link).toBe("https://fernhill.example");
    command({ kind: "block", block: "codeBlock" });
    expect(toolbarStates().at(-1)).toMatchObject<Partial<ToolbarState>>({
      block: "codeBlock",
      inCode: true,
      canComment: false,
    });

    editor().commands.setTextSelection(4);
    const before = toolbarStates().length;
    editor().commands.insertContent("a");
    editor().commands.insertContent("b");
    editor().commands.insertContent("c");
    expect(toolbarStates()).toHaveLength(before);
  });

  it("comments on the exact text selected on the page, while editing", () => {
    const room = docWith("Kestrel Freight ships on Friday");
    send(snapshotOf(room));
    bodyElement().focus();
    // Selected backwards, from "t" back to "F": the range still reads forwards.
    const text = firstText();
    document.getSelection()?.setBaseAndExtent(text, 15, text, 8);
    send(encodeMessage({ type: "requestComment" }));
    const [answer] = commentAnswers();
    expect(answer).toMatchObject({
      type: "commentRequested",
      selection: { from: 9, to: 16, text: "Freight" },
    });
    if (answer?.type !== "commentRequested" || answer.selection.anchor === null) {
      throw new Error("No anchor.");
    }
    expect(anchorIn(room, answer.selection.anchor.start)).toEqual({
      text: "Kestrel Freight ships on Friday",
      index: 8,
    });
    expect(anchorIn(room, answer.selection.anchor.end)).toEqual({
      text: "Kestrel Freight ships on Friday",
      index: 15,
    });
  });

  it("comments on the exact text a commenter selects, though the body never takes the focus", () => {
    const room = docWith("Kestrel Freight", "Fernhill ships on Friday");
    send(snapshotOf(room, commentConfig));
    expect(body()?.getAttribute("contenteditable")).toBe("false");
    const second = body()?.querySelectorAll("p")[1]?.firstChild;
    if (!(second instanceof Text)) throw new Error("No second paragraph.");
    document.getSelection()?.setBaseAndExtent(second, 0, second, 8);
    send(encodeMessage({ type: "requestComment" }));
    const [answer] = commentAnswers();
    expect(answer).toMatchObject({
      type: "commentRequested",
      selection: { from: 18, to: 26, text: "Fernhill" },
    });
    if (answer?.type !== "commentRequested" || answer.selection.anchor === null) {
      throw new Error("No anchor.");
    }
    expect(anchorIn(room, answer.selection.anchor.start)).toEqual({
      text: "Fernhill ships on Friday",
      index: 0,
    });
    expect(anchorIn(room, answer.selection.anchor.end)).toEqual({
      text: "Fernhill ships on Friday",
      index: 8,
    });

    // The comment being written is highlighted, then not.
    send(encodeMessage({ type: "draftComment", range: { from: 18, to: 26 } }));
    expect(body()?.querySelector(".zeke-doc-comment--draft")?.textContent).toBe("Fernhill");
    send(encodeMessage({ type: "draftComment", range: null }));
    expect(body()?.querySelector(".zeke-doc-comment--draft")).toBeNull();
  });

  it("comments on the editor's own selection when the page has none (the bar's Comment)", () => {
    send(snapshotOf(docWith("Kestrel Freight")));
    bodyElement().focus();
    editor().commands.setTextSelection({ from: 1, to: 8 });
    document.getSelection()?.removeAllRanges();
    send(encodeMessage({ type: "requestComment" }));
    expect(commentAnswers()).toMatchObject([
      { type: "commentRequested", selection: { from: 1, to: 8, text: "Kestrel" } },
    ]);
  });

  it("never comments on the body's old selection while the title has the keyboard", () => {
    send(snapshotOf(docWith("Kestrel Freight")));
    bodyElement().focus();
    editor().commands.setTextSelection({ from: 1, to: 8 });
    const title = root().querySelector("textarea");
    if (title === null) throw new Error("No title field.");
    title.focus();
    // The page's selection is the title field's caret; the editor keeps its old one.
    document.getSelection()?.collapse(title, 0);
    expect(editor().state.selection).toMatchObject({ from: 1, to: 8 });
    send(encodeMessage({ type: "requestComment" }));
    expect(commentAnswers()).toEqual([{ type: "commentUnavailable", reason: "empty" }]);
  });

  it("finds nothing to comment on with a bare caret or only code", () => {
    send(snapshotOf(docWith("Kestrel Freight"), commentConfig));
    const text = firstText();
    document.getSelection()?.collapse(text, 3);
    send(encodeMessage({ type: "requestComment" }));

    const room = new Y.Doc();
    const code = new Y.XmlElement("codeBlock");
    code.insert(0, [new Y.XmlText("const kestrel = 1;")]);
    room.getXmlFragment("default").push([code]);
    send(snapshotOf(room, commentConfig));
    selectOnPage(0, 7);
    send(encodeMessage({ type: "requestComment" }));
    expect(commentAnswers()).toEqual([
      { type: "commentUnavailable", reason: "empty" },
      { type: "commentUnavailable", reason: "code" },
    ]);
  });

  it("never answers a viewer's Comment, nor runs a command for anyone but an editor", async () => {
    const room = docWith("Kestrel Freight");
    send(snapshotOf(room, viewConfig));
    selectOnPage(0, 7);
    send(encodeMessage({ type: "requestComment" }));
    send(snapshotOf(room, commentConfig));
    editor().commands.setTextSelection({ from: 1, to: 8 });
    command({ kind: "mark", mark: "bold" });
    command({ kind: "block", block: "heading1" });
    await settle();
    expect(commentAnswers()).toEqual([]);
    expect(updates()).toEqual([]);
    expect(toolbarStates()).toEqual([]);
  });

  it("reports commentable DOM selections for commenters without emitting toolbarState", async () => {
    const room = docWith("Kestrel Freight");
    send(snapshotOf(room, commentConfig));
    await settle();
    selectOnPage(0, 7);
    document.dispatchEvent(new Event("selectionchange"));
    await settle();
    document.getSelection()?.removeAllRanges();
    document.dispatchEvent(new Event("selectionchange"));
    await settle();
    expect(posted.filter((message) => message.type === "commentSelection")).toEqual([
      { type: "commentSelection", canComment: true },
      { type: "commentSelection", canComment: false },
    ]);
    expect(toolbarStates()).toEqual([]);
  });

  it("tells the screen when the body, not the title, has the keyboard", async () => {
    send(snapshotOf(docWith("Kestrel Freight")));
    root().querySelector("textarea")?.focus();
    await settle();
    bodyElement().focus();
    await settle();
    bodyElement().blur();
    await settle();
    expect(posted.filter((message) => message.type === "focus")).toEqual([
      { type: "focus", focused: true, body: false },
      { type: "focus", focused: true, body: true },
      { type: "focus", focused: false, body: false },
    ]);
  });

  const ownCursors = () => posted.filter((message) => message.type === "cursor");

  it("draws each other person's caret with their name, and their selection, in their colour", async () => {
    const room = docWith("Kestrel Freight ships on Friday");
    send(snapshotOf(room));
    const jonah = {
      connectionId: "conn-jonah",
      userId: "jonahUser03",
      name: "Jonah",
      anchor: positionIn(room, 8),
      head: positionIn(room, 15),
    };
    send(
      cursorsOf([
        { ...priyaCursor, anchor: positionIn(room, 3), head: positionIn(room, 3) },
        jonah,
      ]),
    );
    await settle();
    const flags = [...bodyElement().querySelectorAll(".zeke-remote-caret__flag")];
    expect(flags.map((flag) => flag.textContent)).toEqual(["Priya", "Jonah"]);
    const selection = bodyElement().querySelector<HTMLElement>(".zeke-remote-selection");
    expect(selection?.textContent).toBe("Freight");
    expect(selection?.getAttribute("style")).toContain(
      `--zeke-presence-strong: ${docPresenceColorOf("jonahUser03").strong}`,
    );
    // The text never changes under a caret.
    expect(editor().state.doc.content.size).toBe(33);

    // A new doc keeps the others' cursors; an empty list takes them away.
    send(snapshotOf(room));
    await settle();
    expect(bodyElement().querySelectorAll(".zeke-remote-caret")).toHaveLength(2);
    send(cursorsOf([]));
    await settle();
    expect(bodyElement().querySelectorAll(".zeke-remote-caret")).toHaveLength(0);
    expect(bodyElement().querySelector(".zeke-remote-selection")).toBeNull();
  });

  it("tells the screen the editor's caret, then none once the body loses the focus", async () => {
    const room = docWith("Kestrel Freight");
    send(snapshotOf(room));
    bodyElement().focus();
    editor().commands.setTextSelection({ from: 1, to: 8 });
    await afterThrottle();
    const [shared] = ownCursors();
    if (shared?.type !== "cursor" || shared.anchor === null || shared.head === null) {
      throw new Error("No cursor was shared.");
    }
    expect(anchorIn(room, shared.anchor)).toEqual({ text: "Kestrel Freight", index: 0 });
    expect(anchorIn(room, shared.head)).toEqual({ text: "Kestrel Freight", index: 7 });

    bodyElement().blur();
    await settle();
    expect(ownCursors().at(-1)).toEqual({ type: "cursor", anchor: null, head: null });
  });

  it("shares no caret for a viewer, and clears an editor's when they become one", async () => {
    const room = docWith("Kestrel Freight");
    send(snapshotOf(room));
    bodyElement().focus();
    editor().commands.setTextSelection(4);
    await afterThrottle();
    expect(ownCursors()).toHaveLength(1);
    send(encodeMessage({ type: "config", config: viewConfig }));
    await afterThrottle();
    expect(ownCursors().at(-1)).toEqual({ type: "cursor", anchor: null, head: null });

    posted.length = 0;
    editor().commands.setTextSelection(6);
    await afterThrottle();
    expect(ownCursors().filter((message) => message.anchor !== null)).toEqual([]);
  });

  const selections = () => posted.filter((message) => message.type === "commentSelected");

  it("draws the open comments the screen names, and the selected one apart", async () => {
    send(snapshotOf(commentedDoc(), commentConfig));
    expect(body()?.querySelector(".zeke-doc-comment--open")).toBeNull();

    send(commentsOf([commentA]));
    const open = [...(body()?.querySelectorAll(".zeke-doc-comment--open") ?? [])];
    expect(open.map((element) => element.textContent)).toEqual(["Kestrel"]);
    expect(body()?.querySelector(".zeke-doc-comment--active")).toBeNull();

    send(commentsOf([commentA, commentB], commentB));
    expect(body()?.querySelector(".zeke-doc-comment--active")?.textContent).toBe("ships");
    // jsdom has no `scrollIntoView`: the page asks for it, and nothing breaks.
    send(encodeMessage({ type: "scrollToComment", commentId: commentB }));

    // A resolved comment's text reads as plain text again.
    send(commentsOf([commentB]));
    expect(
      [...(body()?.querySelectorAll(".zeke-doc-comment--open") ?? [])].map(
        (element) => element.textContent,
      ),
    ).toEqual(["ships"]);
    send(commentsOf([]));
  });

  it("tells the screen which open comment a commenter tapped, and only an open one", async () => {
    send(snapshotOf(commentedDoc(), commentConfig));
    send(commentsOf([commentA]));
    posted.length = 0;
    tap(commented(commentA));
    tap(commented(commentB));
    expect(selections()).toEqual([{ type: "commentSelected", commentId: commentA }]);
    send(commentsOf([]));
  });

  it("keeps the comments to draw across a new copy of the doc", async () => {
    send(snapshotOf(docWith("Kestrel Freight"), commentConfig));
    send(commentsOf([commentA]));
    send(snapshotOf(commentedDoc(), commentConfig));
    expect(body()?.querySelector(".zeke-doc-comment--open")?.textContent).toBe("Kestrel");
    send(commentsOf([]));
  });

  it("opens a comment an editor taps while not typing, and only moves the caret while typing", async () => {
    send(snapshotOf(commentedDoc()));
    send(commentsOf([commentA]));
    bodyElement().blur();
    await settle();
    posted.length = 0;
    tap(commented(commentA));
    expect(selections()).toEqual([{ type: "commentSelected", commentId: commentA }]);

    posted.length = 0;
    bodyElement().focus();
    tap(commented(commentA));
    expect(selections()).toEqual([]);
    bodyElement().blur();
    await settle();
    send(commentsOf([]));
  });

  it("never shows a viewer a comment, nor tells the screen of a tap on one (M10)", async () => {
    send(snapshotOf(commentedDoc(), viewConfig));
    send(commentsOf([commentA], commentA));
    expect(body()?.querySelector(".zeke-doc-comment--open")).toBeNull();
    expect(body()?.querySelector(".zeke-doc-comment--active")).toBeNull();
    posted.length = 0;
    tap(commented(commentA));
    expect(selections()).toEqual([]);
    send(commentsOf([]));
  });

  const asked = (type: EditorToNativeMessage["type"]) =>
    posted.filter((message) => message.type === type);
  it("asks the screen for each image it draws, and draws the data: address it answers", async () => {
    send(snapshotOf(mediaDoc(), viewConfig));
    await settle();
    expect(asked("imageRequested")).toEqual([{ type: "imageRequested", imageId: imageA }]);
    expect(imageElement()).toBeNull();
    send(encodeMessage({ type: "image", imageId: imageA, dataUrl: pngDataUrl }));
    await settle();
    expect(imageElement()?.getAttribute("src")).toBe(pngDataUrl);
    // Asked once: a new copy of the doc draws it from what the page has.
    send(snapshotOf(mediaDoc(), viewConfig));
    await settle();
    expect(asked("imageRequested")).toHaveLength(1);
    expect(imageElement()?.getAttribute("src")).toBe(pngDataUrl);
  });

  it("draws an image the screen could not read as not loaded, from no address at all", async () => {
    send(snapshotOf(mediaDoc({ imageId: imageB }), viewConfig));
    await settle();
    send(encodeMessage({ type: "image", imageId: imageB, dataUrl: null }));
    await settle();
    expect(imageElement()?.getAttribute("src")).toBe("data:image/gif;base64,");
  });

  it("opens the screen's sheet on a tap with the image's details, and draws no toolbar", async () => {
    send(snapshotOf(mediaDoc(), commentConfig));
    await settle();
    expect(root().querySelector(".zeke-doc-image__toolbar")).toBeNull();
    posted.length = 0;
    root()
      .querySelector(".zeke-doc-image__media")
      ?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(asked("imageTapped")).toEqual([
      {
        type: "imageTapped",
        image: { ...imageInfoA, width: 800, height: 600, widthPercent: null, openCommentCount: 0 },
      },
    ]);
  });

  it("adds, replaces, changes and deletes images for an editor, keeping the block's id", async () => {
    const room = mediaDoc({ caption: "Bay 4 van", alt: "A van" });
    send(snapshotOf(room));
    await settle();
    posted.length = 0;
    send(encodeMessage({ type: "insertImage", image: { id: imageB, width: 640, height: 480 } }));
    send(
      encodeMessage({
        type: "replaceImage",
        blockId: "img-1",
        image: { id: imageB, width: 320, height: 240 },
      }),
    );
    send(
      encodeMessage({
        type: "updateImage",
        blockId: "img-1",
        patch: { caption: "  Bay 5 ", widthPercent: 60, align: "left" },
      }),
    );
    await settle();
    for (const update of updates()) Y.applyUpdate(room, update);
    const images = imagesIn(room);
    expect(images).toHaveLength(2);
    expect(images.find((attrs) => attrs["blockId"] === "img-1")).toMatchObject({
      imageId: imageB,
      width: 320,
      height: 240,
      caption: "Bay 5",
      alt: "A van",
      widthPercent: 60,
      align: "left",
    });
    expect(images.find((attrs) => attrs["blockId"] !== "img-1")).toMatchObject({
      imageId: imageB,
      width: 640,
      height: 480,
    });
    posted.length = 0;
    send(encodeMessage({ type: "deleteBlock", blockId: "img-1" }));
    await settle();
    for (const update of updates()) Y.applyUpdate(room, update);
    expect(imagesIn(room).map((attrs) => attrs["blockId"])).not.toContain("img-1");
  });

  it("adds an image sent right after a new copy of the doc, as a page that loaded again gets it", async () => {
    const room = mediaDoc();
    posted.length = 0;
    // No wait between them: the screen sends the copy, then the image that went up meanwhile.
    send(snapshotOf(room));
    send(encodeMessage({ type: "insertImage", image: { id: imageB, width: 640, height: 480 } }));
    await settle();
    for (const update of updates()) Y.applyUpdate(room, update);
    expect(imagesIn(room).map((attrs) => attrs["imageId"])).toEqual(
      expect.arrayContaining([imageA, imageB]),
    );
    expect(imagesIn(room)).toHaveLength(2);
  });

  it("changes no image for a commenter or a viewer", async () => {
    for (const config of [commentConfig, viewConfig]) {
      send(snapshotOf(mediaDoc(), config));
      await settle();
      posted.length = 0;
      send(encodeMessage({ type: "insertImage", image: { id: imageB, width: 1, height: 1 } }));
      send(encodeMessage({ type: "updateImage", blockId: "img-1", patch: { caption: "No" } }));
      send(encodeMessage({ type: "deleteBlock", blockId: "img-1" }));
      await settle();
      expect(updates()).toEqual([]);
      expect(root().querySelectorAll(".zeke-doc-image")).toHaveLength(1);
    }
  });

  it("draws an image's open comments and rings the one being commented on, never for a viewer", async () => {
    const blocks = [{ blockId: "img-1", commentIds: [commentA] }];
    send(snapshotOf(mediaDoc(), commentConfig));
    send(commentsOf([commentA], null, blocks));
    await settle();
    expect(root().querySelector(".zeke-doc-image__badge")?.textContent).toBe("1");
    send(encodeMessage({ type: "draftBlockComment", blockId: "img-1" }));
    await settle();
    expect(root().querySelector(".zeke-doc-image")?.getAttribute("data-comment")).toBe("active");
    posted.length = 0;
    root()
      .querySelector(".zeke-doc-image__badge")
      ?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(selections()).toEqual([{ type: "commentSelected", commentId: commentA }]);

    send(snapshotOf(mediaDoc(), viewConfig));
    send(commentsOf([commentA], null, blocks));
    await settle();
    expect(root().querySelector(".zeke-doc-image__badge")).toBeNull();
    expect(root().querySelector(".zeke-doc-image")?.hasAttribute("data-comment")).toBe(false);
    send(encodeMessage({ type: "draftBlockComment", blockId: null }));
    send(commentsOf([]));
  });

  it("scrolls to the image a comment stands on", async () => {
    const scrolledTo: Array<string | null> = [];
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      value(this: Element) {
        scrolledTo.push(this.getAttribute("data-block-id"));
      },
    });
    try {
      send(snapshotOf(mediaDoc(), commentConfig));
      send(commentsOf([commentA], null, [{ blockId: "img-1", commentIds: [commentA] }]));
      await settle();
      send(encodeMessage({ type: "scrollToComment", commentId: commentA }));
      expect(scrolledTo).toEqual(["img-1"]);
    } finally {
      Reflect.deleteProperty(Element.prototype, "scrollIntoView");
      send(commentsOf([]));
    }
  });

  it("asks the screen for a link's preview and its picture, and draws what it answers", async () => {
    send(snapshotOf(mediaDoc({}, previewA.url), viewConfig));
    await settle();
    expect(asked("linkPreviewRequested")).toEqual([
      { type: "linkPreviewRequested", url: previewA.url },
    ]);
    // A viewer's page never asks the server to read a page.
    expect(asked("linkPreviewResolveRequested")).toEqual([]);
    send(
      encodeMessage({ type: "linkPreview", kind: "read", url: previewA.url, preview: previewA }),
    );
    await settle();
    await settle();
    expect(root().querySelector(".zeke-doc-link-preview__title")?.textContent).toBe(previewA.title);
    expect(asked("pictureRequested")).toEqual([
      { type: "pictureRequested", pageId: pageA, picture: "image" },
    ]);
    send(encodeMessage({ type: "picture", pageId: pageA, picture: "image", dataUrl: pngDataUrl }));
    await settle();
    expect(root().querySelector(".zeke-doc-link-preview__image")?.getAttribute("src")).toBe(
      pngDataUrl,
    );
  });

  it("pastes the Markdown table + unsupported-scheme repro sample cleanly in the mobile WebView and syncs cell edits", async () => {
    const room = docWith("");
    send(snapshotOf(room));
    bodyElement().focus();

    const sample = [
      "**[PR #396](https://github.com/Triad-Labs-Inc/zeke-desktop/pull/396)** is now open.",
      "",
      "| Check | Status |",
      "|---|---|",
      "| Issue reproduced | ✅ |",
      "| Full `pnpm check` | ✅ |",
      "| GitHub CI | Pending |",
      "",
      "The [Neon thread](t3-thread://v2/example/thread) is monitoring checks.",
    ].join("\n");

    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", {
      value: {
        getData: (type: string) => (type === "text/plain" ? sample : ""),
        files: [],
        items: [],
        types: ["text/plain"],
      },
    });
    bodyElement().dispatchEvent(paste);

    const synced = await roomAfterEdits(room);
    expect(synced).toContain("<table");
    expect(root().querySelector(".zeke-doc-table-wrap table")).not.toBeNull();
    expect([...root().querySelectorAll("th")].map((el) => el.textContent)).toEqual([
      "Check",
      "Status",
    ]);
    expect(root().querySelector("td code")?.textContent).toBe("pnpm check");
    expect([...root().querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual([
      "https://github.com/Triad-Labs-Inc/zeke-desktop/pull/396",
    ]);
    expect(root().textContent).toContain("The Neon thread is monitoring checks.");
    expect(root().textContent).not.toContain("t3-thread://");

    // Explicitly place the caret inside the last <td> ("Pending"), verify inTable toolbar state,
    // verify divider is a no-op inside a cell, and verify cell edits + inline formatting sync to Y.Doc.
    let pendingCellStart = -1;
    let pendingCellEnd = -1;
    editor().state.doc.descendants((node, pos) => {
      if (node.type.name === "tableCell" && node.textContent === "Pending") {
        pendingCellStart = pos + 2;
        pendingCellEnd = pos + 2 + node.firstChild!.content.size;
        return false;
      }
      return true;
    });
    expect(pendingCellEnd).toBeGreaterThan(pendingCellStart);
    editor().commands.setTextSelection(pendingCellEnd);
    await settle();
    const toolbarMessages = posted.filter((m) => m.type === "toolbarState");
    expect(toolbarMessages.at(-1)?.state.inTable).toBe(true);

    // Sending divider inside a table cell must NOT split the table.
    command({ kind: "block", block: "divider" });
    await settle();
    expect(root().querySelector("hr")).toBeNull();
    expect(root().querySelectorAll("table")).toHaveLength(1);

    // Bold inline formatting inside a table cell works cleanly.
    editor().commands.setTextSelection({ from: pendingCellStart, to: pendingCellEnd });
    command({ kind: "mark", mark: "bold" });
    await settle();
    expect(root().querySelector("td strong")?.textContent).toBe("Pending");

    editor().commands.setTextSelection(pendingCellEnd);
    editor().commands.insertContent(" (green)");
    const updatedXml = await roomAfterEdits(room);
    expect([...root().querySelectorAll("td")].at(-1)?.textContent).toBe("Pending (green)");
    expect(updatedXml).toContain("Pending (green)");

    // Inserting a table from the mobile formatting menu at the end of a non-empty paragraph
    // moves the caret into the new table AND appends a trailing paragraph so touch users are never trapped.
    const introRoom = docWith("Intro");
    send(snapshotOf(introRoom));
    bodyElement().focus();
    editor().commands.setTextSelection(6);
    command({ kind: "block", block: "table" });
    await settle();
    expect(root().querySelectorAll("table")).toHaveLength(1);
    const introToolbar = posted.filter((m) => m.type === "toolbarState");
    expect(introToolbar.at(-1)?.state.inTable).toBe(true);
    expect(root().querySelectorAll(".ProseMirror > p")).toHaveLength(2);

    // Pasting a rich HTML table from a browser or another doc into an empty mobile doc
    // also appends a trailing paragraph below the table so touch users can keep typing.
    const htmlTableRoom = docWith("");
    send(snapshotOf(htmlTableRoom));
    bodyElement().focus();
    const htmlPaste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(htmlPaste, "clipboardData", {
      value: {
        getData: (type: string) =>
          type === "text/html"
            ? "<table><tr><th>Check</th><th>Status</th></tr><tr><td>CI</td><td>Green</td></tr></table>"
            : type === "text/plain"
              ? "Check\tStatus\nCI\tGreen"
              : "",
        files: [],
        items: [],
        types: ["text/plain", "text/html"],
      },
    });
    bodyElement().dispatchEvent(htmlPaste);
    await settle();
    expect(root().querySelectorAll("table")).toHaveLength(1);
    const topLevelChildren = [...bodyElement().children].map((el) => el.tagName);
    expect(topLevelChildren).toEqual(["DIV", "P"]);
    expect(bodyElement().firstElementChild?.className).toBe("zeke-doc-table-wrap");
  });
});
