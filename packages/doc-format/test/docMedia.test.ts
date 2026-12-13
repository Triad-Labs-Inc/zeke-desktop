import { prosemirrorToYXmlFragment } from "@tiptap/y-tiptap";
import { docImageWidthClasses } from "@zeke/shared/docImageRules";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  blockIdNodeTypes,
  buildDocSchema,
  collectDocImageIdsFromYjsUpdate,
  collectDocLinkPreviewUrlsFromYjsUpdate,
  commentMarkAttrKey,
  decodeYDocFromUpdate,
  docYjsFragmentName,
  extractDocBlocks,
  type PublicDocMedia,
  readProseMirrorDocFromYDoc,
  renderPublicDocHtml,
  renderPublicDocHtmlFromBlocks,
  renderPublicDocHtmlFromUpdate,
  rewriteDocImageIdsInYjsUpdate,
  stripCommentMarksFromYjsUpdate,
} from "../src/index.ts";

const schema = buildDocSchema();

const imageA = "0b9d3c7e-6a43-4f6e-9a55-1f0c6f2f0a01";
const imageB = "0b9d3c7e-6a43-4f6e-9a55-1f0c6f2f0a02";
const copyA = "7f1e2d3c-4b5a-4c6d-8e7f-90a1b2c3d4e5";

const text = (value: string, marks?: unknown[]) =>
  marks ? { type: "text", text: value, marks } : { type: "text", text: value };

const image = (attrs: Record<string, unknown>) => ({ type: "docImage", attrs });

const preview = (url: string, blockId = "b-preview") => ({
  type: "docLinkPreview",
  attrs: { url, blockId },
});

const docOf = (...content: unknown[]) => schema.nodeFromJSON({ type: "doc", content });

/** A doc's whole Yjs state, written as the editor writes it. */
const stateOf = (...content: unknown[]) => {
  const ydoc = new Y.Doc();
  prosemirrorToYXmlFragment(docOf(...content), ydoc.getXmlFragment(docYjsFragmentName));
  const update = Y.encodeStateAsUpdate(ydoc);
  ydoc.destroy();
  return update;
};

/** The doc a whole state holds, read as the server reads it. */
const readBack = (update: Uint8Array) => {
  const ydoc = decodeYDocFromUpdate(update);
  try {
    return readProseMirrorDocFromYDoc(ydoc);
  } finally {
    ydoc.destroy();
  }
};

const media: PublicDocMedia = {
  imageUrl: (imageId) => (imageId === imageA ? `/p/token/images/${imageId}` : null),
  linkPreviewOf: (url) =>
    url === "https://news.example.com/story"
      ? {
          url,
          siteName: "News",
          title: "A <b> story",
          description: "Two lines",
          imageUrl: "/p/token/link-previews/page-1/image",
          iconUrl: "/p/token/link-previews/page-1/icon",
          imageWidth: 1200,
          imageHeight: 630,
        }
      : undefined,
};

describe("media blocks", () => {
  it("are block atoms that carry a block id and nothing but ids and how they are drawn", () => {
    for (const name of ["docImage", "docLinkPreview"] as const) {
      const type = schema.nodes[name];
      expect(type?.isBlock).toBe(true);
      expect(type?.isAtom).toBe(true);
      expect(type?.spec.draggable).toBe(true);
      expect(type?.spec.selectable).toBe(true);
      expect(blockIdNodeTypes).toContain(name);
    }
    expect(Object.keys(schema.nodes["docImage"]?.spec.attrs ?? {}).toSorted()).toEqual(
      [
        "align",
        "alt",
        "blockId",
        "caption",
        "height",
        "imageId",
        "width",
        "widthPercent",
      ].toSorted(),
    );
    expect(Object.keys(schema.nodes["docLinkPreview"]?.spec.attrs ?? {}).toSorted()).toEqual([
      "blockId",
      "url",
    ]);
    const plain = schema.nodes["docImage"]?.create({ imageId: imageA });
    expect(plain?.attrs).toMatchObject({
      imageId: imageA,
      widthPercent: null,
      align: "center",
      caption: "",
      alt: "",
    });
  });

  it("keep their attributes through a Yjs update", () => {
    const update = stateOf(
      image({
        imageId: imageA,
        width: 640,
        height: 480,
        widthPercent: 55,
        align: "right",
        caption: "The team",
        alt: "Five people",
        blockId: "b-image",
      }),
      preview("https://news.example.com/story"),
    );
    const read = readBack(update);
    expect(read.child(0).toJSON()).toEqual({
      type: "docImage",
      attrs: {
        imageId: imageA,
        width: 640,
        height: 480,
        widthPercent: 55,
        align: "right",
        caption: "The team",
        alt: "Five people",
        blockId: "b-image",
      },
    });
    expect(read.child(1).toJSON()).toEqual({
      type: "docLinkPreview",
      attrs: { url: "https://news.example.com/story", blockId: "b-preview" },
    });
  });

  it("are rows of the readable copy, found by caption and alternative text or by address", () => {
    const blocks = extractDocBlocks(
      docOf(
        { type: "paragraph", attrs: { blockId: "b-p" }, content: [text("Intro")] },
        image({ imageId: imageA, caption: "  The team ", alt: "Five people", blockId: "b-1" }),
        image({ imageId: imageB, caption: "Same", alt: "Same", blockId: "b-2" }),
        image({ imageId: imageB, blockId: "b-3" }),
        preview("https://news.example.com/story", "b-4"),
      ),
    );
    expect(blocks).toEqual([
      { blockId: "b-p", kind: "paragraph", position: 0, text: "Intro" },
      { blockId: "b-1", kind: "image", position: 1, text: "The team\nFive people" },
      { blockId: "b-2", kind: "image", position: 2, text: "Same" },
      { blockId: "b-3", kind: "image", position: 3, text: "" },
      { blockId: "b-4", kind: "linkPreview", position: 4, text: "https://news.example.com/story" },
    ]);
  });
});

/** Images and previews at the top and inside a quote, some named twice. */
const nested = () =>
  stateOf(
    image({ imageId: imageA, blockId: "b-1" }),
    preview("https://news.example.com/story", "b-2"),
    {
      type: "blockquote",
      content: [
        image({ imageId: imageB, blockId: "b-3" }),
        image({ imageId: imageA, blockId: "b-4" }),
      ],
    },
    preview("https://news.example.com/story", "b-5"),
    preview("https://other.example.com/", "b-6"),
  );

describe("media in a doc's Yjs state", () => {
  it("lists image ids and preview addresses once each, in document order", () => {
    const update = nested();
    expect(collectDocImageIdsFromYjsUpdate(update)).toEqual([imageA, imageB]);
    expect(collectDocLinkPreviewUrlsFromYjsUpdate(update)).toEqual([
      "https://news.example.com/story",
      "https://other.example.com/",
    ]);
    expect(collectDocImageIdsFromYjsUpdate(stateOf())).toEqual([]);
  });

  it("rewrites image ids for a copy, and drops the id of an image the copy lacks", () => {
    const source = nested();
    const before = source.slice();
    const rewritten = rewriteDocImageIdsInYjsUpdate(source, new Map([[imageA, copyA]]));
    expect(source).toEqual(before);
    expect(collectDocImageIdsFromYjsUpdate(rewritten)).toEqual([copyA]);
    const read = readBack(rewritten);
    expect(read.child(0).attrs["imageId"]).toBe(copyA);
    expect(read.child(0).attrs["blockId"]).toBe("b-1");
    const quote = read.child(2);
    expect(quote.child(0).attrs["imageId"]).toBeNull();
    expect(quote.child(0).attrs["blockId"]).toBe("b-3");
    expect(quote.child(1).attrs["imageId"]).toBe(copyA);
    expect(collectDocLinkPreviewUrlsFromYjsUpdate(rewritten)).toEqual(
      collectDocLinkPreviewUrlsFromYjsUpdate(source),
    );
  });

  it("copies with comment marks stripped and image ids rewritten, every word kept", () => {
    const ydoc = new Y.Doc();
    prosemirrorToYXmlFragment(
      docOf(
        { type: "paragraph", attrs: { blockId: "b-p" }, content: [text("Launch plan")] },
        image({ imageId: imageA, caption: "Board", blockId: "b-i" }),
      ),
      ydoc.getXmlFragment(docYjsFragmentName),
    );
    const paragraph = ydoc.getXmlFragment(docYjsFragmentName).get(0);
    const words = paragraph instanceof Y.XmlElement ? paragraph.get(0) : undefined;
    if (!(words instanceof Y.XmlText)) {
      throw new Error("The paragraph lost its text.");
    }
    words.format(0, 6, { [commentMarkAttrKey("c-1")]: { commentId: "c-1" } });
    const copied = rewriteDocImageIdsInYjsUpdate(
      stripCommentMarksFromYjsUpdate(Y.encodeStateAsUpdate(ydoc)),
      new Map([[imageA, copyA]]),
    );
    ydoc.destroy();
    const html = renderPublicDocHtmlFromUpdate(copied, {
      imageUrl: (imageId) => `/images/${imageId}`,
    });
    expect(html).toBe(
      `<p>Launch plan</p><figure class="doc-image doc-image-align-center"><img src="/images/${copyA}" alt="" loading="lazy" decoding="async"><figcaption class="doc-image-caption">Board</figcaption></figure>`,
    );
  });
});

describe("media on the public page", () => {
  it("draws an image from its id only, sized and placed by classes, never inline styles", () => {
    const html = renderPublicDocHtml(
      docOf(
        image({
          imageId: imageA,
          width: 640,
          height: 480,
          widthPercent: 57,
          align: "left",
          caption: `A "quote" <b>`,
          alt: `Alt & <i>`,
          blockId: "b-1",
        }),
      ),
      media,
    );
    expect(html).toBe(
      `<figure class="doc-image doc-image-align-left doc-image-w-55"><img src="/p/token/images/${imageA}" width="640" height="480" alt="Alt &amp; &lt;i&gt;" loading="lazy" decoding="async"><figcaption class="doc-image-caption">A &quot;quote&quot; &lt;b&gt;</figcaption></figure>`,
    );
    expect(html).not.toContain("style=");
    expect(html).not.toContain("b-1");
    expect(docImageWidthClasses).toContain("doc-image-w-55");
  });

  it("draws a full-width-at-most image with no width class, and nothing for an image it may not show", () => {
    expect(renderPublicDocHtml(docOf(image({ imageId: imageA })), media)).toBe(
      `<figure class="doc-image doc-image-align-center"><img src="/p/token/images/${imageA}" alt="" loading="lazy" decoding="async"></figure>`,
    );
    // Another doc's image, an id that is not one, or no media at all.
    expect(renderPublicDocHtml(docOf(image({ imageId: imageB })), media)).toBe("");
    expect(
      renderPublicDocHtml(docOf(image({ imageId: "javascript:alert(1)", caption: "Kept" })), media),
    ).toBe(
      `<figure class="doc-image doc-image-align-center"><figcaption class="doc-image-caption">Kept</figcaption></figure>`,
    );
    expect(renderPublicDocHtml(docOf(image({ imageId: imageA })))).toBe("");
  });

  it("draws a cached preview as a quiet card with no dismiss button", () => {
    const html = renderPublicDocHtml(docOf(preview("https://news.example.com/story")), media);
    expect(html).toBe(
      `<a class="doc-link-preview" href="https://news.example.com/story" rel="noopener noreferrer nofollow" target="_blank">` +
        `<span class="doc-link-preview-text"><span class="doc-link-preview-site">` +
        `<img class="doc-link-preview-icon" src="/p/token/link-previews/page-1/icon" width="16" height="16" alt="" loading="lazy" decoding="async">` +
        `<span>News</span></span><span class="doc-link-preview-title">A &lt;b&gt; story</span>` +
        `<span class="doc-link-preview-description">Two lines</span></span>` +
        `<img class="doc-link-preview-image" src="/p/token/link-previews/page-1/image" width="1200" height="630" alt="" loading="lazy" decoding="async"></a>`,
    );
    expect(html).not.toContain("×");
    expect(html).not.toContain("style=");
  });

  it("falls back to a plain link, and never links an unsafe address", () => {
    expect(renderPublicDocHtml(docOf(preview("https://other.example.com/?a=1&b=2")), media)).toBe(
      `<p class="doc-link-preview-plain"><a href="https://other.example.com/?a=1&amp;b=2" rel="noopener noreferrer nofollow" target="_blank">https://other.example.com/?a=1&amp;b=2</a></p>`,
    );
    expect(renderPublicDocHtml(docOf(preview("javascript:alert(1)")), media)).toBe(
      "<p>javascript:alert(1)</p>",
    );
  });

  it("draws media blocks of the readable copy as far as it knows them", () => {
    expect(
      renderPublicDocHtmlFromBlocks(
        [
          { kind: "image", text: "The <team>" },
          { kind: "image", text: "" },
          { kind: "linkPreview", text: "https://news.example.com/story" },
          { kind: "linkPreview", text: "https://other.example.com/" },
        ],
        media,
      ),
    ).toBe(
      `<figure class="doc-image doc-image-align-center"><figcaption class="doc-image-caption">The &lt;team&gt;</figcaption></figure>` +
        renderPublicDocHtml(docOf(preview("https://news.example.com/story")), media) +
        `<p class="doc-link-preview-plain"><a href="https://other.example.com/" rel="noopener noreferrer nofollow" target="_blank">https://other.example.com/</a></p>`,
    );
  });
});
