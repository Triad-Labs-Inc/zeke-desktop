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
  shownPictureIndex,
  singleImageBox,
  singleImageHeight,
  splitFiles,
  tilesPerRow,
} from "../src/renderer/lib/messageFiles.ts";
import { formatTime } from "../src/renderer/lib/messageGroups.ts";
import { largeViewMaxPixels } from "@zeke/shared/messageFileUrls";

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
    expect(filesColumnWidth(2000)).toBe(720);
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
    expect(fileStateOf(undefined, "a-1", "f-1")).toEqual({
      unavailable: false,
      waiting: false,
      attempt: 0,
      download: undefined,
      tileRefused: false,
      wholeRefused: false,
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
