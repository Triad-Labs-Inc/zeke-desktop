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
import { openOnHoldMillis } from "../src/renderer/components/arranging.tsx";
import { App } from "../src/renderer/App.tsx";
import { dropSentences } from "../src/renderer/lib/dropRules.ts";
import { arrangeSentences } from "../src/renderer/lib/useArranging.ts";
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
import { fakeDoc, fakeFolder } from "./fakeDocs.ts";
import { adaSpaces, fakeSpaceDetails, fakeSpaceFolder, fakeSpaceSummary } from "./fakeSpaces.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";

/**
 * Arranging docs, folders and Spaces in the window (boards 6 to 8), by
 * drag, by key and from the menus: what is shown at once and put back when
 * refused, what asks first, live changes under a drag, folders in a Space,
 * offline, and a server from before the order.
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

const inTeam = (position: string, extra = {}) => ({
  spaceId: team,
  isShared: true,
  position,
  ...extra,
});
const theirs = { isOwner: false, ownerId: "u-priya", ownerName: "Priya Raman" };
const personalDocs = [
  fakeDoc("d-notes", "My notes", { position: "a0" }),
  fakeDoc("d-talk", "Talk", { position: "a2" }),
  fakeDoc("d-list", "Checklist", { position: "a3" }),
];
const docsNow = [
  ...personalDocs,
  fakeDoc("d-review", "Review", inTeam("a0", theirs)),
  fakeDoc("d-model", "Revenue model", inTeam("a2")),
  fakeDoc("d-draft", "Draft", { ...inTeam("a0"), spaceId: side }),
];
const spacesNow = adaSpaces([
  fakeSpaceSummary(side, "Side project", { position: "a0", folders: [] }),
  fakeSpaceSummary(team, "Q1 planning", {
    memberCount: 6,
    position: "a1",
    folders: [fakeSpaceFolder(meetings, "Meetings", "a1")],
  }),
  fakeSpaceSummary(board, "Board materials", {
    memberCount: 4,
    role: "view",
    createdBy: "u-priya",
    position: "a2",
    folders: [],
  }),
]);
const members = [
  { userId: adaAccount.id, name: "Ada Lovelace", image: null, role: "edit" as const },
  { userId: "u-priya", name: "Priya Raman", image: null, role: "edit" as const },
];
const teamDetails = fakeSpaceDetails(team, "Q1 planning", {
  memberCount: 2,
  members,
  folders: [fakeSpaceFolder(meetings, "Meetings", "a1")],
});

type Options = Parameters<typeof stubZeke>[0];

async function open(options: Options = {}) {
  const user = userEvent.setup();
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(),
    docs: engineDocs(docsNow, [fakeFolder(hiring, "Hiring", "a1")]),
    spaces: spacesNow,
    spaceHomes: { [team]: teamDetails, [side]: fakeSpaceDetails(side, "Side project") },
    details: (docId) => ({
      ...(docsNow.find((doc) => doc.id === docId) ?? fakeDoc(docId, "Gone")),
      _tag: "DocDetails",
      ownerImage: null,
      entries: [],
      publicLink: null,
    }),
    ...options,
  });
  render(<App />);
  await openDocsPlace(user);
  return { user, zeke };
}

const row = (name: string | RegExp, within_: HTMLElement = docsNav()) =>
  within(within_).getByRole("button", { name });
/** What a list shows, by the name of each row, in order. */
const listed = (name: string) =>
  [...within(docsNav()).getByRole("list", { name }).children].map(
    (item) => item.querySelector("button span.truncate")?.textContent ?? item.textContent,
  );
const status = () => screen.getByTestId("arranging-status").textContent;
/** The calls named, each with what it is about: an arranged doc's place is left out ({@link placeSent}). */
const callsOf = (zeke: Awaited<ReturnType<typeof open>>["zeke"], ...names: Array<string>) =>
  [...zeke.docCalls, ...zeke.spaceCalls]
    .filter((call) => names.includes(call.name))
    .map((call) => [
      call.name,
      ...(call.name === "arrangeDoc" || call.name === "setDocSpaceFolder"
        ? call.args.slice(2, 4)
        : call.args.slice(2)),
    ]);
/** Where each arranged doc was said to be; the fake server refuses any other place. */
const placeSent = (zeke: Awaited<ReturnType<typeof open>>["zeke"]) =>
  zeke.docCalls.filter((call) => call.name === "arrangeDoc").map((call) => call.args[4]);

const transfer = () => ({
  setData: vi.fn<DataTransfer["setData"]>(),
  setDragImage: vi.fn<DataTransfer["setDragImage"]>(),
  effectAllowed: "",
  dropEffect: "",
});
/** jsdom has no layout: each target is 100 high at 0, so `ratio` is where on it the pointer is. */
function dragEvent(type: "dragOver" | "drop", target: Element, ratio: number) {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 200, 100));
  const dataTransfer = transfer();
  const event = createEvent[type](target, { dataTransfer });
  Object.defineProperty(event, "clientY", { value: ratio * 100 });
  Object.defineProperty(event, "clientX", { value: 10 });
  fireEvent(target, event);
  return { prevented: event.defaultPrevented, dropEffect: dataTransfer.dropEffect };
}
const pickUp = (source: Element) => fireEvent.dragStart(source, { dataTransfer: transfer() });
const over = (target: Element, ratio = 0.5) => dragEvent("dragOver", target, ratio);
const dropOn = (target: Element, ratio = 0.5) => {
  over(target, ratio);
  dragEvent("drop", target, ratio);
};
/** Keeps still for `millis`. */
const hold = (millis: number) =>
  act(() => {
    vi.advanceTimersByTime(millis);
  });
const lines = () => [...document.querySelectorAll("[data-drop-line]")];

describe("dragging in the sidebar", () => {
  it("shows a line where a doc lands, puts it there at once, and tells the server its neighbour", async () => {
    const server = Promise.withResolvers<void>();
    const { zeke } = await open({ arrangeWaitsFor: server.promise });
    expect(listed("Personal")).toEqual(["My notes", "Hiring", "Talk", "Checklist"]);
    pickUp(row("Checklist"));
    const label = screen.getByTestId("drag-label");
    expect(label.textContent).toBe("Checklist");
    over(row("My notes"), 0.8);
    // By the pointer, though a row took the event.
    expect(label.style.visibility).toBe("visible");
    expect(label.style.transform).toBe("translate(22px, 72px)");
    expect(lines()).toHaveLength(1);
    expect(lines()[0]?.closest("li")?.textContent).toContain("My notes");
    dropOn(row("My notes"), 0.8);
    // Before the server answers.
    expect(listed("Personal")).toEqual(["My notes", "Checklist", "Hiring", "Talk"]);
    expect(lines()).toHaveLength(0);
    expect(screen.queryByTestId("drag-label")).toBeNull();
    expect(status()).toBe("Checklist is now 2 of 4.");
    await act(async () => server.resolve());
    expect(listed("Personal")).toEqual(["My notes", "Checklist", "Hiring", "Talk"]);
    expect(callsOf(zeke, "arrangeDoc")).toEqual([
      ["arrangeDoc", "d-list", { kind: "doc", id: "d-notes" }],
    ]);
    expect(placeSent(zeke)).toEqual([{ spaceId: null, folderId: null }]);
  });

  it("lights a folder up, and moves a doc into it without asking", async () => {
    const { zeke } = await open();
    pickUp(row("Talk"));
    over(row("Hiring"), 0.5);
    expect(lines()).toHaveLength(0);
    expect(row("Hiring").className).toContain("bg-drop-fill");
    dropOn(row("Hiring"), 0.5);
    expect(listed("Hiring")).toEqual(["Talk"]);
    expect(status()).toBe("Moved Talk to Hiring.");
    await act(async () => {});
    expect(callsOf(zeke, "moveDoc", "arrangeDoc")).toEqual([["moveDoc", "d-talk", hiring]]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("puts a doc back with a plain message when the server refuses, and reads the lists again", async () => {
    const message = "The list changed in the meantime. Try again.";
    const { zeke } = await open({ arrangeAnswer: () => ({ status: "error", message }) });
    pickUp(row("Checklist"));
    dropOn(row("My notes"), 0.1);
    expect(listed("Personal")[0]).toBe("Checklist");
    expect((await screen.findByRole("alert")).textContent).toBe(message);
    expect(listed("Personal")).toEqual(["My notes", "Hiring", "Talk", "Checklist"]);
    expect(callsOf(zeke, "refreshDocs", "refreshSpaces")).toEqual([
      ["refreshDocs"],
      ["refreshSpaces"],
    ]);
  });

  it("asks before a drop that lets others open the doc, and moves nothing on Cancel", async () => {
    const { user, zeke } = await open();
    pickUp(row("My notes"));
    dropOn(row(/^Q1 planning/));
    const dialog = await screen.findByRole("dialog", { name: "Move “My notes” to Q1 planning?" });
    expect(within(dialog).queryByRole("radiogroup")).toBeNull();
    expect(await within(dialog).findByText(/^Only the 2 members of Q1 planning/)).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(callsOf(zeke, "moveDocToSpace")).toEqual([]);
    expect(listed("Personal")[0]).toBe("My notes");

    // Between two items of the Space: it goes there once agreed.
    await user.click(row("Show the documents of Q1 planning"));
    pickUp(row("My notes"));
    dropOn(row("Review"), 0.9);
    const again = await screen.findByRole("dialog", { name: "Move “My notes” to Q1 planning?" });
    await user.click(within(again).getByRole("button", { name: "Move to Q1 planning" }));
    expect(callsOf(zeke, "moveDocToSpace", "arrangeDoc")).toEqual([
      ["moveDocToSpace", "d-notes", team],
      ["arrangeDoc", "d-notes", { kind: "doc", id: "d-review" }],
    ]);
    expect(placeSent(zeke)).toEqual([{ spaceId: team, folderId: null }]);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(listed("Q1 planning")).toEqual(["Review", "My notes", "Meetings", "Revenue model"]);
  });

  it("says who loses a doc dropped on Personal, and puts it in the folder it was dropped on", async () => {
    const { user, zeke } = await open();
    await user.click(row("Show the documents of Q1 planning"));
    pickUp(row("Revenue model"));
    dropOn(row("Hiring"));
    const dialog = await screen.findByRole("alertdialog", {
      name: "Move “Revenue model” to Personal?",
    });
    await within(dialog).findByText("Priya Raman");
    await user.click(within(dialog).getByRole("button", { name: "Move to Personal" }));
    expect(callsOf(zeke, "makeDocPrivate", "moveDoc")).toEqual([
      ["makeDocPrivate", "d-model"],
      ["moveDoc", "d-model", hiring],
    ]);
    expect(listed("Hiring")).toEqual(["Revenue model"]);
  });

  it("moves without asking once the server says only the person can open the doc", async () => {
    const { zeke } = await open();
    pickUp(row("Talk"));
    dropOn(row(/^Side project/));
    await vi.waitFor(() =>
      expect(callsOf(zeke, "openSpaceHome", "moveDocToSpace")).toEqual([
        ["moveDocToSpace", "d-talk", side],
        ["openSpaceHome", side],
      ]),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(listed("Personal")).not.toContain("Talk");
    expect(status()).toBe("Moved Talk to Side project.");
  });

  describe("where the list still has the person alone", () => {
    const crowded = {
      [team]: teamDetails,
      [side]: fakeSpaceDetails(side, "Side project", { memberCount: 2, members }),
    };

    it("asks when the Space has others by now", async () => {
      const { zeke } = await open({ spaceHomes: crowded });
      pickUp(row("Talk"));
      dropOn(row(/^Side project/));
      const dialog = await screen.findByRole("dialog", { name: "Move “Talk” to Side project?" });
      // How many as just read, not as the list still has it.
      expect(await within(dialog).findByText(/^Only the 2 members of Side project/)).toBeTruthy();
      expect(callsOf(zeke, "moveDocToSpace")).toEqual([]);
    });

    it("asks before taking a doc from the others in its Space", async () => {
      const { user, zeke } = await open({ spaceHomes: crowded });
      await user.click(row("Show the documents of Side project"));
      pickUp(row("Draft"));
      dropOn(row("My notes"), 0.9);
      const dialog = await screen.findByRole("alertdialog");
      expect(await within(dialog).findByText("Priya Raman")).toBeTruthy();
      expect(callsOf(zeke, "makeDocPrivate")).toEqual([]);
    });

    it("asks when the doc was shared by itself meanwhile", async () => {
      const { zeke } = await open({
        details: (docId) => ({
          ...fakeDoc(docId, "Talk", { hasPublicLink: true }),
          _tag: "DocDetails",
          ownerImage: null,
          entries: [],
          publicLink: {
            url: "https://work.zeke.so/p/x",
            enabledByUserId: "u-ada",
            enabledByName: "Ada",
            enabledAt: "2026-12-11T10:00:00.000Z",
          },
        }),
      });
      pickUp(row("Talk"));
      dropOn(row(/^Side project/));
      expect(await screen.findByRole("dialog")).toBeTruthy();
      expect(callsOf(zeke, "moveDocToSpace")).toEqual([]);
    });

    it("moves nothing and says so when the Space cannot be read", async () => {
      const homeErrors = { [side]: "Zeke could not load this Space." };
      const { zeke } = await open({ homeErrors });
      pickUp(row("Talk"));
      dropOn(row(/^Side project/));
      expect((await screen.findByRole("alert")).textContent).toBe(homeErrors[side]);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(callsOf(zeke, "moveDocToSpace")).toEqual([]);
      expect(listed("Personal")).toContain("Talk");
    });
  });

  it("moves nothing else while it asks who can open a doc, and says so, then asks", async () => {
    const server = Promise.withResolvers<void>();
    const { user, zeke } = await open({
      homesWaitFor: server.promise,
      spaceHomes: {
        [team]: teamDetails,
        [side]: fakeSpaceDetails(side, "Side project", { memberCount: 2, members }),
      },
    });
    pickUp(row("Talk"));
    dropOn(row(/^Side project/));
    const wait = "Checking who can open Talk. Try again in a moment.";
    expect(status()).toBe("Checking who can open Talk.");
    expect(row("Talk").className).toContain("opacity-40");
    // A second drop, which would ask a question of its own.
    expect(row("My notes").closest("li")?.getAttribute("draggable")).toBeNull();
    row("My notes").focus();
    await user.keyboard("{Alt>}{ArrowDown}{/Alt}");
    expect(screen.getByRole("alert").textContent).toBe(wait);
    expect(callsOf(zeke, "arrangeDoc")).toEqual([]);
    await act(async () => server.resolve());
    expect(
      await screen.findByRole("dialog", { name: "Move “Talk” to Side project?" }),
    ).toBeTruthy();
    expect(screen.queryByText(wait)).toBeNull();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(row("My notes").closest("li")?.getAttribute("draggable")).toBe("true");
  });

  it("forgets who it was asking about once another workspace was on screen", async () => {
    const server = Promise.withResolvers<void>();
    const { zeke } = await open({ homesWaitFor: server.promise });
    pickUp(row("Talk"));
    dropOn(row(/^Side project/));
    const engine = workspacesAs();
    const accounts = engine.accounts.map((account) => ({
      ...account,
      workspaces: [
        ...account.workspaces,
        { id: "w-other", name: "Other", role: "member" as const },
      ],
    }));
    const selected = { accountId: adaAccount.id, workspaceId: "w-other" };
    act(() => zeke.pushWorkspaces({ ...engine, accounts, selected }));
    act(() => zeke.pushWorkspaces({ ...engine, accounts }));
    await act(async () => server.resolve());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(callsOf(zeke, "moveDocToSpace")).toEqual([]);
    expect(listed("Personal")).toContain("Talk");
  });

  it("keeps the question as it was agreed until the doc is in its spot", async () => {
    const server = Promise.withResolvers<void>();
    const { user, zeke } = await open({ arrangeWaitsFor: server.promise });
    await user.click(row("Show the documents of Q1 planning"));
    pickUp(row("My notes"));
    dropOn(row("Review"), 0.9);
    const dialog = await screen.findByRole("dialog", { name: "Move “My notes” to Q1 planning?" });
    expect(await within(dialog).findByText(/Right now only you can open it\./)).toBeTruthy();
    const words = dialog.textContent;
    await user.click(within(dialog).getByRole("button", { name: "Move to Q1 planning" }));
    // Moved already, and waiting for its spot: it cannot be called back.
    expect(callsOf(zeke, "arrangeDoc")).toHaveLength(1);
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("dialog").textContent).toBe(words);
    await act(async () => server.resolve());
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(status()).toBe("Moved My notes to Q1 planning.");
  });

  it("keeps who loses the doc in the question until it is in Personal, in its spot", async () => {
    const server = Promise.withResolvers<void>();
    const { user, zeke } = await open({ arrangeWaitsFor: server.promise });
    await user.click(row("Show the documents of Q1 planning"));
    pickUp(row("Revenue model"));
    dropOn(row("My notes"), 0.9);
    const dialog = await screen.findByRole("alertdialog");
    await within(dialog).findByText("Priya Raman");
    const words = dialog.textContent;
    await user.click(within(dialog).getByRole("button", { name: "Move to Personal" }));
    expect(callsOf(zeke, "arrangeDoc")).toHaveLength(1);
    await user.keyboard("{Escape}");
    expect(screen.getByRole("alertdialog").textContent).toBe(words);
    await act(async () => server.resolve());
    await vi.waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(status()).toBe("Moved Revenue model to Personal.");
  });

  it("shows a doc past N more once its question was agreed", async () => {
    const many = ["a", "b", "c"].map((id, index) =>
      fakeDoc(`d-${id}`, `Team ${id}`, inTeam(`a${index}`)),
    );
    const { user } = await open({ docs: engineDocs([...personalDocs, ...many]) });
    await user.click(row("Show the documents of Q1 planning"));
    pickUp(row("My notes"));
    dropOn(row("Team c"), 0.9);
    const dialog = await screen.findByRole("dialog");
    await user.click(await within(dialog).findByRole("button", { name: "Move to Q1 planning" }));
    await vi.waitFor(() => expect(listed("Q1 planning")).toContain("My notes"));
    expect(listed("Q1 planning").some((name) => name?.endsWith("more"))).toBe(false);
  });

  it("forgets an open question when the workspace changes, and it does not come back", async () => {
    const { zeke } = await open();
    pickUp(row("My notes"));
    dropOn(row(/^Q1 planning/));
    await screen.findByRole("dialog");
    const engine = workspacesAs();
    const other = {
      ...engine,
      accounts: engine.accounts.map((account) => ({
        ...account,
        workspaces: [
          ...account.workspaces,
          { id: "w-other", name: "Other", role: "member" as const },
        ],
      })),
    };
    act(() =>
      zeke.pushWorkspaces({
        ...other,
        selected: { accountId: adaAccount.id, workspaceId: "w-other" },
      }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    act(() => zeke.pushWorkspaces(other));
    expect(row("My notes")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("drops on the hairline between two rows where the line shows", async () => {
    const { zeke } = await open();
    pickUp(row("Checklist"));
    over(row("My notes"), 0.9);
    const list = within(docsNav()).getByRole("list", { name: "Personal" });
    expect(over(list)).toEqual({ prevented: true, dropEffect: "move" });
    expect(lines()).toHaveLength(1);
    dragEvent("drop", list, 0.5);
    await act(async () => {});
    expect(callsOf(zeke, "arrangeDoc")).toEqual([
      ["arrangeDoc", "d-list", { kind: "doc", id: "d-notes" }],
    ]);
  });

  it("puts a doc below an open folder that ends the list, and first inside it at its foot", async () => {
    const inside = fakeDoc("d-plan", "Plan", { folderId: hiring, position: "a0" });
    const { zeke } = await open({
      docs: engineDocs([...personalDocs, inside], [fakeFolder(hiring, "Hiring", "a9")]),
    });
    pickUp(row("Talk"));
    // Inside: the line starts where the folder's docs do.
    over(row("Hiring"), 0.9);
    expect(lines()[0]?.className).toContain("left-[41px]");
    const foot = document.querySelector("[data-below-folder]");
    if (foot === null) throw new Error("The list has no end to drop on");
    over(foot);
    expect(lines()).toHaveLength(1);
    expect(lines()[0]?.className).toContain("left-5");
    dropOn(foot);
    await act(async () => {});
    expect(callsOf(zeke, "arrangeDoc")).toEqual([
      ["arrangeDoc", "d-talk", { kind: "folder", id: hiring }],
    ]);
    expect(listed("Personal")).toEqual(["My notes", "Checklist", "Hiring", "Talk"]);
    expect(document.querySelector("[data-below-folder]")).toBeNull();
  });

  it("puts a folder below an open one from any of its rows", async () => {
    const taxes = "80000000-0000-4000-8000-00000000000c";
    const inside = fakeDoc("d-plan", "Plan", { folderId: hiring, position: "a0" });
    const { zeke } = await open({
      docs: engineDocs(
        [...personalDocs, inside],
        [fakeFolder(taxes, "Taxes", "Zz"), fakeFolder(hiring, "Hiring", "a1")],
      ),
    });
    pickUp(row("Taxes"));
    over(row("Plan"), 0.1);
    expect(screen.getByTestId("drag-label").textContent).toBe("Taxes");
    // Under the whole folder.
    expect(lines()[0]?.parentElement?.textContent).toContain("Plan");
    expect(row("Hiring").className).not.toContain("opacity-40");
    dropOn(row("Plan"), 0.1);
    await act(async () => {});
    expect(callsOf(zeke, "arrangeDocFolder")).toEqual([
      ["arrangeDocFolder", taxes, { kind: "folder", id: hiring }],
    ]);
  });

  it("greys a place that takes nothing, says why, and moves nothing there", async () => {
    const { user, zeke } = await open();
    pickUp(row("Talk"));
    // From the start of the drag, as the board has it.
    const viewOnly = row(/^Board materials/);
    expect(viewOnly.parentElement?.className).toContain("opacity-40");
    expect(row(/^Q1 planning/).parentElement?.className).not.toContain("opacity-40");
    expect(over(viewOnly)).toEqual({ prevented: true, dropEffect: "none" });
    expect(screen.getByTestId("drag-label").textContent).toBe(
      "TalkYou can only view Board materials.",
    );
    dragEvent("drop", viewOnly, 0.5);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(callsOf(zeke, "moveDocToSpace", "arrangeDoc", "moveDoc")).toEqual([]);

    // Someone else's doc stays in its Space.
    await user.click(row("Show the documents of Q1 planning"));
    pickUp(row("Review"));
    over(row("My notes"), 0.9);
    expect(screen.getByTestId("drag-label").textContent).toContain(
      "Only Priya Raman can move this out of Q1 planning.",
    );
  });

  it("opens a closed Space held over, and not one only passed over", async () => {
    await open();
    vi.useFakeTimers();
    pickUp(row("Talk"));
    over(row(/^Q1 planning/));
    hold(openOnHoldMillis - 50);
    over(row("My notes"), 0.9);
    hold(openOnHoldMillis * 2);
    expect(within(docsNav()).queryByRole("button", { name: "Review" })).toBeNull();
    over(row(/^Q1 planning/));
    hold(openOnHoldMillis);
    expect(row("Review")).toBeTruthy();
  });

  it("cancels: Escape, leaving the window, or letting go where nothing is", async () => {
    const { zeke } = await open();
    pickUp(row("Talk"));
    over(row("My notes"), 0.1);
    // The system ends the drag on Escape: it leaves the window's target, then ends.
    fireEvent.dragLeave(row("My notes"), { relatedTarget: null });
    expect(lines()).toHaveLength(0);
    fireEvent.dragEnd(row("Talk"));
    expect(screen.queryByTestId("drag-label")).toBeNull();
    expect(row("Talk").className).not.toContain("opacity-40");
    pickUp(row("Talk"));
    over(row("My notes"), 0.1);
    dropOn(screen.getByRole("main"));
    expect(callsOf(zeke, "arrangeDoc")).toEqual([]);
  });

  it("follows the lists while dragging: a doc deleted meanwhile moves nothing", async () => {
    const { zeke } = await open();
    pickUp(row("Talk"));
    over(row("My notes"), 0.9);
    act(() =>
      zeke.pushDocs(
        engineDocs(
          docsNow.filter((doc) => doc.id !== "d-talk"),
          [fakeFolder(hiring, "Hiring", "a1")],
        ),
      ),
    );
    expect(screen.getByTestId("drag-label").textContent).toContain(dropSentences.gone);
    dropOn(row("My notes"), 0.9);
    expect(callsOf(zeke, "arrangeDoc")).toEqual([]);
    // The row that was dragged is gone, and so its `dragend`: moving the pointer ends the drag.
    pickUp(row("Checklist"));
    fireEvent.pointerMove(document.body);
    expect(screen.queryByTestId("drag-label")).toBeNull();
  });

  it("reorders the Spaces below Personal, over the whole of an open one", async () => {
    const { user, zeke } = await open();
    await user.click(row("Show the documents of Q1 planning"));
    pickUp(row(/^Side project/));
    // Its letter, then its name.
    expect(screen.getByTestId("drag-label").textContent).toBe("SSide project");
    // Over a doc of the open Space: the line is the Space's.
    over(row("Review"), 0.9);
    expect(lines()).toHaveLength(1);
    dropOn(row("Review"), 0.9);
    await act(async () => {});
    expect(callsOf(zeke, "arrangeSpace")).toEqual([["arrangeSpace", side, team]]);
    expect(status()).toBe("Side project is now 2 of 3.");
    pickUp(row(/^Board materials/));
    dropOn(row("My notes"), 0.1);
    await act(async () => {});
    expect(callsOf(zeke, "arrangeSpace").at(-1)).toEqual(["arrangeSpace", board, null]);
    expect(listed("Spaces").map((name) => name)).toEqual([
      "Personal",
      "Board materials",
      "Q1 planning",
      "Side project",
    ]);
  });
});

describe("by key and from the menus", () => {
  it("moves the focused row with Option and the arrows, keeps the focus, and says where it is", async () => {
    const { user, zeke } = await open();
    row("My notes").focus();
    await user.keyboard("{Alt>}{ArrowDown}{ArrowDown}{/Alt}");
    expect(listed("Personal")).toEqual(["Hiring", "Talk", "My notes", "Checklist"]);
    expect(document.activeElement).toBe(row("My notes"));
    expect(status()).toBe("My notes is now 3 of 4.");
    expect(callsOf(zeke, "arrangeDoc")).toEqual([
      ["arrangeDoc", "d-notes", { kind: "folder", id: hiring }],
      ["arrangeDoc", "d-notes", { kind: "doc", id: "d-talk" }],
    ]);
    row("Hiring").focus();
    await user.keyboard("{Alt>}{ArrowUp}{/Alt}");
    expect(status()).toBe("Hiring is already first.");
    row(/^Side project/).focus();
    await user.keyboard("{Alt>}{ArrowDown}{/Alt}");
    expect(callsOf(zeke, "arrangeSpace")).toEqual([["arrangeSpace", side, team]]);
  });

  it("takes back what was moved over a move that was refused, and says so", async () => {
    const server = Promise.withResolvers<void>();
    const message = "The list changed in the meantime. Try again.";
    let asked = 0;
    const { user, zeke } = await open({
      docs: engineDocs([...personalDocs, ...docsNow.filter((doc) => doc.spaceId === team)]),
      arrangeWaitsFor: server.promise,
      arrangeAnswer: () => {
        asked += 1;
        return asked === 1 ? { status: "error", message } : undefined;
      },
    });
    await user.click(row("Show the documents of Q1 planning"));
    row("My notes").focus();
    await user.keyboard("{Alt>}{ArrowDown}{/Alt}");
    row("Checklist").focus();
    await user.keyboard("{Alt>}{ArrowUp}{/Alt}");
    expect(listed("Personal")).toEqual(["Talk", "Checklist", "My notes"]);
    // In another home: made whatever happens to those.
    row("Revenue model").focus();
    await user.keyboard("{Alt>}{ArrowUp}{/Alt}");
    await act(async () => server.resolve());
    expect(listed("Personal")).toEqual(["My notes", "Talk", "Checklist"]);
    expect(listed("Q1 planning")).toEqual(["Review", "Revenue model", "Meetings"]);
    // The second would have been a spot it is in already, and "done".
    expect(callsOf(zeke, "arrangeDoc").map(([, docId]) => docId)).toEqual(["d-notes", "d-model"]);
    expect(screen.getByRole("alert").textContent).toBe(
      `${message} What you moved after it went back too.`,
    );
    expect(status()).toBe("Checklist did not move.");
  });

  it("moves up, down and into folders from a doc's menu", async () => {
    const { user, zeke } = await open();
    await user.click(row("Options for My notes"));
    expect(
      (await screen.findByRole("menuitem", { name: /^Move up/ })).getAttribute("aria-disabled"),
    ).toBe("true");
    await user.click(screen.getByRole("menuitem", { name: /^Move down/ }));
    await vi.waitFor(() => expect(listed("Personal")[1]).toBe("My notes"));
    await user.click(row("Show the documents of Q1 planning"));
    await user.click(row("Options for Review"));
    await user.click(await screen.findByRole("menuitem", { name: "Move to folder" }));
    await user.click(await screen.findByRole("menuitem", { name: "Meetings" }));
    await act(async () => {});
    expect(callsOf(zeke, "setDocSpaceFolder")).toEqual([
      ["setDocSpaceFolder", "d-review", meetings],
    ]);
    expect(listed("Meetings")).toEqual(["Review"]);
    expect(status()).toBe("Moved Review to Meetings.");
  });

  it("shows a doc that went past the first few, instead of folding it away", async () => {
    const many = ["a", "b", "c", "d"].map((id, index) =>
      fakeDoc(`d-${id}`, `Side ${id}`, { spaceId: side, isShared: true, position: `a${index}` }),
    );
    const { user } = await open({ docs: engineDocs(many) });
    await user.click(row("Show the documents of Side project"));
    expect(listed("Side project")).toEqual(["Side a", "Side b", "Side c", "1 more"]);
    row("Side c").focus();
    await user.keyboard("{Alt>}{ArrowDown}{/Alt}");
    expect(listed("Side project")).toEqual(["Side a", "Side b", "Side d", "Side c"]);
  });
});

const home = (name: string) => screen.findByRole("main", { name });
const rowsOf = (main: HTMLElement) =>
  [...main.querySelectorAll("[data-row]")].map(
    (each) => each.querySelector(".truncate")?.firstChild?.textContent,
  );

describe("a home", () => {
  it("starts in the Space's order with its folders, and drags between its rows and the sidebar", async () => {
    const { user, zeke } = await open();
    await user.click(row(/^Q1 planning/));
    const main = await home("Q1 planning");
    expect(within(main).getByRole("button", { name: "Sort: Space order" })).toBeTruthy();
    expect(rowsOf(main)).toEqual(["Review", "Meetings", "Revenue model"]);
    const homeRow = (name: RegExp) =>
      row(name, within(main).getByRole("list", { name: "Documents" }));
    pickUp(homeRow(/^Revenue model/));
    dropOn(homeRow(/^Review/), 0.1);
    expect(rowsOf(main)).toEqual(["Revenue model", "Review", "Meetings"]);
    await act(async () => {});
    pickUp(homeRow(/^Revenue model/));
    dropOn(homeRow(/^Meetings/));
    await act(async () => {});
    expect(callsOf(zeke, "arrangeDoc", "setDocSpaceFolder")).toEqual([
      ["arrangeDoc", "d-model", null],
      ["setDocSpaceFolder", "d-model", meetings],
    ]);
    // Under its folder, which starts open.
    expect(rowsOf(main)).toEqual(["Review", "Meetings", "Revenue model"]);
    // From the page onto the sidebar: another home, so it asks.
    pickUp(homeRow(/^Revenue model/));
    dropOn(row("My notes"), 0.9);
    expect(await screen.findByRole("alertdialog")).toBeTruthy();
  });

  it("shows the line below an open folder only in the list pointed at", async () => {
    const taxes = "80000000-0000-4000-8000-00000000000c";
    const inside = fakeDoc("d-plan", "Plan", { folderId: hiring, position: "a0" });
    const { user } = await open({
      docs: engineDocs(
        [...personalDocs, inside],
        [fakeFolder(taxes, "Taxes", "Zz"), fakeFolder(hiring, "Hiring", "a1")],
      ),
    });
    await user.click(row("Personal"));
    const documents = within(await home("Personal")).getByRole("list", { name: "Documents" });
    pickUp(row(/^Taxes/, documents));
    over(row(/^Plan/, documents), 0.1);
    expect(lines()).toHaveLength(1);
    expect(documents.contains(lines()[0] ?? null)).toBe(true);
    over(row("Plan"), 0.1);
    expect(lines()).toHaveLength(1);
    expect(docsNav().contains(lines()[0] ?? null)).toBe(true);
  });

  it("offers no spots between rows in another sort", async () => {
    const { user } = await open();
    await user.click(row("Personal"));
    const main = await home("Personal");
    await user.click(within(main).getByRole("button", { name: "Sort: Space order" }));
    await user.click(await screen.findByRole("menuitemradio", { name: "Name" }));
    expect(rowsOf(main)).toEqual(["Checklist", "My notes", "Talk"]);
    const documents = within(main).getByRole("list", { name: "Documents" });
    pickUp(row(/^Talk/, documents));
    over(row(/^Checklist/, documents), 0.1);
    expect(lines()).toHaveLength(0);
    expect(row(/^Talk/, documents).getAttribute("aria-keyshortcuts")).toBeNull();
  });

  it("makes, renames and deletes a Space's folders, and makes documents in one", async () => {
    const { user, zeke } = await open();
    await user.click(row(/^Q1 planning/));
    const main = await home("Q1 planning");
    await user.click(within(main).getByRole("button", { name: "New" }));
    await user.click(await screen.findByRole("menuitem", { name: "New folder" }));
    const naming = await screen.findByRole("dialog", { name: "New folder" });
    expect(naming.textContent).toContain("Everyone in Q1 planning sees its folders.");
    await user.type(within(naming).getByRole("textbox"), "Offsite");
    await user.click(within(naming).getByRole("button", { name: "Create folder" }));
    expect(callsOf(zeke, "createSpaceFolder")).toEqual([["createSpaceFolder", team, "Offsite"]]);
    // On top, for everyone.
    expect(rowsOf(main)[0]).toBe("Offsite");
    const documents = within(main).getByRole("list", { name: "Documents" });
    await user.click(row("Options for the folder Meetings", documents));
    await user.click(await screen.findByRole("menuitem", { name: "Rename" }));
    const renaming = await screen.findByRole("dialog", { name: "Rename folder" });
    await user.clear(within(renaming).getByRole("textbox"));
    await user.type(within(renaming).getByRole("textbox"), "Minutes{Enter}");
    expect(callsOf(zeke, "renameSpaceFolder")).toEqual([
      ["renameSpaceFolder", team, meetings, "Minutes"],
    ]);
    await user.click(await within(documents).findByRole("button", { name: /folder Minutes/ }));
    await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
    const deleting = await screen.findByRole("alertdialog");
    expect(deleting.textContent).toContain("Its docs stay in Q1 planning");
    await user.click(within(deleting).getByRole("button", { name: "Delete folder" }));
    expect(callsOf(zeke, "deleteSpaceFolder")).toEqual([["deleteSpaceFolder", team, meetings]]);
    await user.click(within(documents).getByRole("button", { name: /folder Offsite/ }));
    await user.click(await screen.findByRole("menuitem", { name: "New" }));
    await user.click(await screen.findByRole("menuitem", { name: /^Sheet/ }));
    await vi.waitFor(() => expect(callsOf(zeke, "createSpaceDoc")).toHaveLength(1));
    expect(callsOf(zeke, "createSpaceDoc")[0]?.slice(0, 3)).toEqual([
      "createSpaceDoc",
      team,
      "sheets",
    ]);
    expect(callsOf(zeke, "createSpaceDoc")[0]?.[3]).toMatch(/^80000000/);
  });

  it("offers the same four kinds in a folder of Personal", async () => {
    const { user, zeke } = await open();
    await user.click(row("Options for the folder Hiring"));
    await user.click(await screen.findByRole("menuitem", { name: "New" }));
    const kinds = within(await screen.findByRole("menu", { name: "New" }));
    // The four kinds, files of the computer, New from template…, and Import file….
    expect(kinds.getAllByRole("menuitem")).toHaveLength(7);
    await user.click(kinds.getByRole("menuitem", { name: /^Whiteboard/ }));
    await vi.waitFor(() =>
      expect(callsOf(zeke, "createDoc")).toEqual([
        ["createDoc", { folderId: hiring, kind: "whiteboard" }],
      ]),
    );
  });
});

describe("when nothing can be arranged", () => {
  it("offers a viewer no folders to manage and no moves", async () => {
    const theirDoc = fakeDoc("d-deck", "Board deck", {
      ...theirs,
      spaceId: board,
      isShared: true,
      role: "view",
      position: "a0",
    });
    const { user } = await open({ docs: engineDocs([...docsNow, theirDoc]) });
    await user.click(row("Show the documents of Board materials"));
    expect(row("Board deck").closest("li")?.getAttribute("draggable")).toBeNull();
    expect(row("Board deck").getAttribute("aria-keyshortcuts")).toBeNull();
    expect(within(docsNav()).queryByRole("button", { name: "Options for Board deck" })).toBeNull();
    // The Space itself is in their own list.
    await user.click(row("Options for Board materials"));
    expect(await screen.findByRole("menuitem", { name: /^Move up/ })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "New folder" })).toBeNull();
  });

  it("drags nothing while offline, and says so to the keys", async () => {
    const live = {
      _tag: "LiveView" as const,
      workspace: {
        accountId: adaAccount.id,
        workspaceId: engineId,
        connection: "reconnecting" as const,
        presence: null,
        othersOffline: false,
        typing: null,
      },
    };
    const { user, zeke } = await open({ live });
    expect(row("My notes").closest("li")?.getAttribute("draggable")).toBeNull();
    row("My notes").focus();
    await user.keyboard("{Alt>}{ArrowDown}{/Alt}");
    expect((await screen.findByRole("alert")).textContent).toBe(dropSentences.offline);
    expect(listed("Personal")[0]).toBe("My notes");
    expect(callsOf(zeke, "arrangeDoc")).toEqual([]);
  });

  it("stays as it was with a server from before the order", async () => {
    const { user } = await open({
      docs: engineDocs(
        [fakeDoc("d-notes", "My notes"), fakeDoc("d-in", "In it", { folderId: hiring })],
        [fakeFolder(hiring, "Hiring")],
      ),
      spaces: adaSpaces([fakeSpaceSummary(team, "Q1 planning", { memberCount: 6 })]),
    });
    expect(row("My notes").closest("li")?.getAttribute("draggable")).toBeNull();
    expect(within(docsNav()).queryByRole("button", { name: "Options for Q1 planning" })).toBeNull();
    await user.click(row("Options for My notes"));
    // Its folders are as before; the order is not offered.
    expect(await screen.findByRole("menuitem", { name: "Move to folder" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: /^Move up/ })).toBeNull();
    await user.keyboard("{Escape}");
    await user.click(row("Personal"));
    const main = await screen.findByRole("main", { name: "Personal" });
    expect(within(main).getByRole("button", { name: "Sort: Last edited" })).toBeTruthy();
    expect(rowsOf(main)).toHaveLength(2);
    expect(rowsOf(main)).toEqual(expect.arrayContaining(["In it", "My notes"]));
  });

  it("says so when a doc reached its new home but not its spot", async () => {
    const { user, zeke } = await open({
      arrangeAnswer: () => ({ status: "error", message: "No." }),
    });
    await user.click(row("Show the documents of Q1 planning"));
    pickUp(row("My notes"));
    dropOn(row("Review"), 0.9);
    const dialog = await screen.findByRole("dialog");
    await user.click(await within(dialog).findByRole("button", { name: "Move to Q1 planning" }));
    expect((await screen.findByRole("alert")).textContent).toBe(arrangeSentences.movedNotPlaced);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(listed("Q1 planning")[0]).toBe("My notes");
    expect(callsOf(zeke, "moveDocToSpace")).toHaveLength(1);
  });
});
