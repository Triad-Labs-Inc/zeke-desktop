// @vitest-environment jsdom
import {
  defaultStudioSlideTheme,
  studioMaxTableCols,
  studioMaxTableRows,
  type StudioSlideElement,
  studioSlideHeight,
  type StudioSlidesDeck,
  studioSlidesSchemaVersion,
  studioSlideTableCornerRadius,
  type StudioSlideTableElement,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { studioSlideTableLayout } from "@zeke/shared/studioSlidesTables";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioSlidesEditor } from "../src/renderer/components/studio/studio-slides-editor.tsx";
import {
  createStudioSlidesSession,
  type StudioSlidesImportImage,
  type StudioSlidesSave,
  type StudioSlidesSession,
  studioSlidesTableEditsNotReapplied,
} from "../src/renderer/lib/studioSlidesSession.ts";
import { installDialogShims } from "./fakeZeke.tsx";
import { savedAnswer } from "./studioSlidesFixtures.ts";

installDialogShims();

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const deckWith = (elements: ReadonlyArray<StudioSlideElement>): StudioSlidesDeck => ({
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [{ id: "slide-1", elements }],
});

const tableOf = (rows: ReadonlyArray<ReadonlyArray<string>>): StudioSlideTableElement => ({
  id: "t1",
  kind: "table",
  x: 100,
  y: 100,
  width: 600,
  height: 200,
  rows,
});

const grid = (rows: number, columns: number) =>
  Array.from({ length: rows }, (_row, r) =>
    Array.from({ length: columns }, (_cell, c) => `${r}.${c}`),
  );

const makeSession = (deck: StudioSlidesDeck): StudioSlidesSession =>
  createStudioSlidesSession({
    assets: [],
    deck,
    versionId: "ver-1",
    versionNumber: 1,
    canEdit: true,
    save: vi.fn<StudioSlidesSave>(async () => savedAnswer(2, [], "ver-2")),
    requestLatest: () => undefined,
    importImage: vi.fn<StudioSlidesImportImage>(),
    saveDelayMs: 60_000,
  });

const renderEditor = (session: StudioSlidesSession) =>
  render(
    <StudioSlidesEditor
      session={session}
      title="Q4 Review"
      subtitle="Studio · Only you"
      charts={[]}
      resolvedAssets={{}}
      exporting={false}
      onExportPdf={async () => undefined}
      onExportPptx={async () => undefined}
    />,
  );

const table = (session: StudioSlidesSession): StudioSlideTableElement => {
  const el = session.getSnapshot().deck.slides[0]!.elements[0];
  if (el?.kind !== "table") {
    throw new Error("The slide has no table.");
  }
  return el;
};
const stage = () => screen.getByTestId("slides-stage");
const panel = () => screen.getByRole("complementary", { name: "Format" });
const cellEditor = () => screen.getByTestId("slides-table-cell-editor");
const undo = () =>
  fireEvent.keyDown(document.activeElement ?? stage(), { key: "z", metaKey: true });
const tab = (shiftKey = false) => fireEvent.keyDown(cellEditor(), { key: "Tab", shiftKey });
const type = (text: string) => fireEvent.change(cellEditor(), { target: { value: text } });
const panelButton = (name: string) => within(panel()).getByRole("button", { name });

/** Selects the table from the keyboard and starts typing in its first cell. */
const editFirstCell = () => {
  stage().focus();
  fireEvent.keyDown(stage(), { key: "Tab" });
  fireEvent.keyDown(stage(), { key: "Enter" });
};

describe("inserting a table", () => {
  it("inserts the size picked from the Insert menu, ready to type in its first cell", () => {
    const session = makeSession(deckWith([]));
    renderEditor(session);
    fireEvent.click(screen.getByRole("button", { name: "Insert" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Table" }));
    const picker = screen.getByRole("group", { name: "Table size" });
    fireEvent.pointerEnter(within(picker).getByRole("menuitem", { name: "3 by 4 table" }));
    expect(picker.parentElement?.textContent).toContain("3 × 4");
    fireEvent.click(within(picker).getByRole("menuitem", { name: "3 by 4 table" }));
    expect(table(session).rows).toHaveLength(3);
    expect(table(session).rows[0]).toHaveLength(4);
    expect(table(session).headerRow).toBe(true);
    expect(cellEditor().getAttribute("aria-label")).toBe("Row 1, column 1");
    expect(document.activeElement).toBe(cellEditor());
    expect(within(panel()).getByRole("heading", { name: "Table · row 1, column 1" })).toBeTruthy();
  });

  it("picks a size from the keyboard: the arrows move across and down, Enter inserts", () => {
    const session = makeSession(deckWith([]));
    renderEditor(session);
    fireEvent.click(screen.getByRole("button", { name: "Insert" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Table" }));
    const picker = screen.getByRole("group", { name: "Table size" });
    within(picker).getByRole("menuitem", { name: "1 by 1 table" }).focus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement?.getAttribute("aria-label")).toBe("3 by 2 table");
    fireEvent.keyDown(document.activeElement!, { key: "Enter" });
    expect(table(session).rows).toHaveLength(3);
    expect(table(session).rows[0]).toHaveLength(2);
  });
});

describe("typing in cells", () => {
  it("types in a cell, moves with Tab and Shift-Tab, and undoes a run of typing in one step", () => {
    const session = makeSession(deckWith([tableOf(grid(2, 2))]));
    renderEditor(session);
    editFirstCell();
    type("P");
    type("Plan");
    expect(table(session).rows[0]![0]).toBe("Plan");
    tab();
    expect(cellEditor().getAttribute("aria-label")).toBe("Row 1, column 2");
    tab();
    expect(cellEditor().getAttribute("aria-label")).toBe("Row 2, column 1");
    tab(true);
    expect(cellEditor().getAttribute("aria-label")).toBe("Row 1, column 2");
    undo();
    expect(table(session).rows[0]![0]).toBe("0.0");
    // The deck's text shows at once in the cell being typed in.
    tab(true);
    expect(cellEditor()).toHaveProperty("value", "0.0");
  });

  it("clips a cell partly below a shortened table to the table's box, as the slide does", () => {
    const rows = grid(3, 2);
    const layout = studioSlideTableLayout(tableOf(rows));
    // The box ends halfway down the second row.
    const height = layout.rows[1]!.y - 100 + layout.rows[1]!.height / 2;
    const session = makeSession(deckWith([{ ...tableOf(rows), height }]));
    renderEditor(session);
    editFirstCell();
    tab();
    tab();
    expect(cellEditor().getAttribute("aria-label")).toBe("Row 2, column 1");
    // The field keeps the whole row; the table's box around it clips it.
    expect(Number.parseFloat(cellEditor().style.height)).toBeCloseTo(layout.rows[1]!.height);
    const box = screen.getByTestId("slides-table-cell-editor-box");
    expect(box.contains(cellEditor())).toBe(true);
    expect(box.className).toContain("overflow-hidden");
    expect(Number.parseFloat(box.style.height)).toBeCloseTo(height);
    expect(box.style.borderRadius).toBe(`${studioSlideTableCornerRadius}px`);
  });

  it("stops Tab at the last row a shortened table shows, so no one types in a hidden cell", () => {
    const rows = grid(3, 2);
    const layout = studioSlideTableLayout(tableOf(rows));
    // The box ends halfway down the second row, hiding the third.
    const height = layout.rows[1]!.y - 100 + layout.rows[1]!.height / 2;
    const session = makeSession(deckWith([{ ...tableOf(rows), height }]));
    renderEditor(session);
    editFirstCell();
    tab();
    tab();
    tab();
    expect(cellEditor().getAttribute("aria-label")).toBe("Row 2, column 2");
    tab();
    expect(cellEditor().getAttribute("aria-label")).toBe("Row 2, column 2");
    expect(table(session).rows).toEqual(rows);
    tab(true);
    expect(cellEditor().getAttribute("aria-label")).toBe("Row 2, column 1");
  });

  it("types in the cell a click lands on, also on a turned table; a drag moves the table instead", () => {
    const upright = tableOf(grid(3, 3));
    const fitted = { ...upright, height: studioSlideTableLayout(upright).contentHeight };
    const session = makeSession(deckWith([{ ...fitted, rotation: 180 }]));
    renderEditor(session);
    const slide = stage();
    slide.setPointerCapture = () => undefined;
    vi.spyOn(slide, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, studioSlideWidth, studioSlideHeight),
    );
    const layout = studioSlideTableLayout(table(session));
    // Half a turn puts the last cell where the first one is drawn upright.
    const first = {
      clientX: layout.columns[0]!.x + 20,
      clientY: layout.rows[0]!.y + 10,
    };
    fireEvent.pointerDown(slide, { pointerId: 1, button: 0, ...first });
    fireEvent.pointerUp(slide, { pointerId: 1, ...first });
    expect(cellEditor().getAttribute("aria-label")).toBe("Row 3, column 3");

    const moved = { clientX: first.clientX + 40, clientY: first.clientY + 30 };
    fireEvent.pointerDown(slide, { pointerId: 2, button: 0, ...first });
    fireEvent.pointerMove(slide, { pointerId: 2, ...moved });
    fireEvent.pointerUp(slide, { pointerId: 2, ...moved });
    expect(screen.queryByTestId("slides-table-cell-editor")).toBeNull();
    expect(table(session)).toMatchObject({ x: 140, y: 130 });
  });

  it("adds a row with Tab in the last cell, and stops at the row limit", () => {
    const session = makeSession(deckWith([tableOf(grid(2, 2))]));
    renderEditor(session);
    editFirstCell();
    tab();
    tab();
    tab();
    tab();
    expect(table(session).rows).toHaveLength(3);
    expect(table(session).rows[2]).toEqual(["", ""]);
    expect(cellEditor().getAttribute("aria-label")).toBe("Row 3, column 1");
    // The table grew to show the new row.
    expect(table(session).height).toBeCloseTo(
      studioSlideTableLayout(table(session)).contentHeight,
      1,
    );
    undo();
    expect(table(session).rows).toHaveLength(2);
    cleanup();

    const tall = tableOf(grid(studioMaxTableRows, 1));
    const full = makeSession(
      deckWith([{ ...tall, height: studioSlideTableLayout(tall).contentHeight }]),
    );
    renderEditor(full);
    editFirstCell();
    for (let i = 1; i < studioMaxTableRows; i += 1) {
      tab();
    }
    tab();
    expect(table(full).rows).toHaveLength(studioMaxTableRows);
    expect(screen.getByText(`A table holds at most ${studioMaxTableRows} rows.`)).toBeTruthy();
  });

  it("keeps an agent's change to the table's cells over the person's reapplied typing, and says so", () => {
    const session = makeSession(deckWith([tableOf([["Revenue", "b"]])]));
    renderEditor(session);
    editFirstCell();
    type("Q4 Revenue");
    // The agent added a unit to the cell before the person's typing was saved.
    act(() => {
      session.receiveVersion({
        deck: deckWith([tableOf([["Revenue (USD)", "b"]])]),
        assets: [],
        versionId: "agent-2",
        versionNumber: 2,
      });
    });
    const problem = session.getSnapshot().problem;
    expect(problem?.kind).toBe("conflict");
    act(() => {
      if (problem?.kind === "conflict") problem.reapply?.();
    });
    // Merging the two could drop the agent's text, so the person's typing is left out.
    expect(table(session).rows[0]![0]).toBe("Revenue (USD)");
    expect(session.getSnapshot().notice?.message).toBe(studioSlidesTableEditsNotReapplied);
  });

  it("leaves ⌃M to the cell being typed in", () => {
    const session = makeSession(deckWith([tableOf(grid(2, 2))]));
    renderEditor(session);
    editFirstCell();
    fireEvent.keyDown(cellEditor(), { key: "m", ctrlKey: true });
    expect(session.getSnapshot().deck.slides).toHaveLength(1);
  });

  it("forgets a cell an undo or another writer removed, everywhere at once", () => {
    const session = makeSession(deckWith([tableOf(grid(2, 2))]));
    renderEditor(session);
    editFirstCell();
    for (let i = 0; i < 4; i += 1) {
      tab();
    }
    expect(within(panel()).getByRole("heading", { name: "Table · row 3, column 1" })).toBeTruthy();
    undo();
    expect(table(session).rows).toHaveLength(2);
    // No cell is chosen: the panel, the stage and the editor all agree.
    expect(within(panel()).getByRole("heading", { name: "Table" })).toBeTruthy();
    expect(screen.queryByTestId("slides-table-cell-editor")).toBeNull();
    expect(within(panel()).queryByRole("button", { name: "Row above" })).toBeNull();
    // A redo brings the row back without taking the person back into it.
    fireEvent.keyDown(stage(), { key: "z", metaKey: true, shiftKey: true });
    expect(table(session).rows).toHaveLength(3);
    expect(screen.queryByTestId("slides-table-cell-editor")).toBeNull();
    expect(within(panel()).getByRole("heading", { name: "Table" })).toBeTruthy();
  });

  it("forgets a cell an agent's version removed", () => {
    const session = makeSession(deckWith([tableOf(grid(3, 2))]));
    renderEditor(session);
    editFirstCell();
    for (let i = 0; i < 4; i += 1) {
      tab();
    }
    expect(cellEditor().getAttribute("aria-label")).toBe("Row 3, column 1");
    act(() => {
      session.receiveVersion({
        deck: deckWith([tableOf(grid(2, 2))]),
        assets: [],
        versionId: "agent-2",
        versionNumber: 2,
      });
    });
    expect(screen.queryByTestId("slides-table-cell-editor")).toBeNull();
    expect(within(panel()).getByRole("heading", { name: "Table" })).toBeTruthy();
  });

  it("stops typing with Escape and keeps the table selected; Escape never closes the deck", () => {
    const onClose = vi.fn<() => void>();
    const session = makeSession(deckWith([tableOf(grid(2, 2))]));
    render(
      <StudioSlidesEditor
        session={session}
        title="Q4 Review"
        subtitle="Studio · Only you"
        charts={[]}
        resolvedAssets={{}}
        exporting={false}
        onExportPdf={async () => undefined}
        onExportPptx={async () => undefined}
        onClose={onClose}
      />,
    );
    editFirstCell();
    fireEvent.keyDown(cellEditor(), { key: "Escape" });
    expect(screen.queryByTestId("slides-table-cell-editor")).toBeNull();
    expect(document.activeElement).toBe(stage());
    expect(within(panel()).getByRole("heading", { name: "Table" })).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("rows and columns from the Format panel", () => {
  it("adds and deletes rows and columns beside the cell being typed in, each one undo step", () => {
    const session = makeSession(deckWith([tableOf(grid(2, 2))]));
    renderEditor(session);
    editFirstCell();
    tab();
    tab(); // Row 2, column 1.
    fireEvent.click(panelButton("Row above"));
    expect(table(session).rows.map((row) => row[0])).toEqual(["0.0", "", "1.0"]);
    // Typing stays in the same cell, now one row down.
    expect(cellEditor().getAttribute("aria-label")).toBe("Row 3, column 1");
    fireEvent.click(panelButton("Row below"));
    expect(table(session).rows).toHaveLength(4);
    fireEvent.click(panelButton("Column left"));
    expect(table(session).rows[0]).toEqual(["", "0.0", "0.1"]);
    fireEvent.click(panelButton("Column right"));
    expect(table(session).rows[0]).toHaveLength(4);
    fireEvent.click(panelButton("Delete row"));
    fireEvent.click(panelButton("Delete column"));
    expect(table(session).rows).toHaveLength(3);
    expect(table(session).rows[0]).toHaveLength(3);
    for (let i = 0; i < 6; i += 1) {
      undo();
    }
    expect(table(session).rows).toEqual(grid(2, 2));
  });

  it("turns off what would pass the format's limits", () => {
    const session = makeSession(deckWith([tableOf(grid(studioMaxTableRows, studioMaxTableCols))]));
    renderEditor(session);
    editFirstCell();
    for (const name of ["Row above", "Row below", "Column left", "Column right"]) {
      expect(panelButton(name).hasAttribute("disabled")).toBe(true);
    }
    cleanup();
    const single = makeSession(deckWith([tableOf([["only"]])]));
    renderEditor(single);
    editFirstCell();
    expect(panelButton("Delete row").hasAttribute("disabled")).toBe(true);
    expect(panelButton("Delete column").hasAttribute("disabled")).toBe(true);
  });
});

describe("the table's format", () => {
  it("turns the header row off and on, with undo", () => {
    const session = makeSession(deckWith([tableOf(grid(2, 2))]));
    renderEditor(session);
    stage().focus();
    fireEvent.keyDown(stage(), { key: "Tab" });
    const header = within(panel()).getByRole("switch", { name: "Header row" });
    expect(header.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(header);
    expect(table(session).headerRow).toBe(false);
    undo();
    expect(table(session).headerRow).toBeUndefined();
  });

  it("fills the cell being typed in, or every cell when none is, and sets which lines show", () => {
    const session = makeSession(deckWith([tableOf(grid(2, 2))]));
    renderEditor(session);
    editFirstCell();
    tab();
    fireEvent.click(within(panel()).getByRole("button", { name: /^Cell fill/ }));
    fireEvent.click(screen.getByRole("button", { name: /^Accent/ }));
    expect(table(session).cellFills).toEqual([
      [null, defaultStudioSlideTheme.accent],
      [null, null],
    ]);
    fireEvent.keyDown(cellEditor(), { key: "Escape" });
    fireEvent.click(within(panel()).getByRole("button", { name: /^Cell fill/ }));
    fireEvent.click(screen.getByRole("button", { name: "None" }));
    expect(table(session).cellFills).toBeUndefined();

    fireEvent.click(within(panel()).getByRole("button", { name: "Borders, All" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Rows only" }));
    expect(table(session).borders).toBe("rows");
    expect(stage().querySelectorAll('[data-element-kind="table"] line')).toHaveLength(1);
  });

  it("lines up the chosen cell's column from the panel and in the cell being typed in, with undo", () => {
    const session = makeSession(deckWith([tableOf(grid(2, 3))]));
    renderEditor(session);
    editFirstCell();
    tab(); // Row 1, column 2.
    const alignment = within(panel()).getByRole("radiogroup", { name: "Column 2 alignment" });
    fireEvent.click(within(alignment).getByRole("radio", { name: "Right" }));
    expect(table(session).columnAligns).toEqual(["left", "right", "left"]);
    expect(cellEditor().style.textAlign).toBe("right");
    expect(
      within(alignment).getByRole("radio", { name: "Right" }).getAttribute("aria-checked"),
    ).toBe("true");
    const drawn = [...stage().querySelectorAll('[data-element-kind="table"] text')];
    expect(drawn.find((text) => text.textContent === "1.1")?.getAttribute("text-anchor")).toBe(
      "end",
    );
    // A column added on the left moves the alignment with its column.
    fireEvent.click(panelButton("Column left"));
    expect(table(session).columnAligns).toEqual(["left", "left", "right", "left"]);
    undo();
    undo();
    expect(table(session).columnAligns).toBeUndefined();
  });
});
