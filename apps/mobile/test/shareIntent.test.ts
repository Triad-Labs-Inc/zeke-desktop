import { describe, expect, it, vi } from "vitest";
import type { PickedFile } from "../src/lib/fileModel.ts";
import {
  composeSharedText,
  fallbackShareFileName,
  isHeicImage,
  isImageShareFile,
  isShareDismissAction,
  isShareIntentLink,
  mergeSharedDraft,
  normalizeLocalFileUri,
  replaceExtension,
  shareDestinationLabel,
  shareDestinationSections,
  shareNavigationAction,
} from "../src/lib/shareModel.ts";
import type { Channel, Conversation } from "../src/lib/wire.ts";
import {
  createShareController,
  type PreparedShareFiles,
  type SharePlatform,
} from "../src/state/shareController.ts";

const makeChannel = (id: string, name: string, archivedAt: string | null = null): Channel => ({
  _tag: "Channel",
  id,
  name,
  visibility: "public",
  isGeneral: name === "general",
  memberCount: 2,
  archivedAt,
  isFavorite: false,
});

const makeDm = (
  id: string,
  otherId: string,
  otherName: string,
  lastEntryAt: string | null = null,
): Conversation => ({
  _tag: "Conversation",
  id,
  people: [
    { userId: "u-self", name: "Self", image: null, isInWorkspace: true },
    { userId: otherId, name: otherName, image: null, isInWorkspace: true },
  ],
  isNotes: false,
  isFavorite: false,
  lastEntryAt,
});

const makeNotes = (id: string): Conversation => ({
  _tag: "Conversation",
  id,
  people: [{ userId: "u-self", name: "Self", image: null, isInWorkspace: true }],
  isNotes: true,
  isFavorite: false,
  lastEntryAt: null,
});

const sampleFile = (uri = "file:///cache/ShareIntent/b1/01-photo.jpg"): PickedFile => ({
  uri,
  name: "photo.jpg",
  size: 1234,
  mimeType: "image/jpeg",
  width: 800,
  height: 600,
  isImage: true,
});

describe("shareModel", () => {
  it("recognizes only Zeke mobile share-intent handoff links", () => {
    expect(
      isShareIntentLink("zeke-mobile://dataUrl=zeke-mobileShareKey#media", "zeke-mobile"),
    ).toBe(true);
    expect(
      isShareIntentLink(
        "zeke-mobile-dev://dataUrl=zeke-mobile-devShareKey#weburl",
        "zeke-mobile-dev",
      ),
    ).toBe(true);
    expect(isShareIntentLink("zeke-mobile://dataUrl=zeke-mobileShareKey", "zeke-mobile-dev")).toBe(
      false,
    );
    expect(isShareIntentLink("zeke-desktop://dataUrl=foo", "zeke-desktop")).toBe(false);
    expect(isShareIntentLink("zeke-mobile://invite#code=abc", "zeke-mobile")).toBe(false);
    expect(isShareIntentLink(`zeke-mobile://dataUrl=${"a".repeat(1200)}`, "zeke-mobile")).toBe(
      false,
    );
  });

  it("combines shared text and webUrl without duplicating the link", () => {
    expect(composeSharedText({ text: "Check this out", webUrl: "https://example.com" })).toBe(
      "Check this out\nhttps://example.com",
    );
    expect(
      composeSharedText({
        text: "Check https://example.com out",
        webUrl: "https://example.com",
      }),
    ).toBe("Check https://example.com out");
    expect(composeSharedText({ text: null, webUrl: "https://example.com" })).toBe(
      "https://example.com",
    );
    expect(composeSharedText({ text: "  Just notes  ", webUrl: null })).toBe("Just notes");
    expect(composeSharedText({ text: "   ", webUrl: "" })).toBe("");
  });

  it("merges shared text into an existing draft without clobbering or duplicating", () => {
    expect(mergeSharedDraft("", "https://example.com")).toBe("https://example.com");
    expect(mergeSharedDraft("Hey team,", "https://example.com")).toBe(
      "Hey team,\nhttps://example.com",
    );
    expect(mergeSharedDraft("Hey team,\nhttps://example.com", "https://example.com")).toBe(
      "Hey team,\nhttps://example.com",
    );
    expect(mergeSharedDraft("Existing draft", "   ")).toBe("Existing draft");
  });

  it("normalizes local file and content URIs and rejects remote URLs", () => {
    expect(normalizeLocalFileUri("file:///var/mobile/photo.jpg")).toBe(
      "file:///var/mobile/photo.jpg",
    );
    expect(normalizeLocalFileUri("content://media/external/images/media/42")).toBe(
      "content://media/external/images/media/42",
    );
    expect(normalizeLocalFileUri("/private/var/mobile/My Photo #1.jpg")).toBe(
      "file:///private/var/mobile/My%20Photo%20%231.jpg",
    );
    expect(normalizeLocalFileUri("https://example.com/photo.jpg")).toBeNull();
    expect(normalizeLocalFileUri("   ")).toBeNull();
    expect(normalizeLocalFileUri(null)).toBeNull();
  });

  it("classifies HEIC and raster image files while treating SVG as a file card", () => {
    expect(isHeicImage("IMG_001.HEIC", null)).toBe(true);
    expect(isHeicImage("photo", "image/heif")).toBe(true);
    expect(isHeicImage("photo.jpg", "image/jpeg")).toBe(false);

    expect(isImageShareFile("photo.png", "image/png")).toBe(true);
    expect(isImageShareFile("diagram.svg", "image/svg+xml")).toBe(false);
    expect(isImageShareFile("report.pdf", "application/pdf")).toBe(false);

    expect(replaceExtension("IMG_1234.HEIC", "jpg")).toBe("IMG_1234.jpg");
    expect(replaceExtension("photo", "jpg")).toBe("photo.jpg");
  });

  it("derives readable fallback names from URIs or MIME types", () => {
    expect(fallbackShareFileName("file:///tmp/Q3%20Report.pdf", "application/pdf", 0)).toBe(
      "Q3 Report.pdf",
    );
    expect(fallbackShareFileName("content://provider/content", "application/pdf", 0)).toBe(
      "Shared-document.pdf",
    );
    expect(fallbackShareFileName("content://provider/", "image/png", 1)).toBe("Shared-photo-2.png");
    expect(fallbackShareFileName("content://provider/", "audio/mpeg", 0)).toBe("Shared-audio.m4a");
  });

  it("groups active channels and DMs into Recent, Channels, and Direct messages and filters by query", () => {
    const sections = shareDestinationSections(
      {
        viewerId: "u-self",
        channels: [
          makeChannel("c-gen", "general"),
          makeChannel("c-des", "design"),
          makeChannel("c-old", "archived-room", "2026-01-01T00:00:00Z"),
        ],
        conversations: [
          makeNotes("dm-self"),
          makeDm("dm-ada", "u-ada", "Ada", "2026-12-10T12:00:00Z"),
        ],
        hiddenConversations: [
          makeDm("dm-ada", "u-ada", "Ada", "2026-12-10T12:00:00Z"),
          makeDm("dm-bram", "u-bram", "Bram"),
        ],
        readState: new Map([
          [
            "c-des",
            {
              latestSequence: 5,
              lastReadSequence: 5,
              unreadCount: 0,
              mentionCount: 0,
              activityAt: 2_000_000_000_000,
            },
          ],
        ]),
        presence: new Map(),
      },
      "",
    );

    expect(sections.map((section) => section.key)).toEqual(["recent", "channels", "dms"]);
    expect(sections[0]?.rows.map((row) => row.id)).toEqual(["c-des", "dm-ada"]);
    expect(sections[1]?.rows.map((row) => row.id)).toEqual(["c-gen"]);
    expect(sections[2]?.rows.map((row) => row.id)).toEqual(["dm-self", "dm-bram"]);

    const search = shareDestinationSections(
      {
        viewerId: "u-self",
        channels: [
          makeChannel("c-gen", "general"),
          makeChannel("c-des", "design"),
          makeChannel("c-old", "design-old", "2026-01-01T00:00:00Z"),
        ],
        conversations: [makeDm("dm-ada", "u-ada", "Ada")],
        hiddenConversations: [],
        readState: new Map(),
        presence: new Map(),
      },
      "#des",
    );
    expect(search).toHaveLength(1);
    expect(search[0]?.key).toBe("channels");
    expect(search[0]?.rows.map((row) => row.id)).toEqual(["c-des"]);
  });

  it("says a private channel is one, whose lock is only drawn", () => {
    for (const [kind, title, isPrivate, label] of [
      ["channel", "design", true, "Share to #design, private"],
      ["channel", "general", false, "Share to #general"],
      ["dm", "Ada", true, "Share to Ada"],
    ] as const) {
      expect(shareDestinationLabel({ kind, title, isPrivate })).toBe(label);
    }
  });

  it("opens /share only once inside a workspace and never re-opens while already on /share", () => {
    expect(shareNavigationAction("workspace", "/home", true)).toEqual({ kind: "open-share" });
    expect(shareNavigationAction("workspace", "/channel/c1", true)).toEqual({ kind: "open-share" });
    expect(shareNavigationAction("workspace", "/share", true)).toBeNull();
    expect(shareNavigationAction("workspace", "/home", false)).toBeNull();
    for (const screen of [
      "splash",
      "sign-in",
      "invite",
      "workspace-picker",
      "create-workspace",
      undefined,
    ] as const) {
      expect(shareNavigationAction(screen, "/sign-in", true)).toBeNull();
    }
  });
  it("treats Back/Pop navigation actions as dismissing /share while preserving Replace redirects", () => {
    expect(isShareDismissAction("GO_BACK")).toBe(true);
    expect(isShareDismissAction("POP")).toBe(true);
    expect(isShareDismissAction("POP_TO_TOP")).toBe(true);
    expect(isShareDismissAction("REPLACE")).toBe(false);
    expect(isShareDismissAction("NAVIGATE")).toBe(false);
  });
});

const makePlatform = (
  prepareFiles: SharePlatform["prepareFiles"] = async () => ({ files: [], copiedUris: [] }),
) => {
  let counter = 0;
  const cleaned: Array<{ readonly uris: ReadonlyArray<string>; readonly batchId?: string }> = [];
  const released: Array<ReadonlyArray<string>> = [];
  const platform: SharePlatform = {
    prepareFiles,
    cleanupFiles: (uris, batchId) => {
      cleaned.push(batchId === undefined ? { uris } : { uris, batchId });
    },
    releaseProtection: (uris) => {
      released.push(uris);
    },
    newBatchId: () => {
      counter += 1;
      return `batch-${String(counter)}`;
    },
  };
  return { platform, cleaned, released };
};

describe("createShareController", () => {
  it("deduplicates identical shares, delivers to a channel, and enforces workspace isolation", async () => {
    const { platform } = makePlatform();
    const controller = createShareController(platform);
    const clearNative = vi.fn<() => void>();

    await controller.receive(
      { text: "Hello", webUrl: "https://zeke.so", title: "Zeke", files: null },
      clearNative,
    );
    const firstId = controller.getSnapshot().incoming?.id;
    expect(firstId).toBe(1);
    expect(controller.getSnapshot().incoming?.text).toBe("Hello\nhttps://zeke.so");

    // Re-receiving the exact same share payload does nothing.
    await controller.receive(
      { text: "Hello", webUrl: "https://zeke.so", title: "Zeke", files: null },
      clearNative,
    );
    expect(controller.getSnapshot().incoming?.id).toBe(firstId);

    expect(
      controller.deliverToChannel({ accountId: "acc-1", workspaceId: "ws-1", channelId: "ch-1" }),
    ).toBe(true);
    expect(clearNative).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().incoming).toBeNull();

    // Wrong account, workspace, or channel cannot consume the handoff.
    expect(
      controller.consumeForChannel({ accountId: "acc-2", workspaceId: "ws-1", channelId: "ch-1" }),
    ).toBeNull();
    expect(
      controller.consumeForChannel({ accountId: "acc-1", workspaceId: "ws-2", channelId: "ch-1" }),
    ).toBeNull();
    expect(
      controller.consumeForChannel({ accountId: "acc-1", workspaceId: "ws-1", channelId: "ch-2" }),
    ).toBeNull();

    // Exact match consumes it once.
    const consumed = controller.consumeForChannel({
      accountId: "acc-1",
      workspaceId: "ws-1",
      channelId: "ch-1",
    });
    expect(consumed).toEqual({ id: 1, text: "Hello\nhttps://zeke.so", files: [] });
    expect(
      controller.consumeForChannel({ accountId: "acc-1", workspaceId: "ws-1", channelId: "ch-1" }),
    ).toBeNull();

    // Until the native layer reports empty, a stale re-delivery of the same payload is ignored.
    await controller.receive(
      { text: "Hello", webUrl: "https://zeke.so", title: "Zeke", files: null },
      clearNative,
    );
    expect(controller.getSnapshot().incoming).toBeNull();

    // Once the native layer clears, sharing the same link a second time works cleanly.
    controller.noteNativeCleared();
    await controller.receive(
      { text: "Hello", webUrl: "https://zeke.so", title: "Zeke", files: null },
      clearNative,
    );
    expect(controller.getSnapshot().incoming?.id).toBe(2);
  });

  it("cleans up stale copied files when canceled mid-preparation or when switching workspace", async () => {
    const deferred = Promise.withResolvers<PreparedShareFiles>();
    const { platform, cleaned } = makePlatform(() => deferred.promise);
    const controller = createShareController(platform);
    const clearNative = vi.fn<() => void>();

    const receivePromise = controller.receive(
      {
        text: null,
        webUrl: null,
        title: null,
        files: [
          {
            path: "file:///tmp/photo.jpg",
            fileName: "photo.jpg",
            mimeType: "image/jpeg",
            size: 1234,
            width: 800,
            height: 600,
          },
        ],
      },
      clearNative,
    );
    expect(controller.getSnapshot().incoming?.preparing).toBe(true);
    // Cannot deliver while still copying files.
    expect(
      controller.deliverToChannel({ accountId: "acc-1", workspaceId: "ws-1", channelId: "ch-1" }),
    ).toBe(false);

    controller.cancel();
    expect(clearNative).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().incoming).toBeNull();

    // When the stale prepare finishes later, its copies are immediately cleaned up.
    deferred.resolve({
      files: [sampleFile()],
      copiedUris: ["file:///cache/ShareIntent/b1/01-photo.jpg"],
    });
    await receivePromise;
    expect(controller.getSnapshot().incoming).toBeNull();
    expect(
      cleaned.some((entry) => entry.uris.includes("file:///cache/ShareIntent/b1/01-photo.jpg")),
    ).toBe(true);
  });

  it("keeps a share across initial sign-in, wipes it on explicit sign-out, and wipes handoffs on workspace switch", async () => {
    const file = sampleFile();
    const { platform, cleaned } = makePlatform(async () => ({
      files: [file],
      copiedUris: [file.uri],
    }));
    const controller = createShareController(platform);
    const clearNative = vi.fn<() => void>();

    // User was signed out when they tapped Share.
    controller.syncContext(null, null);
    await controller.receive(
      {
        text: "Link",
        webUrl: null,
        title: null,
        files: [
          {
            path: file.uri,
            fileName: file.name,
            mimeType: file.mimeType,
            size: file.size,
            width: file.width,
            height: file.height,
          },
        ],
      },
      clearNative,
    );
    // Signing in keeps the waiting share intact.
    controller.syncContext("acc-1", "ws-1");
    expect(controller.getSnapshot().incoming?.text).toBe("Link");

    // Delivering creates a handoff; switching workspace discards it and deletes copies.
    expect(
      controller.deliverToChannel({ accountId: "acc-1", workspaceId: "ws-1", channelId: "ch-1" }),
    ).toBe(true);
    controller.syncContext("acc-1", "ws-2");
    expect(controller.getSnapshot().handoff).toBeNull();
    expect(cleaned.some((entry) => entry.uris.includes(file.uri))).toBe(true);

    // Explicit sign-out (acc-1 -> null) wipes an incoming share too.
    await controller.receive(
      { text: "Private note", webUrl: null, title: null, files: null },
      clearNative,
    );
    expect(controller.getSnapshot().incoming?.text).toBe("Private note");
    controller.syncContext(null, null);
    expect(controller.getSnapshot().incoming).toBeNull();
  });

  it("discards a handoff cleanly when the target channel is read-only", async () => {
    const file = sampleFile();
    const { platform, cleaned } = makePlatform(async () => ({
      files: [file],
      copiedUris: [file.uri],
    }));
    const controller = createShareController(platform);

    await controller.receive(
      {
        text: null,
        webUrl: null,
        title: null,
        files: [
          {
            path: file.uri,
            fileName: file.name,
            mimeType: file.mimeType,
            size: file.size,
            width: file.width,
            height: file.height,
          },
        ],
      },
      () => undefined,
    );
    controller.deliverToChannel({ accountId: "acc-1", workspaceId: "ws-1", channelId: "ch-1" });
    expect(
      controller.discardForChannel({ accountId: "acc-1", workspaceId: "ws-1", channelId: "ch-1" }),
    ).toBe(true);
    expect(controller.getSnapshot().handoff).toBeNull();
    expect(cleaned.some((entry) => entry.uris.includes(file.uri))).toBe(true);
  });

  it("keeps file protection across workspace switches until the target channel consumes the handoff", async () => {
    const file = sampleFile();
    const { platform, released } = makePlatform(async () => ({
      files: [file],
      copiedUris: [file.uri],
    }));
    const controller = createShareController(platform);

    controller.syncContext("acc-1", "ws-1");
    await controller.receive(
      {
        text: null,
        webUrl: null,
        title: null,
        files: [
          {
            path: file.uri,
            fileName: file.name,
            mimeType: file.mimeType,
            size: file.size,
            width: file.width,
            height: file.height,
          },
        ],
      },
      () => undefined,
    );

    // Switching workspace on `/share` does not release or delete the pending files.
    controller.syncContext("acc-1", "ws-2");
    expect(released).toHaveLength(0);
    expect(controller.getSnapshot().incoming?.files).toEqual([file]);

    // Once delivered and consumed by the target channel, protection transfers to the uploader.
    controller.deliverToChannel({ accountId: "acc-1", workspaceId: "ws-2", channelId: "ch-9" });
    expect(released).toHaveLength(0);
    const consumed = controller.consumeForChannel({
      accountId: "acc-1",
      workspaceId: "ws-2",
      channelId: "ch-9",
    });
    expect(consumed?.files).toEqual([file]);
    expect(released).toEqual([[file.uri]]);
  });
});
