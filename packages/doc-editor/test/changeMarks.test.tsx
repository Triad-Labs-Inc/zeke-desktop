import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { elementId } from "@zeke/doc-format/docElementIds";
import { Decoration } from "@tiptap/pm/view";
import { StrictMode } from "react";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { DocChangeMark } from "../src/index.ts";
import { DocEditor } from "../src/index.ts";
import { docOf, paragraph, renderDocEditor, seededDoc, text } from "./helpers.tsx";

/**
 * What an agent changed, drawn over the body (`changeMarks.ts`): beside the
 * blocks, on them while they move, and in no copy of the doc.
 */

const threeLines = () => seededDoc(["one", "two", "three"].map((words) => paragraph(text(words))));

const heading = (words: string) => ({
  type: "heading",
  attrs: { level: 2 },
  content: [text(words)],
});

const idAt = (ydoc: Y.Doc, at: number): string => {
  const element = ydoc.getXmlFragment("default").get(at);
  if (!(element instanceof Y.XmlElement)) throw new Error("No block there.");
  return elementId(element);
};

const markOf = (change: Partial<DocChangeMark>): DocChangeMark => ({
  key: "k",
  kind: "changed",
  blockId: null,
  before: paragraph(text("was this")),
  above: [],
  below: [],
  group: "run",
  by: "Claude Code",
  isOpen: false,
  canCopy: false,
  ...change,
});
const removed = (ydoc: Y.Doc, above: number, change: Partial<DocChangeMark> = {}) =>
  markOf({ kind: "removed", above: [idAt(ydoc, above)], below: [], ...change });

const marked = (body: HTMLElement) =>
  [...body.querySelectorAll(".zeke-doc-change")].map((element) => element.textContent);
/** The body from top to bottom, notes and earlier wordings in brackets. */
const seen = (body: HTMLElement) =>
  [...body.children].map((child) =>
    child.classList.contains("zeke-doc-removed") || child.classList.contains("zeke-doc-earlier")
      ? `[${child.textContent}]`
      : child.textContent,
  );

/** Someone else's change of the doc, as it reaches this window. */
const elsewhere = (ydoc: Y.Doc, change: (fragment: Y.XmlFragment) => void) => {
  const theirs = new Y.Doc();
  Y.applyUpdate(theirs, Y.encodeStateAsUpdate(ydoc));
  theirs.transact(() => change(theirs.getXmlFragment("default")));
  act(() => Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(theirs), "elsewhere"));
};

describe("the marks beside what an agent changed", () => {
  it("draws a line, a note where a block was, and words for a screen reader", () => {
    const ydoc = threeLines();
    const { body } = renderDocEditor(ydoc, {
      mode: "edit",
      changeMarks: [
        markOf({ blockId: idAt(ydoc, 0) }),
        removed(ydoc, 0, { key: "a" }),
        removed(ydoc, 0, { key: "b" }),
        markOf({ key: "gone", blockId: "no.such" }),
      ],
    });
    expect(marked(body())).toEqual(["one"]);
    expect(body().querySelector(".zeke-doc-change")?.getAttribute("aria-description")).toBe(
      "Changed by Claude Code",
    );
    expect(seen(body())).toEqual(["one", "[2 paragraphs removed by Claude Code]", "two", "three"]);
  });

  it("puts a removed block at the edge, or by whichever neighbour is left", () => {
    const ydoc = threeLines();
    const place = (above: ReadonlyArray<string>, below: ReadonlyArray<string>) => {
      const { body, unmount } = renderDocEditor(ydoc, {
        mode: "view",
        changeMarks: [markOf({ kind: "removed", above, below })],
      });
      const at = seen(body()).findIndex((words) => words?.startsWith("["));
      unmount();
      return at;
    };
    expect(place([], [])).toBe(0);
    expect(place(["gone.1", idAt(ydoc, 1)], [])).toBe(2);
    expect(place(["gone.1"], [idAt(ydoc, 1)])).toBe(1);
    expect(place(["gone.1"], ["gone.2"])).toBe(3);
  });

  it("follows the blocks while the person types, splits and deletes, and others do too", () => {
    const ydoc = threeLines();
    const { body, editor } = renderDocEditor(ydoc, {
      mode: "edit",
      changeMarks: [markOf({ blockId: idAt(ydoc, 1) }), removed(ydoc, 1, { key: "gone" })],
    });
    const note = "[1 paragraph removed by Claude Code]";
    act(() => void editor().commands.insertContentAt(1, "typed "));
    act(() => void editor().commands.insertContentAt(0, { type: "paragraph" }));
    expect(marked(body())).toEqual(["two"]);
    elsewhere(ydoc, (fragment) => {
      const block = new Y.XmlElement("paragraph");
      block.insert(0, [new Y.XmlText("above")]);
      fragment.insert(0, [block]);
    });
    expect(seen(body())).toEqual(["above", "", "typed one", "two", note, "three"]);
    // Split in two, the first half goes on as the block.
    const two = editor().state.doc.content.size - "three".length - 2 - "two".length - 1;
    act(
      () =>
        void editor()
          .chain()
          .setTextSelection(two + 1)
          .splitBlock()
          .run(),
    );
    expect(marked(body())).toEqual(["t"]);
    expect(seen(body())).toEqual(["above", "", "typed one", "t", "wo", note, "three"]);
    act(() => void editor().commands.selectAll());
    act(() => void editor().commands.deleteSelection());
    expect(marked(body())).toEqual([]);
  });

  it("stays with a block that is replaced in place, and goes with one that is not the same", () => {
    const picture = { type: "docImage", attrs: { alt: "A cat" } };
    const ydoc = seededDoc([heading("one"), heading("two"), picture, heading("three")]);
    const ids = [0, 1, 2, 3].map((at) => idAt(ydoc, at));
    const { body, editor } = renderDocEditor(ydoc, {
      mode: "edit",
      changeMarks: ids.slice(1, 3).map((blockId, at) => markOf({ key: `${at}`, blockId })),
    });
    const markedKinds = () =>
      [...body().querySelectorAll(".zeke-doc-change")].map(({ tagName, textContent }) =>
        textContent === "two" ? tagName : "picture",
      );
    expect(markedKinds()).toEqual(["H2", "picture"]);
    const two = "one".length + 2;
    act(
      () =>
        void editor()
          .chain()
          .setTextSelection(two + 1)
          .setHeading({ level: 3 })
          .run(),
    );
    expect(markedKinds()).toEqual(["H3", "picture"]);
    act(() => {
      const at = two + "two".length + 2;
      const { attrs } = editor().state.doc.nodeAt(at)!;
      const { tr } = editor().state;
      editor().view.dispatch(tr.setNodeMarkup(at, null, { ...attrs, alt: "A dog" }));
    });
    expect(markedKinds()).toEqual(["H3", "picture"]);
    expect([0, 1, 2, 3].map((at) => idAt(ydoc, at))).toEqual(ids);

    // A paragraph is another block to Yjs, and so to whoever takes the change back.
    act(
      () =>
        void editor()
          .chain()
          .setTextSelection(two + 1)
          .setParagraph()
          .run(),
    );
    expect(idAt(ydoc, 1)).not.toBe(ids[1]);
    expect(markedKinds()).toEqual(["picture"]);
    // The next block, though of the same kind, never takes over the mark of a deleted one.
    act(() => void editor().commands.deleteRange({ from: two, to: two + "two".length + 3 }));
    expect(markedKinds()).toEqual([]);
  });

  it("draws nothing anew while the person types and styles, only once blocks change", () => {
    const ydoc = threeLines();
    const { body, editor } = renderDocEditor(ydoc, {
      mode: "edit",
      changeMarks: [
        markOf({ blockId: idAt(ydoc, 1), isOpen: true }),
        removed(ydoc, 1, { key: "gone" }),
        markOf({ key: "third", blockId: idAt(ydoc, 2) }),
      ],
    });
    // The editor gives each block an id with the first edit.
    act(() => void editor().commands.insertContentAt(1, "x"));
    const [node, widget] = [vi.spyOn(Decoration, "node"), vi.spyOn(Decoration, "widget")];
    // ProseMirror and the placeholder draw through the same two.
    const drawn = () => {
      const lines = node.mock.calls.filter(([, , { class: name }]) => name?.includes("zeke-doc"));
      return lines.length + widget.mock.calls.length;
    };
    const two = 1 + "xone".length + 1;
    act(() => void editor().commands.insertContentAt(1, "typed "));
    act(() => void editor().commands.insertContentAt(two + 6 + 2, "W"));
    act(() => void editor().commands.deleteRange({ from: 1, to: 4 }));
    act(() => void editor().chain().setTextSelection({ from: 1, to: 3 }).toggleBold().run());
    expect(drawn()).toBe(0);
    const note = "[1 paragraph removed by Claude Code]";
    const before = "[Earlier wording: was this]";
    expect(seen(body())).toEqual(["ed xone", before, "tWwo", note, "three"]);
    expect(marked(body())).toEqual(["tWwo", "three"]);

    // Joined to the one above, the third is no block any more.
    act(() => {
      const end = editor().state.doc.content.size;
      editor().commands.setTextSelection(end - "three".length - 1);
      editor().commands.joinBackward();
    });
    expect(drawn()).toBeGreaterThan(0);
    expect(marked(body())).toEqual(["tWwothree"]);
    vi.restoreAllMocks();
  });

  it("shows the earlier wording above the new, in place, and hides it again", () => {
    const ydoc = threeLines();
    const marks = [
      markOf({ blockId: idAt(ydoc, 1) }),
      removed(ydoc, 0, { key: "r", before: paragraph(text("deleted")) }),
    ];
    const { body, rerender, editor, select } = renderDocEditor(ydoc, {
      mode: "edit",
      changeMarks: marks,
    });
    select(2, 3);
    const open = marks.map((mark) => ({ ...mark, isOpen: true }));
    act(() => rerender({ mode: "edit", changeMarks: open }));
    expect(seen(body())).toEqual([
      "one",
      "[Earlier wording: deleted]",
      "[Earlier wording: was this]",
      "two",
      "three",
    ]);
    expect(editor().state.selection.from).toBe(2);
    expect(editor().state.selection.to).toBe(3);
    act(() => rerender({ mode: "edit", changeMarks: marks }));
    expect(body().querySelector(".zeke-doc-earlier")).toBeNull();
  });

  it("never reaches the doc, its text or a copy of it", () => {
    const ydoc = threeLines();
    const before = docOf(ydoc);
    const state = Y.encodeStateVector(ydoc);
    const onUpdate = vi.fn<() => void>();
    ydoc.on("update", onUpdate);
    const { editor } = renderDocEditor(ydoc, {
      mode: "edit",
      changeMarks: [
        markOf({ blockId: idAt(ydoc, 0), isOpen: true }),
        removed(ydoc, 1, { key: "r" }),
      ],
    });
    act(() => void editor().commands.selectAll());
    const { dom, text: plain } = editor().view.serializeForClipboard(
      editor().state.selection.content(),
    );
    expect(plain).toBe("one\n\ntwo\n\nthree");
    for (const ours of ["zeke-doc", "was this", "removed", "aria-description"]) {
      expect(dom.innerHTML).not.toContain(ours);
      expect(editor().getHTML()).not.toContain(ours);
    }
    expect(docOf(ydoc)).toEqual(before);
    expect(onUpdate).not.toHaveBeenCalled();
    expect(Y.encodeStateVector(ydoc)).toEqual(state);
  });

  it("offers to copy the earlier wording, which is no block of the doc", async () => {
    const user = userEvent.setup();
    const ydoc = threeLines();
    const link = [{ type: "link", attrs: { href: "https://zeke.so" } }];
    const { body } = renderDocEditor(ydoc, {
      mode: "edit",
      changeMarks: [
        markOf({
          blockId: idAt(ydoc, 0),
          before: { ...paragraph(text("old "), text("link", link)), attrs: { blockId: "b-1" } },
          isOpen: true,
          canCopy: true,
        }),
      ],
    });
    const earlier = body().querySelector(".zeke-doc-earlier");
    expect(earlier?.querySelector("[href], [data-block-id]")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Copy the earlier wording" }));
    expect(await navigator.clipboard.readText()).toBe("old link");
  });

  it("draws nothing of a block it cannot read, and the marks once in StrictMode", () => {
    const ydoc = threeLines();
    const marks = [
      markOf({ blockId: idAt(ydoc, 0), before: { type: "fromTheFuture" }, isOpen: true }),
    ];
    const { body, unmount } = renderDocEditor(ydoc, { mode: "edit", changeMarks: marks });
    expect(seen(body())).toEqual(["one", "two", "three"]);
    expect(marked(body())).toEqual(["one"]);
    unmount();
    const { container } = render(
      <StrictMode>
        <DocEditor ydoc={ydoc} mode="edit" changeMarks={marks} />
      </StrictMode>,
    );
    expect(container.querySelectorAll(".zeke-doc-change")).toHaveLength(1);
  });
});
