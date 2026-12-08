// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { MessagesViewEncoded } from "@zeke/shared";
import { messageFileUrl, messageMediaUrl } from "@zeke/shared/messageFileUrls";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  forgetPlaybackForTests,
  nextPlaybackSpeed,
  playbackSpeeds,
  playbackSpeedWord,
} from "../src/renderer/lib/mediaPlayback.ts";
import {
  imageCaptionHeight,
  imageCardBorder,
  pdfTileFooterHeight,
  pdfTileHeight,
  pdfTileTopHeight,
  tileBoxOf,
} from "../src/renderer/lib/messageFileLayout.ts";
import { pdfWork } from "../src/renderer/lib/pdf.ts";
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
 * The cards of a saved message's media (J7): pictures' hairline cards with
 * their name and size, a video's dark poster, a sound's speed, a PDF's
 * preview card, and SVG and HTML files that only download, against the
 * fake main process. The wider behaviour of each lives in
 * `messageFilesWindow.test.tsx`.
 */

installDialogShims();

afterEach(() => {
  cleanup();
  forgetPlaybackForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const engineId = "w-engine";
const generalId = "c-general";
type ChannelView = NonNullable<MessagesViewEncoded["channel"]>;
type MessageEncoded = ChannelView["messages"][number];
type FileEncoded = NonNullable<MessageEncoded["files"]>[number];

const file = (id: string, name: string, extra: Partial<FileEncoded> = {}): FileEncoded => ({
  id,
  name,
  size: 248_000,
  kind: null,
  width: null,
  height: null,
  hasPreview: false,
  ...extra,
});

const photo = (id: string, name: string, extra: Partial<FileEncoded> = {}) =>
  file(id, name, { kind: "png", width: 1200, height: 800, hasPreview: true, ...extra });

const clip = (id: string, name: string) =>
  file(id, name, {
    size: 14_200_000,
    width: 1920,
    height: 1080,
    hasPreview: true,
    media: { kind: "mp4", durationMillis: 102_000, pages: null },
  });

const sound = (id: string, name: string) =>
  file(id, name, {
    size: 1_200_000,
    media: { kind: "mp3", durationMillis: 74_000, pages: null },
  });

const paper = (id: string, name: string) =>
  file(id, name, {
    size: 2_400_000,
    hasPreview: true,
    media: { kind: "pdf", durationMillis: null, pages: 14 },
  });

const message = (id: string, files: ReadonlyArray<FileEncoded>): MessageEncoded => ({
  id,
  sequence: Number(id.replace(/\D/g, "")) || 1,
  position: Number(id.replace(/\D/g, "")) || 1,
  author: { userId: "u-grace", name: "Grace Hopper" },
  isOwn: false,
  text: "Files.",
  sentAt: new Date(new Date().setHours(10, 12, 0, 0)).toISOString(),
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
  files: [...files],
});

function renderFiles(
  messages: ReadonlyArray<MessageEncoded>,
  readMessagePdf?: Window["zeke"]["readMessagePdf"],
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
    messages: {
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
        thread: null,
        sendQueueStatus: "idle",
        queueFull: null,
        savedOnComputer: true,
        edits: [],
        deletes: [],
        editAvailability: "available",
        moderates: false,
        reactionFailures: [],
      },
    },
    ...(readMessagePdf === undefined ? {} : { readMessagePdf }),
  });
  render(<App />);
  return zeke;
}

const mainList = () => screen.findByRole("region", { name: "Messages in #general" });

const placeOf = (messageId: string, fileId: string) => ({
  accountId: adaAccount.id,
  workspaceId: engineId,
  channelId: generalId,
  messageId,
  fileId,
});

/** A picture's card around the button that opens it. */
const cardOf = (open: HTMLElement) => open.closest<HTMLElement>("[data-image-card]")!;

describe("picture cards", () => {
  it("draws a message's only picture in a hairline card with its name and size under it", async () => {
    renderFiles([message("m-1", [photo("f-1", "shell-light.png")])]);
    const list = await mainList();
    const open = within(list).getByRole("button", { name: "Open shell-light.png" });
    const card = cardOf(open);
    expect(card.className).toContain("border");
    expect(card.className).toContain("border-border");
    expect(card.className).toContain("bg-card");
    // Never a coloured stripe down one side.
    expect(card.className).not.toMatch(/border-l-\d|border-l-(clay|primary|destructive)/);
    // Its frame keeps its own shape; the card adds its border.
    expect(open.style.width).toBe("360px");
    expect(open.style.aspectRatio).toBe("360 / 240");
    expect(card.style.width).toBe(`${360 + imageCardBorder}px`);
    const caption = card.querySelector("figcaption")!;
    expect(caption.textContent).toBe("shell-light.png·248 KB");
    expect(caption.getAttribute("title")).toBe("shell-light.png · 248 KB");
    expect(caption.style.height).toBe(`${imageCaptionHeight}px`);
  });

  it("lays several pictures side by side, each its own card with its own footer", async () => {
    renderFiles([
      message("m-1", [
        photo("f-1", "one.png"),
        photo("f-2", "two.png", { size: 1_500_000 }),
        photo("f-3", "a-very-long-name-for-a-screenshot-of-the-board.png"),
      ]),
    ]);
    const list = await mainList();
    const pictures = within(list).getByRole("list", { name: "Pictures" });
    expect(pictures.className).toContain("flex-wrap");
    const cards = Array.from(pictures.querySelectorAll<HTMLElement>("[data-image-card]"));
    expect(cards).toHaveLength(3);
    expect(cards.map((card) => card.querySelector("figcaption")!.getAttribute("title"))).toEqual([
      "one.png · 248 KB",
      "two.png · 1.5 MB",
      "a-very-long-name-for-a-screenshot-of-the-board.png · 248 KB",
    ]);
    for (const card of cards) {
      expect(card.style.width).toBe("150px");
      expect(card.className).toContain("border-border");
      // The name is cut short before the size is.
      const [name, , size] = Array.from(card.querySelectorAll("figcaption > span"));
      expect(name!.className).toContain("truncate");
      expect(size!.className).toContain("shrink-0");
    }
    expect(
      within(pictures)
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual([
      "Open one.png",
      "Open two.png",
      "Open a-very-long-name-for-a-screenshot-of-the-board.png",
    ]);
  });

  it("keeps its card and footer when the file is gone or did not load, so the row never moves", async () => {
    const zeke = renderFiles([
      message("m-1", [photo("f-1", "gone.png"), photo("f-2", "fail.png")]),
    ]);
    const list = await mainList();
    fireEvent.error(within(list).getByRole("img", { name: "fail.png" }));
    act(() =>
      zeke.pushMessageFiles({
        ...noMessageFilesView,
        unavailable: [{ accountId: adaAccount.id, fileId: "f-1" }],
      }),
    );
    const cards = Array.from(list.querySelectorAll<HTMLElement>("[data-image-card]"));
    expect(cards).toHaveLength(2);
    expect(within(cards[0]!).getByText("This file is no longer available.")).toBeTruthy();
    expect(within(cards[1]!).getByText("Could not load.")).toBeTruthy();
    for (const card of cards) {
      expect(card.style.width).toBe("150px");
      expect(card.querySelector("figcaption")!.style.height).toBe(`${imageCaptionHeight}px`);
    }
  });

  it("sits inside the message's body, which the list anchors to, with reserved box dimensions", async () => {
    const files = [photo("f-1", "one.png"), photo("f-2", "two.png")];
    renderFiles([message("m-1", files)]);
    const list = await mainList();
    const body = list.querySelector<HTMLElement>('li[data-message-id="m-1"] [data-message-body]')!;
    const card = cardOf(within(body).getByRole("button", { name: "Open one.png" }));
    expect(body.contains(card)).toBe(true);
    const frame = within(card).getByRole("button");
    expect(Number.parseFloat(frame.style.height)).toBe(110);
    expect(Number.parseFloat(card.querySelector("figcaption")!.style.height)).toBe(
      imageCaptionHeight,
    );
  });
});

describe("files that only download", () => {
  it.each([
    ["logo.svg", "SVG · 18 KB · Download only"],
    ["landing.html", "HTML · 18 KB · Download only"],
    ["old.htm", "HTM · 18 KB · Download only"],
    ["feed.xhtml", "XHTML · 18 KB · Download only"],
  ])("shows %s as a card that says so, never drawn inline", async (name, detail) => {
    const user = userEvent.setup();
    const zeke = renderFiles([message("m-1", [file("f-1", name, { size: 18_000 })])]);
    const list = await mainList();
    const card = within(list).getByRole("button", { name: `Download ${name}` });
    expect(document.getElementById(card.getAttribute("aria-describedby")!)?.textContent).toBe(
      detail,
    );
    expect(list.querySelector("img, iframe, object, embed")).toBeNull();
    expect(list.querySelector("[data-image-card]")).toBeNull();
    await user.click(card);
    expect(zeke.messageFileCalls).toEqual([
      { name: "downloadMessageFile", place: placeOf("m-1", "f-1") },
    ]);
  });

  it("keeps the gone state's words for an SVG the server no longer has", async () => {
    const zeke = renderFiles([message("m-1", [file("f-1", "logo.svg")])]);
    const list = await mainList();
    act(() =>
      zeke.pushMessageFiles({
        ...noMessageFilesView,
        unavailable: [{ accountId: adaAccount.id, fileId: "f-1" }],
      }),
    );
    expect(within(list).getByText("This file is no longer available.")).toBeTruthy();
    expect(within(list).queryByText(/Download only/)).toBeNull();
  });
});

describe("a video's poster card", () => {
  it("shows a dark framed poster, its type and size, its length and a centred play button", async () => {
    renderFiles([message("m-1", [clip("f-1", "demo.mp4")])]);
    const list = await mainList();
    const play = within(list).getByRole("button", { name: "Play demo.mp4" });
    const tile = play.closest<HTMLElement>("[data-video-tile]")!;
    expect(tile.className).toContain("border-border");
    expect(tile.className).toContain("bg-reader-stage");
    expect(tile.className).not.toContain("bg-secondary");
    const badge = tile.querySelector<HTMLElement>("[data-video-badge]")!;
    expect(badge.textContent).toBe("MP4 · 14 MB");
    expect(badge.getAttribute("aria-hidden")).toBe("true");
    // The badge lies outside the play button, and lets its press through.
    expect(play.contains(badge)).toBe(false);
    expect(badge.className).toContain("pointer-events-none");
    expect(within(play).getByText("1:42")).toBeTruthy();
    expect(play.querySelector(".size-14.rounded-full")).not.toBeNull();
    expect(within(list).getByText("demo.mp4 · 14 MB")).toBeTruthy();
    expect(list.querySelector("video")).toBeNull();
  });

  it("streams from the app's media address once pressed, and drops its badge for the player's bar", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
    const user = userEvent.setup();
    renderFiles([message("m-1", [clip("f-1", "demo.mp4")])]);
    const list = await mainList();
    await user.click(within(list).getByRole("button", { name: "Play demo.mp4" }));
    const video = list.querySelector("video")!;
    expect(video.getAttribute("src")).toBe(messageMediaUrl(placeOf("m-1", "f-1")));
    expect(video.getAttribute("preload")).toBe("none");
    expect(list.querySelector("[data-video-badge]")).toBeNull();
    expect(list.querySelector("[data-video-controls]")).not.toBeNull();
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
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
    const user = userEvent.setup();
    renderFiles([message("m-1", [sound("f-1", "memo.mp3")])]);
    const list = await mainList();
    const row = within(list).getByRole("group", { name: "memo.mp3" });
    expect(row.className).toContain("border-border");
    expect(row.className).toContain("bg-card");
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

    // A pause and resume keep the selected playback rate and defaultPlaybackRate.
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
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
    const user = userEvent.setup();
    renderFiles([message("m-1", [sound("f-1", "memo.mp3")])]);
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
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
    const paused = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockReturnValue(false);
    const user = userEvent.setup();
    renderFiles([
      message("m-1", [sound("f-1", "one.mp3")]),
      message("m-2", [sound("f-2", "two.mp3")]),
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

describe("a PDF's preview card", () => {
  it("shows its first page with a PDF pill, its name, pages and size, and Open reader", async () => {
    renderFiles([message("m-1", [paper("f-1", "q3-report.pdf")])]);
    const list = await mainList();
    const open = within(list).getByRole("button", { name: "Open q3-report.pdf" });
    const tile = open.closest<HTMLElement>("[data-pdf-tile]")!;
    expect(tile.className).toContain("border-border");
    expect(tile.className).toContain("bg-card");
    expect(tile.className).toContain("rounded-[10px]");
    expect(open.querySelector("img")!.getAttribute("src")).toBe(
      messageFileUrl(placeOf("m-1", "f-1"), "preview"),
    );
    expect(tile.querySelector("[data-pdf-badge]")!.textContent).toBe("PDF");
    expect(document.getElementById(open.getAttribute("aria-describedby")!)?.textContent).toBe(
      "PDF · 14 pages · 2.4 MB",
    );
    const cue = tile.querySelector("[data-pdf-open-cue]")!;
    expect(cue.textContent).toBe("Open reader");
    // One button: the cue is words inside it, never a button of its own.
    expect(open.contains(cue)).toBe(true);
    expect(open.querySelector("button")).toBeNull();
    // Download sits beside the tile's button, never inside it.
    const download = within(tile).getByRole("button", { name: "Download q3-report.pdf" });
    expect(open.contains(download)).toBe(false);
  });

  it("opens the window's PDF reader on a press", async () => {
    vi.spyOn(pdfWork, "open").mockReturnValue({
      document: new Promise(() => undefined),
      cancel: () => undefined,
    });
    const user = userEvent.setup();
    const zeke = renderFiles([message("m-1", [paper("f-1", "q3-report.pdf")])], () =>
      Promise.resolve({ status: "ok" as const, bytes: new Uint8Array([37, 80]) }),
    );
    await user.click(within(await mainList()).getByRole("button", { name: "Open q3-report.pdf" }));
    expect(await screen.findByRole("dialog", { name: "q3-report.pdf" })).toBeTruthy();
    expect(zeke.messageFileCalls).toContainEqual({
      name: "readMessagePdf",
      place: placeOf("m-1", "f-1"),
    });
  });

  it("reserves exact PDF tile height beside a picture's card too", async () => {
    const files = [paper("f-1", "q3-report.pdf"), photo("f-2", "one.png")];
    renderFiles([message("m-1", files)]);
    const tile = (await mainList()).querySelector<HTMLElement>("[data-pdf-tile]")!;
    expect(Number.parseFloat(tile.style.height)).toBe(pdfTileHeight);
    expect(pdfTileHeight).toBe(2 + pdfTileTopHeight + pdfTileFooterHeight);
    expect(tileBoxOf(files[0]!, false).width).toBe(240);
  });
});
