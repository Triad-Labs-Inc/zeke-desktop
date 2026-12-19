// @vitest-environment jsdom
import { deckFromYjsUpdate, deckToYjsUpdate } from "@zeke/doc-format/deckEditing";
import type { StudioLibraryFile } from "@zeke/shared";
import {
  defaultStudioSlideTheme,
  type StudioSlidesDeck,
  studioSlideHeight,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { newStudioSlideTextBox } from "@zeke/shared/studioSlidesObjects";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocEncoded } from "../src/docsIpc.ts";
import { App } from "../src/renderer/App.tsx";
import { savedCopyNotices } from "../src/renderer/lib/savedCopyNotices.ts";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import type {
  StudioPrivateCopyAnswer,
  StudioPrivateCopyRequest,
} from "../src/studioPrivateCopyIpc.ts";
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
import { emptyStudioSnapshot } from "./fakeStudio.ts";
import { adaSpaces, fakeSpaceDetails, fakeSpaceSummary } from "./fakeSpaces.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";

/**
 * "Take a private copy" of a Space deck into Studio (#452; boards E30,
 * C17, C18, B16, A7): offered to everyone who can open the deck, from the
 * ⋯ and, for a viewer or commenter, the header where Share would be; it
 * asks to confirm and name the copy, sends the window's Yjs copy to main,
 * then a dark toast says it is saving, saved with Open, or why not with
 * Try again. Nothing reaches the deck, its room or its Space.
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
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const q1 = "60000000-0000-4000-8000-000000000001";
const deckId = "d-q4";
const title = "Q4 business review";
const copyFileId = "f-deck-copy";

const slide = (id: string, text: string) => ({
  id,
  notes: `Notes for ${text}`,
  elements: [{ ...newStudioSlideTextBox(`${id}-text`), paragraphs: [{ runs: [{ text }] }] }],
});

const q4Deck: StudioSlidesDeck = {
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [slide("slide-intro", "Welcome"), slide("slide-numbers", "Revenue grew 18%")],
};

/** The copy as Studio's library lists it once main saved it. */
const copyFile: StudioLibraryFile = {
  fileId: copyFileId,
  sourceChatId: null,
  projectId: null,
  sourceChatTitle: null,
  origin: "generated",
  relativePath: "Q4-business-review.slides.json",
  storagePath: `library/${copyFileId}/current/Q4-business-review.slides.json`,
  originalPath: null,
  displayName: "Q4-business-review.slides.json",
  mimeType: "application/json",
  sizeBytes: 4096,
  latestVersionId: "v-1",
  createdAt: "2026-12-18T12:00:00Z",
  updatedAt: "2026-12-18T12:00:00Z",
  deletedAt: null,
};

type Role = DocEncoded["role"];

const launch = (
  role: Role,
  options: {
    readonly answer?: () => Promise<StudioPrivateCopyAnswer>;
    readonly deck?: StudioSlidesDeck;
  } = {},
) => {
  const requests: Array<StudioPrivateCopyRequest> = [];
  const deck = fakeDoc(deckId, title, {
    kind: "slides",
    spaceId: q1,
    isShared: true,
    role,
    isOwner: false,
    ownerId: "grace-id",
    ownerName: "Grace Hopper",
  });
  const members = [
    { userId: adaAccount.id, name: "Ada Lovelace", image: null, role },
    { userId: "grace-id", name: "Grace Hopper", image: null, role: "edit" as const },
  ];
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(),
    docs: engineDocs([deck]),
    spaces: adaSpaces([
      fakeSpaceSummary(q1, "Q1 planning", { createdBy: "grace-id", role, memberCount: 2 }),
    ]),
    spaceHomes: {
      [q1]: fakeSpaceDetails(q1, "Q1 planning", { createdBy: "grace-id", role, members }),
    },
    openDocSnapshot: (id) => (id === deckId ? deckToYjsUpdate(options.deck ?? q4Deck) : undefined),
    openState: (base) => ({ ...base, synced: true }),
    studioSnapshot: { ...emptyStudioSnapshot(), libraryFiles: [copyFile] },
    studioPrivateCopyHandlers: {
      takeStudioPrivateCopy: (request) => {
        requests.push(request);
        return (
          options.answer?.() ??
          Promise.resolve({
            status: "saved",
            fileId: copyFileId,
            displayName: "Q4-business-review.slides.json",
          })
        );
      },
    },
  });
  render(<App />);
  return { zeke, requests };
};

const openDeck = async (editor = true) => {
  const user = userEvent.setup();
  await openDocsPlace(user);
  const spaces = within(docsNav()).getByRole("list", { name: "Spaces" });
  await user.click(within(spaces).getByRole("button", { name: /^Q1 planning/ }));
  const home = await screen.findByRole("main", { name: "Q1 planning" });
  await user.click(within(home).getByRole("button", { name: /Q4 business review/ }));
  const main = await screen.findByRole("main", { name: title });
  if (editor) await within(main).findByRole("region", { name: `${title} slides editor` });
  return { user, main };
};

const header = (main: HTMLElement) => {
  const found = main.querySelector("header");
  if (found === null) throw new Error("No header");
  return found;
};

/** The ⋯'s Take a private copy to Studio: the editor's "More", or the plain page's own. */
const openMenu = async (
  user: ReturnType<typeof userEvent.setup>,
  main: HTMLElement,
  label = "More",
) => {
  await user.click(within(header(main)).getByRole("button", { name: label }));
  return screen.findByRole("menuitem", { name: "Take a private copy to Studio" });
};

const confirmCopy = async (user: ReturnType<typeof userEvent.setup>, name?: string) => {
  const dialog = await screen.findByRole("dialog", { name: "Take a private copy" });
  const field = within(dialog).getByLabelText("Name in Studio");
  if (name !== undefined) {
    await user.clear(field);
    await user.type(field, name);
  }
  await user.click(within(dialog).getByRole("button", { name: "Take a copy" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
};

const toast = (main: HTMLElement) => within(main).findByTestId("private-copy-toast");

const isDisabled = (item: HTMLElement) =>
  item.getAttribute("aria-disabled") === "true" ||
  item.hasAttribute("data-disabled") ||
  item.hasAttribute("disabled");

/** The docs calls that would write to a doc, its room or its Space. */
const writes = (zeke: ReturnType<typeof launch>["zeke"]) =>
  zeke.docCalls.filter(
    (call) =>
      !/^(docs|openDoc|getDocDetails|listDocVersions|listDocComments|setDocPresence)$/.test(
        call.name,
      ),
  );

describe("Take a private copy of a Space deck", () => {
  it.each(["edit", "comment", "view"] as const)(
    "asks the %s role to confirm and name the copy from the ⋯, saves it into Studio, and Open shows it",
    async (role) => {
      const { zeke, requests } = launch(role);
      const { user, main } = await openDeck();
      const writesBefore = writes(zeke).map((call) => call.name);
      const item = await openMenu(user, main);
      expect(isDisabled(item)).toBe(false);
      await user.click(item);

      const dialog = await screen.findByRole("dialog", { name: "Take a private copy" });
      expect(dialog.textContent).toContain(
        "A copy of “Q4 business review” goes to your Studio. Only you can open it, and your agents can work on it there.",
      );
      const field = within(dialog).getByLabelText("Name in Studio");
      expect(field).toHaveProperty("value", "Q4 business review (my copy)");
      const lines = within(dialog).getByRole("list", { name: "What the copy holds" });
      expect(
        within(lines)
          .getAllByRole("listitem")
          .map((line) => line.textContent),
      ).toEqual([
        "✓All 2 slides, speaker notes and pictures",
        "–Comments and version history stay in Q1 planning",
        "–The two copies don't sync after this",
      ]);
      expect(requests).toHaveLength(0);
      await confirmCopy(user, "Q4 for me");

      const said = await toast(main);
      await waitFor(() => expect(said.textContent).toContain("Copy saved to Studio"));
      expect(said.textContent).toContain("Q4-business-review");
      expect(said.textContent).not.toContain(".slides.json");
      expect(requests).toHaveLength(1);
      const sent = requests[0]!;
      expect(sent.docId).toBe(deckId);
      expect(sent.docKind).toBe("slides");
      expect(sent.copyTitle).toBe("Q4 for me");
      expect(sent.title).toBe(title);
      expect(sent.spaceId).toBe(q1);
      expect(sent.spaceName).toBe("Q1 planning");
      // The window's own copy of the deck, as it is.
      const copied = deckFromYjsUpdate(sent.state);
      expect(copied.slides.map((each) => each.notes)).toEqual([
        "Notes for Welcome",
        "Notes for Revenue grew 18%",
      ]);

      // Nothing reached the deck, its room or its Space.
      expect(zeke.docUpdates).toHaveLength(0);
      expect(writes(zeke).map((call) => call.name)).toEqual(writesBefore);

      await user.click(within(said).getByRole("button", { name: "Open" }));
      await waitFor(() => {
        const studio = studioStore.getState();
        expect(studio.activeView).toBe("files");
        expect(studio.previewTarget?.fileId).toBe(copyFileId);
      });
    },
    20_000,
  );

  it.each(["comment", "view"] as const)(
    "puts Take a private copy where Share goes for the %s role, with no Share or History (C17, C18)",
    async (role) => {
      const { requests } = launch(role);
      const { user, main } = await openDeck();
      const bar = within(header(main));
      expect(bar.queryByRole("button", { name: "Share" })).toBeNull();
      expect(bar.queryByRole("button", { name: "History" })).toBeNull();
      await user.click(bar.getByRole("button", { name: "Take a private copy" }));
      await confirmCopy(user);
      await waitFor(() => expect(requests).toHaveLength(1));
      expect(requests[0]!.copyTitle).toBe("Q4 business review (my copy)");
      expect(within(await toast(main)).getByRole("button", { name: "Open" })).toBeTruthy();
    },
    20_000,
  );

  it("keeps Share and History, not a copy button, in an editor's header", async () => {
    launch("edit");
    const { user, main } = await openDeck();
    const bar = within(header(main));
    expect(bar.getByRole("button", { name: "Share" })).toBeTruthy();
    expect(bar.getByRole("button", { name: "History" })).toBeTruthy();
    expect(bar.queryByRole("button", { name: "Take a private copy" })).toBeNull();
    expect(isDisabled(await openMenu(user, main))).toBe(false);
  }, 20_000);

  it("says it is saving, then that it was not saved, with Try again under the same name", async () => {
    let answers = 0;
    const saving = Promise.withResolvers<StudioPrivateCopyAnswer>();
    const { requests } = launch("view", {
      answer: () => {
        answers += 1;
        return answers === 1
          ? saving.promise
          : Promise.resolve({ status: "saved", fileId: copyFileId, displayName: "x" });
      },
    });
    const { user, main } = await openDeck();
    await user.click(within(header(main)).getByRole("button", { name: "Take a private copy" }));
    await confirmCopy(user, "Mine");
    expect((await toast(main)).textContent).toContain("Saving a copy to Studio…");
    // Not offered twice while one saves.
    expect(
      isDisabled(within(header(main)).getByRole("button", { name: "Take a private copy" })),
    ).toBe(true);

    saving.resolve({
      status: "failed",
      reason: "failed",
      message:
        "The images in this document couldn't be downloaded. Nothing was added to Studio. Try again in a moment.",
    });
    await waitFor(() =>
      expect(within(main).getByTestId("private-copy-toast").textContent).toContain(
        "Couldn't copy to Studio",
      ),
    );
    const failed = await toast(main);
    expect(failed.textContent).toContain("Check your connection and try again.");
    expect(within(failed).queryByRole("button", { name: "Open" })).toBeNull();
    await user.click(within(failed).getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(within(main).getByTestId("private-copy-toast").textContent).toContain(
        "Copy saved to Studio",
      ),
    );
    expect(requests).toHaveLength(2);
    expect(requests[1]!.copyTitle).toBe("Mine");
  }, 20_000);

  it("is not offered for a deck with no slides", async () => {
    const { requests } = launch("edit", { deck: { ...q4Deck, slides: [] } });
    const { user, main } = await openDeck(false);
    await within(main).findByText("This deck has no slides.");
    expect(isDisabled(await openMenu(user, main, "Deck options"))).toBe(true);
    expect(requests).toHaveLength(0);
  }, 20_000);
});
