// @vitest-environment jsdom
import {
  applyWorkbookCommentAnchorToYDoc,
  type WorkbookCommentAnchorCells,
  workbookToYjsUpdate,
  writeWorkbookToYDoc,
} from "@zeke/doc-format/workbookEditing";
import type { InboxViewEncoded, MembersViewEncoded, WorkspaceRole } from "@zeke/shared";
import { type StudioSheetsWorkbook, studioSheetsSchemaVersion } from "@zeke/shared/studioSheets";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { DocEncoded } from "../src/docsIpc.ts";
import { keepCommentDraftsOf } from "../src/renderer/lib/commentDrafts.ts";
import { App } from "../src/renderer/App.tsx";
import { makeSpaceWorkbook } from "../src/renderer/lib/spaceWorkbook.ts";
import {
  channelsView,
  docsNav,
  engineDocs,
  engineId,
  installEditorShims,
  oneAccount,
  openDocsPlace,
  openDocsSidebar,
  workspacesAs,
} from "./docsFixtures.tsx";
import { commentUuid, fakeComment, fakeDoc, fakeVersion } from "./fakeDocs.ts";
import { adaSpaces, fakeSpaceDetails, fakeSpaceSummary } from "./fakeSpaces.ts";
import { adaAccount, emptyMembers, installDialogShims, stubZeke } from "./fakeZeke.tsx";
import { docCommentItem } from "./inboxFakes.ts";
import { stubWindowWidth } from "./windowWidth.ts";

/**
 * Comments on a Space workbook's cells and ranges in its page (#440;
 * boards D26, B13, B14, C18, F31a): the header's Comments button with
 * the open count, clay corners, a new comment on a cell or a range (⌥⌘M,
 * the right-click menu, the commenter's Comment), reply, resolve and `@`,
 * "This sheet" and "All sheets", a thread picked on another sheet bringing
 * its cells, renamed and deleted sheets, and an Inbox comment. A viewer, a
 * private workbook and an older version show nothing of them, and a viewer
 * or a private workbook never asks for them. In a narrow window the
 * comments are a 280 px drawer over the grid, shut until asked for.
 */

installDialogShims();
installEditorShims();

afterEach(() => {
  cleanup();
  keepCommentDraftsOf([]);
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const q1 = "60000000-0000-4000-8000-000000000001";
const sheetDocId = "d-fy27";
const title = "FY27 revenue model";

const workbook: StudioSheetsWorkbook = {
  schemaVersion: studioSheetsSchemaVersion,
  sheets: [
    {
      sheetId: "s-model",
      name: "Model",
      index: 0,
      cells: {
        A1: { input: "Line" },
        E1: { input: "Q4" },
        A5: { input: "Services" },
        E5: { input: "480" },
      },
    },
    { sheetId: "s-hiring", name: "Hiring", index: 1, cells: { A1: { input: "Role" } } },
  ],
  charts: [],
};

// Past the ids the fake gives the comments a test makes (1, 2, …).
const cellId = commentUuid(101);
const rangeId = commentUuid(102);
const hiringId = commentUuid(103);
const goneId = commentUuid(104);
const doneId = commentUuid(105);
/** The first comment a test makes, as the fake numbers it. */
const madeId = commentUuid(1);

const comments = [
  fakeComment(cellId, sheetDocId, {
    authorId: adaAccount.id,
    authorName: "Ada Lovelace",
    quote: "480",
    body: "Check this number",
  }),
  fakeComment(rangeId, sheetDocId, { quote: "B2:D4", body: "Totals look off" }),
  fakeComment(hiringId, sheetDocId, { quote: "Role", body: "Who owns hiring?" }),
  fakeComment(goneId, sheetDocId, { quote: "$480", body: "From a sheet since deleted" }),
  fakeComment(doneId, sheetDocId, {
    quote: "G7",
    body: "Fixed",
    resolvedAt: "2026-12-11T11:00:00.000Z",
    resolvedByUserId: "u-grace",
    resolvedByName: "Grace Hopper",
  }),
];

const anchorsOf: ReadonlyArray<readonly [string, WorkbookCommentAnchorCells]> = [
  [cellId, { sheetId: "s-model", start: "E5" }],
  [rangeId, { sheetId: "s-model", start: "B2", end: "D4" }],
  [hiringId, { sheetId: "s-hiring", start: "A1" }],
  [doneId, { sheetId: "s-model", start: "G7" }],
];

/** The workbook as the room has it, each comment anchored where it stands (but the gone one's). */
const snapshot = (() => {
  const ydoc = new Y.Doc();
  writeWorkbookToYDoc(ydoc, workbook);
  for (const [commentId, anchor] of anchorsOf) {
    if (applyWorkbookCommentAnchorToYDoc(ydoc, anchor, commentId) === null) {
      throw new Error("The anchor was refused.");
    }
  }
  return Y.encodeStateAsUpdate(ydoc);
})();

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
const version = fakeVersion(
  "50000000-0000-4000-8000-000000000001",
  sheetDocId,
  1,
  base64Of(workbookToYjsUpdate(workbook)),
  { title, createdAt: "2026-12-10T08:15:00.000Z" },
);

/** An Inbox with one comment of the workbook's. */
const inboxWith = (commentId: string): InboxViewEncoded => ({
  _tag: "InboxView",
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    filter: "all",
    unreadsOnly: false,
    items: [docCommentItem(commentId, sheetDocId, { docTitle: title })],
    unreadCount: 1,
    hasMore: false,
    loadingMore: false,
    status: "loaded",
    error: null,
    markingAllRead: false,
  },
});

const launch = (
  role: DocEncoded["role"] = "edit",
  { inSpace = true, inbox }: { inSpace?: boolean; inbox?: InboxViewEncoded } = {},
) => {
  const fy27 = fakeDoc(sheetDocId, title, {
    kind: "sheets",
    ...(inSpace ? { spaceId: q1, isShared: true } : {}),
    role,
  });
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(),
    members: membersView,
    docs: engineDocs([fy27]),
    spaces: adaSpaces([fakeSpaceSummary(q1, "Q1 planning", { role, memberCount: 2 })]),
    spaceHomes: { [q1]: fakeSpaceDetails(q1, "Q1 planning", { role }) },
    openDocSnapshot: (id) => (id === sheetDocId ? snapshot : undefined),
    openState: (base) => ({ ...base, role, canEdit: role === "edit", synced: true }),
    comments,
    versions: [version],
    ...(inbox === undefined ? {} : { inbox }),
  });
  render(<App />);
  return zeke;
};

const gridOf = (main: HTMLElement, name = "Model") =>
  within(main).findByRole("grid", { name: `Spreadsheet ${name}` });

const openSheet = async ({ narrow = false }: { narrow?: boolean } = {}) => {
  const user = userEvent.setup();
  await (narrow ? openDocsSidebar(user) : openDocsPlace(user));
  const spaces = within(docsNav()).getByRole("list", { name: "Spaces" });
  await user.click(within(spaces).getByRole("button", { name: /^Q1 planning/ }));
  const home = await screen.findByRole("main", { name: "Q1 planning" });
  await user.click(within(home).getByRole("button", { name: /FY27 revenue model/ }));
  const main = await screen.findByRole("main", { name: title });
  await gridOf(main);
  return { user, main };
};

/** Opens the workbook from the Inbox's card for comment `commentId`. */
const openFromInbox = async (commentId: string) => {
  const user = userEvent.setup();
  const places = await screen.findByRole("navigation", { name: "Places" });
  await user.click(within(places).getByRole("button", { name: /^Inbox/ }));
  const list = await screen.findByRole("navigation", { name: "Inbox" });
  const item = list.querySelector<HTMLElement>(`[data-inbox-item="doc_comment:${commentId}"]`);
  if (item === null) throw new Error("No Inbox card.");
  await user.click(item);
  const main = await screen.findByRole("main", { name: title });
  return { user, main };
};

const header = (main: HTMLElement) => {
  const found = main.querySelector("header");
  if (found === null) throw new Error("No header");
  return found;
};
const commentsButton = (main: HTMLElement) =>
  within(header(main)).queryByRole("button", { name: /^Comments/ });
const panel = () => screen.queryByRole("complementary", { name: "Comments" });
const shownPanel = () => {
  const found = panel();
  if (found === null) throw new Error("The comments are not shown.");
  return found;
};
const cardOf = (commentId: string) => {
  const card = shownPanel().querySelector<HTMLElement>(`[data-comment-card="${commentId}"]`);
  if (card === null) throw new Error(`No card for ${commentId}.`);
  return card;
};
const cell = (ref: string) => {
  const found = document.querySelector<HTMLElement>(`td[data-cell-ref="${ref}"]`);
  if (found === null) throw new Error(`No cell ${ref}`);
  return found;
};
const corners = () =>
  [...document.querySelectorAll<HTMLElement>("[data-comment-corner]")].map(
    (each) => each.dataset["commentCorner"],
  );
const corner = (ref: string) => {
  const found = cell(ref).querySelector<HTMLElement>(`[data-comment-corner="${ref}"]`);
  if (found === null) throw new Error(`No corner on ${ref}`);
  return found;
};
const selectedRefs = () =>
  [...document.querySelectorAll<HTMLElement>('td[aria-selected="true"]')].map(
    (each) => each.dataset["cellRef"],
  );
const draftBox = () => screen.queryByRole("region", { name: "New comment" });
const commentKey = (target: Element) =>
  fireEvent.keyDown(target, { key: "µ", code: "KeyM", altKey: true, metaKey: true });
const callsOf = (zeke: ReturnType<typeof stubZeke>, name: string) =>
  zeke.docCalls.filter((call) => call.name === name);
const waitForButton = (main: HTMLElement) =>
  waitFor(() => {
    const found = commentsButton(main);
    if (found === null) throw new Error("No Comments button yet.");
    return found;
  });

/** Someone else's change, made in the room's copy and relayed to the window. */
const fromRoom = (zeke: ReturnType<typeof stubZeke>, change: (room: Y.Doc) => void) => {
  const room = new Y.Doc();
  Y.applyUpdate(room, snapshot);
  const before = Y.encodeStateVector(room);
  change(room);
  const update = Y.encodeStateAsUpdate(room, before);
  act(() => zeke.pushDocSessionEvent({ kind: "update", sessionId: "s-1", update }));
};

/** Starts a comment on the selected cell. */
const commentOnSelected = async () => {
  commentKey(await screen.findByRole("grid", { name: "Spreadsheet Model" }));
  return screen.findByRole<HTMLTextAreaElement>("combobox", { name: "Comment" });
};

describe("An editor's comments on a Space workbook (D26, B13, B14)", () => {
  it("counts the open threads on the header's button, between History and Share, and draws clay corners", async () => {
    const zeke = launch();
    const { user, main } = await openSheet();
    await waitFor(() =>
      expect(commentsButton(main)?.getAttribute("aria-label")).toBe("Comments, 4 open"),
    );
    expect(callsOf(zeke, "listDocComments")).toHaveLength(1);
    const order = within(header(main))
      .getAllByRole("button")
      .map((each) => each.getAttribute("aria-label") ?? each.textContent);
    expect(order.indexOf("Comments, 4 open")).toBe(order.indexOf("History") + 1);
    expect(order.indexOf("Share")).toBe(order.indexOf("Comments, 4 open") + 1);
    // An editor's open shut at first; open threads only, a range's on its top-right cell.
    expect(panel()).toBeNull();
    await waitFor(() =>
      expect(corners().toSorted((a, b) => (a ?? "").localeCompare(b ?? ""))).toEqual(["D2", "E5"]),
    );
    expect(corner("E5").querySelector("span")?.className).toContain("border-t-clay");

    const button = commentsButton(main)!;
    await user.click(button);
    expect(button.getAttribute("aria-pressed")).toBe("true");
    expect(shownPanel().className).toContain("w-[296px]");
    expect(within(shownPanel()).getByText("This sheet · 2 open")).toBeTruthy();
    await user.click(within(shownPanel()).getByRole("button", { name: "All sheets" }));
    expect(within(shownPanel()).getByText("All sheets · 4 open")).toBeTruthy();
    expect(within(shownPanel()).getByRole("region", { name: "Hiring" })).toBeTruthy();
    const gone = within(shownPanel()).getByRole("region", { name: "Not on a sheet" });
    expect(within(gone).getByText("$480")).toBeTruthy();
    await user.click(within(shownPanel()).getByRole("button", { name: "This sheet" }));
    expect(within(shownPanel()).getByText("This sheet · 2 open")).toBeTruthy();

    await user.click(within(shownPanel()).getByRole("button", { name: "Close comments" }));
    expect(panel()).toBeNull();
    expect(button.getAttribute("aria-pressed")).toBe("false");
  }, 20_000);

  it("keeps a reply and a new comment not sent yet while the workbook is closed", async () => {
    launch();
    const { user, main } = await openSheet();
    await user.click(await waitForButton(main));
    await user.click(cardOf(cellId));
    await user.type(screen.getByRole("combobox", { name: "Reply" }), "Half a reply");
    await user.type(await commentOnSelected(), "Half a comment");
    const spaces = within(docsNav()).getByRole("list", { name: "Spaces" });
    await user.click(within(spaces).getByRole("button", { name: /^Q1 planning/ }));
    const home = await screen.findByRole("main", { name: "Q1 planning" });
    await user.click(within(home).getByRole("button", { name: /FY27 revenue model/ }));
    const again = await screen.findByRole("main", { name: title });
    await gridOf(again);
    await user.click(await waitForButton(again));
    await user.click(cardOf(cellId));
    expect(screen.getByRole("combobox", { name: "Reply" })).toHaveProperty("value", "Half a reply");
    expect((await commentOnSelected()).value).toBe("Half a comment");
  }, 20_000);

  it("never shows History and the comments at once, and History drops a comment being written", async () => {
    launch();
    const { user, main } = await openSheet();
    const button = await waitForButton(main);
    fireEvent.pointerDown(cell("C3"), { button: 0 });
    commentKey(await gridOf(main));
    expect(draftBox()).toBeTruthy();
    expect(button.getAttribute("aria-pressed")).toBe("true");

    await user.click(within(header(main)).getByRole("button", { name: "History" }));
    await screen.findByRole("complementary", { name: "History" });
    expect(panel()).toBeNull();
    expect(button.getAttribute("aria-pressed")).toBe("false");

    await user.click(button);
    expect(screen.queryByRole("complementary", { name: "History" })).toBeNull();
    expect(panel()).toBeTruthy();
    // The box was dropped with the comments.
    expect(draftBox()).toBeNull();
  }, 20_000);

  it("opens a thread from its corner, framing its cells", async () => {
    launch();
    const { user } = await openSheet();
    await waitFor(() => expect(corners()).toContain("D2"));
    await user.click(corner("D2"));
    await waitFor(() => expect(cardOf(rangeId).getAttribute("aria-expanded")).toBe("true"));
    const frame = cell("B2").querySelector<HTMLElement>('[data-testid="sheet-comment-frame"]');
    expect(frame?.className).toContain("bg-clay/[0.08]");
    expect(frame?.className).toContain("border-foreground");
    expect(corner("D2").dataset["active"]).toBe("true");
  }, 20_000);

  it("comments on a cell with ⌥⌘M and a mention, then opens at the new thread", async () => {
    const zeke = launch();
    const { user, main } = await openSheet();
    await waitForButton(main);
    fireEvent.pointerDown(cell("E5"), { button: 0 });
    commentKey(await gridOf(main));
    const box = draftBox()!;
    expect(within(box).getByText("E5 · Services, Q4")).toBeTruthy();
    const field = within(box).getByRole("combobox", { name: "Comment" });
    await waitFor(() => expect(document.activeElement).toBe(field));
    await user.type(field, "Ask @Gr");
    await user.click(within(box).getByRole("option", { name: "Grace Hopper" }));
    await user.type(field, "please");
    await user.click(within(box).getByRole("button", { name: "Comment" }));

    await waitFor(() => expect(callsOf(zeke, "createDocComment")).toHaveLength(1));
    expect(callsOf(zeke, "createDocComment")[0]?.args).toEqual([
      adaAccount.id,
      engineId,
      sheetDocId,
      {
        body: "Ask @Grace Hopper please",
        quote: "480",
        anchor: { kind: "cell", sheetId: "s-model", start: "E5" },
        mentionedUserIds: ["u-grace"],
      },
    ]);
    await waitFor(() => expect(draftBox()).toBeNull());
    expect(commentsButton(main)?.getAttribute("aria-pressed")).toBe("true");
    // The room anchors it where it was asked to: it shows selected on its cell.
    fromRoom(zeke, (room) => {
      applyWorkbookCommentAnchorToYDoc(room, { sheetId: "s-model", start: "E5" }, madeId);
    });
    await waitFor(() => expect(cardOf(madeId).getAttribute("aria-expanded")).toBe("true"));
    expect(corner("E5").getAttribute("aria-label")).toBe("2 comments on E5");
    expect(corner("E5").dataset["active"]).toBe("true");
    expect(commentsButton(main)?.getAttribute("aria-label")).toBe("Comments, 5 open");
    // Nothing of the workbook was written by the window.
    expect(zeke.docUpdates).toEqual([]);
  }, 20_000);

  it("brings a comment sent from another sheet back to its cells, so This sheet still shows it", async () => {
    const zeke = launch();
    const { user, main } = await openSheet();
    await waitForButton(main);
    fireEvent.pointerDown(cell("E5"), { button: 0 });
    commentKey(await gridOf(main));
    await waitFor(() => expect(draftBox()).not.toBeNull());

    // The box stays open while the person looks at another sheet.
    await user.click(within(main).getByRole("tab", { name: /Hiring/ }));
    await gridOf(main, "Hiring");
    const box = draftBox()!;
    expect(within(box).getByText("E5 · Services, Q4")).toBeTruthy();
    await user.type(within(box).getByRole("combobox", { name: "Comment" }), "Check this");
    await user.click(within(box).getByRole("button", { name: "Comment" }));

    await waitFor(() => expect(callsOf(zeke, "createDocComment")).toHaveLength(1));
    await gridOf(main, "Model");
    await waitFor(() => expect(selectedRefs()).toEqual(["E5"]));
    fromRoom(zeke, (room) => {
      applyWorkbookCommentAnchorToYDoc(room, { sheetId: "s-model", start: "E5" }, madeId);
    });
    await waitFor(() => expect(cardOf(madeId).getAttribute("aria-expanded")).toBe("true"));
    expect(within(shownPanel()).getByText("This sheet · 3 open")).toBeTruthy();
  }, 20_000);

  it("leaves another sheet and a later box alone when a comment cancelled while it was sent is made", async () => {
    const zeke = launch();
    const { user, main } = await openSheet();
    await waitForButton(main);
    // The first comment waits for the room until the test lets it through.
    const through = Promise.withResolvers<void>();
    const send = window.zeke.createDocComment.bind(window.zeke);
    const asked = vi
      .spyOn(window.zeke, "createDocComment")
      .mockImplementationOnce(async (...args) => {
        await through.promise;
        return send(...args);
      });
    fireEvent.pointerDown(cell("E5"), { button: 0 });
    commentKey(await gridOf(main));
    await user.type(within(draftBox()!).getByRole("combobox", { name: "Comment" }), "First");
    await user.click(within(draftBox()!).getByRole("button", { name: "Comment" }));
    expect(asked).toHaveBeenCalledTimes(1);
    await user.click(within(draftBox()!).getByRole("button", { name: "Cancel" }));
    expect(draftBox()).toBeNull();

    await user.click(within(main).getByRole("tab", { name: /Hiring/ }));
    const hiring = await gridOf(main, "Hiring");
    fireEvent.pointerDown(cell("B3"), { button: 0 });
    commentKey(hiring);
    const field = within(draftBox()!).getByRole("combobox", { name: "Comment" });
    await user.type(field, "Second thought");
    await act(async () => {
      through.resolve();
      await through.promise;
    });
    await waitFor(() => expect(callsOf(zeke, "createDocComment")).toHaveLength(1));

    // Made, but the sheet, its selection and the box being written stay as they were.
    expect(await gridOf(main, "Hiring")).toBeTruthy();
    expect(selectedRefs()).toEqual(["B3"]);
    const box = draftBox()!;
    expect(within(box).getByText(/^B3/)).toBeTruthy();
    expect(within(box).getByRole<HTMLTextAreaElement>("combobox", { name: "Comment" }).value).toBe(
      "Second thought",
    );
  }, 20_000);

  it("comments on a range from the right-click menu, and drops the box on Cancel", async () => {
    const zeke = launch();
    const { user, main } = await openSheet();
    await waitForButton(main);
    fireEvent.pointerDown(cell("B6"), { button: 0 });
    fireEvent.pointerEnter(cell("C8"));
    fireEvent.pointerUp(window);
    fireEvent.contextMenu(cell("C7"));
    await user.click(
      within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Comment" }),
    );
    const box = await waitFor(() => {
      const found = draftBox();
      if (found === null) throw new Error("No box yet.");
      return found;
    });
    expect(within(box).getByText("B6:C8")).toBeTruthy();
    await user.type(within(box).getByRole("combobox", { name: "Comment" }), "Sum these");
    await user.click(within(box).getByRole("button", { name: "Comment" }));
    await waitFor(() =>
      expect(callsOf(zeke, "createDocComment")[0]?.args[3]).toMatchObject({
        quote: "B6:C8",
        anchor: { kind: "cell", sheetId: "s-model", start: "B6", end: "C8" },
      }),
    );

    // Another box, cancelled: nothing more is sent.
    fireEvent.pointerDown(cell("A2"), { button: 0 });
    commentKey(await gridOf(main));
    await user.click(within(draftBox()!).getByRole("button", { name: "Cancel" }));
    expect(draftBox()).toBeNull();
    expect(callsOf(zeke, "createDocComment")).toHaveLength(1);
  }, 20_000);

  it("replies, resolves and reopens, as in Docs", async () => {
    const zeke = launch();
    const { user, main } = await openSheet();
    await waitFor(() => expect(corners()).toContain("E5"));
    await user.click(corner("E5"));
    const card = cardOf(cellId).closest("article");
    if (!(card instanceof HTMLElement)) throw new Error("No thread.");
    await user.type(within(card).getByRole("combobox", { name: "Reply" }), "Agreed{Enter}");
    await waitFor(() => expect(callsOf(zeke, "replyToDocComment")).toHaveLength(1));

    await user.click(within(card).getByRole("button", { name: "Resolve" }));
    await waitFor(() =>
      expect(callsOf(zeke, "setDocCommentResolved")[0]?.args).toEqual([
        adaAccount.id,
        engineId,
        sheetDocId,
        cellId,
        true,
      ]),
    );
    // Resolved: its corner goes, and the count drops.
    await waitFor(() => expect(corners()).toEqual(["D2"]));
    await waitFor(() =>
      expect(commentsButton(main)?.getAttribute("aria-label")).toBe("Comments, 3 open"),
    );

    await user.click(within(shownPanel()).getByRole("button", { name: /resolved on this sheet/ }));
    const resolved = cardOf(cellId).closest("article");
    if (!(resolved instanceof HTMLElement)) throw new Error("No resolved thread.");
    await user.click(within(resolved).getByRole("button", { name: /Reopen/ }));
    await waitFor(() => expect(callsOf(zeke, "setDocCommentResolved")[1]?.args[4]).toBe(false));
    await waitFor(() =>
      expect(corners().toSorted((a, b) => (a ?? "").localeCompare(b ?? ""))).toEqual(["D2", "E5"]),
    );
  }, 20_000);

  it("brings a thread's sheet and cells when picked, and only selects one no longer on a sheet", async () => {
    launch();
    const { user, main } = await openSheet();
    await user.click(await waitForButton(main));
    await user.click(within(shownPanel()).getByRole("button", { name: "All sheets" }));

    await user.click(cardOf(hiringId));
    await gridOf(main, "Hiring");
    await waitFor(() => expect(selectedRefs()).toEqual(["A1"]));

    await user.click(cardOf(rangeId));
    await gridOf(main, "Model");
    await waitFor(() => expect(selectedRefs()).toHaveLength(9));
    expect(selectedRefs()).toContain("B2");
    expect(selectedRefs()).toContain("D4");

    await user.click(cardOf(goneId));
    expect(cardOf(goneId).getAttribute("aria-expanded")).toBe("true");
    expect(await gridOf(main, "Model")).toBeTruthy();
    expect(selectedRefs()).toHaveLength(9);
  }, 20_000);

  it("keeps a thread on a renamed sheet, and lists a deleted sheet's thread with no place", async () => {
    const zeke = launch();
    const { user, main } = await openSheet();
    await user.click(await waitForButton(main));
    await user.click(within(shownPanel()).getByRole("button", { name: "All sheets" }));
    expect(within(shownPanel()).getByRole("region", { name: "Hiring" })).toBeTruthy();

    fromRoom(zeke, (room) => {
      makeSpaceWorkbook(room).apply([{ op: "rename_sheet", sheetId: "s-hiring", name: "People" }]);
    });
    await waitFor(() =>
      expect(within(shownPanel()).getByRole("region", { name: "People" })).toBeTruthy(),
    );
    expect(within(shownPanel()).queryByRole("region", { name: "Hiring" })).toBeNull();

    fromRoom(zeke, (room) => {
      makeSpaceWorkbook(room).apply([{ op: "delete_sheet", sheetId: "s-hiring" }]);
    });
    await waitFor(() =>
      expect(within(shownPanel()).queryByRole("region", { name: "People" })).toBeNull(),
    );
    const gone = within(shownPanel()).getByRole("region", { name: "Not on a sheet" });
    expect(gone.querySelector(`[data-comment-card="${hiringId}"]`)).not.toBeNull();
    await user.click(cardOf(hiringId));
    expect(cardOf(hiringId).getAttribute("aria-expanded")).toBe("true");
    expect(await gridOf(main, "Model")).toBeTruthy();
  }, 20_000);

  it("opens an Inbox comment at its sheet and cells, selected", async () => {
    launch("edit", { inbox: inboxWith(hiringId) });
    const { main } = await openFromInbox(hiringId);
    await gridOf(main, "Hiring");
    await waitFor(() => expect(cardOf(hiringId).getAttribute("aria-expanded")).toBe("true"));
    await waitFor(() => expect(selectedRefs()).toEqual(["A1"]));
    expect(commentsButton(main)?.getAttribute("aria-pressed")).toBe("true");
  }, 20_000);

  it("never draws marks on an older version", async () => {
    launch();
    const { user, main } = await openSheet();
    await waitFor(() => expect(corners()).toHaveLength(2));
    await user.click(within(header(main)).getByRole("button", { name: "History" }));
    const history = await screen.findByRole("complementary", { name: "History" });
    await user.click(await within(history).findByRole("button", { name: /Version 1/ }));
    const preview = await within(main).findByRole("region", { name: `Version of ${title}` });
    expect(preview.querySelector("[data-comment-corner]")).toBeNull();
    expect(preview.querySelector('[data-testid="sheet-comment-frame"]')).toBeNull();
    expect(panel()).toBeNull();
  }, 20_000);
});

describe("A commenter's comments (C18, D26)", () => {
  it("has the Can comment line with Comment, the comments open at first, and no History", async () => {
    const zeke = launch("comment");
    const { user, main } = await openSheet();
    const bar = within(main).getByTestId("sheets-role-bar");
    expect(bar.textContent).toContain("Can comment");
    expect(bar.textContent).toContain("Select a cell or range, then Comment.");
    const comment = within(bar).getByRole("button", { name: "Comment" });
    expect(comment.getAttribute("aria-keyshortcuts")).toBeTruthy();
    expect(within(bar).getByRole("button", { name: "Filter column" })).toBeTruthy();
    expect(within(header(main)).queryByRole("button", { name: "History" })).toBeNull();
    // Faces, Comments, then Take a private copy.
    const order = within(header(main))
      .getAllByRole("button")
      .map((each) => each.getAttribute("aria-label") ?? each.textContent);
    expect(order.indexOf("Take a private copy")).toBe(order.indexOf("Comments, 4 open") + 1);

    await waitFor(() => expect(panel()).toBeTruthy());
    expect(commentsButton(main)?.getAttribute("aria-pressed")).toBe("true");

    fireEvent.pointerDown(cell("E5"), { button: 0 });
    await user.click(comment);
    const box = draftBox()!;
    expect(within(box).getByText("E5 · Services, Q4")).toBeTruthy();
    await user.type(within(box).getByRole("combobox", { name: "Comment" }), "Is this net?");
    await user.click(within(box).getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(callsOf(zeke, "createDocComment")).toHaveLength(1));

    // Typing over a cell still changes nothing.
    fireEvent.keyDown(await gridOf(main), { key: "7" });
    expect(screen.queryByTestId("sheet-cell-editor")).toBeNull();
    expect(zeke.docUpdates).toEqual([]);
  }, 20_000);
});

describe("No comments", () => {
  it("for a viewer: never asked for, no button, panel or corners, and an Inbox comment dropped", async () => {
    const zeke = launch("view", { inbox: inboxWith(cellId) });
    const { main } = await openFromInbox(cellId);
    await gridOf(main);
    await waitFor(() =>
      expect(within(main).getByTestId("sheets-role-bar").textContent).toContain("View only"),
    );
    expect(within(main).queryByRole("button", { name: "Comment" })).toBeNull();
    expect(commentsButton(main)).toBeNull();
    expect(panel()).toBeNull();
    expect(corners()).toEqual([]);
    fireEvent.pointerDown(cell("E5"), { button: 0 });
    commentKey(await gridOf(main));
    expect(draftBox()).toBeNull();
    expect(callsOf(zeke, "listDocComments")).toHaveLength(0);
  }, 20_000);

  it("on a private workbook outside a Space (A7)", async () => {
    const zeke = launch("edit", { inSpace: false });
    const user = userEvent.setup();
    await openDocsPlace(user);
    const privateList = within(docsNav()).getByRole("list", { name: "Private" });
    await user.click(within(privateList).getByRole("button", { name: title }));
    const main = await screen.findByRole("main", { name: title });
    await gridOf(main);
    await waitFor(() => expect(within(header(main)).getByText(/^Private to you/)).toBeTruthy());
    expect(commentsButton(main)).toBeNull();
    expect(panel()).toBeNull();
    expect(corners()).toEqual([]);
    fireEvent.contextMenu(cell("E5"));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(callsOf(zeke, "listDocComments")).toHaveLength(0);
  }, 20_000);
});

describe("Comments in a 900 px window (F31a)", () => {
  it("are a 280 px drawer, shut at first even for a commenter, closed with Escape or ✕", async () => {
    stubWindowWidth(900);
    launch("comment");
    const { user, main } = await openSheet({ narrow: true });
    const bar = within(main).getByTestId("sheets-role-bar");
    expect(within(bar).getByRole("button", { name: "Comment" })).toBeTruthy();
    expect(within(bar).getByText("Select a cell or range, then Comment.").className).toContain(
      "truncate",
    );
    const button = await waitForButton(main);
    expect(button.className).toContain("h-[30px]");
    expect(panel()).toBeNull();

    await user.click(button);
    expect(shownPanel().className).toContain("w-[280px]");
    expect(shownPanel().parentElement?.className).toContain("absolute");
    fireEvent.keyDown(shownPanel(), { key: "Escape" });
    expect(panel()).toBeNull();

    await user.click(button);
    await user.click(within(shownPanel()).getByRole("button", { name: "Close comments" }));
    expect(panel()).toBeNull();
    expect(button.getAttribute("aria-pressed")).toBe("false");
  }, 20_000);

  it("keeps an editor's Comments in the header while History folds into ⋯", async () => {
    stubWindowWidth(900);
    launch();
    const { user, main } = await openSheet({ narrow: true });
    const button = await waitForButton(main);
    expect(within(header(main)).queryByRole("button", { name: "History" })).toBeNull();
    await user.click(button);
    expect(shownPanel().className).toContain("w-[280px]");

    // Escape in a comment's box drops the box, not the drawer.
    fireEvent.pointerDown(cell("C3"), { button: 0 });
    commentKey(await gridOf(main));
    const field = within(draftBox()!).getByRole("combobox", { name: "Comment" });
    fireEvent.keyDown(field, { key: "Escape" });
    expect(draftBox()).toBeNull();
    expect(panel()).toBeTruthy();

    await user.click(within(header(main)).getByRole("button", { name: "Sheet options" }));
    await user.click(await screen.findByRole("menuitem", { name: "History" }));
    expect(await screen.findByRole("complementary", { name: "History" })).toBeTruthy();
    expect(panel()).toBeNull();
  }, 20_000);
});
