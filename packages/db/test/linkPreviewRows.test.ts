import { assert, describe, it } from "@effect/vitest";
import {
  decodeLinkPreviews,
  editedLinkPreviews,
  storedLinkPreviewsOf,
} from "../src/linkPreviewRows.ts";

/** The pure parts of link previews: what a message stores, and how a read shows it. */

const read = (overrides: Record<string, unknown>) => ({
  position: 0,
  item: { source: "page", url: "https://a.example.com/" },
  pageState: null,
  readFresh: false,
  messageFresh: false,
  siteName: null,
  title: null,
  description: null,
  hasImage: false,
  hasIcon: false,
  imageWidth: null,
  imageHeight: null,
  ...overrides,
});

describe("storedLinkPreviewsOf and editedLinkPreviews", () => {
  it("stores one page preview per link, and none for no link", () => {
    assert.isNull(storedLinkPreviewsOf([]));
    assert.deepStrictEqual(storedLinkPreviewsOf(["https://a.example.com/"]), [
      { source: "page", url: "https://a.example.com/" },
    ]);
  });

  it("keeps a kept link's preview (removed stays removed, Slack's stays), forgets skipped, adds new ones", () => {
    assert.deepStrictEqual(
      editedLinkPreviews(
        [
          { source: "page", url: "https://a.example.com/", removed: true },
          { source: "page", url: "https://b.example.com/", skipped: true },
          { source: "slack", url: "https://c.example.com/", title: "c" },
          { source: "page", url: "https://gone.example.com/" },
        ],
        ["https://a.example.com/", "https://b.example.com/", "https://c.example.com/"],
      ),
      [
        { source: "page", url: "https://a.example.com/", removed: true },
        { source: "page", url: "https://b.example.com/" },
        { source: "slack", url: "https://c.example.com/", title: "c" },
      ],
    );
    assert.isNull(editedLinkPreviews([{ source: "page", url: "https://a.example.com/" }], []));
  });
});

describe("decodeLinkPreviews", () => {
  it("shows loading only within the minute, ready with its texts, and leaves out the rest", () => {
    assert.deepStrictEqual(
      decodeLinkPreviews([
        read({ position: 0, messageFresh: true }),
        read({ position: 1, messageFresh: false }),
        read({ position: 2, pageState: "loading", readFresh: true }),
      ]).map((preview) => [preview.position, preview.state]),
      [
        [0, "loading"],
        [2, "loading"],
      ],
    );
    assert.deepStrictEqual(
      decodeLinkPreviews([
        read({ pageState: "loading", readFresh: false }),
        read({ pageState: "none", messageFresh: true }),
        read({
          item: { source: "page", url: "https://a.example.com/", removed: true },
          pageState: "ready",
          title: "t",
        }),
        read({
          item: { source: "page", url: "https://a.example.com/", skipped: true },
          messageFresh: true,
        }),
      ]),
      [],
    );
    assert.deepStrictEqual(
      decodeLinkPreviews([
        read({
          position: 1,
          pageState: "ready",
          title: "T",
          description: "",
          siteName: "S",
          hasImage: true,
          imageWidth: 800,
          imageHeight: 70_000,
        }),
      ]),
      [
        {
          position: 1,
          url: "https://a.example.com/",
          state: "ready",
          source: "page",
          siteName: "S",
          title: "T",
          hasImage: true,
          hasIcon: false,
          imageWidth: 800,
        },
      ],
    );
  });

  it("reads Slack's unfurls as they were stored", () => {
    assert.deepStrictEqual(
      decodeLinkPreviews([
        read({
          item: {
            source: "slack",
            url: "https://s.example.com/",
            title: "S",
            imageUrl: "https://s.example.com/p.png",
            imageWidth: 10,
            imageHeight: 20,
          },
        }),
      ]),
      [
        {
          position: 0,
          url: "https://s.example.com/",
          state: "ready",
          source: "slack",
          title: "S",
          hasImage: true,
          hasIcon: false,
          imageWidth: 10,
          imageHeight: 20,
        },
      ],
    );
    assert.deepStrictEqual(decodeLinkPreviews(null), []);
  });
});
