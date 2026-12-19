// @vitest-environment jsdom
import type { StudioLibraryFile } from "@zeke/shared";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { DocEncoded } from "../src/docsIpc.ts";
import { App } from "../src/renderer/App.tsx";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import type { StudioPrivateCopyRequest } from "../src/studioPrivateCopyIpc.ts";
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
 * "Take a private copy" of a Space's prose doc into Studio (#441, board
 * E30): every role that can open it gets it from the doc's ⋯, and a viewer
 * or commenter gets it where Share goes. It asks to confirm and name the
 * copy, sends the window's own Yjs state of the doc, and the dark toast's
 * Open shows the copy in Studio. Nothing reaches the doc or its room.
 */

installDialogShims();
installEditorShims();

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const q1 = "60000000-0000-4000-8000-000000000001";
const docId = "d-offsite";
const copyFileId = "f-doc-copy";

const copyFile: StudioLibraryFile = {
  fileId: copyFileId,
  sourceChatId: null,
  projectId: null,
  sourceChatTitle: null,
  origin: "generated",
  relativePath: "Offsite-notes.doc.json",
  storagePath: `library/${copyFileId}/current/Offsite-notes.doc.json`,
  originalPath: null,
  displayName: "Offsite-notes.doc.json",
  mimeType: "application/json",
  sizeBytes: 512,
  latestVersionId: "v-1",
  createdAt: "2026-12-18T12:00:00Z",
  updatedAt: "2026-12-18T12:00:00Z",
  deletedAt: null,
};

/** A doc saying `text`, as its room would send it. */
const docState = (text: string) => {
  const ydoc = new Y.Doc();
  const paragraph = new Y.XmlElement("paragraph");
  paragraph.insert(0, [new Y.XmlText(text)]);
  ydoc.getXmlFragment("default").insert(0, [paragraph]);
  return Y.encodeStateAsUpdate(ydoc);
};

/** The text of a doc's state, as the editor's fragment holds it. */
const docTextOf = (state: Uint8Array) => {
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, state);
  return ydoc.getXmlFragment("default").toJSON();
};

const launch = (role: DocEncoded["role"]) => {
  const requests: Array<StudioPrivateCopyRequest> = [];
  const doc = fakeDoc(docId, "Offsite notes", {
    kind: "doc",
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
    docs: engineDocs([doc]),
    spaces: adaSpaces([
      fakeSpaceSummary(q1, "Q1 planning", { createdBy: "grace-id", role, memberCount: 2 }),
    ]),
    spaceHomes: {
      [q1]: fakeSpaceDetails(q1, "Q1 planning", { createdBy: "grace-id", role, members }),
    },
    openDocSnapshot: (id) => (id === docId ? docState("Agenda: hiring plan") : undefined),
    studioSnapshot: { ...emptyStudioSnapshot(), libraryFiles: [copyFile] },
    studioPrivateCopyHandlers: {
      takeStudioPrivateCopy: (request) => {
        requests.push(request);
        return Promise.resolve({
          status: "saved",
          fileId: copyFileId,
          displayName: "Offsite-notes.doc.json",
        });
      },
    },
  });
  render(<App />);
  return { zeke, requests };
};

const openDoc = async () => {
  const user = userEvent.setup();
  await openDocsPlace(user);
  const spaces = within(docsNav()).getByRole("list", { name: "Spaces" });
  await user.click(within(spaces).getByRole("button", { name: /^Q1 planning/ }));
  const home = await screen.findByRole("main", { name: "Q1 planning" });
  await user.click(within(home).getByRole("button", { name: /Offsite notes/ }));
  const main = await screen.findByRole("main", { name: "Offsite notes" });
  await waitFor(() => expect(main.querySelector(".ProseMirror")?.textContent).toContain("Agenda"));
  return { user, main };
};

const header = (main: HTMLElement) => {
  const found = main.querySelector("header");
  if (found === null) throw new Error("No header");
  return found;
};

const confirmCopy = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
  const dialog = await screen.findByRole("dialog", { name: "Take a private copy" });
  expect(dialog.textContent).toContain("Document text, formatting and images");
  // Agents cannot edit a prose doc in Studio yet, so the confirmation never says they can.
  expect(dialog.textContent).not.toContain("your agents can work on it");
  const field = within(dialog).getByLabelText("Name in Studio");
  expect(field).toHaveProperty("value", "Offsite notes (my copy)");
  await user.clear(field);
  await user.type(field, name);
  await user.click(within(dialog).getByRole("button", { name: "Take a copy" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
};

/** The docs calls that write to a doc, its room or its Space. */
const writes = (zeke: ReturnType<typeof launch>["zeke"]) =>
  zeke.docCalls.filter(
    (call) =>
      !/^(docs|openDoc|getDocDetails|listDocVersions|listDocComments|readDocLinkPreview)$/.test(
        call.name,
      ),
  );

const expectCopied = async (
  zeke: ReturnType<typeof launch>["zeke"],
  requests: ReadonlyArray<StudioPrivateCopyRequest>,
  main: HTMLElement,
  user: ReturnType<typeof userEvent.setup>,
  writesBefore: number,
) => {
  const toast = await within(main).findByTestId("private-copy-toast");
  await waitFor(() => expect(toast.textContent).toContain("Copy saved to Studio"));
  expect(requests).toHaveLength(1);
  const sent = requests[0]!;
  expect(sent.docId).toBe(docId);
  expect(sent.docKind).toBe("doc");
  expect(sent.copyTitle).toBe("Notes for me");
  expect(sent.title).toBe("Offsite notes");
  expect(sent.spaceId).toBe(q1);
  expect(sent.spaceName).toBe("Q1 planning");
  expect(docTextOf(sent.state)).toContain("Agenda: hiring plan");
  expect(zeke.docUpdates).toHaveLength(0);
  expect(writes(zeke)).toHaveLength(writesBefore);

  await user.click(within(toast).getByRole("button", { name: "Open" }));
  await waitFor(() => {
    const studio = studioStore.getState();
    expect(studio.activeView).toBe("files");
    expect(studio.previewTarget?.fileId).toBe(copyFileId);
  });
  // Opening the copy starts no chat.
  expect(studioStore.getState().selectedChatId).toBeNull();
};

describe("Take a private copy of a Space doc", () => {
  it.each(["edit", "comment", "view"] as const)(
    "is in the ⋯ for the %s role, sends the doc's state, and Open shows the copy in Studio",
    async (role) => {
      const { zeke, requests } = launch(role);
      const { user, main } = await openDoc();
      const writesBefore = writes(zeke).length;
      await user.click(within(header(main)).getByRole("button", { name: "Doc options" }));
      const item = await screen.findByRole("menuitem", { name: "Take a private copy to Studio" });
      expect(item.getAttribute("aria-disabled")).not.toBe("true");
      await user.click(item);
      expect(requests).toHaveLength(0);
      await confirmCopy(user, "Notes for me");
      await expectCopied(zeke, requests, main, user, writesBefore);
    },
    20_000,
  );

  it.each(["comment", "view"] as const)(
    "puts Take a private copy where Share goes for the %s role",
    async (role) => {
      const { zeke, requests } = launch(role);
      const { user, main } = await openDoc();
      const writesBefore = writes(zeke).length;
      expect(within(header(main)).queryByRole("button", { name: "Share" })).toBeNull();
      await user.click(within(header(main)).getByRole("button", { name: "Take a private copy" }));
      await confirmCopy(user, "Notes for me");
      await expectCopied(zeke, requests, main, user, writesBefore);
    },
    20_000,
  );

  it("keeps Share, not a copy button, in an editor's header", async () => {
    launch("edit");
    const { main } = await openDoc();
    expect(within(header(main)).getByRole("button", { name: "Share" })).toBeTruthy();
    expect(within(header(main)).queryByRole("button", { name: "Take a private copy" })).toBeNull();
  }, 20_000);
});
