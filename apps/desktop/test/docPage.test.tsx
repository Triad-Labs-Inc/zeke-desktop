// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { Profiler, type ProfilerOnRenderCallback } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { DocSessionState } from "../src/docsIpc.ts";
import { App } from "../src/renderer/App.tsx";
import {
  channelsView,
  docsNav,
  engineDocs,
  engineId,
  installEditorShims,
  oneAccount,
  pickDoc,
  workspacesAs,
} from "./docsFixtures.tsx";
import { fakeDoc } from "./fakeDocs.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";

installDialogShims();
installEditorShims();

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const boardNotes = fakeDoc("d-board", "Board notes");
const readOnly = fakeDoc("d-read", "Pricing", {
  isOwner: false,
  isShared: true,
  ownerId: "u-grace",
  role: "view",
});

/** Opens Docs and the doc called `title` in it; answers its page and its body. */
async function openDoc(user: ReturnType<typeof userEvent.setup>, title: string) {
  await pickDoc(user, title);
  const page = await screen.findByRole("main", { name: title });
  const body = await waitFor(() => {
    const element = page.querySelector<HTMLElement>(".ProseMirror");
    if (element === null) throw new Error("The doc's body did not render.");
    return element;
  });
  return { page, body };
}

/** A room's edit: a paragraph saying `text`, made in another copy of the doc. */
function remoteParagraph(text: string) {
  const other = new Y.Doc();
  const paragraph = new Y.XmlElement("paragraph");
  paragraph.insert(0, [new Y.XmlText(text)]);
  other.getXmlFragment("default").insert(0, [paragraph]);
  return Y.encodeStateAsUpdate(other);
}

const stateOf = (overrides: Partial<DocSessionState>): DocSessionState => ({
  sessionId: "s-1",
  accountId: adaAccount.id,
  workspaceId: engineId,
  docId: boardNotes.id,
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
  ...overrides,
});

describe("An open doc", () => {
  it("edits its title in place, and Enter goes on into the body", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      docs: engineDocs([boardNotes]),
    });
    const user = userEvent.setup();
    render(<App />);
    const { page, body } = await openDoc(user, "Board notes");

    const bar = within(page).getByRole("navigation", { name: "Where this doc is" });
    expect(bar.textContent).toBe("PersonalBoard notes");
    // Synced: nothing about syncing, and no role chip for an editor.
    expect(within(page).queryByText("You can view")).toBeNull();
    expect(within(page).getByText(/^Edited /)).toBeTruthy();
    expect(within(page).queryByText(/Made by/)).toBeNull();

    const title = within(page).getByRole("textbox", { name: "Title" });
    await user.clear(title);
    await user.type(title, "Board update{Enter}");
    // The editor takes the caret on the next frame.
    await waitFor(() => expect(body.contains(document.activeElement)).toBe(true));
    await screen.findByRole("main", { name: "Board update" });
    // Saved once: leaving the title for the body is not a second save.
    expect(zeke.docCalls.filter((call) => call.name === "renameDoc")).toEqual([
      { name: "renameDoc", args: [adaAccount.id, engineId, "d-board", "Board update"] },
    ]);
  });

  it("keeps a rename from someone else when the person leaves the title unchanged", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      docs: engineDocs([boardNotes]),
    });
    const user = userEvent.setup();
    render(<App />);
    const { page } = await openDoc(user, "Board notes");

    const title = within(page).getByRole<HTMLTextAreaElement>("textbox", { name: "Title" });
    act(() => title.focus());
    act(() => zeke.pushDocs(engineDocs([{ ...boardNotes, title: "Grace's notes" }])));
    act(() => title.blur());

    await screen.findByRole("main", { name: "Grace's notes" });
    expect(title.value).toBe("Grace's notes");
    expect(zeke.docCalls.filter((call) => call.name === "renameDoc")).toEqual([]);
  });

  it("shows Untitled for an empty title", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      docs: engineDocs([fakeDoc("d-empty", "")]),
    });
    const user = userEvent.setup();
    render(<App />);
    const { page } = await openDoc(user, "Untitled");
    expect(within(page).getByRole("textbox", { name: "Title" }).getAttribute("placeholder")).toBe(
      "Untitled",
    );
  });

  it("sends what the person types and shows what the room sends", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      docs: engineDocs([boardNotes]),
    });
    const user = userEvent.setup();
    render(<App />);
    const { body } = await openDoc(user, "Board notes");
    await waitFor(() => expect(body.getAttribute("contenteditable")).toBe("true"));

    const before = zeke.docUpdates.length;
    await user.click(body);
    await user.keyboard("Kestrel");
    await waitFor(() => expect(body.textContent).toContain("Kestrel"));
    const sent = zeke.docUpdates.slice(before);
    expect(sent.length).toBeGreaterThan(0);
    expect(
      sent.every((each) => each.sessionId === "s-1" && each.update instanceof Uint8Array),
    ).toBe(true);

    const afterTyping = zeke.docUpdates.length;
    act(() =>
      zeke.pushDocSessionEvent({
        kind: "update",
        sessionId: "s-1",
        update: remoteParagraph("From Grace"),
      }),
    );
    await waitFor(() => expect(body.textContent).toContain("From Grace"));
    // The room's edit is never sent back as if it were the person's.
    expect(
      zeke.docUpdates
        .slice(afterTyping)
        .every((each) => !new TextDecoder().decode(each.update).includes("From Grace")),
    ).toBe(true);
  });

  it("renders nothing while the person types, and keeps its editor for state changes", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      docs: engineDocs([boardNotes]),
    });
    const onRender = vi.fn<ProfilerOnRenderCallback>();
    const user = userEvent.setup();
    render(
      <Profiler id="app" onRender={onRender}>
        <App />
      </Profiler>,
    );
    const { page, body } = await openDoc(user, "Board notes");
    await waitFor(() => expect(body.getAttribute("contenteditable")).toBe("true"));
    await user.click(body);
    await waitFor(() => expect(body.contains(document.activeElement)).toBe(true));
    // Let anything the click started settle before counting.
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    onRender.mockClear();

    await user.keyboard("Typing renders nothing");
    await waitFor(() => expect(body.textContent).toContain("Typing renders nothing"));
    expect(zeke.docUpdates.length).toBeGreaterThan(0);
    expect(onRender).not.toHaveBeenCalled();

    // Main says after each edit how many are unsent: only the sync word follows it.
    // The first status is the sync word; the line of agents' changes has one of its own.
    const syncWord = () => within(page).getAllByRole("status")[0]?.textContent;
    act(() => zeke.pushDocSessionEvent({ kind: "state", state: stateOf({ unsentCount: 3 }) }));
    expect(syncWord()).toBe("Saving…");
    // The Profiler does see renders: this one, of the sync word alone.
    expect(onRender).toHaveBeenCalled();
    expect(page.querySelector(".ProseMirror")).toBe(body);
    act(() => zeke.pushDocSessionEvent({ kind: "state", state: stateOf({ unsentCount: 0 }) }));
    expect(syncWord()).toBe("");
    expect(page.querySelector(".ProseMirror")).toBe(body);
  });
});

const launchDoc = (openState: Partial<DocSessionState>, snapshot?: Uint8Array) =>
  stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(),
    docs: engineDocs([boardNotes]),
    openState: (base) => ({ ...base, ...openState }),
    openDocSnapshot: () => snapshot,
  });

const openDownloads = async () => {
  const user = userEvent.setup();
  render(<App />);
  const { page } = await openDoc(user, "Board notes");
  await user.click(within(page).getByRole("button", { name: "Doc options" }));
  return { user, pdf: await screen.findByRole("menuitem", { name: /^PDF/ }) };
};

describe("Downloading a doc", () => {
  it.each([
    ["still connecting", { status: "connecting", synced: false }],
    ["connected, its text not here yet", { status: "live", synced: false }],
    ["offline with no copy here", { status: "offline", synced: false }],
  ] as const)("waits for the doc while it is %s", async (_name, state) => {
    const zeke = launchDoc(state);
    const { user, pdf } = await openDownloads();
    expect(pdf.getAttribute("aria-disabled")).toBe("true");
    await user.click(pdf);
    expect(zeke.docCalls.filter((call) => call.name === "downloadDoc")).toEqual([]);

    // Its text arrives: now there is something to download.
    act(() =>
      zeke.pushDocSessionEvent({
        kind: "update",
        sessionId: "s-1",
        update: remoteParagraph("Here"),
      }),
    );
    await waitFor(() => expect(pdf.getAttribute("aria-disabled")).not.toBe("true"));
  });

  it("downloads the copy kept on this computer while offline, or still connecting", async () => {
    const zeke = launchDoc({ status: "connecting", synced: false }, remoteParagraph("Kept here"));
    const { user, pdf } = await openDownloads();
    await user.click(pdf);
    await waitFor(() =>
      expect(zeke.docCalls.filter((call) => call.name === "downloadDoc")).toHaveLength(1),
    );
  });
});

describe("A doc the person may only view", () => {
  it("says so in the bar, and takes no edits", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      docs: engineDocs([readOnly]),
    });
    const user = userEvent.setup();
    render(<App />);
    const { page, body } = await openDoc(user, "Pricing");
    expect(within(page).getByText("You can view")).toBeTruthy();
    expect(within(page).getByRole("navigation", { name: "Where this doc is" }).textContent).toBe(
      "Shared with mePricing",
    );
    expect(within(page).queryByRole("textbox", { name: "Title" })).toBeNull();
    expect(within(page).getByRole("heading", { level: 1, name: "Pricing" })).toBeTruthy();
    expect(body.getAttribute("contenteditable")).toBe("false");
    // A viewer's ⋯ only downloads: nothing to rename, move or delete, and no Version history.
    await user.click(within(page).getByRole("button", { name: "Doc options" }));
    expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent)).toEqual([
      "Word.docx",
      "PDF.pdf",
      "Markdown.mdPictures become their descriptions",
    ]);
    await user.click(screen.getByRole("menuitem", { name: /^Word/ }));
    await waitFor(() =>
      expect(zeke.docCalls.find((call) => call.name === "downloadDoc")?.args[0]).toMatchObject({
        title: "Pricing",
        format: "docx",
      }),
    );

    await user.click(body);
    await user.keyboard("No edits");
    expect(body.textContent).not.toContain("No edits");
    expect(zeke.docUpdates).toEqual([]);
  });

  it("says You can comment to a commenter", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      docs: engineDocs([{ ...readOnly, role: "comment" }]),
    });
    const user = userEvent.setup();
    render(<App />);
    const { page } = await openDoc(user, "Pricing");
    expect(within(page).getByText("You can comment")).toBeTruthy();
    // No Version history either: their ⋯ only downloads.
    await user.click(within(page).getByRole("button", { name: "Doc options" }));
    expect(await screen.findAllByRole("menuitem")).toHaveLength(3);
  });
});

/** Main says the person lost the doc, with edits it never stored kept here. */
const lose = (zeke: ReturnType<typeof stubZeke>, status: "access-ended" | "deleted") =>
  act(() =>
    zeke.pushDocSessionEvent({
      kind: "state",
      state: stateOf({ status, canEdit: false, unsentCount: 2, hasUnsentRescue: true }),
    }),
  );

const boardNotesRow = () => within(docsNav()).getByRole("button", { name: "Board notes" });

describe("A doc lost with edits not saved", () => {
  it("says Not synced where it was, as the sidebar does, never Personal", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      docs: engineDocs([boardNotes]),
    });
    const user = userEvent.setup();
    render(<App />);
    const { page } = await openDoc(user, "Board notes");
    lose(zeke, "access-ended");
    act(() => zeke.pushDocs(engineDocs([], [], [boardNotes.id])));
    const bar = within(page).getByRole("navigation", { name: "Where this doc is" });
    await waitFor(() => expect(bar.textContent).toContain("Not synced"));
    expect(bar.textContent).not.toContain("Personal");
  });

  it("saves them as a new private doc, and opens it", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      docs: engineDocs([boardNotes]),
    });
    const user = userEvent.setup();
    render(<App />);
    const { page, body } = await openDoc(user, "Board notes");
    lose(zeke, "access-ended");
    const banner = await within(page).findByRole("alert");
    expect(banner.textContent).toContain("You no longer have access to this doc.");
    expect(banner.textContent).toContain("couldn't be saved to it");
    await waitFor(() => expect(body.getAttribute("contenteditable")).toBe("false"));

    await user.click(within(banner).getByRole("button", { name: "Save as a new private doc" }));
    expect(zeke.docCalls.find((call) => call.name === "saveUnsentDocCopy")?.args).toEqual([
      adaAccount.id,
      engineId,
      "d-board",
      "Board notes",
    ]);
    await screen.findByRole("main", { name: "Board notes (copy)" });
    expect(zeke.docCalls.filter((call) => call.name === "openDoc").at(-1)?.args[2]).toBe(
      "d-copy-1",
    );
    await waitFor(() => expect(zeke.closedDocSessions).toContain("s-1"));
  });

  it("discards them", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      docs: engineDocs([boardNotes]),
    });
    const user = userEvent.setup();
    render(<App />);
    const { page } = await openDoc(user, "Board notes");
    lose(zeke, "deleted");
    const banner = await within(page).findByRole("alert");
    expect(banner.textContent).toContain("This doc was deleted.");
    await user.click(within(banner).getByRole("button", { name: "Discard" }));
    expect(zeke.docCalls.find((call) => call.name === "discardUnsentDocUpdates")?.args).toEqual([
      adaAccount.id,
      engineId,
      "d-board",
    ]);
  });

  it("shows only that the doc is gone when nothing is left to save", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      docs: engineDocs([boardNotes]),
    });
    const user = userEvent.setup();
    render(<App />);
    const { page } = await openDoc(user, "Board notes");
    act(() =>
      zeke.pushDocSessionEvent({
        kind: "state",
        state: stateOf({ status: "deleted", canEdit: false }),
      }),
    );
    expect(await within(page).findByRole("heading", { name: "This doc was deleted" })).toBeTruthy();
    expect(page.querySelector(".ProseMirror")).toBeNull();
  });

  it("ignores a click on its own row while live, and opens again from it once gone", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      docs: engineDocs([boardNotes]),
    });
    const user = userEvent.setup();
    render(<App />);
    const { page, body } = await openDoc(user, "Board notes");
    const opens = () => zeke.docCalls.filter((call) => call.name === "openDoc");

    await user.click(boardNotesRow());
    expect(opens()).toHaveLength(1);
    expect(zeke.closedDocSessions).toEqual([]);
    expect(page.querySelector(".ProseMirror")).toBe(body);

    act(() =>
      zeke.pushDocSessionEvent({
        kind: "state",
        state: stateOf({ status: "access-ended", canEdit: false }),
      }),
    );
    await within(page).findByRole("heading", { name: "You no longer have access to this doc" });
    await user.click(boardNotesRow());
    await waitFor(() => expect(opens()).toHaveLength(2));
    expect(opens()[1]?.args).toEqual([adaAccount.id, engineId, "d-board"]);
    await waitFor(() => expect(zeke.closedDocSessions).toEqual(["s-1"]));
    const reopened = screen.getByRole("main", { name: "Board notes" });
    await waitFor(() => expect(reopened.querySelector(".ProseMirror")).not.toBeNull());
    expect(within(reopened).queryByRole("heading", { name: /no longer have access/ })).toBeNull();
  });

  it("opens again by itself when the list shows it again after access ended", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      docs: engineDocs([boardNotes]),
    });
    const user = userEvent.setup();
    render(<App />);
    const { page } = await openDoc(user, "Board notes");
    act(() => {
      zeke.pushDocSessionEvent({
        kind: "state",
        state: stateOf({ status: "access-ended", canEdit: false }),
      });
      zeke.pushDocs(engineDocs([]));
    });
    await within(page).findByRole("heading", { name: "You no longer have access to this doc" });
    expect(zeke.docCalls.filter((call) => call.name === "openDoc")).toHaveLength(1);

    act(() => zeke.pushDocs(engineDocs([boardNotes])));
    await waitFor(() =>
      expect(
        screen.getByRole("main", { name: "Board notes" }).querySelector(".ProseMirror"),
      ).not.toBeNull(),
    );
    expect(zeke.docCalls.filter((call) => call.name === "openDoc")).toHaveLength(2);
  });

  it("opens again by itself, to sync its unsent edits, when access comes back", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      docs: engineDocs([boardNotes]),
    });
    const user = userEvent.setup();
    render(<App />);
    const { page } = await openDoc(user, "Board notes");
    act(() => zeke.pushDocs(engineDocs([], [], ["d-board"])));
    lose(zeke, "access-ended");
    expect((await within(page).findByRole("alert")).textContent).toContain(
      "You no longer have access to this doc.",
    );
    expect(zeke.docCalls.filter((call) => call.name === "openDoc")).toHaveLength(1);

    act(() => zeke.pushDocs(engineDocs([boardNotes], [], ["d-board"])));
    await waitFor(() =>
      expect(zeke.docCalls.filter((call) => call.name === "openDoc")).toHaveLength(2),
    );
    await waitFor(() => expect(zeke.closedDocSessions).toEqual(["s-1"]));
    const reopened = screen.getByRole("main", { name: "Board notes" });
    await waitFor(() => expect(reopened.querySelector(".ProseMirror")).not.toBeNull());
    expect(within(reopened).queryByRole("alert")).toBeNull();
  });

  it("explains a doc too large to sync, and a newer format", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      docs: engineDocs([boardNotes]),
    });
    const user = userEvent.setup();
    render(<App />);
    const { page } = await openDoc(user, "Board notes");
    act(() =>
      zeke.pushDocSessionEvent({
        kind: "state",
        state: stateOf({
          canEdit: false,
          problem: "This doc has reached its size limit. New edits can't be saved.",
        }),
      }),
    );
    expect(
      await within(page).findByText(
        "This doc has reached its size limit. New edits can't be saved.",
      ),
    ).toBeTruthy();
    act(() =>
      zeke.pushDocSessionEvent({
        kind: "state",
        state: stateOf({ canEdit: false, unsupportedFormat: true }),
      }),
    );
    expect(await within(page).findByText(/uses a newer format/)).toBeTruthy();
    expect(within(page).getByText("You can view")).toBeTruthy();
    // The title can't change here, so the bar's menu offers no Rename.
    expect(within(page).queryByRole("textbox", { name: "Title" })).toBeNull();
    await user.click(within(page).getByRole("button", { name: "Doc options" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).queryByRole("menuitem", { name: "Rename" })).toBeNull();
    expect(within(menu).getByRole("menuitem", { name: "Delete" })).toBeTruthy();
  });
});

/** Opens Board notes, live, under a Profiler. */
const openLive = async () => {
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(),
    docs: engineDocs([boardNotes]),
  });
  const onRender = vi.fn<ProfilerOnRenderCallback>();
  const user = userEvent.setup();
  render(
    <Profiler id="app" onRender={onRender}>
      <App />
    </Profiler>,
  );
  const opened = await openDoc(user, "Board notes");
  await waitFor(() => expect(opened.body.getAttribute("contenteditable")).toBe("true"));
  return { zeke, user, onRender, ...opened };
};

describe("Who else is in a doc", () => {
  const priya = { userId: "u-priya", name: "Priya" };
  const jonah = { userId: "u-jonah", name: "Jonah" };
  const self = { userId: adaAccount.id, name: "Ada" };

  it("shows the others' faces and names, never the person's own", async () => {
    const { zeke, page } = await openLive();
    const bar = within(page).getByRole("banner");
    act(() =>
      zeke.pushDocSessionEvent({
        kind: "presence",
        sessionId: "s-1",
        people: [self, priya],
        cursorConnections: ["c-1"],
      }),
    );
    expect(within(bar).getByText("Priya is here")).toBeTruthy();
    expect(within(bar).getByTitle("Priya").textContent).toBe("P");
    expect(within(bar).queryByTitle("Ada")).toBeNull();
    act(() =>
      zeke.pushDocSessionEvent({
        kind: "presence",
        sessionId: "s-1",
        people: [self, priya, jonah],
        cursorConnections: [],
      }),
    );
    expect(within(bar).getByText("Priya and Jonah are here")).toBeTruthy();
    // Offline: nobody is known to be here any more.
    act(() => zeke.pushDocSessionEvent({ kind: "state", state: stateOf({ status: "offline" }) }));
    expect(within(bar).queryByText(/are here/)).toBeNull();
  });

  it("draws someone's cursor in the text without rendering React", async () => {
    const { zeke, page, body, onRender } = await openLive();
    // The room's copy: a paragraph, and Priya's caret after "Kes".
    const other = new Y.Doc();
    const line = new Y.XmlElement("paragraph");
    const words = new Y.XmlText("Kestrel");
    line.insert(0, [words]);
    other.getXmlFragment("default").insert(0, [line]);
    act(() =>
      zeke.pushDocSessionEvent({
        kind: "update",
        sessionId: "s-1",
        update: Y.encodeStateAsUpdate(other),
      }),
    );
    await waitFor(() => expect(body.textContent).toContain("Kestrel"));
    const at = btoa(
      String.fromCharCode(
        ...Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(words, 3, -1)),
      ),
    );
    act(() =>
      zeke.pushDocSessionEvent({
        kind: "presence",
        sessionId: "s-1",
        people: [self, priya],
        cursorConnections: ["c-1"],
      }),
    );
    onRender.mockClear();
    act(() =>
      zeke.pushDocSessionEvent({
        kind: "cursor",
        sessionId: "s-1",
        cursor: { connectionId: "c-1", ...priya, anchor: at, head: at },
      }),
    );
    const caret = page.querySelector(".zeke-remote-caret");
    expect(caret?.textContent).toBe("Priya");
    expect(onRender).not.toHaveBeenCalled();
    // The room forgot it (it hibernated), then Priya's connection went: gone with no clearing frame.
    act(() =>
      zeke.pushDocSessionEvent({
        kind: "presence",
        sessionId: "s-1",
        people: [self, priya],
        cursorConnections: ["c-other"],
      }),
    );
    expect(page.querySelector(".zeke-remote-caret")).toBeNull();
    act(() =>
      zeke.pushDocSessionEvent({
        kind: "cursor",
        sessionId: "s-1",
        cursor: { connectionId: "c-1", ...priya, anchor: at, head: at },
      }),
    );
    expect(page.querySelector(".zeke-remote-caret")?.textContent).toBe("Priya");
    // Gone once the doc is not live.
    act(() => zeke.pushDocSessionEvent({ kind: "state", state: stateOf({ status: "offline" }) }));
    expect(page.querySelector(".zeke-remote-caret")).toBeNull();
  });

  it("sends the person's own cursor while they type", async () => {
    const { zeke, user, body } = await openLive();
    await user.click(body);
    await user.keyboard("Kestrel");
    await waitFor(() => expect(zeke.docCursors.at(-1)?.place?.kind).toBe("text"));
    expect(zeke.docCursors.every((each) => each.sessionId === "s-1")).toBe(true);
  });
});
