// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  AttachmentsViewEncoded,
  ChannelsViewEncoded,
  MessagesViewEncoded,
  WorkspaceStorageViewEncoded,
  WorkspacesViewEncoded,
} from "@zeke/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { filesStillHereSentence, notSentLine } from "../src/renderer/components/composer-files.tsx";
import { imageWork } from "../src/renderer/lib/imagePreviews.ts";
import {
  adaAccount,
  emptyChannels,
  emptyMessages,
  emptyView,
  emptyWorkspaces,
  installDialogShims,
  stubZeke,
} from "./fakeZeke.tsx";

/**
 * Files in the message box, in jsdom: "+", dropping on the list and on a
 * thread, pasting, the tray and its problems, the lines under the box,
 * sending with files and waiting for them, the image previews (with a
 * fake of the browser's image work, which jsdom does not have), and an
 * unsent message's files. jsdom does no real drag, no system chooser and
 * no image decoding: those are for a real window.
 */

installDialogShims();

let objectUrls = 0;
// jsdom has no object URLs: these stand in, numbered, and record the revoked.
const revokeObjectURL = vi.fn<(url: string) => void>();
const createObjectURL = vi.fn<(image: Blob) => string>(() => `blob:picture-${(objectUrls += 1)}`);
beforeEach(() => {
  objectUrls = 0;
  revokeObjectURL.mockClear();
  createObjectURL.mockClear();
  Object.defineProperty(URL, "createObjectURL", { value: createObjectURL, configurable: true });
  Object.defineProperty(URL, "revokeObjectURL", { value: revokeObjectURL, configurable: true });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const engineId = "w-engine";
/** A decimal megabyte, as sizes read (`fileSizes.ts`). */
const megabyte = 1000 * 1000;

const workspaces: WorkspacesViewEncoded = {
  ...emptyWorkspaces,
  accounts: [
    {
      accountId: adaAccount.id,
      status: "loaded",
      workspaces: [{ id: engineId, name: "Analytical Engine", role: "member" }],
    },
  ],
  selected: { accountId: adaAccount.id, workspaceId: engineId },
};

/** The workspaces, with the person as `role` in the Analytical Engine. */
const workspacesAs = (role: "owner" | "admin" | "member" | "guest"): WorkspacesViewEncoded => ({
  ...workspaces,
  accounts: [
    {
      accountId: adaAccount.id,
      status: "loaded",
      workspaces: [{ id: engineId, name: "Analytical Engine", role }],
    },
  ],
});

/** The storage the main process holds for the Analytical Engine: `usedBytes` of 50 GB. */
const storageOf = (usedBytes: number): WorkspaceStorageViewEncoded => ({
  _tag: "WorkspaceStorageView",
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    storage: { _tag: "WorkspaceStorage", usedBytes, limitBytes: 50_000_000_000, members: 1 },
  },
});

const general = {
  id: "c-general",
  name: "general",
  visibility: "public" as const,
  isGeneral: true,
  isInChannel: true,
  isCreator: false,
  memberCount: 2,
  conversation: null,
};

const channelsWith = (channel = general): ChannelsViewEncoded => ({
  ...emptyChannels,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    channels: [channel],
    selectedChannelId: channel.id,
    viewedChannel: null,
    people: null,
    browse: null,
    candidates: null,
  },
});

type ChannelMessages = NonNullable<MessagesViewEncoded["channel"]>;
type MessageEncoded = ChannelMessages["messages"][number];
type UnsentEncoded = ChannelMessages["unsent"][number];

const shipIt: MessageEncoded = {
  id: "m-1",
  sequence: 1,
  position: 1,
  author: { userId: adaAccount.id, name: "Ada Lovelace" },
  isOwn: true,
  text: "Shall we ship it?",
  sentAt: "2026-11-25T11:00:00.000Z",
  event: null,
  thread: null,
  reply: null,
  mentions: null,
  mentionsReader: false,
  editedAt: null,
  change: 0,
  canEdit: true,
  deleted: false,
  reactions: [],
};

const messagesView = (extra: Partial<ChannelMessages> = {}): MessagesViewEncoded => ({
  ...emptyMessages,
  channel: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    channelId: general.id,
    status: "loaded",
    messages: [shipIt],
    hasOlder: false,
    olderStatus: "idle",
    unsent: [],
    unsentReplies: [],
    thread: null,
    sendQueueStatus: "idle",
    queueFull: null,
    savedOnComputer: true,
    edits: [],
    deletes: [],
    editAvailability: "available",
    moderates: false,
    reactionFailures: [],
    ...extra,
  },
});

const withThread = messagesView({
  thread: {
    parentMessageId: shipIt.id,
    parent: shipIt,
    replies: [],
    status: "loaded",
    hasOlder: false,
    olderStatus: "idle",
    unsent: [],
    newAfterSequence: null,
    following: false,
  },
});

const channelBox = {
  accountId: adaAccount.id,
  workspaceId: engineId,
  channelId: general.id,
  parentMessageId: null,
};
const replyBox = { ...channelBox, parentMessageId: shipIt.id };

type DraftEncoded = AttachmentsViewEncoded["drafts"][number];
type AttachmentEncoded = DraftEncoded["attachments"][number];

const attachment = (
  id: string,
  name: string,
  extra: Partial<AttachmentEncoded> = {},
): AttachmentEncoded => ({
  id,
  name,
  size: 2.4 * megabyte,
  kind: null,
  status: "ready",
  uploadedBytes: 2.4 * megabyte,
  problem: null,
  canRetry: extra.status === "failed",
  wantsPreview: false,
  media: null,
  ...extra,
});

/** The attachments view with one draft, the channel's box by default. */
/** A video the file chooser added: the window has no `File` for it. */
const chosenVideo = (id: string, name: string) =>
  attachment(id, name, { media: "mp4", status: "waiting", uploadedBytes: 0, wantsPreview: true });

const waitingSound = (wantsPreview: boolean) =>
  attachment("a-1", "hum.mp3", { media: "mp3", status: "waiting", uploadedBytes: 0, wantsPreview });

const draftWith = (
  attachments: ReadonlyArray<AttachmentEncoded>,
  extra: Partial<DraftEncoded> = {},
): AttachmentsViewEncoded => ({
  _tag: "AttachmentsView",
  drafts: [
    {
      draft: channelBox,
      attachments,
      notice: null,
      offline: false,
      canSend: true,
      storageFull: false,
      sending: null,
      sendEnded: null,
      ...extra,
    },
  ],
});

const show = (options: Parameters<typeof stubZeke>[0] = {}) => {
  const zeke = stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces,
    channels: channelsWith(),
    messages: messagesView(),
    ...options,
  });
  render(<App />);
  return zeke;
};

const textBox = () =>
  screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Message #general" });
const callsOf = (zeke: ReturnType<typeof stubZeke>, name: string) =>
  zeke.attachmentCalls.filter((call) => call.name === name);

/** A drag event's `dataTransfer` carrying `files`, as a drag from the Finder has. */
const filesDrag = (files: ReadonlyArray<File>) => ({
  dataTransfer: { types: ["Files"], files, dropEffect: "none" },
});

const pdf = () => new File(["%PDF"], "Northwind renewal.pdf", { type: "application/pdf" });

describe("The + button", () => {
  it("is first in the bottom row and opens the system's chooser for the box", async () => {
    const zeke = show();
    await textBox();
    const add = screen.getByRole("button", { name: "Add files" });
    const row = add.parentElement!;
    expect(within(row).getAllByRole("button")[0]).toBe(add);
    await userEvent.setup().click(add);
    expect(callsOf(zeke, "chooseFiles")).toEqual([
      { name: "chooseFiles", draft: channelBox, args: [] },
    ]);
  });
});

describe("Dropping files", () => {
  it("covers the list while files are over the window, and a drop adds them to the box", async () => {
    const zeke = show();
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const file = pdf();
    fireEvent.dragEnter(list, filesDrag([file]));
    expect(screen.getByText("Drop files to attach to #general")).toBeTruthy();
    expect(screen.getByText("Up to 10 files per message · 1 GB max per file")).toBeTruthy();

    const over = filesDrag([file]);
    fireEvent.dragOver(screen.getByText("Drop files to attach to #general"), over);
    expect(over.dataTransfer.dropEffect).toBe("copy");
    fireEvent.drop(screen.getByText("Drop files to attach to #general"), filesDrag([file]));
    await waitFor(() =>
      expect(callsOf(zeke, "addDroppedFiles")).toEqual([
        { name: "addDroppedFiles", draft: channelBox, args: [["Northwind renewal.pdf"]] },
      ]),
    );
    expect(screen.queryByText("Drop files to attach to #general")).toBeNull();
  });

  it("adds to the reply box when dropped on an open thread", async () => {
    const zeke = show({ messages: withThread });
    await screen.findByRole("textbox", { name: "Reply in thread" });
    fireEvent.dragEnter(document.body, filesDrag([pdf()]));
    const replyArea = screen.getByText("Drop files to attach to the reply");
    // The list keeps its own, for the channel's box.
    expect(screen.getByText("Drop files to attach to #general")).toBeTruthy();
    fireEvent.drop(replyArea, filesDrag([pdf()]));
    await waitFor(() => expect(callsOf(zeke, "addDroppedFiles")).toHaveLength(1));
    expect(callsOf(zeke, "addDroppedFiles")[0]!.draft).toEqual(replyBox);
  });

  it("shows nothing for a drag of text", async () => {
    show();
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    fireEvent.dragEnter(list, { dataTransfer: { types: ["text/plain"], files: [] } });
    expect(screen.queryByText("Drop files to attach to #general")).toBeNull();
  });

  it("does not flicker as the pointer crosses the list's children, and hides on leaving or Escape", async () => {
    show();
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const row = within(list).getAllByRole("listitem")[0]!;
    fireEvent.dragEnter(list, filesDrag([pdf()]));
    fireEvent.dragEnter(row, filesDrag([pdf()]));
    fireEvent.dragLeave(list, filesDrag([pdf()]));
    expect(screen.getByText("Drop files to attach to #general")).toBeTruthy();
    fireEvent.dragLeave(row, filesDrag([pdf()]));
    expect(screen.queryByText("Drop files to attach to #general")).toBeNull();

    fireEvent.dragEnter(list, filesDrag([pdf()]));
    expect(screen.getByText("Drop files to attach to #general")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByText("Drop files to attach to #general")).toBeNull();
  });

  it("does nothing outside a drop area, and keeps the browser from opening the file", async () => {
    const zeke = show();
    await textBox();
    const header = screen.getByRole("banner");
    fireEvent.dragEnter(header, filesDrag([pdf()]));
    const over = filesDrag([pdf()]);
    const overEvent = fireEvent.dragOver(header, over);
    expect(overEvent).toBe(false);
    expect(over.dataTransfer.dropEffect).toBe("none");
    expect(fireEvent.drop(header, filesDrag([pdf()]))).toBe(false);
    expect(callsOf(zeke, "addDroppedFiles")).toEqual([]);
  });

  it("takes no drag that started inside the window for one of files, until it ends", async () => {
    show();
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    // A picture on the page dragged: Chromium lists "Files" for it too.
    fireEvent.dragStart(list);
    fireEvent.dragEnter(list, filesDrag([]));
    expect(screen.queryByText("Drop files to attach to #general")).toBeNull();
    expect(fireEvent.dragOver(list, filesDrag([]))).toBe(true);
    fireEvent.dragEnd(list);
    fireEvent.dragEnter(list, filesDrag([pdf()]));
    expect(screen.getByText("Drop files to attach to #general")).toBeTruthy();
  });

  it("has no drop area where the person cannot post", async () => {
    show({ channels: channelsWith({ ...general, isInChannel: false }) });
    await screen.findByRole("button", { name: "Join #general" });
    fireEvent.dragEnter(document.body, filesDrag([pdf()]));
    expect(screen.queryByText(/Drop files to attach/)).toBeNull();
  });
});

describe("Pasting", () => {
  it("adds pasted files and pastes no text; a picture with no useful name gets one", async () => {
    const zeke = show();
    const box = await textBox();
    const shot = new File(["png"], "image.png", { type: "image/png" });
    const pasted = fireEvent.paste(box, {
      clipboardData: { files: [shot, pdf()], types: ["Files"] },
    });
    expect(pasted).toBe(false);
    await waitFor(() => expect(callsOf(zeke, "addDroppedFiles")).toHaveLength(1));
    const [names] = callsOf(zeke, "addDroppedFiles")[0]!.args;
    if (!Array.isArray(names)) {
      throw new Error("The files were not named.");
    }
    expect(names[0]).toMatch(/^Pasted image \d{4}-\d{2}-\d{2} at \d{2}\.\d{2}\.png$/);
    expect(names[1]).toBe("Northwind renewal.pdf");
  });

  it("pastes the text, and adds nothing, when a picture of that text comes with it", async () => {
    const zeke = show();
    const box = await textBox();
    const pasted = fireEvent.paste(box, {
      clipboardData: {
        files: [new File(["png"], "image.png", { type: "image/png" })],
        types: ["text/plain", "text/html", "Files"],
      },
    });
    expect(pasted).toBe(true);
    expect(callsOf(zeke, "addDroppedFiles")).toEqual([]);
  });

  it("adds files copied in the Finder, though their names come as text too", async () => {
    const zeke = show({ filesWithPaths: ["Northwind renewal.pdf"] });
    const box = await textBox();
    const pasted = fireEvent.paste(box, {
      clipboardData: { files: [pdf()], types: ["Files", "text/plain"] },
    });
    expect(pasted).toBe(false);
    await waitFor(() => expect(callsOf(zeke, "addDroppedFiles")).toHaveLength(1));
    expect(callsOf(zeke, "addDroppedFiles")[0]!.args).toEqual([["Northwind renewal.pdf"]]);
  });

  it("leaves a paste of text to the text box", async () => {
    const zeke = show();
    const box = await textBox();
    const pasted = fireEvent.paste(box, { clipboardData: { files: [], types: ["text/plain"] } });
    expect(pasted).toBe(true);
    expect(callsOf(zeke, "addDroppedFiles")).toEqual([]);
  });
});

describe("The tray", () => {
  it("shows a file as a tile with its name cut in the middle, ready with its size", async () => {
    show({ attachments: draftWith([attachment("a-1", "Northwind renewal final v3.pdf")]) });
    const tray = await screen.findByRole("list", { name: "Files to send" });
    const name = within(tray).getByText("Northwind ren…l v3.pdf");
    expect(name.getAttribute("title")).toBe("Northwind renewal final v3.pdf");
    expect(within(tray).getByText("Ready · 2.4 MB")).toBeTruthy();
  });

  it("shows an image as its preview, made from the bytes the main process reads for a chosen file", async () => {
    const preview = new ArrayBuffer(12);
    const makePreview = vi
      .spyOn(imageWork, "makePreview")
      .mockResolvedValue({ bytes: preview, width: 64, height: 48 });
    const zeke = show({
      attachments: draftWith([attachment("a-1", "site.png", { kind: "png" })]),
      attachmentImage: new Uint8Array([1, 2, 3]),
    });
    // An image icon until the preview is made, then the preview, never the original.
    expect(await screen.findByRole("img", { name: "site.png" })).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByRole("img", { name: "site.png" }).getAttribute("src")).toBe(
        "blob:picture-1",
      ),
    );
    expect(makePreview.mock.calls[0]![0].size).toBe(3);
    expect(createObjectURL.mock.calls.map(([drawn]) => drawn.size)).toEqual([12]);
    expect(callsOf(zeke, "readAttachmentImage")).toEqual([
      { name: "readAttachmentImage", draft: channelBox, args: ["a-1"] },
    ]);
    // Taken out: its picture goes.
    act(() => zeke.pushAttachments({ _tag: "AttachmentsView", drafts: [] }));
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:picture-1");
  });

  it("keeps an image an icon when no preview can be made, never drawing the original", async () => {
    const makePreview = vi.spyOn(imageWork, "makePreview").mockResolvedValue(null);
    const photo = new File(["a huge picture"], "huge.png", { type: "image/png" });
    show({
      answerAttachments: {
        addDroppedFiles: draftWith([
          attachment("a-1", "huge.png", { kind: "png", size: photo.size, status: "waiting" }),
        ]),
      },
    });
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    fireEvent.dragEnter(list, filesDrag([photo]));
    fireEvent.drop(screen.getByText("Drop files to attach to #general"), filesDrag([photo]));
    await waitFor(() => expect(makePreview).toHaveBeenCalledWith(photo));
    await act(() => Promise.resolve());
    expect(screen.getByRole("img", { name: /^huge\.png/ }).getAttribute("src")).toBeNull();
    expect(createObjectURL.mock.calls).toEqual([]);
  });

  it("dims an uploading file with its named progress, and shows none while it waits", async () => {
    const zeke = show({
      attachments: draftWith([
        attachment("a-1", "report.pdf", { status: "uploading", uploadedBytes: 0.96 * megabyte }),
      ]),
    });
    const bar = await screen.findByRole("progressbar", { name: "Uploading report.pdf" });
    expect(bar.getAttribute("aria-valuenow")).toBe("40");
    act(() =>
      zeke.pushAttachments(
        draftWith([attachment("a-1", "report.pdf", { status: "waiting", uploadedBytes: 0 })]),
      ),
    );
    expect(screen.queryByRole("progressbar")).toBeNull();
  });

  it("names each item by its file and where it stands, and shows a waiting one as waiting", async () => {
    show({
      attachments: draftWith(
        [
          attachment("a-1", "report.pdf", { status: "uploading", uploadedBytes: 0.96 * megabyte }),
          attachment("a-2", "notes.txt", { status: "waiting", uploadedBytes: 0 }),
          attachment("a-3", "photo.png", { kind: "png", status: "waiting", uploadedBytes: 0 }),
          attachment("a-4", "plan.pdf", { status: "failed", problem: "Upload failed." }),
          attachment("a-5", "film.mov", { status: "too-large", problem: "312 MB." }),
          attachment("a-6", "done.pdf"),
        ],
        { canSend: false },
      ),
    });
    const tray = await screen.findByRole("list", { name: "Files to send" });
    expect(
      within(tray)
        .getAllByRole("listitem")
        .map((item) => item.getAttribute("aria-label")),
    ).toEqual([
      "report.pdf, uploading 40%",
      "notes.txt, waiting",
      "photo.png, waiting",
      "plan.pdf, upload failed",
      "film.mov, too large",
      "done.pdf, ready",
    ]);
    // A waiting file says so, and a waiting image shows a clock.
    const waitingFile = within(tray).getByRole("listitem", { name: "notes.txt, waiting" });
    expect(within(waitingFile).getByText(/Waiting/)).toBeTruthy();
    const waitingImage = within(tray).getByRole("listitem", { name: "photo.png, waiting" });
    expect(waitingImage.querySelector('[title="Waiting"]')).not.toBeNull();
  });

  it("says each problem once, through one polite status region", async () => {
    const zeke = show({
      attachments: draftWith([
        attachment("a-1", "report.pdf", { status: "uploading", uploadedBytes: 0 }),
        attachment("a-2", "notes.txt", { status: "uploading", uploadedBytes: 0 }),
      ]),
    });
    await screen.findByRole("list", { name: "Files to send" });
    const region = document.querySelector("[data-file-problems]");
    if (region === null) {
      throw new Error("The tray has no status region.");
    }
    expect(region.getAttribute("aria-live")).toBe("polite");
    expect(region.textContent).toBe("");
    const failedOne = attachment("a-1", "report.pdf", {
      status: "failed",
      problem: "Upload failed.",
    });
    act(() =>
      zeke.pushAttachments(
        draftWith([failedOne, attachment("a-2", "notes.txt", { status: "uploading" })], {
          canSend: false,
        }),
      ),
    );
    expect(region.textContent).toBe("report.pdf: Upload failed.");
    // Progress of another file says nothing new.
    act(() =>
      zeke.pushAttachments(
        draftWith(
          [failedOne, attachment("a-2", "notes.txt", { status: "uploading", uploadedBytes: 10 })],
          { canSend: false },
        ),
      ),
    );
    expect(region.textContent).toBe("report.pdf: Upload failed.");
    // A second problem is said alone, never the first again.
    act(() =>
      zeke.pushAttachments(
        draftWith(
          [
            failedOne,
            attachment("a-2", "notes.txt", {
              status: "failed",
              problem: "You can't add files here.",
            }),
          ],
          { canSend: false },
        ),
      ),
    );
    expect(region.textContent).toBe("notes.txt: You can't add files here.");
    expect(document.querySelectorAll("[data-file-problems]")).toHaveLength(1);
  });

  it("shows where each file stands, counts them toward the limit, and the uploads still to finish", async () => {
    const zeke = show({
      attachments: draftWith([
        attachment("a-1", "report.pdf"),
        attachment("a-2", "walkthrough.mp4", {
          status: "uploading",
          uploadedBytes: 0.64 * 2.4 * megabyte,
        }),
        attachment("a-3", "notes.txt", { status: "waiting", uploadedBytes: 0 }),
      ]),
    });
    const tray = await screen.findByRole("list", { name: "Files to send" });
    const item = (name: RegExp) => within(tray).getByRole("listitem", { name });
    expect(within(item(/^report\.pdf/)).getByText("Ready · 2.4 MB")).toBeTruthy();
    const uploading = item(/^walkthrough\.mp4/);
    expect(within(uploading).getByText("Uploading · 64%")).toBeTruthy();
    expect(
      within(uploading).getByRole("progressbar", { name: "Uploading walkthrough.mp4" }),
    ).toBeTruthy();
    expect(within(uploading).getByRole("button", { name: "Remove walkthrough.mp4" })).toBeTruthy();
    expect(within(item(/^notes\.txt/)).getByText("Waiting · 2.4 MB")).toBeTruthy();
    expect(document.querySelector("[data-file-count]")?.textContent).toBe(
      "3 / 10 files · Waiting for 2 uploads…",
    );

    act(() =>
      zeke.pushAttachments(
        draftWith([attachment("a-1", "report.pdf"), attachment("a-2", "walkthrough.mp4")]),
      ),
    );
    expect(document.querySelector("[data-file-count]")?.textContent).toBe("2 / 10 files");
  });

  it("draws an image's tile on the card colour with a hairline border", async () => {
    show({
      attachments: draftWith([
        attachment("a-1", "site.png", { kind: "png", status: "uploading", uploadedBytes: 10 }),
      ]),
    });
    const tile = await screen.findByRole("img", { name: "site.png" });
    expect(tile.classList.contains("border")).toBe(true);
    expect(tile.classList.contains("border-border")).toBe(true);
    expect(tile.classList.contains("bg-card")).toBe(true);
    expect(screen.getByRole("progressbar", { name: "Uploading site.png" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove site.png" })).toBeTruthy();
  });

  it("says a program or disk image is blocked in a calm notice, and Dismiss takes it out", async () => {
    const zeke = show({
      attachments: draftWith(
        [
          attachment("a-1", "windows-installer.iso", {
            status: "blocked",
            problem: "Programs can't be sent.",
          }),
          attachment("a-2", "report.pdf"),
        ],
        { canSend: false },
      ),
    });
    const title = await screen.findByText("windows-installer.iso couldn't be attached");
    const notice = title.closest("div")!;
    expect(notice.textContent).toContain(
      "Executable files and disk images are blocked for workspace safety",
    );
    // A hairline card in clay red, never a coloured stripe on one side.
    expect(notice.classList.contains("border")).toBe(true);
    expect(notice.classList.contains("border-destructive/35")).toBe(true);
    expect(notice.className).not.toMatch(/border-l-/);
    // Not in the tray, and offered no Try again; it still counts toward the limit.
    const tray = screen.getByRole("list", { name: "Files to send" });
    expect(within(tray).queryByText(/windows-installer/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Try again/ })).toBeNull();
    expect(document.querySelector("[data-file-count]")?.textContent).toBe("2 / 10 files");
    // Said once, in the notice's words, through the tray's status region.
    await waitFor(() =>
      expect(document.querySelector("[data-file-problems]")?.textContent).toBe(
        "windows-installer.iso couldn't be attached. Executable files and disk images are blocked for workspace safety.",
      ),
    );
    expect(screen.getByRole("button", { name: "Send" }).hasAttribute("data-disabled")).toBe(true);

    await userEvent.setup().click(within(notice).getByRole("button", { name: "Dismiss" }));
    expect(callsOf(zeke, "removeAttachment")).toEqual([
      { name: "removeAttachment", draft: channelBox, args: ["a-1"] },
    ]);
    expect(document.activeElement).toBe(await textBox());
    act(() => zeke.pushAttachments(draftWith([attachment("a-2", "report.pdf")])));
    expect(screen.queryByText("windows-installer.iso couldn't be attached")).toBeNull();
    expect(screen.getByRole("button", { name: "Send" }).hasAttribute("data-disabled")).toBe(false);
  });

  it("dismisses several blocked files at once", async () => {
    const zeke = show({
      attachments: draftWith(
        [
          attachment("a-1", "setup.exe", { status: "blocked", problem: "Programs can't be sent." }),
          attachment("a-2", "disk.img", { status: "blocked", problem: "Programs can't be sent." }),
        ],
        { canSend: false },
      ),
    });
    const title = await screen.findByText("2 files couldn't be attached");
    // Only blocked files: no tray, and no count of files it does not show.
    expect(screen.queryByRole("list", { name: "Files to send" })).toBeNull();
    expect(document.querySelector("[data-file-count]")).toBeNull();
    await userEvent
      .setup()
      .click(within(title.closest("div")!).getByRole("button", { name: "Dismiss" }));
    expect(callsOf(zeke, "removeAttachment").map((call) => call.args)).toEqual([["a-1"], ["a-2"]]);
  });

  it("shows a file too large with its problem, and Send is off", async () => {
    show({
      attachments: draftWith(
        [
          attachment("a-1", "all-hands-recording.mov", {
            size: 1_400_000_000,
            status: "too-large",
            problem: "1.4 GB. The most is 1 GB.",
          }),
        ],
        { canSend: false },
      ),
    });
    const sentence = await screen.findByText("1.4 GB. The most is 1 GB.");
    // The design's chip of a file the box will never send: 245 by 56, red-bordered.
    const chip = sentence.closest(".h-14");
    expect(chip?.classList.contains("w-[245px]")).toBe(true);
    expect(chip?.classList.contains("border-destructive")).toBe(true);
    expect(sentence.classList.contains("text-destructive")).toBe(true);
    const send = screen.getByRole("button", { name: "Send" });
    expect(send.hasAttribute("data-disabled")).toBe(true);
  });

  it("offers Try again on a failed upload", async () => {
    const zeke = show({
      attachments: draftWith(
        [
          attachment("a-1", "site-plan.png", {
            kind: "png",
            status: "failed",
            problem: "Upload failed.",
          }),
        ],
        { canSend: false },
      ),
    });
    const tray = await screen.findByRole("list", { name: "Files to send" });
    expect(within(tray).getByText(/Upload failed\./)).toBeTruthy();
    // The main process's sentence says what failed; the tile alone offers Try again.
    expect(screen.getAllByText(/Try again/)).toHaveLength(1);
    await userEvent.setup().click(screen.getByRole("button", { name: "Try again: site-plan.png" }));
    expect(callsOf(zeke, "retryAttachment")).toEqual([
      { name: "retryAttachment", draft: channelBox, args: ["a-1"] },
    ]);
  });

  it("offers no Try again on a file that needs adding again, only Remove", async () => {
    show({
      attachments: draftWith(
        [
          attachment("a-1", "notes.txt", {
            status: "failed",
            problem: "This file needs adding again.",
            canRetry: false,
          }),
        ],
        { canSend: false },
      ),
    });
    const tray = await screen.findByRole("list", { name: "Files to send" });
    expect(within(tray).getByText("This file needs adding again.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Try again/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Remove notes.txt" })).toBeTruthy();
  });

  it("follows the main process's pushes with one listener for the whole window", async () => {
    const zeke = show({ attachments: draftWith([attachment("a-1", "report.pdf")]) });
    await screen.findByRole("button", { name: "Remove report.pdf" });
    expect(zeke.attachmentListenerCount()).toBe(1);
  });

  it("takes a file out with its remove button", async () => {
    const zeke = show({ attachments: draftWith([attachment("a-1", "report.pdf")]) });
    await userEvent.setup().click(await screen.findByRole("button", { name: "Remove report.pdf" }));
    expect(callsOf(zeke, "removeAttachment")).toEqual([
      { name: "removeAttachment", draft: channelBox, args: ["a-1"] },
    ]);
    expect(document.activeElement).toBe(await textBox());
  });
});

describe("The lines under the box", () => {
  it("say what the last add left out until dismissed", async () => {
    const zeke = show({
      attachments: draftWith([attachment("a-1", "report.pdf")], {
        notice: "A message holds up to 10 files. 2 were not added.",
      }),
    });
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      "A message holds up to 10 files. 2 were not added.",
    );
    await userEvent.setup().click(screen.getByRole("button", { name: "Dismiss" }));
    expect(callsOf(zeke, "dismissAttachmentNotice")).toEqual([
      { name: "dismissAttachmentNotice", draft: channelBox, args: [] },
    ]);
  });

  it("say the workspace's storage is full, with a link that asks to contact Zeke", async () => {
    const zeke = show({
      attachments: draftWith(
        [attachment("a-1", "report.pdf", { status: "failed", problem: "Storage is full." })],
        { storageFull: true, canSend: false },
      ),
    });
    const line = await screen.findByText(
      (_, element) =>
        element?.tagName === "P" &&
        element.textContent ===
          "Analytical Engine has used its file storage. Delete old files or ask an admin to contact Zeke.",
    );
    expect(line.getAttribute("role")).toBe("alert");
    await userEvent.setup().click(within(line).getByRole("button", { name: "contact Zeke" }));
    expect(zeke.workspaceStorageCalls).toEqual([{ name: "contactZekeAboutStorage" }]);
    // A member cannot see Settings › Messages: no link there, and the box reads no storage.
    expect(screen.queryByRole("button", { name: "Open settings" })).toBeNull();
    expect(zeke.workspaceStorageGets()).toBe(0);
    expect(zeke.workspaceStorageListenerCount()).toBe(0);
  });

  it("never read the storage for a member or a guest, however full it is", async () => {
    for (const role of ["member", "guest"] as const) {
      const zeke = show({
        workspaces: workspacesAs(role),
        workspaceStorage: storageOf(49_000_000_000),
        attachments: draftWith([attachment("a-1", "report.pdf")]),
      });
      await screen.findByRole("list", { name: "Files to send" });
      expect(screen.queryByText(/Workspace storage/)).toBeNull();
      expect(screen.queryByRole("button", { name: "Open settings" })).toBeNull();
      expect(zeke.workspaceStorageGets()).toBe(0);
      cleanup();
    }
  });

  it("tell an admin the storage is almost full, with a way to Settings › Messages", async () => {
    const zeke = show({
      workspaces: workspacesAs("admin"),
      workspaceStorage: storageOf(48_200_000_000),
      attachments: draftWith([attachment("a-1", "report.pdf")]),
    });
    const sentence = await screen.findByText("Workspace storage almost full (48.2 / 50 GB)");
    const notice = sentence.closest("div")!;
    expect(notice.classList.contains("border")).toBe(true);
    expect(notice.className).not.toMatch(/border-l-/);
    // Read from the view the main process keeps, never from the server.
    expect(zeke.workspaceStorageCalls).toEqual([]);

    await userEvent.setup().click(within(notice).getByRole("button", { name: "Open settings" }));
    await waitFor(() =>
      expect(zeke.workspaceStorageCalls).toContainEqual({
        name: "showWorkspaceStorage",
        shown: true,
      }),
    );
    expect(screen.getByRole("heading", { name: "Messages" })).toBeTruthy();
  });

  it("follow the storage the main process pushes, and say nothing below the warning", async () => {
    const zeke = show({
      workspaces: workspacesAs("owner"),
      workspaceStorage: storageOf(10_000_000_000),
      attachments: draftWith([attachment("a-1", "report.pdf")]),
    });
    await screen.findByRole("list", { name: "Files to send" });
    await waitFor(() => expect(zeke.workspaceStorageGets()).toBe(1));
    expect(screen.queryByText(/Workspace storage/)).toBeNull();
    act(() => zeke.pushWorkspaceStorage(storageOf(50_000_000_000)));
    expect(await screen.findByText("Workspace storage full (50 / 50 GB)")).toBeTruthy();
    // Another workspace's storage says nothing about this one.
    act(() =>
      zeke.pushWorkspaceStorage({
        ...storageOf(50_000_000_000),
        workspace: { ...storageOf(50_000_000_000).workspace!, workspaceId: "w-other" },
      }),
    );
    expect(screen.queryByText(/Workspace storage/)).toBeNull();
  });

  it("read no storage for an admin's box that holds no file", async () => {
    const zeke = show({
      workspaces: workspacesAs("admin"),
      workspaceStorage: storageOf(49_000_000_000),
    });
    await textBox();
    expect(screen.queryByText(/Workspace storage/)).toBeNull();
    expect(zeke.workspaceStorageGets()).toBe(0);
  });

  it("offer an admin Settings › Messages beside contact Zeke when the storage is full", async () => {
    const zeke = show({
      workspaces: workspacesAs("admin"),
      attachments: draftWith(
        [attachment("a-1", "report.pdf", { status: "failed", problem: "Storage is full." })],
        { storageFull: true, canSend: false },
      ),
    });
    const contact = await screen.findByRole("button", { name: "contact Zeke" });
    // One line about the storage, not a second notice beside it.
    expect(screen.queryByText(/Workspace storage/)).toBeNull();
    const user = userEvent.setup();
    await user.click(contact);
    expect(zeke.workspaceStorageCalls).toEqual([{ name: "contactZekeAboutStorage" }]);
    await user.click(screen.getByRole("button", { name: "Open settings" }));
    expect(await screen.findByRole("heading", { name: "Messages" })).toBeTruthy();
  });

  it("say uploads wait while offline", async () => {
    show({
      attachments: draftWith(
        [attachment("a-1", "report.pdf", { status: "waiting", uploadedBytes: 0 })],
        {
          offline: true,
        },
      ),
    });
    expect(
      await screen.findByText(
        "You are offline. Files are added once you are back; text still sends later.",
      ),
    ).toBeTruthy();
  });
});

/** A draft whose file is still uploading, with a send waiting for it or ended. */
const waitingView = (sendEnded: DraftEncoded["sendEnded"], sending: DraftEncoded["sending"]) =>
  draftWith([attachment("a-1", "report.pdf", { status: "uploading", uploadedBytes: 10 })], {
    sending,
    sendEnded,
    canSend: sending === null,
  });

describe("Sending with files", () => {
  it("is on with only files, and sends the text and the ids the tray shows", async () => {
    const zeke = show({
      attachments: draftWith([
        attachment("a-1", "report.pdf"),
        attachment("a-2", "notes.txt", { status: "uploading", uploadedBytes: 10 }),
      ]),
    });
    const box = await textBox();
    const send = screen.getByRole("button", { name: "Send" });
    await waitFor(() => expect(send.hasAttribute("data-disabled")).toBe(false));
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(callsOf(zeke, "sendWithAttachments")).toHaveLength(1));
    expect(callsOf(zeke, "sendWithAttachments")[0]).toEqual({
      name: "sendWithAttachments",
      draft: channelBox,
      args: ["", ["a-1", "a-2"], false],
    });
    expect(zeke.messageCalls.filter((call) => call.name === "sendMessage")).toEqual([]);
  });

  it("sends with the text typed, and empties the box once queued", async () => {
    const zeke = show({ attachments: draftWith([attachment("a-1", "report.pdf")]) });
    const box = await textBox();
    await userEvent.setup().type(box, "Signed copy");
    await userEvent.setup().click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(box.value).toBe(""));
    expect(callsOf(zeke, "sendWithAttachments")[0]!.args[0]).toBe("Signed copy");
  });

  it("is off while a file has a problem", async () => {
    show({
      attachments: draftWith(
        [
          attachment("a-1", "x.png", {
            kind: "png",
            status: "failed",
            problem: "Upload failed.",
          }),
        ],
        { canSend: false },
      ),
    });
    await textBox();
    expect(screen.getByRole("button", { name: "Send" }).hasAttribute("data-disabled")).toBe(true);
  });

  it("waits for files still uploading with the text locked, and empties once queued", async () => {
    const zeke = show({
      attachments: waitingView(null, null),
      attachmentsSend: { outcome: "waiting-for-files", clientMessageId: "client-1" },
      answerAttachments: {
        sendWithAttachments: waitingView(null, { clientMessageId: "client-1" }),
      },
    });
    const box = await textBox();
    const user = userEvent.setup();
    await user.type(box, "Signed");
    await user.keyboard("{Enter}");
    expect(await screen.findByText("Sending when the files are ready…")).toBeTruthy();
    expect(box.value).toBe("Signed");
    expect(box.readOnly).toBe(true);
    // Send stays off, saying why, until the files are ready.
    const uploading = screen.getByRole("button", { name: "Uploading…" });
    expect(uploading.hasAttribute("data-disabled")).toBe(true);
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();

    act(() =>
      zeke.pushAttachments({
        _tag: "AttachmentsView",
        drafts: [
          {
            ...waitingView({ clientMessageId: "client-1", queued: true }, null).drafts[0]!,
            attachments: [],
          },
        ],
      }),
    );
    await waitFor(() => expect(box.readOnly).toBe(false));
    expect(box.value).toBe("");
    expect(screen.queryByText("Sending when the files are ready…")).toBeNull();
    expect(screen.queryByRole("button", { name: "Uploading…" })).toBeNull();
    expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
    // Taken: the main process is told to stop carrying it.
    await waitFor(() =>
      expect(callsOf(zeke, "clearAttachmentsSendEnded")).toEqual([
        { name: "clearAttachmentsSendEnded", draft: channelBox, args: ["client-1"] },
      ]),
    );
  });

  it("empties at once when the send ended before its answer came", async () => {
    const queuedAlready = {
      _tag: "AttachmentsView" as const,
      drafts: [
        {
          ...waitingView({ clientMessageId: "client-1", queued: true }, null).drafts[0]!,
          attachments: [],
        },
      ],
    };
    const zeke = show({
      attachments: waitingView(null, null),
      attachmentsSend: { outcome: "waiting-for-files", clientMessageId: "client-1" },
      answerAttachments: { sendWithAttachments: queuedAlready },
    });
    const box = await textBox();
    const user = userEvent.setup();
    await user.type(box, "Signed");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(box.value).toBe(""));
    expect(box.readOnly).toBe(false);
    await waitFor(() => expect(callsOf(zeke, "clearAttachmentsSendEnded")).toHaveLength(1));
  });

  it("after a reload, shows a send still waiting locked and empty, and says when it was not sent", async () => {
    const zeke = show({ attachments: waitingView(null, { clientMessageId: "before-reload" }) });
    const box = await textBox();
    expect(await screen.findByText("Sending when the files are ready…")).toBeTruthy();
    expect(box.value).toBe("");
    expect(box.readOnly).toBe(true);
    // Never the sent text: the view does not carry it.
    act(() =>
      zeke.pushAttachments(waitingView({ clientMessageId: "before-reload", queued: false }, null)),
    );
    expect(await screen.findByText(notSentLine)).toBeTruthy();
    expect(screen.getByText(filesStillHereSentence)).toBeTruthy();
    expect(box.readOnly).toBe(false);
    expect(box.value).toBe("");
    // The line stays until dismissed; then the main process stops carrying the end.
    expect(callsOf(zeke, "clearAttachmentsSendEnded")).toEqual([]);
    await userEvent.setup().click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(screen.queryByText(notSentLine)).toBeNull());
    expect(callsOf(zeke, "clearAttachmentsSendEnded")).toEqual([
      { name: "clearAttachmentsSendEnded", draft: channelBox, args: ["before-reload"] },
    ]);
  });

  it("says nothing of files still here when the send ended because the last was removed", async () => {
    show({
      attachments: draftWith([], {
        sendEnded: { clientMessageId: "before-reload", queued: false },
      }),
    });
    expect(await screen.findByText(notSentLine)).toBeTruthy();
    expect(screen.queryByText(filesStillHereSentence)).toBeNull();
  });

  it("gives the text back to edit when the waiting send was not queued", async () => {
    const zeke = show({
      attachments: waitingView(null, null),
      attachmentsSend: { outcome: "waiting-for-files", clientMessageId: "client-1" },
      answerAttachments: {
        sendWithAttachments: waitingView(null, { clientMessageId: "client-1" }),
      },
    });
    const box = await textBox();
    const user = userEvent.setup();
    await user.type(box, "Signed");
    await user.keyboard("{Enter}");
    await screen.findByText("Sending when the files are ready…");
    act(() =>
      zeke.pushAttachments(waitingView({ clientMessageId: "client-1", queued: false }, null)),
    );
    await waitFor(() => expect(box.readOnly).toBe(false));
    expect(box.value).toBe("Signed");
  });

  it("sends a box with no file as before", async () => {
    const zeke = show();
    const box = await textBox();
    await userEvent.setup().type(box, "Hello{Enter}");
    await waitFor(() =>
      expect(zeke.messageCalls.filter((call) => call.name === "sendMessage")).toHaveLength(1),
    );
    expect(callsOf(zeke, "sendWithAttachments")).toEqual([]);
  });
});

describe("Image previews", () => {
  it("are made from a dropped image's own file and handed over with its size", async () => {
    const made = { bytes: new ArrayBuffer(8), width: 640, height: 480 };
    const makePreview = vi.spyOn(imageWork, "makePreview").mockResolvedValue(made);
    const photo = new File(["photo"], "site.png", { type: "image/png" });
    const zeke = show({
      answerAttachments: {
        addDroppedFiles: draftWith([
          attachment("a-1", "site.png", {
            kind: "png",
            size: photo.size,
            status: "waiting",
            uploadedBytes: 0,
            wantsPreview: true,
          }),
        ]),
      },
    });
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    fireEvent.dragEnter(list, filesDrag([photo]));
    fireEvent.drop(screen.getByText("Drop files to attach to #general"), filesDrag([photo]));
    await waitFor(() => expect(callsOf(zeke, "setAttachmentPreview")).toHaveLength(1));
    expect(makePreview).toHaveBeenCalledWith(photo);
    expect(callsOf(zeke, "setAttachmentPreview")[0]).toEqual({
      name: "setAttachmentPreview",
      draft: channelBox,
      args: ["a-1", made.bytes, 640, 480],
    });
    // Its own file, never read again from the main process.
    expect(callsOf(zeke, "readAttachmentImage")).toEqual([]);
    expect(screen.getByRole("img", { name: "site.png" }).getAttribute("src")).toMatch(/^blob:/);
  });

  it("give a dropped video its poster and length, read by a player of its own", async () => {
    const poster = { bytes: new ArrayBuffer(8), width: 1280, height: 720 };
    const makeVideoPoster = vi
      .spyOn(imageWork, "makeVideoPoster")
      .mockResolvedValue({ poster, durationMillis: 12_345 });
    const makePreview = vi.spyOn(imageWork, "makePreview");
    const clip = new File(["clip"], "clip.mp4", { type: "video/mp4" });
    const zeke = show({
      answerAttachments: {
        addDroppedFiles: draftWith([
          attachment("a-1", "clip.mp4", {
            media: "mp4",
            size: clip.size,
            status: "waiting",
            uploadedBytes: 0,
            wantsPreview: true,
          }),
        ]),
      },
    });
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    fireEvent.dragEnter(list, filesDrag([clip]));
    fireEvent.drop(screen.getByText("Drop files to attach to #general"), filesDrag([clip]));
    await waitFor(() => expect(callsOf(zeke, "setAttachmentPreview")).toHaveLength(1));
    expect(makeVideoPoster).toHaveBeenCalledWith(clip);
    expect(makePreview).not.toHaveBeenCalled();
    expect(callsOf(zeke, "setAttachmentPreview")[0]).toEqual({
      name: "setAttachmentPreview",
      draft: channelBox,
      args: ["a-1", poster.bytes, 1280, 720, 12_345],
    });
    expect(callsOf(zeke, "readAttachmentImage")).toEqual([]);
  });

  it("read the whole bytes of chosen videos one at a time, the next once the first has its poster", async () => {
    const posters: Array<(made: { poster: null; durationMillis: number }) => void> = [];
    vi.spyOn(imageWork, "makeVideoPoster").mockImplementation(
      () => new Promise((resolve) => posters.push(resolve)),
    );
    const zeke = show({
      attachments: draftWith([chosenVideo("a-1", "one.mp4"), chosenVideo("a-2", "two.mp4")]),
      attachmentImage: new Uint8Array([7, 7, 7]),
    });
    await waitFor(() => expect(posters).toHaveLength(1));
    expect(callsOf(zeke, "readAttachmentImage").map((call) => call.args)).toEqual([["a-1"]]);
    act(() => posters[0]!({ poster: null, durationMillis: 1000 }));
    await waitFor(() => expect(posters).toHaveLength(2));
    expect(callsOf(zeke, "readAttachmentImage").map((call) => call.args)).toEqual([
      ["a-1"],
      ["a-2"],
    ]);
    // The previews' queue is the whole window's: free it for the tests after.
    act(() => posters[1]!({ poster: null, durationMillis: 1000 }));
    await waitFor(() => expect(callsOf(zeke, "setAttachmentPreview")).toHaveLength(2));
  });

  it("give a dropped sound its length, read by a player of its own, with no picture", async () => {
    const readSoundLength = vi.spyOn(imageWork, "readSoundLength").mockResolvedValue(221_000);
    const makeVideoPoster = vi.spyOn(imageWork, "makeVideoPoster");
    const makePreview = vi.spyOn(imageWork, "makePreview");
    const hum = new File(["hum"], "hum.mp3", { type: "audio/mpeg" });
    const zeke = show({
      answerAttachments: {
        addDroppedFiles: draftWith([
          attachment("a-1", "hum.mp3", {
            media: "mp3",
            size: hum.size,
            status: "waiting",
            uploadedBytes: 0,
            wantsPreview: true,
          }),
        ]),
      },
    });
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    fireEvent.dragEnter(list, filesDrag([hum]));
    fireEvent.drop(screen.getByText("Drop files to attach to #general"), filesDrag([hum]));
    await waitFor(() => expect(callsOf(zeke, "setAttachmentPreview")).toHaveLength(1));
    expect(readSoundLength).toHaveBeenCalledWith(hum);
    expect(makeVideoPoster).not.toHaveBeenCalled();
    expect(makePreview).not.toHaveBeenCalled();
    expect(callsOf(zeke, "setAttachmentPreview")[0]?.args).toEqual([
      "a-1",
      null,
      null,
      null,
      221_000,
    ]);
    expect(callsOf(zeke, "readAttachmentImage")).toEqual([]);
  });

  it("give a dropped PDF its first page and page count, made from its own bytes", async () => {
    const preview = { bytes: new ArrayBuffer(8), width: 384, height: 497 };
    const makePdfPreview = vi
      .spyOn(imageWork, "makePdfPreview")
      .mockResolvedValue({ preview, pages: 12 });
    const makePreview = vi.spyOn(imageWork, "makePreview");
    const notes = new File(["%PDF-"], "notes.pdf", { type: "application/pdf" });
    const zeke = show({
      answerAttachments: {
        addDroppedFiles: draftWith([
          attachment("a-1", "notes.pdf", {
            media: "pdf",
            size: notes.size,
            status: "waiting",
            uploadedBytes: 0,
            wantsPreview: true,
          }),
        ]),
      },
    });
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    fireEvent.dragEnter(list, filesDrag([notes]));
    fireEvent.drop(screen.getByText("Drop files to attach to #general"), filesDrag([notes]));
    await waitFor(() => expect(callsOf(zeke, "setAttachmentPreview")).toHaveLength(1));
    expect(makePdfPreview).toHaveBeenCalledWith(notes, expect.any(AbortSignal));
    expect(makePreview).not.toHaveBeenCalled();
    expect(callsOf(zeke, "setAttachmentPreview")[0]?.args).toEqual([
      "a-1",
      preview.bytes,
      384,
      497,
      null,
      12,
    ]);
    expect(callsOf(zeke, "readAttachmentImage")).toEqual([]);
  });

  it("give a locked PDF neither a page nor a count", async () => {
    vi.spyOn(imageWork, "makePdfPreview").mockResolvedValue(null);
    const notes = new File(["%PDF-"], "locked.pdf", { type: "application/pdf" });
    const zeke = show({
      answerAttachments: {
        addDroppedFiles: draftWith([
          attachment("a-1", "locked.pdf", {
            media: "pdf",
            size: notes.size,
            status: "waiting",
            uploadedBytes: 0,
            wantsPreview: true,
          }),
        ]),
      },
    });
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    fireEvent.dragEnter(list, filesDrag([notes]));
    fireEvent.drop(screen.getByText("Drop files to attach to #general"), filesDrag([notes]));
    await waitFor(() => expect(callsOf(zeke, "setAttachmentPreview")).toHaveLength(1));
    expect(callsOf(zeke, "setAttachmentPreview")[0]?.args).toEqual(["a-1", null, null, null]);
  });

  it("read nothing of a sound whose upload does not wait for its length", async () => {
    const readSoundLength = vi.spyOn(imageWork, "readSoundLength");
    const zeke = show({
      attachments: draftWith([
        attachment("a-1", "hum.mp3", { media: "mp3", status: "uploading", wantsPreview: false }),
        chosenVideo("a-2", "two.mp4"),
      ]),
      attachmentImage: new Uint8Array([7, 7, 7]),
    });
    vi.spyOn(imageWork, "makeVideoPoster").mockResolvedValue({ poster: null, durationMillis: 1 });
    await waitFor(() => expect(callsOf(zeke, "setAttachmentPreview")).toHaveLength(1));
    expect(callsOf(zeke, "readAttachmentImage").map((call) => call.args)).toEqual([["a-2"]]);
    expect(readSoundLength).not.toHaveBeenCalled();
  });

  it("let a sound's whole read go once its upload stops waiting, and read the next video", async () => {
    const readSoundLength = vi.spyOn(imageWork, "readSoundLength").mockResolvedValue(5_000);
    const posters: Array<(made: { poster: null; durationMillis: number }) => void> = [];
    vi.spyOn(imageWork, "makeVideoPoster").mockImplementation(
      () => new Promise((resolve) => posters.push(resolve)),
    );
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces,
      channels: channelsWith(),
      messages: messagesView(),
      attachments: draftWith([waitingSound(true)]),
      attachmentImage: new Uint8Array([7, 7, 7]),
    });
    const soundRead = Promise.withResolvers<Uint8Array | null>();
    const reads = vi
      .spyOn(window.zeke, "readAttachmentImage")
      .mockImplementationOnce(() => soundRead.promise);
    render(<App />);
    await waitFor(() => expect(reads).toHaveBeenCalledTimes(1));
    act(() =>
      zeke.pushAttachments(draftWith([waitingSound(false), chosenVideo("a-2", "two.mp4")])),
    );
    await waitFor(() => expect(reads).toHaveBeenCalledTimes(2));
    expect(reads.mock.calls[1]?.[1]).toBe("a-2");
    await act(async () => {
      soundRead.resolve(new Uint8Array([1, 2, 3]));
      await soundRead.promise;
    });
    await waitFor(() => expect(posters).toHaveLength(1));
    act(() =>
      zeke.pushAttachments(
        draftWith([
          waitingSound(false),
          chosenVideo("a-2", "two.mp4"),
          chosenVideo("a-3", "three.mp4"),
        ]),
      ),
    );
    act(() => posters[0]!({ poster: null, durationMillis: 1000 }));
    await waitFor(() => expect(posters).toHaveLength(2));
    expect(reads.mock.calls.map((call) => call[1])).toEqual(["a-1", "a-2", "a-3"]);
    act(() => posters[1]!({ poster: null, durationMillis: 1000 }));
    await waitFor(() => expect(callsOf(zeke, "setAttachmentPreview")).toHaveLength(2));
    expect(callsOf(zeke, "setAttachmentPreview").map((call) => call.args[0])).toEqual([
      "a-2",
      "a-3",
    ]);
    expect(readSoundLength).not.toHaveBeenCalled();
  });

  it("hand over a sound with no length when its player could not read one", async () => {
    vi.spyOn(imageWork, "readSoundLength").mockRejectedValue(new Error("Not a sound"));
    const zeke = show({
      attachments: draftWith([
        attachment("a-1", "odd.wav", {
          media: "wav",
          status: "waiting",
          uploadedBytes: 0,
          wantsPreview: true,
        }),
      ]),
      attachmentImage: new Uint8Array([1, 2, 3]),
    });
    await waitFor(() => expect(callsOf(zeke, "setAttachmentPreview")).toHaveLength(1));
    expect(callsOf(zeke, "readAttachmentImage").map((call) => call.args)).toEqual([["a-1"]]);
    const [id, preview, width, height, length] = callsOf(zeke, "setAttachmentPreview")[0]!.args;
    expect([id, preview, width, height, length ?? null]).toEqual(["a-1", null, null, null, null]);
  });

  it("read the whole bytes of a chosen video and a chosen sound one at a time", async () => {
    const posters: Array<(made: { poster: null; durationMillis: number }) => void> = [];
    vi.spyOn(imageWork, "makeVideoPoster").mockImplementation(
      () => new Promise((resolve) => posters.push(resolve)),
    );
    const readSoundLength = vi.spyOn(imageWork, "readSoundLength").mockResolvedValue(9_000);
    const zeke = show({
      attachments: draftWith([
        chosenVideo("a-1", "one.mp4"),
        attachment("a-2", "two.m4a", {
          media: "m4a",
          status: "waiting",
          uploadedBytes: 0,
          wantsPreview: true,
        }),
      ]),
      attachmentImage: new Uint8Array([7, 7, 7]),
    });
    await waitFor(() => expect(posters).toHaveLength(1));
    expect(callsOf(zeke, "readAttachmentImage").map((call) => call.args)).toEqual([["a-1"]]);
    act(() => posters[0]!({ poster: null, durationMillis: 1000 }));
    await waitFor(() => expect(callsOf(zeke, "setAttachmentPreview")).toHaveLength(2));
    expect(callsOf(zeke, "readAttachmentImage").map((call) => call.args)).toEqual([
      ["a-1"],
      ["a-2"],
    ]);
    expect(readSoundLength).toHaveBeenCalledTimes(1);
    expect(callsOf(zeke, "setAttachmentPreview")[1]?.args).toEqual([
      "a-2",
      null,
      null,
      null,
      9_000,
    ]);
  });

  it("hand over a video's length alone when no frame could be drawn", async () => {
    vi.spyOn(imageWork, "makeVideoPoster").mockResolvedValue({
      poster: null,
      durationMillis: 4_000,
    });
    const clip = new File(["clip"], "clip.webm", { type: "video/webm" });
    const zeke = show({
      answerAttachments: {
        addDroppedFiles: draftWith([
          attachment("a-1", "clip.webm", {
            media: "webm",
            size: clip.size,
            status: "waiting",
            uploadedBytes: 0,
            wantsPreview: true,
          }),
        ]),
      },
    });
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    fireEvent.dragEnter(list, filesDrag([clip]));
    fireEvent.drop(screen.getByText("Drop files to attach to #general"), filesDrag([clip]));
    await waitFor(() => expect(callsOf(zeke, "setAttachmentPreview")).toHaveLength(1));
    expect(callsOf(zeke, "setAttachmentPreview")[0]?.args).toEqual([
      "a-1",
      null,
      null,
      null,
      4_000,
    ]);
  });

  it("are made from the bytes the main process reads for a chosen image", async () => {
    const made = { bytes: new ArrayBuffer(8), width: 100, height: 50 };
    const makePreview = vi.spyOn(imageWork, "makePreview").mockResolvedValue(made);
    const zeke = show({
      attachments: draftWith([
        attachment("a-1", "chosen.jpg", { kind: "jpeg", status: "waiting", wantsPreview: true }),
      ]),
      attachmentImage: new Uint8Array([9, 9]),
    });
    await waitFor(() => expect(callsOf(zeke, "setAttachmentPreview")).toHaveLength(1));
    const image = makePreview.mock.calls[0]![0];
    expect(image.type).toBe("image/jpeg");
    expect(image.size).toBe(2);
    expect(callsOf(zeke, "setAttachmentPreview")[0]!.args).toEqual(["a-1", made.bytes, 100, 50]);
  });

  it("are handed over as none when one cannot be made", async () => {
    vi.spyOn(imageWork, "makePreview").mockResolvedValue(null);
    const zeke = show({
      attachments: draftWith([
        attachment("a-1", "odd.webp", { kind: "webp", status: "waiting", wantsPreview: true }),
      ]),
      attachmentImage: new Uint8Array([1]),
    });
    await waitFor(() => expect(callsOf(zeke, "setAttachmentPreview")).toHaveLength(1));
    expect(callsOf(zeke, "setAttachmentPreview")[0]!.args).toEqual(["a-1", null, null, null]);
  });

  it("are handed over as none when the main process has no bytes", async () => {
    const makePreview = vi.spyOn(imageWork, "makePreview");
    const zeke = show({
      attachments: draftWith([
        attachment("a-1", "huge.png", { kind: "png", status: "waiting", wantsPreview: true }),
      ]),
      attachmentImage: null,
    });
    await waitFor(() => expect(callsOf(zeke, "setAttachmentPreview")).toHaveLength(1));
    expect(callsOf(zeke, "setAttachmentPreview")[0]!.args).toEqual(["a-1", null, null, null]);
    expect(makePreview).not.toHaveBeenCalled();
  });
});

describe("The edit box", () => {
  it("has no files: no +, no tray, and a paste of files adds nothing", async () => {
    const zeke = show({ attachments: draftWith([attachment("a-1", "report.pdf")]) });
    const box = await textBox();
    fireEvent.keyDown(box, { key: "ArrowUp" });
    const editBox = await screen.findByRole("textbox", { name: "Edit message" });
    const editor = editBox.closest<HTMLElement>("[data-message-edit]");
    if (editor === null) {
      throw new Error("The edit box is not marked.");
    }
    expect(within(editor).queryByRole("button", { name: "Add files" })).toBeNull();
    expect(within(editor).queryByRole("list", { name: "Files to send" })).toBeNull();
    const pasted = fireEvent.paste(editBox, {
      clipboardData: { files: [pdf()], types: ["Files"] },
    });
    expect(pasted).toBe(true);
    expect(callsOf(zeke, "addDroppedFiles")).toEqual([]);
  });
});

/** An unsent message with one file, being sent. */
const unsent = (extra: Partial<UnsentEncoded>): UnsentEncoded => ({
  clientMessageId: "q-1",
  text: "",
  status: "sending",
  problem: null,
  canDelete: false,
  canTryAgain: false,
  authorName: "Ada Lovelace",
  reply: null,
  files: [
    {
      id: "f-1",
      name: "Northwind renewal.pdf",
      size: 2.4 * megabyte,
      kind: null,
      width: null,
      height: null,
      hasPreview: false,
    },
  ],
  ...extra,
});

describe("An unsent message's files", () => {
  it("show by name, type and size while sending", async () => {
    show({ messages: messagesView({ unsent: [unsent({})] }) });
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const files = within(list).getByRole("list", { name: "Files" });
    expect(within(files).getByText("Northwind renewal.pdf")).toBeTruthy();
    expect(within(files).getByText("PDF · 2.4 MB")).toBeTruthy();
  });

  it("say when its files are gone from the server", async () => {
    show({
      messages: messagesView({
        unsent: [
          unsent({
            status: "not-sent",
            canDelete: true,
            canTryAgain: false,
            problem: "Its files are no longer on the server. Add them again in a new message.",
          }),
        ],
      }),
    });
    expect(
      await screen.findByText(
        "Not sent. Its files are no longer on the server. Add them again in a new message.",
      ),
    ).toBeTruthy();
    // A try would be refused again: Delete only.
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.getByRole("button", { name: "Delete" })).toBeTruthy();
  });

  it("show in Messages not sent, with the reason its files are gone", async () => {
    const files = unsent({}).files;
    show({
      messages: {
        ...messagesView(),
        goneUnsent: [
          {
            accountId: adaAccount.id,
            workspaceId: engineId,
            workspaceName: "Analytical Engine",
            channelId: "c-hidden",
            channelName: "plans",
            clientMessageId: "g-1",
            text: "",
            problem: "Its files are no longer on the server. Add them again in a new message.",
            canTryAgain: false,
            reply: null,
            ...(files === undefined ? {} : { files }),
          },
        ],
      },
    });
    await textBox();
    await userEvent.setup().click(screen.getByRole("button", { name: "See messages not sent" }));
    const dialog = await screen.findByRole("dialog", { name: "Messages not sent" });
    expect(within(dialog).getByText("Northwind renewal.pdf")).toBeTruthy();
    expect(within(dialog).getByText("PDF · 2.4 MB")).toBeTruthy();
    expect(dialog.textContent).toContain(
      "Its files are no longer on the server. Add them again in a new message.",
    );
  });
});
