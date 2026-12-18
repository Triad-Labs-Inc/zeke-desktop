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
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocEncoded, DocSessionState } from "../src/docsIpc.ts";
import { App } from "../src/renderer/App.tsx";
import {
  channelsView,
  docsNav,
  engineDocs,
  installEditorShims,
  oneAccount,
  openDocsSidebar,
  workspacesAs,
} from "./docsFixtures.tsx";
import { fakeDoc, fakeVersion } from "./fakeDocs.ts";
import { adaSpaces, fakeSpaceDetails, fakeSpaceSummary } from "./fakeSpaces.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";
import { stubWindowWidth } from "./windowWidth.ts";

/**
 * A Space deck's header in a narrow window (#455, board F31a): under
 * 1,180 px History moves into ⋯, the faces fold to the first and +N,
 * and Present shows its icon alone; under 760 px an editor's deck is
 * read-only and asks for a wider window, while a viewer keeps their line.
 * A viewer's or commenter's Take a private copy, in Share's place, says
 * "Private copy" there, keeping its full name, and ⋯ offers it too.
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
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const q1 = "60000000-0000-4000-8000-000000000001";
const deckId = "d-q4";
const sessionId = "s-1";

const q4Deck: StudioSlidesDeck = {
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [
    {
      id: "slide-intro",
      title: "Welcome",
      elements: [
        { ...newStudioSlideTextBox("el-intro"), paragraphs: [{ runs: [{ text: "Hi" }] }] },
      ],
    },
    { id: "slide-revenue", title: "Revenue", elements: [] },
  ],
};
const q4Snapshot = deckToYjsUpdate(q4Deck);
const version = fakeVersion(
  "50000000-0000-4000-8000-000000000001",
  deckId,
  1,
  btoa(String.fromCharCode(...q4Snapshot)),
  { title: "Q4 business review", createdAt: "2026-12-10T08:15:00.000Z" },
);

const launch = (role: DocEncoded["role"] = "edit", snapshot: Uint8Array = q4Snapshot) => {
  const q4 = fakeDoc(deckId, "Q4 business review", {
    kind: "slides",
    spaceId: q1,
    isShared: true,
    role,
  });
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(),
    docs: engineDocs([q4]),
    spaces: adaSpaces([fakeSpaceSummary(q1, "Q1 planning", { role, memberCount: 3 })]),
    spaceHomes: { [q1]: fakeSpaceDetails(q1, "Q1 planning", { role }) },
    openDocSnapshot: (id) => (id === deckId ? snapshot : undefined),
    openState: (base: DocSessionState) => ({ ...base, synced: true }),
    versions: [version],
  });
  render(<App />);
  return { zeke };
};

const openQ4 = async () => {
  const user = userEvent.setup();
  await openDocsSidebar(user);
  const spaces = within(docsNav()).getByRole("list", { name: "Spaces" });
  await user.click(within(spaces).getByRole("button", { name: /^Q1 planning/ }));
  const home = await screen.findByRole("main", { name: "Q1 planning" });
  await user.click(within(home).getByRole("button", { name: /Q4 business review/ }));
  const main = await screen.findByRole("main", { name: "Q4 business review" });
  await within(main).findByRole("region", { name: "Q4 business review slides editor" });
  return { user, main };
};

const header = (main: HTMLElement) => {
  const found = main.querySelector("header");
  if (found === null) throw new Error("No header");
  return found;
};

const othersArrive = (zeke: ReturnType<typeof launch>["zeke"]) =>
  act(() => {
    zeke.pushDocSessionEvent({
      kind: "presence",
      sessionId,
      people: [
        { userId: adaAccount.id, name: "Ada Lovelace" },
        { userId: "u-priya", name: "Priya Raman" },
        { userId: "u-jonah", name: "Jonah Okafor" },
      ],
      cursorConnections: ["c-priya", "c-jonah"],
    });
    for (const [connectionId, userId, name] of [
      ["c-priya", "u-priya", "Priya Raman"],
      ["c-jonah", "u-jonah", "Jonah Okafor"],
    ] as const) {
      zeke.pushDocSessionEvent({
        kind: "cursor",
        sessionId,
        cursor: {
          connectionId,
          userId,
          name,
          anchor: null,
          head: null,
          slides: { slideId: "slide-revenue", objectIds: [], text: null },
        },
      });
    }
  });

describe("A Space deck in a 900 px window", () => {
  it("moves History into ⋯, folds the faces to the first and +N, and shows Present's icon alone", async () => {
    stubWindowWidth(900);
    const { zeke } = launch();
    const { user, main } = await openQ4();
    othersArrive(zeke);

    const faces = within(header(main)).getByRole("list", {
      name: "Priya Raman and Jonah Okafor are here",
    });
    expect(faces.getAttribute("data-testid")).toBe("presence-collapsed");
    expect(within(faces).getAllByRole("button")).toHaveLength(1);
    expect(faces.textContent).toContain("+1");
    await user.click(within(faces).getByRole("button", { name: "Go to Priya Raman's slide" }));
    expect(
      within(main).getByRole("button", { name: "Slide 2: Revenue" }).getAttribute("aria-current"),
    ).toBe("true");

    const present = within(header(main)).getByRole("button", { name: "Present" });
    expect(within(present).getByText("Present").className).toContain("sr-only");

    expect(within(header(main)).queryByRole("button", { name: "History" })).toBeNull();
    await user.click(within(header(main)).getByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "History" }));
    expect(await screen.findByRole("complementary", { name: "History" })).toBeTruthy();
  }, 20_000);

  it("shows the Docs sidebar toggle in the header, which opens the sidebar over the deck", async () => {
    stubWindowWidth(900);
    launch();
    const { user, main } = await openQ4();
    const toggle = within(header(main)).getByRole("button", { name: "Show Docs sidebar" });
    expect(screen.queryByRole("navigation", { name: "Docs" })).toBeNull();
    await user.click(toggle);
    expect(await screen.findByTestId("docs-sidebar-backdrop")).toBeTruthy();
    expect(docsNav()).toBeTruthy();
    expect(toggle.getAttribute("aria-label")).toBe("Hide Docs sidebar");
  }, 20_000);

  it("keeps History in the header and every face in a wide window", async () => {
    stubWindowWidth(1_400);
    const { zeke } = launch();
    const { user, main } = await openQ4();
    othersArrive(zeke);
    const faces = within(header(main)).getByRole("list", {
      name: "Priya Raman and Jonah Okafor are here",
    });
    expect(within(faces).getAllByRole("button")).toHaveLength(2);
    const present = within(header(main)).getByRole("button", { name: "Present" });
    expect(within(present).getByText("Present").className).not.toContain("sr-only");
    expect(within(header(main)).getByRole("button", { name: "History" })).toBeTruthy();
    await user.click(within(header(main)).getByRole("button", { name: "More" }));
    await screen.findByRole("menuitem", { name: /PDF/ });
    expect(screen.queryByRole("menuitem", { name: "History" })).toBeNull();
  }, 20_000);
});

describe("A Space deck in a window under 760 px", () => {
  it("is read-only for an editor and asks for a wider window", async () => {
    stubWindowWidth(740);
    launch("edit");
    const { main } = await openQ4();
    const bar = within(main).getByTestId("slides-narrow-bar");
    expect(bar.textContent).toContain("Widen the window to edit this deck.");
    expect(within(main).queryByRole("toolbar", { name: "Edit" })).toBeNull();
    expect(within(main).queryByRole("tablist", { name: "Format panel" })).toBeNull();
  }, 20_000);

  it("offers an editor no Add slide on an emptied deck and asks for a wider window", async () => {
    stubWindowWidth(740);
    launch("edit", deckToYjsUpdate({ ...q4Deck, slides: [] }));
    const user = userEvent.setup();
    await openDocsSidebar(user);
    const spaces = within(docsNav()).getByRole("list", { name: "Spaces" });
    await user.click(within(spaces).getByRole("button", { name: /^Q1 planning/ }));
    const home = await screen.findByRole("main", { name: "Q1 planning" });
    await user.click(within(home).getByRole("button", { name: /Q4 business review/ }));
    const main = await screen.findByRole("main", { name: "Q4 business review" });
    expect(await within(main).findByText("This deck has no slides.")).toBeTruthy();
    expect(within(main).getByText("Widen the window to edit this deck.")).toBeTruthy();
    expect(within(main).queryByRole("button", { name: "Add slide" })).toBeNull();
    expect(within(main).queryByRole("button", { name: "Undo" })).toBeNull();
  }, 20_000);

  it("keeps a viewer's own line", async () => {
    stubWindowWidth(740);
    launch("view");
    const { main } = await openQ4();
    expect(within(main).getByTestId("slides-role-bar").textContent).toContain("View only");
    expect(within(main).queryByTestId("slides-narrow-bar")).toBeNull();
  }, 20_000);
});

describe("Take a private copy in a narrow window", () => {
  it.each([
    [900, "view"],
    [740, "view"],
    [900, "comment"],
    [740, "comment"],
  ] as const)(
    "at %i px shortens the %s role's header button, keeps its name, and ⋯ offers it too",
    async (width, role) => {
      stubWindowWidth(width);
      launch(role);
      const { user, main } = await openQ4();
      const bar = within(header(main));
      expect(bar.queryByRole("button", { name: "Share" })).toBeNull();
      const copy = bar.getByRole("button", { name: "Take a private copy" });
      expect(copy.textContent).toBe("Private copy");
      expect(copy.className).toContain("shrink-0");
      expect(copy.hasAttribute("disabled")).toBe(false);
      await user.click(copy);
      const dialog = await screen.findByRole("dialog", { name: "Take a private copy" });
      await user.click(within(dialog).getByRole("button", { name: "Cancel" }));

      await user.click(bar.getByRole("button", { name: "More" }));
      const item = await screen.findByRole("menuitem", { name: "Take a private copy to Studio" });
      expect(item.getAttribute("aria-disabled")).not.toBe("true");
      await user.click(item);
      expect(await screen.findByRole("dialog", { name: "Take a private copy" })).toBeTruthy();
    },
    20_000,
  );

  it("keeps its full words in a wide window", async () => {
    stubWindowWidth(1_400);
    launch("view");
    const { main } = await openQ4();
    const copy = within(header(main)).getByRole("button", { name: "Take a private copy" });
    expect(copy.textContent).toBe("Take a private copy");
    expect(copy.hasAttribute("aria-label")).toBe(false);
  }, 20_000);
});
