import { assert, describe, it } from "@effect/vitest";
import { Schema } from "effect";
import { SearchResults, workspaceSearchPath } from "../src/Search.ts";
import {
  emptySearchQuery,
  formatSearchQuery,
  hasSearchText,
  highlightSegments,
  isSearchFileType,
  isSearchSort,
  isSearchTab,
  parseSearchQuery,
  searchExcerptOf,
  searchMaxTerms,
  searchTextParts,
} from "../src/searchQuery.ts";

describe("parseSearchQuery", () => {
  it("reads free text alone, one space apart", () => {
    assert.deepStrictEqual(parseSearchQuery("  deploy   the   build "), {
      ...emptySearchQuery,
      text: "deploy the build",
    });
    assert.deepStrictEqual(parseSearchQuery(""), emptySearchQuery);
  });

  it("reads in:, from: and has: with or without their sigils, in any case", () => {
    assert.deepStrictEqual(parseSearchQuery("in:#general from:@ada has:file has:link launch"), {
      text: "launch",
      inChannel: "general",
      fromPerson: "ada",
      hasFile: true,
      hasLink: true,
      isPinned: false,
    });
    assert.deepStrictEqual(parseSearchQuery("IN:general FROM:Ada HAS:FILE"), {
      text: "",
      inChannel: "general",
      fromPerson: "Ada",
      hasFile: true,
      hasLink: false,
      isPinned: false,
    });
  });

  it("reads a quoted operator value with its spaces, and smart quotes", () => {
    assert.strictEqual(parseSearchQuery('from:@"Ada Lovelace" notes').fromPerson, "Ada Lovelace");
    assert.strictEqual(parseSearchQuery('from:"@Ada Lovelace"').fromPerson, "Ada Lovelace");
    assert.strictEqual(parseSearchQuery("from:“Grace Hopper” x").fromPerson, "Grace Hopper");
    // A quote left open runs to the end.
    assert.strictEqual(parseSearchQuery('from:"Ada Love').fromPerson, "Ada Love");
  });

  it("keeps quoted phrases in the free text, in their quotes", () => {
    const parsed = parseSearchQuery('release "ship it now" in:#eng  "x  y"');
    assert.strictEqual(parsed.text, 'release "ship it now" "x  y"');
    assert.strictEqual(parsed.inChannel, "eng");
  });

  it("leaves tokens that only look like operators in the free text", () => {
    assert.strictEqual(
      parseSearchQuery("has:image foo:bar http://x.io").text,
      "has:image foo:bar http://x.io",
    );
  });

  it("drops operators with no value yet, and counts flags once", () => {
    assert.deepStrictEqual(parseSearchQuery("in: from:@ has:file has:file in:# hello"), {
      ...emptySearchQuery,
      text: "hello",
      hasFile: true,
    });
  });

  it("takes the last in: and from:", () => {
    const parsed = parseSearchQuery("in:#a in:#b from:x from:y");
    assert.strictEqual(parsed.inChannel, "b");
    assert.strictEqual(parsed.fromPerson, "y");
  });

  it("reads is:pinned in any case, once, and leaves other is: values as free text", () => {
    assert.deepStrictEqual(parseSearchQuery("IS:Pinned in:#eng is:pinned"), {
      ...emptySearchQuery,
      inChannel: "eng",
      isPinned: true,
    });
    assert.deepStrictEqual(parseSearchQuery("is:starred deploy"), {
      ...emptySearchQuery,
      text: "is:starred deploy",
    });
  });

  it("drops an empty phrase", () => {
    assert.strictEqual(parseSearchQuery('"" hi').text, "hi");
  });
});

describe("formatSearchQuery", () => {
  it("writes operators first, quoting values with spaces, and reads back the same", () => {
    const query = {
      text: 'launch "go live"',
      inChannel: "eng",
      fromPerson: "Ada Lovelace",
      hasFile: true,
      hasLink: true,
      isPinned: true,
    };
    const text = formatSearchQuery(query);
    assert.strictEqual(
      text,
      'in:#eng from:@"Ada Lovelace" has:file has:link is:pinned launch "go live"',
    );
    assert.deepStrictEqual(parseSearchQuery(text), query);
  });

  it("writes nothing for an empty query", () => {
    assert.strictEqual(formatSearchQuery(emptySearchQuery), "");
  });

  it("round-trips whatever the box held", () => {
    for (const input of [
      "in:#general from:@ada has:link deploy",
      'from:@"Grace Hopper" "exact words" rest',
      "HAS:LINK has:file   x",
      "plain words only",
    ]) {
      const once = parseSearchQuery(input);
      assert.deepStrictEqual(parseSearchQuery(formatSearchQuery(once)), once);
    }
  });
});

describe("searchTextParts", () => {
  it("splits words at punctuation as the server does, each once in any case", () => {
    assert.deepStrictEqual(searchTextParts("Deploy foo.bar snake_case deploy"), {
      words: ["Deploy", "foo", "bar", "snake", "case"],
      phrases: [],
    });
  });

  it("reads phrases of two words or more; a one-word phrase is a word", () => {
    assert.deepStrictEqual(searchTextParts('"ship it" "solo" x "ship  IT"'), {
      words: ["solo", "x"],
      phrases: ["ship it"],
    });
  });

  it("keeps letters of every script and digits", () => {
    assert.deepStrictEqual(searchTextParts("café 日本語 v2").words, ["café", "日本語", "v2"]);
  });

  it(`keeps at most ${searchMaxTerms} terms`, () => {
    const many = Array.from({ length: 20 }, (_, index) => `w${index}`).join(" ");
    assert.lengthOf(searchTextParts(many).words, searchMaxTerms);
  });

  it("finds nothing in punctuation alone", () => {
    assert.isFalse(hasSearchText(searchTextParts("!!! ... #")));
    assert.isTrue(hasSearchText(searchTextParts("#general")));
  });
});

const join = (segments: ReadonlyArray<{ readonly text: string }>) =>
  segments.map((segment) => segment.text).join("");

describe("highlightSegments", () => {
  it("marks each word by its start, at word starts only, in any case", () => {
    const text = "Deploying the redeploy; DEPLOY now";
    const segments = highlightSegments(text, searchTextParts("deploy"));
    assert.strictEqual(join(segments), text);
    assert.deepStrictEqual(
      segments.filter((segment) => segment.matched).map((segment) => segment.text),
      ["Deploy", "DEPLOY"],
    );
  });

  it("marks a phrase whole, across punctuation and spaces", () => {
    const segments = highlightSegments("we ship.it today, ship it!", searchTextParts('"ship it"'));
    assert.deepStrictEqual(segments, [
      { text: "we ", matched: false },
      { text: "ship.it", matched: true },
      { text: " today, ", matched: false },
      { text: "ship it", matched: true },
      { text: "!", matched: false },
    ]);
  });

  it("is plain text: markup is never read", () => {
    const segments = highlightSegments("<b>bold</b> <script>", searchTextParts("b script"));
    assert.strictEqual(join(segments), "<b>bold</b> <script>");
    assert.deepStrictEqual(
      segments.filter((segment) => segment.matched).map((segment) => segment.text),
      // A word matches by its start: only `b` of `bold` is marked.
      ["b", "b", "b", "script"],
    );
  });

  it("handles regular-expression characters and letters beyond ASCII", () => {
    const segments = highlightSegments("Café (a+b) naïve", searchTextParts("caf NAÏ"));
    assert.deepStrictEqual(
      segments.filter((segment) => segment.matched).map((segment) => segment.text),
      ["Caf", "naï"],
    );
  });

  it("answers one plain piece with nothing to find, and none for no text", () => {
    assert.deepStrictEqual(highlightSegments("hello", searchTextParts("")), [
      { text: "hello", matched: false },
    ]);
    assert.deepStrictEqual(highlightSegments("", searchTextParts("x")), []);
  });
});

describe("searchExcerptOf", () => {
  it("keeps a short text whole, its spaces read as one", () => {
    assert.deepStrictEqual(searchExcerptOf("a\n\n b", searchTextParts("b")), {
      excerpt: "a b",
      cutBefore: false,
      cutAfter: false,
    });
  });

  it("starts a little before a match far into the text", () => {
    const text = `${"lorem ".repeat(60)}needle ${"ipsum ".repeat(60)}`;
    const { excerpt, cutBefore, cutAfter } = searchExcerptOf(text, searchTextParts("needle"), 60);
    assert.include(excerpt, "needle");
    assert.isTrue(cutBefore);
    assert.isTrue(cutAfter);
    assert.isAtMost(Array.from(excerpt).length, 60);
    assert.isFalse(excerpt.startsWith("orem"));
  });

  it("starts at the start with no match", () => {
    const text = "x".repeat(300);
    const result = searchExcerptOf(text, searchTextParts("zzz"), 50);
    assert.isFalse(result.cutBefore);
    assert.isTrue(result.cutAfter);
    assert.lengthOf(result.excerpt, 50);
  });

  it("never cuts a mention token or a surrogate pair in half", () => {
    const token = "<@0123456789abcdef>";
    const text = `${"a ".repeat(30)}${token} needle ${"b ".repeat(60)}`;
    const { excerpt } = searchExcerptOf(text, searchTextParts("needle"), 40);
    assert.notMatch(excerpt, /^[0-9a-f]+>/);
    assert.notMatch(excerpt, /<@[0-9a-f]*$/);
    const emoji = searchExcerptOf("🎉".repeat(100), searchTextParts(""), 10);
    assert.strictEqual(emoji.excerpt, "🎉".repeat(10));
  });

  it("handles a 10,000-character message packed with mention tokens", () => {
    const packed = `${"<@>".repeat(3300)} needle ${"<@>".repeat(30)}`;
    const parts = searchTextParts("needle");
    const { excerpt } = searchExcerptOf(packed, parts);
    assert.include(excerpt, "needle");
  });

  it("requires a whole word at the end of a phrase so earlier partial matches do not steal the excerpt", () => {
    const parts = searchTextParts('"ship it"');
    const partialOnly = highlightSegments("we ship items daily", parts);
    assert.deepStrictEqual(partialOnly, [{ text: "we ship items daily", matched: false }]);
    const longText = `We ship items every day. ${"filler ".repeat(40)}Ready to ship it now!`;
    const { excerpt } = searchExcerptOf(longText, parts, 60);
    assert.include(excerpt, "ship it");
    assert.notInclude(excerpt, "ship items");
  });
});

describe("the guards", () => {
  it("know the tabs, sorts and file types", () => {
    assert.isTrue(isSearchTab("people"));
    assert.isFalse(isSearchTab("agents"));
    assert.isTrue(isSearchSort("relevant"));
    assert.isFalse(isSearchSort("oldest"));
    assert.isTrue(isSearchFileType("pdf"));
    assert.isFalse(isSearchFileType("png"));
  });
});

describe("workspaceSearchPath", () => {
  it("writes only what differs from the defaults", () => {
    assert.strictEqual(workspaceSearchPath("w"), "/api/workspaces/w/search");
    assert.strictEqual(
      workspaceSearchPath("w", { q: "a b", tab: "messages", sort: "newest", fileType: "all" }),
      "/api/workspaces/w/search?q=a+b",
    );
  });

  it("writes every filter and the cursor", () => {
    const path = workspaceSearchPath("w", {
      q: "x",
      tab: "files",
      channelId: "c",
      authorUserId: "u",
      hasFile: true,
      hasLink: true,
      pinned: true,
      fileType: "pdf",
      sort: "relevant",
      limit: 5,
      cursor: { key: "2026-01-01T00:00:00.000000Z", id: "i", rank: "0.06" },
    });
    const query = new URL(path, "http://localhost").searchParams;
    assert.deepStrictEqual(Object.fromEntries(query), {
      q: "x",
      tab: "files",
      channelId: "c",
      authorUserId: "u",
      hasFile: "1",
      hasLink: "1",
      pinned: "1",
      fileType: "pdf",
      sort: "relevant",
      limit: "5",
      afterKey: "2026-01-01T00:00:00.000000Z",
      afterId: "i",
      afterRank: "0.06",
    });
  });
});

describe("SearchResults", () => {
  it("decodes a page of each kind of hit", () => {
    const decoded = Schema.decodeUnknownSync(SearchResults)({
      _tag: "SearchResults",
      tab: "people",
      hits: [
        {
          _tag: "SearchPersonHit",
          userId: "u1",
          name: "Ada",
          image: null,
          role: "member",
          isSelf: false,
        },
        {
          _tag: "SearchChannelHit",
          channelId: "00000000-0000-4000-8000-000000000001",
          name: "general",
          visibility: "public",
          isGeneral: true,
          isMember: true,
          memberCount: 3,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      nextCursor: { key: "Ada", id: "u1", rank: null },
    });
    assert.lengthOf(decoded.hits, 2);
  });
});
