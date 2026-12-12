// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { runInThisContext } from "node:vm";
import editorHtml from "virtual:doc-editor-html";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  base64ToBytes,
  bytesToBase64,
  createEditorOutbox,
  type EditorConfig,
  type EditorToNativeMessage,
  encodeMessage,
  type NativeToEditorMessage,
  readEditorToNative,
  readNativeToEditor,
} from "../src/lib/docEditorBridge.ts";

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
      { type: "focus", focused: true },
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
});

describe("the screen's outbox", () => {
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
interface PageEditor {
  readonly state: { readonly doc: { readonly content: { readonly size: number } } };
  readonly commands: {
    readonly insertContent: (text: string) => boolean;
    readonly insertContentAt: (position: number, text: string) => boolean;
    readonly setTextSelection: (position: number) => boolean;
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
/** Lets the page post the edits of this task. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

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

  it("says ready, then shows the snapshot with its title", () => {
    expect(posted).toEqual([{ type: "ready" }]);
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
    expect(posted).not.toContainEqual({ type: "focus", focused: true });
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
});
