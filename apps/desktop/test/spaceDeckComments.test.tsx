// @vitest-environment jsdom
import {
  applyDeckCommentAnchorToYDoc,
  deckCommentAnchorFor,
  type DeckCommentAnchorBytes,
  deckRootNames,
  readDeckCommentAnchors,
  writeDeckToYDoc,
} from "@zeke/doc-format/deckEditing";
import type { InboxViewEncoded, MembersViewEncoded, WorkspaceRole } from "@zeke/shared";
import {
  defaultStudioSlideTheme,
  type StudioSlidesDeck,
  studioSlideHeight,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { newStudioSlideShape, newStudioSlideTextBox } from "@zeke/shared/studioSlidesObjects";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { DocEncoded } from "../src/docsIpc.ts";
import { keepCommentDraftsOf } from "../src/renderer/lib/commentDrafts.ts";
import { App } from "../src/renderer/App.tsx";
import { StudioSlidesEditor } from "../src/renderer/components/studio/studio-slides-editor.tsx";
import { createStudioSlidesSession } from "../src/renderer/lib/studioSlidesSession.ts";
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
import { fakeSlidesOutput } from "./fakeSlidesOutput.ts";
import { commentUuid, fakeComment, fakeDoc, fakeVersion } from "./fakeDocs.ts";
import { adaSpaces, fakeSpaceDetails, fakeSpaceSummary } from "./fakeSpaces.ts";
import { adaAccount, emptyMembers, installDialogShims, stubZeke } from "./fakeZeke.tsx";
import { docCommentItem } from "./inboxFakes.ts";
import { refuseSlidesImages, savedAnswer } from "./studioSlidesFixtures.ts";

/**
 * Comments on a Space deck's slides (#453; boards B7, B13, B14, C17, C18):
 * the header's Comments button and the Comments tab with the deck's open
 * count, numbered pins in reading order with a text comment's underline,
 * a thread picked on the slide or in the list (on any slide), reply,
 * resolve and `@` as in Docs, and an Inbox comment opening at its slide.
 * A viewer, a private deck, Studio, an older version, the thumbnails and
 * presenting show nothing of them, and a viewer or a private deck never
 * asks for them.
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
  keepCommentDraftsOf([]);
  window.localStorage.clear();
  vi.restoreAllMocks();
});

const q1 = "60000000-0000-4000-8000-000000000001";
const deckId = "d-q4";

const textBox = (id: string, text: string, y: number) => ({
  ...newStudioSlideTextBox(id),
  y,
  paragraphs: [{ runs: [{ text }] }],
});

const deck: StudioSlidesDeck = {
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [
    {
      id: "slide-a",
      title: "Numbers",
      elements: [
        textBox("el-text", "Revenue grew fast", 400),
        { ...newStudioSlideShape("el-shape", "rect", defaultStudioSlideTheme), y: 20 },
      ],
    },
    { id: "slide-b", title: "Plan", elements: [textBox("el-plan", "Next quarter", 200)] },
  ],
};

// Past the ids the fake gives the comments a test makes (1, 2, …).
const shapeId = commentUuid(101);
const textId = commentUuid(102);
const planId = commentUuid(103);
const goneId = commentUuid(104);
const doneId = commentUuid(105);

const comments = [
  fakeComment(textId, deckId, { quote: "grew", body: "Is this year on year?" }),
  fakeComment(shapeId, deckId, {
    authorId: adaAccount.id,
    authorName: "Ada Lovelace",
    body: "Make it bigger",
  }),
  fakeComment(planId, deckId, { body: "Which quarter?" }),
  fakeComment(goneId, deckId, { body: "This box went away" }),
  fakeComment(doneId, deckId, {
    body: "Fixed the colour",
    resolvedAt: "2026-12-11T11:00:00.000Z",
    resolvedByUserId: "u-grace",
    resolvedByName: "Grace Hopper",
  }),
];

type AnchorTarget = Parameters<typeof deckCommentAnchorFor>[1];

/** Anchors comment `commentId` on `target` in `ydoc`, as the room does. */
const anchorIn = (ydoc: Y.Doc, commentId: string, target: AnchorTarget) => {
  const found = deckCommentAnchorFor(ydoc, target);
  if (found === null) throw new Error("No such target.");
  if (applyDeckCommentAnchorToYDoc(ydoc, found, commentId) === null) {
    throw new Error("The anchor was refused.");
  }
};

/**
 * The deck as the room has it, with each comment's anchor but the one
 * whose target is gone, and but `without`'s (a copy that has not had it yet).
 */
const deckSnapshot = (without?: string): Uint8Array => {
  const ydoc = new Y.Doc();
  writeDeckToYDoc(ydoc, deck);
  const anchors: ReadonlyArray<readonly [string, AnchorTarget]> = [
    [textId, { slideId: "slide-a", elementId: "el-text", from: 8, to: 12 }],
    [shapeId, { slideId: "slide-a", elementId: "el-shape" }],
    [planId, { slideId: "slide-b", elementId: "el-plan" }],
    [doneId, { slideId: "slide-a", elementId: "el-shape" }],
  ];
  for (const [commentId, target] of anchors) {
    if (commentId !== without) anchorIn(ydoc, commentId, target);
  }
  return Y.encodeStateAsUpdate(ydoc);
};
const snapshot = deckSnapshot();

type MemberEncoded = NonNullable<MembersViewEncoded["workspace"]>["members"][number];
const member = (userId: string, name: string, role: WorkspaceRole = "member"): MemberEncoded => ({
  userId,
  name,
  email: `${userId}@test.invalid`,
  image: null,
  role,
  accessEndsAt: null,
  joinedAt: "2026-11-01T12:00:00.000Z",
  accessEnded: false,
  isYou: userId === adaAccount.id,
});
const membersView: MembersViewEncoded = {
  ...emptyMembers,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    members: [member(adaAccount.id, "Ada Lovelace", "owner"), member("u-grace", "Grace Hopper")],
    invites: null,
    createdInvite: null,
  },
};

const base64Of = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const version = fakeVersion("50000000-0000-4000-8000-000000000001", deckId, 1, base64Of(snapshot), {
  title: "Q4 business review",
  createdAt: "2026-12-10T08:15:00.000Z",
});

const launch = (
  role: DocEncoded["role"] = "edit",
  {
    inSpace = true,
    inbox,
    cached = snapshot,
    synced = true,
  }: {
    inSpace?: boolean;
    inbox?: InboxViewEncoded;
    /** The deck as this computer's copy has it as it opens. */
    cached?: Uint8Array;
    /** Whether the room's copy has arrived as it opens: else it is still connecting. */
    synced?: boolean;
  } = {},
) => {
  const q4 = fakeDoc(deckId, "Q4 business review", {
    kind: "slides",
    ...(inSpace ? { spaceId: q1, isShared: true } : {}),
    role,
  });
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(),
    members: membersView,
    docs: engineDocs([q4]),
    spaces: adaSpaces([fakeSpaceSummary(q1, "Q1 planning", { role, memberCount: 2 })]),
    spaceHomes: { [q1]: fakeSpaceDetails(q1, "Q1 planning", { role }) },
    openDocSnapshot: (id) => (id === deckId ? cached : undefined),
    openState: (base) => ({
      ...base,
      role,
      canEdit: role === "edit",
      synced,
      ...(synced ? {} : { status: "connecting" as const }),
    }),
    comments,
    versions: [version],
    ...(inbox === undefined ? {} : { inbox }),
  });
  render(<App />);
  return zeke;
};

const editorOf = async (main: HTMLElement) => {
  await within(main).findByRole("region", { name: "Q4 business review slides editor" });
  return main;
};

const openQ4 = async () => {
  const user = userEvent.setup();
  await openDocsPlace(user);
  const spaces = within(docsNav()).getByRole("list", { name: "Spaces" });
  await user.click(within(spaces).getByRole("button", { name: /^Q1 planning/ }));
  const home = await screen.findByRole("main", { name: "Q1 planning" });
  await user.click(within(home).getByRole("button", { name: /Q4 business review/ }));
  const main = await editorOf(await screen.findByRole("main", { name: "Q4 business review" }));
  return { user, main };
};

const header = (main: HTMLElement) => {
  const found = main.querySelector("header");
  if (found === null) throw new Error("No header");
  return found;
};
const commentsButton = (main: HTMLElement) =>
  within(header(main)).queryByRole("button", { name: /^Comments/ });
const panelTabs = (main: HTMLElement) =>
  within(main).queryByRole("tablist", { name: "Format panel" });
const pins = () => screen.queryAllByTestId("slides-comment-pin");
const pin = (n: number) => screen.getByRole("button", { name: `Comment ${n}` });
const underlines = () => screen.queryAllByTestId("slides-comment-underline");
const commentsPanel = () => screen.getByRole("region", { name: "Comments" });
const cardOf = (commentId: string) => {
  const card = commentsPanel().querySelector<HTMLElement>(`[data-comment-card="${commentId}"]`);
  if (card === null) throw new Error(`No card for ${commentId}.`);
  return card;
};
const railButtons = (main: HTMLElement) =>
  within(within(main).getByRole("navigation", { name: "Slides" })).getAllByRole("button", {
    name: /^Slide \d+:/,
  });
const currentSlideNumber = (main: HTMLElement) =>
  railButtons(main).findIndex((button) => button.getAttribute("aria-current") === "true") + 1;
const callsOf = (zeke: ReturnType<typeof stubZeke>, name: string) =>
  zeke.docCalls.filter((call) => call.name === name);

/** An Inbox with one comment of the deck's. */
const inboxWith = (commentId: string): InboxViewEncoded => ({
  _tag: "InboxView",
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    filter: "all",
    unreadsOnly: false,
    items: [docCommentItem(commentId, deckId, { docTitle: "Q4 business review" })],
    unreadCount: 1,
    hasMore: false,
    loadingMore: false,
    status: "loaded",
    error: null,
    markingAllRead: false,
  },
});

/** Opens the deck from the Inbox's card for comment `commentId`. */
const openFromInbox = async (commentId: string) => {
  const user = userEvent.setup();
  const places = await screen.findByRole("navigation", { name: "Places" });
  await user.click(within(places).getByRole("button", { name: /^Inbox/ }));
  const list = await screen.findByRole("navigation", { name: "Inbox" });
  const item = list.querySelector<HTMLElement>(`[data-inbox-item="doc_comment:${commentId}"]`);
  if (item === null) throw new Error("No Inbox card.");
  await user.click(item);
  const main = await editorOf(await screen.findByRole("main", { name: "Q4 business review" }));
  return { user, main };
};

/** The room's copy has reached the window: the editor's session is live and synced. */
const roomSynced = (zeke: ReturnType<typeof stubZeke>) =>
  act(() =>
    zeke.pushDocSessionEvent({
      kind: "state",
      state: {
        sessionId: "s-1",
        accountId: adaAccount.id,
        workspaceId: engineId,
        docId: deckId,
        status: "live",
        role: "edit",
        canEdit: true,
        unsupportedFormat: false,
        synced: true,
        unsentCount: 0,
        unsentConflict: null,
        hasUnsentRescue: false,
        problem: null,
        sizeLimit: "under",
      },
    }),
  );

describe("An editor's comments on a Space deck (B7, B13, B14)", () => {
  it("counts the deck's open threads in the header and the Comments tab, and opens with either", async () => {
    const zeke = launch();
    const { user, main } = await openQ4();
    await waitFor(() =>
      expect(commentsButton(main)?.getAttribute("aria-label")).toBe("Comments, 4 open"),
    );
    expect(callsOf(zeke, "listDocComments")).toHaveLength(1);
    const button = commentsButton(main)!;
    expect(button.getAttribute("aria-pressed")).toBe("false");
    // Faces, History, Comments, Share: Comments right after History.
    const order = within(header(main))
      .getAllByRole("button")
      .map((each) => each.getAttribute("aria-label") ?? each.textContent);
    expect(order.indexOf("Comments, 4 open")).toBe(order.indexOf("History") + 1);
    expect(order.indexOf("Share")).toBe(order.indexOf("Comments, 4 open") + 1);

    const tabs = panelTabs(main)!;
    expect(
      within(tabs)
        .getAllByRole("tab")
        .map((tab) => tab.textContent),
    ).toEqual(["Format", "Slide", "Comments 4"]);
    expect(within(tabs).getByRole("tab", { name: "Format" }).getAttribute("aria-selected")).toBe(
      "true",
    );

    await user.click(button);
    expect(button.getAttribute("aria-pressed")).toBe("true");
    expect(
      within(tabs).getByRole("tab", { name: "Comments 4" }).getAttribute("aria-selected"),
    ).toBe("true");
    expect(within(commentsPanel()).getByText("This slide · 2 open")).toBeTruthy();

    // Format closes them; the tab opens them again; the button closes them.
    await user.click(within(tabs).getByRole("tab", { name: "Format" }));
    expect(button.getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByRole("region", { name: "Comments" })).toBeNull();
    await user.click(within(tabs).getByRole("tab", { name: "Comments 4" }));
    expect(button.getAttribute("aria-pressed")).toBe("true");
    await user.click(button);
    expect(screen.queryByRole("region", { name: "Comments" })).toBeNull();
  }, 20_000);

  it("never shows History and the comments at once", async () => {
    launch();
    const { user, main } = await openQ4();
    const button = await waitFor(() => {
      const found = commentsButton(main);
      if (found === null) throw new Error("No Comments button yet.");
      return found;
    });
    await user.click(button);
    expect(commentsPanel()).toBeTruthy();

    await user.click(within(header(main)).getByRole("button", { name: "History" }));
    await screen.findByRole("complementary", { name: "History" });
    expect(button.getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByRole("region", { name: "Comments" })).toBeNull();

    await user.click(button);
    expect(screen.queryByRole("complementary", { name: "History" })).toBeNull();
    expect(commentsPanel()).toBeTruthy();
    expect(
      within(header(main)).getByRole("button", { name: "History" }).getAttribute("aria-pressed"),
    ).toBe("false");
  }, 20_000);

  it("numbers the slide's pins in reading order, underlines commented text, and selects a thread from its pin", async () => {
    launch();
    const { user, main } = await openQ4();
    // The shape (near the top) first, then the text further down; none for resolved ones.
    await waitFor(() => expect(pins()).toHaveLength(2));
    expect(pins().map((each) => [each.dataset["commentId"], each.textContent])).toEqual([
      [shapeId, "1"],
      [textId, "2"],
    ]);
    expect(underlines().length).toBeGreaterThan(0);
    for (const each of pins()) expect(each.className).toContain("bg-clay");

    await user.click(pin(2));
    // The pin opens the comments at its thread, and turns ink.
    expect(commentsButton(main)?.getAttribute("aria-pressed")).toBe("true");
    expect(pin(2).getAttribute("aria-pressed")).toBe("true");
    expect(pin(2).className).toContain("bg-foreground");
    expect(pin(1).className).toContain("bg-clay");
    await waitFor(() => expect(cardOf(textId).getAttribute("aria-expanded")).toBe("true"));
    await waitFor(() => expect(document.activeElement).toBe(cardOf(textId)));
    expect(underlines().every((line) => line.dataset["active"] === "true")).toBe(true);
    expect(screen.queryByTestId("slides-comment-anchor-outline")).toBeNull();

    // A thread picked in the list outlines its object, which is not selected in the editor.
    await user.click(cardOf(shapeId));
    expect(pin(1).getAttribute("aria-pressed")).toBe("true");
    expect(pin(2).getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByTestId("slides-comment-anchor-outline")).toBeTruthy();
    expect(screen.queryByTestId("slides-selection-frame")).toBeNull();
  }, 20_000);

  it("lists every slide's threads and those no longer on one, and brings a thread's slide", async () => {
    launch();
    const { user, main } = await openQ4();
    await waitFor(() => expect(commentsButton(main)).toBeTruthy());
    await user.click(commentsButton(main)!);
    await user.click(within(commentsPanel()).getByRole("button", { name: "All slides" }));
    expect(within(commentsPanel()).getByText("All slides · 4 open")).toBeTruthy();
    const slideTwo = within(commentsPanel()).getByRole("region", { name: "Slide 2" });
    expect(within(slideTwo).getByText("On the text box")).toBeTruthy();
    const gone = within(commentsPanel()).getByRole("region", { name: "Not on a slide" });
    expect(within(gone).getByText("Original target removed")).toBeTruthy();

    await user.click(cardOf(planId));
    await waitFor(() => expect(currentSlideNumber(main)).toBe(2));
    expect(pins().map((each) => [each.dataset["commentId"], each.textContent])).toEqual([
      [planId, "1"],
    ]);
    expect(pin(1).getAttribute("aria-pressed")).toBe("true");

    // An unanchored thread selects, but brings no slide.
    await user.click(cardOf(goneId));
    expect(cardOf(goneId).getAttribute("aria-expanded")).toBe("true");
    expect(currentSlideNumber(main)).toBe(2);
  }, 20_000);

  it("replies with a mention and resolves, as in Docs", async () => {
    const zeke = launch();
    const { user, main } = await openQ4();
    await waitFor(() => expect(pins()).toHaveLength(2));
    await user.click(pin(1));
    const card = cardOf(shapeId).closest("article");
    if (!(card instanceof HTMLElement)) throw new Error("No thread.");
    const reply = within(card).getByRole("combobox", { name: "Reply" });
    await user.type(reply, "@Gr");
    await user.click(within(commentsPanel()).getByRole("option", { name: "Grace Hopper" }));
    await user.type(reply, "can you check?{Enter}");
    await waitFor(() => expect(callsOf(zeke, "replyToDocComment")).toHaveLength(1));
    expect(callsOf(zeke, "replyToDocComment")[0]?.args).toEqual([
      adaAccount.id,
      engineId,
      deckId,
      shapeId,
      { body: "@Grace Hopper can you check?", mentionedUserIds: ["u-grace"] },
    ]);

    await user.click(within(card).getByRole("button", { name: "Resolve" }));
    await waitFor(() =>
      expect(callsOf(zeke, "setDocCommentResolved")[0]?.args).toEqual([
        adaAccount.id,
        engineId,
        deckId,
        shapeId,
        true,
      ]),
    );
    // Resolved: its pin goes, and the text's pin is number 1 now.
    await waitFor(() => expect(pins().map((each) => each.dataset["commentId"])).toEqual([textId]));
    expect(pin(1).dataset["commentId"]).toBe(textId);
    await waitFor(() =>
      expect(commentsButton(main)?.getAttribute("aria-label")).toBe("Comments, 3 open"),
    );
  }, 20_000);

  it("never draws pins on the thumbnails, presenting or an older version", async () => {
    launch();
    const { user, main } = await openQ4();
    await waitFor(() => expect(pins()).toHaveLength(2));
    const rail = within(main).getByRole("navigation", { name: "Slides" });
    expect(rail.querySelector('[data-testid^="slides-comment"]')).toBeNull();

    await user.click(within(main).getByRole("button", { name: "Present" }));
    const overlay = await screen.findByTestId("slides-present-overlay");
    expect(overlay.querySelector('[data-testid^="slides-comment"]')).toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("slides-present-overlay")).toBeNull());

    await user.click(within(header(main)).getByRole("button", { name: "History" }));
    const history = await screen.findByRole("complementary", { name: "History" });
    await user.click(await within(history).findByRole("button", { name: /Version 1/ }));
    const preview = await within(main).findByRole("region", {
      name: "Version of Q4 business review",
    });
    expect(within(preview).getAllByText("Revenue grew fast").length).toBeGreaterThan(0);
    expect(preview.querySelector('[data-testid^="slides-comment"]')).toBeNull();
    expect(within(preview).queryByRole("tab", { name: /^Comments/ })).toBeNull();
    expect(within(preview).queryByRole("button", { name: /^Comments/ })).toBeNull();
  }, 20_000);

  it("opens an Inbox comment at its slide, selected and focused", async () => {
    launch("edit", { inbox: inboxWith(planId) });
    const { main } = await openFromInbox(planId);
    await waitFor(() => expect(currentSlideNumber(main)).toBe(2));
    await waitFor(() => expect(cardOf(planId).getAttribute("aria-expanded")).toBe("true"));
    await waitFor(() => expect(document.activeElement).toBe(cardOf(planId)));
    expect(commentsButton(main)?.getAttribute("aria-pressed")).toBe("true");
  }, 20_000);

  it("waits for the room's copy when this computer's has not placed an Inbox comment yet", async () => {
    // This computer's copy predates the comment: its anchor is only in the room's.
    const cached = deckSnapshot(planId);
    const zeke = launch("edit", { inbox: inboxWith(planId), cached, synced: false });
    const { main } = await openFromInbox(planId);
    await waitFor(() => expect(callsOf(zeke, "listDocComments")).toHaveLength(1));
    await waitFor(() =>
      expect(commentsButton(main)?.getAttribute("aria-label")).toBe("Comments, 4 open"),
    );
    // Loaded, but not yet placed: nothing is shown as gone, and no slide is brought.
    expect(currentSlideNumber(main)).toBe(1);
    expect(screen.queryByRole("region", { name: "Comments" })).toBeNull();

    const room = new Y.Doc();
    Y.applyUpdate(room, cached);
    const before = Y.encodeStateVector(room);
    anchorIn(room, planId, { slideId: "slide-b", elementId: "el-plan" });
    const update = Y.encodeStateAsUpdate(room, before);
    act(() => zeke.pushDocSessionEvent({ kind: "update", sessionId: "s-1", update }));
    roomSynced(zeke);

    await waitFor(() => expect(currentSlideNumber(main)).toBe(2));
    await waitFor(() => expect(cardOf(planId).getAttribute("aria-expanded")).toBe("true"));
    await waitFor(() => expect(document.activeElement).toBe(cardOf(planId)));
    expect(within(commentsPanel()).getByText("This slide · 1 open")).toBeTruthy();
  }, 20_000);

  it("lists an Inbox comment on no slide with the whole deck's once the room's copy arrives", async () => {
    const zeke = launch("edit", { inbox: inboxWith(goneId), synced: false });
    const { main } = await openFromInbox(goneId);
    await waitFor(() => expect(callsOf(zeke, "listDocComments")).toHaveLength(1));
    await waitFor(() =>
      expect(commentsButton(main)?.getAttribute("aria-label")).toBe("Comments, 4 open"),
    );
    expect(screen.queryByRole("region", { name: "Comments" })).toBeNull();

    roomSynced(zeke);
    await waitFor(() => expect(cardOf(goneId).getAttribute("aria-expanded")).toBe("true"));
    await waitFor(() => expect(document.activeElement).toBe(cardOf(goneId)));
    expect(within(commentsPanel()).getByText("All slides · 4 open")).toBeTruthy();
    expect(currentSlideNumber(main)).toBe(1);
    // Revealed once: a later move between slides stays where the person put it.
    await userEvent.setup().click(railButtons(main)[1]!);
    expect(currentSlideNumber(main)).toBe(2);
  }, 20_000);

  it("drops an Inbox comment still waiting once the person moves to another slide", async () => {
    const cached = deckSnapshot(planId);
    const zeke = launch("edit", { inbox: inboxWith(planId), cached, synced: false });
    const { user, main } = await openFromInbox(planId);
    await waitFor(() =>
      expect(commentsButton(main)?.getAttribute("aria-label")).toBe("Comments, 4 open"),
    );
    await user.click(railButtons(main)[1]!);
    await user.click(railButtons(main)[0]!);
    expect(currentSlideNumber(main)).toBe(1);

    const room = new Y.Doc();
    Y.applyUpdate(room, cached);
    const before = Y.encodeStateVector(room);
    anchorIn(room, planId, { slideId: "slide-b", elementId: "el-plan" });
    act(() =>
      zeke.pushDocSessionEvent({
        kind: "update",
        sessionId: "s-1",
        update: Y.encodeStateAsUpdate(room, before),
      }),
    );
    roomSynced(zeke);
    await waitFor(() => expect(pins()).toHaveLength(2));
    expect(currentSlideNumber(main)).toBe(1);
    expect(screen.queryByRole("region", { name: "Comments" })).toBeNull();
    // The room's anchor did arrive: the comment's pin is on slide 2 now.
    await user.click(railButtons(main)[1]!);
    await waitFor(() => expect(pins()).toHaveLength(1));
  }, 20_000);
});

describe("A commenter's comments (C18)", () => {
  it("are the whole right panel, open at first, with nothing that changes the deck", async () => {
    launch("comment");
    const { user, main } = await openQ4();
    const panel = await screen.findByRole("complementary", { name: "Comments" });
    expect(within(panel).getByRole("heading", { name: "Comments 4" })).toBeTruthy();
    expect(panelTabs(main)).toBeNull();
    expect(within(main).queryByRole("tab", { name: "Slide" })).toBeNull();
    expect(within(main).queryByRole("tab", { name: "Format" })).toBeNull();
    expect(within(header(main)).queryByRole("button", { name: "History" })).toBeNull();
    const button = commentsButton(main)!;
    expect(button.getAttribute("aria-pressed")).toBe("true");
    await waitFor(() => expect(pins()).toHaveLength(2));

    await user.click(button);
    expect(screen.queryByRole("complementary", { name: "Comments" })).toBeNull();
    expect(panelTabs(main)).toBeNull();
    await user.click(button);
    expect(screen.getByRole("complementary", { name: "Comments" })).toBeTruthy();
  }, 20_000);
});

describe("No comments", () => {
  it("for a viewer: never asked for, no button, panel, tab or pins (C17)", async () => {
    const zeke = launch("view");
    const { main } = await openQ4();
    // The room has said this person views: what they see now is what a viewer gets.
    await waitFor(() =>
      expect(within(main).getByTestId("slides-role-bar").textContent).toContain("View only"),
    );
    expect(commentsButton(main)).toBeNull();
    expect(screen.queryByRole("complementary", { name: "Comments" })).toBeNull();
    expect(within(main).queryByRole("tab", { name: /^Comments/ })).toBeNull();
    expect(pins()).toHaveLength(0);
    expect(underlines()).toHaveLength(0);
    expect(callsOf(zeke, "listDocComments")).toHaveLength(0);
  }, 20_000);

  it("on a private deck outside a Space (A7)", async () => {
    const zeke = launch("edit", { inSpace: false });
    const user = userEvent.setup();
    await openDocsPlace(user);
    const privateList = within(docsNav()).getByRole("list", { name: "Private" });
    await user.click(within(privateList).getByRole("button", { name: "Q4 business review" }));
    const main = await editorOf(await screen.findByRole("main", { name: "Q4 business review" }));
    await waitFor(() => expect(within(header(main)).getByText(/^Private to you/)).toBeTruthy());
    expect(commentsButton(main)).toBeNull();
    expect(within(panelTabs(main)!).queryByRole("tab", { name: /^Comments/ })).toBeNull();
    expect(pins()).toHaveLength(0);
    expect(callsOf(zeke, "listDocComments")).toHaveLength(0);
  }, 20_000);

  it("in Studio's Slides editor", () => {
    const session = createStudioSlidesSession({
      assets: [],
      deck,
      versionId: "ver-1",
      versionNumber: 1,
      canEdit: true,
      save: async () => savedAnswer(2, [], "ver-2"),
      requestLatest: () => undefined,
      importImage: refuseSlidesImages,
      saveDelayMs: 0,
    });
    render(
      <StudioSlidesEditor
        session={session}
        title="Q4 business review"
        charts={[]}
        resolvedAssets={{}}
        output={fakeSlidesOutput()}
        busy={false}
      />,
    );
    const tabs = screen.getByRole("tablist", { name: "Format panel" });
    expect(
      within(tabs)
        .getAllByRole("tab")
        .map((tab) => tab.textContent),
    ).toEqual(["Format", "Slide"]);
    expect(screen.queryByTestId("slides-comment-marks")).toBeNull();
  });
});

/** The first comment a test makes, as the fake numbers it. */
const madeId = commentUuid(1);

const bytesOf = (base64: string) => Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));

const recordOf = (value: unknown): Readonly<Record<string, unknown>> => {
  if (typeof value !== "object" || value === null) throw new Error("Not an object.");
  return Object.fromEntries(Object.entries(value));
};

const stringOf = (value: unknown): string => {
  if (typeof value !== "string") throw new Error("Not a string.");
  return value;
};

/** What the `index`th `createDocComment` call asked for. */
const inputAsked = (zeke: ReturnType<typeof stubZeke>, index = 0) =>
  recordOf(callsOf(zeke, "createDocComment")[index]?.args[3]);

/** The anchor a `createDocComment` call asked for, as the room reads it. */
const anchorAsked = (zeke: ReturnType<typeof stubZeke>, index = 0): DeckCommentAnchorBytes => {
  const anchor = recordOf(inputAsked(zeke, index)["anchor"]);
  const range = anchor["range"] === undefined ? undefined : recordOf(anchor["range"]);
  return {
    slideId: stringOf(anchor["slideId"]),
    ...(anchor["elementId"] === undefined ? {} : { elementId: stringOf(anchor["elementId"]) }),
    ...(range === undefined
      ? {}
      : {
          range: { start: bytesOf(stringOf(range["start"])), end: bytesOf(stringOf(range["end"])) },
        }),
  };
};

/**
 * The room anchors comment `commentId` where it was asked to and relays
 * the change to the window; answers where it stands in the deck.
 */
const roomAnchors = (
  zeke: ReturnType<typeof stubZeke>,
  commentId: string,
  anchor: DeckCommentAnchorBytes,
) => {
  const room = new Y.Doc();
  Y.applyUpdate(room, snapshot);
  const update = applyDeckCommentAnchorToYDoc(room, anchor, commentId);
  if (update === null) throw new Error("The room refused the anchor.");
  act(() => zeke.pushDocSessionEvent({ kind: "update", sessionId: "s-1", update }));
  return readDeckCommentAnchors(room).get(commentId);
};

/** Someone else's edit of the deck, as the room relays it to the window; answers the room's copy. */
const someoneElse = (zeke: ReturnType<typeof stubZeke>, change: (room: Y.Doc) => void) => {
  const room = new Y.Doc();
  Y.applyUpdate(room, snapshot);
  const before = Y.encodeStateVector(room);
  change(room);
  const update = Y.encodeStateAsUpdate(room, before);
  act(() => zeke.pushDocSessionEvent({ kind: "update", sessionId: "s-1", update }));
  return room;
};

/** Slide `slideId`'s objects in a deck's Yjs copy. */
const yElementsOf = (room: Y.Doc, slideId: string) => {
  const slide = room.getMap<unknown>(deckRootNames.slides).get(slideId);
  if (!(slide instanceof Y.Map)) throw new Error(`No slide ${slideId}.`);
  const elements: unknown = slide.get("elements");
  const order: unknown = slide.get("elementOrder");
  if (!(elements instanceof Y.Map) || !(order instanceof Y.Array)) throw new Error("No objects.");
  return { elements, order };
};

const stage = () => screen.getByTestId("slides-stage");
const draftBox = () => screen.queryByRole("region", { name: "New comment" });
const draftField = () => within(draftBox()!).getByRole("combobox", { name: "Comment" });
const draftValue = () => {
  const field = draftField();
  if (!(field instanceof HTMLTextAreaElement)) throw new Error("No comment field.");
  return field.value;
};
const commentKey = (target: Element) =>
  fireEvent.keyDown(target, { key: "µ", code: "KeyM", altKey: true, metaKey: true });
const arrangeComment = (main: HTMLElement) =>
  within(within(main).getByRole("region", { name: "Arrange" })).queryByRole("button", {
    name: "Comment",
  });

/** Lets ProseMirror read what changed in its DOM, as after a key press in a browser. */
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

/** Selects `from` to `to` of the open text box's first paragraph, as a drag would. */
const selectBoxText = async (from: number, to: number) => {
  const paragraph = screen.getByTestId("slides-text-editor").querySelector("p");
  const node = paragraph?.firstChild;
  if (!(node instanceof Text)) throw new Error("No text to select.");
  const range = document.createRange();
  range.setStart(node, from);
  range.setEnd(node, to);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  document.dispatchEvent(new Event("selectionchange"));
  await settle();
};

/** Selects slide 1's shape: Tab picks the text box first, then the shape. */
const selectShape = () => {
  stage().focus();
  fireEvent.keyDown(stage(), { key: "Tab" });
  fireEvent.keyDown(stage(), { key: "Tab" });
};

describe("Starting a comment (C18)", () => {
  it("on an object from Format's Comment, with a mention, then shows it selected in the Comments tab", async () => {
    const zeke = launch();
    const { user, main } = await openQ4();
    await waitFor(() => expect(pins()).toHaveLength(2));
    // Nothing selected: Format shows its hint, and no Comment.
    selectShape();
    const button = arrangeComment(main)!;
    // Beside Bring forward and Send backward, drawn as they are.
    const siblings = within(within(main).getByRole("region", { name: "Arrange" }))
      .getAllByRole("button")
      .map((each) => each.textContent);
    expect(siblings.slice(0, 3)).toEqual(["Bring forward", "Send backward", "Comment"]);
    expect(button.className).toContain("py-[3px]");
    await user.click(button);

    const box = draftBox()!;
    expect(stage().contains(box)).toBe(true);
    expect(within(box).getByText("On the shape")).toBeTruthy();
    expect(document.activeElement).toBe(draftField());
    const send = within(box).getByRole("button", { name: "Comment" });
    expect(send.hasAttribute("disabled")).toBe(true);
    await user.type(draftField(), "Make it @Gr");
    await user.click(within(box).getByRole("option", { name: "Grace Hopper" }));
    await user.type(draftField(), "bigger");
    await user.click(send);

    await waitFor(() => expect(callsOf(zeke, "createDocComment")).toHaveLength(1));
    expect(callsOf(zeke, "createDocComment")[0]?.args).toEqual([
      adaAccount.id,
      engineId,
      deckId,
      {
        body: "Make it @Grace Hopper bigger",
        quote: "",
        anchor: { kind: "slide", slideId: "slide-a", elementId: "el-shape" },
        mentionedUserIds: ["u-grace"],
      },
    ]);
    await waitFor(() => expect(draftBox()).toBeNull());
    // The comments open, the new thread selected; its pin shows once the room anchors it.
    expect(commentsButton(main)?.getAttribute("aria-pressed")).toBe("true");
    expect(roomAnchors(zeke, madeId, anchorAsked(zeke))).toEqual({
      slideId: "slide-a",
      elementId: "el-shape",
      range: null,
    });
    await waitFor(() => expect(pins()).toHaveLength(3));
    const made = pins().find((each) => each.dataset["commentId"] === madeId)!;
    expect(made.getAttribute("aria-pressed")).toBe("true");
    await waitFor(() => expect(cardOf(madeId).getAttribute("aria-expanded")).toBe("true"));
    await waitFor(() => expect(document.activeElement).toBe(cardOf(madeId)));
  }, 20_000);

  it("on an object with ⌥⌘M, which Cancel and Escape drop with nothing sent", async () => {
    const zeke = launch();
    const { user, main } = await openQ4();
    await waitFor(() => expect(pins()).toHaveLength(2));
    // Nothing selected: ⌥⌘M has nothing to comment on.
    stage().focus();
    commentKey(stage());
    expect(draftBox()).toBeNull();

    selectShape();
    commentKey(stage());
    expect(within(draftBox()!).getByText("On the shape")).toBeTruthy();
    await user.type(draftField(), "Never sent");
    await user.click(within(draftBox()!).getByRole("button", { name: "Cancel" }));
    expect(draftBox()).toBeNull();

    // A new box starts empty; Escape drops it, and the shape stays selected.
    commentKey(stage());
    expect(draftValue()).toBe("");
    await user.type(draftField(), "Nor this{Escape}");
    expect(draftBox()).toBeNull();
    expect(screen.getByTestId("slides-selection-frame")).toBeTruthy();

    // Another slide drops a box left open.
    commentKey(stage());
    expect(draftBox()).toBeTruthy();
    await user.click(railButtons(main)[1]!);
    expect(draftBox()).toBeNull();
    expect(callsOf(zeke, "createDocComment")).toHaveLength(0);
    expect(zeke.docUpdates).toEqual([]);
  }, 20_000);

  it("keeps the text and says why when the comment could not be made", async () => {
    const zeke = launch();
    const { user } = await openQ4();
    await waitFor(() => expect(pins()).toHaveLength(2));
    // The first call fails; the next reaches the fake as usual.
    vi.spyOn(window.zeke, "createDocComment").mockImplementationOnce(() =>
      Promise.resolve({ status: "error", message: "Zeke couldn't save your comment." }),
    );
    selectShape();
    commentKey(stage());
    await user.type(draftField(), "Try this{Meta>}{Enter}{/Meta}");
    expect(await within(draftBox()!).findByText("Zeke couldn't save your comment.")).toBeTruthy();
    expect(draftValue()).toBe("Try this");

    await user.click(within(draftBox()!).getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(draftBox()).toBeNull());
    expect(callsOf(zeke, "createDocComment")).toHaveLength(1);
  }, 20_000);

  it("keeps a later box's text when a comment cancelled while it was sent is made", async () => {
    const zeke = launch();
    const { user, main } = await openQ4();
    await waitFor(() => expect(pins()).toHaveLength(2));
    // The first comment waits for the room until the test lets it through.
    const through = Promise.withResolvers<void>();
    const send = window.zeke.createDocComment.bind(window.zeke);
    const asked = vi
      .spyOn(window.zeke, "createDocComment")
      .mockImplementationOnce(async (...args) => {
        await through.promise;
        return send(...args);
      });
    selectShape();
    commentKey(stage());
    await user.type(draftField(), "First{Meta>}{Enter}{/Meta}");
    expect(asked).toHaveBeenCalledTimes(1);
    await user.click(within(draftBox()!).getByRole("button", { name: "Cancel" }));
    expect(draftBox()).toBeNull();

    selectShape();
    commentKey(stage());
    await user.type(draftField(), "Second thought");
    await act(async () => {
      through.resolve();
      await through.promise;
    });
    await waitFor(() => expect(callsOf(zeke, "createDocComment")).toHaveLength(1));
    // Made: the comments open at it, and the box still being written stays as it was.
    await waitFor(() => expect(commentsButton(main)?.getAttribute("aria-pressed")).toBe("true"));
    expect(draftBox()).toBeTruthy();
    expect(draftValue()).toBe("Second thought");
  }, 20_000);

  it("on text an editor selected in a box, with ⌥⌘M from inside the text", async () => {
    const zeke = launch();
    const { user, main } = await openQ4();
    await waitFor(() => expect(pins()).toHaveLength(2));
    stage().focus();
    fireEvent.keyDown(stage(), { key: "Tab" });
    fireEvent.keyDown(stage(), { key: "Enter" });
    const text = await within(main).findByRole("textbox", { name: "Text box" });
    // A caret is no text: the comment would go on the box.
    await selectBoxText(13, 13);
    commentKey(text);
    expect(within(draftBox()!).getByText("On the text box")).toBeTruthy();
    await user.click(within(draftBox()!).getByRole("button", { name: "Cancel" }));

    fireEvent.keyDown(stage(), { key: "Enter" });
    await selectBoxText(13, 17);
    commentKey(within(main).getByRole("textbox", { name: "Text box" }));
    const box = draftBox()!;
    expect(within(box).getByText("On “fast”")).toBeTruthy();
    // The text stays tinted and underlined while the box is open, and no longer typed in.
    expect(within(main).queryByRole("textbox", { name: "Text box" })).toBeNull();
    expect(screen.getByTestId("slides-comment-draft-target")).toBeTruthy();
    await user.type(draftField(), "Fast how?{Meta>}{Enter}{/Meta}");

    await waitFor(() => expect(callsOf(zeke, "createDocComment")).toHaveLength(1));
    const input = inputAsked(zeke);
    expect(input).toMatchObject({ body: "Fast how?", quote: "fast", mentionedUserIds: [] });
    expect(input["anchor"]).toMatchObject({
      kind: "slide",
      slideId: "slide-a",
      elementId: "el-text",
    });
    expect(input["anchor"]).toHaveProperty("range.start");
    expect(input["anchor"]).toHaveProperty("range.end");
    // The anchor's ends are the text selected, as the room reads them.
    expect(roomAnchors(zeke, madeId, anchorAsked(zeke))).toEqual({
      slideId: "slide-a",
      elementId: "el-text",
      range: { from: 13, to: 17 },
    });
    await waitFor(() => expect(pins()).toHaveLength(3));
    await waitFor(() => expect(cardOf(madeId).getAttribute("aria-expanded")).toBe("true"));
    expect(within(cardOf(madeId)).getByText("On “fast”")).toBeTruthy();
    expect(zeke.docUpdates).toEqual([]);
  }, 20_000);

  it("on a slide from its thumbnail's menu, for an editor", async () => {
    const zeke = launch();
    const { user, main } = await openQ4();
    await waitFor(() => expect(pins()).toHaveLength(2));
    await user.click(within(main).getByRole("button", { name: "More for slide 2" }));
    const menu = await screen.findByRole("menu");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual([
      "New slide after",
      "Duplicate⌘D",
      "Change layout",
      "Comment on slide",
      "Delete slide⌫",
    ]);
    await user.click(within(menu).getByRole("menuitem", { name: "Comment on slide" }));
    await waitFor(() => expect(draftBox()).toBeTruthy());
    expect(currentSlideNumber(main)).toBe(2);
    expect(within(draftBox()!).getByText("On Slide 2")).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(draftField()));
    await user.type(draftField(), "Too busy{Meta>}{Enter}{/Meta}");

    await waitFor(() => expect(callsOf(zeke, "createDocComment")).toHaveLength(1));
    expect(callsOf(zeke, "createDocComment")[0]?.args[3]).toEqual({
      body: "Too busy",
      quote: "",
      anchor: { kind: "slide", slideId: "slide-b" },
      mentionedUserIds: [],
    });
    expect(roomAnchors(zeke, madeId, anchorAsked(zeke))).toEqual({
      slideId: "slide-b",
      elementId: null,
      range: null,
    });
    await waitFor(() => expect(cardOf(madeId).getAttribute("aria-expanded")).toBe("true"));
    expect(within(cardOf(madeId)).getByText("On this slide")).toBeTruthy();
    expect(within(commentsPanel()).getByText("This slide · 2 open")).toBeTruthy();
  }, 20_000);

  it("keeps the text selected as the box opened while someone else types before it", async () => {
    const zeke = launch();
    const { user, main } = await openQ4();
    await waitFor(() => expect(pins()).toHaveLength(2));
    stage().focus();
    fireEvent.keyDown(stage(), { key: "Tab" });
    fireEvent.keyDown(stage(), { key: "Enter" });
    await within(main).findByRole("textbox", { name: "Text box" });
    await selectBoxText(13, 17);
    commentKey(within(main).getByRole("textbox", { name: "Text box" }));
    expect(within(draftBox()!).getByText("On “fast”")).toBeTruthy();
    await user.type(draftField(), "Fast how?");
    // While it is written, someone puts "Q4 " before the text.
    const room = someoneElse(zeke, (doc) => {
      const box: unknown = yElementsOf(doc, "slide-a").elements.get("el-text");
      const text: unknown = box instanceof Y.Map ? box.get("paragraphs") : undefined;
      if (!(text instanceof Y.Text)) throw new Error("No text.");
      text.insert(0, "Q4 ");
    });
    await waitFor(() => expect(stage().textContent).toContain("Q4 Revenue grew fast"));
    expect(draftBox()).toBeTruthy();
    await user.click(within(draftBox()!).getByRole("button", { name: "Comment" }));

    await waitFor(() => expect(callsOf(zeke, "createDocComment")).toHaveLength(1));
    // The anchor still names "fast", where it now stands.
    const update = applyDeckCommentAnchorToYDoc(room, anchorAsked(zeke), madeId);
    expect(update).not.toBeNull();
    expect(readDeckCommentAnchors(room).get(madeId)).toEqual({
      slideId: "slide-a",
      elementId: "el-text",
      range: { from: 16, to: 20 },
    });
  }, 20_000);

  it("closes when someone else deletes the object it is on, with nothing sent", async () => {
    const zeke = launch();
    const { user } = await openQ4();
    await waitFor(() => expect(pins()).toHaveLength(2));
    selectShape();
    commentKey(stage());
    await user.type(draftField(), "Bigger?");
    someoneElse(zeke, (doc) => {
      const { elements, order } = yElementsOf(doc, "slide-a");
      elements.delete("el-shape");
      order.delete(order.toArray().indexOf("el-shape"), 1);
    });
    await waitFor(() => expect(draftBox()).toBeNull());
    expect(callsOf(zeke, "createDocComment")).toHaveLength(0);
  }, 20_000);

  it("leaves ⌘Z typed in a reply to the reply, never the deck", async () => {
    const zeke = launch();
    const { user } = await openQ4();
    await waitFor(() => expect(pins()).toHaveLength(2));
    // A change the deck could undo: the shape moved a step.
    selectShape();
    fireEvent.keyDown(stage(), { key: "ArrowRight" });
    await waitFor(() => expect(zeke.docUpdates.length).toBeGreaterThan(0));
    const sent = zeke.docUpdates.length;

    await user.click(pin(1));
    const card = cardOf(shapeId).closest("article");
    if (!(card instanceof HTMLElement)) throw new Error("No thread.");
    const reply = within(card).getByRole("combobox", { name: "Reply" });
    await user.type(reply, "Looks good");
    expect(fireEvent.keyDown(reply, { key: "z", metaKey: true })).toBe(true);
    fireEvent.keyDown(reply, { key: "z", metaKey: true, shiftKey: true });
    fireEvent.keyDown(reply, { key: "y", ctrlKey: true });
    await settle();
    expect(zeke.docUpdates).toHaveLength(sent);

    // From the slide, ⌘Z still undoes the deck.
    stage().focus();
    fireEvent.keyDown(stage(), { key: "z", metaKey: true });
    await waitFor(() => expect(zeke.docUpdates.length).toBeGreaterThan(sent));
  }, 20_000);

  it("opens a resolved comment from the Inbox with the resolved ones shown", async () => {
    launch("edit", { inbox: inboxWith(doneId) });
    const { main } = await openFromInbox(doneId);
    await waitFor(() => expect(cardOf(doneId).getAttribute("aria-expanded")).toBe("true"));
    await waitFor(() => expect(document.activeElement).toBe(cardOf(doneId)));
    expect(
      within(commentsPanel())
        .getByRole("button", { name: "Hide resolved" })
        .getAttribute("aria-expanded"),
    ).toBe("true");
    expect(currentSlideNumber(main)).toBe(1);
  }, 20_000);
});

describe("A commenter starting a comment (C18)", () => {
  it("on text selected in a box opened to read, from the line's Comment", async () => {
    const zeke = launch("comment");
    const { user, main } = await openQ4();
    await waitFor(() => expect(pins()).toHaveLength(2));
    const bar = within(main).getByTestId("slides-role-bar");
    const comment = within(bar).getByRole("button", { name: "Comment" });
    expect(comment.hasAttribute("disabled")).toBe(true);
    stage().focus();
    fireEvent.keyDown(stage(), { key: "Tab" });
    expect(comment.hasAttribute("disabled")).toBe(false);
    fireEvent.keyDown(stage(), { key: "Enter" });
    const text = await within(main).findByRole("textbox", { name: "Text box" });
    expect(text.getAttribute("aria-readonly")).toBe("true");
    await selectBoxText(0, 7);
    await user.click(comment);
    expect(within(draftBox()!).getByText("On “Revenue”")).toBeTruthy();
    await user.type(draftField(), "Which revenue?");
    await user.click(within(draftBox()!).getByRole("button", { name: "Comment" }));

    await waitFor(() => expect(callsOf(zeke, "createDocComment")).toHaveLength(1));
    expect(callsOf(zeke, "createDocComment")[0]?.args[3]).toMatchObject({
      body: "Which revenue?",
      quote: "Revenue",
      anchor: { kind: "slide", slideId: "slide-a", elementId: "el-text" },
    });
    expect(roomAnchors(zeke, madeId, anchorAsked(zeke))).toEqual({
      slideId: "slide-a",
      elementId: "el-text",
      range: { from: 0, to: 7 },
    });
    await waitFor(() => expect(cardOf(madeId).getAttribute("aria-expanded")).toBe("true"));
    // Commenting never sends an edit of the deck.
    expect(zeke.docUpdates).toEqual([]);
  }, 20_000);

  it("on text selected from the keyboard in a box opened to read, with ⌥⌘M", async () => {
    const zeke = launch("comment");
    const { user, main } = await openQ4();
    await waitFor(() => expect(pins()).toHaveLength(2));
    stage().focus();
    fireEvent.keyDown(stage(), { key: "Tab" });
    fireEvent.keyDown(stage(), { key: "Enter" });
    const text = await within(main).findByRole("textbox", { name: "Text box" });
    // The text has the keys: Shift with the arrows extends the selection, as the browser does.
    expect(document.activeElement).toBe(text);
    expect(text.getAttribute("contenteditable")).toBe("true");
    await selectBoxText(0, 0);
    for (let step = 1; step <= 7; step += 1) {
      expect(fireEvent.keyDown(text, { key: "ArrowRight", shiftKey: true })).toBe(true);
      await selectBoxText(0, step);
    }
    // Typing over the selection changes nothing.
    expect(fireEvent.keyDown(text, { key: "x" })).toBe(false);
    expect(fireEvent.keyDown(text, { key: "Backspace" })).toBe(false);
    commentKey(text);
    expect(within(draftBox()!).getByText("On “Revenue”")).toBeTruthy();
    await user.type(draftField(), "Net or gross?{Meta>}{Enter}{/Meta}");

    await waitFor(() => expect(callsOf(zeke, "createDocComment")).toHaveLength(1));
    expect(callsOf(zeke, "createDocComment")[0]?.args[3]).toMatchObject({
      body: "Net or gross?",
      quote: "Revenue",
    });
    expect(roomAnchors(zeke, madeId, anchorAsked(zeke))).toEqual({
      slideId: "slide-a",
      elementId: "el-text",
      range: { from: 0, to: 7 },
    });
    expect(zeke.docUpdates).toEqual([]);
  }, 20_000);

  it("on an object with ⌥⌘M, and on a slide from its thumbnail's one item", async () => {
    const zeke = launch("comment");
    const { user, main } = await openQ4();
    await waitFor(() => expect(pins()).toHaveLength(2));
    selectShape();
    commentKey(stage());
    expect(within(draftBox()!).getByText("On the shape")).toBeTruthy();
    await user.type(draftField(), "Rounder?{Meta>}{Enter}{/Meta}");
    await waitFor(() => expect(callsOf(zeke, "createDocComment")).toHaveLength(1));
    expect(callsOf(zeke, "createDocComment")[0]?.args[3]).toMatchObject({
      anchor: { kind: "slide", slideId: "slide-a", elementId: "el-shape" },
    });

    await user.click(within(main).getByRole("button", { name: "More for slide 2" }));
    const menu = await screen.findByRole("menu");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["Comment on slide"]);
    await user.click(within(menu).getByRole("menuitem", { name: "Comment on slide" }));
    await waitFor(() => expect(draftBox()).toBeTruthy());
    expect(currentSlideNumber(main)).toBe(2);
    await user.type(draftField(), "Good slide{Meta>}{Enter}{/Meta}");
    await waitFor(() => expect(callsOf(zeke, "createDocComment")).toHaveLength(2));
    expect(callsOf(zeke, "createDocComment")[1]?.args[3]).toMatchObject({
      anchor: { kind: "slide", slideId: "slide-b" },
    });
    expect(callsOf(zeke, "createDocComment")[1]?.args[3]).not.toHaveProperty("anchor.elementId");
    expect(zeke.docUpdates).toEqual([]);
  }, 20_000);
});

describe("No new comment", () => {
  it("for a viewer: ⌥⌘M does nothing and no thumbnail has a menu", async () => {
    const zeke = launch("view");
    const { main } = await openQ4();
    stage().focus();
    const event = commentKey(stage());
    expect(event).toBe(true);
    expect(draftBox()).toBeNull();
    expect(within(main).queryByRole("button", { name: /^More for slide/ })).toBeNull();
    fireEvent.contextMenu(railButtons(main)[0]!);
    expect(screen.queryByRole("menuitem", { name: "Comment on slide" })).toBeNull();
    expect(within(main).getByTestId("slides-role-bar").textContent).not.toContain("Alt+Ctrl+M");
    expect(callsOf(zeke, "createDocComment")).toHaveLength(0);
  }, 20_000);

  it("on a private deck: no Comment in Format or the thumbnail's menu, and ⌥⌘M does nothing", async () => {
    launch("edit", { inSpace: false });
    const user = userEvent.setup();
    await openDocsPlace(user);
    const privateList = within(docsNav()).getByRole("list", { name: "Private" });
    await user.click(within(privateList).getByRole("button", { name: "Q4 business review" }));
    const main = await editorOf(await screen.findByRole("main", { name: "Q4 business review" }));
    selectShape();
    expect(arrangeComment(main)).toBeNull();
    expect(commentKey(stage())).toBe(true);
    expect(draftBox()).toBeNull();
    await user.click(within(main).getByRole("button", { name: "More for slide 1" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).queryByRole("menuitem", { name: "Comment on slide" })).toBeNull();
  }, 20_000);

  it("in Studio's Slides editor", async () => {
    const session = createStudioSlidesSession({
      assets: [],
      deck,
      versionId: "ver-1",
      versionNumber: 1,
      canEdit: true,
      save: async () => savedAnswer(2, [], "ver-2"),
      requestLatest: () => undefined,
      importImage: refuseSlidesImages,
      saveDelayMs: 0,
    });
    render(
      <StudioSlidesEditor
        session={session}
        title="Q4 business review"
        charts={[]}
        resolvedAssets={{}}
        output={fakeSlidesOutput()}
        busy={false}
      />,
    );
    const user = userEvent.setup();
    selectShape();
    expect(arrangeComment(document.body)).toBeNull();
    expect(commentKey(stage())).toBe(true);
    expect(draftBox()).toBeNull();
    await user.click(screen.getByRole("button", { name: "More for slide 1" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).queryByRole("menuitem", { name: "Comment on slide" })).toBeNull();
  });
});
