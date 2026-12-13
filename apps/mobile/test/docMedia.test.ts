import { docImageMaxBytes } from "@zeke/shared/docImageRules";
import { linkPreviewPictureMaxBytes } from "@zeke/shared/linkPreviewPictures";
import { describe, expect, it } from "vitest";
import { base64ToBytes } from "../src/lib/base64.ts";
import {
  createBoundedMemory,
  dataUrlBase64Of,
  dataUrlKindOf,
  docImageAltOf,
  docImageCaptionOf,
  docImagePickPlan,
  docImageQuoteOf,
  docImageSheetOf,
  docImageSizeLine,
  docImageWidthPresets,
  imageDataUrlOf,
  type DocImageInfo,
} from "../src/lib/docMediaModel.ts";
import type { WorkspaceBinding } from "../src/state/workspaceController.ts";
import { createDocMedia } from "../src/state/docMedia.ts";
import {
  fakeDocImageFiles,
  fakeDocMediaApi,
  imageId,
  otherImageId,
  pageId,
  pngBytes,
  previewOf,
} from "./docMediaFakes.ts";
import { acmeWorkspace, settle } from "./fakes.ts";

const docId = "2f6c1d5e-8a3b-4c7d-9e0f-1a2b3c4d5e6f";
const binding: WorkspaceBinding = {
  accountId: "ada",
  workspaceId: acmeWorkspace.id,
  token: "session-secret",
};

const setup = () => {
  const api = fakeDocMediaApi();
  const files = fakeDocImageFiles();
  const ended: Array<string> = [];
  let bound: WorkspaceBinding | null = binding;
  const media = createDocMedia({
    api: api.api,
    files: files.files,
    binding: () => bound,
    onSessionEnded: (accountId) => ended.push(accountId),
  });
  return {
    media,
    api,
    files,
    ended,
    bind: (next: WorkspaceBinding | null) => {
      bound = next;
    },
  };
};

/** A promise the test resolves when it chooses. */
const noop = () => undefined;

const later = <A>() => {
  let resolve: (value: A) => void = noop;
  const promise = new Promise<A>((give) => {
    resolve = give;
  });
  return { promise, resolve };
};

describe("a doc's images", () => {
  it("checks an image before it leaves the phone, and keeps a stored one's data: address", async () => {
    const context = setup();
    const refused = await context.media.uploadImage(docId, new Uint8Array(Uint8Array.of(1, 2, 3)));
    expect(refused).toEqual({
      ok: false,
      problem: "Only PNG, JPEG, GIF and WebP images can go in a doc.",
    });
    expect(await context.media.uploadImage(docId, new Uint8Array(0))).toEqual({
      ok: false,
      problem: "This file is empty.",
    });
    expect(context.api.calls).toEqual([]);

    const uploaded = await context.media.uploadImage(docId, pngBytes());
    expect(uploaded).toEqual({ ok: true, value: { id: imageId, width: 64, height: 48 } });
    expect(context.api.calls).toEqual([
      ["upload", "session-secret", acmeWorkspace.id, docId, pngBytes().length],
    ]);
    // The page draws it from the bytes already here: nothing is read back.
    expect(await context.media.imageDataUrl(docId, imageId)).toBe(imageDataUrlOf(pngBytes()));
    expect(context.api.calls).toHaveLength(1);
  });

  it("says a full storage pool or a refused role calmly", async () => {
    const context = setup();
    context.api.answers.upload = () =>
      Promise.resolve({
        ok: false,
        error: { kind: "refused", tag: "StoragePoolFull", status: 409 },
      });
    expect(await context.media.uploadImage(docId, pngBytes())).toEqual({
      ok: false,
      problem: "This workspace's file storage is full.",
    });
    context.api.answers.upload = () =>
      Promise.resolve({
        ok: false,
        error: { kind: "refused", tag: "DocActionNotAllowed", status: 403 },
      });
    expect(await context.media.uploadImage(docId, pngBytes())).toEqual({
      ok: false,
      problem: "You can't add images to this doc.",
    });
    context.api.answers.upload = () =>
      Promise.resolve({ ok: false, error: { kind: "unauthorized" } });
    await context.media.uploadImage(docId, pngBytes());
    expect(context.ended).toEqual(["ada"]);
  });

  it("reads an image once however often the page asks, and only as one of the four kinds", async () => {
    const context = setup();
    const answer = later<Awaited<ReturnType<typeof context.api.answers.image>>>();
    context.api.answers.image = () => answer.promise;
    const first = context.media.imageDataUrl(docId, imageId);
    const second = context.media.imageDataUrl(docId, imageId);
    answer.resolve({ ok: true, value: pngBytes() });
    expect(await first).toBe(imageDataUrlOf(pngBytes()));
    expect(await second).toBe(await first);
    expect(context.api.calls).toEqual([
      ["image", "session-secret", acmeWorkspace.id, docId, imageId, docImageMaxBytes],
    ]);
    // Bytes that are not an image never become a data: address, and are asked for again.
    context.api.answers.image = () =>
      Promise.resolve({ ok: true, value: new TextEncoder().encode("<svg onload=alert(1)>") });
    expect(await context.media.imageDataUrl(docId, otherImageId)).toBeNull();
    context.api.answers.image = () =>
      Promise.resolve({ ok: false, error: { kind: "offline", reason: "network" } });
    expect(await context.media.imageDataUrl(docId, otherImageId)).toBeNull();
    expect(context.api.calls.filter((call) => call[4] === otherImageId)).toHaveLength(2);
  });

  it("writes a file of an image once, and recreates it if iOS purges the cached file", async () => {
    const context = setup();
    const uri = await context.media.imageFile(docId, imageId);
    expect(uri).toBe(`file:///cache/zeke-doc-images/${docId}-${imageId}.png`);
    expect(context.files.written.get(`${docId}-${imageId}.png`)).toEqual(pngBytes());
    expect(await context.media.imageFile(docId, imageId)).toBe(uri);
    expect(context.api.calls.filter((call) => call[0] === "image")).toHaveLength(1);
    // Simulate iOS removing the cached file while the session is open.
    context.files.written.delete(`${docId}-${imageId}.png`);
    expect(await context.media.imageFile(docId, imageId)).toBe(uri);
    expect(context.files.written.get(`${docId}-${imageId}.png`)).toEqual(pngBytes());
  });

  it("forgets every image and file, and drops answers still out, when cleared", async () => {
    const context = setup();
    await context.media.imageDataUrl(docId, imageId);
    const answer = later<Awaited<ReturnType<typeof context.api.answers.image>>>();
    context.api.answers.image = () => answer.promise;
    const late = context.media.imageDataUrl(docId, otherImageId);
    context.media.clear();
    expect(context.files.wipes()).toBe(1);
    expect(context.media.cachedImage(docId, imageId)).toBeNull();
    answer.resolve({ ok: true, value: pngBytes() });
    expect(await late).toBeNull();
    expect(context.media.cachedImage(docId, otherImageId)).toBeNull();
  });

  it("asks nothing signed out, and keeps nothing an answer from another workspace brings", async () => {
    const context = setup();
    context.bind(null);
    expect(await context.media.imageDataUrl(docId, imageId)).toBeNull();
    expect(await context.media.readLinkPreview(docId, "https://kestrel.example")).toBeNull();
    expect(context.api.calls).toEqual([]);
    context.bind(binding);
    const answer = later<Awaited<ReturnType<typeof context.api.answers.image>>>();
    context.api.answers.image = () => answer.promise;
    const late = context.media.imageDataUrl(docId, imageId);
    context.bind({ ...binding, workspaceId: "globex" });
    answer.resolve({ ok: true, value: pngBytes() });
    expect(await late).toBeNull();
  });
});

describe("a doc's link previews", () => {
  const url = "https://kestrel.example/fleet";

  it("reads the doc's list once, for any role, and answers from it", async () => {
    const context = setup();
    context.api.answers.previews = () =>
      Promise.resolve({
        ok: true,
        value: { _tag: "DocLinkPreviewList", previews: [previewOf(url)] },
      });
    expect(await context.media.readLinkPreview(docId, url)).toEqual(previewOf(url));
    expect(context.media.cachedLinkPreview(docId, url)).toEqual(previewOf(url));
    expect(await context.media.readLinkPreview(docId, url)).toEqual(previewOf(url));
    expect(context.api.calls).toEqual([["previews", "session-secret", acmeWorkspace.id, docId]]);
    // A link the list does not have is asked about once more, then answered as none.
    expect(await context.media.readLinkPreview(docId, "https://fernhill.example")).toBeNull();
    expect(await context.media.readLinkPreview(docId, "https://fernhill.example")).toBeNull();
    expect(context.api.calls).toHaveLength(2);
    // Reopening the doc after Show link previews is turned off drops the saved cards.
    context.media.invalidateLinkPreviews(docId);
    context.api.answers.previews = () =>
      Promise.resolve({ ok: true, value: { _tag: "DocLinkPreviewList", previews: [] } });
    expect(await context.media.readLinkPreview(docId, url)).toBeNull();
    expect(context.media.cachedLinkPreview(docId, url)).toBeUndefined();
  });

  it("asks again for a page still loading, and says loading when the list cannot be read", async () => {
    const context = setup();
    context.api.answers.previews = () =>
      Promise.resolve({
        ok: true,
        value: { _tag: "DocLinkPreviewList", previews: [previewOf(url, { state: "loading" })] },
      });
    expect((await context.media.readLinkPreview(docId, url))?.state).toBe("loading");
    expect((await context.media.readLinkPreview(docId, url))?.state).toBe("loading");
    expect(context.api.calls).toHaveLength(2);
    context.api.answers.previews = () =>
      Promise.resolve({ ok: false, error: { kind: "offline", reason: "network" } });
    expect(await context.media.readLinkPreview(docId, "https://fernhill.example")).toEqual({
      pageId: "",
      url: "https://fernhill.example",
      state: "loading",
      hasImage: false,
      hasIcon: false,
    });
  });

  it("resolves an editor's pasted link and keeps it on the doc's list", async () => {
    const context = setup();
    expect(await context.media.resolveLinkPreview(docId, url)).toEqual(previewOf(url));
    expect(context.media.cachedLinkPreview(docId, url)).toEqual(previewOf(url));
    context.api.answers.resolve = () =>
      Promise.resolve({
        ok: false,
        error: { kind: "refused", tag: "DocLinkPreviewNotFound", status: 404 },
      });
    expect(await context.media.resolveLinkPreview(docId, "https://fernhill.example")).toBeNull();
  });

  it("reads a preview's picture once as a data: address, keeping none for a lasting refusal", async () => {
    const context = setup();
    const picture = await context.media.linkPreviewPicture(docId, pageId, "icon");
    expect(picture).toBe(imageDataUrlOf(pngBytes(8, 8)));
    expect(await context.media.linkPreviewPicture(docId, pageId, "icon")).toBe(picture);
    expect(context.api.calls).toEqual([
      [
        "picture",
        "session-secret",
        acmeWorkspace.id,
        docId,
        pageId,
        "icon",
        linkPreviewPictureMaxBytes("icon"),
      ],
    ]);
    // An image larger than the page may draw (over 4 megapixels) is none.
    context.api.answers.picture = () => Promise.resolve({ ok: true, value: pngBytes(4096, 4096) });
    expect(await context.media.linkPreviewPicture(docId, pageId, "image")).toBeNull();
    context.api.answers.picture = () =>
      Promise.resolve({
        ok: false,
        error: { kind: "refused", tag: "DocLinkPreviewNotFound", status: 404 },
      });
    const otherPage = "d0ffee00-1234-4abc-9def-0123456789ab";
    expect(await context.media.linkPreviewPicture(docId, otherPage, "image")).toBeNull();
    expect(await context.media.linkPreviewPicture(docId, otherPage, "image")).toBeNull();
    await settle();
    expect(context.api.calls.filter((call) => call[4] === otherPage)).toHaveLength(1);
  });
});

describe("the doc media model", () => {
  it("makes a data: address only of the four kinds, its type read from the bytes", () => {
    const dataUrl = imageDataUrlOf(pngBytes());
    expect(dataUrl?.startsWith("data:image/png;base64,")).toBe(true);
    expect(dataUrlKindOf(dataUrl ?? "")).toBe("png");
    expect(base64ToBytes(dataUrlBase64Of(dataUrl ?? ""))).toEqual(pngBytes());
    expect(imageDataUrlOf(new TextEncoder().encode("<svg/>"))).toBeNull();
    expect(dataUrlKindOf("data:image/svg+xml;base64,AAAA")).toBeNull();
  });

  it("keeps at most so many values and so much in all, the least recently used going first", () => {
    const memory = createBoundedMemory<string>({
      maxEntries: 2,
      maxSize: 10,
      sizeOf: (value) => value.length,
    });
    memory.set("a", "aaaa");
    memory.set("b", "bbbb");
    memory.get("a");
    memory.set("c", "cc");
    expect([memory.has("a"), memory.has("b"), memory.has("c")]).toEqual([true, false, true]);
    memory.set("d", "dddddddd");
    expect(memory.size()).toBeLessThanOrEqual(10);
    expect(memory.has("d")).toBe(true);
    memory.set("huge", "x".repeat(11));
    expect(memory.has("huge")).toBe(false);
    memory.clear();
    expect(memory.count()).toBe(0);
  });

  it("converts a picked photo the server would refuse once, then says why", () => {
    expect(docImagePickPlan(null, false)).toEqual({ kind: "upload" });
    expect(docImagePickPlan("not-an-image", false)).toEqual({ kind: "convert" });
    expect(docImagePickPlan("too-many-pixels", false)).toEqual({ kind: "convert" });
    expect(docImagePickPlan("too-big", false)).toEqual({ kind: "convert" });
    expect(docImagePickPlan("too-big", true)).toEqual({
      kind: "refuse",
      problem: "This image is over 25 MB.",
    });
    expect(docImagePickPlan("empty", false)).toEqual({
      kind: "refuse",
      problem: "This file is empty.",
    });
  });
});

describe("the image sheet (Paper I4)", () => {
  const image: DocImageInfo = {
    blockId: "img-1",
    imageId,
    width: 1200,
    height: 800,
    widthPercent: 60,
    align: "center",
    caption: "Bay 4 van",
    alt: "A white van",
    openCommentCount: 2,
  };

  it("gives an editor every tile, row and Delete", () => {
    expect(docImageSheetOf(image, { mode: "edit", showComments: true })).toEqual({
      title: "Bay 4 van",
      dimensions: "1200 × 800",
      commentsLine: "2 open comments",
      tiles: ["fullscreen", "comment", "share", "replace"],
      rows: ["caption", "size", "alt"],
      canDelete: true,
    });
  });

  it("gives a commenter Fullscreen, Comment and Share, and nothing that edits", () => {
    expect(docImageSheetOf(image, { mode: "comment", showComments: true })).toMatchObject({
      commentsLine: "2 open comments",
      tiles: ["fullscreen", "comment", "share"],
      rows: [],
      canDelete: false,
    });
  });

  it("never gives a viewer a comment, a count, or anything that edits", () => {
    for (const showComments of [false, true]) {
      expect(docImageSheetOf(image, { mode: "view", showComments })).toMatchObject({
        commentsLine: null,
        tiles: ["fullscreen", "share"],
        rows: [],
        canDelete: false,
      });
    }
    // An editor of a doc whose comments are off sees no comment either.
    expect(docImageSheetOf(image, { mode: "edit", showComments: false })).toMatchObject({
      commentsLine: null,
      tiles: ["fullscreen", "share", "replace"],
    });
  });

  it("names an image without a caption, and one with no size, plainly", () => {
    const plain = { ...image, caption: "  ", width: null, openCommentCount: 1 };
    expect(docImageSheetOf(plain, { mode: "comment", showComments: true })).toMatchObject({
      title: "Image",
      dimensions: "",
      commentsLine: "1 open comment",
    });
  });

  it("offers width presets and a reset, and says the size and alignment", () => {
    expect(docImageWidthPresets.map((preset) => preset.widthPercent)).toEqual([
      40,
      60,
      80,
      100,
      null,
    ]);
    expect(docImageSizeLine(image)).toBe("60% · Center");
    expect(docImageSizeLine({ widthPercent: null, align: "left" })).toBe("Natural · Left");
  });

  it("stores a caption and alt text trimmed, refusing ones too long", () => {
    expect(docImageCaptionOf("  Bay 4  ")).toEqual({ ok: true, value: "Bay 4" });
    expect(docImageCaptionOf("x".repeat(1001)).ok).toBe(false);
    expect(docImageAltOf(" A van ")).toEqual({ ok: true, value: "A van" });
    expect(docImageAltOf("x".repeat(501))).toEqual({
      ok: false,
      problem: "Alt text can be up to 500 characters.",
    });
  });

  it("quotes an image's caption, else its alt text, cut to what a quote holds", () => {
    expect(docImageQuoteOf(image)).toBe("Bay 4 van");
    expect(docImageQuoteOf({ caption: "", alt: "A white van" })).toBe("A white van");
    expect(docImageQuoteOf({ caption: "", alt: "" })).toBe("");
    expect(Array.from(docImageQuoteOf({ caption: "é".repeat(900), alt: "" }))).toHaveLength(500);
  });
});
