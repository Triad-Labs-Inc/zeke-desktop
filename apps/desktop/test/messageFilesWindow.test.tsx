// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { MessageFilesViewEncoded, MessagesViewEncoded } from "@zeke/shared";
import { messageFileUrl, messageMediaUrl } from "@zeke/shared/messageFileUrls";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { pdfTileHeight } from "../src/renderer/lib/messageFileLayout.ts";
import { maxColumnHeight } from "../src/renderer/lib/pdfReader.ts";
import { formatTime } from "../src/renderer/lib/messageGroups.ts";
import {
  forgetPlaybackForTests,
  nextPlaybackSpeed,
  playbackSpeeds,
  playbackSpeedWord,
} from "../src/renderer/lib/mediaPlayback.ts";
import {
  type PdfDocument,
  PdfNotOpened,
  PdfOpenFailed,
  type PdfOpening,
  pdfWork,
} from "../src/renderer/lib/pdf.ts";
import {
  adaAccount,
  emptyChannels,
  emptyMessages,
  emptyView,
  installDialogShims,
  noMessageFilesView,
  stubZeke,
} from "./fakeZeke.tsx";

/**
 * The files of saved messages in the window (`message-files.tsx`, the
 * large view in `image-viewer.tsx`, the cards in `file-tile.tsx`), against
 * the fake main process.
 */

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const engineId = "w-engine";
const generalId = "c-general";
type ChannelView = NonNullable<MessagesViewEncoded["channel"]>;
type MessageEncoded = ChannelView["messages"][number];
type FileEncoded = NonNullable<MessageEncoded["files"]>[number];
type OpenThread = NonNullable<ChannelView["thread"]>;

const sentToday = new Date(new Date().setHours(10, 12, 0, 0)).toISOString();

const photo = (id: string, name: string, extra: Partial<FileEncoded> = {}): FileEncoded => ({
  id,
  name,
  size: 120_000,
  kind: "jpeg",
  width: 1200,
  height: 800,
  hasPreview: true,
  ...extra,
});

const report: FileEncoded = {
  id: "f-report",
  name: "report.pdf",
  size: 2_400_077,
  kind: null,
  width: null,
  height: null,
  hasPreview: false,
};

const message = (
  id: string,
  text: string,
  extra: Partial<MessageEncoded> = {},
): MessageEncoded => ({
  id,
  sequence: Number(id.replace(/\D/g, "")) || 1,
  position: Number(id.replace(/\D/g, "")) || 1,
  author: { userId: "u-grace", name: "Grace Hopper" },
  isOwn: false,
  text,
  sentAt: sentToday,
  event: null,
  thread: null,
  reply: null,
  mentions: null,
  mentionsReader: false,
  editedAt: null,
  change: 0,
  canEdit: false,
  deleted: false,
  reactions: [],
  ...extra,
});

const messagesView = (
  messages: ReadonlyArray<MessageEncoded>,
  thread: OpenThread | null = null,
): MessagesViewEncoded => ({
  ...emptyMessages,
  channel: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    channelId: generalId,
    status: "loaded",
    messages: [...messages],
    hasOlder: false,
    olderStatus: "idle",
    unsent: [],
    unsentReplies: [],
    thread,
    sendQueueStatus: "idle",
    queueFull: null,
    savedOnComputer: true,
    edits: [],
    deletes: [],
    editAvailability: "available",
    moderates: false,
    reactionFailures: [],
  },
});

function renderFiles(
  messages: ReadonlyArray<MessageEncoded>,
  options: {
    thread?: OpenThread;
    messageFiles?: MessageFilesViewEncoded;
    readMessagePdf?: Window["zeke"]["readMessagePdf"];
  } = {},
) {
  const zeke = stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces: {
      _tag: "WorkspacesView",
      accounts: [
        {
          accountId: adaAccount.id,
          status: "loaded",
          workspaces: [{ id: engineId, name: "Analytical Engine", role: "member" }],
        },
      ],
      selected: { accountId: adaAccount.id, workspaceId: engineId },
      notice: null,
    },
    channels: {
      ...emptyChannels,
      workspace: {
        accountId: adaAccount.id,
        workspaceId: engineId,
        status: "loaded",
        channels: [
          {
            id: generalId,
            name: "general",
            visibility: "public",
            isGeneral: true,
            isInChannel: true,
            isCreator: false,
            memberCount: 3,
            conversation: null,
          },
        ],
        selectedChannelId: generalId,
        viewedChannel: null,
        people: null,
        browse: null,
        candidates: null,
      },
    },
    messages: messagesView(messages, options.thread ?? null),
    ...(options.messageFiles === undefined ? {} : { messageFiles: options.messageFiles }),
    ...(options.readMessagePdf === undefined ? {} : { readMessagePdf: options.readMessagePdf }),
  });
  render(<App />);
  return zeke;
}

const mainList = () => screen.findByRole("region", { name: "Messages in #general" });
const rowOf = (list: HTMLElement, messageId: string) =>
  list.querySelector<HTMLElement>(`li[data-message-id="${messageId}"]`)!;

const placeOf = (messageId: string, fileId: string) => ({
  accountId: adaAccount.id,
  workspaceId: engineId,
  channelId: generalId,
  messageId,
  fileId,
});

const filesView = (extra: Partial<MessageFilesViewEncoded>): MessageFilesViewEncoded => ({
  ...noMessageFilesView,
  ...extra,
});

describe("pictures in a saved message", () => {
  it("shows one picture in a box of its own shape, reserved before it loads", async () => {
    renderFiles([message("m-1", "The new sign is up.", { files: [photo("f-1", "sign.jpg")] })]);
    const list = await mainList();
    const open = within(list).getByRole("button", { name: "Open sign.jpg" });
    // 1200 by 800 within 360 by 280: 360 by 240, its height following
    // its width, so a narrower column scales it down whole.
    expect(open.style.width).toBe("360px");
    expect(open.style.aspectRatio).toBe("360 / 240");
    // A height of the button's own would win over the ratio and crop the picture to it.
    expect(open.className).not.toMatch(/(?:^|\s)(?:h|size)-/);
    expect(open.className).toContain("max-w-full");
    const image = within(open).getByRole<HTMLImageElement>("img", { name: "sign.jpg" });
    expect(image.getAttribute("src")).toBe(messageFileUrl(placeOf("m-1", "f-1"), "preview"));
    expect(image.getAttribute("loading")).toBe("lazy");
    expect(image.getAttribute("decoding")).toBe("async");
    expect(image.getAttribute("draggable")).toBe("false");
  });

  it("gives a picture of no known size a fixed box, and never enlarges a small one", async () => {
    renderFiles([
      message("m-1", "Unknown", { files: [photo("f-1", "a.jpg", { width: null, height: null })] }),
      message("m-2", "Small", { files: [photo("f-2", "b.jpg", { width: 100, height: 50 })] }),
    ]);
    const list = await mainList();
    const unknown = within(list).getByRole("button", { name: "Open a.jpg" });
    expect([unknown.style.width, unknown.style.aspectRatio]).toEqual(["320px", "320 / 200"]);
    const small = within(list).getByRole("button", { name: "Open b.jpg" });
    expect([small.style.width, small.style.aspectRatio]).toEqual(["100px", "100 / 50"]);
  });

  it("shows several pictures as 148 by 110 frames in 150-wide cards", async () => {
    renderFiles([
      message("m-1", "", {
        files: [photo("f-1", "one.jpg"), photo("f-2", "two.jpg"), photo("f-3", "three.jpg")],
      }),
    ]);
    const list = await mainList();
    const tiles = within(within(list).getByRole("list", { name: "Pictures" })).getAllByRole(
      "button",
    );
    expect(tiles.map((tile) => tile.getAttribute("aria-label"))).toEqual([
      "Open one.jpg",
      "Open two.jpg",
      "Open three.jpg",
    ]);
    for (const tile of tiles) {
      expect([tile.style.width, tile.style.height]).toEqual(["148px", "110px"]);
      // With its 1px hairline border on each side, the card is 150 wide.
      expect(tile.closest<HTMLElement>("[data-image-card]")!.style.width).toBe("150px");
    }
  });

  it("draws a placeholder, asking for nothing, for a picture too large to show whole with no preview", async () => {
    renderFiles([
      message("m-1", "Huge", {
        files: [photo("f-1", "huge.png", { kind: "png", hasPreview: false, size: 9_000_000 })],
      }),
    ]);
    const list = await mainList();
    const open = within(list).getByRole("button", { name: "Open huge.png" });
    expect(open.querySelector("img")).toBeNull();
  });

  it("shows a small picture with no preview whole", async () => {
    renderFiles([
      message("m-1", "Gif", {
        files: [photo("f-1", "wave.gif", { kind: "gif", hasPreview: false, size: 40_000 })],
      }),
    ]);
    const list = await mainList();
    expect(
      within(list).getByRole<HTMLImageElement>("img", { name: "wave.gif" }).getAttribute("src"),
    ).toBe(messageFileUrl(placeOf("m-1", "f-1"), "preview"));
  });

  it("says a file the server no longer has is gone, and loads nothing", async () => {
    renderFiles([message("m-1", "Gone", { files: [photo("f-1", "gone.jpg")] })], {
      messageFiles: filesView({ unavailable: [{ accountId: adaAccount.id, fileId: "f-1" }] }),
    });
    const list = await mainList();
    expect(within(list).getByText("This file is no longer available.")).toBeTruthy();
    expect(within(list).queryByRole("button", { name: "Open gone.jpg" })).toBeNull();
    expect(list.querySelector("img")).toBeNull();
  });

  it("offers Try again for a picture waiting for the connection, and shows it once the server answers", async () => {
    const zeke = renderFiles([message("m-1", "Wait", { files: [photo("f-1", "wait.jpg")] })], {
      messageFiles: filesView({
        waiting: [{ accountId: adaAccount.id, fileId: "f-1", rendition: "preview" }],
      }),
    });
    const list = await mainList();
    expect(within(list).getByText("Could not load.")).toBeTruthy();
    await userEvent
      .setup()
      .click(within(list).getByRole("button", { name: "Try again: wait.jpg" }));
    expect(zeke.messageFileCalls).toContainEqual({
      name: "retryMessageFile",
      accountId: adaAccount.id,
      fileId: "f-1",
    });
    act(() =>
      zeke.pushMessageFiles(
        filesView({ attempts: [{ accountId: adaAccount.id, fileId: "f-1", attempt: 1 }] }),
      ),
    );
    expect(within(list).getByRole("button", { name: "Open wait.jpg" })).toBeTruthy();
  });

  it("leaves a tile alone when only its large view failed for the connection", async () => {
    renderFiles([message("m-1", "Big", { files: [photo("f-1", "big.jpg")] })], {
      messageFiles: filesView({
        waiting: [{ accountId: adaAccount.id, fileId: "f-1", rendition: "image" }],
      }),
    });
    const list = await mainList();
    expect(within(list).getByRole("img", { name: "big.jpg" })).toBeTruthy();
    expect(within(list).queryByText("Could not load.")).toBeNull();
  });

  it("draws a placeholder, asking nothing again, for a tile's picture the main process refused", async () => {
    const zeke = renderFiles([message("m-1", "Huge", { files: [photo("f-1", "huge.png")] })]);
    const list = await mainList();
    // The `<img>` fails first, then the view says why.
    fireEvent.error(within(list).getByRole("img", { name: "huge.png" }));
    act(() =>
      zeke.pushMessageFiles(
        filesView({ refused: [{ accountId: adaAccount.id, fileId: "f-1", rendition: "preview" }] }),
      ),
    );
    const open = within(list).getByRole("button", { name: "Open huge.png" });
    expect(open.querySelector("img")).toBeNull();
    expect(within(list).queryByText("Could not load.")).toBeNull();
    expect(within(list).queryByRole("button", { name: "Try again: huge.png" })).toBeNull();
  });

  it("loads a picture that failed again with a new address when the attempt grows", async () => {
    const zeke = renderFiles([message("m-1", "Fail", { files: [photo("f-1", "fail.jpg")] })]);
    const list = await mainList();
    fireEvent.error(within(list).getByRole("img", { name: "fail.jpg" }));
    expect(within(list).getByText("Could not load.")).toBeTruthy();
    act(() =>
      zeke.pushMessageFiles(
        filesView({ attempts: [{ accountId: adaAccount.id, fileId: "f-1", attempt: 1 }] }),
      ),
    );
    expect(within(list).getByRole("img", { name: "fail.jpg" }).getAttribute("src")).toBe(
      `${messageFileUrl(placeOf("m-1", "f-1"), "preview")}?attempt=1`,
    );
  });
});

describe("the large view", () => {
  const three = message("m-1", "", {
    files: [photo("f-1", "one.jpg"), photo("f-2", "site-front.jpg"), photo("f-3", "three.jpg")],
  });
  const time = formatTime(sentToday);

  it("opens at the picture pressed, with its name and the line under it", async () => {
    const user = userEvent.setup();
    renderFiles([three]);
    const list = await mainList();
    await user.click(within(list).getByRole("button", { name: "Open site-front.jpg" }));
    const viewer = await screen.findByRole("dialog", { name: "site-front.jpg" });
    expect(
      within(viewer).getByText(`Grace Hopper in #general · today at ${time} · 1200 × 800 · 120 KB`),
    ).toBeTruthy();
    expect(within(viewer).getByText("2 of 3 images in message")).toBeTruthy();
    const large = within(viewer).getByRole<HTMLImageElement>("img", { name: "site-front.jpg" });
    expect(large.getAttribute("src")).toBe(messageFileUrl(placeOf("m-1", "f-2"), "image"));
    expect(large.getAttribute("draggable")).toBe("false");
    // Its preview shows scaled up on the stage while it loads.
    const stage = viewer.querySelector("[data-lightbox-stage]")!;
    expect(
      stage.querySelector(`img[src="${messageFileUrl(placeOf("m-1", "f-2"), "preview")}"]`),
    ).not.toBeNull();
    fireEvent.load(large);
    expect(
      stage.querySelector(`img[src="${messageFileUrl(placeOf("m-1", "f-2"), "preview")}"]`),
    ).toBeNull();
  });

  it("names someone only in Slack by their Slack name in the line under it", async () => {
    const user = userEvent.setup();
    renderFiles([
      message("m-1", "", {
        author: null,
        slackAuthor: {
          slackPersonId: "s-dana",
          name: "Dana Okafor",
          kind: "person",
          company: null,
          hasPicture: false,
        },
        fromSlack: true,
        files: [photo("f-1", "board.jpg")],
      }),
    ]);
    await user.click(within(await mainList()).getByRole("button", { name: "Open board.jpg" }));
    const viewer = await screen.findByRole("dialog", { name: "board.jpg" });
    expect(
      within(viewer).getByText(`Dana Okafor in #general · today at ${time} · 1200 × 800 · 120 KB`),
    ).toBeTruthy();
  });

  it("streams a picture with no preview once: a spinner stands in, never the tile's address", async () => {
    const user = userEvent.setup();
    renderFiles([
      message("m-1", "", {
        files: [photo("f-1", "small.png", { kind: "png", size: 40_000, hasPreview: false })],
      }),
    ]);
    await user.click(within(await mainList()).getByRole("button", { name: "Open small.png" }));
    const viewer = await screen.findByRole("dialog", { name: "small.png" });
    const sources = [...viewer.querySelectorAll("img")].map((image) => image.getAttribute("src"));
    expect(sources).toEqual([messageFileUrl(placeOf("m-1", "f-1"), "image")]);
    expect(within(viewer).getByRole("status", { name: "Loading the picture" })).toBeTruthy();
  });

  it("moves through the message's pictures with the arrows and the arrow keys", async () => {
    const user = userEvent.setup();
    renderFiles([three]);
    const list = await mainList();
    await user.click(within(list).getByRole("button", { name: "Open site-front.jpg" }));
    await screen.findByRole("dialog", { name: "site-front.jpg" });
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("dialog", { name: "three.jpg" })).toBeTruthy();
    expect(screen.getByText("3 of 3 images in message")).toBeTruthy();
    // From the last back to the first.
    await user.click(screen.getByRole("button", { name: "Next picture" }));
    expect(screen.getByRole("dialog", { name: "one.jpg" })).toBeTruthy();
    await user.keyboard("{ArrowLeft}");
    expect(screen.getByRole("dialog", { name: "three.jpg" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Previous picture" }));
    expect(screen.getByRole("dialog", { name: "site-front.jpg" })).toBeTruthy();
  });

  it("says no 'N of M' and offers no arrows or filmstrip for a message of one picture", async () => {
    const user = userEvent.setup();
    renderFiles([message("m-1", "One", { files: [photo("f-1", "only.jpg")] })]);
    await user.click(within(await mainList()).getByRole("button", { name: "Open only.jpg" }));
    const viewer = await screen.findByRole("dialog", { name: "only.jpg" });
    expect(
      within(viewer).getByText(`Grace Hopper in #general · today at ${time} · 1200 × 800 · 120 KB`),
    ).toBeTruthy();
    expect(within(viewer).queryByRole("button", { name: "Next picture" })).toBeNull();
    expect(within(viewer).queryByRole("list", { name: "Images in message" })).toBeNull();
  });

  it("closes on Escape and gives the focus back to the picture pressed", async () => {
    const user = userEvent.setup();
    renderFiles([three]);
    const opener = within(await mainList()).getByRole("button", { name: "Open three.jpg" });
    await user.click(opener);
    await screen.findByRole("dialog", { name: "three.jpg" });
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("closes on a press outside the picture, and with its close button", async () => {
    const user = userEvent.setup();
    renderFiles([three]);
    const list = await mainList();
    await user.click(within(list).getByRole("button", { name: "Open one.jpg" }));
    const viewer = await screen.findByRole("dialog", { name: "one.jpg" });
    // A press on the picture itself keeps it open.
    await user.click(within(viewer).getByRole("img", { name: "one.jpg" }));
    expect(screen.getByRole("dialog", { name: "one.jpg" })).toBeTruthy();
    await user.click(viewer);
    expect(screen.queryByRole("dialog")).toBeNull();

    await user.click(within(list).getByRole("button", { name: "Open one.jpg" }));
    await user.click(
      within(await screen.findByRole("dialog", { name: "one.jpg" })).getByRole("button", {
        name: "Close",
      }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("downloads the picture shown", async () => {
    const user = userEvent.setup();
    const zeke = renderFiles([three]);
    await user.click(within(await mainList()).getByRole("button", { name: "Open one.jpg" }));
    const viewer = await screen.findByRole("dialog", { name: "one.jpg" });
    await user.click(within(viewer).getByRole("button", { name: "Save" }));
    expect(zeke.messageFileCalls).toContainEqual({
      name: "downloadMessageFile",
      place: placeOf("m-1", "f-1"),
    });
  });

  it("says a picture that did not load could not be loaded, with Try again", async () => {
    const user = userEvent.setup();
    const zeke = renderFiles([three]);
    await user.click(within(await mainList()).getByRole("button", { name: "Open one.jpg" }));
    const viewer = await screen.findByRole("dialog", { name: "one.jpg" });
    fireEvent.error(within(viewer).getByRole("img", { name: "one.jpg" }));
    expect(within(viewer).getByText("This picture could not be loaded.")).toBeTruthy();
    await user.click(within(viewer).getByRole("button", { name: "Try again" }));
    expect(zeke.messageFileCalls).toContainEqual({
      name: "retryMessageFile",
      accountId: adaAccount.id,
      fileId: "f-1",
    });
    expect(within(viewer).getByRole("img", { name: "one.jpg" }).getAttribute("src")).toBe(
      `${messageFileUrl(placeOf("m-1", "f-1"), "image")}?attempt=1`,
    );
  });

  it("shows only the preview of a picture too large to load whole, and says to download it", async () => {
    const user = userEvent.setup();
    const zeke = renderFiles([
      message("m-1", "", {
        files: [
          // Said to be 120 megapixels.
          photo("f-1", "huge.jpg", { width: 12_000, height: 10_000 }),
          // 60 MiB.
          photo("f-2", "heavy.png", { kind: "png", size: 60 * 1024 * 1024 }),
          photo("f-3", "fine.jpg"),
        ],
      }),
    ]);
    await user.click(within(await mainList()).getByRole("button", { name: "Open huge.jpg" }));
    const viewer = await screen.findByRole("dialog", { name: "huge.jpg" });
    // The stage's pictures, not the filmstrip's.
    const shown = () =>
      Array.from(viewer.querySelectorAll("[data-lightbox-stage] img"), (img) =>
        img.getAttribute("src"),
      );
    expect(
      within(viewer).getByText("This picture is too large to show. Download it instead."),
    ).toBeTruthy();
    expect(shown()).toEqual([messageFileUrl(placeOf("m-1", "f-1"), "preview")]);
    await user.click(within(viewer).getByRole("button", { name: "Save" }));
    expect(zeke.messageFileCalls).toContainEqual({
      name: "downloadMessageFile",
      place: placeOf("m-1", "f-1"),
    });
    await user.keyboard("{ArrowRight}");
    expect(shown()).toEqual([messageFileUrl(placeOf("m-1", "f-2"), "preview")]);
    await user.keyboard("{ArrowRight}");
    // A picture of a usual size loads whole.
    expect(shown()).toContain(messageFileUrl(placeOf("m-1", "f-3"), "image"));
  });

  it("says a picture the main process refused for its header is too large to show", async () => {
    const user = userEvent.setup();
    const zeke = renderFiles([three]);
    await user.click(within(await mainList()).getByRole("button", { name: "Open one.jpg" }));
    const viewer = await screen.findByRole("dialog", { name: "one.jpg" });
    // The `<img>` fails first, then the view says why: no Try again.
    fireEvent.error(within(viewer).getByRole("img", { name: "one.jpg" }));
    act(() =>
      zeke.pushMessageFiles(
        filesView({ refused: [{ accountId: adaAccount.id, fileId: "f-1", rendition: "image" }] }),
      ),
    );
    expect(
      within(viewer).getByText("This picture is too large to show. Download it instead."),
    ).toBeTruthy();
    expect(within(viewer).queryByRole("button", { name: "Try again" })).toBeNull();
    expect(within(viewer).getByRole("button", { name: "Save" })).toBeTruthy();
  });

  it("moves on from a picture no longer available, and closes when none is left", async () => {
    const user = userEvent.setup();
    const zeke = renderFiles([three]);
    await user.click(within(await mainList()).getByRole("button", { name: "Open one.jpg" }));
    expect(await screen.findByRole("dialog", { name: "one.jpg" })).toBeTruthy();
    const gone = (...fileIds: Array<string>) =>
      act(() =>
        zeke.pushMessageFiles(
          filesView({
            unavailable: fileIds.map((fileId) => ({ accountId: adaAccount.id, fileId })),
          }),
        ),
      );
    gone("f-1");
    const viewer = screen.getByRole("dialog", { name: "site-front.jpg" });
    expect(within(viewer).getByText("2 of 3 images in message")).toBeTruthy();
    // The arrows skip a picture that is gone.
    gone("f-1", "f-3");
    await user.click(within(viewer).getByRole("button", { name: "Next picture" }));
    expect(screen.getByRole("dialog", { name: "site-front.jpg" })).toBeTruthy();
    gone("f-1", "f-2", "f-3");
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("closes when its message is deleted, here or elsewhere", async () => {
    const user = userEvent.setup();
    const zeke = renderFiles([three, message("m-2", "After")]);
    const list = await mainList();
    await user.click(within(list).getByRole("button", { name: "Open one.jpg" }));
    expect(await screen.findByRole("dialog", { name: "one.jpg" })).toBeTruthy();
    // Missing for a moment (a page that replaced the run): it stays.
    act(() => zeke.pushMessages(messagesView([message("m-2", "After")])));
    expect(screen.getByRole("dialog", { name: "one.jpg" })).toBeTruthy();
    // Dropped as deleted: it closes, asking for nothing more.
    const dropped = messagesView([message("m-2", "After")]);
    act(() =>
      zeke.pushMessages({ ...dropped, channel: { ...dropped.channel!, droppedIds: ["m-1"] } }),
    );
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("closes when its message shows deleted, its channel or account leaves the screen, or its thread closes", async () => {
    const user = userEvent.setup();
    const zeke = renderFiles([three]);
    const openOne = async () => {
      await user.click(within(await mainList()).getByRole("button", { name: "Open one.jpg" }));
      expect(await screen.findByRole("dialog", { name: "one.jpg" })).toBeTruthy();
    };
    await openOne();
    act(() => zeke.pushMessages(messagesView([{ ...three, deleted: true, text: "", files: [] }])));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    act(() => zeke.pushMessages(messagesView([three])));
    await openOne();
    // Another channel on screen (a notification's click, say).
    const elsewhere = messagesView([three]);
    act(() =>
      zeke.pushMessages({ ...elsewhere, channel: { ...elsewhere.channel!, channelId: "c-other" } }),
    );
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    act(() => zeke.pushMessages(messagesView([three])));
    await openOne();
    // Its account signed out: no channel of it on screen.
    act(() => zeke.pushMessages({ ...messagesView([]), channel: null }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("closes when the thread it was opened from closes", async () => {
    const user = userEvent.setup();
    const parent = message("m-1", "Ship it?", { files: [photo("f-1", "parent.jpg")] });
    const reply = message("m-2", "Here", {
      files: [photo("f-2", "reply.jpg")],
      reply: {
        parentMessageId: "m-1",
        parentSequence: 1,
        parentExcerpt: "Ship it?",
        parentExcerptCut: false,
        alsoInChannel: false,
      },
    });
    const thread: OpenThread = {
      parentMessageId: "m-1",
      parent,
      replies: [reply],
      status: "loaded",
      hasOlder: false,
      olderStatus: "idle",
      unsent: [],
      newAfterSequence: null,
      following: false,
    };
    const zeke = renderFiles([parent], { thread });
    const panel = await screen.findByRole("complementary", { name: "Thread" });
    await user.click(within(panel).getByRole("button", { name: "Open reply.jpg" }));
    expect(await screen.findByRole("dialog", { name: "reply.jpg" })).toBeTruthy();
    act(() => zeke.pushMessages(messagesView([parent])));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});

/** The file card's report on its way, done, failed or gone. */
const download = (status: "downloading" | "done" | "failed" | "gone", received = 0) =>
  filesView({
    downloads: [{ accountId: adaAccount.id, fileId: report.id, status, received, size: 1000 }],
  });

describe("file cards", () => {
  it("names the file with its type and size, and downloads it on a press", async () => {
    const user = userEvent.setup();
    const zeke = renderFiles([message("m-1", "Signed copy.", { files: [report] })]);
    const list = await mainList();
    expect(within(list).getByText("report.pdf")).toBeTruthy();
    expect(within(list).getByText("PDF · 2.4 MB")).toBeTruthy();
    const card = within(list).getByRole("button", { name: "Download report.pdf" });
    // Pointed at or focused, the card takes the strong border and the paper background.
    const frame = card.closest<HTMLElement>("[data-file-card]")!;
    expect(frame.className).toContain("hover:border-border-strong");
    expect(frame.className).toContain("has-focus-visible:bg-sidebar");
    await user.click(card);
    expect(zeke.messageFileCalls).toEqual([
      { name: "downloadMessageFile", place: placeOf("m-1", report.id) },
    ]);
  });

  it("describes the card's button by its kind and size, and where its download stands", async () => {
    const zeke = renderFiles([message("m-1", "Signed copy.", { files: [report] })]);
    const list = await mainList();
    const card = within(list).getByRole("button", { name: "Download report.pdf" });
    expect(card.getAttribute("aria-describedby")).not.toBeNull();
    expect(document.getElementById(card.getAttribute("aria-describedby")!)?.textContent).toBe(
      "PDF · 2.4 MB",
    );
    act(() => zeke.pushMessageFiles(download("downloading", 420)));
    const busy = within(list).getByRole("button", { name: "Downloading report.pdf" });
    expect(document.getElementById(busy.getAttribute("aria-describedby")!)?.textContent).toBe(
      "Downloading… 42%",
    );
  });

  it("says once, in the list's one polite region, that a download it started ended", async () => {
    const user = userEvent.setup();
    const zeke = renderFiles([
      message("m-1", "Signed copy.", { files: [report] }),
      message("m-2", "Another", { files: [{ ...report, id: "f-other", name: "other.pdf" }] }),
    ]);
    const list = await mainList();
    const regions = list.querySelectorAll("[data-download-announcements]");
    expect(regions).toHaveLength(1);
    const region = regions[0]!;
    expect(region.getAttribute("aria-live")).toBe("polite");
    // Its containing block is inside the list's scroller: placed against an
    // ancestor outside it, the hidden region made the whole window scrollable.
    expect(region.parentElement?.className).toContain("relative");
    expect(region.parentElement?.closest("[data-list-scroller]")).not.toBeNull();
    // A download nobody pressed here (the large view's) says nothing.
    act(() => zeke.pushMessageFiles(download("downloading", 100)));
    act(() => zeke.pushMessageFiles(download("done", 1000)));
    expect(region.textContent).toBe("");

    await user.click(within(list).getByRole("button", { name: "Download report.pdf again" }));
    for (const received of [100, 420, 900]) {
      act(() => zeke.pushMessageFiles(download("downloading", received)));
    }
    // Nothing for its progress.
    expect(region.textContent).toBe("");
    act(() => zeke.pushMessageFiles(download("done", 1000)));
    expect(region.textContent).toBe("report.pdf downloaded.");
    // Said once: another view changes nothing.
    act(() => zeke.pushMessageFiles(download("done", 1000)));
    expect(region.querySelectorAll("p")).toHaveLength(1);

    await user.click(within(list).getByRole("button", { name: "Download report.pdf again" }));
    act(() => zeke.pushMessageFiles(download("downloading", 100)));
    act(() => zeke.pushMessageFiles(download("failed")));
    expect(region.textContent).toBe("report.pdf could not be downloaded.");
  });

  it("cuts a long name in the middle so its ending stays", async () => {
    renderFiles([
      message("m-1", "Export", {
        files: [{ ...report, name: "accounts-export-november-final-final-v3.csv" }],
      }),
    ]);
    const list = await mainList();
    // The whole name shows on hover over the card's button, which takes the pointer.
    const card = within(list).getByTitle("accounts-export-november-final-final-v3.csv");
    expect(card.tagName).toBe("BUTTON");
    expect(within(list).getByText(/^accounts-export-.+….+-v3\.csv$/)).toBeTruthy();
  });

  it("shows a download's progress, then Show in Finder, then Try again after a failure", async () => {
    const user = userEvent.setup();
    const zeke = renderFiles([message("m-1", "Signed copy.", { files: [report] })]);
    const list = await mainList();

    act(() => zeke.pushMessageFiles(download("downloading", 420)));
    expect(within(list).getByText("Downloading… 42%")).toBeTruthy();
    expect(
      within(list).getByRole("progressbar", { hidden: true }).getAttribute("aria-valuenow"),
    ).toBe("42");

    act(() => zeke.pushMessageFiles(download("done", 1000)));
    await user.click(within(list).getByRole("button", { name: "Show in Finder: report.pdf" }));
    expect(zeke.messageFileCalls).toContainEqual({
      name: "showDownloadedFile",
      accountId: adaAccount.id,
      fileId: report.id,
    });
    // Another press saves another copy.
    await user.click(within(list).getByRole("button", { name: "Download report.pdf again" }));
    expect(
      zeke.messageFileCalls.filter((call) => call.name === "downloadMessageFile"),
    ).toHaveLength(1);

    // Saved again as "report (1).pdf": Show in Finder names that copy, the one it shows.
    act(() =>
      zeke.pushMessageFiles(
        filesView({
          downloads: [
            {
              accountId: adaAccount.id,
              fileId: report.id,
              status: "done",
              received: 1000,
              size: 1000,
              savedName: "report (1).pdf",
            },
          ],
        }),
      ),
    );
    expect(
      within(list).getByRole("button", { name: "Show in Finder: report (1).pdf" }),
    ).toBeTruthy();

    act(() => zeke.pushMessageFiles(download("failed")));
    expect(within(list).getByText("Download failed. Try again")).toBeTruthy();
    await user.click(within(list).getByRole("button", { name: "Try again: download report.pdf" }));
    expect(
      zeke.messageFileCalls.filter((call) => call.name === "downloadMessageFile"),
    ).toHaveLength(2);
  });

  it("says a file the server no longer has is gone, with no action", async () => {
    const zeke = renderFiles([message("m-1", "Signed copy.", { files: [report] })]);
    const list = await mainList();
    act(() => zeke.pushMessageFiles(download("gone")));
    expect(within(list).getByText("This file is no longer available.")).toBeTruthy();
    expect(within(list).queryByRole("button", { name: /report\.pdf/ })).toBeNull();
  });

  it("shows an SVG as a card, never as a picture", async () => {
    renderFiles([
      message("m-1", "Logo", { files: [{ ...report, id: "f-svg", name: "logo.svg" }] }),
    ]);
    const list = await mainList();
    expect(within(list).getByRole("button", { name: "Download logo.svg" })).toBeTruthy();
    expect(within(list).getByText("SVG · 2.4 MB · Download only")).toBeTruthy();
    expect(list.querySelector("img")).toBeNull();
  });
});

describe("where files show", () => {
  it("shows a message's files in the thread panel, the parent's and the replies'", async () => {
    const parent = message("m-1", "Ship it?", {
      files: [photo("f-1", "parent.jpg")],
      thread: {
        replyCount: 1,
        lastReplyAt: sentToday,
        lastReplySequence: 2,
        recentRepliers: [],
        following: true,
        lastSeenSequence: 2,
        hasNew: false,
      },
    });
    const reply = message("m-2", "Here", {
      files: [report],
      reply: {
        parentMessageId: "m-1",
        parentSequence: 1,
        parentExcerpt: "Ship it?",
        parentExcerptCut: false,
        alsoInChannel: false,
      },
    });
    renderFiles([parent], {
      thread: {
        parentMessageId: "m-1",
        parent,
        replies: [reply],
        status: "loaded",
        hasOlder: false,
        olderStatus: "idle",
        unsent: [],
        newAfterSequence: null,
        following: false,
      },
    });
    const panel = await screen.findByRole("complementary", { name: "Thread" });
    expect(within(panel).getByRole("button", { name: "Open parent.jpg" })).toBeTruthy();
    expect(within(panel).getByRole("button", { name: "Download report.pdf" })).toBeTruthy();
  });

  it("shows just the files of a message with no text, and files under an edited one", async () => {
    renderFiles([
      message("m-1", "", { files: [photo("f-1", "alone.jpg")] }),
      message("m-2", "Fixed the typo", {
        files: [report],
        editedAt: sentToday,
        change: 1,
        author: { userId: "u-alan", name: "Alan Turing" },
      }),
    ]);
    const list = await mainList();
    const alone = rowOf(list, "m-1");
    expect(within(alone).getByText("Grace Hopper")).toBeTruthy();
    expect(within(alone).getByRole("button", { name: "Open alone.jpg" })).toBeTruthy();
    // No empty line of text.
    expect(alone.querySelector(".wrap-anywhere")).toBeNull();
    const edited = rowOf(list, "m-2");
    expect(within(edited).getByText("(edited)")).toBeTruthy();
    expect(within(edited).getByRole("button", { name: "Download report.pdf" })).toBeTruthy();
  });

  it("shows no files on a deleted row", async () => {
    renderFiles([
      message("m-1", "", {
        deleted: true,
        author: null,
        files: [photo("f-1", "deleted.jpg")],
        thread: {
          replyCount: 1,
          lastReplyAt: sentToday,
          lastReplySequence: 2,
          recentRepliers: [],
          following: false,
          lastSeenSequence: 0,
          hasNew: false,
        },
      }),
    ]);
    const list = await mainList();
    expect(within(list).getByText("This message was deleted.")).toBeTruthy();
    expect(within(list).queryByRole("button", { name: "Open deleted.jpg" })).toBeNull();
  });

  it("gives a message of files alone after one with files its own group", async () => {
    renderFiles([
      message("m-1", "Text", { files: [photo("f-1", "a.jpg")] }),
      // The same author, a moment later: its own group all the same.
      message("m-2", "", { files: [photo("f-2", "b.jpg")] }),
    ]);
    const list = await mainList();
    const row = rowOf(list, "m-2");
    // Its name shows, not only for screen readers.
    expect(within(row).getByText("Grace Hopper").classList.contains("sr-only")).toBe(false);
  });

  it("says how many files a copied history left behind, even with no text", async () => {
    renderFiles([
      message("m-1", "", { filesNotCopied: 3 }),
      message("m-2", "Kept", {
        filesNotCopied: 1,
        author: { userId: "u-alan", name: "Alan Turing" },
      }),
    ]);
    const list = await mainList();
    const onlyLine = rowOf(list, "m-1");
    expect(within(onlyLine).getByText("Grace Hopper")).toBeTruthy();
    expect(within(onlyLine).getByText("3 files were not carried over.")).toBeTruthy();
    expect(within(rowOf(list, "m-2")).getByText("1 file was not carried over.")).toBeTruthy();
  });
});

/** `prefers-reduced-motion: reduce` answered `reduce`. */
const stubMotion = (reduce: boolean) =>
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: reduce && query === "(prefers-reduced-motion: reduce)",
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));

const gif = (id: string, name: string, hasPreview: boolean) =>
  photo(id, name, { kind: "gif", size: 300_000, width: 400, height: 300, hasPreview });

describe("reduced motion", () => {
  it("shows an animated picture's tile still: its preview, or a placeholder, never the whole picture", async () => {
    stubMotion(true);
    renderFiles([
      message("m-1", "", {
        files: [gif("f-1", "still.gif", true), gif("f-2", "moving.gif", false)],
      }),
    ]);
    const list = await mainList();
    const withPreview = within(list).getByRole("button", { name: "Open still.gif" });
    expect(within(withPreview).getByRole("img", { name: "still.gif" }).getAttribute("src")).toBe(
      messageFileUrl(placeOf("m-1", "f-1"), "preview"),
    );
    // No preview: the tile would get the whole, moving picture, so it shows none.
    const without = within(list).getByRole("button", { name: "Open moving.gif" });
    expect(without.querySelector("img")).toBeNull();
  });

  it("shows the whole picture in a tile as before with reduced motion off", async () => {
    stubMotion(false);
    renderFiles([
      message("m-1", "", { files: [gif("f-1", "a.gif", true), gif("f-2", "moving.gif", false)] }),
    ]);
    const list = await mainList();
    const without = within(list).getByRole("button", { name: "Open moving.gif" });
    expect(without.querySelector("img")).not.toBeNull();
  });

  it("opens an animated picture still in the large view, and Play loads it moving", async () => {
    stubMotion(true);
    const user = userEvent.setup();
    renderFiles([message("m-1", "", { files: [gif("f-1", "dance.gif", true)] })]);
    await user.click(within(await mainList()).getByRole("button", { name: "Open dance.gif" }));
    const viewer = await screen.findByRole("dialog", { name: "dance.gif" });
    const whole = messageFileUrl(placeOf("m-1", "f-1"), "image");
    expect(within(viewer).getByRole("img", { name: "dance.gif" }).getAttribute("src")).toBe(
      messageFileUrl(placeOf("m-1", "f-1"), "preview"),
    );
    expect(viewer.querySelector(`img[src="${whole}"]`)).toBeNull();
    await user.click(within(viewer).getByRole("button", { name: "Play" }));
    expect(viewer.querySelector(`img[src="${whole}"]`)).not.toBeNull();
  });

  it("opens an animated picture moving with reduced motion off, and a still one as ever", async () => {
    stubMotion(false);
    const user = userEvent.setup();
    renderFiles([message("m-1", "", { files: [gif("f-1", "dance.gif", true)] })]);
    await user.click(within(await mainList()).getByRole("button", { name: "Open dance.gif" }));
    const viewer = await screen.findByRole("dialog", { name: "dance.gif" });
    expect(
      viewer.querySelector(`img[src="${messageFileUrl(placeOf("m-1", "f-1"), "image")}"]`),
    ).not.toBeNull();
    expect(within(viewer).queryByRole("button", { name: "Play" })).toBeNull();
  });
});

const clip = (id: string, name: string, extra: Partial<FileEncoded> = {}): FileEncoded => ({
  id,
  name,
  size: 64_000_000,
  kind: null,
  width: 1920,
  height: 1080,
  hasPreview: true,
  media: { kind: "mp4", durationMillis: 124_000, pages: null },
  ...extra,
});

describe("videos in a saved message", () => {
  afterEach(() => {
    forgetPlaybackForTests();
  });

  it("shows its poster, its length and a play button, and loads nothing of it before play", async () => {
    renderFiles([message("m-1", "The engine running.", { files: [clip("f-1", "engine.mp4")] })]);
    const list = await mainList();
    const play = within(list).getByRole("button", { name: "Play engine.mp4" });
    const tile = play.closest<HTMLElement>("[data-video-tile]")!;
    // 1920 by 1080 at 440 wide: 440 by 248, its height following its width.
    expect(tile.style.width).toBe("440px");
    expect(tile.style.aspectRatio).toBe("440 / 248");
    const poster = play.querySelector("img")!;
    expect(poster.getAttribute("src")).toBe(messageFileUrl(placeOf("m-1", "f-1"), "preview"));
    expect(within(play).getByText("2:04")).toBeTruthy();
    expect(within(list).getByText("engine.mp4 · 64 MB")).toBeTruthy();
    // No player, so no request for the video, until the person presses play.
    expect(list.querySelector("video")).toBeNull();
    expect(within(list).getByRole("button", { name: "Download engine.mp4" })).toBeTruthy();
  });

  it("makes a portrait video a narrower tile, never stretched", async () => {
    renderFiles([
      message("m-1", "Tall.", { files: [clip("f-1", "tall.mp4", { width: 1080, height: 1920 })] }),
    ]);
    const list = await mainList();
    const tile = within(list)
      .getByRole("button", { name: "Play tall.mp4" })
      .closest<HTMLElement>("[data-video-tile]")!;
    // At most 280 high: 158 wide.
    expect(tile.style.aspectRatio).toBe("158 / 280");
  });

  it("shows a quiet card with a film icon when it has no poster, and no length it does not know", async () => {
    renderFiles([
      message("m-1", "No poster.", {
        files: [
          clip("f-1", "raw.webm", {
            hasPreview: false,
            width: null,
            height: null,
            media: { kind: "webm", durationMillis: null, pages: null },
          }),
        ],
      }),
    ]);
    const list = await mainList();
    const play = within(list).getByRole("button", { name: "Play raw.webm" });
    expect(play.querySelector("img")).toBeNull();
    expect(play.querySelector("svg.lucide-film")).not.toBeNull();
    expect(play.textContent).toBe("");
    // 16 by 9 for a size not known.
    expect(play.closest<HTMLElement>("[data-video-tile]")!.style.aspectRatio).toBe("440 / 248");
  });

  it("plays from the app's media address once pressed, with its own dark controls", async () => {
    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, "play")
      .mockImplementation(() => Promise.resolve());
    const user = userEvent.setup();
    renderFiles([message("m-1", "Run.", { files: [clip("f-1", "engine.mp4")] })]);
    const list = await mainList();
    await user.click(within(list).getByRole("button", { name: "Play engine.mp4" }));
    const video = list.querySelector("video")!;
    expect(video.getAttribute("src")).toBe(messageMediaUrl(placeOf("m-1", "f-1")));
    expect(video.getAttribute("preload")).toBe("none");
    expect(video.hasAttribute("controls")).toBe(false);
    expect(playSpy).toHaveBeenCalledTimes(1);
    const controls = list.querySelector<HTMLElement>("[data-video-controls]")!;
    expect(within(controls).getByRole("button", { name: "Play engine.mp4" })).toBeTruthy();
    expect(within(controls).getByText("0:00 / 2:04")).toBeTruthy();
    const seek = within(controls).getByRole("slider", { name: "Seek engine.mp4" });
    expect(seek.getAttribute("aria-valuetext")).toBe("0:00 of 2:04");
    act(() => {
      fireEvent.play(video);
    });
    expect(within(controls).getByRole("button", { name: "Pause engine.mp4" })).toBeTruthy();
    // The arrow keys skip five seconds.
    fireEvent.keyDown(seek, { key: "ArrowRight" });
    expect(video.currentTime).toBe(5);
    expect(within(controls).getByRole("button", { name: "Turn sound off" })).toBeTruthy();
    expect(within(controls).getByRole("button", { name: "Full screen" })).toBeTruthy();
  });

  it("plays one at a time: starting another pauses the one playing", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
    const paused = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockReturnValue(false);
    const user = userEvent.setup();
    renderFiles([
      message("m-1", "One.", { files: [clip("f-1", "one.mp4")] }),
      message("m-2", "Two.", { files: [clip("f-2", "two.mp4")] }),
    ]);
    const list = await mainList();
    await user.click(within(list).getByRole("button", { name: "Play one.mp4" }));
    expect(paused).not.toHaveBeenCalled();
    await user.click(within(list).getByRole("button", { name: "Play two.mp4" }));
    expect(paused).toHaveBeenCalledTimes(1);
    expect(paused.mock.contexts[0]).toBe(list.querySelector("[data-message-id='m-1'] video"));
  });

  it("goes back to its poster when a play fails, and asks the main process to judge it", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
    const user = userEvent.setup();
    const zeke = renderFiles([message("m-1", "Offline.", { files: [clip("f-1", "far.mp4")] })]);
    const list = await mainList();
    await user.click(within(list).getByRole("button", { name: "Play far.mp4" }));
    act(() => {
      fireEvent.error(list.querySelector("video")!);
    });
    expect(list.querySelector("video")).toBeNull();
    expect(zeke.messageFileCalls).toEqual([
      { name: "mediaPlayFailed", accountId: placeOf("m-1", "f-1").accountId, fileId: "f-1" },
    ]);
    // The focus that was in the player goes back to the play button, never the page.
    expect(document.activeElement).toBe(within(list).getByRole("button", { name: "Play far.mp4" }));
    // The main process did not mark it (the connection failed it): a press plays it again.
    expect(
      await within(list).findByText("far.mp4 · 64 MB · couldn't play, try again"),
    ).toBeTruthy();
    await user.click(within(list).getByRole("button", { name: "Play far.mp4" }));
    expect(list.querySelector("video")).not.toBeNull();
    expect(within(list).getByText("far.mp4 · 64 MB")).toBeTruthy();
  });

  it("turns into a card that downloads once the main process says it cannot play here", async () => {
    const user = userEvent.setup();
    const zeke = renderFiles([message("m-1", "Fake.", { files: [clip("f-1", "fake.mp4")] })]);
    const list = await mainList();
    act(() => {
      zeke.pushMessageFiles({
        ...noMessageFilesView,
        unplayable: [{ accountId: placeOf("m-1", "f-1").accountId, fileId: "f-1" }],
      });
    });
    expect(list.querySelector("[data-video-tile]")).toBeNull();
    expect(within(list).getByText("Video · 64 MB · can't play this here")).toBeTruthy();
    await user.click(within(list).getByRole("button", { name: "Download fake.mp4" }));
    expect(zeke.messageFileCalls).toEqual([
      { name: "downloadMessageFile", place: placeOf("m-1", "f-1") },
    ]);
  });

  it("hands the focus in its tile to the card's button when it turns out unplayable", async () => {
    const zeke = renderFiles([message("m-1", "Fake.", { files: [clip("f-1", "fake.mp4")] })]);
    const list = await mainList();
    within(list).getByRole("button", { name: "Play fake.mp4" }).focus();
    act(() => {
      zeke.pushMessageFiles({
        ...noMessageFilesView,
        unplayable: [{ accountId: placeOf("m-1", "f-1").accountId, fileId: "f-1" }],
      });
    });
    expect(document.activeElement).toBe(
      within(list).getByRole("button", { name: "Download fake.mp4" }),
    );
  });

  it("never says a play failed once the person pressed play again before the judgement", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
    const user = userEvent.setup();
    renderFiles([message("m-1", "Offline.", { files: [clip("f-1", "far.mp4")] })]);
    const judged = Promise.withResolvers<MessageFilesViewEncoded>();
    vi.spyOn(window.zeke, "mediaPlayFailed").mockReturnValue(judged.promise);
    const list = await mainList();
    await user.click(within(list).getByRole("button", { name: "Play far.mp4" }));
    act(() => {
      fireEvent.error(list.querySelector("video")!);
    });
    await user.click(within(list).getByRole("button", { name: "Play far.mp4" }));
    await act(async () => {
      judged.resolve(noMessageFilesView);
      await judged.promise;
    });
    expect(list.querySelector("video")).not.toBeNull();
    expect(list.textContent).not.toContain("couldn't play");
  });

  it("hands the focus to its pause button once pressed, and keeps the bar while the keyboard is in it", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
    renderFiles([message("m-1", "Run.", { files: [clip("f-1", "engine.mp4")] })]);
    const list = await mainList();
    const play = within(list).getByRole("button", { name: "Play engine.mp4" });
    play.focus();
    vi.useFakeTimers();
    try {
      fireEvent.click(play);
      const controls = list.querySelector<HTMLElement>("[data-video-controls]")!;
      // The play button went with the press: the focus is not left on the page.
      expect(document.activeElement).toBe(
        within(controls).getByRole("button", { name: "Play engine.mp4" }),
      );
      act(() => {
        fireEvent.play(list.querySelector("video")!);
      });
      act(() => {
        vi.advanceTimersByTime(2000);
      });
      expect(controls.className).toContain("opacity-0");
      // Shown again by a key, and kept while the keyboard's focus is in the bar.
      fireEvent.keyDown(document.activeElement!, { key: "Tab" });
      expect(controls.className).not.toContain(" opacity-0");
      expect(controls.className).toMatch(/opacity-100/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("offers the video's download in the message's More menu", async () => {
    const user = userEvent.setup();
    const zeke = renderFiles([message("m-1", "Run.", { files: [clip("f-1", "engine.mp4")] })]);
    const list = await mainList();
    const row = rowOf(list, "m-1");
    await user.hover(row);
    await user.click(
      within(within(row).getByRole("toolbar", { name: "Message actions" })).getByRole("button", {
        name: "More",
      }),
    );
    const menu = await screen.findByRole("menu");
    await user.click(within(menu).getByRole("menuitem", { name: "Download engine.mp4" }));
    expect(zeke.messageFileCalls).toEqual([
      { name: "downloadMessageFile", place: placeOf("m-1", "f-1") },
    ]);
  });

  it("lays videos and pictures out as tiles in one row, before the cards", async () => {
    renderFiles([
      message("m-1", "Both.", {
        files: [report, clip("f-1", "engine.mp4"), photo("f-2", "sign.jpg")],
      }),
    ]);
    const list = await mainList();
    const tiles = within(list).getByRole("list", { name: "Pictures and videos" });
    const shared = within(tiles)
      .getByRole("button", { name: "Play engine.mp4" })
      .closest<HTMLElement>("[data-video-tile]")!;
    // Sharing a row: 320 wide.
    expect(shared.style.width).toBe("320px");
    expect(within(tiles).getByRole("button", { name: "Open sign.jpg" }).style.width).toBe("148px");
    expect(within(list).getByRole("list", { name: "Files" })).toBeTruthy();
  });
});

const sound = (id: string, name: string, extra: Partial<FileEncoded> = {}): FileEncoded => ({
  id,
  name,
  size: 4_200_000,
  kind: null,
  width: null,
  height: null,
  hasPreview: false,
  media: { kind: "mp3", durationMillis: 843_000, pages: null },
  ...extra,
});

describe("sounds in a saved message", () => {
  afterEach(() => {
    forgetPlaybackForTests();
  });

  it("shows a row with its name, its length and Download, and loads nothing of it before play", async () => {
    renderFiles([message("m-1", "Listen.", { files: [sound("f-1", "hum.mp3")] })]);
    const list = await mainList();
    const row = within(list).getByRole("group", { name: "hum.mp3" });
    expect(row.hasAttribute("data-audio-row")).toBe(true);
    expect(within(row).getByRole("button", { name: "Play hum.mp3" })).toBeTruthy();
    expect(within(row).getByText("14:03")).toBeTruthy();
    const seek = within(row).getByRole("slider", { name: "Seek hum.mp3" });
    expect(seek.getAttribute("aria-valuetext")).toBe("0:00 of 14:03");
    expect(within(row).getByRole("button", { name: "Download hum.mp3" })).toBeTruthy();
    // No player, so no request for the sound, until the person presses play.
    expect(list.querySelector("audio")).toBeNull();
  });

  it("shows no length before play when none is known", async () => {
    renderFiles([
      message("m-1", "Unknown.", {
        files: [
          sound("f-1", "raw.wav", { media: { kind: "wav", durationMillis: null, pages: null } }),
        ],
      }),
    ]);
    const list = await mainList();
    const row = within(list).getByRole("group", { name: "raw.wav" });
    // Its name and its speed, and no length.
    expect(row.textContent).toBe("raw.wav1×");
    expect(row.querySelector("[data-audio-line]")).toBeNull();
    expect(
      within(row).getByRole("slider", { name: "Seek raw.wav" }).getAttribute("aria-disabled"),
    ).toBe("true");
  });

  it("plays from the app's media address once pressed, with its time line and pause", async () => {
    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, "play")
      .mockImplementation(() => Promise.resolve());
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const user = userEvent.setup();
    renderFiles([message("m-1", "Listen.", { files: [sound("f-1", "hum.mp3")] })]);
    const list = await mainList();
    const row = within(list).getByRole("group", { name: "hum.mp3" });
    await user.click(within(row).getByRole("button", { name: "Play hum.mp3" }));
    const audio = row.querySelector("audio")!;
    expect(audio.getAttribute("src")).toBe(messageMediaUrl(placeOf("m-1", "f-1")));
    expect(audio.getAttribute("preload")).toBe("none");
    expect(playSpy).toHaveBeenCalledTimes(1);
    expect(within(row).getByText("0:00 / 14:03")).toBeTruthy();
    act(() => {
      fireEvent.play(audio);
    });
    const pause = within(row).getByRole("button", { name: "Pause hum.mp3" });
    act(() => {
      audio.currentTime = 221;
      fireEvent.timeUpdate(audio);
    });
    expect(within(row).getByText("3:41 / 14:03")).toBeTruthy();
    vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockReturnValue(false);
    await user.click(pause);
    expect(pauseSpy).toHaveBeenCalled();
  });

  it("skips five seconds on the arrow keys while the focus is in the row", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
    const user = userEvent.setup();
    renderFiles([message("m-1", "Listen.", { files: [sound("f-1", "hum.mp3")] })]);
    const list = await mainList();
    const row = within(list).getByRole("group", { name: "hum.mp3" });
    const play = within(row).getByRole("button", { name: "Play hum.mp3" });
    await user.click(play);
    const audio = row.querySelector("audio")!;
    fireEvent.keyDown(play, { key: "ArrowRight" });
    fireEvent.keyDown(play, { key: "ArrowRight" });
    expect(audio.currentTime).toBe(10);
    fireEvent.keyDown(within(row).getByRole("button", { name: "Download hum.mp3" }), {
      key: "ArrowLeft",
    });
    expect(audio.currentTime).toBe(5);
    // The seek bar moves by its own keys, once.
    fireEvent.keyDown(within(row).getByRole("slider", { name: "Seek hum.mp3" }), {
      key: "ArrowRight",
    });
    expect(audio.currentTime).toBe(10);
  });

  it("plays one at a time: a sound pauses a playing video, and a video a playing sound", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
    const paused = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockReturnValue(false);
    const user = userEvent.setup();
    renderFiles([
      message("m-1", "Watch.", { files: [clip("f-1", "one.mp4")] }),
      message("m-2", "Listen.", { files: [sound("f-2", "two.mp3")] }),
    ]);
    const list = await mainList();
    await user.click(within(list).getByRole("button", { name: "Play one.mp4" }));
    await user.click(within(list).getByRole("button", { name: "Play two.mp3" }));
    expect(paused).toHaveBeenCalledTimes(1);
    expect(paused.mock.contexts[0]).toBe(list.querySelector("video"));
    // The video started again (its own play button, or the system's media keys).
    act(() => {
      fireEvent.play(list.querySelector("video")!);
    });
    expect(paused).toHaveBeenCalledTimes(2);
    expect(paused.mock.contexts[1]).toBe(list.querySelector("audio"));
  });

  it("stops when it goes away with its channel", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
    const paused = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const user = userEvent.setup();
    const zeke = renderFiles([message("m-1", "Listen.", { files: [sound("f-1", "hum.mp3")] })]);
    const list = await mainList();
    await user.click(within(list).getByRole("button", { name: "Play hum.mp3" }));
    const audio = list.querySelector("audio")!;
    act(() => {
      zeke.pushMessages(messagesView([]));
    });
    expect(document.querySelector("audio")).toBeNull();
    expect(paused.mock.contexts).toContain(audio);
  });

  it("asks the main process to judge a failed play, says so after its length, and keeps the focus", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
    const user = userEvent.setup();
    const zeke = renderFiles([message("m-1", "Offline.", { files: [sound("f-1", "far.mp3")] })]);
    const list = await mainList();
    const row = within(list).getByRole("group", { name: "far.mp3" });
    await user.click(within(row).getByRole("button", { name: "Play far.mp3" }));
    const seek = within(row).getByRole("slider", { name: "Seek far.mp3" });
    seek.focus();
    act(() => {
      fireEvent.error(row.querySelector("audio")!);
    });
    expect(row.querySelector("audio")).toBeNull();
    expect(zeke.messageFileCalls).toEqual([
      { name: "mediaPlayFailed", accountId: placeOf("m-1", "f-1").accountId, fileId: "f-1" },
    ]);
    // Nothing that held the focus went: it stays where it was.
    expect(document.activeElement).toBe(seek);
    expect(await within(row).findByText("14:03 · couldn't play, try again")).toBeTruthy();
    await user.click(within(row).getByRole("button", { name: "Play far.mp3" }));
    expect(row.querySelector("audio")).not.toBeNull();
    expect(within(row).getByText("0:00 / 14:03")).toBeTruthy();
  });

  it("turns into a card that downloads once the main process says it cannot play here", async () => {
    const user = userEvent.setup();
    const zeke = renderFiles([message("m-1", "Odd.", { files: [sound("f-1", "odd.mp3")] })]);
    const list = await mainList();
    act(() => {
      zeke.pushMessageFiles({
        ...noMessageFilesView,
        unplayable: [{ accountId: placeOf("m-1", "f-1").accountId, fileId: "f-1" }],
      });
    });
    expect(list.querySelector("[data-audio-row]")).toBeNull();
    expect(within(list).getByText("Sound · 4.2 MB · can't play this here")).toBeTruthy();
    await user.click(within(list).getByRole("button", { name: "Download odd.mp3" }));
    expect(zeke.messageFileCalls).toEqual([
      { name: "downloadMessageFile", place: placeOf("m-1", "f-1") },
    ]);
  });

  it("downloads from its own Download button and from the message's More menu", async () => {
    const user = userEvent.setup();
    const zeke = renderFiles([message("m-1", "Listen.", { files: [sound("f-1", "hum.mp3")] })]);
    const list = await mainList();
    const row = rowOf(list, "m-1");
    await user.click(within(row).getByRole("button", { name: "Download hum.mp3" }));
    await user.hover(row);
    await user.click(
      within(within(row).getByRole("toolbar", { name: "Message actions" })).getByRole("button", {
        name: "More",
      }),
    );
    const menu = await screen.findByRole("menu");
    await user.click(within(menu).getByRole("menuitem", { name: "Download hum.mp3" }));
    expect(zeke.messageFileCalls).toEqual([
      { name: "downloadMessageFile", place: placeOf("m-1", "f-1") },
      { name: "downloadMessageFile", place: placeOf("m-1", "f-1") },
    ]);
  });

  it("stacks sound rows among the cards, in the files' order, under the tiles", async () => {
    renderFiles([
      message("m-1", "All.", {
        files: [sound("f-1", "one.mp3"), report, photo("f-2", "sign.jpg"), sound("f-3", "two.m4a")],
      }),
    ]);
    const list = await mainList();
    const row = rowOf(list, "m-1");
    const cards = within(row).getByRole("list", { name: "Files" });
    const items = within(cards).getAllByRole("listitem");
    expect(items.map((item) => item.querySelector("[data-audio-row]") !== null)).toEqual([
      true,
      false,
      true,
    ]);
    expect(within(items[1]!).getByRole("button", { name: "Download report.pdf" })).toBeTruthy();
    // The picture comes first, above them.
    const picture = within(row).getByRole("button", { name: "Open sign.jpg" });
    expect(picture.compareDocumentPosition(cards) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("never says a play failed once the person pressed play again before the judgement", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
    const user = userEvent.setup();
    renderFiles([message("m-1", "Offline.", { files: [sound("f-1", "far.mp3")] })]);
    const judged = Promise.withResolvers<MessageFilesViewEncoded>();
    vi.spyOn(window.zeke, "mediaPlayFailed").mockReturnValue(judged.promise);
    const list = await mainList();
    const row = within(list).getByRole("group", { name: "far.mp3" });
    await user.click(within(row).getByRole("button", { name: "Play far.mp3" }));
    act(() => {
      fireEvent.error(row.querySelector("audio")!);
    });
    await user.click(within(row).getByRole("button", { name: "Play far.mp3" }));
    await act(async () => {
      judged.resolve(noMessageFilesView);
      await judged.promise;
    });
    expect(row.querySelector("audio")).not.toBeNull();
    expect(row.textContent).not.toContain("couldn't play");
  });

  it("starts where a seek before play put it, and fills in a length it did not know", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
    const user = userEvent.setup();
    renderFiles([
      message("m-1", "Listen.", {
        files: [
          sound("f-1", "hum.mp3"),
          sound("f-2", "raw.wav", { media: { kind: "wav", durationMillis: null, pages: null } }),
        ],
      }),
    ]);
    const list = await mainList();
    const hum = within(list).getByRole("group", { name: "hum.mp3" });
    fireEvent.keyDown(within(hum).getByRole("slider", { name: "Seek hum.mp3" }), {
      key: "ArrowRight",
    });
    await user.click(within(hum).getByRole("button", { name: "Play hum.mp3" }));
    expect(hum.querySelector("audio")!.currentTime).toBe(5);

    const raw = within(list).getByRole("group", { name: "raw.wav" });
    await user.click(within(raw).getByRole("button", { name: "Play raw.wav" }));
    const audio = raw.querySelector("audio")!;
    vi.spyOn(audio, "duration", "get").mockReturnValue(62);
    act(() => {
      fireEvent.durationChange(audio);
    });
    expect(within(raw).getByText("0:00 / 1:02")).toBeTruthy();
    expect(
      within(raw).getByRole("slider", { name: "Seek raw.wav" }).getAttribute("aria-disabled"),
    ).toBeNull();
  });

  it("keeps the arrow keys' skips between the start and its length", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
    const user = userEvent.setup();
    renderFiles([
      message("m-1", "Short.", {
        files: [
          sound("f-1", "beep.mp3", { media: { kind: "mp3", durationMillis: 7_000, pages: null } }),
        ],
      }),
    ]);
    const list = await mainList();
    const row = within(list).getByRole("group", { name: "beep.mp3" });
    const play = within(row).getByRole("button", { name: "Play beep.mp3" });
    await user.click(play);
    const audio = row.querySelector("audio")!;
    fireEvent.keyDown(play, { key: "ArrowLeft" });
    expect(audio.currentTime).toBe(0);
    fireEvent.keyDown(play, { key: "ArrowRight" });
    fireEvent.keyDown(play, { key: "ArrowRight" });
    expect(audio.currentTime).toBe(7);
  });

  it("shows its download where its time shows, and says once how it ended", async () => {
    const user = userEvent.setup();
    const hum = sound("f-1", "hum.mp3");
    const downloadOf = (status: "downloading" | "done" | "failed", received = 0) =>
      filesView({
        downloads: [{ accountId: adaAccount.id, fileId: hum.id, status, received, size: 1000 }],
      });
    const zeke = renderFiles([message("m-1", "Listen.", { files: [hum] })]);
    const list = await mainList();
    const row = within(list).getByRole("group", { name: "hum.mp3" });
    const region = list.querySelector("[data-download-announcements]")!;
    await user.click(within(row).getByRole("button", { name: "Download hum.mp3" }));
    act(() => zeke.pushMessageFiles(downloadOf("downloading", 400)));
    expect(within(row).getByText("Downloading… 40%")).toBeTruthy();
    expect(
      within(row).getByRole("button", { name: "Download hum.mp3" }).getAttribute("aria-disabled"),
    ).toBe("true");
    expect(region.textContent).toBe("");
    act(() => zeke.pushMessageFiles(downloadOf("failed")));
    expect(within(row).getByText("Download failed. Try again")).toBeTruthy();
    expect(region.textContent).toBe("hum.mp3 could not be downloaded.");
    await user.click(within(row).getByRole("button", { name: "Try again: download hum.mp3" }));
    act(() => zeke.pushMessageFiles(downloadOf("downloading", 100)));
    act(() => zeke.pushMessageFiles(downloadOf("done", 1000)));
    expect(region.textContent).toBe("hum.mp3 downloaded.");
    expect(region.querySelectorAll("p")).toHaveLength(1);
    expect(within(row).getByText("14:03")).toBeTruthy();
    await user.click(within(row).getByRole("button", { name: "Show in Finder: hum.mp3" }));
    expect(zeke.messageFileCalls.map((call) => call.name)).toEqual([
      "downloadMessageFile",
      "downloadMessageFile",
      "showDownloadedFile",
    ]);
  });

  it("is the card that says a file is gone once the server no longer has it", async () => {
    renderFiles([message("m-1", "Gone.", { files: [sound("f-1", "gone.mp3")] })], {
      messageFiles: filesView({ unavailable: [{ accountId: adaAccount.id, fileId: "f-1" }] }),
    });
    const list = await mainList();
    expect(list.querySelector("[data-audio-row]")).toBeNull();
    expect(within(list).getByText("This file is no longer available.")).toBeTruthy();
  });

  it("hands the focus in its row to the card's button when it turns out unplayable", async () => {
    const zeke = renderFiles([message("m-1", "Odd.", { files: [sound("f-1", "odd.mp3")] })]);
    const list = await mainList();
    within(list).getByRole("button", { name: "Play odd.mp3" }).focus();
    act(() => {
      zeke.pushMessageFiles({
        ...noMessageFilesView,
        unplayable: [{ accountId: placeOf("m-1", "f-1").accountId, fileId: "f-1" }],
      });
    });
    expect(document.activeElement).toBe(
      within(list).getByRole("button", { name: "Download odd.mp3" }),
    );
  });

  it("leaves the focus alone when it left the row before the swap", async () => {
    const zeke = renderFiles([message("m-1", "Odd.", { files: [sound("f-1", "odd.mp3")] })]);
    const list = await mainList();
    const play = within(list).getByRole("button", { name: "Play odd.mp3" });
    play.focus();
    // A press on blank space: the focus goes to nowhere, the button still on the page.
    act(() => play.blur());
    expect(document.activeElement).toBe(document.body);
    act(() => {
      zeke.pushMessageFiles({
        ...noMessageFilesView,
        unplayable: [{ accountId: placeOf("m-1", "f-1").accountId, fileId: "f-1" }],
      });
    });
    expect(within(list).getByRole("button", { name: "Download odd.mp3" })).toBeTruthy();
    expect(document.activeElement).toBe(document.body);
  });

  it("hands the focus in its row to the list's text box when its file turns out gone", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
    const user = userEvent.setup();
    const zeke = renderFiles([message("m-1", "Gone.", { files: [sound("f-1", "gone.mp3")] })]);
    const list = await mainList();
    await user.click(within(list).getByRole("button", { name: "Play gone.mp3" }));
    act(() => {
      fireEvent.play(list.querySelector("audio")!);
    });
    expect(document.activeElement).toBe(
      within(list).getByRole("button", { name: "Pause gone.mp3" }),
    );
    act(() => {
      zeke.pushMessageFiles(
        filesView({ unavailable: [{ accountId: adaAccount.id, fileId: "f-1" }] }),
      );
    });
    expect(within(list).getByText("This file is no longer available.")).toBeTruthy();
    const textBox = list.closest("[data-message-column]")!.querySelector("[data-list-text-box]");
    expect(textBox).not.toBeNull();
    expect(document.activeElement).toBe(textBox);
  });
});

describe("players under Settings", () => {
  afterEach(() => {
    forgetPlaybackForTests();
  });

  it("pauses what plays when Settings opens over it", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
    const paused = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockReturnValue(false);
    const user = userEvent.setup();
    const zeke = renderFiles([message("m-1", "Listen.", { files: [sound("f-1", "hum.mp3")] })]);
    const list = await mainList();
    await user.click(within(list).getByRole("button", { name: "Play hum.mp3" }));
    expect(paused).not.toHaveBeenCalled();
    act(() => zeke.pushOpenSettings("general"));
    await screen.findByRole("heading", { name: "General" });
    expect(paused.mock.contexts).toContain(list.querySelector("audio"));
  });
});

const paper = (id: string, name: string, extra: Partial<FileEncoded> = {}): FileEncoded => ({
  id,
  name,
  size: 412_000,
  kind: null,
  width: null,
  height: null,
  hasPreview: true,
  media: { kind: "pdf", durationMillis: null, pages: 3 },
  ...extra,
});

/** jsdom lays nothing out: every page counts as near the view. */
class NearObserver {
  constructor(
    private readonly callback: (
      entries: ReadonlyArray<{ isIntersecting: boolean; target: Element }>,
    ) => void,
  ) {}
  observe(target: Element) {
    this.callback([{ isIntersecting: true, target }]);
  }
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}

class QuietResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

/**
 * A PDF of `pageCount` letter pages in place of pdf.js (jsdom has no
 * canvas or workers), drawn at once unless `drawing` says otherwise,
 * recording what the reader asked of it.
 */
function fakePdf(
  pageCount = 3,
  drawing: (page: number) => Promise<"drawn" | "cancelled"> = () => Promise.resolve("drawn"),
) {
  const closed = vi.fn<() => Promise<void>>(() => Promise.resolve());
  const drawn: Array<{ page: number; scale: number }> = [];
  const texts: Array<number> = [];
  const sizesRead: Array<number> = [];
  const document: PdfDocument = {
    pageCount,
    pageSize: (page) => {
      sizesRead.push(page);
      return Promise.resolve({ width: 816, height: 1056 });
    },
    draw: (page, _canvas, scale) => {
      drawn.push({ page, scale });
      return { done: drawing(page), cancel: () => undefined };
    },
    drawText: (page) => {
      texts.push(page);
      return { done: Promise.resolve("drawn"), cancel: () => undefined };
    },
    release: () => undefined,
    close: closed,
  };
  return { document, closed, drawn, texts, sizesRead };
}

const opening = (document: Promise<PdfDocument>): PdfOpening => ({
  document,
  cancel: () => undefined,
});

const pdfBytes = () => Promise.resolve({ status: "ok" as const, bytes: new Uint8Array([37, 80]) });

const stubLayout = () => {
  vi.stubGlobal("IntersectionObserver", NearObserver);
  vi.stubGlobal("ResizeObserver", QuietResizeObserver);
};

describe("PDFs in a saved message", () => {
  it("shows its first page, its name and its pages, and loads nothing of it before a press", async () => {
    const open = vi.spyOn(pdfWork, "open");
    const zeke = renderFiles([
      message("m-1", "The notes.", { files: [paper("f-1", "notes.pdf")] }),
    ]);
    const list = await mainList();
    const tile = within(list).getByRole("button", { name: "Open notes.pdf" });
    expect(tile.closest<HTMLElement>("[data-pdf-tile]")!.style.width).toBe("260px");
    expect(tile.querySelector("img")!.getAttribute("src")).toBe(
      messageFileUrl(placeOf("m-1", "f-1"), "preview"),
    );
    expect(within(tile).getByText("PDF · 3 pages · 412 KB")).toBeTruthy();
    expect(tile.getAttribute("aria-describedby")).not.toBeNull();
    expect(within(list).getByRole("button", { name: "Download notes.pdf" })).toBeTruthy();
    expect(open).not.toHaveBeenCalled();
    expect(zeke.messageFileCalls).toEqual([]);
  });

  it("lays a PDF beside pictures as a 240-wide tile, the list named for both", async () => {
    renderFiles([
      message("m-1", "Both.", { files: [photo("f-1", "one.jpg"), paper("f-2", "notes.pdf")] }),
    ]);
    const list = await mainList();
    expect(within(list).getByRole("list", { name: "Pictures and PDFs" })).toBeTruthy();
    expect(
      within(list)
        .getByRole("button", { name: "Open notes.pdf" })
        .closest<HTMLElement>("[data-pdf-tile]")!.style.width,
    ).toBe("240px");
  });

  it("opens the reader on a press, reads the bytes as media, and says the page and the zoom", async () => {
    stubLayout();
    const pdf = fakePdf();
    const open = vi.spyOn(pdfWork, "open").mockReturnValue(opening(Promise.resolve(pdf.document)));
    const user = userEvent.setup();
    const zeke = renderFiles(
      [message("m-1", "The notes.", { files: [paper("f-1", "notes.pdf")] })],
      { readMessagePdf: pdfBytes },
    );
    await user.click(within(await mainList()).getByRole("button", { name: "Open notes.pdf" }));
    const reader = await screen.findByRole("dialog", { name: "notes.pdf" });
    expect(await within(reader).findByText("Page 1 of 3")).toBeTruthy();
    expect(zeke.messageFileCalls).toContainEqual({
      name: "readMessagePdf",
      place: placeOf("m-1", "f-1"),
    });
    expect(open).toHaveBeenCalledTimes(1);
    // Only the pages near the view are mounted: jsdom lays nothing out, so
    // its view counts as 800 high, which reaches page 2.
    expect(within(reader).getAllByRole("group", { name: /^Page \d$/ })).toHaveLength(2);
    // Every page's box is reserved from its size: 816 by 1056 at 100%.
    const first = within(reader).getByRole("group", { name: "Page 1" });
    expect(first.style.width).toBe("816px");
    expect(first.style.height).toBe("1056px");
    expect(pdf.drawn.map((draw) => draw.page).toSorted((a, b) => a - b)).toEqual([1, 2]);
    // Each page near the view has its text laid over it, and nothing in
    // the reader is a link.
    expect(pdf.texts.toSorted((a, b) => a - b)).toEqual([1, 2]);
    expect(pdf.texts).toHaveLength(reader.querySelectorAll("[data-pdf-page]").length);
    expect(reader.querySelector("a, .annotationLayer")).toBeNull();
  });

  it("zooms with −, + and the keys, and Fit width and ⌘0 fit it again", async () => {
    stubLayout();
    const pdf = fakePdf();
    vi.spyOn(pdfWork, "open").mockReturnValue(opening(Promise.resolve(pdf.document)));
    const user = userEvent.setup();
    renderFiles([message("m-1", "The notes.", { files: [paper("f-1", "notes.pdf")] })], {
      readMessagePdf: pdfBytes,
    });
    await user.click(within(await mainList()).getByRole("button", { name: "Open notes.pdf" }));
    const reader = await screen.findByRole("dialog", { name: "notes.pdf" });
    await within(reader).findByText("Page 1 of 3");
    const fit = within(reader).getByRole("button", { name: "Fit width" });
    // jsdom's stage has no width, so fitting it is 100%.
    expect(within(reader).getByText("100%")).toBeTruthy();
    expect(fit.getAttribute("aria-pressed")).toBe("true");
    await user.click(within(reader).getByRole("button", { name: "Zoom in" }));
    expect(within(reader).getByText("110%")).toBeTruthy();
    expect(fit.getAttribute("aria-pressed")).toBe("false");
    expect(within(reader).getByRole("group", { name: "Page 1" }).style.width).toBe("897.6px");
    await user.keyboard("{Meta>}-{/Meta}");
    await user.keyboard("{Meta>}-{/Meta}");
    expect(within(reader).getByText("90%")).toBeTruthy();
    await user.keyboard("{Meta>}={/Meta}");
    expect(within(reader).getByText("100%")).toBeTruthy();
    await user.click(within(reader).getByRole("button", { name: "Zoom out" }));
    await user.keyboard("{Meta>}0{/Meta}");
    expect(within(reader).getByText("100%")).toBeTruthy();
    expect(fit.getAttribute("aria-pressed")).toBe("true");
    await user.click(within(reader).getByRole("button", { name: "Zoom in" }));
    await user.click(fit);
    expect(within(reader).getByText("100%")).toBeTruthy();
  });

  it("closes on Escape, destroys the document and gives the focus back to the tile", async () => {
    stubLayout();
    const pdf = fakePdf();
    vi.spyOn(pdfWork, "open").mockReturnValue(opening(Promise.resolve(pdf.document)));
    const user = userEvent.setup();
    renderFiles([message("m-1", "The notes.", { files: [paper("f-1", "notes.pdf")] })], {
      readMessagePdf: pdfBytes,
    });
    const tile = within(await mainList()).getByRole("button", { name: "Open notes.pdf" });
    await user.click(tile);
    const reader = await screen.findByRole("dialog", { name: "notes.pdf" });
    await within(reader).findByText("Page 1 of 3");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(tile);
    expect(pdf.closed).toHaveBeenCalled();
  });

  it("downloads from the reader's top bar and from the tile", async () => {
    stubLayout();
    vi.spyOn(pdfWork, "open").mockReturnValue(opening(Promise.resolve(fakePdf().document)));
    const user = userEvent.setup();
    const zeke = renderFiles(
      [message("m-1", "The notes.", { files: [paper("f-1", "notes.pdf")] })],
      { readMessagePdf: pdfBytes },
    );
    const list = await mainList();
    await user.click(within(list).getByRole("button", { name: "Download notes.pdf" }));
    await user.click(within(list).getByRole("button", { name: "Open notes.pdf" }));
    const reader = await screen.findByRole("dialog", { name: "notes.pdf" });
    await user.click(within(reader).getByRole("button", { name: "Save" }));
    expect(zeke.messageFileCalls.filter((call) => call.name === "downloadMessageFile")).toEqual([
      { name: "downloadMessageFile", place: placeOf("m-1", "f-1") },
      { name: "downloadMessageFile", place: placeOf("m-1", "f-1") },
    ]);
  });

  it("says a locked PDF is locked and tells the main process why it did not open", async () => {
    stubLayout();
    vi.spyOn(pdfWork, "open").mockImplementation(() =>
      opening(Promise.reject(new PdfOpenFailed("locked"))),
    );
    const user = userEvent.setup();
    const zeke = renderFiles([message("m-1", "Secret.", { files: [paper("f-1", "secret.pdf")] })], {
      readMessagePdf: pdfBytes,
    });
    await user.click(within(await mainList()).getByRole("button", { name: "Open secret.pdf" }));
    const reader = await screen.findByRole("dialog", { name: "secret.pdf" });
    expect(
      await within(reader).findByText("This PDF is locked with a password. Download it instead."),
    ).toBeTruthy();
    expect(within(reader).queryByText(/Page \d of/)).toBeNull();
    expect(zeke.messageFileCalls).toContainEqual({
      name: "pdfOpenFailed",
      accountId: adaAccount.id,
      fileId: "f-1",
      reason: "locked",
    });
  });

  it("says a read that failed for the connection could not load, and Try again opens it", async () => {
    stubLayout();
    vi.spyOn(pdfWork, "open").mockReturnValue(opening(Promise.resolve(fakePdf().document)));
    const answers = [
      { status: "unavailable" as const },
      { status: "ok" as const, bytes: new Uint8Array(2) },
    ];
    const user = userEvent.setup();
    const zeke = renderFiles([message("m-1", "Far.", { files: [paper("f-1", "far.pdf")] })], {
      readMessagePdf: () => Promise.resolve(answers.shift()!),
    });
    await user.click(within(await mainList()).getByRole("button", { name: "Open far.pdf" }));
    const reader = await screen.findByRole("dialog", { name: "far.pdf" });
    expect(await within(reader).findByText("This PDF could not be loaded.")).toBeTruthy();
    await user.click(within(reader).getByRole("button", { name: "Try again" }));
    expect(await within(reader).findByText("Page 1 of 3")).toBeTruthy();
    expect(zeke.messageFileCalls.filter((call) => call.name === "pdfOpenFailed")).toEqual([]);
  });

  it("turns into a card that says why once the main process says it did not open, keeping the focus", async () => {
    const user = userEvent.setup();
    const zeke = renderFiles([message("m-1", "Secret.", { files: [paper("f-1", "secret.pdf")] })]);
    const list = await mainList();
    within(list).getByRole("button", { name: "Open secret.pdf" }).focus();
    act(() => {
      zeke.pushMessageFiles(
        filesView({ unopenable: [{ accountId: adaAccount.id, fileId: "f-1", reason: "locked" }] }),
      );
    });
    expect(list.querySelector("[data-pdf-tile]")).toBeNull();
    expect(within(list).getByText("PDF · 412 KB · locked with a password")).toBeTruthy();
    const card = within(list).getByRole("button", { name: "Download secret.pdf" });
    expect(document.activeElement).toBe(card);
    await user.click(card);
    expect(zeke.messageFileCalls).toEqual([
      { name: "downloadMessageFile", place: placeOf("m-1", "f-1") },
    ]);
  });

  it("says one the server no longer has is gone, as any file", async () => {
    const zeke = renderFiles([message("m-1", "Gone.", { files: [paper("f-1", "gone.pdf")] })]);
    const list = await mainList();
    act(() => {
      zeke.pushMessageFiles(
        filesView({ unavailable: [{ accountId: adaAccount.id, fileId: "f-1" }] }),
      );
    });
    expect(list.querySelector("[data-pdf-tile]")).toBeNull();
    expect(within(list).getByText("This file is no longer available.")).toBeTruthy();
  });

  it("offers the PDF's download in the message's More menu", async () => {
    const user = userEvent.setup();
    const zeke = renderFiles([message("m-1", "Notes.", { files: [paper("f-1", "notes.pdf")] })]);
    const list = await mainList();
    const row = rowOf(list, "m-1");
    await user.hover(row);
    await user.click(
      within(within(row).getByRole("toolbar", { name: "Message actions" })).getByRole("button", {
        name: "More",
      }),
    );
    const menu = await screen.findByRole("menu");
    await user.click(within(menu).getByRole("menuitem", { name: "Download notes.pdf" }));
    expect(zeke.messageFileCalls).toEqual([
      { name: "downloadMessageFile", place: placeOf("m-1", "f-1") },
    ]);
  });

  it("zooms on a pinch, past 100%, its zoom no longer fitting the width", async () => {
    stubLayout();
    vi.spyOn(pdfWork, "open").mockReturnValue(opening(Promise.resolve(fakePdf().document)));
    const user = userEvent.setup();
    renderFiles([message("m-1", "The notes.", { files: [paper("f-1", "notes.pdf")] })], {
      readMessagePdf: pdfBytes,
    });
    await user.click(within(await mainList()).getByRole("button", { name: "Open notes.pdf" }));
    const reader = await screen.findByRole("dialog", { name: "notes.pdf" });
    await within(reader).findByText("Page 1 of 3");
    const stage = reader.querySelector<HTMLElement>("[data-pdf-stage]")!;
    // A wheel without Control scrolls, and zooms nothing.
    fireEvent.wheel(stage, { deltaY: -50 });
    expect(within(reader).getByText("100%")).toBeTruthy();
    fireEvent.wheel(stage, { deltaY: -50, ctrlKey: true });
    expect(within(reader).getByText("165%")).toBeTruthy();
    expect(
      within(reader).getByRole("button", { name: "Fit width" }).getAttribute("aria-pressed"),
    ).toBe("false");
  });

  it("shows page 1's preview until page 1 is drawn", async () => {
    stubLayout();
    const firstDrawn = Promise.withResolvers<"drawn" | "cancelled">();
    const pdf = fakePdf(3, (page) => (page === 1 ? firstDrawn.promise : Promise.resolve("drawn")));
    vi.spyOn(pdfWork, "open").mockReturnValue(opening(Promise.resolve(pdf.document)));
    const user = userEvent.setup();
    renderFiles([message("m-1", "The notes.", { files: [paper("f-1", "notes.pdf")] })], {
      readMessagePdf: pdfBytes,
    });
    await user.click(within(await mainList()).getByRole("button", { name: "Open notes.pdf" }));
    const reader = await screen.findByRole("dialog", { name: "notes.pdf" });
    const first = await within(reader).findByRole("group", { name: "Page 1" });
    expect(first.querySelector("img")!.getAttribute("src")).toBe(
      messageFileUrl(placeOf("m-1", "f-1"), "preview"),
    );
    expect(within(reader).getByRole("group", { name: "Page 2" }).querySelector("img")).toBeNull();
    await act(async () => {
      firstDrawn.resolve("drawn");
      await firstDrawn.promise;
    });
    expect(first.querySelector("img")).toBeNull();
    expect(first.querySelector("canvas")).not.toBeNull();
  });

  it("mounts only a handful of a hundred thousand pages, and reads only their sizes", async () => {
    stubLayout();
    const pdf = fakePdf(100_000);
    vi.spyOn(pdfWork, "open").mockReturnValue(opening(Promise.resolve(pdf.document)));
    const user = userEvent.setup();
    renderFiles([message("m-1", "Huge.", { files: [paper("f-1", "huge.pdf")] })], {
      readMessagePdf: pdfBytes,
    });
    await user.click(within(await mainList()).getByRole("button", { name: "Open huge.pdf" }));
    const reader = await screen.findByRole("dialog", { name: "huge.pdf" });
    expect(await within(reader).findByText("Page 1 of 100,000")).toBeTruthy();
    expect(reader.querySelectorAll("[data-pdf-page]").length).toBeLessThan(6);
    expect(pdf.sizesRead.length).toBeLessThan(6);
    // A column of every page would be taller than a browser lays out: its box is held.
    const column = reader.querySelector<HTMLElement>("[data-pdf-stage] > div")!;
    expect(Number.parseFloat(column.style.height)).toBe(maxColumnHeight);
  });

  it("offers Try again, and marks nothing, when pdf.js could not open it now", async () => {
    stubLayout();
    const answers: Array<() => Promise<PdfDocument>> = [
      () => Promise.reject(new PdfNotOpened()),
      () =>
        Promise.resolve({
          ...fakePdf().document,
          pageSize: () => Promise.reject(new PdfNotOpened()),
        }),
      () => Promise.resolve(fakePdf().document),
    ];
    vi.spyOn(pdfWork, "open").mockImplementation(() => opening(answers.shift()!()));
    const user = userEvent.setup();
    const zeke = renderFiles([message("m-1", "Notes.", { files: [paper("f-1", "notes.pdf")] })], {
      readMessagePdf: pdfBytes,
    });
    await user.click(within(await mainList()).getByRole("button", { name: "Open notes.pdf" }));
    const reader = await screen.findByRole("dialog", { name: "notes.pdf" });
    // The worker broke, then a page's size could not be read: neither says anything of the file.
    for (let failure = 0; failure < 2; failure++) {
      expect(await within(reader).findByText("This PDF could not be loaded.")).toBeTruthy();
      await user.click(within(reader).getByRole("button", { name: "Try again" }));
    }
    expect(await within(reader).findByText("Page 1 of 3")).toBeTruthy();
    expect(zeke.messageFileCalls.filter((call) => call.name === "pdfOpenFailed")).toEqual([]);
  });

  it("turns to Try again when pdf.js's worker breaks under an open PDF, and opens it again", async () => {
    stubLayout();
    const pdfs = [
      // The worker broke: every drawing fails as the session fails it.
      fakePdf(3, () => Promise.reject(new PdfNotOpened())),
      fakePdf(),
    ];
    const open = vi
      .spyOn(pdfWork, "open")
      .mockImplementation(() => opening(Promise.resolve(pdfs.shift()!.document)));
    const user = userEvent.setup();
    const zeke = renderFiles([message("m-1", "Notes.", { files: [paper("f-1", "notes.pdf")] })], {
      readMessagePdf: pdfBytes,
    });
    await user.click(within(await mainList()).getByRole("button", { name: "Open notes.pdf" }));
    const reader = await screen.findByRole("dialog", { name: "notes.pdf" });
    expect(await within(reader).findByText("This PDF could not be loaded.")).toBeTruthy();
    expect(reader.querySelector("[data-pdf-page]")).toBeNull();
    await user.click(within(reader).getByRole("button", { name: "Try again" }));
    expect(await within(reader).findByText("Page 1 of 3")).toBeTruthy();
    expect(open).toHaveBeenCalledTimes(2);
    expect(zeke.messageFileCalls.filter((call) => call.name === "pdfOpenFailed")).toEqual([]);
  });

  it("gives the focus to the card in the tile's place when the PDF turned out locked", async () => {
    stubLayout();
    vi.spyOn(pdfWork, "open").mockImplementation(() =>
      opening(Promise.reject(new PdfOpenFailed("locked"))),
    );
    const user = userEvent.setup();
    const zeke = renderFiles([message("m-1", "Secret.", { files: [paper("f-1", "secret.pdf")] })], {
      readMessagePdf: pdfBytes,
    });
    const list = await mainList();
    await user.click(within(list).getByRole("button", { name: "Open secret.pdf" }));
    const reader = await screen.findByRole("dialog", { name: "secret.pdf" });
    await within(reader).findByText("This PDF is locked with a password. Download it instead.");
    // The main process takes the report and makes the tile a card meanwhile.
    act(() => {
      zeke.pushMessageFiles(
        filesView({ unopenable: [{ accountId: adaAccount.id, fileId: "f-1", reason: "locked" }] }),
      );
    });
    expect(list.querySelector("[data-pdf-tile]")).toBeNull();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(
      within(list).getByRole("button", { name: "Download secret.pdf" }),
    );
  });

  it("closes, destroying the document, when its message is deleted or its channel leaves the screen", async () => {
    stubLayout();
    const pdfs: Array<ReturnType<typeof fakePdf>> = [];
    vi.spyOn(pdfWork, "open").mockImplementation(() => {
      const pdf = fakePdf();
      pdfs.push(pdf);
      return opening(Promise.resolve(pdf.document));
    });
    const user = userEvent.setup();
    const notes = message("m-1", "Notes.", { files: [paper("f-1", "notes.pdf")] });
    const zeke = renderFiles([notes, message("m-2", "After")], { readMessagePdf: pdfBytes });
    const openIt = async () => {
      await user.click(within(await mainList()).getByRole("button", { name: "Open notes.pdf" }));
      const reader = await screen.findByRole("dialog", { name: "notes.pdf" });
      await within(reader).findByText("Page 1 of 3");
    };
    await openIt();
    const dropped = messagesView([message("m-2", "After")]);
    act(() =>
      zeke.pushMessages({ ...dropped, channel: { ...dropped.channel!, droppedIds: ["m-1"] } }),
    );
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(pdfs[0]!.closed).toHaveBeenCalled();

    act(() => zeke.pushMessages(messagesView([notes])));
    await openIt();
    const elsewhere = messagesView([notes]);
    act(() =>
      zeke.pushMessages({ ...elsewhere, channel: { ...elsewhere.channel!, channelId: "c-other" } }),
    );
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(pdfs[1]!.closed).toHaveBeenCalled();
  });

  it("makes its tile exactly as tall as the row's estimate counts", async () => {
    renderFiles([message("m-1", "Notes.", { files: [paper("f-1", "notes.pdf")] })]);
    const tile = (await mainList()).querySelector<HTMLElement>("[data-pdf-tile]")!;
    const [top, footer] = Array.from(
      tile.querySelectorAll<HTMLElement>("button > span[style]"),
      (part) => Number.parseFloat(part.style.height),
    );
    // A border-box of 1 above and 1 below, filled by its top and its footer.
    expect(Number.parseFloat(tile.style.height)).toBe(2 + top! + footer!);
    expect(Number.parseFloat(tile.style.height)).toBe(pdfTileHeight);
  });
});

describe("a sound's speed", () => {
  it("steps 1×, 1.5×, 2×, then 1× again", () => {
    expect(playbackSpeeds).toEqual([1, 1.5, 2]);
    expect(nextPlaybackSpeed(1)).toBe(1.5);
    expect(nextPlaybackSpeed(1.5)).toBe(2);
    expect(nextPlaybackSpeed(2)).toBe(1);
    expect(playbackSpeeds.map(playbackSpeedWord)).toEqual(["1×", "1.5×", "2×"]);
  });

  it("starts at a speed chosen before play, changes a playing sound at once, and keeps it across pause", async () => {
    forgetPlaybackForTests();
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
    const user = userEvent.setup();
    renderFiles([message("m-1", "", { files: [sound("f-1", "memo.mp3")] })]);
    const list = await mainList();
    const row = within(list).getByRole("group", { name: "memo.mp3" });
    const speed = within(row).getByRole("button", { name: "Playback speed 1×" });
    expect(speed.getAttribute("title")).toBe("Change playback speed");
    expect(speed.textContent).toBe("1×");
    await user.click(speed);
    expect(speed.getAttribute("aria-label")).toBe("Playback speed 1.5×");
    expect(row.querySelector("audio")).toBeNull();

    await user.click(within(row).getByRole("button", { name: "Play memo.mp3" }));
    const audio = row.querySelector("audio")!;
    expect(audio.getAttribute("src")).toBe(messageMediaUrl(placeOf("m-1", "f-1")));
    expect(audio.playbackRate).toBe(1.5);
    expect(audio.defaultPlaybackRate).toBe(1.5);
    act(() => {
      fireEvent.play(audio);
    });

    await user.click(speed);
    expect(speed.textContent).toBe("2×");
    expect(audio.playbackRate).toBe(2);

    act(() => {
      fireEvent.pause(audio);
      fireEvent.play(audio);
    });
    expect(audio.playbackRate).toBe(2);
    expect(audio.defaultPlaybackRate).toBe(2);

    await user.click(speed);
    expect(speed.textContent).toBe("1×");
    expect(audio.playbackRate).toBe(1);
  });

  it("still skips five seconds on the arrow keys while the speed button has the focus", async () => {
    forgetPlaybackForTests();
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
    const user = userEvent.setup();
    renderFiles([message("m-1", "", { files: [sound("f-1", "memo.mp3")] })]);
    const list = await mainList();
    const row = within(list).getByRole("group", { name: "memo.mp3" });
    await user.click(within(row).getByRole("button", { name: "Play memo.mp3" }));
    const speed = within(row).getByRole("button", { name: "Playback speed 1×" });
    fireEvent.keyDown(speed, { key: "ArrowRight" });
    fireEvent.keyDown(speed, { key: "ArrowRight" });
    expect(row.querySelector("audio")!.currentTime).toBe(10);
    fireEvent.keyDown(speed, { key: "ArrowLeft" });
    expect(row.querySelector("audio")!.currentTime).toBe(5);
  });

  it("plays one sound at a time across rows, each at its own speed", async () => {
    forgetPlaybackForTests();
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
    const paused = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockReturnValue(false);
    const user = userEvent.setup();
    renderFiles([
      message("m-1", "", { files: [sound("f-1", "one.mp3")] }),
      message("m-2", "", { files: [sound("f-2", "two.mp3")] }),
    ]);
    const list = await mainList();
    const one = within(list).getByRole("group", { name: "one.mp3" });
    const two = within(list).getByRole("group", { name: "two.mp3" });
    await user.click(within(two).getByRole("button", { name: "Playback speed 1×" }));
    await user.click(within(one).getByRole("button", { name: "Play one.mp3" }));
    expect(paused).not.toHaveBeenCalled();
    await user.click(within(two).getByRole("button", { name: "Play two.mp3" }));
    expect(paused).toHaveBeenCalledTimes(1);
    expect(paused.mock.contexts[0]).toBe(one.querySelector("audio"));
    expect(one.querySelector("audio")!.playbackRate).toBe(1);
    expect(two.querySelector("audio")!.playbackRate).toBe(1.5);
  });
});
