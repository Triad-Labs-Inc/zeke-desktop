// @vitest-environment jsdom
import {
  applyDeckCommentAnchorToYDoc,
  deckCommentAnchorFor,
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
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { DocEncoded } from "../src/docsIpc.ts";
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

const shapeId = commentUuid(1);
const textId = commentUuid(2);
const planId = commentUuid(3);
const goneId = commentUuid(4);
const doneId = commentUuid(5);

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

/** The deck as the room has it, with each comment's anchor but the one whose target is gone. */
const deckSnapshot = (): Uint8Array => {
  const ydoc = new Y.Doc();
  writeDeckToYDoc(ydoc, deck);
  const anchor = (commentId: string, target: Parameters<typeof deckCommentAnchorFor>[1]) => {
    const found = deckCommentAnchorFor(ydoc, target);
    if (found === null) throw new Error("No such target.");
    if (applyDeckCommentAnchorToYDoc(ydoc, found, commentId) === null) {
      throw new Error("The anchor was refused.");
    }
  };
  anchor(textId, { slideId: "slide-a", elementId: "el-text", from: 8, to: 12 });
  anchor(shapeId, { slideId: "slide-a", elementId: "el-shape" });
  anchor(planId, { slideId: "slide-b", elementId: "el-plan" });
  anchor(doneId, { slideId: "slide-a", elementId: "el-shape" });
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
  { inSpace = true, inbox }: { inSpace?: boolean; inbox?: InboxViewEncoded } = {},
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
    openDocSnapshot: (id) => (id === deckId ? snapshot : undefined),
    openState: (base) => ({ ...base, role, canEdit: role === "edit", synced: true }),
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
    launch("edit", {
      inbox: {
        _tag: "InboxView",
        workspace: {
          accountId: adaAccount.id,
          workspaceId: engineId,
          filter: "all",
          unreadsOnly: false,
          items: [docCommentItem(planId, deckId, { docTitle: "Q4 business review" })],
          unreadCount: 1,
          hasMore: false,
          loadingMore: false,
          status: "loaded",
          error: null,
          markingAllRead: false,
        },
      },
    });
    const user = userEvent.setup();
    const places = await screen.findByRole("navigation", { name: "Places" });
    await user.click(within(places).getByRole("button", { name: /^Inbox/ }));
    const list = await screen.findByRole("navigation", { name: "Inbox" });
    const item = list.querySelector<HTMLElement>(`[data-inbox-item="doc_comment:${planId}"]`);
    if (item === null) throw new Error("No Inbox card.");
    await user.click(item);
    const main = await editorOf(await screen.findByRole("main", { name: "Q4 business review" }));
    await waitFor(() => expect(currentSlideNumber(main)).toBe(2));
    await waitFor(() => expect(cardOf(planId).getAttribute("aria-expanded")).toBe("true"));
    await waitFor(() => expect(document.activeElement).toBe(cardOf(planId)));
    expect(commentsButton(main)?.getAttribute("aria-pressed")).toBe("true");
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
