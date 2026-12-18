// @vitest-environment jsdom
import { deckToYjsUpdate, writeDeckToYDoc } from "@zeke/doc-format/deckEditing";
import { docPresenceColorOf } from "@zeke/shared/docPresence";
import type { DocSlidesCursor } from "@zeke/shared/docSyncProtocol";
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
import * as Y from "yjs";
import type { DocLocalPlace, DocSessionState } from "../src/docsIpc.ts";
import { App } from "../src/renderer/App.tsx";
import { maxPresenceFaces } from "../src/renderer/components/doc-presence.tsx";
import { SlideThumbPresence } from "../src/renderer/components/studio/studio-slides-presence.tsx";
import { slidesCursorSendMs } from "../src/renderer/lib/deckPresence.ts";
import {
  channelsView,
  docsNav,
  engineDocs,
  installEditorShims,
  oneAccount,
  openDocsPlace,
  workspacesAs,
} from "./docsFixtures.tsx";
import { fakeDoc } from "./fakeDocs.ts";
import { adaSpaces, fakeSpaceDetails, fakeSpaceSummary } from "./fakeSpaces.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";

/**
 * People in a Space deck (#450, board B13): who else is here in the
 * header, a face that goes to its person's slide, dots on the thumbnails
 * of the slides people are on, their selections as frames in their
 * colour with their names, and their carets where they type; this
 * window's place sent as it moves (a viewer's held back in main), faces faded while
 * offline (C19), and the slide shown held by its id while others add,
 * delete and move slides.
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
  window.localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const q1 = "60000000-0000-4000-8000-000000000001";
const sessionId = "s-1";

const textBox = (id: string, text: string, y = 60) => ({
  ...newStudioSlideTextBox(id),
  y,
  paragraphs: [{ runs: [{ text }] }],
});

const intro = {
  id: "slide-intro",
  title: "Welcome",
  elements: [textBox("el-intro", "Welcome all")],
};
const revenue = {
  id: "slide-revenue",
  title: "Revenue",
  elements: [
    textBox("el-title", "Revenue grew 18% in Q4"),
    textBox("el-side", "net revenue retention, up from 104%", 300),
  ],
};
const close = { id: "slide-close", title: "Thanks", elements: [textBox("el-close", "Thank you")] };

const q4Deck: StudioSlidesDeck = {
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [intro, revenue, close],
};
const q4Snapshot = deckToYjsUpdate(q4Deck);

const launch = (role: "view" | "comment" | "edit" = "edit") => {
  const q4 = fakeDoc("d-q4", "Q4 business review", {
    kind: "slides",
    spaceId: q1,
    isShared: true,
    role,
  });
  let opened: DocSessionState | null = null;
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(),
    docs: engineDocs([q4]),
    spaces: adaSpaces([fakeSpaceSummary(q1, "Q1 planning", { memberCount: 3 })]),
    spaceHomes: { [q1]: fakeSpaceDetails(q1, "Q1 planning", { createdBy: adaAccount.id }) },
    openDocSnapshot: (docId) => (docId === q4.id ? q4Snapshot : undefined),
    openState: (base) => {
      opened = base;
      return base;
    },
  });
  render(<App />);
  const setState = (change: (state: DocSessionState) => DocSessionState) => {
    if (opened === null) throw new Error("The deck is not open");
    const next = change(opened);
    opened = next;
    act(() => zeke.pushDocSessionEvent({ kind: "state", state: next }));
  };
  // The room's copy, which others change; each change reaches the window as an update.
  const room = new Y.Doc();
  Y.applyUpdate(room, q4Snapshot);
  const othersChange = (slides: StudioSlidesDeck["slides"]) => {
    writeDeckToYDoc(room, { ...q4Deck, slides });
    act(() =>
      zeke.pushDocSessionEvent({ kind: "update", sessionId, update: Y.encodeStateAsUpdate(room) }),
    );
  };
  return { zeke, setState, othersChange };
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

const rail = (main: HTMLElement) => within(main).getByRole("navigation", { name: "Slides" });
const railButtons = (main: HTMLElement) =>
  within(rail(main)).getAllByRole("button", { name: /^Slide \d+:/ });
const currentSlide = (main: HTMLElement) =>
  railButtons(main)
    .find((button) => button.getAttribute("aria-current") === "true")
    ?.getAttribute("aria-label");
const stage = () => screen.getByTestId("slides-stage");

const people = [
  { userId: adaAccount.id, name: "Ada Lovelace" },
  { userId: "u-priya", name: "Priya Raman" },
  { userId: "u-jonah", name: "Jonah Okafor" },
];

const placeOf = (zeke: ReturnType<typeof launch>["zeke"]) => {
  const place: DocLocalPlace | undefined = zeke.docCursors.at(-1)?.place;
  return place?.kind === "slides" ? place.slides : place;
};

const others = (zeke: ReturnType<typeof launch>["zeke"]) => {
  const cursor = (connectionId: string, userId: string, name: string, slides?: DocSlidesCursor) =>
    zeke.pushDocSessionEvent({
      kind: "cursor",
      sessionId,
      cursor: {
        connectionId,
        userId,
        name,
        anchor: null,
        head: null,
        ...(slides === undefined ? {} : { slides }),
      },
    });
  const here = (cursorConnections: ReadonlyArray<string>) =>
    zeke.pushDocSessionEvent({ kind: "presence", sessionId, people, cursorConnections });
  const arrive = () =>
    act(() => {
      here(["c-priya", "c-jonah"]);
      cursor("c-priya", "u-priya", "Priya Raman", {
        slideId: "slide-revenue",
        objectIds: ["el-title"],
        text: null,
      });
      cursor("c-jonah", "u-jonah", "Jonah Okafor", {
        slideId: "slide-revenue",
        objectIds: ["el-side"],
        text: { objectId: "el-side", anchor: 22, head: 22 },
      });
    });
  return { cursor, here, arrive };
};

const rgbOf = (hex: string) => {
  const value = Number.parseInt(hex.slice(1), 16);
  return `rgb(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255})`;
};

describe("Others in a Space deck (B13)", () => {
  it("shows their faces, the slides they are on, their frames, names and carets, and goes to their slide", async () => {
    const { zeke } = launch();
    const { user, main } = await openQ4();
    const { cursor, here, arrive } = others(zeke);
    arrive();

    // The header's faces: everyone but Ada, each going to their slide.
    const faces = within(main).getByRole("list", { name: "Priya Raman and Jonah Okafor are here" });
    expect(faces.textContent).toBe("PJ");
    expect(faces.hasAttribute("data-faded")).toBe(false);

    // Dots on the revenue slide's thumbnail; none on the others.
    expect(
      within(rail(main)).getByRole("img", {
        name: "Priya Raman and Jonah Okafor are on this slide",
      }),
    ).toBeTruthy();
    expect(within(rail(main)).getAllByRole("img")).toHaveLength(1);

    // Ada is on the first slide: nobody else's marks on it.
    expect(currentSlide(main)).toBe("Slide 1: Welcome");
    expect(screen.queryByTestId("slides-presence-frame")).toBeNull();

    await user.click(within(faces).getByRole("button", { name: "Go to Priya Raman's slide" }));
    expect(currentSlide(main)).toBe("Slide 2: Revenue");

    // Priya's selection: a 2 px frame in her colour, her name above it.
    const frame = screen.getByTestId("slides-presence-frame");
    expect(frame.style.border).toBe(`2px solid ${rgbOf(docPresenceColorOf("u-priya").strong)}`);
    expect(within(frame).getByTestId("slides-presence-tag").textContent).toBe("Priya Raman");
    // Jonah types in the side text: his caret in his colour, his name on it.
    const typing = screen.getByTestId("slides-presence-typing");
    const caret = within(typing).getByTestId("slides-presence-caret");
    expect(caret.style.backgroundColor).toBe(rgbOf(docPresenceColorOf("u-jonah").strong));
    expect(within(typing).getByTestId("slides-presence-tag").textContent).toBe("Jonah Okafor");
    expect(within(typing).queryByTestId("slides-presence-range")).toBeNull();

    // Jonah selects a word: it is marked in his colour.
    act(() =>
      cursor("c-jonah", "u-jonah", "Jonah Okafor", {
        slideId: "slide-revenue",
        objectIds: ["el-side"],
        text: { objectId: "el-side", anchor: 22, head: 35 },
      }),
    );
    expect(screen.getAllByTestId("slides-presence-range").length).toBeGreaterThan(0);

    // Ada's own place goes to the others: the slide she went to.
    await waitFor(() =>
      expect(placeOf(zeke)).toEqual({ slideId: "slide-revenue", objectIds: [], text: null }),
    );

    // Jonah leaves the deck; Priya's connection leaves the room's list.
    act(() => {
      cursor("c-jonah", "u-jonah", "Jonah Okafor");
      here(["c-jonah"]);
    });
    expect(screen.queryByTestId("slides-presence-typing")).toBeNull();
    expect(screen.queryByTestId("slides-presence-frame")).toBeNull();
    expect(within(rail(main)).queryByRole("img")).toBeNull();
  }, 20_000);

  it("sends what Ada selects, and her caret while she types", async () => {
    const { zeke } = launch();
    const { main } = await openQ4();
    await waitFor(() =>
      expect(placeOf(zeke)).toEqual({ slideId: "slide-intro", objectIds: [], text: null }),
    );
    stage().focus();
    fireEvent.keyDown(stage(), { key: "Tab" });
    await waitFor(() =>
      expect(placeOf(zeke)).toEqual({
        slideId: "slide-intro",
        objectIds: ["el-intro"],
        text: null,
      }),
    );
    fireEvent.keyDown(stage(), { key: "Enter" });
    await within(main).findByRole("textbox", { name: "Text box" });
    // The caret starts at the end of "Welcome all".
    await waitFor(() =>
      expect(placeOf(zeke)).toEqual({
        slideId: "slide-intro",
        objectIds: ["el-intro"],
        text: { objectId: "el-intro", anchor: 11, head: 11 },
      }),
    );
  }, 20_000);

  it("sends nothing more as the others move: no place cleared and sent again", async () => {
    const { zeke } = launch();
    await openQ4();
    await waitFor(() =>
      expect(placeOf(zeke)).toEqual({ slideId: "slide-intro", objectIds: [], text: null }),
    );
    vi.useFakeTimers();
    // Past the sender's wait, so a cleared place would go at once.
    act(() => {
      vi.advanceTimersByTime(slidesCursorSendMs);
    });
    const sent = zeke.docCursors.length;
    const { cursor, arrive } = others(zeke);
    arrive();
    act(() =>
      cursor("c-priya", "u-priya", "Priya Raman", {
        slideId: "slide-close",
        objectIds: [],
        text: null,
      }),
    );
    act(() => {
      vi.advanceTimersByTime(slidesCursorSendMs);
    });
    expect(zeke.docCursors.slice(sent)).toEqual([]);
  }, 20_000);

  it("fades the faces while offline, when who is here is unknown (C19)", async () => {
    const { zeke, setState } = launch();
    const { main } = await openQ4();
    others(zeke).arrive();
    setState((state) => ({ ...state, status: "offline" }));
    const faces = within(main).getByRole("list", { name: "Priya Raman and Jonah Okafor are here" });
    expect(faces.hasAttribute("data-faded")).toBe(true);
    expect(within(faces).queryByRole("button")).toBeNull();
    setState((state) => ({ ...state, status: "live" }));
    expect(within(main).queryByRole("list", { name: /are here$/ })).toBeNull();
  }, 20_000);
});

describe("A viewer in a Space deck", () => {
  it("sees the others, and tells main only the slide shown, never a selection or caret", async () => {
    const { zeke } = launch("view");
    const { main } = await openQ4();
    vi.useFakeTimers();
    others(zeke).arrive();
    expect(
      within(rail(main)).getByRole("img", {
        name: "Priya Raman and Jonah Okafor are on this slide",
      }),
    ).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(slidesCursorSendMs);
    });
    // Main's session keeps a viewer's place from the room (docSession.test.ts),
    // and sends the latest once a role allows it.
    expect(zeke.docCursors.length).toBeGreaterThan(0);
    for (const { place } of zeke.docCursors) {
      expect(place).toEqual({
        kind: "slides",
        slides: { slideId: "slide-intro", objectIds: [], text: null },
      });
    }
  }, 20_000);
});

describe("The slide shown, while others change the slides", () => {
  it("stays on its slide, selection and typing when others add, move and delete slides", async () => {
    const { othersChange } = launch();
    const { user, main } = await openQ4();
    await user.click(railButtons(main)[1]!);
    expect(currentSlide(main)).toBe("Slide 2: Revenue");
    stage().focus();
    fireEvent.keyDown(stage(), { key: "Tab" });
    expect(screen.getByTestId("slides-selection-frame")).toBeTruthy();

    // A slide added before it: still Revenue, still selected.
    const added = { id: "slide-agenda", title: "Agenda", elements: [] };
    othersChange([added, intro, revenue, close]);
    expect(currentSlide(main)).toBe("Slide 3: Revenue");
    expect(screen.getByTestId("slides-selection-frame")).toBeTruthy();

    // Typing in the box goes on while slides move round it.
    fireEvent.keyDown(stage(), { key: "Enter" });
    await within(main).findByRole("textbox", { name: "Text box" });
    othersChange([revenue, added, intro, close]);
    expect(currentSlide(main)).toBe("Slide 1: Revenue");
    expect(within(main).getByRole("textbox", { name: "Text box" })).toBeTruthy();

    // A slide deleted before it, then one after: still Revenue, still typing.
    othersChange([added, revenue, close]);
    expect(currentSlide(main)).toBe("Slide 2: Revenue");
    othersChange([added, revenue]);
    expect(currentSlide(main)).toBe("Slide 2: Revenue");
    expect(within(main).getByRole("textbox", { name: "Text box" })).toBeTruthy();

    // Revenue itself deleted: the nearest slide left, nothing selected.
    othersChange([added, intro, close]);
    expect(currentSlide(main)).toBe("Slide 2: Welcome");
    expect(within(main).queryByRole("textbox", { name: "Text box" })).toBeNull();
    expect(screen.queryByTestId("slides-selection-frame")).toBeNull();
  }, 20_000);
});

describe("Dots on a slide's thumbnail", () => {
  const onSlide = Array.from({ length: maxPresenceFaces + 1 }, (_, index) => ({
    userId: `u-${index}`,
    name: `Person ${index}`,
    color: docPresenceColorOf(`u-${index}`),
  }));

  it.each([
    { compact: false, right: "right-1" },
    { compact: true, right: "right-1.5" },
  ])(
    "hold by the thumbnail's right edge and grow left (compact: $compact)",
    ({ compact, right }) => {
      render(<SlideThumbPresence people={onSlide} compact={compact} />);
      const group = screen.getByRole("img");
      expect(group.className).toContain(right);
      expect(group.className).not.toMatch(/\bleft-/);
      expect(group.children).toHaveLength(maxPresenceFaces);
    },
  );
});
