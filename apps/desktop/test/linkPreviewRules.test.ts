import { describe, expect, it } from "vitest";
import {
  hostCut,
  hostOf,
  linkPreviewsHeightOf,
  linkPreviewsKeyOf,
  linkPreviewsOfKey,
  previewCardName,
  previewChangeLine,
  previewChangeOfKey,
  previewChangesByMessage,
  previewImageHeight,
  previewLayoutOf,
  type ShownLinkPreview,
  siteLabelOf,
  siteNameOf,
} from "../src/renderer/lib/linkPreviews.ts";

/** A preview with only what every preview has, and `extra`. */
const bare = (position: number, extra: Partial<ShownLinkPreview> = {}): ShownLinkPreview => ({
  position,
  url: `https://www.fernhill.example/${position}`,
  state: "ready",
  source: "page",
  hasImage: false,
  hasIcon: false,
  ...extra,
});

const preview = (position: number, extra: Partial<ShownLinkPreview> = {}): ShownLinkPreview => ({
  position,
  url: `https://www.fernhill.example/${position}`,
  state: "ready",
  source: "page",
  siteName: "Fernhill",
  title: "Plans and pricing",
  description: "Pick monthly or save two months.",
  hasImage: false,
  hasIcon: false,
  ...extra,
});

describe("A row's previews as one string", () => {
  it("reads back what it wrote, and none as null", () => {
    const previews = [
      preview(0),
      preview(1, { hasImage: true, imageWidth: 800, imageHeight: 600 }),
    ];
    expect(linkPreviewsOfKey(linkPreviewsKeyOf(previews))).toEqual(previews);
    expect(linkPreviewsKeyOf(undefined)).toBeNull();
    expect(linkPreviewsKeyOf([])).toBeNull();
    expect(linkPreviewsOfKey(null)).toEqual([]);
  });

  it("reads a string that is not one as none, and keeps only entries of the right shape", () => {
    expect(linkPreviewsOfKey("not json")).toEqual([]);
    expect(linkPreviewsOfKey('{"a":1}')).toEqual([]);
    expect(
      linkPreviewsOfKey(
        JSON.stringify([preview(0), { ...preview(1), state: "broken" }, { position: "2" }, null]),
      ),
    ).toEqual([preview(0)]);
  });

  it("keeps at most three", () => {
    const four = [preview(0), preview(1), preview(2), preview(3)];
    expect(linkPreviewsOfKey(JSON.stringify(four))).toEqual(four.slice(0, 3));
    expect(linkPreviewsOfKey(linkPreviewsKeyOf(four))).toEqual(four.slice(0, 3));
  });
});

describe("The cards' layout and height", () => {
  it("lays one card out large and two or three with thumbnails", () => {
    expect(previewLayoutOf([preview(0)])).toBe("large");
    expect(previewLayoutOf([preview(0), preview(1)])).toBe("thumbnail");
    expect(previewLayoutOf([preview(0), preview(1), preview(2)])).toBe("thumbnail");
  });

  it("reserves a large image at the card's width, its page's shape or 16:9, at most 224 high", () => {
    // A wide column: the card's 440 less its border and padding, 410 wide.
    expect(previewImageHeight(preview(0, { imageWidth: 1200, imageHeight: 600 }), 720)).toBe(205);
    expect(previewImageHeight(preview(0), 720)).toBe(224);
    expect(previewImageHeight(preview(0), 400)).toBe(Math.round((370 * 9) / 16));
    expect(previewImageHeight(preview(0, { imageWidth: 600, imageHeight: 1200 }), 720)).toBe(224);
    // A narrow column scales it down.
    expect(previewImageHeight(preview(0, { imageWidth: 1000, imageHeight: 1000 }), 200)).toBe(170);
  });

  it("counts each card and the space between them", () => {
    expect(linkPreviewsHeightOf([], 720)).toBe(0);
    // 8 above, border 2, padding 26, site 18 + title 22 + description 40 and two gaps of 6.
    const compact = 8 + 2 + 26 + 18 + 22 + 40 + 12;
    expect(linkPreviewsHeightOf([preview(0)], 720)).toBe(compact);
    const large = preview(0, { hasImage: true, imageWidth: 1200, imageHeight: 600 });
    expect(linkPreviewsHeightOf([large], 720)).toBe(compact + 10 + 205);
    const thumbnail = 8 + 2 + 24 + 18 + 22 + 40 + 12;
    expect(linkPreviewsHeightOf([preview(0), large], 720)).toBe(compact + thumbnail);
    const loading = preview(0, { state: "loading" });
    expect(linkPreviewsHeightOf([loading], 720)).toBe(8 + 108);
  });
});

describe("A change's words", () => {
  it("reads a change back, and nothing else", () => {
    const changes = previewChangesByMessage([
      { messageId: "m-1", action: "remove", status: "failed", problem: "offline" },
      { messageId: "m-2", action: "show", status: "out" },
    ]);
    expect(previewChangeOfKey(changes.get("m-1") ?? null)).toEqual({
      action: "remove",
      status: "failed",
      problem: "offline",
    });
    expect(previewChangeOfKey(changes.get("m-2") ?? null)?.status).toBe("out");
    expect(previewChangeOfKey("failed remove nonsense")).toBeNull();
    expect(previewChangeOfKey(null)).toBeNull();
  });

  it("says what did not take and why", () => {
    expect(previewChangeLine("remove", "offline")).toBe("Preview not removed. You are offline.");
    expect(previewChangeLine("show", "not-done")).toBe(
      "Previews not shown again. Zeke could not show them.",
    );
  });

  it("names the card by its site, its host and title, else its address", () => {
    expect(previewCardName(preview(0))).toBe("Fernhill · fernhill.example: Plans and pricing");
    expect(previewCardName(bare(0, { title: "Plans and pricing" }))).toBe(
      "fernhill.example: Plans and pricing",
    );
    expect(previewCardName(bare(0))).toBe("https://www.fernhill.example/0");
    expect(previewCardName(bare(0, { siteName: "Fernhill" }))).toBe(
      "Fernhill: https://www.fernhill.example/0",
    );
    expect(siteLabelOf(preview(0, { siteName: " " }))).toBe("fernhill.example");
  });

  it("always shows the host beside the site name a page claims", () => {
    expect(siteLabelOf(preview(0, { url: "https://evil.example/login", siteName: "PayPal" }))).toBe(
      "PayPal · evil.example",
    );
    // A name like the host's first label is still a claim: the host shows.
    expect(
      siteLabelOf(preview(0, { url: "https://paypal.evil.example/", siteName: "PayPal" })),
    ).toBe("PayPal · paypal.evil.example");
    // The host alone when the name is the host.
    expect(siteLabelOf(preview(0, { siteName: "Fernhill.example" }))).toBe("fernhill.example");
    expect(siteLabelOf(preview(0, { siteName: "www.fernhill.example" }))).toBe("fernhill.example");
    expect(siteNameOf(preview(0, { siteName: "fernhill.example" }))).toBeUndefined();
    expect(siteNameOf(preview(0))).toBe("Fernhill");
    expect(hostOf("https://www.a.example./x")).toBe("a.example");
  });

  it("cuts a long host at its start, never its registered domain", () => {
    expect(hostCut("fernhill.example")).toBe("fernhill.example");
    const spoof = "paypal.com-account-security.verify-login.evil.example";
    expect(hostCut(spoof)).toBe("…urity.verify-login.evil.example");
    expect(Array.from(hostCut(spoof)).length).toBe(32);
    expect(hostCut(spoof, 10)).toBe("…evil.example");
    expect(hostCut("a.b.c.example-with-a-very-long-registered-name.com", 12)).toBe(
      "…example-with-a-very-long-registered-name.com",
    );
  });
});
