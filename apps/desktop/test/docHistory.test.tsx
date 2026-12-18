// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { commentMarkAttrKey, docYjsFragmentName } from "@zeke/doc-format";
import { docImageUrl } from "@zeke/shared/docImageRules";
import { docMediaFormatVersion, docFormatVersion } from "@zeke/shared/docRules";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { DocEncoded, DocSessionState } from "../src/docsIpc.ts";
import { App } from "../src/renderer/App.tsx";
import {
  channelsView,
  engineDocs,
  engineId,
  installEditorShims,
  oneAccount,
  openDocsPlace,
  workspacesAs,
} from "./docsFixtures.tsx";
import { commentUuid, fakeComment, fakeDoc, fakeLinkPreview, fakeVersion } from "./fakeDocs.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";

installDialogShims();
installEditorShims();

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/**
 * A doc's History (`doc-history-panel.tsx`, `useDocVersions`): who may
 * edit the doc (never a commenter or viewer) lists its kept versions, views one read-only from a
 * `Y.Doc` of its own, goes back to the live doc as it was, and opens a
 * version as a new Private doc. Nothing restores a version over the doc.
 */

const docId = "d-board";
const markedId = commentUuid(201);

/** A doc's whole Yjs state, base64: one paragraph of `text`, optionally under a comment mark. */
function stateOf(text: string, commentId: string | null = null) {
  const ydoc = new Y.Doc();
  const paragraph = new Y.XmlElement("paragraph");
  const run = new Y.XmlText();
  run.insert(0, text, commentId === null ? {} : { [commentMarkAttrKey(commentId)]: { commentId } });
  paragraph.insert(0, [run]);
  ydoc.getXmlFragment(docYjsFragmentName).insert(0, [paragraph]);
  return Y.encodeStateAsUpdate(ydoc);
}

const base64Of = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

const versionId = (n: number) => `50000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const newer = fakeVersion(versionId(2), docId, 2, base64Of(stateOf("Second draft")), {
  title: "Board update",
  createdAt: "2026-12-11T09:30:00.000Z",
});
const older = fakeVersion(versionId(1), docId, 1, base64Of(stateOf("First draft", markedId)), {
  title: "Board draft",
  createdAt: "2026-12-10T08:15:00.000Z",
});

type Role = "owner" | DocEncoded["role"];

const board = (role: Role) =>
  role === "owner"
    ? fakeDoc(docId, "Board update")
    : fakeDoc(docId, "Board update", { isOwner: false, isShared: true, ownerId: "u-grace", role });

function setUp(
  role: Role,
  versions: ReadonlyArray<ReturnType<typeof fakeVersion>> = [newer, older],
) {
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(),
    docs: engineDocs([board(role)]),
    comments: [fakeComment(markedId, docId, { quote: "Live", body: "A note" })],
    versions,
  });
  return { zeke, user: userEvent.setup() };
}

/** Opens the board doc and waits for its live text, "Live text". */
async function openBoard(
  zeke: ReturnType<typeof stubZeke>,
  user: ReturnType<typeof userEvent.setup>,
) {
  const nav = await openDocsPlace(user);
  await user.click(within(nav).getByRole("button", { name: "Board update" }));
  const page = await screen.findByRole("main", { name: "Board update" });
  const body = await waitFor(() => {
    const element = page.querySelector<HTMLElement>(".ProseMirror");
    if (element === null) throw new Error("The doc's body did not render.");
    return element;
  });
  act(() =>
    zeke.pushDocSessionEvent({ kind: "update", sessionId: "s-1", update: stateOf("Live text") }),
  );
  await waitFor(() => expect(body.textContent).toBe("Live text"));
  return { page, body };
}

/** Opens History from the page bar's ⋯. */
async function openHistory(page: HTMLElement, user: ReturnType<typeof userEvent.setup>) {
  await user.click(within(page).getByRole("button", { name: "Doc options" }));
  const menu = await screen.findByRole("menu");
  await user.click(within(menu).getByRole("menuitem", { name: "Version history" }));
  return screen.findByRole("complementary", { name: "History" });
}

const versionButtons = (panel: HTMLElement) =>
  within(panel)
    .queryAllByRole("button")
    .filter((button) => button.textContent.includes("Version "));

const callsOf = (zeke: ReturnType<typeof stubZeke>, name: string) =>
  zeke.docCalls.filter((call) => call.name === name);

/** Nothing anywhere offers to put a version back over the doc. */
const expectNoRestore = () => {
  expect(screen.queryByRole("button", { name: /restore/i })).toBeNull();
  expect(screen.queryByRole("menuitem", { name: /restore/i })).toBeNull();
  expect(screen.queryByText(/restore/i)).toBeNull();
};

/** Main's session state for the board doc with `role`. */
const sessionAs = (role: DocEncoded["role"]): DocSessionState => ({
  sessionId: "s-1",
  accountId: adaAccount.id,
  workspaceId: engineId,
  docId,
  status: "live",
  role,
  canEdit: role === "edit",
  unsupportedFormat: false,
  synced: true,
  unsentCount: 0,
  unsentConflict: null,
  hasUnsentRescue: false,
  problem: null,
  sizeLimit: "under",
});

describe("Version history", () => {
  it.each<Role>(["owner", "edit"])(
    "opens from the page bar's menu for %s, listing versions newest first",
    async (role) => {
      const { zeke, user } = setUp(role);
      render(<App />);
      const { page } = await openBoard(zeke, user);
      const panel = await openHistory(page, user);
      await waitFor(() => expect(versionButtons(panel)).toHaveLength(2));
      const [first, second] = versionButtons(panel);
      expect(first?.textContent).toContain("Version 2");
      expect(second?.textContent).toContain("Version 1");
      // A version's title shows only where it differs from the doc's.
      expect(first?.textContent).not.toContain("Board update");
      expect(second?.textContent).toContain("Board draft");
      expect(callsOf(zeke, "listDocVersions")).toEqual([
        { name: "listDocVersions", args: [adaAccount.id, engineId, docId] },
      ]);
      expectNoRestore();
    },
  );

  it.each<Role>(["comment", "view"])(
    "is not offered to %s, who could otherwise read text removed before sharing",
    async (role) => {
      const { zeke, user } = setUp(role);
      render(<App />);
      const { page } = await openBoard(zeke, user);
      // A member with nothing to rename, move or delete gets no ⋯ at all.
      expect(within(page).queryByRole("button", { name: "Doc options" })).toBeNull();
      expect(screen.queryByRole("menuitem", { name: "Version history" })).toBeNull();
      expect(callsOf(zeke, "listDocVersions")).toEqual([]);
    },
  );

  it("closes History and the version shown at once when the role drops below edit", async () => {
    const { zeke, user } = setUp("edit");
    render(<App />);
    const { page, body } = await openBoard(zeke, user);
    const panel = await openHistory(page, user);
    await waitFor(() => expect(versionButtons(panel)).toHaveLength(2));
    await user.click(versionButtons(panel)[1]!);
    await within(page).findByRole("region", { name: "Older version" });

    act(() => zeke.pushDocSessionEvent({ kind: "state", state: sessionAs("comment") }));
    expect(screen.queryByRole("complementary", { name: "History" })).toBeNull();
    expect(within(page).queryByRole("region", { name: "Older version" })).toBeNull();
    expect(page.querySelector(".ProseMirror")).toBe(body);
    expect(body.closest("[hidden]")).toBeNull();

    // Edit again: History stays closed until it is asked for.
    act(() => zeke.pushDocSessionEvent({ kind: "state", state: sessionAs("edit") }));
    expect(screen.queryByRole("complementary", { name: "History" })).toBeNull();
    await openHistory(page, user);
  });

  it("shows a version read-only from its own Y.Doc, then goes back to the live doc as it was", async () => {
    const { zeke, user } = setUp("edit");
    render(<App />);
    const { page, body } = await openBoard(zeke, user);
    const panel = await openHistory(page, user);
    await waitFor(() => expect(versionButtons(panel)).toHaveLength(2));
    const destroy = vi.spyOn(Y.Doc.prototype, "destroy");

    await user.click(versionButtons(panel)[1]!);
    const strip = await within(page).findByRole("region", { name: "Older version" });
    expect(strip.textContent).toContain("Viewing version from 10 Dec 2026");
    expect(versionButtons(panel)[1]?.getAttribute("aria-current")).toBe("true");
    expect(within(page).getByRole("heading", { level: 1, name: "Board draft" })).toBeTruthy();
    const preview = await waitFor(() => {
      const element = [...page.querySelectorAll<HTMLElement>(".ProseMirror")].find(
        (each) => each !== body,
      );
      if (element === undefined) throw new Error("The version did not render.");
      return element;
    });
    await waitFor(() => expect(preview.textContent).toBe("First draft"));
    expect(preview.getAttribute("contenteditable")).toBe("false");
    // Its comment mark shows no highlight: comments stay with the live doc.
    expect(preview.querySelector(".zeke-doc-comment--open")).toBeNull();
    // The live doc is only hidden, untouched, its session still open.
    expect(body.textContent).toBe("Live text");
    expect(body.closest("[hidden]")).not.toBeNull();
    expect(zeke.closedDocSessions).toEqual([]);
    expectNoRestore();

    await user.click(versionButtons(panel)[0]!);
    await waitFor(() => {
      const shown = [...page.querySelectorAll<HTMLElement>(".ProseMirror")].find(
        (each) => each !== body,
      );
      expect(shown?.textContent).toBe("Second draft");
    });
    // The first version's Y.Doc went with it.
    expect(destroy).toHaveBeenCalled();

    await user.click(within(page).getByRole("button", { name: "Back to current" }));
    expect(within(page).queryByRole("region", { name: "Older version" })).toBeNull();
    expect(page.querySelectorAll(".ProseMirror")).toHaveLength(1);
    expect(page.querySelector(".ProseMirror")).toBe(body);
    expect(body.closest("[hidden]")).toBeNull();
    expect(body.textContent).toBe("Live text");
    expect(zeke.docUpdates).toEqual([]);
    expect(zeke.closedDocSessions).toEqual([]);
    // History stays open, nothing selected.
    expect(versionButtons(panel).every((each) => each.getAttribute("aria-current") === null)).toBe(
      true,
    );
  });

  it("opens a version as a new Private doc, leaving the original as it was", async () => {
    const { zeke, user } = setUp("edit");
    render(<App />);
    const { page, body } = await openBoard(zeke, user);
    const panel = await openHistory(page, user);
    await waitFor(() => expect(versionButtons(panel)).toHaveLength(2));
    await user.click(versionButtons(panel)[1]!);
    const open = await within(page).findByRole("button", { name: "Open as a new doc" });
    await waitFor(() => expect(open).toHaveProperty("disabled", false));
    expectNoRestore();

    await user.click(open);
    expect(callsOf(zeke, "copyDocVersion")).toEqual([
      { name: "copyDocVersion", args: [adaAccount.id, engineId, docId, versionId(1)] },
    ]);
    const copy = await screen.findByRole("main", { name: "Board draft (copy)" });
    expect(within(copy).getByText("Private")).toBeTruthy();
    expect(screen.queryByRole("complementary", { name: "History" })).toBeNull();
    // The original doc is still listed as it was, and nothing was sent to it.
    const nav = screen.getByRole("navigation", { name: "Docs" });
    expect(within(nav).getByRole("button", { name: "Board update" })).toBeTruthy();
    expect(body.isConnected).toBe(false);
    expect(zeke.docUpdates).toEqual([]);
    expect(callsOf(zeke, "openDoc").map((call) => call.args[2])).toEqual([
      docId,
      "d-version-copy-1",
    ]);
  });

  it("says calmly when the list, a version or a copy fails, and tries the list again", async () => {
    const { zeke, user } = setUp("owner");
    zeke.failDocVersions("list", "Zeke could not load this doc's history.");
    render(<App />);
    const { page, body } = await openBoard(zeke, user);
    const panel = await openHistory(page, user);
    expect(await within(panel).findByText("Zeke could not load this doc's history.")).toBeTruthy();

    zeke.failDocVersions("list", null);
    await user.click(within(panel).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(versionButtons(panel)).toHaveLength(2));

    zeke.failDocVersions("read", "Zeke could not open this version.");
    await user.click(versionButtons(panel)[0]!);
    expect(await within(page).findByText("Zeke could not open this version.")).toBeTruthy();
    expect(within(page).getByRole("button", { name: "Open as a new doc" })).toHaveProperty(
      "disabled",
      true,
    );

    zeke.failDocVersions("read", null);
    zeke.failDocVersions(
      "copy",
      "Zeke could not open this version as a new doc. Try again in a moment.",
    );
    await user.click(versionButtons(panel)[1]!);
    const open = within(page).getByRole("button", { name: "Open as a new doc" });
    await waitFor(() => expect(open).toHaveProperty("disabled", false));
    await user.click(open);
    expect(
      await within(page).findByText(
        "Zeke could not open this version as a new doc. Try again in a moment.",
      ),
    ).toBeTruthy();
    expect(open).toHaveProperty("disabled", false);
    expect(screen.getByRole("main", { name: "Board update" })).toBeTruthy();
    expect(body.textContent).toBe("Live text");
  });

  it("shows only the version picked last when reads answer out of order", async () => {
    const { zeke, user } = setUp("edit");
    render(<App />);
    const { page, body } = await openBoard(zeke, user);
    const panel = await openHistory(page, user);
    await waitFor(() => expect(versionButtons(panel)).toHaveLength(2));
    zeke.holdDocVersionReads();

    await user.click(versionButtons(panel)[1]!);
    await user.click(versionButtons(panel)[0]!);
    expect(within(page).getByText("Opening this version…")).toBeTruthy();
    const [first, second] = zeke.heldDocVersionReads;
    expect([first?.versionId, second?.versionId]).toEqual([versionId(1), versionId(2)]);

    await act(async () => second?.release());
    const previewText = () =>
      [...page.querySelectorAll<HTMLElement>(".ProseMirror")].find((each) => each !== body)
        ?.textContent;
    await waitFor(() => expect(previewText()).toBe("Second draft"));
    await act(async () => first?.release());
    expect(previewText()).toBe("Second draft");
    expect(within(page).getByRole("heading", { level: 1, name: "Board update" })).toBeTruthy();

    // A read still out when History closes is dropped too.
    await user.click(versionButtons(panel)[1]!);
    await user.click(within(panel).getByRole("button", { name: "Close history" }));
    await act(async () => zeke.heldDocVersionReads[2]?.release());
    expect(within(page).queryByRole("region", { name: "Older version" })).toBeNull();
    expect(page.querySelector(".ProseMirror")).toBe(body);
  });

  it("says so when there are no versions, or one can't be shown", async () => {
    const unreadable = fakeVersion(versionId(3), docId, 3, "!!!not base64", {
      title: "Board update",
    });
    const tooNew = fakeVersion(versionId(4), docId, 4, base64Of(stateOf("Later")), {
      title: "Board update",
      formatVersion: docFormatVersion + 1,
    });
    const empty = setUp("edit", []);
    render(<App />);
    const opened = await openBoard(empty.zeke, empty.user);
    const emptyPanel = await openHistory(opened.page, empty.user);
    expect(await within(emptyPanel).findByText("No older versions yet.")).toBeTruthy();
    cleanup();

    const { zeke, user } = setUp("edit", [tooNew, unreadable]);
    render(<App />);
    const { page } = await openBoard(zeke, user);
    const panel = await openHistory(page, user);
    await waitFor(() => expect(versionButtons(panel)).toHaveLength(2));
    await user.click(versionButtons(panel)[1]!);
    expect(await within(page).findByText("This version can't be shown.")).toBeTruthy();
    await user.click(versionButtons(panel)[0]!);
    expect(await within(page).findByText(/saved by a newer version of Zeke/)).toBeTruthy();
  });

  it("keeps one panel open beside the doc: History or Comments", async () => {
    const { zeke, user } = setUp("edit");
    render(<App />);
    const { page } = await openBoard(zeke, user);
    await user.click(within(page).getByRole("button", { name: /^Comments/ }));
    expect(await screen.findByRole("complementary", { name: "Comments" })).toBeTruthy();

    const panel = await openHistory(page, user);
    expect(screen.queryByRole("complementary", { name: "Comments" })).toBeNull();
    await waitFor(() => expect(versionButtons(panel)).toHaveLength(2));
    await user.click(versionButtons(panel)[0]!);
    await within(page).findByRole("region", { name: "Older version" });

    await user.click(within(page).getByRole("button", { name: /^Comments/ }));
    expect(await screen.findByRole("complementary", { name: "Comments" })).toBeTruthy();
    expect(screen.queryByRole("complementary", { name: "History" })).toBeNull();
    expect(within(page).queryByRole("region", { name: "Older version" })).toBeNull();
  });

  it("shows a version's images and link previews read-only, and opens an image large", async () => {
    const imageId = "5f0c6a7e-8a3b-4c51-9b7e-2d4f1e6a9c10";
    const url = "https://kestrel.example.com/freight";
    const ydoc = new Y.Doc();
    const paragraph = new Y.XmlElement("paragraph");
    paragraph.insert(0, [new Y.XmlText("Bays then")]);
    const image = new Y.XmlElement("docImage");
    const preview = new Y.XmlElement("docLinkPreview");
    ydoc.getXmlFragment(docYjsFragmentName).insert(0, [paragraph, image, preview]);
    image.setAttribute("blockId", "img-1");
    image.setAttribute("imageId", imageId);
    image.setAttribute("caption", "Bay 4 then");
    preview.setAttribute("blockId", "lp-1");
    preview.setAttribute("url", url);
    const withMedia = fakeVersion(versionId(3), docId, 3, base64Of(Y.encodeStateAsUpdate(ydoc)), {
      title: "Board update",
      formatVersion: docMediaFormatVersion,
    });
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      docs: engineDocs([board("edit")]),
      versions: [withMedia],
      linkPreviews: { [docId]: [fakeLinkPreview(crypto.randomUUID(), url)] },
    });
    const user = userEvent.setup();
    render(<App />);
    const { page, body } = await openBoard(zeke, user);
    const panel = await openHistory(page, user);
    await waitFor(() => expect(versionButtons(panel)).toHaveLength(1));
    await user.click(versionButtons(panel)[0]!);
    const shown = await waitFor(() => {
      const element = [...page.querySelectorAll<HTMLElement>(".ProseMirror")].find(
        (each) => each !== body,
      );
      if (element?.querySelector(".zeke-doc-image__img") == null) {
        throw new Error("The version's image did not render.");
      }
      return element;
    });
    expect(shown.querySelector(".zeke-doc-image__img")?.getAttribute("src")).toBe(
      docImageUrl({ accountId: adaAccount.id, workspaceId: engineId, docId, imageId }),
    );
    await waitFor(() => expect(shown.textContent).toContain("Kestrel Freight"));
    const block = shown.querySelector<HTMLElement>("[data-block-id='img-1']");
    if (block === null) throw new Error("No image block.");
    // Nothing to change, upload, resolve or comment on.
    expect(within(block).queryByRole("button", { name: "Align left" })).toBeNull();
    expect(within(block).queryByRole("button", { name: "Comment" })).toBeNull();
    expect(within(shown).queryByRole("button", { name: "Remove preview" })).toBeNull();
    expect(callsOf(zeke, "resolveDocLinkPreview")).toEqual([]);

    await user.click(within(block).getByRole("button", { name: "Full screen" }));
    expect(await screen.findByRole("dialog", { name: "Bay 4 then" })).toBeTruthy();
  });
});
