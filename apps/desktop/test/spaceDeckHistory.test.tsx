// @vitest-environment jsdom
import { deckToYjsUpdate } from "@zeke/doc-format/deckEditing";
import { docImageUrl } from "@zeke/shared/docImageRules";
import {
  defaultStudioSlideTheme,
  type StudioSlidesDeck,
  studioSlideHeight,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { newStudioSlideImage, newStudioSlideTextBox } from "@zeke/shared/studioSlidesObjects";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import * as Y from "yjs";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocEncoded, DocSessionState } from "../src/docsIpc.ts";
import { App } from "../src/renderer/App.tsx";
import { DeckVersionPreview } from "../src/renderer/components/deck-version-preview.tsx";
import {
  channelsView,
  docsNav,
  engineDocs,
  installEditorShims,
  oneAccount,
  openDocsPlace,
  workspacesAs,
} from "./docsFixtures.tsx";
import { fakeDoc, fakeVersion } from "./fakeDocs.ts";
import { adaSpaces, fakeSpaceDetails, fakeSpaceSummary } from "./fakeSpaces.ts";
import { installDialogShims, stubZeke } from "./fakeZeke.tsx";

/**
 * A Space deck's History (B15): editors only, the versions newest first
 * with B15's footnote in the Format panel's place, one previewed
 * read-only in the slides' place (its toolbar dimmed, zoom still there,
 * its pictures at the deck's image addresses), Back to current or Escape
 * to return, and Open as a new deck; a role lowered closes it at once.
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
  vi.restoreAllMocks();
});

const q1 = "60000000-0000-4000-8000-000000000001";
const deckId = "d-q4";
const pictureId = "70000000-0000-4000-8000-000000000003";

const textBox = (id: string, text: string) => ({
  ...newStudioSlideTextBox(id),
  paragraphs: [{ runs: [{ text }] }],
});

const deckOf = (slides: StudioSlidesDeck["slides"]): StudioSlidesDeck => ({
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides,
});

const liveSnapshot = deckToYjsUpdate(
  deckOf([{ id: "slide-live", title: "Live", elements: [textBox("el-live", "Live plan")] }]),
);
const base64Of = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const older = fakeVersion(
  "50000000-0000-4000-8000-000000000001",
  deckId,
  1,
  base64Of(
    deckToYjsUpdate(
      deckOf([
        {
          id: "slide-kept",
          title: "Kept",
          elements: [
            textBox("el-kept", "Kept plan"),
            newStudioSlideImage("el-picture", pictureId, { width: 400, height: 300 }),
          ],
        },
      ]),
    ),
  ),
  { title: "Q4 business review", createdAt: "2026-12-10T08:15:00.000Z" },
);
const newer = fakeVersion(
  "50000000-0000-4000-8000-000000000002",
  deckId,
  2,
  base64Of(deckToYjsUpdate(deckOf([]))),
  { title: "Q4 business review", createdAt: "2026-12-11T08:15:00.000Z" },
);

type Role = DocEncoded["role"];

const launch = (role: Role = "edit") => {
  const q4 = fakeDoc(deckId, "Q4 business review", {
    kind: "slides",
    spaceId: q1,
    isShared: true,
    role,
  });
  let state: DocSessionState | null = null;
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(),
    docs: engineDocs([q4]),
    spaces: adaSpaces([fakeSpaceSummary(q1, "Q1 planning", { role, memberCount: 2 })]),
    spaceHomes: { [q1]: fakeSpaceDetails(q1, "Q1 planning", { role }) },
    openDocSnapshot: (id) =>
      id === deckId || id.startsWith("d-version-copy-") ? liveSnapshot : undefined,
    openState: (base) => {
      state = { ...base, synced: true };
      return state;
    },
    versions: [newer, older],
  });
  render(<App />);
  const setState = (change: Partial<DocSessionState>) => {
    if (state === null) throw new Error("The deck is not open");
    const next: DocSessionState = { ...state, ...change };
    state = next;
    act(() => zeke.pushDocSessionEvent({ kind: "state", state: next }));
  };
  return { zeke, setState };
};

const openQ4 = async () => {
  const user = userEvent.setup();
  await openDocsPlace(user);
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
const historyButton = (main: HTMLElement) =>
  within(header(main)).queryByRole("button", { name: "History" });
const formatPanel = (main: HTMLElement) =>
  within(main).queryByRole("tablist", { name: "Format panel" });

const openHistory = async (user: ReturnType<typeof userEvent.setup>, main: HTMLElement) => {
  const button = historyButton(main);
  if (button === null) throw new Error("No History button");
  await user.click(button);
  const panel = await screen.findByRole("complementary", { name: "History" });
  await within(panel).findByRole("list", { name: "Versions" });
  return panel;
};

const footnote =
  "A version is never written over the deck. To bring back something that was removed, open an earlier version as a new deck, copy it from there and paste it into this deck.";

describe("A Space deck's History (B15)", () => {
  it.each([
    ["commenter", "comment"],
    ["viewer", "view"],
  ] as const)(
    "is never offered to a %s",
    async (_person, role) => {
      const { zeke } = launch(role);
      const { main } = await openQ4();
      expect(historyButton(main)).toBeNull();
      expect(zeke.docCalls.some((call) => call.name === "listDocVersions")).toBe(false);
    },
    20_000,
  );

  it("lists the versions newest first with B15's footnote, in the Format panel's place", async () => {
    launch();
    const { user, main } = await openQ4();
    expect(formatPanel(main)).toBeTruthy();
    const panel = await openHistory(user, main);
    expect(historyButton(main)?.getAttribute("aria-pressed")).toBe("true");
    const versions = within(within(panel).getByRole("list", { name: "Versions" }))
      .getAllByRole("button")
      .map((button) => button.textContent);
    expect(versions).toHaveLength(2);
    expect(versions[0]).toContain("Version 2");
    expect(versions[1]).toContain("Version 1");
    expect(within(panel).getByText(footnote)).toBeTruthy();
    expect(formatPanel(main)).toBeNull();

    await user.click(within(panel).getByRole("button", { name: "Close history" }));
    expect(screen.queryByRole("complementary", { name: "History" })).toBeNull();
    expect(formatPanel(main)).toBeTruthy();
  }, 20_000);

  it("previews a version read-only in the slides' place, and goes back with Back to current or Escape", async () => {
    const { zeke } = launch();
    const { user, main } = await openQ4();
    const panel = await openHistory(user, main);
    await user.click(within(panel).getByRole("button", { name: /Version 1/ }));

    const strip = await within(main).findByRole("region", { name: "Older version" });
    expect(within(strip).getByText(/^Viewing version from /)).toBeTruthy();
    expect(within(strip).getByRole("button", { name: "Back to current" })).toBeTruthy();
    expect(within(strip).getByRole("button", { name: "Open as a new deck" })).toBeTruthy();
    const version = await within(main).findByRole("region", {
      name: "Version of Q4 business review",
    });
    expect(within(version).getAllByText("Kept plan").length).toBeGreaterThan(0);
    // The live deck's slides are hidden, kept as they were under the preview.
    const live = within(main).getAllByText("Live plan");
    expect(live.every((element) => element.closest("[hidden]") !== null)).toBe(true);
    // The toolbar is dimmed and out of reach, but its zoom still works; no Format panel.
    const dimmed = within(version).getByTestId("slides-toolbar-dimmed");
    expect(dimmed.hasAttribute("inert")).toBe(true);
    expect(within(version).queryByRole("tablist", { name: "Format panel" })).toBeNull();
    await user.click(within(version).getByRole("button", { name: "Zoom, Fit" }));
    await user.click(await screen.findByRole("menuitem", { name: "100%" }));
    expect(within(version).getByRole("button", { name: "Zoom, 100%" })).toBeTruthy();
    // Nothing reaches the live deck.
    expect(zeke.docUpdates).toHaveLength(0);

    await user.click(within(strip).getByRole("button", { name: "Back to current" }));
    expect(within(main).queryByRole("region", { name: "Older version" })).toBeNull();
    expect(within(main).getAllByText("Live plan").length).toBeGreaterThan(0);

    await user.click(within(panel).getByRole("button", { name: /Version 1/ }));
    await within(main).findByRole("region", { name: "Version of Q4 business review" });
    await user.keyboard("{Escape}");
    expect(within(main).queryByRole("region", { name: "Older version" })).toBeNull();
    expect(within(main).getAllByText("Live plan").length).toBeGreaterThan(0);
    // History stays open on the current deck.
    expect(screen.getByRole("complementary", { name: "History" })).toBeTruthy();
    expect(zeke.docUpdates).toHaveLength(0);
  }, 20_000);

  it("says when a version has nothing in it", async () => {
    launch();
    const { user, main } = await openQ4();
    const panel = await openHistory(user, main);
    await user.click(within(panel).getByRole("button", { name: /Version 2/ }));
    expect(await within(main).findByText("This version has nothing in it.")).toBeTruthy();
  }, 20_000);

  it("opens a version as a new private deck, and says why when it cannot", async () => {
    const { zeke } = launch();
    const { user, main } = await openQ4();
    const panel = await openHistory(user, main);
    await user.click(within(panel).getByRole("button", { name: /Version 1/ }));
    const strip = await within(main).findByRole("region", { name: "Older version" });

    zeke.failDocVersions("copy", "Zeke could not open this version as a new deck.");
    await user.click(within(strip).getByRole("button", { name: "Open as a new deck" }));
    expect(
      await within(main).findByText("Zeke could not open this version as a new deck."),
    ).toBeTruthy();
    expect(screen.getByRole("main", { name: "Q4 business review" })).toBe(main);

    zeke.failDocVersions("copy", null);
    await user.click(within(strip).getByRole("button", { name: "Open as a new deck" }));
    await waitFor(() =>
      expect(zeke.docCalls.filter((call) => call.name === "copyDocVersion")).toHaveLength(2),
    );
    expect(zeke.docCalls.findLast((call) => call.name === "copyDocVersion")?.args.slice(2)).toEqual(
      [deckId, older.id],
    );
    // The copy opens, with History closed; the live deck is untouched.
    const copy = await screen.findByRole("main", { name: "Q4 business review (copy)" });
    expect(within(copy).queryByRole("complementary", { name: "History" })).toBeNull();
    expect(screen.queryByRole("complementary", { name: "History" })).toBeNull();
    expect(zeke.docUpdates).toHaveLength(0);
  }, 20_000);

  it.each(["view", "comment"] as const)(
    "closes at once, and stays closed, when the role is lowered to %s",
    async (role) => {
      const { setState } = launch();
      const { user, main } = await openQ4();
      const panel = await openHistory(user, main);
      await user.click(within(panel).getByRole("button", { name: /Version 1/ }));
      await within(main).findByRole("region", { name: "Older version" });

      setState({ role, canEdit: false });
      expect(screen.queryByRole("complementary", { name: "History" })).toBeNull();
      expect(within(main).queryByRole("region", { name: "Older version" })).toBeNull();
      expect(historyButton(main)).toBeNull();

      setState({ role: "edit", canEdit: true });
      expect(historyButton(main)).toBeTruthy();
      expect(screen.queryByRole("complementary", { name: "History" })).toBeNull();
    },
    20_000,
  );
});

/** The part of a ResizeObserver callback the slides editor reads. */
type MeasuredWidth = (
  entries: ReadonlyArray<{ readonly contentRect: { readonly width: number } }>,
) => void;

describe("A deck version's preview", () => {
  it("draws the version's own Y.Doc with its pictures at the deck's image addresses, and never writes to it", async () => {
    const place = {
      accountId: "ada-id",
      workspaceId: "40000000-0000-4000-8000-000000000001",
      docId: "40000000-0000-4000-8000-000000000002",
    };
    const ydoc = new Y.Doc();
    Y.applyUpdate(
      ydoc,
      Uint8Array.from(atob(older.snapshot), (char) => char.charCodeAt(0)),
    );
    const written = vi.fn<() => void>();
    ydoc.on("update", written);
    const onBack = vi.fn<() => void>();
    const { container } = render(
      <DeckVersionPreview
        preview={{
          status: "ready",
          versionId: older.id,
          version: { ...older, _tag: "DocVersionSummary" },
          ydoc,
        }}
        place={place}
        onBack={onBack}
        onOpenAsNewDeck={() => Promise.resolve(null)}
      />,
    );
    const version = await screen.findByRole("region", { name: "Version of Q4 business review" });
    const hrefs = [...container.querySelectorAll("image")].map((image) =>
      image.getAttribute("href"),
    );
    expect(hrefs).toContain(docImageUrl({ ...place, imageId: pictureId }));
    // Nothing can change it: every key a person might press to edit does nothing.
    const user = userEvent.setup();
    await user.click(within(version).getAllByText("Kept plan")[0]!);
    await user.keyboard("{Delete}{Meta>}d{/Meta}{Meta>}z{/Meta}");
    expect(written).not.toHaveBeenCalled();
    expect(onBack).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    expect(onBack).toHaveBeenCalledTimes(1);
    ydoc.destroy();
  }, 20_000);

  it("keeps the zoom in reach in a narrow pane, where no ⋯ holds it", async () => {
    // History open beside the deck in a laptop-sized window leaves the preview under 1,100 px.
    vi.stubGlobal(
      "ResizeObserver",
      class {
        readonly #cb: MeasuredWidth;
        constructor(cb: MeasuredWidth) {
          this.#cb = cb;
        }
        observe() {
          this.#cb([{ contentRect: { width: 900 } }]);
        }
        disconnect() {}
      },
    );
    const ydoc = new Y.Doc();
    Y.applyUpdate(
      ydoc,
      Uint8Array.from(atob(older.snapshot), (char) => char.charCodeAt(0)),
    );
    try {
      render(
        <DeckVersionPreview
          preview={{
            status: "ready",
            versionId: older.id,
            version: { ...older, _tag: "DocVersionSummary" },
            ydoc,
          }}
          place={{
            accountId: "ada-id",
            workspaceId: "40000000-0000-4000-8000-000000000001",
            docId: "40000000-0000-4000-8000-000000000002",
          }}
          onBack={() => {}}
          onOpenAsNewDeck={() => Promise.resolve(null)}
        />,
      );
      const version = await screen.findByRole("region", { name: "Version of Q4 business review" });
      const dimmed = within(version).getByTestId("slides-toolbar-dimmed");
      expect(dimmed.hasAttribute("inert")).toBe(true);
      expect(within(version).queryByRole("button", { name: "More" })).toBeNull();
      const zoom = within(version).getByRole("button", { name: "Zoom, Fit" });
      expect(dimmed.contains(zoom)).toBe(false);
      const user = userEvent.setup();
      await user.click(zoom);
      await user.click(await screen.findByRole("menuitem", { name: "50%" }));
      expect(within(version).getByRole("button", { name: "Zoom, 50%" })).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
      ydoc.destroy();
    }
  }, 20_000);
});
