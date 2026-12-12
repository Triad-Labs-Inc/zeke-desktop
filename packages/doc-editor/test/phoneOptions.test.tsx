import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { paragraph, renderDocEditor, seededDoc, text } from "./helpers.tsx";

// The iPhone's WebView turns the floating formatting bar and the slash menu
// off (iOS's selection menu and the keyboard's bar replace them); the
// desktop window keeps both by default.

const selectedDoc = (props: Parameters<typeof renderDocEditor>[1]) => {
  const ydoc = seededDoc([paragraph(text("Kestrel Freight ships Fernhill orders"))]);
  const view = renderDocEditor(ydoc, props);
  view.select(1, 8);
  return view;
};

describe("selection toolbar option", () => {
  it("shows the formatting bar over a selection by default", () => {
    selectedDoc({ mode: "edit" });
    expect(screen.getByRole("toolbar", { name: "Formatting" })).toBeTruthy();
  });

  it("shows no formatting bar with showSelectionToolbar={false}, and the body still edits", () => {
    const view = selectedDoc({ mode: "edit", showSelectionToolbar: false });
    expect(screen.queryByRole("toolbar")).toBeNull();
    expect(view.editor().isEditable).toBe(true);
  });
});

describe("slash menu option", () => {
  it("opens the block menu on / by default", async () => {
    const view = renderDocEditor(new Y.Doc(), { mode: "edit" });
    const user = userEvent.setup();
    await user.click(view.body());
    await user.keyboard("/");
    expect(screen.getAllByRole("option").length).toBeGreaterThan(0);
  });

  it("types a plain / with showSlashMenu={false}", async () => {
    const view = renderDocEditor(new Y.Doc(), { mode: "edit", showSlashMenu: false });
    const user = userEvent.setup();
    await user.click(view.body());
    await user.keyboard("/");
    expect(screen.queryByRole("option")).toBeNull();
    expect(view.body().textContent).toBe("/");
  });
});
