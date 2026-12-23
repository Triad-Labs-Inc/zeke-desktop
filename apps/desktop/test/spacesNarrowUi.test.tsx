// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { type UserEvent, userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  channelsView,
  docsNav,
  engineDocs,
  installEditorShims,
  oneAccount,
  openDocsPlace,
  openDocsSidebar,
  workspacesAs,
} from "./docsFixtures.tsx";
import { fakeDoc } from "./fakeDocs.ts";
import { adaSpaces, fakeSpaceDetails, fakeSpaceSummary } from "./fakeSpaces.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";
import { stubWindowWidth } from "./windowWidth.ts";

/**
 * The Docs place in a narrow window (#455, board F31b): under 1,100 px
 * the Docs sidebar hides behind the page bar's toggle and opens over the
 * page, and a Space's home shows two-line rows, one face and the count,
 * and the role alone; the New menu and the tabs stay as they are.
 */

installDialogShims();
installEditorShims();

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const q1 = "60000000-0000-4000-8000-000000000001";

const review = fakeDoc("d-review", "Q4 business review", {
  spaceId: q1,
  kind: "slides",
  isShared: true,
  isOwner: false,
  ownerId: "u-priya",
  ownerName: "Priya Raman",
  editedAt: "2026-12-17T10:00:00.000Z",
  editedBy: { userId: "u-priya", name: "Priya Raman" },
});
const model = fakeDoc("d-model", "FY27 revenue model", {
  spaceId: q1,
  kind: "sheets",
  isShared: true,
  editedAt: "2026-12-16T10:00:00.000Z",
  editedBy: { userId: adaAccount.id, name: "Ada Lovelace" },
});
const notes = fakeDoc("d-notes", "My notes");

const launch = () => {
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(),
    docs: engineDocs([notes, review, model]),
    spaces: adaSpaces([fakeSpaceSummary(q1, "Q1 planning", { memberCount: 6 })]),
    spaceHomes: {
      [q1]: fakeSpaceDetails(q1, "Q1 planning", {
        memberCount: 6,
        createdBy: "u-priya",
        members: [
          { userId: "u-priya", name: "Priya Raman", image: null, role: "edit" },
          { userId: adaAccount.id, name: "Ada Lovelace", image: null, role: "edit" },
          { userId: "u-jonah", name: "Jonah Okafor", image: null, role: "view" },
        ],
      }),
    },
  });
  render(<App />);
  return zeke;
};

/** The sidebar column, folded or not. */
const column = () => screen.getByRole("complementary", { name: "Workspace", hidden: true });
const columnOf = () => {
  const found = column().parentElement;
  if (found === null) throw new Error("No sidebar column");
  return found;
};

const firstRow = (rows: ReadonlyArray<HTMLElement>) => {
  const first = rows[0];
  if (first === undefined) throw new Error("No rows");
  return first;
};

const openQ1 = async (user: UserEvent) => {
  await openDocsSidebar(user);
  const spaces = within(docsNav()).getByRole("list", { name: "Spaces" });
  await user.click(within(spaces).getByRole("button", { name: /^Q1 planning/ }));
  return screen.findByRole("main", { name: "Q1 planning" });
};

describe.each([900, 740])("A Space's home in a %i px window (F31b)", (width) => {
  it("shows two-line rows, one face and the count, and the role alone", async () => {
    stubWindowWidth(width);
    launch();
    const user = userEvent.setup();
    const home = await openQ1(user);

    // jsdom applies no stylesheet: the page says it is narrow, and the narrow
    // column's classes (`@max-[760px]:`) apply to it as well.
    expect(home.hasAttribute("data-narrow")).toBe(true);

    // No header row of columns; each row's second line has its kind, editor and when.
    expect(within(home).getByText("Last edited by").parentElement!.className).toContain(
      "group-data-[narrow]/space:hidden",
    );
    const rows = within(within(home).getByRole("list", { name: "Documents" })).getAllByRole(
      "button",
    );
    expect(rows).toHaveLength(2);
    const lines = within(firstRow(rows)).getByTestId("space-row-lines");
    expect(lines.className).toContain("group-data-[narrow]/space:contents");
    expect(lines.textContent).toContain("Q4 business review");
    expect(lines.textContent).toContain("Slides · Priya Raman ·");
    // The kind tile keeps its full size and icon (28, 15).
    const tile = lines.querySelector("span[aria-hidden='true']");
    expect(tile?.className).toContain("size-7");
    expect(tile?.querySelector("svg")?.getAttribute("class")).toContain("size-[15px]");
    // The wide row's cells fold away.
    for (const cell of [...firstRow(rows).children].filter((child) => child !== lines)) {
      expect(cell.className).toContain("group-data-[narrow]/space:hidden");
    }

    // One face and the count, then Members.
    const faces = within(home).getByRole("button", { name: "Members, 6 members" });
    expect(within(faces).getByTestId("space-faces-folded").className).toContain(
      "group-data-[narrow]/space:flex",
    );
    expect(within(faces).getByText("6 members").className).toContain(
      "group-data-[narrow]/space:hidden",
    );
    expect(within(faces).getByTestId("space-faces-folded").textContent).toContain("6");
    expect(within(home).getByRole("button", { name: "Members" })).toBeTruthy();

    // The access line keeps the role alone.
    expect(within(home).getByText("You can edit")).toBeTruthy();
    expect(within(home).getByText(/role applies to every document/).className).toContain(
      "group-data-[narrow]/space:hidden",
    );

    // The tabs and New are as they are in a wide window.
    const tabs = within(home).getByRole("tablist", { name: "Kinds" });
    await user.click(within(tabs).getByRole("tab", { name: /^Sheets/ }));
    expect(
      within(within(home).getByRole("list", { name: "Documents" })).getAllByRole("button"),
    ).toHaveLength(1);
    await user.click(within(home).getByRole("button", { name: "New" }));
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "DocWriting, notes, plans",
      "SlidesA deck to present",
      "SheetNumbers, tables, charts",
      "WhiteboardLoose ideas, sketches",
      "Move a document here…",
    ]);
  }, 20_000);
});

describe("A Space's home in a wide window", () => {
  it("keeps the table's columns, every face and the whole access line", async () => {
    stubWindowWidth(1_400);
    launch();
    const user = userEvent.setup();
    const home = await openQ1(user);
    expect(home.hasAttribute("data-narrow")).toBe(false);
    expect(within(home).getByText("Last edited by")).toBeTruthy();
    const rows = within(within(home).getByRole("list", { name: "Documents" })).getAllByRole(
      "button",
    );
    expect(within(firstRow(rows)).getByTestId("space-row-lines").className).toMatch(/^hidden /);
    const faces = within(home).getByRole("button", { name: "Members, 6 members" });
    expect(within(faces).getByText("6 members")).toBeTruthy();
    expect(within(home).queryByRole("button", { name: "Show Docs sidebar" })).toBeNull();
  }, 20_000);
});

describe.each([900, 740])("The Docs sidebar in a %i px window (F31b)", (width) => {
  it("hides behind the page bar's toggle and opens over the page", async () => {
    stubWindowWidth(width);
    launch();
    const user = userEvent.setup();
    const home = await openQ1(user);

    // Picking the Space closed it; the toggle sits at the bar's left, before Spaces ›.
    expect(columnOf().hidden).toBe(true);
    expect(screen.queryByRole("complementary", { name: "Workspace" })).toBeNull();
    const breadcrumb = within(home).getByRole("navigation", { name: "Breadcrumb" });
    const toggle = within(breadcrumb).getByRole("button", { name: "Show Docs sidebar" });
    expect(breadcrumb.firstElementChild).toBe(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(columnOf().className).toContain("absolute");

    // The toggle opens it over the page and gives it focus; the toggle closes it.
    await user.click(toggle);
    expect(columnOf().hidden).toBe(false);
    expect(document.activeElement).toBe(column());
    // The page under it is out of the tab order while it shows.
    expect(home.closest("[inert]")).not.toBeNull();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.getAttribute("aria-label")).toBe("Hide Docs sidebar");
    await user.click(toggle);
    expect(columnOf().hidden).toBe(true);

    // Escape closes it, and the toggle takes focus back.
    await user.click(toggle);
    await user.keyboard("{Escape}");
    expect(columnOf().hidden).toBe(true);
    expect(document.activeElement).toBe(toggle);

    // A click beside it, over the page, closes it.
    await user.click(toggle);
    await user.click(screen.getByTestId("docs-sidebar-backdrop"));
    expect(columnOf().hidden).toBe(true);
    expect(screen.queryByTestId("docs-sidebar-backdrop")).toBeNull();
    expect(home.closest("[inert]")).toBeNull();
    expect(document.activeElement).toBe(toggle);

    // Opening a doc from it closes it too, and the doc's bar has the toggle.
    await user.click(toggle);
    await user.click(within(docsNav()).getByRole("button", { name: /^My notes/ }));
    const doc = await screen.findByRole("main", { name: "My notes" });
    expect(columnOf().hidden).toBe(true);
    expect(
      within(within(doc).getByRole("navigation", { name: "Where this doc is" })).getByRole(
        "button",
        { name: "Show Docs sidebar" },
      ),
    ).toBeTruthy();
  }, 20_000);

  it("comes back into its column when the window widens, and Home's sidebar never folds", async () => {
    const window = stubWindowWidth(width);
    launch();
    const user = userEvent.setup();
    const home = await openQ1(user);
    await user.click(within(home).getByRole("button", { name: "Show Docs sidebar" }));

    window.resize(1_200);
    expect(columnOf().hidden).toBe(false);
    expect(columnOf().className).not.toContain("absolute");
    expect(screen.queryByTestId("docs-sidebar-backdrop")).toBeNull();
    expect(within(home).queryByRole("button", { name: /Docs sidebar/ })).toBeNull();
    expect(home.hasAttribute("data-narrow")).toBe(false);

    // Narrow again, it starts folded.
    window.resize(width);
    expect(columnOf().hidden).toBe(true);
    expect(home.hasAttribute("data-narrow")).toBe(true);

    // Home keeps its sidebar in its column at any width.
    const places = screen.getByRole("navigation", { name: "Places" });
    await user.click(within(places).getByRole("button", { name: "Home" }));
    expect(columnOf().hidden).toBe(false);
    expect(columnOf().className).not.toContain("absolute");
    expect(screen.queryByRole("button", { name: "Show Docs sidebar" })).toBeNull();
  }, 20_000);

  it("has the toggle on the Spaces overview and on Docs with nothing open", async () => {
    stubWindowWidth(width);
    launch();
    const user = userEvent.setup();
    await openDocsSidebar(user);
    // Docs with no doc open: a bar of its own for the toggle.
    await user.keyboard("{Escape}");
    const docsHome = screen.getByRole("main", { name: "Docs" });
    await user.click(within(docsHome).getByRole("button", { name: "Show Docs sidebar" }));
    await user.click(within(docsNav()).getByRole("button", { name: "Spaces" }));
    const overview = await screen.findByRole("main", { name: "Spaces" });
    expect(columnOf().hidden).toBe(true);
    expect(within(overview).getByRole("button", { name: "Show Docs sidebar" })).toBeTruthy();
    expect(within(overview).getByRole("button", { name: "New Space" })).toBeTruthy();
  }, 20_000);

  it("has the toggle while an open doc waits for the docs list", async () => {
    stubWindowWidth(width);
    const zeke = launch();
    const user = userEvent.setup();
    await openDocsSidebar(user);
    await user.click(within(docsNav()).getByRole("button", { name: /^My notes/ }));
    await screen.findByRole("main", { name: "My notes" });
    // The list goes back to loading without the doc, so its kind is not known yet.
    const empty = engineDocs([]);
    const workspace = empty.workspace!;
    act(() => zeke.pushDocs({ ...empty, workspace: { ...workspace, status: "loading" } }));
    const waiting = await screen.findByRole("main", { name: "Opening" });
    await user.click(within(waiting).getByRole("button", { name: "Show Docs sidebar" }));
    expect(columnOf().hidden).toBe(false);
  }, 20_000);
});

describe("The Docs sidebar in a wide window", () => {
  it("stays in its column with no toggle", async () => {
    stubWindowWidth(1_400);
    launch();
    const user = userEvent.setup();
    await openDocsPlace(user);
    expect(columnOf().hidden).toBe(false);
    expect(columnOf().className).not.toContain("absolute");
    expect(screen.queryByRole("button", { name: "Show Docs sidebar" })).toBeNull();
    expect(screen.getByRole("separator", { name: /sidebar/i })).toBeTruthy();
  }, 20_000);
});
