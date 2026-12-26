// @vitest-environment jsdom
import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { openOnHoldMillis } from "../src/renderer/components/arranging.tsx";
import { addedFileNotes } from "../src/renderer/lib/addedFileNotes.ts";
import {
  channelsView,
  docsNav,
  engineDocs,
  engineId,
  installEditorShims,
  oneAccount,
  openDocsPlace,
  workspacesAs,
} from "./docsFixtures.tsx";
import { fakeAddedFile } from "./fakeAddedFiles.ts";
import { fakeDoc, fakeFolder } from "./fakeDocs.ts";
import { adaSpaces, fakeSpaceDetails, fakeSpaceFolder, fakeSpaceSummary } from "./fakeSpaces.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";

/**
 * Files of the computer dropped on Spaces (boards 9 to 13): where they may
 * go and what is said before letting go, what shows while they are added
 * and after, and what was not added.
 */

installDialogShims();
installEditorShims();

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const team = "60000000-0000-4000-8000-000000000001";
const side = "60000000-0000-4000-8000-000000000002";
const board = "60000000-0000-4000-8000-000000000003";
const hiring = "80000000-0000-4000-8000-00000000000a";
const meetings = "80000000-0000-4000-8000-00000000000b";

const docsNow = [
  fakeDoc("d-notes", "My notes", { position: "a0" }),
  fakeDoc("d-list", "Checklist", { position: "a2" }),
  fakeDoc("d-review", "Review", { spaceId: team, isShared: true, position: "a0" }),
];
const spacesNow = adaSpaces([
  fakeSpaceSummary(side, "Side project", { position: "a0", folders: [] }),
  // Out of date: six are in it by now.
  fakeSpaceSummary(team, "Q1 planning", {
    memberCount: 4,
    position: "a1",
    folders: [fakeSpaceFolder(meetings, "Meetings", "a1")],
  }),
  fakeSpaceSummary(board, "Board materials", {
    memberCount: 4,
    role: "view",
    position: "a2",
    folders: [],
  }),
]);
const people = Array.from({ length: 6 }, (_, at) => ({
  userId: at === 0 ? adaAccount.id : `u-${at}`,
  name: `Person ${at}`,
  image: null,
  role: "edit" as const,
}));

type Options = Parameters<typeof stubZeke>[0];

async function open(options: Options = {}) {
  const user = userEvent.setup();
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(),
    docs: engineDocs(docsNow, [fakeFolder(hiring, "Hiring", "a1")]),
    spaces: spacesNow,
    spaceHomes: {
      [team]: fakeSpaceDetails(team, "Q1 planning", {
        memberCount: 6,
        members: people,
        folders: [fakeSpaceFolder(meetings, "Meetings", "a1")],
      }),
      [side]: fakeSpaceDetails(side, "Side project"),
      [board]: fakeSpaceDetails(board, "Board materials", { role: "view", members: people }),
    },
    ...options,
  });
  render(<App />);
  await openDocsPlace(user);
  return { user, zeke };
}

const row = (name: string | RegExp, within_: HTMLElement = docsNav()) =>
  within(within_).getByRole("button", {
    name: typeof name === "string" ? new RegExp(`^${name}`) : name,
  });

const outside = (count: number) => ({
  types: ["Files"],
  items: Array.from({ length: count }, () => ({ kind: "file", type: "" })),
  files: [] as Array<File>,
  dropEffect: "none",
  effectAllowed: "all",
});

/** Moves files over `element`, at `ratio` of its height; what the system is told it would do. */
async function over(element: Element, count = 2, ratio = 0.5) {
  const dataTransfer = outside(count);
  const box = { top: 100, height: 30, bottom: 130, left: 0, right: 0, width: 0, x: 0, y: 100 };
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({
    ...box,
    toJSON: () => box,
  });
  // The first move says there are files; the next finds what is under them.
  for (let move = 0; move < 2; move += 1) {
    const event = createEvent.dragOver(element, { dataTransfer });
    Object.defineProperty(event, "clientY", { value: 100 + 30 * ratio });
    await act(async () => {
      fireEvent(element, event);
      await Promise.resolve();
    });
  }
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return dataTransfer.dropEffect;
}
const drop = async (element: Element, names: ReadonlyArray<string>) => {
  const event = createEvent.drop(element, {
    dataTransfer: { ...outside(names.length), files: names.map((name) => new File(["x"], name)) },
  });
  await act(async () => {
    fireEvent(element, event);
    await Promise.resolve();
  });
  return event;
};
const label = () => screen.queryByTestId("file-drop-label");
const cover = () => screen.queryByTestId("file-drop-cover");
const added = (zeke: Awaited<ReturnType<typeof open>>["zeke"]) =>
  zeke.addedFilesCalls.filter(({ name }) => name === "addSpaceFiles").map(({ args }) => args);
const to = (place: object, after: object | null = null) => ({
  accountId: adaAccount.id,
  workspaceId: engineId,
  place,
  after,
});
const personal = { kind: "personal", folderId: null };

describe("Files over Spaces", () => {
  it("cover a Space's page, with who is in it now, and go to it", async () => {
    const { user, zeke } = await open();
    await user.click(row("Q1 planning"));
    const page = screen.getByRole("main", { name: "Q1 planning" });
    expect(await over(row("Review", page), 3)).toBe("copy");
    expect(cover()?.textContent).toBe("Add 3 files to Q1 planningAll 6 members will see them.");
    expect(label()).toBeNull();
    await drop(page, ["a.md", "b.csv", "c.docx"]);
    expect(cover()).toBeNull();
    expect(added(zeke)).toEqual([
      [to({ kind: "space", spaceId: team, folderId: null }), ["a.md", "b.csv", "c.docx"]],
    ]);
    expect(screen.getByTestId("arranging-status").textContent).toBe(
      "Adding 3 files to Q1 planning.",
    );
  });

  it("name no number of people the server did not just give", async () => {
    const { user } = await open({ homeErrors: { [team]: "Zeke could not load this Space." } });
    await user.click(row("Q1 planning"));
    await over(screen.getByRole("main"), 1);
    expect(cover()?.textContent).toBe(
      "Add 1 file to Q1 planningEveryone in Q1 planning will see it.",
    );
  });

  it("go to Personal from the Spaces page, which then shows it", async () => {
    const { zeke } = await open();
    const page = screen.getByRole("main", { name: "Spaces" });
    await over(page, 1);
    expect(cover()?.textContent).toBe("Add 1 file to PersonalOnly you will see it.");
    await drop(page, ["a.md"]);
    expect(added(zeke)).toEqual([[to(personal), ["a.md"]]]);
    expect(screen.getByRole("main", { name: "Personal" })).toBeDefined();
  });

  it("say on a sidebar row where they go and who will see them", async () => {
    const { zeke } = await open();
    await over(row("Hiring"));
    expect(label()?.textContent).toBe("Add 2 files to HiringOnly you will see them");
    expect(row("Hiring").className).toContain("bg-primary-soft!");
    expect(cover()).toBeNull();
    await over(row("Side project"));
    expect(label()?.textContent).toBe("Add 2 files to Side projectOnly you will see them");
    await over(row("Q1 planning"));
    expect(label()?.textContent).toBe("Add 2 files to Q1 planningAll 6 members will see them");
    await drop(row("Q1 planning"), ["a.md", "b.md"]);
    expect(added(zeke)).toEqual([
      [to({ kind: "space", spaceId: team, folderId: null }), ["a.md", "b.md"]],
    ]);
    // No question after it: the label said who.
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("go between two rows, at that very spot", async () => {
    const { zeke } = await open();
    await over(row("My notes"), 1, 0.9);
    expect(docsNav().querySelector('[data-drop-line="after"]')).not.toBeNull();
    await drop(row("My notes"), ["a.md"]);
    expect(added(zeke)).toEqual([[to(personal, { kind: "doc", id: "d-notes" }), ["a.md"]]]);
  });

  it("are not taken by a Space the person can only view, on its row or its page", async () => {
    const { user, zeke } = await open();
    expect(await over(row("Board materials"))).toBe("none");
    expect(label()?.textContent).toBe("You can only view Board materials.");
    await drop(row("Board materials"), ["a.md"]);
    await user.click(row("Board materials"));
    const page = screen.getByRole("main", { name: "Board materials" });
    expect(await over(page)).toBe("none");
    expect(cover()).toBeNull();
    await drop(page, ["a.md"]);
    expect(added(zeke)).toEqual([]);
  });

  it("do nothing beside a place, on a page that is none, and once dragged out again", async () => {
    const { user, zeke } = await open();
    const heading = screen.getByRole("button", { name: "Search docs" });
    expect(await over(heading)).toBe("none");
    expect((await drop(heading, ["a.md"])).defaultPrevented).toBe(true);
    await user.click(row("Shared with me"));
    const page = screen.getByRole("main");
    expect(await over(page)).toBe("none");
    expect(cover()).toBeNull();
    expect((await drop(page, ["a.md"])).defaultPrevented).toBe(true);
    await over(row("Hiring"));
    act(() => {
      fireEvent.dragLeave(document.body, { dataTransfer: outside(1), relatedTarget: null });
    });
    expect(label()).toBeNull();
    await drop(row("Hiring"), ["a.md"]);
    expect(added(zeke)).toEqual([]);
  });

  it("open a closed folder held over, and are taken while offline", async () => {
    const { zeke } = await open();
    const chevron = () => row(/the documents of Q1 planning/);
    expect(chevron().getAttribute("aria-expanded")).toBe("false");
    await over(row("Q1 planning"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, openOnHoldMillis + 50));
    });
    expect(chevron().getAttribute("aria-expanded")).toBe("true");
    await over(row("Meetings"));
    await drop(row("Meetings"), ["a.md"]);
    expect(added(zeke)[0]?.[0]).toEqual(to({ kind: "space", spaceId: team, folderId: meetings }));
  });
});

describe("Files being added", () => {
  const inTeam = { place: { kind: "space", spaceId: team, folderId: null } } as const;

  it("show at once as rows, then as documents from their file, and are done once opened", async () => {
    const { user, zeke } = await open();
    await user.click(row("Q1 planning"));
    const page = screen.getByRole("main", { name: "Q1 planning" });
    const files = [
      fakeAddedFile("f-1", "overview.docx", engineId, inTeam),
      fakeAddedFile("f-2", "Hiring budget.csv", engineId, { ...inTeam, kind: "sheets" }),
    ];
    act(() => zeke.pushAddedFiles(files));
    const rows = () =>
      [...within(page).getByRole("list", { name: "Documents" }).children].map(
        (each) => each.textContent,
      );
    expect(rows()[0]).toContain("overviewDocAdding…");
    expect(rows()[1]).toContain("Hiring budgetSheetAdding…");
    expect(within(page).getByRole("tab", { name: "All 3" })).toBeDefined();
    const sidebar = within(docsNav()).getByRole("list", { name: "Q1 planning" });
    expect(sidebar.children[0]?.textContent).toBe("overview, adding");

    // Its document is in the list: one row, not two.
    const made = fakeDoc("d-new", "Company overview", {
      spaceId: team,
      isShared: true,
      position: "Zz",
    });
    act(() => {
      zeke.pushDocs(engineDocs([...docsNow, made], [fakeFolder(hiring, "Hiring", "a1")]));
      zeke.pushAddedFiles([
        { ...files[0]!, title: "Company overview", docId: "d-new", status: "added" },
        { ...files[1]!, after: { kind: "doc", id: "d-new" } },
      ]);
    });
    expect(rows().filter((text) => text?.includes("overview"))).toHaveLength(1);
    expect(rows()[0]).toContain("from overview.docx");
    expect(rows()[1]).toContain("Hiring budget");

    // Another page and back: still there. Opened: done with.
    await user.click(row("Personal"));
    await user.click(row("Q1 planning"));
    expect(screen.getByRole("main").textContent).toContain("from overview.docx");
    await user.click(row("Company overview", screen.getByRole("main")));
    expect(zeke.addedFilesCalls.at(-1)).toEqual({ name: "dismissAddedFiles", args: [["f-1"]] });
  });

  it("show on Personal's page too, first ones included, and never those of another workspace", async () => {
    const { user, zeke } = await open({ docs: engineDocs([], []) });
    await user.click(row("Personal"));
    act(() =>
      zeke.pushAddedFiles([
        fakeAddedFile("f-1", "mine.md", engineId),
        fakeAddedFile("f-2", "elsewhere.md", "another-workspace"),
      ]),
    );
    const text = screen.getByRole("main").textContent;
    expect(text).toContain("mine");
    expect(text).not.toContain("elsewhere");
    expect(docsNav().textContent).not.toContain("elsewhere");
  });

  it("open the closed Space and folder they were dropped on", async () => {
    const { zeke } = await open();
    expect(within(docsNav()).queryByText("plan")).toBeNull();
    act(() =>
      zeke.pushAddedFiles([
        fakeAddedFile("f-1", "plan.md", engineId, {
          place: { kind: "space", spaceId: team, folderId: meetings },
        }),
      ]),
    );
    expect(
      within(within(docsNav()).getByRole("list", { name: "Meetings" })).getByText("plan"),
    ).toBeDefined();
  });
});

const failed = (id: string, name: string, extra: object) =>
  fakeAddedFile(id, name, engineId, { status: "not-added", ...extra });

describe("Files not added", () => {
  const pdf = failed("f-1", "contract.pdf", {
    isUnsupported: true,
    why: "Spaces can't open contract.pdf yet.",
  });
  const offline = failed("f-2", "notes.md", {
    canTryAgain: true,
    why: "notes.md could not be added. Zeke could not reach the server. Try again in a moment.",
  });

  it("are said in one line on the page of their place, which closes", async () => {
    const { user, zeke } = await open();
    await user.click(row("Personal"));
    const page = screen.getByRole("main");
    act(() => zeke.pushAddedFiles([pdf]));
    const line = within(page).getByText("1 file wasn't added.").closest("div")!;
    expect(line.textContent).toBe("1 file wasn't added. Spaces can't open contract.pdf yet.");
    expect(within(line).queryByRole("button", { name: "Try again" })).toBeNull();
    // Said once: not in the sidebar as well.
    expect(screen.getAllByText("1 file wasn't added.")).toHaveLength(1);
    await user.click(within(line).getByRole("button", { name: "Close" }));
    expect(screen.queryByText("1 file wasn't added.")).toBeNull();
    expect(zeke.addedFilesCalls.at(-1)).toEqual({ name: "dismissAddedFiles", args: [["f-1"]] });
  });

  it("are said in the sidebar elsewhere, and those that can are tried again", async () => {
    const { user, zeke } = await open();
    act(() => zeke.pushAddedFiles([pdf, offline]));
    const count = screen.getByText("2 files weren't added.");
    expect(count.closest("main")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(zeke.addedFilesCalls.at(-1)).toEqual({ name: "tryAddedFilesAgain", args: [["f-2"]] });
  });

  it("are said above the page while the sidebar is hidden", async () => {
    const { user, zeke } = await open();
    await user.click(screen.getByRole("button", { name: "Hide sidebar" }));
    act(() => zeke.pushAddedFiles([offline]));
    const inSight = screen
      .getAllByText("1 file wasn't added.")
      .filter((line) => line.closest("[hidden]") === null);
    expect(inSight).toHaveLength(1);
    await user.click(
      within(inSight[0]!.closest("div")!).getByRole("button", { name: "Try again" }),
    );
    expect(zeke.addedFilesCalls.at(-1)).toEqual({ name: "tryAddedFilesAgain", args: [["f-2"]] });
  });
});

describe("Bringing files in", () => {
  it("offers the system's chooser on the Spaces page, and shows Personal once something is chosen", async () => {
    const { user, zeke } = await open({ choosesFiles: true });
    await user.click(screen.getByRole("button", { name: "choose one" }));
    expect(zeke.addedFilesCalls[0]).toEqual({ name: "chooseSpaceFiles", args: [to(personal)] });
    expect(await screen.findByRole("main", { name: "Personal" })).toBeDefined();
  });

  it("is there by key in every New: of a Space with documents, of Personal and of a folder", async () => {
    const { user, zeke } = await open({ choosesFiles: true });
    const chosen = () =>
      zeke.addedFilesCalls
        .filter(({ name }) => name === "chooseSpaceFiles")
        .map(({ args }) => args[0]);
    await user.click(row("Q1 planning"));
    const home = screen.getByRole("main", { name: "Q1 planning" });
    within(home).getByRole("button", { name: "New" }).focus();
    await user.keyboard("{Enter}");
    (await screen.findByRole("menuitem", { name: "Choose files…" })).focus();
    await user.keyboard("{Enter}");
    await vi.waitFor(() => expect(chosen()).toHaveLength(1));

    await user.click(within(home).getByRole("button", { name: "Options for the folder Meetings" }));
    await user.click(await screen.findByRole("menuitem", { name: "New" }));
    await user.click(await screen.findByRole("menuitem", { name: "Choose files…" }));
    await vi.waitFor(() => expect(chosen()).toHaveLength(2));

    // The sidebar's own, for Personal.
    await user.click(screen.getAllByRole("button", { name: "New" })[0]!);
    await user.click(await screen.findByRole("menuitem", { name: "Choose files…" }));
    await vi.waitFor(() => expect(chosen()).toHaveLength(3));
    expect(chosen()).toEqual([
      to({ kind: "space", spaceId: team, folderId: null }),
      to({ kind: "space", spaceId: team, folderId: meetings }),
      to(personal),
    ]);
  });

  it("stays on the Spaces page when nothing is chosen, and invites someone new by name", async () => {
    const { user } = await open({ docs: engineDocs([], []) });
    expect(screen.getByText("Bring in what you already have")).toBeDefined();
    await user.click(screen.getByRole("button", { name: "choose files" }));
    expect(screen.getByRole("main", { name: "Spaces" })).toBeDefined();
  });
});

describe("What a file held besides", () => {
  const note = "Some things in the Word file could not be brought in: 2 comments.";

  it("is said once, by its document's page, even after a restart", async () => {
    const first = await open();
    act(() =>
      first.zeke.pushAddedFiles([
        fakeAddedFile("f-1", "a.docx", engineId, {
          status: "added",
          docId: "d-notes",
          leftOut: note,
        }),
      ]),
    );
    expect(screen.queryByText(note)).toBeNull();
    // A restart: the main process has forgotten the file, the window has not.
    cleanup();
    vi.unstubAllGlobals();
    const { user } = await open();
    await user.click(row("My notes"));
    expect(await screen.findByText(note)).toBeDefined();
    expect(addedFileNotes.of(adaAccount.id, engineId, "d-notes")).toBeNull();
    await user.click(row("Checklist"));
    expect(screen.queryByText(note)).toBeNull();
    await user.click(row("My notes"));
    expect(screen.queryByText(note)).toBeNull();
  });

  it("is said while pictures were still coming when the app quit, and never before they are in", async () => {
    const file = fakeAddedFile("f-1", "a.docx", engineId, { docId: "d-notes", leftOut: note });
    const first = await open();
    act(() => first.zeke.pushAddedFiles([file]));
    await first.user.click(row("My notes"));
    // Still being added: they may yet all come.
    expect(screen.queryByText(note)).toBeNull();
    cleanup();
    vi.unstubAllGlobals();
    const second = await open();
    await second.user.click(row("My notes"));
    expect(await screen.findByText(note)).toBeDefined();
    cleanup();
    vi.unstubAllGlobals();

    const third = await open();
    act(() => third.zeke.pushAddedFiles([file]));
    act(() => third.zeke.pushAddedFiles([{ ...file, status: "added", leftOut: null }]));
    expect(addedFileNotes.of(adaAccount.id, engineId, "d-notes")).toBeNull();
  });
});
