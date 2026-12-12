import { describe, expect, it, onTestFinished } from "vitest";
import {
  commentableSelectionOf,
  commentRefusalOf,
  domSelectionRange,
} from "../src/commentSelection.ts";
import { paragraph, renderDocEditor, seededDoc, text } from "./helpers.tsx";

// The iPhone reads what someone selected from the page itself, and asks
// whether it can take a comment before it opens a comment for it.

const codeBlock = (value: string) => ({ type: "codeBlock", content: [text(value)] });

describe("commentRefusalOf", () => {
  it("takes text, and refuses a bare caret, blank text or only code", () => {
    const view = renderDocEditor(
      seededDoc([
        paragraph(text("Kestrel "), text("Freight", [{ type: "code" }])),
        codeBlock("ship()"),
        paragraph(text("   ")),
      ]),
      { mode: "comment" },
    );
    const { state } = view.editor();
    expect(commentRefusalOf(state, 1, 8)).toBeNull();
    expect(commentRefusalOf(state, 3, 3)).toBe("empty");
    // "Freight" under inline code, then the code block's text.
    expect(commentRefusalOf(state, 9, 16)).toBe("code");
    expect(commentRefusalOf(state, 18, 24)).toBe("code");
    // A run of plain text beside code still takes a comment.
    expect(commentRefusalOf(state, 5, 12)).toBeNull();
    expect(commentRefusalOf(state, 26, 29)).toBe("empty");
  });

  it("refuses code with only blank text beside it", () => {
    const view = renderDocEditor(
      seededDoc([paragraph(text("ship()", [{ type: "code" }]), text(" now"))]),
      { mode: "comment" },
    );
    const { state } = view.editor();
    // "ship()" and the space after it: nothing a comment could show.
    expect(commentRefusalOf(state, 1, 8)).toBe("code");
    // With the "n" of "now" too, it takes one.
    expect(commentRefusalOf(state, 1, 9)).toBeNull();
  });

  it("builds the comment selection only for text that can take one", () => {
    const view = renderDocEditor(seededDoc([paragraph(text("Kestrel Freight"))]), {
      mode: "edit",
    });
    const result = commentableSelectionOf(view.editor(), 9, 16);
    expect(result.ok && result.selection).toMatchObject({ from: 9, to: 16, text: "Freight" });
    expect(result.ok && result.selection.anchor).not.toBeNull();
    expect(commentableSelectionOf(view.editor(), 9, 9)).toEqual({ ok: false, reason: "empty" });
  });
});

describe("domSelectionRange", () => {
  it("maps the page's selection to doc positions, either way round", () => {
    const view = renderDocEditor(
      seededDoc([paragraph(text("Kestrel Freight")), paragraph(text("Fernhill"))]),
      { mode: "comment" },
    );
    const { view: pmView } = view.editor();
    const texts = [...view.body().querySelectorAll("p")].map((node) => node.firstChild);
    const first = texts[0];
    const second = texts[1];
    if (!first || !second) throw new Error("No paragraphs.");
    const selection = document.getSelection()!;
    selection.setBaseAndExtent(second, 4, first, 8);
    expect(domSelectionRange(pmView, selection)).toEqual({ from: 9, to: 22 });
    selection.collapse(first, 2);
    expect(domSelectionRange(pmView, selection)).toBeNull();
    expect(domSelectionRange(pmView, null)).toBeNull();
  });

  it("stands an end outside the body at its start or end, and ignores a selection elsewhere", () => {
    const view = renderDocEditor(seededDoc([paragraph(text("Kestrel Freight"))]), {
      mode: "comment",
    });
    const { view: pmView } = view.editor();
    const before = document.createElement("h1");
    before.textContent = "Fernhill plan";
    document.body.prepend(before);
    onTestFinished(() => before.remove());
    const first = view.body().querySelector("p")!.firstChild!;
    const selection = document.getSelection()!;
    selection.setBaseAndExtent(before.firstChild!, 2, first, 7);
    expect(domSelectionRange(pmView, selection)).toEqual({ from: 0, to: 8 });
    selection.setBaseAndExtent(before.firstChild!, 0, before.firstChild!, 4);
    expect(domSelectionRange(pmView, selection)).toBeNull();
  });

  it("stands an end on an element holding the body after it, as a Select All's", () => {
    const view = renderDocEditor(seededDoc([paragraph(text("Kestrel Freight"))]), {
      mode: "comment",
    });
    const { view: pmView } = view.editor();
    const size = pmView.state.doc.content.size;
    const first = view.body().querySelector("p")!.firstChild!;
    const selection = document.getSelection()!;
    // The end on the page's body element, after all it holds.
    selection.setBaseAndExtent(first, 2, document.body, document.body.childNodes.length);
    expect(domSelectionRange(pmView, selection)).toEqual({ from: 3, to: size });

    // Select All over the whole page, with text before and after the body.
    const before = document.createElement("h1");
    before.textContent = "Fernhill plan";
    const after = document.createElement("p");
    after.textContent = "Kestrel notes";
    document.body.prepend(before);
    document.body.append(after);
    onTestFinished(() => {
      before.remove();
      after.remove();
    });
    selection.selectAllChildren(document.body);
    expect(domSelectionRange(pmView, selection)).toEqual({ from: 0, to: size });
  });
});
