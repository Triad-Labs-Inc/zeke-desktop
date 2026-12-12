import type { Editor } from "@tiptap/core";
import { act, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { applyCommentMarkToYDoc } from "@zeke/doc-format";
import * as Y from "yjs";
import { marksMayHaveChanged } from "../src/commentHighlights.ts";
import type { CommentSelection, DocEditorMode } from "../src/index.ts";
import { docOf, paragraph, renderDocEditor, seededDoc, text } from "./helpers.tsx";

/**
 * Comments in the body (`commentHighlights.ts`): open comments drawn from
 * the ids the caller gives, the selected one and a draft highlighted,
 * clicks on commented text reported, and none of it for a viewer.
 */

const comment = (commentId: string) => [{ type: "comment", attrs: { commentId } }];

/** "Beta activation is 62%. Launch in March." with two comments on it. */
const commentedDoc = () =>
  seededDoc([
    paragraph(
      text("Beta activation", comment("c-open")),
      text(" is 62%. "),
      text("Launch in March", comment("c-resolved")),
      text("."),
    ),
  ]);

const open = new Set(["c-open"]);

const spansOf = (body: HTMLElement, className: string) =>
  [...body.querySelectorAll(`.${className}`)].map((element) => element.textContent);

const base64 = /^[A-Za-z0-9+/]+={0,2}$/;

const bytesOf = (value: string) => Uint8Array.from(atob(value), (char) => char.charCodeAt(0));

describe("comment highlights", () => {
  it("draws nothing for a viewer and ignores clicks on commented text", () => {
    const onSelectComment = vi.fn<(commentId: string) => void>();
    const { body } = renderDocEditor(commentedDoc(), {
      mode: "view",
      openCommentIds: open,
      activeCommentId: "c-open",
      draftCommentRange: { from: 1, to: 5 },
      onSelectComment,
    });

    for (const className of [
      "zeke-doc-comment--open",
      "zeke-doc-comment--active",
      "zeke-doc-comment--draft",
    ]) {
      expect(spansOf(body(), className)).toEqual([]);
    }
    const marked = body().querySelector('[data-comment-id="c-open"]');
    if (marked === null) throw new Error("The comment's text did not render.");
    fireEvent.click(marked);
    expect(onSelectComment).not.toHaveBeenCalled();
  });

  it.each(["comment", "edit"] as const)(
    "in %s mode draws open comments only, the active one, and the draft",
    (mode: DocEditorMode) => {
      const ydoc = commentedDoc();
      const before = docOf(ydoc);
      const { body, rerender } = renderDocEditor(ydoc, { mode, openCommentIds: open });

      expect(spansOf(body(), "zeke-doc-comment--open")).toEqual(["Beta activation"]);
      expect(spansOf(body(), "zeke-doc-comment--active")).toEqual([]);

      act(() =>
        rerender({
          mode,
          openCommentIds: open,
          activeCommentId: "c-open",
          draftCommentRange: { from: 17, to: 24 },
        }),
      );
      expect(spansOf(body(), "zeke-doc-comment--active")).toEqual(["Beta activation"]);
      expect(spansOf(body(), "zeke-doc-comment--draft")).toEqual(["is 62%."]);

      // Reopening is only a new set of ids: the doc itself never changes.
      act(() => rerender({ mode, openCommentIds: new Set(["c-open", "c-resolved"]) }));
      expect(spansOf(body(), "zeke-doc-comment--open")).toEqual([
        "Beta activation",
        "Launch in March",
      ]);
      expect(spansOf(body(), "zeke-doc-comment--draft")).toEqual([]);
      expect(docOf(ydoc)).toEqual(before);
    },
  );

  it.each(["comment", "edit"] as const)(
    "in %s mode reports a click on an open comment's text, not a resolved one",
    (mode) => {
      const onSelectComment = vi.fn<(commentId: string) => void>();
      const { body } = renderDocEditor(commentedDoc(), {
        mode,
        openCommentIds: open,
        onSelectComment,
      });
      const resolved = body().querySelector('[data-comment-id="c-resolved"]');
      const opened = body().querySelector('[data-comment-id="c-open"]');
      if (resolved === null || opened === null) throw new Error("The comments did not render.");

      fireEvent.click(resolved);
      expect(onSelectComment).not.toHaveBeenCalled();
      fireEvent.click(opened);
      expect(onSelectComment).toHaveBeenCalledWith("c-open");
    },
  );

  it("hides every comment once the person may only view", () => {
    const { body, rerender } = renderDocEditor(commentedDoc(), {
      mode: "comment",
      openCommentIds: open,
      activeCommentId: "c-open",
      draftCommentRange: { from: 17, to: 24 },
    });
    expect(spansOf(body(), "zeke-doc-comment--open")).toHaveLength(1);

    act(() =>
      rerender({
        mode: "view",
        openCommentIds: open,
        activeCommentId: "c-open",
        draftCommentRange: { from: 17, to: 24 },
      }),
    );
    expect(spansOf(body(), "zeke-doc-comment--open")).toEqual([]);
    expect(spansOf(body(), "zeke-doc-comment--draft")).toEqual([]);
  });

  // The highlight CSS keys off data-comments, not data-mode: a commenter
  // whose doc only reads for now still sees their comments styled.
  it.each([
    ["view with showComments", { mode: "view", showComments: true }, true],
    ["comment", { mode: "comment" }, true],
    ["edit", { mode: "edit" }, true],
    ["view (viewer)", { mode: "view" }, false],
  ] as const)("marks the root for comment styling in %s: %s", (_label, props, styled) => {
    const { container } = renderDocEditor(commentedDoc(), { ...props, openCommentIds: open });
    const root = container.querySelector(".zeke-doc-editor");
    if (!(root instanceof HTMLElement)) throw new Error("The editor did not render.");
    expect(root.hasAttribute("data-comments")).toBe(styled);
    expect(spansOf(root, "zeke-doc-comment--open")).toEqual(styled ? ["Beta activation"] : []);
  });

  it.each([
    [
      "inline code",
      (editor: Editor) => editor.chain().setTextSelection({ from: 1, to: 16 }).toggleCode().run(),
    ],
    [
      "a code block",
      (editor: Editor) => editor.chain().setTextSelection(3).toggleCodeBlock().run(),
    ],
  ] as const)(
    "stops drawing a comment that %s removes, and draws it again on undo",
    (_label, change) => {
      const { body, editor } = renderDocEditor(commentedDoc(), {
        mode: "edit",
        openCommentIds: open,
      });
      expect(spansOf(body(), "zeke-doc-comment--open")).toEqual(["Beta activation"]);

      act(() => {
        change(editor());
      });
      expect(body().querySelector(`[data-comment-id="c-open"]`)).toBeNull();
      expect(spansOf(body(), "zeke-doc-comment--open")).toEqual([]);

      act(() => {
        editor().commands.undo();
      });
      expect(spansOf(body(), "zeke-doc-comment--open")).toEqual(["Beta activation"]);
    },
  );

  it("maps plain typing and deleting, and walks the doc for anything else", () => {
    const { body, editor } = renderDocEditor(
      seededDoc([
        paragraph(text("Beta activation", comment("c-open")), text(" is 62%.")),
        paragraph(text("Launch in March.")),
      ]),
      { mode: "edit", openCommentIds: open },
    );
    const { state, schema } = editor();
    const { comment: commentMark, code: codeMark } = schema.marks;
    const codeBlock = schema.nodes["codeBlock"];
    if (commentMark === undefined || codeMark === undefined || codeBlock === undefined) {
      throw new Error("The schema lacks comment, code or codeBlock.");
    }
    const changes = {
      typing: state.tr.insertText("New ", 1),
      deleting: state.tr.delete(17, 20),
      commentedText: state.tr.insert(
        17,
        schema.text("x", [commentMark.create({ commentId: "c" })]),
      ),
      code: state.tr.addMark(1, 16, codeMark.create()),
      removedMark: state.tr.removeMark(1, 16, commentMark),
      codeBlock: state.tr.setBlockType(1, 1, codeBlock),
      split: state.tr.split(5),
      join: state.tr.delete(24, 27),
    };
    const rebuilt = Object.fromEntries(
      Object.entries(changes).map(([name, transaction]) => [
        name,
        marksMayHaveChanged(transaction),
      ]),
    );
    expect(rebuilt).toEqual({
      typing: false,
      deleting: false,
      commentedText: true,
      code: true,
      removedMark: true,
      codeBlock: true,
      split: true,
      join: true,
    });
    expect(spansOf(body(), "zeke-doc-comment--open")).toEqual(["Beta activation"]);
  });

  it("draws the mark the room adds from a commenter's anchor", async () => {
    const ydoc = seededDoc([paragraph(text("Beta activation is 62%."))]);
    const onRequestComment = vi.fn<(selection: CommentSelection) => void>();
    const before = docOf(ydoc);
    const { body, select, rerender } = renderDocEditor(ydoc, {
      mode: "comment",
      onRequestComment,
      openCommentIds: new Set(["c-new"]),
    });
    select(1, 16);
    await userEvent.setup().click(screen.getByRole("button", { name: "Comment" }));
    const anchor = onRequestComment.mock.calls[0]?.[0].anchor;
    if (anchor === null || anchor === undefined) throw new Error("No anchor was given.");
    // Asking to comment changes nothing in the doc: the room marks it.
    expect(docOf(ydoc)).toEqual(before);

    const room = new Y.Doc();
    Y.applyUpdate(room, Y.encodeStateAsUpdate(ydoc));
    const update = applyCommentMarkToYDoc(
      room,
      { start: bytesOf(anchor.start), end: bytesOf(anchor.end) },
      "c-new",
    );
    if (update === null) throw new Error("The room could not mark the text.");
    act(() => Y.applyUpdate(ydoc, update, "remote"));
    expect(spansOf(body(), "zeke-doc-comment--open")).toEqual(["Beta activation"]);

    act(() => rerender({ mode: "comment", onRequestComment, openCommentIds: new Set() }));
    expect(spansOf(body(), "zeke-doc-comment--open")).toEqual([]);
  });
});

describe("asking to comment", () => {
  it("gives a commenter the selection with its anchor", async () => {
    const onRequestComment = vi.fn<(selection: CommentSelection) => void>();
    const { select } = renderDocEditor(commentedDoc(), { mode: "comment", onRequestComment });
    select(17, 24);
    await userEvent.setup().click(screen.getByRole("button", { name: "Comment" }));

    const selection = onRequestComment.mock.calls[0]?.[0];
    expect(selection).toMatchObject({ from: 17, to: 24, text: "is 62%." });
    expect(selection?.anchor?.start).toMatch(base64);
    expect(selection?.anchor?.end).toMatch(base64);
  });

  it("gives an editor the same from the formatting bar", async () => {
    const onRequestComment = vi.fn<(selection: CommentSelection) => void>();
    const { select } = renderDocEditor(commentedDoc(), { mode: "edit", onRequestComment });
    select(17, 24);
    const toolbar = screen.getByRole("toolbar", { name: "Formatting" });
    await userEvent.setup().click(within(toolbar).getByRole("button", { name: "Comment" }));

    const selection = onRequestComment.mock.calls[0]?.[0];
    expect(selection).toMatchObject({ from: 17, to: 24, text: "is 62%." });
    expect(selection?.anchor?.start).toMatch(base64);
    expect(selection?.anchor?.end).toMatch(base64);
  });

  it("scrolls to a comment's text, never for a viewer", () => {
    const scrolled = vi.fn<(this: Element) => void>(function (this: Element) {
      void this;
    });
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      value: scrolled,
    });
    try {
      const { handle, rerender } = renderDocEditor(commentedDoc(), {
        mode: "comment",
        openCommentIds: open,
      });
      act(() => handle.current?.scrollToComment('c-open"]'));
      expect(scrolled).not.toHaveBeenCalled();
      act(() => handle.current?.scrollToComment("c-open"));
      expect(scrolled).toHaveBeenCalledTimes(1);
      expect(scrolled.mock.contexts[0]?.textContent).toBe("Beta activation");

      act(() => rerender({ mode: "view", openCommentIds: open }));
      act(() => handle.current?.scrollToComment("c-open"));
      expect(scrolled).toHaveBeenCalledTimes(1);
    } finally {
      Reflect.deleteProperty(Element.prototype, "scrollIntoView");
    }
  });
});
