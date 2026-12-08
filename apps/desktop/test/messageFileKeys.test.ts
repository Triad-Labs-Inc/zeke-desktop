import type { MessagesViewEncoded } from "@zeke/shared";
import { describe, expect, it } from "vitest";
import {
  fileStateOf,
  filesColumnWidth,
  filesHeightOf,
  filesKeyOf,
  filesNotCarriedOverWords,
  filesOfKey,
  isLargeViewGone,
  isTooLargeToShow,
  largeViewLine,
  largeViewMaxBytes,
  pdfDetail,
  pdfPageWords,
  pdfTileHeight,
  pdfUnopenableDetail,
  shapeOf,
  shownPictureIndex,
  singleImageBox,
  singleImageHeight,
  splitFiles,
  tileBoxOf,
  tilesLabel,
  tilesPerRow,
  videoBox,
} from "../src/renderer/lib/messageFiles.ts";
import { formatTime } from "../src/renderer/lib/messageGroups.ts";
import { largeViewMaxPixels } from "@zeke/shared/messageFileUrls";
import { mediaSourceMaxSize } from "@zeke/shared/messageFileRules";

/** A message's files as one string for a memoised row, and read back (`lib/messageFiles.ts`). */

/** A picture's said size and its bytes, for the large view's bound. */
const sized = (width: number | null, height: number | null, size = 1000) => ({
  width,
  height,
  size,
});

const photo = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "photo.png",
  size: 1234,
  kind: "png" as const,
  width: 640,
  height: 480,
  hasPreview: true,
};
const notes = {
  ...photo,
  id: "22222222-2222-4222-8222-222222222222",
  name: 'notes, "v2".txt',
  kind: null,
  width: null,
  height: null,
  hasPreview: false,
};

describe("a message's files as one string", () => {
  it("is null for none, and reads back what it wrote, in order", () => {
    expect(filesKeyOf(undefined)).toBeNull();
    expect(filesKeyOf([])).toBeNull();
    expect(filesOfKey(null)).toEqual([]);
    expect(filesOfKey(filesKeyOf([photo, notes]))).toEqual([photo, notes]);
  });

  it("is equal for equal files, so a memoised row does not draw again", () => {
    expect(filesKeyOf([{ ...photo }])).toBe(filesKeyOf([photo]));
    expect(filesKeyOf([photo])).not.toBe(filesKeyOf([{ ...photo, hasPreview: false }]));
  });

  it("reads as none when it is not what it writes", () => {
    expect(filesOfKey('{"id":1}')).toEqual([]);
    expect(filesOfKey('[["id","name",1,"svg",null,null,false]]')).toEqual([]);
  });
});

describe("how a saved message lays its files out", () => {
  it("shows image kinds as pictures and every other file as a card, each in order", () => {
    const second = { ...photo, id: "33333333-3333-4333-8333-333333333333" };
    expect(splitFiles([notes, photo, second])).toEqual({
      tiles: [photo, second],
      images: [photo, second],
      others: [notes],
    });
  });

  it("gives one picture its own shape within 360 by 280, never larger, and a fixed box with no size", () => {
    expect(singleImageBox(1200, 800)).toEqual({ width: 360, height: 240 });
    expect(singleImageBox(800, 1600)).toEqual({ width: 140, height: 280 });
    expect(singleImageBox(100, 50)).toEqual({ width: 100, height: 50 });
    expect(singleImageBox(4000, 10)).toEqual({ width: 360, height: 40 });
    expect(singleImageBox(null, 100)).toEqual({ width: 320, height: 200 });
    expect(singleImageBox(0, 0)).toEqual({ width: 320, height: 200 });
  });

  it("keeps a picture's box within 360 by 280 whatever size the uploader said", () => {
    expect(singleImageBox(65_535, 65_535)).toEqual({ width: 280, height: 280 });
    expect(singleImageBox(65_535, 1)).toEqual({ width: 360, height: 40 });
    // Not a real image's size: the unknown box.
    expect(singleImageBox(Number.NaN, 100)).toEqual({ width: 320, height: 200 });
    expect(singleImageBox(Number.POSITIVE_INFINITY, 100)).toEqual({ width: 320, height: 200 });
    expect(singleImageBox(1_000_000, 100)).toEqual({ width: 320, height: 200 });
    expect(singleImageBox(10.5, 100)).toEqual({ width: 320, height: 200 });
    expect(singleImageBox(-5, 100)).toEqual({ width: 320, height: 200 });
  });

  it("loads a picture whole in the large view up to 100 megapixels and 50 MiB", () => {
    expect(isTooLargeToShow(sized(10_000, 10_000))).toBe(false);
    expect(isTooLargeToShow(sized(10_001, 10_000))).toBe(true);
    expect(isTooLargeToShow(sized(null, null, largeViewMaxBytes))).toBe(false);
    expect(isTooLargeToShow(sized(null, null, largeViewMaxBytes + 1))).toBe(true);
    expect(largeViewMaxPixels).toBe(100_000_000);
  });

  it("counts the files' height for the row's estimate", () => {
    expect(filesHeightOf([], 720)).toBe(0);
    expect(filesHeightOf([photo], 720)).toBe(6 + 270);
    const tiles = Array.from({ length: 5 }, (_, index) => ({ ...photo, id: `p-${index}` }));
    // Two rows of tiles, then two cards.
    expect(filesHeightOf([...tiles, notes, { ...notes, id: "n-2" }], 720)).toBe(
      6 + (110 * 2 + 6) + 6 + (56 * 2 + 6),
    );
  });

  it("follows the column's width: a single picture scales down whole, fewer tiles fit a row", () => {
    // The thread panel's column: 400 less the row's 92.
    expect(filesColumnWidth(400)).toBe(308);
    // The stream is full width: no cap past the row's padding, avatar and gap.
    expect(filesColumnWidth(2000)).toBe(1908);
    expect(tilesPerRow(720)).toBe(4);
    expect(tilesPerRow(308)).toBe(2);
    expect(tilesPerRow(100)).toBe(1);
    // 640 by 480 is a 360 by 270 box; 308 wide, it is 231 high.
    expect(singleImageHeight({ width: 360, height: 270 }, 308)).toBe(231);
    expect(filesHeightOf([photo], 308)).toBe(6 + 231);
    const tiles = Array.from({ length: 4 }, (_, index) => ({ ...photo, id: `p-${index}` }));
    expect(filesHeightOf(tiles, 308)).toBe(6 + 110 * 2 + 6);
  });

  it("says how many files a copied history left behind", () => {
    expect(filesNotCarriedOverWords(1)).toBe("1 file was not carried over.");
    expect(filesNotCarriedOverWords(3)).toBe("3 files were not carried over.");
  });
});

describe("the large view's line", () => {
  const now = new Date(2026, 10, 30, 15, 0);
  const base = { authorName: "Ada Lovelace", placeName: "#general", index: 1, count: 3, now };

  it("says who, where, when and which picture, in lower case mid-sentence", () => {
    const sentAt = new Date(2026, 10, 30, 10, 12).toISOString();
    expect(largeViewLine({ ...base, sentAt })).toBe(
      `Ada Lovelace in #general · today at ${formatTime(sentAt)} · 2 of 3`,
    );
    const yesterday = new Date(2026, 10, 29, 9, 5).toISOString();
    expect(largeViewLine({ ...base, sentAt: yesterday, count: 1, index: 0 })).toBe(
      `Ada Lovelace in #general · yesterday at ${formatTime(yesterday)}`,
    );
  });
});

describe("what the window knows of a file", () => {
  it("reads gone, waiting and the download of a file through its account only", () => {
    const view = {
      unavailable: [{ accountId: "a-1", fileId: "f-1" }],
      waiting: [
        { accountId: "a-1", fileId: "f-2", rendition: "preview" as const },
        { accountId: "a-1", fileId: "f-4", rendition: "image" as const },
      ],
      attempts: [{ accountId: "a-1", fileId: "f-2", attempt: 2 }],
      downloads: [
        { accountId: "a-2", fileId: "f-1", status: "done" as const, received: 1, size: 1 },
      ],
      slackDownloads: [],
      refused: [
        { accountId: "a-1", fileId: "f-3", rendition: "preview" as const },
        { accountId: "a-2", fileId: "f-3", rendition: "image" as const },
      ],
      unplayable: [{ accountId: "a-1", fileId: "f-5" }],
      unopenable: [
        { accountId: "a-1", fileId: "f-6", reason: "locked" as const },
        { accountId: "a-2", fileId: "f-6", reason: "broken" as const },
      ],
    };
    expect(fileStateOf(view, "a-1", "f-1")).toMatchObject({
      unavailable: true,
      waiting: false,
      download: undefined,
    });
    expect(fileStateOf(view, "a-1", "f-2")).toMatchObject({ waiting: true, attempt: 2 });
    // A large view that failed never marks the tile, and the attempt is the file's own.
    expect(fileStateOf(view, "a-1", "f-4")).toMatchObject({ waiting: false, attempt: 0 });
    expect(fileStateOf(view, "a-2", "f-1").download?.status).toBe("done");
    expect(fileStateOf(view, "a-1", "f-3")).toMatchObject({
      tileRefused: true,
      wholeRefused: false,
    });
    expect(fileStateOf(view, "a-2", "f-3")).toMatchObject({
      tileRefused: false,
      wholeRefused: true,
    });
    expect(fileStateOf(view, "a-1", "f-5").unplayable).toBe(true);
    expect(fileStateOf(view, "a-2", "f-5").unplayable).toBe(false);
    expect(fileStateOf(view, "a-1", "f-6").unopenable).toBe("locked");
    expect(fileStateOf(view, "a-2", "f-6").unopenable).toBe("broken");
    expect(fileStateOf(view, "a-1", "f-5").unopenable).toBeNull();
    expect(fileStateOf(undefined, "a-1", "f-1")).toEqual({
      unavailable: false,
      waiting: false,
      attempt: 0,
      download: undefined,
      tileRefused: false,
      wholeRefused: false,
      unplayable: false,
      unopenable: null,
    });
  });
});

describe("the large view's picture and its message", () => {
  it("shows the picture asked for, else the next still available, else none", () => {
    expect(shownPictureIndex(1, [false, false, false])).toBe(1);
    expect(shownPictureIndex(1, [false, true, false])).toBe(2);
    expect(shownPictureIndex(2, [false, true, true])).toBe(0);
    expect(shownPictureIndex(0, [true, true])).toBeNull();
  });

  const place = {
    accountId: "a-1",
    workspaceId: "w-1",
    channelId: "c-1",
    placeName: "#general",
    threadId: null,
  };
  type ChannelView = NonNullable<MessagesViewEncoded["channel"]>;
  type ListedMessage = ChannelView["messages"][number];
  const withFiles: ListedMessage = {
    id: "m-1",
    sequence: 1,
    position: 1,
    author: { userId: "u-1", name: "Ada" },
    isOwn: false,
    text: "",
    sentAt: "2026-11-30T10:00:00.000Z",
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
    files: [photo],
  };
  const viewOf = (channel: Partial<ChannelView> | null): MessagesViewEncoded => ({
    _tag: "MessagesView",
    unsentCounts: [],
    goneUnsent: [],
    uncheckedAccounts: [],
    notice: null,
    channel:
      channel === null
        ? null
        : {
            accountId: "a-1",
            workspaceId: "w-1",
            channelId: "c-1",
            status: "loaded",
            messages: [withFiles],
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
            ...channel,
          },
  });
  const threadOf = (parentMessageId: string): ChannelView["thread"] => ({
    parentMessageId,
    parent: null,
    replies: [withFiles],
    status: "loaded",
    hasOlder: false,
    olderStatus: "idle",
    unsent: [],
    newAfterSequence: null,
    following: false,
  });

  it("stays open while its message is on screen, or only missing for a moment", () => {
    expect(isLargeViewGone(undefined, place, "m-1")).toBe(false);
    expect(isLargeViewGone(viewOf({}), place, "m-1")).toBe(false);
    expect(isLargeViewGone(viewOf({ messages: [] }), place, "m-1")).toBe(false);
  });

  it("closes for a message dropped or deleted, another place, or the thread it came from closed", () => {
    expect(isLargeViewGone(viewOf({ droppedIds: ["m-1"] }), place, "m-1")).toBe(true);
    expect(
      isLargeViewGone(
        viewOf({ messages: [{ ...withFiles, deleted: true, files: [] }] }),
        place,
        "m-1",
      ),
    ).toBe(true);
    expect(isLargeViewGone(viewOf(null), place, "m-1")).toBe(true);
    expect(isLargeViewGone(viewOf({ channelId: "c-2" }), place, "m-1")).toBe(true);
    expect(isLargeViewGone(viewOf({ accountId: "a-2" }), place, "m-1")).toBe(true);
    const inThread = { ...place, threadId: "m-0" };
    expect(isLargeViewGone(viewOf({}), inThread, "m-1")).toBe(true);
    expect(isLargeViewGone(viewOf({ thread: threadOf("m-0") }), inThread, "m-1")).toBe(false);
    expect(isLargeViewGone(viewOf({ thread: threadOf("m-9") }), inThread, "m-1")).toBe(true);
  });
});

describe("videos among a message's files", () => {
  const clip = {
    id: "33333333-3333-4333-8333-333333333333",
    name: "clip.mp4",
    size: 5_000_000,
    kind: null,
    width: 1280,
    height: 720,
    hasPreview: true,
    media: { kind: "mp4" as const, durationMillis: 12_000, pages: null },
  };

  it("carries a file's media through its string, and reads an older string without it", () => {
    expect(filesOfKey(filesKeyOf([clip]))).toEqual([clip]);
    const older = JSON.stringify([[photo.id, photo.name, photo.size, "png", 640, 480, true]]);
    expect(filesOfKey(older)).toEqual([photo]);
    // A kind this window does not know, or a claim out of bounds, reads as none.
    const odd = JSON.stringify([[clip.id, clip.name, 1, null, null, null, false, "later", -1, 0]]);
    expect(filesOfKey(odd)[0]?.media).toBeUndefined();
  });

  const sound = {
    ...clip,
    id: "s",
    name: "hum.mp3",
    width: null,
    height: null,
    hasPreview: false,
    media: { kind: "mp3" as const, durationMillis: 1, pages: null },
  };

  it("puts videos with pictures as tiles, and sounds among the other files' cards, in order", () => {
    const pdf = { ...sound, id: "d", name: "notes.pdf", media: undefined };
    const split = splitFiles([sound, clip, pdf, photo, { ...sound, id: "s-2" }]);
    expect(split.tiles).toEqual([clip, photo]);
    expect(split.images).toEqual([photo]);
    expect(split.others).toEqual([sound, pdf, { ...sound, id: "s-2" }]);
    expect(shapeOf(sound)).toBe("audio");
    expect(shapeOf(clip)).toBe("video");
    expect(shapeOf(pdf)).toBe("card");
    // With no media said (a read by sequence, an older app's cache), a sound is a card.
    expect(shapeOf({ ...sound, media: undefined })).toBe("card");
  });

  it("shows a PDF as its tile only while the reader can hold it whole, else as a card", () => {
    const report = {
      ...sound,
      id: "p",
      name: "report.pdf",
      media: { kind: "pdf" as const, durationMillis: null, pages: 3 },
    };
    expect(shapeOf(report)).toBe("pdf");
    expect(shapeOf({ ...report, size: mediaSourceMaxSize })).toBe("pdf");
    expect(shapeOf({ ...report, size: mediaSourceMaxSize + 1 })).toBe("card");
  });

  it("counts a sound's row as a card's height in the row's estimate", () => {
    expect(filesHeightOf([sound], 720)).toBe(6 + 56);
    const pdf = { ...sound, id: "d", name: "notes.pdf", media: undefined };
    // Under a video's tile, a sound and a card: two rows of 56.
    expect(filesHeightOf([sound, clip, pdf], 720)).toBe(6 + 248 + 20 + 6 + (56 * 2 + 6));
  });

  it("gives a video its own shape, 440 alone or 320 sharing a row, at most 280 high", () => {
    expect(videoBox(1280, 720, 440)).toEqual({ width: 440, height: 248 });
    expect(videoBox(1280, 720, 320)).toEqual({ width: 320, height: 180 });
    expect(videoBox(1080, 1920, 440)).toEqual({ width: 158, height: 280 });
    expect(videoBox(null, null, 440)).toEqual({ width: 440, height: 248 });
    expect(videoBox(0, 720, 440)).toEqual({ width: 440, height: 248 });
  });

  it("counts a video's box and its caption in the row's estimate", () => {
    expect(filesHeightOf([clip], 720)).toBe(6 + 248 + 20);
    // Narrower than its box, it scales down whole.
    expect(filesHeightOf([clip], 220)).toBe(6 + 124 + 20);
    // With a picture: one row, as tall as the video and its caption.
    expect(filesHeightOf([clip, photo], 720)).toBe(6 + 180 + 20);
    // Too narrow for both side by side: two rows.
    expect(filesHeightOf([clip, photo], 400)).toBe(6 + 180 + 20 + 6 + 110);
    // Narrower than a shared video: it scales down whole, as the tile does.
    expect(filesHeightOf([clip, photo], 160)).toBe(6 + 90 + 20 + 6 + 110);
  });
});

describe("PDFs among a message's files", () => {
  const report = {
    id: "44444444-4444-4444-8444-444444444444",
    name: "q3-report.pdf",
    size: 412_000,
    kind: null,
    width: 816,
    height: 1056,
    hasPreview: true,
    media: { kind: "pdf" as const, durationMillis: null, pages: 3 },
  };
  const clip = {
    ...report,
    id: "c",
    name: "clip.mp4",
    width: 1280,
    height: 720,
    media: { kind: "mp4" as const, durationMillis: 12_000, pages: null },
  };
  const sound = {
    ...report,
    id: "s",
    name: "hum.mp3",
    hasPreview: false,
    media: { kind: "mp3" as const, durationMillis: 1, pages: null },
  };

  it("shows a PDF as a tile only when a read by position said its media", () => {
    expect(shapeOf(report)).toBe("pdf");
    expect(shapeOf({ ...report, media: undefined })).toBe("card");
    expect(filesOfKey(filesKeyOf([report]))).toEqual([report]);
  });

  it("puts PDFs among the tiles in the message's order, before sounds and cards", () => {
    const card = { ...sound, id: "n", name: "notes.txt", media: undefined };
    const split = splitFiles([sound, report, card, clip, photo]);
    expect(split.tiles).toEqual([report, clip, photo]);
    expect(split.images).toEqual([photo]);
    expect(split.others).toEqual([sound, card]);
    expect(tilesLabel(split.tiles)).toBe("Pictures, videos and PDFs");
    expect(tilesLabel([report, report])).toBe("PDFs");
    expect(tilesLabel([photo, report])).toBe("Pictures and PDFs");
    expect(tilesLabel([clip, photo])).toBe("Pictures and videos");
    expect(tilesLabel([photo])).toBe("Pictures");
  });

  it("gives a PDF's tile 260 alone, 240 sharing a row, and one height whatever its page", () => {
    expect(pdfTileHeight).toBe(237);
    expect(tileBoxOf(report, true)).toEqual({ width: 260, height: 237 });
    expect(tileBoxOf(report, false)).toEqual({ width: 240, height: 237 });
    expect(tileBoxOf({ ...report, width: 1056, height: 816 }, true)).toEqual({
      width: 260,
      height: 237,
    });
  });

  it("counts a PDF's tile exactly in the row's estimate, narrowed but never shorter", () => {
    expect(filesHeightOf([report], 720)).toBe(6 + 237);
    expect(filesHeightOf([report], 200)).toBe(6 + 237);
    // Beside a picture, one row as tall as the PDF; beside a video too.
    expect(filesHeightOf([report, photo], 720)).toBe(6 + 237);
    expect(filesHeightOf([report, clip], 720)).toBe(6 + 237);
    // Two PDFs and a picture wrap at 400: 240 + 6 + 240 is too wide.
    expect(filesHeightOf([report, { ...report, id: "r-2" }, photo], 400)).toBe(6 + 237 + 6 + 237);
    // Then a sound's row under the tiles.
    expect(filesHeightOf([report, sound], 720)).toBe(6 + 237 + 6 + 56);
  });

  it("says a PDF's pages and size, and why one is only a card", () => {
    expect(pdfDetail(3, 412_000)).toBe("PDF · 3 pages · 412 KB");
    expect(pdfDetail(1, 412_000)).toBe("PDF · 1 page · 412 KB");
    expect(pdfDetail(1200, 412_000)).toBe("PDF · 1,200 pages · 412 KB");
    expect(pdfDetail(null, 412_000)).toBe("PDF · 412 KB");
    expect(pdfUnopenableDetail("locked", 1_100_000)).toBe("PDF · 1.1 MB · locked with a password");
    expect(pdfUnopenableDetail("broken", 1_100_000)).toBe("PDF · 1.1 MB · can't open this here");
    expect(pdfPageWords(1, 3)).toBe("Page 1 of 3");
  });
});
