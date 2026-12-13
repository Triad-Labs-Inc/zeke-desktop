import { slashCommands } from "@zeke/doc-editor";
import { describe, expect, it } from "vitest";
import { blockChoices, type ToolbarState } from "../src/lib/docEditorBridge.ts";
import {
  blockChoiceLabels,
  buttonAction,
  initialToolbarState,
  isButtonActive,
  isButtonEnabled,
  type KeyboardBarButton,
  keyboardBarButtons,
  linkPromptFor,
  sameToolbarState,
  trayButtons,
} from "../src/lib/docFormattingModel.ts";

const boldHeading: ToolbarState = {
  ...initialToolbarState,
  block: "heading2",
  bold: true,
  canComment: true,
};

const button = (id: KeyboardBarButton["id"]): KeyboardBarButton => {
  const found = [...keyboardBarButtons, ...trayButtons].find((each) => each.id === id);
  if (found === undefined) throw new Error(`No ${id} button.`);
  return found;
};

describe("the keyboard's formatting bar", () => {
  it("offers the same blocks as the desktop's slash menu", () => {
    expect([...blockChoices]).toEqual(slashCommands.map((command) => command.id));
    expect(blockChoices.map((choice) => blockChoiceLabels[choice])).toEqual(
      slashCommands.map((command) => command.label),
    );
  });

  it("leads with the tray, bold and italic, the lists, then Image (Paper I3, Option A)", () => {
    expect(keyboardBarButtons.map((each) => each.id)).toEqual([
      "blocks",
      "bold",
      "italic",
      "divider",
      "bulletList",
      "taskList",
      "image",
    ]);
    // The rest of the desktop's inline controls are in the tray (Paper M4).
    expect(trayButtons.map((each) => each.id)).toEqual(["strike", "code", "link"]);
  });

  it("keeps Quote and Code block in the tray's block menu, off the main row", () => {
    const mainRow: ReadonlyArray<string> = keyboardBarButtons.map((each) => each.id);
    expect(mainRow).not.toContain("blockquote");
    expect(mainRow).not.toContain("codeBlock");
    // The tray lists every block kind, these two among them.
    expect(blockChoices).toContain("blockquote");
    expect(blockChoices).toContain("codeBlock");
  });

  it("fits one row of a 375-point iPhone, so it never scrolls", () => {
    // Six 36-point buttons, the hairline, 12 points of padding, and Comment at its widest (120).
    const buttons = keyboardBarButtons.filter((each) => each.id !== "divider").length;
    const dividers = keyboardBarButtons.length - buttons;
    expect(buttons * 36 + dividers + 12 + 120).toBeLessThanOrEqual(375);
  });

  it("opens the picker from Image, which is never shown as on and works in a code block", () => {
    const inCode: ToolbarState = { ...initialToolbarState, block: "codeBlock", inCode: true };
    expect(buttonAction(button("image"), initialToolbarState)).toEqual({ kind: "pickImage" });
    expect(buttonAction(button("image"), inCode)).toEqual({ kind: "pickImage" });
    expect(isButtonActive(button("image"), initialToolbarState, false)).toBe(false);
    expect(isButtonEnabled(button("image"), inCode)).toBe(true);
  });

  it("shows marks, the link and the block around the selection as on", () => {
    const state: ToolbarState = { ...boldHeading, block: "taskList", link: "https://a.example" };
    expect(isButtonActive(button("bold"), state, false)).toBe(true);
    expect(isButtonActive(button("italic"), state, false)).toBe(false);
    expect(isButtonActive(button("link"), state, false)).toBe(true);
    expect(isButtonActive(button("taskList"), state, false)).toBe(true);
    expect(isButtonActive(button("bulletList"), state, false)).toBe(false);
    expect(isButtonActive(button("blocks"), state, true)).toBe(true);
  });

  it("sends a mark, toggles a block back to text, and opens the block menu and link prompt", () => {
    expect(buttonAction(button("italic"), initialToolbarState)).toEqual({
      kind: "command",
      command: { kind: "mark", mark: "italic" },
    });
    expect(buttonAction(button("bulletList"), initialToolbarState)).toEqual({
      kind: "command",
      command: { kind: "block", block: "bulletList" },
    });
    expect(
      buttonAction(button("bulletList"), { ...initialToolbarState, block: "bulletList" }),
    ).toEqual({ kind: "command", command: { kind: "block", block: "paragraph" } });
    expect(buttonAction(button("blocks"), initialToolbarState)).toEqual({ kind: "toggleBlocks" });
    expect(buttonAction(button("link"), initialToolbarState)).toEqual({ kind: "editLink" });
  });

  it("offers no inline formatting inside a code block", () => {
    const inCode: ToolbarState = { ...initialToolbarState, block: "codeBlock", inCode: true };
    for (const id of ["bold", "italic", "strike", "code", "link"] as const) {
      expect(isButtonEnabled(button(id), inCode)).toBe(false);
      expect(buttonAction(button(id), inCode)).toEqual({ kind: "none" });
    }
    expect(isButtonEnabled(button("taskList"), inCode)).toBe(true);
    expect(isButtonEnabled(button("blocks"), inCode)).toBe(true);
  });

  it("compares states value by value, so the page posts only a change", () => {
    expect(sameToolbarState(boldHeading, { ...boldHeading })).toBe(true);
    expect(sameToolbarState(boldHeading, { ...boldHeading, canComment: false })).toBe(false);
    expect(sameToolbarState(initialToolbarState, { ...initialToolbarState, link: "x" })).toBe(
      false,
    );
  });

  it("prompts for a new link, or for the one under the selection", () => {
    expect(linkPromptFor(initialToolbarState)).toEqual({
      title: "Add link",
      value: "",
      canRemove: false,
      problem: null,
    });
    expect(linkPromptFor({ ...initialToolbarState, link: "https://fernhill.example" })).toEqual({
      title: "Edit link",
      value: "https://fernhill.example",
      canRemove: true,
      problem: null,
    });
  });
});
