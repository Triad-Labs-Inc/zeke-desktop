import { describe, expect, it } from "vitest";
import { Option, Schema } from "effect";
import { CreateDocCommentRequest, DocComment } from "../src/DocComments.ts";
import { docImageMaxBytes } from "../src/docImageRules.ts";
import {
  DocImageUploaded,
  DocLinkPreviewList,
  DocLinkPreviewResolved,
  ResolveDocLinkPreviewRequest,
} from "../src/DocMedia.ts";

/** Whether `schema` refuses `input`. */
const refuses = <T, E>(schema: Schema.Codec<T, E>, input: unknown) =>
  Option.isNone(Schema.decodeUnknownOption(schema)(input));

const docId = "20000000-0000-4000-8000-000000000001";
const imageId = "30000000-0000-4000-8000-000000000001";

describe("doc image contracts", () => {
  const decode = Schema.decodeUnknownSync(DocImageUploaded);
  const uploaded = {
    _tag: "DocImageUploaded",
    image: {
      _tag: "DocImage",
      id: imageId,
      docId,
      contentType: "image/png",
      size: 1024,
      width: 640,
      height: 480,
    },
    formatVersion: 2,
  };

  it("read an upload's answer", () => {
    expect(decode(uploaded)).toEqual(uploaded);
  });

  it("refuse a kind, size or side a doc does not take", () => {
    for (const image of [
      { ...uploaded.image, contentType: "image/svg+xml" },
      { ...uploaded.image, size: docImageMaxBytes + 1 },
      { ...uploaded.image, size: 0 },
      { ...uploaded.image, width: 0 },
      { ...uploaded.image, id: "not-a-uuid" },
    ]) {
      expect(refuses(DocImageUploaded, { ...uploaded, image })).toBe(true);
    }
  });
});

describe("doc link preview contracts", () => {
  it("take a link and answer the page, its state and the doc's format", () => {
    expect(
      Schema.decodeUnknownSync(ResolveDocLinkPreviewRequest)({ url: "https://example.com/" }),
    ).toEqual({ url: "https://example.com/" });
    expect(refuses(ResolveDocLinkPreviewRequest, { url: "" })).toBe(true);
    expect(refuses(ResolveDocLinkPreviewRequest, { url: "a".repeat(2001) })).toBe(true);
    const resolved = {
      _tag: "DocLinkPreviewResolved",
      preview: {
        pageId: imageId,
        url: "https://example.com/",
        state: "none",
        hasImage: false,
        hasIcon: false,
      },
      formatVersion: 2,
    };
    expect(Schema.decodeUnknownSync(DocLinkPreviewResolved)(resolved)).toEqual(resolved);
    expect(
      refuses(DocLinkPreviewResolved, {
        ...resolved,
        preview: { ...resolved.preview, state: "lost" },
      }),
    ).toBe(true);
  });

  it("answer a doc's listed pages, none included", () => {
    const decode = Schema.decodeUnknownSync(DocLinkPreviewList);
    const listed = {
      _tag: "DocLinkPreviewList",
      previews: [
        {
          pageId: imageId,
          url: "https://example.com/",
          state: "ready",
          title: "Example",
          hasImage: true,
          hasIcon: false,
          imageWidth: 1200,
          imageHeight: 630,
        },
      ],
    };
    expect(decode(listed)).toEqual(listed);
    expect(decode({ _tag: "DocLinkPreviewList", previews: [] })).toEqual({
      _tag: "DocLinkPreviewList",
      previews: [],
    });
    expect(
      refuses(DocLinkPreviewList, {
        ...listed,
        previews: [{ ...listed.previews[0], pageId: "not-a-uuid" }],
      }),
    ).toBe(true);
  });
});

describe("doc comment targets on the wire", () => {
  const decodeRequest = Schema.decodeUnknownSync(CreateDocCommentRequest);
  const anchor = { start: "AAEC", end: "AAED" };

  it("take a block id or an anchor, never both", () => {
    expect(decodeRequest({ body: "Crop this", quote: "", targetBlockId: "block-1" })).toEqual({
      body: "Crop this",
      quote: "",
      targetBlockId: "block-1",
    });
    expect(decodeRequest({ body: "Hm", quote: "x", anchor, targetBlockId: null })).toEqual({
      body: "Hm",
      quote: "x",
      anchor,
      targetBlockId: null,
    });
    expect(
      refuses(CreateDocCommentRequest, {
        body: "Hm",
        quote: "x",
        anchor,
        targetBlockId: "block-1",
      }),
    ).toBe(true);
    expect(
      refuses(CreateDocCommentRequest, { body: "Hm", quote: "", targetBlockId: "unassigned:1" }),
    ).toBe(true);
  });

  it("read a comment from a server from before block comments, and one with a block", () => {
    const comment = {
      _tag: "DocComment",
      id: imageId,
      docId,
      authorId: "u1",
      authorName: "Ada",
      authorImage: null,
      quote: "",
      body: "Nice",
      mentionedUserIds: [],
      resolvedAt: null,
      resolvedByUserId: null,
      resolvedByName: null,
      createdAt: "2026-12-01T10:00:00.000Z",
      replies: [],
    };
    const decode = Schema.decodeUnknownSync(DocComment);
    expect(decode(comment).targetBlockId).toBeUndefined();
    expect(decode({ ...comment, targetBlockId: "block-1" }).targetBlockId).toBe("block-1");
    expect(decode({ ...comment, targetBlockId: null }).targetBlockId).toBeNull();
  });
});
