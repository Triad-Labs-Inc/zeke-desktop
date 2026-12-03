import { assert, describe, it } from "@effect/vitest";
import {
  decodeLinkPreviews,
  editedLinkPreviews,
  linkPreviewUrlsIn,
  storedLinkPreviewsOf,
} from "../src/linkPreviewRows.ts";
import { peopleKey } from "../src/workspaces.ts";

/** The pure parts of link previews: what a message stores, and how a read shows it. */

const read = (overrides: Record<string, unknown>) => ({
  position: 0,
  item: { source: "page", url: "https://a.example.com/" },
  pageState: null,
  readOut: false,
  writtenJustNow: false,
  content: {},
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

describe("linkPreviewUrlsIn", () => {
  const text = "see https://a.example.com/x";
  it("gives no links in someone's notes, and the text's links elsewhere", () => {
    assert.deepStrictEqual(linkPreviewUrlsIn({ peopleKey: peopleKey(["ada"]) }, text), []);
    assert.deepStrictEqual(linkPreviewUrlsIn({ peopleKey: peopleKey(["ada", "linus"]) }, text), [
      "https://a.example.com/x",
    ]);
    assert.deepStrictEqual(linkPreviewUrlsIn({ peopleKey: null }, text), [
      "https://a.example.com/x",
    ]);
  });
});

describe("decodeLinkPreviews", () => {
  it("shows loading only within the minute, ready with its texts, and leaves out the rest", () => {
    assert.deepStrictEqual(
      decodeLinkPreviews([
        read({ position: 0, writtenJustNow: true }),
        read({ position: 1, writtenJustNow: false }),
        read({ position: 2, pageState: "loading", readOut: true }),
      ]).map((preview) => [preview.position, preview.state]),
      [
        [0, "loading"],
        [2, "loading"],
      ],
    );
    assert.deepStrictEqual(
      decodeLinkPreviews([
        read({ pageState: "loading", readOut: false }),
        read({ pageState: "none", writtenJustNow: true }),
        read({
          item: { source: "page", url: "https://a.example.com/", removed: true },
          pageState: "ready",
          content: { title: "t" },
        }),
        read({
          item: { source: "page", url: "https://a.example.com/", skipped: true },
          writtenJustNow: true,
        }),
      ]),
      [],
    );
    assert.deepStrictEqual(
      decodeLinkPreviews([
        read({
          position: 1,
          pageState: "ready",
          content: {
            title: "T",
            description: "",
            siteName: "S",
            imageUrl: "https://a.example.com/p.png",
            imageWidth: 800,
            imageHeight: 70_000,
          },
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
