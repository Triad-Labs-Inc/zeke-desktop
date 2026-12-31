// @vitest-environment jsdom
import { deckToYjsUpdate, readDeckFromYDoc } from "@zeke/doc-format/deckEditing";
import { workbookToYjsUpdate } from "@zeke/doc-format/workbookEditing";
import type { DocAccessRole } from "@zeke/shared/docRules";
import { studioSheetsSchemaVersion } from "@zeke/shared/studioSheets";
import {
  defaultStudioSlideTheme,
  studioSlideHeight,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { newStudioSlideTextBox } from "@zeke/shared/studioSlidesObjects";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { DocAgentRunDetailEncoded } from "../src/docsIpc.ts";
import { App } from "../src/renderer/App.tsx";
import {
  channelsView,
  engineDocs,
  engineId,
  installEditorShims,
  oneAccount,
  openDocsPlace,
  workspacesAs,
} from "./docsFixtures.tsx";
import { fakeDoc } from "./fakeDocs.ts";
import { adaSpaces, fakeSpaceSummary } from "./fakeSpaces.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";

/** What everybody in a Space sees of what an agent changed in its decks and workbooks. */

installDialogShims();
installEditorShims();

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const spaceId = "60000000-0000-4000-8000-000000000001";
/** A line goes by itself after a week. */
const at = new Date(Date.now() - 60 * 60 * 1_000).toISOString();

const textBox = (id: string, text: string, y: number) => ({
  ...newStudioSlideTextBox(id),
  y,
  paragraphs: [{ runs: [{ text }] }],
});
const deckUpdate = deckToYjsUpdate({
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [
    { id: "intro", title: "December update", elements: [textBox("hello", "Welcome", 200)] },
    {
      id: "ship",
      title: "Shipping",
      elements: [
        textBox("head", "We ship on Friday", 200),
        textBox("more", "The signed build runs", 400),
      ],
    },
  ],
});
const workbookUpdate = workbookToYjsUpdate({
  schemaVersion: studioSheetsSchemaVersion,
  sheets: [
    {
      sheetId: "s-check",
      name: "Checklist",
      index: 0,
      cells: { A1: { input: "Signed build" }, C1: { input: "Done" } },
    },
    { sheetId: "s-late", name: "Later", index: 1, cells: { B40: { input: "Jonah" } } },
  ],
  charts: [],
});

type Encoded = DocAgentRunDetailEncoded;
type Mark = Encoded["marks"][number];
const markOf = (blockId: string, kind: Mark["kind"], more: Partial<Mark> = {}): Mark => ({
  key: `${blockId} ${more.elementId ?? more.cell ?? ""}`,
  kind,
  blockId,
  before: null,
  wasKind: null,
  above: [],
  below: [],
  ...more,
});
const runOf = (
  summary: Encoded["run"]["summary"],
  marks: ReadonlyArray<Mark>,
  undone: Encoded["run"]["undone"] = null,
): Encoded => ({
  _tag: "DocAgentRunDetail",
  run: {
    _tag: "DocAgentRun",
    id: "71000000-0000-4000-8000-000000000001",
    runKey: null,
    agent: "Claude Code",
    person: { userId: "u-maya", name: "Maya Lind" },
    summary,
    changedAt: at,
    undone,
  },
  marks,
});
/** Undone but for what Jonah edited. */
const keptOne: Encoded["run"]["undone"] = {
  restored: 2,
  removed: 0,
  edited: 1,
  tied: 0,
  onlyCopy: 0,
  stillThere: 0,
  noun: "paragraph",
  title: null,
  editors: [{ userId: "u-jonah", name: "Jonah Reyes" }],
  isEditorUnknown: false,
  by: { userId: adaAccount.id, name: "Ada" },
  at,
};

const slidesSummary = {
  kind: "slides",
  added: 0,
  changed: 1,
  moved: 0,
  removed: 0,
  renamed: false,
} as const;
const deckMarks = (canEdit: boolean) => [
  markOf("ship", "changed", {
    elementId: "head",
    before: canEdit ? { text: "We ship when the build passes" } : null,
  }),
  markOf("ship", "added", { elementId: "more" }),
];
const sheetsSummary = {
  kind: "sheets",
  cells: 2,
  added: 0,
  changed: 0,
  moved: 0,
  removed: 0,
  charts: 0,
  namedRanges: 0,
  renamed: false,
} as const;
const lateMark = (canEdit: boolean) =>
  markOf("s-late", "changed", { cell: "B40", before: canEdit ? { input: "Nobody" } : null });
const workbookMarks = (canEdit: boolean) => [
  markOf("s-check", "changed", { cell: "C1", before: canEdit ? { input: "To do" } : null }),
  lateMark(canEdit),
];

const open = async ({
  kind,
  role = "edit",
  isInSpace = true,
}: {
  readonly kind: "slides" | "sheets";
  readonly role?: DocAccessRole;
  readonly isInSpace?: boolean;
}) => {
  const canEdit = role === "edit";
  const [before, after] =
    kind === "slides"
      ? [
          runOf(slidesSummary, deckMarks(canEdit)),
          runOf(slidesSummary, deckMarks(canEdit).slice(0, 1), keptOne),
        ]
      : [
          runOf(sheetsSummary, workbookMarks(canEdit)),
          runOf(sheetsSummary, [lateMark(canEdit)], keptOne),
        ];
  const server = { runs: [before], after };
  /** What main had of the person's own edits as each Undo was asked for. */
  const sentAtUndo: Array<Y.Doc> = [];
  const update = kind === "slides" ? deckUpdate : workbookUpdate;
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(),
    docs: engineDocs([
      fakeDoc("d-december", "December update", {
        kind,
        spaceId: isInSpace ? spaceId : null,
        isShared: isInSpace,
        role,
      }),
    ]),
    spaces: adaSpaces([fakeSpaceSummary(spaceId, "Fernhill", { role })]),
    openDocSnapshot: () => update,
    openState: (base) => ({ ...base, role, canEdit }),
    calculateWorkbook: (workbook) => ({ status: "done", value: workbook }),
    agentRuns: () => server.runs,
    undoAgentRun: () => {
      const sent = new Y.Doc();
      Y.applyUpdate(sent, update);
      for (const each of zeke.docUpdates) Y.applyUpdate(sent, each.update);
      sentAtUndo.push(sent);
      server.runs = [server.after];
      return { status: "done", value: server.after };
    },
  });
  const user = userEvent.setup();
  render(<App />);
  const nav = await openDocsPlace(user);
  if (isInSpace) {
    await user.click(
      await within(nav).findByRole("button", { name: "Show the documents of Fernhill" }),
    );
  }
  await user.click(await within(nav).findByRole("button", { name: /^December update/ }));
  const page = await screen.findByRole("main", { name: "December update" });
  await (kind === "slides"
    ? within(page).findByRole("navigation", { name: "Slides" })
    : within(page).findByRole("grid"));
  return { zeke, user, page, server, sentAtUndo };
};

const bar = () => screen.findByRole("group", { name: "Agents’ changes" });
const button = (name: string | RegExp) => screen.getByRole("button", { name });
/** The bar's own: the editor's toolbar has an Undo too. */
const undo = () => {
  const group = screen.getByRole("group", { name: "Agents’ changes" });
  return within(group).queryByRole("button", { name: "Undo" });
};
const lineOf = async () => (await bar()).querySelector("p")?.textContent;
const texts = (testId: string) =>
  screen.queryAllByTestId(testId).map(({ textContent }) => textContent);
const slideShown = () =>
  screen
    .getAllByRole("button", { name: /^Slide \d+:/ })
    .find((each) => each.getAttribute("aria-current") === "true")
    ?.getAttribute("aria-label");

describe("the line over a Space's deck an agent changed", () => {
  it("goes to the changed slide, and shows the earlier words struck through over the new", async () => {
    const { user } = await open({ kind: "slides" });
    expect(await lineOf()).toMatch(/^Maya changed 1 slide with Claude Code.+/);
    expect(screen.queryByTestId("slide-changed-line")).toBeNull();

    await user.click(button("Show changes"));
    await waitFor(() => expect(slideShown()).toBe("Slide 2: Shipping, changed"));
    // One line, beside the one slide in the list that changed.
    const line = screen.getByTestId("slide-changed-line");
    expect(within(line.closest("li")!).getByRole("button", { name: /^Slide 2:/ })).toBeTruthy();
    expect(texts("slide-change-earlier")).toEqual(["Before: We ship when the build passes"]);
    expect(screen.getByTestId("slide-change-earlier").querySelector("s")).toBeTruthy();
    // The one that is new has no earlier words: it is outlined.
    expect(texts("slide-change-outline")).toEqual(["added"]);

    await user.click(button("Hide changes"));
    await waitFor(() => expect(screen.queryByTestId("slide-changed-line")).toBeNull());
    expect(screen.queryByTestId("slide-changes")).toBeNull();
    expect(slideShown()).toBe("Slide 2: Shipping");
  }, 20_000);

  it("undoes it for everyone, says what stays and why, and goes to that", async () => {
    const { zeke, user } = await open({ kind: "slides" });
    await bar();
    await user.click(undo()!);
    await waitFor(async () =>
      expect(await lineOf()).toBe("2 changes undone. 1 kept, because Jonah edited it."),
    );
    expect(
      zeke.docCalls.filter(({ name }) => name === "undoDocAgentRun").map(({ args }) => args),
    ).toEqual([[adaAccount.id, engineId, "d-december", "71000000-0000-4000-8000-000000000001"]]);
    expect(undo()).toBeNull();
    await user.click(button("Show it"));
    await waitFor(() => expect(slideShown()).toBe("Slide 2: Shipping, changed"));
    expect(texts("slide-change-earlier")).toHaveLength(1);
  }, 20_000);

  it("puts what is typed in the Format panel in the deck before it asks for an Undo", async () => {
    const { sentAtUndo } = await open({ kind: "slides" });
    await bar();
    fireEvent.click(button(/^Slide 2:/));
    const slide = screen.getByLabelText("Slide 2");
    act(() => slide.focus());
    fireEvent.keyDown(slide, { key: "Tab" });
    const x = await screen.findByRole("textbox", { name: "X position" });
    act(() => x.focus());
    fireEvent.change(x, { target: { value: "321" } });
    // Pressed by a screen reader: the field keeps the focus.
    fireEvent.click(undo()!);
    await waitFor(() => expect(sentAtUndo).toHaveLength(1));
    const [, ship] = readDeckFromYDoc(sentAtUndo[0]!).slides;
    expect(ship?.elements.map((element) => element.x)).toContain(321);
  }, 20_000);

  it.each(["view", "comment"] as const)(
    "shows someone who may only %s where, and neither the earlier words nor Undo",
    async (role) => {
      const { user } = await open({ kind: "slides", role });
      await bar();
      expect(undo()).toBeNull();
      await user.click(button("Show changes"));
      await waitFor(() => expect(texts("slide-change-outline")).toEqual(["changed", "added"]));
      expect(screen.getAllByTestId("slide-changed-line")).toHaveLength(1);
      expect(screen.queryByTestId("slide-change-earlier")).toBeNull();
    },
    20_000,
  );

  it("follows what others undo, and goes for the person who closes it", async () => {
    const { zeke, user, server } = await open({ kind: "slides" });
    await bar();
    server.runs = [server.after];
    act(() =>
      zeke.pushDocAgentRunsChanged({
        accountId: adaAccount.id,
        workspaceId: engineId,
        docId: "d-december",
      }),
    );
    await waitFor(async () => expect(await lineOf()).toMatch(/^2 changes undone/));
    await user.click(button("Close"));
    expect(screen.queryByRole("group", { name: "Agents’ changes" })).toBeNull();
  }, 20_000);
});

const cell = (ref: string) => document.querySelector<HTMLElement>(`td[data-cell-ref="${ref}"]`);
const selected = () =>
  [...document.querySelectorAll('td[aria-selected="true"]')].map((each) =>
    each.getAttribute("data-cell-ref"),
  );

describe("the line over a Space's workbook an agent changed", () => {
  it("frames each changed cell, with the earlier value struck through beside the new", async () => {
    const { user } = await open({ kind: "sheets" });
    expect(await lineOf()).toMatch(/^Maya changed 2 cells with Claude Code.+/);
    expect(screen.queryByTestId("sheet-cell-changed")).toBeNull();

    await user.click(button("Show changes"));
    await waitFor(() => expect(screen.getAllByTestId("sheet-cell-changed")).toHaveLength(1));
    const changed = cell("C1")!;
    expect(within(changed).getByTestId("sheet-cell-changed")).toBeTruthy();
    expect(changed.querySelector("s")?.textContent).toBe("To do");
    expect(changed.textContent).toBe("Before: To do, now: Donechanged");
    await waitFor(() => expect(selected()).toEqual(["C1"]));
    // Both sheets have one.
    expect(screen.getAllByTestId("sheet-tab-changed")).toHaveLength(2);

    await user.click(screen.getByRole("tab", { name: /^Later/ }));
    await user.click(button("Hide changes"));
    await waitFor(() => expect(screen.queryByTestId("sheet-tab-changed")).toBeNull());
    expect(document.querySelector("td s")).toBeNull();
  }, 20_000);

  it("undoes it, and shows the cell that stays, on another sheet", async () => {
    const { user } = await open({ kind: "sheets" });
    await bar();
    await user.click(undo()!);
    await waitFor(async () =>
      expect(await lineOf()).toBe("2 changes undone. 1 kept, because Jonah edited it."),
    );
    await user.click(button("Show it"));
    await waitFor(() => expect(selected()).toEqual(["B40"]));
    expect(screen.getByRole("grid", { name: "Spreadsheet Later" })).toBeTruthy();
    expect(cell("B40")!.querySelector("s")?.textContent).toBe("Nobody");
  }, 20_000);

  it.each(["cell", "formula bar"])(
    "puts what is typed in a %s in the workbook before it asks for an Undo",
    async (where) => {
      const { sentAtUndo, page } = await open({ kind: "sheets" });
      await bar();
      fireEvent.pointerDown(cell("A1")!, { button: 0 });
      if (where === "cell") {
        fireEvent.keyDown(within(page).getByRole("grid"), { key: "8" });
      }
      const editor =
        where === "cell"
          ? screen.getByTestId("sheet-cell-editor")
          : screen.getByRole("textbox", { name: /formula/i });
      act(() => editor.focus());
      fireEvent.change(editor, { target: { value: "800" } });
      // Pressed by a screen reader: the cell keeps the focus.
      fireEvent.click(undo()!);
      await waitFor(() => expect(sentAtUndo).toHaveLength(1));
      expect(sentAtUndo[0]!.getMap("cells:s-check").get("A1.input")).toBe("800");
    },
    20_000,
  );

  it.each(["view", "comment"] as const)(
    "frames the cells for someone who may only %s, without the earlier values or Undo",
    async (role) => {
      const { user } = await open({ kind: "sheets", role });
      await bar();
      expect(undo()).toBeNull();
      await user.click(button("Show changes"));
      await waitFor(() => expect(screen.getAllByTestId("sheet-cell-changed")).toHaveLength(1));
      expect(document.querySelector("td s")).toBeNull();
    },
    20_000,
  );
});

it.each(["slides", "sheets"] as const)(
  "has the bar over one in Personal just the same (%s)",
  async (kind) => {
    const { server } = await open({ kind, isInSpace: false });
    await bar();
    fireEvent.click(undo()!);
    await waitFor(() => expect(server.runs).toEqual([server.after]));
    await waitFor(async () => expect(await lineOf()).toMatch(/undone/));
  },
  20_000,
);
