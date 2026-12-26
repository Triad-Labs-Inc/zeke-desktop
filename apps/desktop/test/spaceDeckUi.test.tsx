// @vitest-environment jsdom
import { deckRootNames, deckToYjsUpdate, writeDeckToYDoc } from "@zeke/doc-format/deckEditing";
import { docImageUrl } from "@zeke/shared/docImageRules";
import {
  defaultStudioSlideTheme,
  type StudioSlidesDeck,
  studioSlideHeight,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { newStudioSlideImage, newStudioSlideTextBox } from "@zeke/shared/studioSlidesObjects";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { App } from "../src/renderer/App.tsx";
import { offlineLineOf } from "../src/renderer/components/document-header.tsx";
import { isSafeSlideImageUrl } from "../src/renderer/components/studio/studio-slide-canvas.tsx";
import { slideOfSearchExcerpt } from "../src/renderer/lib/deckSearchHit.ts";
import { docEditorOf } from "../src/renderer/lib/docEditors.ts";
import { presentableDeckAssets } from "../src/renderer/lib/spaceDeckOutput.ts";
import type { DeckZekeApi } from "../src/deckIpc.ts";
import type { DocSessionState } from "../src/docsIpc.ts";
import type { SearchHitEncoded } from "../src/searchIpc.ts";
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
 * A Space deck in the window (#434, boards A1 to A3, B7, C19, C22): the
 * New menu's Slides and the empty Space's New slides, opening a deck in
 * the Slides editor from its Space, the sidebar, Recents, ⌘T and a search
 * hit (at the slide it found), its one header (name to rename, its Space,
 * the save word, Present and Export), the offline line's count, loading,
 * cached and failed states, an emptied deck, a newer format read-only,
 * and its pictures, presenter view and export.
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

const q1 = "60000000-0000-4000-8000-000000000001";
const fresh = "60000000-0000-4000-8000-000000000003";

const q4 = fakeDoc("d-q4", "Q4 business review", {
  kind: "slides",
  spaceId: q1,
  isShared: true,
});
const offsite = fakeDoc("d-offsite", "Planning offsite notes", { spaceId: q1, isShared: true });
const notes = fakeDoc("d-notes", "My notes");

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
    {
      id: "slide-numbers",
      title: "Numbers",
      elements: [textBox("el-numbers", "The board wants the activation number by Friday")],
    },
  ],
};

/** The deck as this computer's cache holds it. */
const q4Snapshot = deckToYjsUpdate(q4Deck);

/** One title slide, as a new deck's seed. */
const newDeckSnapshot = deckToYjsUpdate({
  ...q4Deck,
  slides: [{ id: "slide-first", layout: "title", elements: [textBox("el-first", "")] }],
});

const launch = (options: Parameters<typeof stubZeke>[0] = {}) => {
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(),
    docs: engineDocs([notes, q4, offsite]),
    spaces: adaSpaces([
      fakeSpaceSummary(q1, "Q1 planning", { memberCount: 2 }),
      fakeSpaceSummary(fresh, "Customer research", { memberCount: 1 }),
    ]),
    spaceHomes: {
      [q1]: fakeSpaceDetails(q1, "Q1 planning", { createdBy: adaAccount.id }),
      [fresh]: fakeSpaceDetails(fresh, "Customer research", { createdBy: adaAccount.id }),
    },
    openDocSnapshot: (docId) =>
      docId === q4.id ? q4Snapshot : docId.startsWith("d-new-") ? newDeckSnapshot : undefined,
    ...options,
  });
  render(<App />);
  return zeke;
};

/** Opens with the state the test can change later (`zeke.pushDocSessionEvent`). */
const launchWithState = (options: Parameters<typeof stubZeke>[0] = {}) => {
  let opened: DocSessionState | null = null;
  const zeke = launch({
    ...options,
    openState: (base) => {
      opened = options.openState?.(base) ?? base;
      return opened;
    },
  });
  const setState = (change: (state: DocSessionState) => DocSessionState) => {
    if (opened === null) throw new Error("The deck is not open");
    const next = change(opened);
    opened = next;
    act(() => zeke.pushDocSessionEvent({ kind: "state", state: next }));
  };
  return { zeke, setState };
};

const spacesList = () => within(docsNav()).getByRole("list", { name: "Spaces" });
const openSpace = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
  await user.click(within(spacesList()).getByRole("button", { name: new RegExp(`^${name}`) }));
  return screen.findByRole("main", { name });
};
const deckOpen = async (title: string) => {
  const main = await screen.findByRole("main", { name: title });
  await within(main).findByRole("region", { name: `${title} slides editor` });
  return main;
};
const openQ4 = async (user: ReturnType<typeof userEvent.setup>) => {
  await openDocsPlace(user);
  const home = await openSpace(user, "Q1 planning");
  await user.click(within(home).getByRole("button", { name: /^Q4 business review/ }));
  return deckOpen("Q4 business review");
};
const railButtons = (main: HTMLElement) =>
  within(within(main).getByRole("navigation", { name: "Slides" })).getAllByRole("button", {
    name: /^Slide \d+:/,
  });
const currentSlideNumber = (main: HTMLElement) =>
  railButtons(main).findIndex((button) => button.getAttribute("aria-current") === "true") + 1;
/** Every Yjs update the window sent, applied over `base`. */
const sentOver = (zeke: ReturnType<typeof stubZeke>, base: Uint8Array) => {
  const sent = new Y.Doc();
  Y.applyUpdate(sent, base);
  for (const { update } of zeke.docUpdates) Y.applyUpdate(sent, update);
  return sent;
};

/** A search hit on Q4 business review, with `excerpt` from its best block. */
const q4Hit = (excerpt: string): Extract<SearchHitEncoded, { _tag: "SearchDocHit" }> => ({
  _tag: "SearchDocHit",
  docId: q4.id,
  docKind: "slides",
  spaceId: q1,
  title: q4.title,
  ownerId: adaAccount.id,
  ownerName: "Ada Lovelace",
  isOwner: true,
  isShared: true,
  role: "edit",
  sharedChannelNames: [],
  excerpt,
  excerptCutBefore: true,
  excerptCut: true,
  editedAt: q4.editedAt,
  updatedAt: q4.updatedAt,
});

/** Answers the Docs tab with `hit` (and nothing on the other tabs). */
const searchAnswerOf =
  (
    hit: SearchHitEncoded,
  ): NonNullable<NonNullable<Parameters<typeof stubZeke>[0]>["searchAnswer"]> =>
  (options) => ({
    status: "loaded",
    results: {
      _tag: "SearchResults",
      tab: options.tab ?? "messages",
      hits: options.tab === "docs" ? [hit] : [],
      nextCursor: null,
    },
  });

/** Searches for `words` and opens the one doc hit. */
const openSearchHit = async (user: ReturnType<typeof userEvent.setup>, words: string) => {
  await user.click(await screen.findByRole("button", { name: "Search Analytical Engine" }));
  const dialog = await screen.findByRole("dialog", { name: "Search Analytical Engine" });
  await user.type(
    within(dialog).getByRole("combobox", { name: "Jump to a channel or person" }),
    words,
  );
  await user.keyboard("{Control>}{Enter}{/Control}");
  const results = await screen.findByRole("main", { name: "Search results" });
  await user.click(within(results).getByRole("tab", { name: "Docs" }));
  const card = await waitFor(() => {
    const found = results.querySelector<HTMLElement>('[data-search-hit="doc"]');
    if (found === null) throw new Error("No doc card yet");
    return found;
  });
  await user.click(card);
};

/** Q4 as an older copy on this computer has it: no activation number yet, and a third slide. */
const q4Older: StudioSlidesDeck = {
  ...q4Deck,
  slides: [
    q4Deck.slides[0]!,
    { id: "slide-numbers", title: "Numbers", elements: [textBox("el-numbers", "Numbers TBD")] },
    { id: "slide-close", title: "Thanks", elements: [textBox("el-close", "Thank you")] },
  ],
};

/** The older copy, as this computer's cache holds it. */
const q4OlderSnapshot = deckToYjsUpdate(q4Older);

/** The room's copy arriving over the older one: an update with `latest`, then synced. */
const roomCopyArrives = (
  zeke: ReturnType<typeof stubZeke>,
  setState: (change: (state: DocSessionState) => DocSessionState) => void,
  latest: StudioSlidesDeck,
) => {
  const room = new Y.Doc();
  Y.applyUpdate(room, q4OlderSnapshot);
  writeDeckToYDoc(room, latest);
  act(() =>
    zeke.pushDocSessionEvent({
      kind: "update",
      sessionId: "s-1",
      update: Y.encodeStateAsUpdate(room),
    }),
  );
  setState((state) => ({ ...state, synced: true }));
};

describe("Opening a deck", () => {
  it("opens a deck in the Slides editor, never as prose", () => {
    expect(docEditorOf("slides", "current")).toBe("slides");
    expect(docEditorOf("slides", "cached")).toBe("slides");
  });

  it("opens from its Space under one header: kind, name, Space, save word, Present and Export", async () => {
    const zeke = launch();
    const user = userEvent.setup();
    const main = await openQ4(user);
    expect(zeke.docCalls.filter((call) => call.name === "openDoc")).toEqual([
      { name: "openDoc", args: [adaAccount.id, engineId, q4.id] },
    ]);
    // One header, the deck's: never the frame's and the editor's both.
    expect(main.querySelectorAll("header")).toHaveLength(1);
    expect(within(main).getAllByRole("heading", { name: "Q4 business review" })).toHaveLength(1);
    expect(main.querySelector('svg[data-kind="slides"]')).not.toBeNull();
    expect(within(main).getByText(/^Q1 planning · Edited/)).toBeTruthy();
    // The save word is silent once saved (B7).
    expect(within(main).queryByText("Saved")).toBeNull();
    expect(within(main).getByRole("button", { name: "Present" })).toBeTruthy();
    expect(within(main).getByRole("button", { name: "More" })).toBeTruthy();
    // The editor's slides, from this computer's copy.
    expect(railButtons(main)).toHaveLength(2);
    // Never Studio's words or controls, nor a conflict to settle.
    expect(main.textContent).not.toContain("Studio");
    expect(within(main).queryByRole("button", { name: "Expand preview" })).toBeNull();
    expect(main.textContent).not.toMatch(/Reload latest|Reapply/);
  }, 20_000);

  it("opens from the sidebar, from Recents and from ⌘T", async () => {
    window.localStorage.setItem(
      `zeke.quickSwitcher.${adaAccount.id}.${engineId}`,
      JSON.stringify({ channelIds: [], searches: [], docIds: [q4.id, notes.id] }),
    );
    launch();
    const user = userEvent.setup();
    const nav = await openDocsPlace(user);
    await user.click(within(spacesList()).getByRole("button", { name: /^Q1 planning/ }));
    await user.click(within(nav).getByRole("button", { name: "Q4 business review" }));
    await deckOpen("Q4 business review");

    await user.click(within(nav).getByRole("button", { name: "My notes" }));
    await screen.findByRole("textbox", { name: "Title" });
    await user.click(within(nav).getByRole("button", { name: "Recents" }));
    const recents = await screen.findByRole("menu", { name: "Recents" });
    const deck = within(recents).getByRole("menuitem", { name: "Q4 business review" });
    expect(deck.querySelector('svg[data-kind="slides"]')).not.toBeNull();
    await user.click(deck);
    await deckOpen("Q4 business review");

    await user.click(within(nav).getByRole("button", { name: "My notes" }));
    await screen.findByRole("textbox", { name: "Title" });
    await user.click(within(nav).getByRole("button", { name: "Search docs" }));
    await screen.findByRole("dialog", { name: "Search Analytical Engine" });
    await user.keyboard("Q4 business");
    await user.keyboard("{Enter}");
    await deckOpen("Q4 business review");
  }, 20_000);

  it("opens from a search hit at the slide the hit found", async () => {
    launch({ searchAnswer: searchAnswerOf(q4Hit("wants the activation number")) });
    const user = userEvent.setup();
    await openSearchHit(user, "activation");
    const main = await deckOpen("Q4 business review");
    expect(currentSlideNumber(main)).toBe(2);
  }, 20_000);

  it("moves to a search hit's slide once the deck syncs when this computer's copy lacks it", async () => {
    const { zeke, setState } = launchWithState({
      searchAnswer: searchAnswerOf(q4Hit("wants the activation number")),
      openDocSnapshot: (docId) => (docId === q4.id ? q4OlderSnapshot : undefined),
      openState: (base) => ({ ...base, synced: false }),
    });
    const user = userEvent.setup();
    await openSearchHit(user, "activation");
    const main = await deckOpen("Q4 business review");
    // The older copy has no such text yet: the first slide, for now.
    expect(currentSlideNumber(main)).toBe(1);

    roomCopyArrives(zeke, setState, q4Deck);
    await waitFor(() => expect(railButtons(main)).toHaveLength(2));
    expect(currentSlideNumber(main)).toBe(2);
  }, 20_000);

  it("leaves a person on the slide they moved to before the deck synced", async () => {
    const { zeke, setState } = launchWithState({
      searchAnswer: searchAnswerOf(q4Hit("wants the activation number")),
      openDocSnapshot: (docId) => (docId === q4.id ? q4OlderSnapshot : undefined),
      openState: (base) => ({ ...base, synced: false }),
    });
    const user = userEvent.setup();
    await openSearchHit(user, "activation");
    const main = await deckOpen("Q4 business review");
    await user.click(railButtons(main)[2]!);
    expect(currentSlideNumber(main)).toBe(3);

    roomCopyArrives(zeke, setState, {
      ...q4Deck,
      slides: [...q4Deck.slides, q4Older.slides[2]!],
    });
    expect(railButtons(main)).toHaveLength(3);
    expect(currentSlideNumber(main)).toBe(3);
  }, 20_000);

  it("finds a hit's slide by its text, whatever the spacing and case", () => {
    expect(slideOfSearchExcerpt(q4Deck, "…THE BOARD   wants…")).toBe("slide-numbers");
    expect(slideOfSearchExcerpt(q4Deck, "Welcome")).toBe("slide-intro");
    expect(slideOfSearchExcerpt(q4Deck, "nowhere in it")).toBeUndefined();
  });
});

describe("A Space's New and its empty state (A2, A3)", () => {
  it("offers Slides, and makes Untitled deck and opens it", async () => {
    const zeke = launch();
    const user = userEvent.setup();
    await openDocsPlace(user);
    const home = await openSpace(user, "Q1 planning");
    await user.click(within(home).getByRole("button", { name: "New" }));
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "DocWriting, notes, plans",
      "SlidesA deck to present",
      "SheetNumbers, tables, charts",
      "WhiteboardLoose ideas, sketches",
      "Choose files…",
      "New from template…",
      "Import file…",
      "Move a document here…",
    ]);
    await user.click(screen.getByRole("menuitem", { name: /^Slides/ }));
    await waitFor(() =>
      expect(zeke.docCalls.find((call) => call.name === "createSpaceDoc")?.args).toEqual([
        adaAccount.id,
        engineId,
        q1,
        "slides",
      ]),
    );
    const main = await deckOpen("Untitled deck");
    expect(railButtons(main)).toHaveLength(1);
  }, 20_000);

  it("shows New slides in an empty Space, which makes a deck", async () => {
    const zeke = launch();
    const user = userEvent.setup();
    await openDocsPlace(user);
    const home = await openSpace(user, "Customer research");
    const card = within(home).getByRole("button", { name: /New slides/ });
    expect(card.textContent).toBe("New slidesBuild a deck to present.");
    await user.click(card);
    await waitFor(() =>
      expect(zeke.docCalls.find((call) => call.name === "createSpaceDoc")?.args).toEqual([
        adaAccount.id,
        engineId,
        fresh,
        "slides",
      ]),
    );
    await deckOpen("Untitled deck");
  }, 20_000);
});

describe("A Space deck's header", () => {
  it("renames the deck from its name: Enter saves, Escape puts it back", async () => {
    const zeke = launch();
    const user = userEvent.setup();
    const main = await openQ4(user);
    await user.click(within(main).getByRole("button", { name: "Q4 business review" }));
    const box = within(main).getByRole("textbox", { name: "Deck name" });
    await user.clear(box);
    await user.type(box, "Ignored{Escape}");
    expect(within(main).queryByRole("textbox", { name: "Deck name" })).toBeNull();
    expect(zeke.docCalls.some((call) => call.name === "renameDoc")).toBe(false);

    await user.click(within(main).getByRole("button", { name: "Q4 business review" }));
    const again = within(main).getByRole("textbox", { name: "Deck name" });
    await user.clear(again);
    await user.type(again, "Q4 board review{Enter}");
    await waitFor(() =>
      expect(zeke.docCalls.find((call) => call.name === "renameDoc")?.args).toEqual([
        adaAccount.id,
        engineId,
        q4.id,
        "Q4 board review",
      ]),
    );
    expect(await screen.findByRole("main", { name: "Q4 board review" })).toBeTruthy();
    expect(within(main).getByRole("heading", { name: "Q4 board review" })).toBeTruthy();
  }, 20_000);

  it("saves a name once on Enter, and never on the blur after Escape", async () => {
    const zeke = launch();
    const user = userEvent.setup();
    const main = await openQ4(user);
    const renames = () => zeke.docCalls.filter((call) => call.name === "renameDoc");
    await user.click(within(main).getByRole("button", { name: "Q4 business review" }));
    const box = within(main).getByRole("textbox", { name: "Deck name" });
    fireEvent.change(box, { target: { value: "Ignored" } });
    fireEvent.keyDown(box, { key: "Escape" });
    fireEvent.blur(box);
    expect(within(main).queryByRole("textbox", { name: "Deck name" })).toBeNull();
    expect(renames()).toHaveLength(0);

    await user.click(within(main).getByRole("button", { name: "Q4 business review" }));
    const again = within(main).getByRole("textbox", { name: "Deck name" });
    fireEvent.change(again, { target: { value: "Q4 board review" } });
    fireEvent.keyDown(again, { key: "Enter" });
    fireEvent.blur(again);
    await waitFor(() => expect(renames()).toHaveLength(1));
    expect(renames()[0]?.args[3]).toBe("Q4 board review");
  }, 20_000);

  it("offers no rename to a viewer", async () => {
    launch({ openState: (base) => ({ ...base, role: "view", canEdit: false }) });
    const user = userEvent.setup();
    const main = await openQ4(user);
    expect(within(main).queryByRole("button", { name: "Q4 business review" })).toBeNull();
    expect(within(main).getByRole("heading", { name: "Q4 business review" })).toBeTruthy();
  }, 20_000);

  it("says Saving…, and Offline under the title in place of the last edit, with how many edits wait", async () => {
    const { setState } = launchWithState();
    const user = userEvent.setup();
    const main = await openQ4(user);
    expect(within(main).getByText(/^Q1 planning · Edited/)).toBeTruthy();

    setState((state) => ({ ...state, unsentCount: 1 }));
    expect(within(main).getByText("Saving…")).toBeTruthy();

    setState((state) => ({ ...state, status: "offline", unsentCount: 0 }));
    expect(within(main).getByText(offlineLineOf(0))).toBeTruthy();
    expect(offlineLineOf(0)).toBe("Offline");
    expect(within(main).queryByText(/Edited/)).toBeNull();

    setState((state) => ({ ...state, unsentCount: 1 }));
    expect(within(main).getByText("Offline · 1 edit will save when you reconnect")).toBeTruthy();
    setState((state) => ({ ...state, unsentCount: 3 }));
    expect(within(main).getByText("Offline · 3 edits will save when you reconnect")).toBeTruthy();
    // Said once: neither the save word nor the document's own banners say it again.
    expect(within(main).getAllByText(/Offline/)).toHaveLength(1);
    expect(within(main).queryByText(/You're offline/)).toBeNull();

    // Back online, they send, and the line says the last edit again.
    setState((state) => ({ ...state, status: "live", unsentCount: 0 }));
    expect(within(main).queryByText(/Offline/)).toBeNull();
    expect(within(main).getByText(/^Q1 planning · Edited/)).toBeTruthy();
    expect(within(main).queryByText("Saved")).toBeNull();
  }, 20_000);
});

describe("A Space deck loading (C22, in deck words)", () => {
  it("shows the editor's frame at once while it opens", async () => {
    launch();
    window.zeke.openDoc = () => new Promise(() => undefined);
    const user = userEvent.setup();
    await openDocsPlace(user);
    const home = await openSpace(user, "Q1 planning");
    await user.click(within(home).getByRole("button", { name: /^Q4 business review/ }));
    const main = await screen.findByRole("main", { name: "Q4 business review" });
    expect(within(main).getByRole("heading", { name: "Q4 business review" })).toBeTruthy();
    expect(within(main).getByRole("status", { name: "Opening Q4 business review…" })).toBeTruthy();
  });

  it("opens a cached deck offline without waiting", async () => {
    launch({ openState: (base) => ({ ...base, status: "offline", synced: false }) });
    const user = userEvent.setup();
    const main = await openQ4(user);
    expect(within(main).queryByRole("status", { name: /Opening/ })).toBeNull();
    expect(railButtons(main)).toHaveLength(2);
    expect(screen.queryByText("This deck couldn't be opened")).toBeNull();
  });

  it("says a deck with no copy here could not open, with Try again and back to its Space", async () => {
    const zeke = launch({
      openState: (base) => ({ ...base, status: "offline", synced: false }),
      openDocSnapshot: () => undefined,
    });
    const user = userEvent.setup();
    await openDocsPlace(user);
    let home = await openSpace(user, "Q1 planning");
    await user.click(within(home).getByRole("button", { name: /^Q4 business review/ }));
    const failed = await screen.findByRole("alert");
    expect(within(failed).getByRole("heading").textContent).toBe("This deck couldn't be opened");
    expect(failed.textContent).toContain(
      "Zeke couldn't reach the server and there is no copy on this computer yet.",
    );
    await user.click(within(failed).getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(zeke.docCalls.filter((call) => call.name === "openDoc")).toHaveLength(2),
    );
    await user.click(await screen.findByRole("button", { name: "Back to Q1 planning" }));
    home = await screen.findByRole("main", { name: "Q1 planning" });
    expect(within(home).getByRole("list", { name: "Documents" })).toBeTruthy();
  });

  it("says why a deck could not open when opening answered why", async () => {
    launch({ openDocAnswer: { status: "error", message: "This deck is too large to open." } });
    const user = userEvent.setup();
    await openDocsPlace(user);
    const home = await openSpace(user, "Q1 planning");
    await user.click(within(home).getByRole("button", { name: /^Q4 business review/ }));
    const failed = await screen.findByRole("alert");
    expect(within(failed).getByRole("heading").textContent).toBe("This deck couldn't be opened");
    expect(failed.textContent).toContain("This deck is too large to open.");
    expect(failed.textContent).not.toContain("Zeke couldn't reach the server");
  });

  it("keeps loading while connected until the room's copy arrives, then offers Add slide", async () => {
    const empty = deckToYjsUpdate({ ...q4Deck, slides: [] });
    const { setState } = launchWithState({
      openDocSnapshot: (docId) => (docId === q4.id ? empty : undefined),
      openState: (base) => ({ ...base, status: "live", synced: false }),
    });
    const user = userEvent.setup();
    await openDocsPlace(user);
    const home = await openSpace(user, "Q1 planning");
    await user.click(within(home).getByRole("button", { name: /^Q4 business review/ }));
    const main = await screen.findByRole("main", { name: "Q4 business review" });
    expect(
      await within(main).findByRole("status", { name: "Opening Q4 business review…" }),
    ).toBeTruthy();
    expect(within(main).queryByText("This deck has no slides.")).toBeNull();
    expect(within(main).queryByRole("button", { name: "Add slide" })).toBeNull();

    setState((state) => ({ ...state, synced: true }));
    expect(await within(main).findByRole("button", { name: "Add slide" })).toBeTruthy();
  });
});

describe("A Space deck's states", () => {
  it("lets an editor put a slide back in a deck left with none", async () => {
    const empty = deckToYjsUpdate({ ...q4Deck, slides: [] });
    const zeke = launch({ openDocSnapshot: (docId) => (docId === q4.id ? empty : undefined) });
    const user = userEvent.setup();
    await openDocsPlace(user);
    const home = await openSpace(user, "Q1 planning");
    await user.click(within(home).getByRole("button", { name: /^Q4 business review/ }));
    const main = await screen.findByRole("main", { name: "Q4 business review" });
    expect(await within(main).findByText("This deck has no slides.")).toBeTruthy();
    await user.click(within(main).getByRole("button", { name: "Add slide" }));
    await deckOpen("Q4 business review");
    expect(railButtons(main)).toHaveLength(1);
    const order = sentOver(zeke, empty).getArray<string>(deckRootNames.slideOrder).toArray();
    expect(order).toHaveLength(1);
    expect(order[0]).toMatch(/^slide-[0-9a-f-]{36}$/);
  }, 20_000);

  it("offers no Add slide to a viewer of an emptied deck", async () => {
    const empty = deckToYjsUpdate({ ...q4Deck, slides: [] });
    launch({
      openDocSnapshot: (docId) => (docId === q4.id ? empty : undefined),
      openState: (base) => ({ ...base, role: "view", canEdit: false }),
    });
    const user = userEvent.setup();
    await openDocsPlace(user);
    const home = await openSpace(user, "Q1 planning");
    await user.click(within(home).getByRole("button", { name: /^Q4 business review/ }));
    const main = await screen.findByRole("main", { name: "Q4 business review" });
    expect(await within(main).findByText("This deck has no slides.")).toBeTruthy();
    expect(within(main).queryByRole("button", { name: "Add slide" })).toBeNull();
  });

  it("offers Undo on a deck emptied under the person, which brings back their slide", async () => {
    const zeke = launch();
    const user = userEvent.setup();
    let main = await openQ4(user);
    // The person deletes the first slide while someone else deletes the second.
    fireEvent.keyDown(railButtons(main)[0]!, { key: "Delete" });
    expect(railButtons(main)).toHaveLength(1);
    const room = sentOver(zeke, q4Snapshot);
    writeDeckToYDoc(room, { ...q4Deck, slides: [] });
    act(() =>
      zeke.pushDocSessionEvent({
        kind: "update",
        sessionId: "s-1",
        update: Y.encodeStateAsUpdate(room),
      }),
    );
    expect(await within(main).findByText("This deck has no slides.")).toBeTruthy();
    await user.click(within(main).getByRole("button", { name: "Undo" }));
    main = await deckOpen("Q4 business review");
    expect(railButtons(main)).toHaveLength(1);
    const after = sentOver(zeke, Y.encodeStateAsUpdate(room));
    expect(after.getArray<string>(deckRootNames.slideOrder).toArray()).toEqual(["slide-intro"]);
  }, 20_000);

  it("undoes with ⌘Z on an emptied deck, but not while typing the deck's name", async () => {
    const zeke = launch();
    const user = userEvent.setup();
    const main = await openQ4(user);
    fireEvent.keyDown(railButtons(main)[0]!, { key: "Delete" });
    const room = sentOver(zeke, q4Snapshot);
    writeDeckToYDoc(room, { ...q4Deck, slides: [] });
    act(() =>
      zeke.pushDocSessionEvent({
        kind: "update",
        sessionId: "s-1",
        update: Y.encodeStateAsUpdate(room),
      }),
    );
    expect(await within(main).findByText("This deck has no slides.")).toBeTruthy();
    await user.click(within(main).getByRole("button", { name: "Q4 business review" }));
    const box = within(main).getByRole("textbox", { name: "Deck name" });
    fireEvent.keyDown(box, { key: "z", metaKey: true });
    expect(within(main).getByText("This deck has no slides.")).toBeTruthy();
    fireEvent.keyDown(box, { key: "Escape" });

    fireEvent.keyDown(document.body, { key: "z", metaKey: true });
    await deckOpen("Q4 business review");
    const after = sentOver(zeke, Y.encodeStateAsUpdate(room));
    expect(after.getArray<string>(deckRootNames.slideOrder).toArray()).toEqual(["slide-intro"]);
  }, 20_000);

  it("puts no slide back when the person can no longer edit at the click", async () => {
    const empty = deckToYjsUpdate({ ...q4Deck, slides: [] });
    const zeke = launch({ openDocSnapshot: (docId) => (docId === q4.id ? empty : undefined) });
    const user = userEvent.setup();
    await openDocsPlace(user);
    const home = await openSpace(user, "Q1 planning");
    await user.click(within(home).getByRole("button", { name: /^Q4 business review/ }));
    const main = await screen.findByRole("main", { name: "Q4 business review" });
    const add = await within(main).findByRole("button", { name: "Add slide" });
    // Main says the role is gone; the click comes before the page has heard it.
    act(() => {
      zeke.pushDocSessionEvent({
        kind: "state",
        state: {
          sessionId: "s-1",
          accountId: adaAccount.id,
          workspaceId: engineId,
          docId: q4.id,
          status: "live",
          role: "view",
          canEdit: false,
          unsupportedFormat: false,
          synced: true,
          unsentCount: 0,
          unsentConflict: null,
          hasUnsentRescue: false,
          problem: null,
          sizeLimit: "under",
        },
      });
      fireEvent.click(add);
    });
    expect(zeke.docUpdates).toHaveLength(0);
    expect(within(main).getByText("This deck has no slides.")).toBeTruthy();
  });

  it("opens a deck of a newer format read-only, saying so", async () => {
    const zeke = launch({
      openState: (base) => ({ ...base, canEdit: false, unsupportedFormat: true }),
    });
    const user = userEvent.setup();
    const main = await openQ4(user);
    expect(
      within(main).getByText(
        "This deck uses a newer format than this version of Zeke knows. You can read it; update Zeke to edit it.",
      ),
    ).toBeTruthy();
    expect(within(main).getByText("Read-only")).toBeTruthy();
    expect(within(main).queryByRole("button", { name: /New slide/ })).toBeNull();
    fireEvent.keyDown(within(main).getByRole("region", { name: /slides editor/ }), {
      key: "Enter",
      metaKey: true,
    });
    expect(zeke.docUpdates).toHaveLength(0);
  }, 20_000);

  it("is read-only when only the copy names a newer format", async () => {
    const newer = new Y.Doc();
    Y.applyUpdate(newer, q4Snapshot);
    newer.getMap(deckRootNames.meta).set("formatVersion.2", true);
    launch({
      openDocSnapshot: (docId) => (docId === q4.id ? Y.encodeStateAsUpdate(newer) : undefined),
    });
    const user = userEvent.setup();
    const main = await openQ4(user);
    expect(within(main).getAllByText(/uses a newer format/)).toHaveLength(1);
    expect(within(main).getByText("Read-only")).toBeTruthy();
  }, 20_000);
});

describe("A Space deck's output", () => {
  it("exports the deck as this computer has it, and shows the file", async () => {
    const zeke = launch();
    const user = userEvent.setup();
    const main = await openQ4(user);
    await user.click(within(main).getByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: /PowerPoint/ }));
    await waitFor(() =>
      expect(zeke.docCalls.find((call) => call.name === "exportDeckCopy")).toBeTruthy(),
    );
    const [request] = zeke.docCalls.find((call) => call.name === "exportDeckCopy")?.args ?? [];
    expect(request).toMatchObject({
      accountId: adaAccount.id,
      workspaceId: engineId,
      docId: q4.id,
      title: "Q4 business review",
      format: "pptx",
    });
    expect(request).toMatchObject({
      deck: { slides: [{ id: "slide-intro" }, { id: "slide-numbers" }] },
    });
    expect(await within(main).findByText(/Q4 business review\.pptx/)).toBeTruthy();
    await user.click(within(main).getByRole("button", { name: /Show in Finder/ }));
    await waitFor(() =>
      expect(zeke.docCalls.find((call) => call.name === "showDeckExport")?.args).toEqual([
        "export-pptx",
      ]),
    );
  }, 20_000);

  it("says calmly when an export fails", async () => {
    launch({
      exportDeckCopy: () => ({
        status: "error",
        message: "Zeke couldn't download this deck. Try again.",
      }),
    });
    const user = userEvent.setup();
    const main = await openQ4(user);
    await user.click(within(main).getByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: /PDF/ }));
    expect(
      await within(main).findByText("Zeke couldn't download this deck. Try again."),
    ).toBeTruthy();
  }, 20_000);

  it("presents in presenter view from the deck as this computer has it", async () => {
    const zeke = launch({ presenterViewOffered: true });
    const user = userEvent.setup();
    const main = await openQ4(user);
    // The editor learns there is a second display.
    await act(async () => undefined);
    await act(async () => {
      fireEvent.click(within(main).getByRole("button", { name: "Present" }));
    });
    await waitFor(() => expect(zeke.presenter.started).toHaveLength(1));
    expect(zeke.presenter.started[0]).toMatchObject({ title: "Q4 business review", startIndex: 0 });
    expect(zeke.presenter.started[0]?.deck.slides).toHaveLength(2);
  }, 20_000);

  it("keeps presenter view running when the deck is renamed, and exports under the new name", async () => {
    const zeke = launch({ presenterViewOffered: true });
    const user = userEvent.setup();
    const main = await openQ4(user);
    await act(async () => undefined);
    await act(async () => {
      fireEvent.click(within(main).getByRole("button", { name: "Present" }));
    });
    await waitFor(() => expect(zeke.presenter.started).toHaveLength(1));

    await user.click(within(main).getByRole("button", { name: "Q4 business review" }));
    const box = within(main).getByRole("textbox", { name: "Deck name" });
    await user.clear(box);
    await user.type(box, "Q4 board review{Enter}");
    expect(await within(main).findByRole("heading", { name: "Q4 board review" })).toBeTruthy();
    expect(zeke.presenter.endedIds).toEqual([]);

    await user.click(within(main).getByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: /PDF/ }));
    await waitFor(() =>
      expect(zeke.docCalls.find((call) => call.name === "exportDeckCopy")?.args[0]).toMatchObject({
        title: "Q4 board review",
      }),
    );
  }, 20_000);
});

describe("A Space deck's pictures", () => {
  const place = {
    accountId: adaAccount.id,
    workspaceId: "70000000-0000-4000-8000-000000000001",
    docId: "70000000-0000-4000-8000-000000000002",
  };
  const imageId = "70000000-0000-4000-8000-000000000003";
  const address = docImageUrl({ ...place, imageId });

  it("draws the doc's images by address, and nothing but them or a picture's own bytes", () => {
    expect(isSafeSlideImageUrl(address)).toBe(true);
    expect(isSafeSlideImageUrl("data:image/png;base64,iVBORw0KGgo=")).toBe(true);
    for (const unsafe of [
      "https://example.com/a.png",
      "http://example.com/a.png",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "data:image/svg+xml;base64,PHN2Zz4=",
      `${address}?x=1`,
      `${address}#x`,
      "zeke-file://doc-image/a/not-a-uuid/b/c",
      "zeke-file://message-file/a/b/c",
      undefined,
    ]) {
      expect(isSafeSlideImageUrl(unsafe)).toBe(false);
    }
  });

  it("shows a deck image on the slide at its doc image address", async () => {
    const pictured: StudioSlidesDeck = {
      ...q4Deck,
      slides: [
        {
          id: "slide-picture",
          elements: [newStudioSlideImage("el-picture", imageId, { width: 400, height: 300 })],
        },
      ],
    };
    const { StudioSlideCanvas } =
      await import("../src/renderer/components/studio/studio-slide-canvas.tsx");
    const { container } = render(
      <StudioSlideCanvas
        slide={pictured.slides[0]!}
        theme={pictured.theme}
        charts={[]}
        resolvedAssets={{ [imageId]: { dataUrl: address, mimeType: "" } }}
      />,
    );
    expect(container.querySelector("image")?.getAttribute("href")).toBe(address);
    cleanup();
    const unsafe = render(
      <StudioSlideCanvas
        slide={pictured.slides[0]!}
        theme={pictured.theme}
        charts={[]}
        resolvedAssets={{ [imageId]: { dataUrl: "https://example.com/a.png", mimeType: "" } }}
      />,
    );
    expect(unsafe.container.querySelector("image")).toBeNull();
    expect(unsafe.container.textContent).toContain("Image unavailable");
  });

  it("gives presenter view the doc's own images as data URLs from main, and keeps picture bytes", async () => {
    const readDeckPictures = vi.fn<DeckZekeApi["readDeckPictures"]>(async () => ({
      [imageId]: { dataUrl: "data:image/png;base64,iVBORw0KGgo=", mimeType: "image/png" },
    }));
    const other = docImageUrl({ ...place, docId: "70000000-0000-4000-8000-000000000009", imageId });
    const shown = await presentableDeckAssets({ readDeckPictures }, place, {
      [imageId]: { dataUrl: address, mimeType: "" },
      "added-now": { dataUrl: "data:image/jpeg;base64,/9j/", mimeType: "image/jpeg" },
      "another-doc": { dataUrl: other, mimeType: "" },
      "a-site": { dataUrl: "https://example.com/a.png", mimeType: "" },
    });
    expect(readDeckPictures).toHaveBeenCalledWith({ ...place, imageIds: [imageId] });
    expect(Object.keys(shown).toSorted()).toEqual(["added-now", imageId].toSorted());
    expect(shown[imageId]?.dataUrl).toBe("data:image/png;base64,iVBORw0KGgo=");
  });
});
