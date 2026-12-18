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
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocEncoded, DocSessionState } from "../src/docsIpc.ts";
import { App } from "../src/renderer/App.tsx";
import { savedCopyNotices } from "../src/renderer/lib/savedCopyNotices.ts";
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
 * A deck's header actions (#451; boards B16, A7, B7, C17, C18): Share
 * opens the Space's Members for who may edit; the ⋯ for each role (Export to PDF and
 * PowerPoint, Take a private copy, Move, Make private, Delete); and a
 * private deck outside a Space, "Private to you" with no faces, "Move to
 * a Space" where Share would be and no sharing at all, as a rescued deck
 * is too.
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
const board = "60000000-0000-4000-8000-000000000002";
const deckId = "d-q4";
const title = "Q4 business review";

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
  ],
};
const q4Snapshot = deckToYjsUpdate(q4Deck);

type Person = "owner" | "editor" | "commenter" | "viewer" | "creator";

/** The deck as each person sees it: its owner, or someone with a Space role. */
const deckFor = (person: Person): DocEncoded => {
  const role: DocEncoded["role"] =
    person === "commenter" ? "comment" : person === "viewer" ? "view" : "edit";
  return fakeDoc(deckId, title, {
    kind: "slides",
    spaceId: q1,
    isShared: true,
    role,
    ...(person === "owner"
      ? {}
      : { isOwner: false, ownerId: "grace-id", ownerName: "Grace Hopper" }),
  });
};

const launch = (person: Person) => {
  const deck = deckFor(person);
  const spaceRole = deck.role;
  // Ada made the Space only as its "creator"; Grace, who owns the deck, is a member.
  const createdBy = person === "creator" ? adaAccount.id : "grace-id";
  const members = [
    { userId: adaAccount.id, name: "Ada Lovelace", image: null, role: spaceRole },
    { userId: "grace-id", name: "Grace Hopper", image: null, role: "edit" as const },
  ];
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(),
    docs: engineDocs([deck]),
    spaces: adaSpaces([
      fakeSpaceSummary(q1, "Q1 planning", { createdBy, role: spaceRole, memberCount: 2 }),
      fakeSpaceSummary(board, "Board materials", { role: "edit" }),
    ]),
    spaceHomes: {
      [q1]: fakeSpaceDetails(q1, "Q1 planning", { createdBy, role: spaceRole, members }),
    },
    openDocSnapshot: (id) => (id === deckId ? q4Snapshot : undefined),
    openState: (base) => ({ ...base, synced: true }),
  });
  render(<App />);
  return zeke;
};

const openQ4 = async () => {
  const user = userEvent.setup();
  await openDocsPlace(user);
  const spaces = within(docsNav()).getByRole("list", { name: "Spaces" });
  await user.click(within(spaces).getByRole("button", { name: /^Q1 planning/ }));
  const home = await screen.findByRole("main", { name: "Q1 planning" });
  await user.click(within(home).getByRole("button", { name: /Q4 business review/ }));
  const main = await screen.findByRole("main", { name: title });
  await within(main).findByRole("region", { name: `${title} slides editor` });
  return { user, main };
};

const header = (main: HTMLElement) => {
  const found = main.querySelector("header");
  if (found === null) throw new Error("No header");
  return found;
};

const menuItems = async (user: ReturnType<typeof userEvent.setup>, main: HTMLElement) => {
  await user.click(within(header(main)).getByRole("button", { name: "More" }));
  const menu = await screen.findByRole("menu");
  return within(menu)
    .getAllByRole("menuitem")
    .map((item) => ({
      name: item.textContent,
      disabled: item.getAttribute("aria-disabled") === "true" || item.hasAttribute("data-disabled"),
    }));
};

const everyoneCanOpen = [
  { name: "PDF.pdf", disabled: false },
  { name: "PowerPoint.pptx", disabled: false },
  { name: "Take a private copy to Studio", disabled: false },
];

describe("The deck's ⋯ for each role (B16)", () => {
  it.each([
    [
      "owner",
      [
        ...everyoneCanOpen,
        { name: "Move to another Space…", disabled: false },
        { name: "Make private", disabled: false },
        { name: "Delete", disabled: false },
      ],
    ],
    ["editor", everyoneCanOpen],
    ["commenter", everyoneCanOpen],
    ["viewer", everyoneCanOpen],
    ["creator", [...everyoneCanOpen, { name: "Delete", disabled: false }]],
  ] as const)(
    "offers the %s what they may do",
    async (person, expected) => {
      launch(person);
      const { user, main } = await openQ4();
      await waitFor(async () => {
        // The Space's members load for its delete rule.
        expect(await menuItems(user, main)).toEqual(expected);
        await user.keyboard("{Escape}");
      });
    },
    20_000,
  );

  it.each(["owner", "editor", "commenter", "viewer", "creator"] as const)(
    "exports the deck to PDF and PowerPoint for the %s",
    async (person) => {
      const zeke = launch(person);
      const { user, main } = await openQ4();
      await menuItems(user, main);
      await user.click(screen.getByRole("menuitem", { name: /PDF/ }));
      await menuItems(user, main);
      await user.click(screen.getByRole("menuitem", { name: /PowerPoint/ }));
      await waitFor(() =>
        expect(
          zeke.docCalls
            .filter((call) => call.name === "exportDeckCopy")
            .map((call) => call.args[0]),
        ).toEqual([
          expect.objectContaining({ docId: deckId, format: "pdf" }),
          expect.objectContaining({ docId: deckId, format: "pptx" }),
        ]),
      );
    },
    20_000,
  );

  it("opens the move and Make private dialogs, and Delete's confirmation, for the owner", async () => {
    launch("owner");
    const { user, main } = await openQ4();
    await menuItems(user, main);
    await user.click(screen.getByRole("menuitem", { name: "Move to another Space…" }));
    expect(
      await screen.findByRole("dialog", { name: /Move “Q4 business review” to/ }),
    ).toBeTruthy();
    expect(screen.queryByRole("menu")).toBeNull();
    await user.keyboard("{Escape}");
    await menuItems(user, main);
    await user.click(screen.getByRole("menuitem", { name: "Make private" }));
    expect(
      await screen.findByRole("alertdialog", { name: "Make “Q4 business review” private?" }),
    ).toBeTruthy();
    await user.keyboard("{Escape}");
    await menuItems(user, main);
    await user.click(screen.getByRole("menuitem", { name: "Delete" }));
    expect(
      await screen.findByRole("alertdialog", { name: /Delete “Q4 business review”/ }),
    ).toBeTruthy();
  }, 20_000);
});

describe("A deck with no slides (the plain page's header)", () => {
  it("still offers its owner Share and a ⋯ to move, make private or delete it", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      docs: engineDocs([deckFor("owner")]),
      spaces: adaSpaces([
        fakeSpaceSummary(q1, "Q1 planning", { role: "edit", memberCount: 2 }),
        fakeSpaceSummary(board, "Board materials", { role: "edit" }),
      ]),
      spaceHomes: { [q1]: fakeSpaceDetails(q1, "Q1 planning", { role: "edit" }) },
      openDocSnapshot: (id) =>
        id === deckId ? deckToYjsUpdate({ ...q4Deck, slides: [] }) : undefined,
      openState: (base) => ({ ...base, synced: true }),
    });
    render(<App />);
    const user = userEvent.setup();
    await openDocsPlace(user);
    const spaces = within(docsNav()).getByRole("list", { name: "Spaces" });
    await user.click(within(spaces).getByRole("button", { name: /^Q1 planning/ }));
    const home = await screen.findByRole("main", { name: "Q1 planning" });
    await user.click(within(home).getByRole("button", { name: /Q4 business review/ }));
    const main = await screen.findByRole("main", { name: title });
    await within(main).findByText("This deck has no slides.");
    const bar = within(header(main));
    expect(bar.getByRole("button", { name: "Share" })).toBeTruthy();
    await user.click(bar.getByRole("button", { name: "Deck options" }));
    const menu = await screen.findByRole("menu");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual([
      "Take a private copy to Studio",
      "Move to another Space…",
      "Make private",
      "Delete",
    ]);
    await user.click(within(menu).getByRole("menuitem", { name: "Make private" }));
    expect(
      await screen.findByRole("alertdialog", { name: "Make “Q4 business review” private?" }),
    ).toBeTruthy();
    expect(zeke.docCalls.some((call) => call.name === "makeDocPrivate")).toBe(false);
  }, 20_000);
});

describe("A Space deck's Share (B16)", () => {
  it.each(["owner", "editor"] as const)(
    "opens the Space's Members for the %s, with the Space and its faces in the header",
    async (person) => {
      const zeke = launch(person);
      const { user, main } = await openQ4();
      const bar = within(header(main));
      expect(bar.getByText(/Q1 planning/)).toBeTruthy();
      expect(bar.queryByText("Private to you")).toBeNull();
      expect(bar.queryByText(/shared by putting them in a Space/)).toBeNull();
      expect(bar.queryByRole("button", { name: "Move to a Space" })).toBeNull();
      someoneHere(zeke);
      expect(await within(main).findByRole("list", { name: "Priya Raman is here" })).toBeTruthy();
      await user.click(bar.getByRole("button", { name: "Share" }));
      expect(await screen.findByRole("dialog", { name: "Members of Q1 planning" })).toBeTruthy();
    },
    20_000,
  );
});

/** A private deck of Ada's, open from the Private section. */
const launchPrivate = () => {
  const pitch = fakeDoc("d-pitch", "Pitch", { kind: "slides" });
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(),
    docs: engineDocs([pitch]),
    spaces: adaSpaces([fakeSpaceSummary(q1, "Q1 planning", { role: "edit" })]),
    openDocSnapshot: (id) => (id === pitch.id ? q4Snapshot : undefined),
    openState: (base) => ({ ...base, synced: true }),
  });
  render(<App />);
  return zeke;
};

/** Someone else here in the deck's session, as a shared deck would show. */
const someoneHere = (zeke: ReturnType<typeof stubZeke>) =>
  act(() =>
    zeke.pushDocSessionEvent({
      kind: "presence",
      sessionId: "s-1",
      people: [
        { userId: adaAccount.id, name: "Ada Lovelace" },
        { userId: "u-priya", name: "Priya Raman" },
      ],
      cursorConnections: [],
    }),
  );

/** What a private deck's header says and offers (A7), and its ⋯. */
const expectPrivateHeader = async (
  user: ReturnType<typeof userEvent.setup>,
  main: HTMLElement,
  name: string,
) => {
  const bar = within(header(main));
  await waitFor(() => expect(bar.getByText(/^Private to you/)).toBeTruthy());
  expect(bar.queryByText(/Q1 planning/)).toBeNull();
  expect(bar.getByText("Decks and sheets are shared by putting them in a Space.")).toBeTruthy();
  expect(bar.queryByRole("button", { name: "Share" })).toBeNull();
  expect(bar.queryByText(/public link/i)).toBeNull();
  expect(bar.queryByRole("list", { name: /are here|is here/ })).toBeNull();
  expect(bar.getByRole("button", { name: "History" })).toBeTruthy();
  expect(bar.getByRole("button", { name: "Present" })).toBeTruthy();
  const items = (await menuItems(user, main)).map((item) => item.name);
  expect(items).toEqual([
    "PDF.pdf",
    "PowerPoint.pptx",
    "Take a private copy to Studio",
    "Move to a Space…",
    "Delete",
  ]);
  expect(items.some((item) => item !== null && /share|link|private$/i.test(item))).toBe(false);
  await user.keyboard("{Escape}");
  await user.click(bar.getByRole("button", { name: "Move to a Space" }));
  expect(await screen.findByRole("dialog", { name: `Move “${name}” to a Space` })).toBeTruthy();
};

describe("A private deck outside a Space (A7)", () => {
  it("is in Private with the deck mark, opens in the slides editor, and offers Move to a Space with no sharing", async () => {
    const zeke = launchPrivate();
    const user = userEvent.setup();
    await openDocsPlace(user);
    const privateList = within(docsNav()).getByRole("list", { name: "Private" });
    const row = within(privateList).getByRole("button", { name: "Pitch" });
    expect(row.querySelector("svg")).toBeTruthy();
    await user.click(row);
    const main = await screen.findByRole("main", { name: "Pitch" });
    await within(main).findByRole("region", { name: "Pitch slides editor" });
    someoneHere(zeke);
    await expectPrivateHeader(user, main, "Pitch");
  }, 20_000);

  it("offers its row's ⋯ Move to a Space and Delete, never Make private or Share", async () => {
    launchPrivate();
    const user = userEvent.setup();
    await openDocsPlace(user);
    const privateList = within(docsNav()).getByRole("list", { name: "Private" });
    await user.click(within(privateList).getByRole("button", { name: "Options for Pitch" }));
    const menu = await screen.findByRole("menu");
    const items = within(menu)
      .getAllByRole("menuitem")
      .map((item) => item.textContent);
    expect(items).toContain("Move to a Space…");
    expect(items).toContain("Delete");
    expect(items).not.toContain("Make private");
    expect(items.some((item) => item !== null && /share/i.test(item))).toBe(false);
  }, 20_000);
});

describe("A rescued deck (C20)", () => {
  it("opens as a private deck of the person's own: Private to you, Move to a Space, no Share", async () => {
    const q4 = fakeDoc("d-rescue", title, { kind: "slides", spaceId: q1, isShared: true });
    const opened: { state: DocSessionState | null } = { state: null };
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      docs: engineDocs([q4]),
      spaces: adaSpaces([fakeSpaceSummary(q1, "Q1 planning", { memberCount: 4 })]),
      spaceHomes: { [q1]: fakeSpaceDetails(q1, "Q1 planning", { createdBy: adaAccount.id }) },
      openDocSnapshot: (id) => (id === q4.id || id.startsWith("d-copy-") ? q4Snapshot : undefined),
      openState: (base) => {
        opened.state = { ...base, synced: true };
        return opened.state;
      },
    });
    render(<App />);
    const user = userEvent.setup();
    await openDocsPlace(user);
    const spaces = within(docsNav()).getByRole("list", { name: "Spaces" });
    await user.click(within(spaces).getByRole("button", { name: /^Q1 planning/ }));
    const home = await screen.findByRole("main", { name: "Q1 planning" });
    await user.click(within(home).getByRole("button", { name: /Q4 business review/ }));
    const main = await screen.findByRole("main", { name: title });
    await within(main).findByRole("region", { name: `${title} slides editor` });
    expect(within(header(main)).getByRole("button", { name: "Share" })).toBeTruthy();

    const lost = opened.state;
    if (lost === null) throw new Error("The deck is not open");
    const next: DocSessionState = {
      ...lost,
      status: "access-ended",
      canEdit: false,
      unsentCount: 1,
      hasUnsentRescue: true,
    };
    act(() => zeke.pushDocSessionEvent({ kind: "state", state: next }));
    const banner = await within(main).findByRole("alert");
    await user.click(within(banner).getByRole("button", { name: "Save as a new private deck" }));

    const copyName = `${title} (copy)`;
    const copy = await screen.findByRole("main", { name: copyName });
    await within(copy).findByRole("region", { name: `${copyName} slides editor` });
    await expectPrivateHeader(user, copy, copyName);
    const privateList = within(docsNav()).getByRole("list", { name: "Private" });
    expect(within(privateList).getByRole("button", { name: copyName })).toBeTruthy();
  }, 20_000);
});
