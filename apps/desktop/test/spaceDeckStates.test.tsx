// @vitest-environment jsdom
import { deckToYjsUpdate } from "@zeke/doc-format/deckEditing";
import {
  defaultStudioSlideTheme,
  type StudioSlidesDeck,
  studioSlideHeight,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { newStudioSlideTextBox } from "@zeke/shared/studioSlidesObjects";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocSessionState } from "../src/docsIpc.ts";
import { App } from "../src/renderer/App.tsx";
import { savedCopyNotices } from "../src/renderer/lib/savedCopyNotices.ts";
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
import { fakeDoc } from "./fakeDocs.ts";
import { adaSpaces, fakeSpaceDetails, fakeSpaceSummary } from "./fakeSpaces.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";

/**
 * A Space deck's roles and states (#450, boards C17 to C21), all in "deck"
 * words: a viewer's and a commenter's line in place of the toolbar, an
 * edit the room refuses never staying on screen, a role lowered
 * mid-edit, access removed with edits to rescue over a dimmed toolbar or
 * with nothing to keep, offline and reconnecting, and the size limit's
 * one warning and its end.
 */

installDialogShims();
installEditorShims();

// jsdom has no font loading; Electron's window always does.
Object.defineProperty(document, "fonts", {
  configurable: true,
  value: Object.assign(new EventTarget(), { ready: Promise.resolve(), check: () => true }),
});

afterEach(() => {
  cleanup();
  savedCopyNotices.reset();
  window.localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const q1 = "60000000-0000-4000-8000-000000000001";

const textBox = (id: string, text: string) => ({
  ...newStudioSlideTextBox(id),
  paragraphs: [{ runs: [{ text }] }],
});

const q4Deck: StudioSlidesDeck = {
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [
    { id: "slide-intro", title: "Welcome", elements: [textBox("el-intro", "Welcome all")] },
    { id: "slide-numbers", title: "Numbers", elements: [textBox("el-numbers", "Revenue")] },
  ],
};
const q4Snapshot = deckToYjsUpdate(q4Deck);

/**
 * Opens a deck `docId` with the state main first says (`opened`), which
 * the test changes later. A rescue copy saved from it opens with the same
 * slides, answered with `savedCopyNotice`.
 */
const launch = (
  docId: string,
  opened: Partial<DocSessionState> = {},
  { savedCopyNotice }: { readonly savedCopyNotice?: string } = {},
) => {
  const q4 = fakeDoc(docId, "Q4 business review", { kind: "slides", spaceId: q1, isShared: true });
  let state: DocSessionState | null = null;
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(),
    docs: engineDocs([q4]),
    spaces: adaSpaces([fakeSpaceSummary(q1, "Q1 planning", { memberCount: 4 })]),
    spaceHomes: { [q1]: fakeSpaceDetails(q1, "Q1 planning", { createdBy: adaAccount.id }) },
    openDocSnapshot: (id) => (id === docId || id.startsWith("d-copy-") ? q4Snapshot : undefined),
    openState: (base) => {
      state = { ...base, synced: true, ...opened };
      return state;
    },
    ...(savedCopyNotice === undefined ? {} : { savedCopyNotice }),
  });
  render(<App />);
  const setState = (change: Partial<DocSessionState>) => {
    if (state === null) throw new Error("The deck is not open");
    const next: DocSessionState = { ...state, ...change };
    state = next;
    act(() => zeke.pushDocSessionEvent({ kind: "state", state: next }));
  };
  /** Main dropped the window's refused edits: the room's copy again, with `change`. */
  const startOver = (change: Partial<DocSessionState>) => {
    if (state === null) throw new Error("The deck is not open");
    const next: DocSessionState = { ...state, unsentCount: 0, ...change };
    state = next;
    act(() =>
      zeke.pushDocSessionEvent({
        kind: "snapshot",
        sessionId: next.sessionId,
        update: q4Snapshot,
        state: next,
      }),
    );
  };
  return { zeke, setState, startOver };
};

const openQ4 = async () => {
  const user = userEvent.setup();
  await openDocsPlace(user);
  const spaces = within(docsNav()).getByRole("list", { name: "Spaces" });
  await user.click(within(spaces).getByRole("button", { name: "Q1 planning" }));
  const home = await screen.findByRole("main", { name: "Q1 planning" });
  await user.click(within(home).getByRole("button", { name: /Q4 business review/ }));
  const main = await screen.findByRole("main", { name: "Q4 business review" });
  await within(main).findByRole("region", { name: "Q4 business review slides editor" });
  return { user, main };
};

const stage = () => screen.getByTestId("slides-stage");
const notes = (main: HTMLElement) => {
  const field = main.querySelector<HTMLTextAreaElement>("textarea[aria-labelledby]");
  if (field === null) throw new Error("No speaker notes");
  return field;
};
const editToolbar = (main: HTMLElement) => within(main).queryByRole("toolbar", { name: "Edit" });
const formatPanel = (main: HTMLElement) =>
  within(main).queryByRole("tablist", { name: "Format panel" });
const railButtons = (main: HTMLElement) =>
  within(within(main).getByRole("navigation", { name: "Slides" })).getAllByRole("button", {
    name: /^Slide \d+:/,
  });
const currentSlideNumber = (main: HTMLElement) =>
  railButtons(main).findIndex((button) => button.getAttribute("aria-current") === "true") + 1;
const statusLine = (main: HTMLElement) => {
  const header = main.querySelector("header");
  if (header === null) throw new Error("No header");
  return header.textContent ?? "";
};

/** Every key a person might press to change the selected objects. */
const tryToChange = () => {
  fireEvent.keyDown(stage(), { key: "Delete" });
  fireEvent.keyDown(stage(), { key: "ArrowRight" });
  fireEvent.keyDown(stage(), { key: "d", metaKey: true });
  fireEvent.keyDown(stage(), { key: "z", metaKey: true });
};

/** The stage drawn at 100%, its top left at (50, 20) on screen, so presses find objects. */
const stageAtFullSize = () => {
  const found = stage();
  found.setPointerCapture = () => undefined;
  vi.spyOn(found, "getBoundingClientRect").mockReturnValue(
    new DOMRect(50, 20, studioSlideWidth, studioSlideHeight),
  );
  return found;
};

/** A slide point on screen, on a stage drawn by `stageAtFullSize`. */
const onScreen = ([x, y]: readonly [number, number]) => ({ clientX: 50 + x, clientY: 20 + y });

/** A drag on the stage from one slide point to another, at 100%. */
const dragOnStage = (from: readonly [number, number], to: readonly [number, number]) => {
  fireEvent.pointerDown(stage(), { pointerId: 1, button: 0, ...onScreen(from) });
  fireEvent.pointerMove(stage(), { pointerId: 1, ...onScreen(to) });
  fireEvent.pointerUp(stage(), { pointerId: 1, ...onScreen(to) });
};

/** Present and Export still answer. */
const presentsAndExports = async (
  user: ReturnType<typeof userEvent.setup>,
  main: HTMLElement,
  zeke: ReturnType<typeof stubZeke>,
) => {
  expect(within(main).getByRole("button", { name: "Present" })).toBeTruthy();
  await user.click(within(main).getByRole("button", { name: "More" }));
  await user.click(await screen.findByRole("menuitem", { name: /PowerPoint/ }));
  await waitFor(() =>
    expect(zeke.docCalls.some((call) => call.name === "exportDeckCopy")).toBe(true),
  );
};

/** Over a dimmed toolbar the editing controls are out of reach, but the zoom still changes. */
const zoomsOverDimmedToolbar = async (
  user: ReturnType<typeof userEvent.setup>,
  main: HTMLElement,
) => {
  const dimmed = within(main).getByTestId("slides-toolbar-dimmed");
  expect(dimmed.hasAttribute("inert")).toBe(true);
  expect(dimmed.className).toContain("opacity-35");
  for (const name of ["Undo", "Redo"]) {
    expect(dimmed.contains(within(main).getByRole("button", { name }))).toBe(true);
  }
  const zoom = within(main).getByRole("button", { name: "Zoom, Fit" });
  expect(dimmed.contains(zoom)).toBe(false);
  expect(zoom.closest("[inert]")).toBeNull();
  await user.click(zoom);
  await user.click(await screen.findByRole("menuitem", { name: "50%" }));
  expect(within(main).getByRole("button", { name: "Zoom, 50%" })).toBeTruthy();
  // One zoom only: none left behind in the dimmed controls.
  expect(within(main).getAllByRole("button", { name: /^Zoom, / })).toHaveLength(1);
};

describe("A viewer (C17)", () => {
  it("reads in place of the toolbar, selects nothing, changes nothing, and still presents and exports", async () => {
    const { zeke } = launch("d-viewer", { role: "view", canEdit: false });
    const { user, main } = await openQ4();
    const bar = within(main).getByTestId("slides-role-bar");
    expect(bar.textContent).toContain("View only");
    expect(bar.textContent).toContain(
      "You can view this deck. Members who can edit Q1 planning can change your role.",
    );
    expect(within(bar).getByRole("button", { name: "Zoom, Fit" })).toBeTruthy();
    expect(editToolbar(main)).toBeNull();
    expect(formatPanel(main)).toBeNull();
    expect(within(main).queryByRole("button", { name: "Format" })).toBeNull();
    // No comments of any kind: no button, panel or pins, and none asked for.
    expect(within(main).queryByRole("button", { name: /^Comments/ })).toBeNull();
    expect(screen.queryByRole("complementary", { name: "Comments" })).toBeNull();
    expect(screen.queryAllByTestId("slides-comment-pin")).toHaveLength(0);
    expect(zeke.docCalls.some((call) => call.name === "listDocComments")).toBe(false);

    // Nothing is selectable: Tab and ⌘A pick nothing.
    stage().focus();
    fireEvent.keyDown(stage(), { key: "Tab" });
    fireEvent.keyDown(stage(), { key: "a", metaKey: true });
    expect(screen.queryByTestId("slides-selection-frame")).toBeNull();
    fireEvent.keyDown(stage(), { key: "Enter" });
    expect(within(main).queryByRole("textbox", { name: "Text box" })).toBeNull();
    tryToChange();
    expect(notes(main).readOnly).toBe(true);
    expect(within(main).queryByRole("button", { name: "New slide" })).toBeNull();
    expect(within(main).queryByRole("button", { name: "Rename" })).toBeNull();

    // Browsing the slides still works.
    await user.click(railButtons(main)[1]!);
    expect(currentSlideNumber(main)).toBe(2);
    await presentsAndExports(user, main, zeke);
    expect(zeke.docUpdates).toEqual([]);
  }, 20_000);
});

describe("A commenter (C18)", () => {
  it("selects objects and text but changes nothing, with its line in place of the toolbar", async () => {
    const { zeke } = launch("d-commenter", { role: "comment", canEdit: false });
    const { user, main } = await openQ4();
    const bar = within(main).getByTestId("slides-role-bar");
    expect(bar.textContent).toContain("Can comment");
    expect(bar.textContent).toContain("Select an object or some text, then Comment.");
    const comment = within(bar).getByRole("button", { name: "Comment" });
    // As this platform writes it: ⌥⌘M on a Mac, Alt+Ctrl+M here.
    expect(comment.textContent).toContain("Alt+Ctrl+M");
    expect(comment.getAttribute("aria-keyshortcuts")).toBe("Alt+Control+M");
    // Nothing selected yet: nothing to comment on.
    expect(comment.hasAttribute("disabled")).toBe(true);
    expect(within(bar).getByRole("button", { name: "Zoom, Fit" })).toBeTruthy();
    expect(editToolbar(main)).toBeNull();
    expect(formatPanel(main)).toBeNull();

    stage().focus();
    fireEvent.keyDown(stage(), { key: "Tab" });
    // A thin outline, with no handle to resize or knob to turn.
    const frame = screen.getByTestId("slides-selection-frame");
    expect(frame.dataset["look"]).toBe("comment");
    expect(frame.className).toContain("border-foreground");
    expect(frame.className).not.toContain("border-[1.5px]");
    expect(stage().querySelectorAll("[data-handle]")).toHaveLength(0);
    expect(comment.hasAttribute("disabled")).toBe(false);
    // Selected, never moved, deleted, nudged or duplicated.
    tryToChange();
    stageAtFullSize();
    dragOnStage([640, 360], [700, 420]);
    expect(screen.getByTestId("slides-selection-frame")).toBeTruthy();
    expect(notes(main).readOnly).toBe(true);
    expect(within(main).queryByRole("button", { name: "New slide" })).toBeNull();

    // Enter opens the box to select text in, from the keyboard too: the
    // browser moves and extends the selection in its text, which has the keys.
    fireEvent.keyDown(stage(), { key: "Enter" });
    const text = within(main).getByRole("textbox", { name: "Text box" });
    expect(text.getAttribute("aria-readonly")).toBe("true");
    expect(text.getAttribute("contenteditable")).toBe("true");
    expect(document.activeElement).toBe(text);
    for (const key of ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"]) {
      expect(fireEvent.keyDown(text, { key, shiftKey: true })).toBe(true);
      expect(fireEvent.keyDown(text, { key })).toBe(true);
    }
    expect(fireEvent.keyDown(text, { key: "a", metaKey: true })).toBe(true);
    expect(fireEvent.keyDown(text, { key: "c", metaKey: true })).toBe(true);
    // Tab passes, so the keyboard leaves the box as it would any field; it changes no text.
    expect(fireEvent.keyDown(text, { key: "Tab" })).toBe(true);
    expect(text.textContent).toBe("Welcome all");
    // Never to type, delete, undo, format, paste, cut or drop in: each is refused.
    for (const init of [
      { key: "x" },
      { key: " " },
      { key: "Backspace" },
      { key: "Delete" },
      { key: "Enter" },
      { key: "Backspace", altKey: true },
      { key: "z", metaKey: true },
      { key: "z", metaKey: true, shiftKey: true },
      { key: "y", ctrlKey: true },
      { key: "b", metaKey: true },
      { key: "l", metaKey: true, shiftKey: true },
      { key: "x", metaKey: true },
      { key: "v", metaKey: true },
    ]) {
      expect(fireEvent.keyDown(text, init)).toBe(false);
    }
    for (const inputType of ["insertText", "deleteContentBackward", "historyUndo", "formatBold"]) {
      const input = new InputEvent("beforeinput", {
        inputType,
        data: inputType === "insertText" ? "x" : null,
        bubbles: true,
        cancelable: true,
      });
      expect(fireEvent(text, input)).toBe(false);
    }
    expect(
      fireEvent.paste(text, { clipboardData: { getData: () => "pasted", types: ["text/plain"] } }),
    ).toBe(false);
    expect(fireEvent.cut(text)).toBe(false);
    expect(
      fireEvent.drop(text, { dataTransfer: { getData: () => "dropped", types: ["text/plain"] } }),
    ).toBe(false);
    expect(fireEvent.compositionStart(text)).toBe(false);
    // Text an input method put in the page anyway is taken back out.
    const typed = text.querySelector("p")?.firstChild;
    if (!(typed instanceof Text)) throw new Error("No text in the box.");
    typed.data = "Welcome all, typed";
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(text.textContent).toBe("Welcome all");
    // Escape leaves the text with its box still selected.
    fireEvent.keyDown(text, { key: "Escape" });
    expect(within(main).queryByRole("textbox", { name: "Text box" })).toBeNull();
    expect(screen.getByTestId("slides-selection-frame")).toBeTruthy();

    // A thumbnail's menu has only Comment on slide: nothing that changes the deck.
    await user.click(within(main).getByRole("button", { name: "More for slide 1" }));
    const menu = await screen.findByRole("menu");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["Comment on slide"]);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    await presentsAndExports(user, main, zeke);
    expect(zeke.docUpdates).toEqual([]);
  }, 20_000);
});

describe("An edit the room refuses", () => {
  it("never stays on screen: the room's copy comes back, at the slide shown", async () => {
    const { zeke, setState, startOver } = launch("d-refused");
    const { user, main } = await openQ4();
    await user.click(railButtons(main)[1]!);
    await user.type(notes(main), "Mention the churn");
    expect(notes(main).value).toBe("Mention the churn");
    expect(zeke.docUpdates.length).toBeGreaterThan(0);

    // The role went down before it was sent: main drops it and starts over.
    setState({ role: "comment", canEdit: false, unsentCount: 1 });
    startOver({ role: "comment", canEdit: false });
    // A new copy: the page's editor is built again.
    const again = await screen.findByRole("main", { name: "Q4 business review" });
    await within(again).findByRole("region", { name: "Q4 business review slides editor" });
    await waitFor(() => expect(notes(again).value).toBe(""));
    expect(notes(again).readOnly).toBe(true);
    expect(currentSlideNumber(again)).toBe(2);
    expect(within(again).getByTestId("slides-role-bar").textContent).toContain("Can comment");
    // Nothing to rescue: a lowered role's refused edits are dropped.
    expect(within(again).queryByRole("button", { name: "Save as a new private deck" })).toBeNull();
  }, 20_000);
});

describe("A role lowered mid-edit", () => {
  it("to view while typing in a box: the typing, selection and Format panel go at once", async () => {
    const { setState } = launch("d-to-view");
    const { main } = await openQ4();
    expect(formatPanel(main)).toBeTruthy();
    stage().focus();
    fireEvent.keyDown(stage(), { key: "Tab" });
    fireEvent.keyDown(stage(), { key: "Enter" });
    await within(main).findByRole("textbox", { name: "Text box" });

    setState({ role: "view", canEdit: false });
    expect(within(main).queryByRole("textbox", { name: "Text box" })).toBeNull();
    expect(screen.queryByTestId("slides-selection-frame")).toBeNull();
    expect(formatPanel(main)).toBeNull();
    expect(editToolbar(main)).toBeNull();
    expect(within(main).getByTestId("slides-role-bar").textContent).toContain("View only");
  }, 20_000);

  it("to comment with an object selected: still selected, never changed", async () => {
    const { zeke, setState } = launch("d-to-comment");
    const { main } = await openQ4();
    stage().focus();
    fireEvent.keyDown(stage(), { key: "Tab" });
    fireEvent.keyDown(stage(), { key: "Enter" });
    await within(main).findByRole("textbox", { name: "Text box" });
    const sentBefore = zeke.docUpdates.length;

    setState({ role: "comment", canEdit: false });
    expect(within(main).queryByRole("textbox", { name: "Text box" })).toBeNull();
    expect(screen.getByTestId("slides-selection-frame")).toBeTruthy();
    expect(formatPanel(main)).toBeNull();
    stage().focus();
    tryToChange();
    expect(zeke.docUpdates.length).toBe(sentBefore);
  }, 20_000);
});

describe("Access removed while a deck is open (C20)", () => {
  it("offers to save unsaved edits as a new private deck over a dimmed toolbar", async () => {
    const { zeke, setState } = launch("d-rescue");
    const { user, main } = await openQ4();
    setState({ status: "access-ended", canEdit: false, unsentCount: 2, hasUnsentRescue: true });
    const banner = await within(main).findByRole("alert");
    expect(banner.textContent).toContain("You no longer have access to this deck.");
    expect(banner.textContent).toContain(
      "The edits you made while offline couldn't be saved to it. They are kept on this computer.",
    );
    expect(statusLine(main)).toContain("Q1 planning · No access");
    const toolbar = within(main).getByRole("toolbar", { name: "Edit" });
    const dimmed = within(main).getByTestId("slides-toolbar-dimmed");
    expect(dimmed.contains(toolbar)).toBe(true);
    expect(dimmed.hasAttribute("inert")).toBe(true);
    expect(banner.compareDocumentPosition(toolbar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The slides stay to read and present.
    expect(railButtons(main)).toHaveLength(2);
    await zoomsOverDimmedToolbar(user, main);

    await user.click(within(banner).getByRole("button", { name: "Save as a new private deck" }));
    expect(zeke.docCalls.find((call) => call.name === "saveUnsentDocCopy")?.args).toEqual([
      adaAccount.id,
      engineId,
      "d-rescue",
      "Q4 business review",
    ]);
  }, 20_000);

  it("opens the saved deck and says plainly that some pictures could not be kept, until dismissed", async () => {
    const notice = "2 pictures couldn't be kept in this copy, so they show as unavailable.";
    const { setState } = launch("d-pictures", {}, { savedCopyNotice: notice });
    const { user, main } = await openQ4();
    setState({ status: "access-ended", canEdit: false, unsentCount: 1, hasUnsentRescue: true });
    const banner = await within(main).findByRole("alert");
    await user.click(within(banner).getByRole("button", { name: "Save as a new private deck" }));

    // The old deck's page gave way to the copy's, which shows the line.
    const copy = await screen.findByRole("main", { name: "Q4 business review (copy)" });
    await within(copy).findByRole("region", { name: "Q4 business review (copy) slides editor" });
    const line = within(copy)
      .getAllByRole("status")
      .find((each) => each.textContent?.includes(notice));
    if (line === undefined) throw new Error("No line about the pictures");
    await user.click(within(line).getByRole("button", { name: "Dismiss" }));
    expect(within(copy).queryByText(notice)).toBeNull();
  }, 20_000);

  it("opens the saved deck without a line when every picture was kept", async () => {
    const { setState } = launch("d-kept");
    const { user, main } = await openQ4();
    setState({ status: "access-ended", canEdit: false, unsentCount: 1, hasUnsentRescue: true });
    const banner = await within(main).findByRole("alert");
    await user.click(within(banner).getByRole("button", { name: "Save as a new private deck" }));
    const copy = await screen.findByRole("main", { name: "Q4 business review (copy)" });
    await within(copy).findByRole("region", { name: "Q4 business review (copy) slides editor" });
    expect(within(copy).queryByText(/couldn't be kept/)).toBeNull();
  }, 20_000);

  it("discards them and shows only that access was removed", async () => {
    const { zeke, setState } = launch("d-discard");
    const { user, main } = await openQ4();
    setState({ status: "access-ended", canEdit: false, unsentCount: 1, hasUnsentRescue: true });
    const banner = await within(main).findByRole("alert");
    await user.click(within(banner).getByRole("button", { name: "Discard" }));
    expect(zeke.docCalls.some((call) => call.name === "discardUnsentDocUpdates")).toBe(true);
    // Main forgot them: nothing is left to keep.
    setState({ unsentCount: 0, hasUnsentRescue: false });
    await within(main).findByRole("heading", { name: "You no longer have access to this deck" });
    expect(within(main).queryByRole("region", { name: /slides editor$/ })).toBeNull();
  }, 20_000);

  it("shows the plain page with nothing to keep (C20b)", async () => {
    const { setState } = launch("d-gone");
    const { main } = await openQ4();
    setState({ status: "access-ended", canEdit: false });
    await within(main).findByRole("heading", { name: "You no longer have access to this deck" });
    expect(
      within(main).getByText("Pick another document in the sidebar, or start a new one."),
    ).toBeTruthy();
    expect(statusLine(main)).not.toContain("No access");
    expect(within(main).queryByRole("toolbar")).toBeNull();
    expect(within(main).queryByRole("region", { name: /slides editor$/ })).toBeNull();
  }, 20_000);

  it("says a viewer now in the banner when edits made offline wait for a lowered role", async () => {
    const { setState } = launch("d-read-only");
    const { main } = await openQ4();
    setState({ role: "view", canEdit: false, unsentCount: 1, unsentConflict: "read-only" });
    const banner = await within(main).findByRole("alert");
    expect(banner.textContent).toContain("You can only view this deck now.");
    within(banner).getByRole("button", { name: "Save as a new private deck" });
  }, 20_000);
});

describe("Offline and reconnecting (C19)", () => {
  it("says so in the status line with how many edits wait, and not once live", async () => {
    const { setState } = launch("d-offline");
    const { main } = await openQ4();
    setState({ status: "offline", unsentCount: 3 });
    expect(statusLine(main)).toContain(
      "Q1 planning · Offline · 3 edits will save when you reconnect",
    );
    setState({ status: "connecting", unsentCount: 3 });
    expect(statusLine(main)).toContain("Q1 planning · Reconnecting… · 3 edits waiting to save");
    setState({ status: "connecting", unsentCount: 1 });
    expect(statusLine(main)).toContain("Reconnecting… · 1 edit waiting to save");
    setState({ status: "live", unsentCount: 0 });
    expect(statusLine(main)).not.toContain("Reconnecting");
    expect(statusLine(main)).not.toContain("Offline");
  }, 20_000);

  it("never says reconnecting while it first opens from this computer's copy", async () => {
    launch("d-first-open", { status: "connecting", synced: false });
    const { main } = await openQ4();
    expect(statusLine(main)).not.toContain("Reconnecting");
  }, 20_000);
});

describe("A deck's size limit (C21)", () => {
  it("warns once at 80% with its meter, and stays dismissed for the session", async () => {
    const { setState } = launch("d-near");
    const { user, main } = await openQ4();
    const warning = "This deck is nearly at its size limit.";
    setState({ sizeLimit: "near" });
    const bar = within(main).getByText(warning).closest<HTMLElement>('[role="status"]');
    if (bar === null) throw new Error("No warning bar");
    expect(bar.textContent).toContain(
      "Smaller pictures, or moving some slides to a new deck, will make room.",
    );
    expect(within(bar).getByTestId("deck-size-meter")).toBeTruthy();
    // The only warning: the toolbar stays as it is.
    expect(within(main).queryByTestId("slides-toolbar-dimmed")).toBeNull();
    await user.click(within(bar).getByRole("button", { name: "Dismiss" }));
    expect(within(main).queryByText(warning)).toBeNull();
    setState({ sizeLimit: "near", unsentCount: 1 });
    setState({ sizeLimit: "near", unsentCount: 0 });
    expect(within(main).queryByText(warning)).toBeNull();
  }, 20_000);

  it("says the deck reached its limit over a dimmed toolbar, and takes no new edits", async () => {
    const { zeke, setState } = launch("d-full");
    const { user, main } = await openQ4();
    const sentBefore = zeke.docUpdates.length;
    setState({
      sizeLimit: "reached",
      canEdit: false,
      problem: "This deck has reached its size limit. New edits can't be saved.",
    });
    const notice = await within(main).findByRole("alert");
    expect(notice.textContent).toContain(
      "This deck has reached its size limit. New edits can't be saved.",
    );
    expect(notice.textContent).toContain("You can still read, present and export it.");
    // Said once: never again by the document's own banner.
    expect(
      within(main).getAllByText("This deck has reached its size limit. New edits can't be saved."),
    ).toHaveLength(1);
    expect(within(main).getByTestId("slides-toolbar-dimmed").hasAttribute("inert")).toBe(true);
    expect(notes(main).readOnly).toBe(true);
    await zoomsOverDimmedToolbar(user, main);
    stage().focus();
    fireEvent.keyDown(stage(), { key: "Tab" });
    tryToChange();
    expect(zeke.docUpdates.length).toBe(sentBefore);
    await presentsAndExports(user, main, zeke);
  }, 20_000);
});
