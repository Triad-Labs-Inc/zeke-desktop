import { describe, expect, it } from "vitest";
import {
  docBlockKinds,
  docCommentTargetProblem,
  docFormatVersion,
  docMediaFormatVersion,
  docStartFormatVersion,
  docTableFormatVersion,
  isValidDocBlockId,
  canCommentWithDocRole,
  canEditWithDocRole,
  canHaveDocAccessList,
  docAccessRoles,
  docFolderNameMaxLength,
  docTitleMaxLength,
  isValidDocPublicLinkToken,
  normalizeDocFolderName,
  normalizeDocCommentQuote,
  normalizeDocTitle,
  normalizeSpaceDescription,
  olderClientDocKinds,
  parseDocKinds,
  withDocKinds,
  publicDocPath,
  publicDocStylePath,
  spaceDescriptionMaxLength,
  truncateDocCommentQuote,
} from "../src/docRules.ts";

describe("the doc kinds a client can open", () => {
  it("are prose docs only when the client names none, as older desktop builds and mobile", () => {
    expect(parseDocKinds([])).toEqual(["doc"]);
    expect(olderClientDocKinds).toEqual(["doc"]);
  });

  it("read a comma-separated list in the canonical order, once each", () => {
    expect(parseDocKinds(["sheets,doc"])).toEqual(["doc", "sheets"]);
    expect(parseDocKinds(["slides,slides"])).toEqual(["slides"]);
    expect(parseDocKinds(["doc,slides,sheets"])).toEqual(["doc", "slides", "sheets"]);
    expect(parseDocKinds(["whiteboard,doc"])).toEqual(["doc", "whiteboard"]);
  });

  it("refuse an empty list, an empty entry and a kind this code does not know", () => {
    for (const value of ["", ",", "doc,", "doc,,slides", "video", "Doc", " doc"]) {
      expect(parseDocKinds([value])).toBeUndefined();
    }
  });

  it("refuse the parameter named more than once, even with the same value", () => {
    expect(parseDocKinds(["doc", "slides"])).toBeUndefined();
    expect(parseDocKinds(["doc", "doc"])).toBeUndefined();
  });

  it("go on a path's query, after any query it already has", () => {
    expect(withDocKinds("/api/x/docs", ["doc", "slides"])).toBe("/api/x/docs?kinds=doc,slides");
    expect(withDocKinds("/api/x/search?q=a", ["sheets"])).toBe("/api/x/search?q=a&kinds=sheets");
  });
});

describe("doc roles", () => {
  it("are listed lowest first", () => {
    expect(docAccessRoles).toEqual(["view", "comment", "edit"]);
  });

  it("let only editors edit, and editors and commenters comment", () => {
    expect(docAccessRoles.filter(canEditWithDocRole)).toEqual(["edit"]);
    expect(docAccessRoles.filter(canCommentWithDocRole)).toEqual(["comment", "edit"]);
  });
});

describe("who may share a doc", () => {
  it("lets only prose docs outside a Space have an access list or a public link", () => {
    expect(canHaveDocAccessList({ kind: "doc", spaceId: null })).toBe(true);
    expect(canHaveDocAccessList({ kind: "slides", spaceId: null })).toBe(false);
    expect(canHaveDocAccessList({ kind: "sheets", spaceId: null })).toBe(false);
    expect(canHaveDocAccessList({ kind: "whiteboard", spaceId: null })).toBe(false);
    expect(canHaveDocAccessList({ kind: "doc", spaceId: "space" })).toBe(false);
    expect(canHaveDocAccessList({ kind: "slides", spaceId: "space" })).toBe(false);
    expect(canHaveDocAccessList({ kind: "sheets", spaceId: "space" })).toBe(false);
  });
});

describe("doc titles", () => {
  it("are trimmed, may be empty, and count characters rather than code units", () => {
    expect(normalizeDocTitle("  Kestrel Freight plan  ")).toBe("Kestrel Freight plan");
    expect(normalizeDocTitle("   ")).toBe("");
    expect(normalizeDocTitle("a".repeat(docTitleMaxLength))).toBe("a".repeat(docTitleMaxLength));
    expect(normalizeDocTitle("a".repeat(docTitleMaxLength + 1))).toBeNull();
    // Each emoji is two UTF-16 code units but one character, as Postgres counts.
    expect(normalizeDocTitle("🌿".repeat(docTitleMaxLength))).toBe("🌿".repeat(docTitleMaxLength));
  });

  it("refuse a NUL character and a lone surrogate, which Postgres cannot store", () => {
    expect(normalizeDocTitle("Plan\u0000")).toBeNull();
    expect(normalizeDocTitle("Plan \ud83c")).toBeNull();
    expect(normalizeDocTitle("\udf3f Plan")).toBeNull();
  });
});

describe("doc folder names", () => {
  it("are trimmed and 1 to the limit long", () => {
    expect(normalizeDocFolderName(" Fernhill ")).toBe("Fernhill");
    expect(normalizeDocFolderName("  ")).toBeNull();
    expect(normalizeDocFolderName("")).toBeNull();
    expect(normalizeDocFolderName("b".repeat(docFolderNameMaxLength))).toBe(
      "b".repeat(docFolderNameMaxLength),
    );
    expect(normalizeDocFolderName("b".repeat(docFolderNameMaxLength + 1))).toBeNull();
  });

  it("refuse a NUL character and a lone surrogate", () => {
    expect(normalizeDocFolderName("Ops\u0000")).toBeNull();
    expect(normalizeDocFolderName("Ops \ud83c")).toBeNull();
    expect(normalizeDocFolderName("\udf3f")).toBeNull();
  });
});

describe("doc comment quotes", () => {
  it("cuts a long quote to its first 500 characters instead of losing it", () => {
    const quote = truncateDocCommentQuote(`  ${"q".repeat(600)}  `);
    expect(quote).toBe("q".repeat(500));
    expect(normalizeDocCommentQuote(quote)).toBe(quote);
    expect(truncateDocCommentQuote("  Beta  ")).toBe("Beta");
    // Counted in code points, so a pair is never split.
    expect(Array.from(truncateDocCommentQuote("😀".repeat(501)))).toHaveLength(500);
  });
});

describe("doc public link tokens", () => {
  it("are 22 base64url characters", () => {
    expect(isValidDocPublicLinkToken("AbCdEfGhIjKlMnOpQrSt_-")).toBe(true);
    expect(isValidDocPublicLinkToken("AbCdEfGhIjKlMnOpQrSt_")).toBe(false);
    expect(isValidDocPublicLinkToken("AbCdEfGhIjKlMnOpQrSt_-x")).toBe(false);
    expect(isValidDocPublicLinkToken("AbCdEfGhIjKlMnOpQrSt+/")).toBe(false);
    expect(isValidDocPublicLinkToken("AbCdEfGhIjKlMnOpQrSt=\n")).toBe(false);
    expect(isValidDocPublicLinkToken("")).toBe(false);
  });

  it("name the public page and its style sheet", () => {
    expect(publicDocPath("AbCdEfGhIjKlMnOpQrSt_-")).toBe("/p/AbCdEfGhIjKlMnOpQrSt_-");
    // The style sheet's name can never be a token.
    expect(isValidDocPublicLinkToken(publicDocStylePath.slice(3))).toBe(false);
  });
});

describe("doc block kinds", () => {
  it("include images, link previews and tables", () => {
    expect(docBlockKinds).toContain("image");
    expect(docBlockKinds).toContain("linkPreview");
    expect(docBlockKinds).toContain("table");
  });

  it("need a newer stored format once a doc holds media or tables, which this code knows", () => {
    expect(docMediaFormatVersion).toBeGreaterThan(docStartFormatVersion);
    expect(docMediaFormatVersion).toBeLessThanOrEqual(docFormatVersion);
    expect(docTableFormatVersion).toBeGreaterThan(docMediaFormatVersion);
    expect(docTableFormatVersion).toBeLessThanOrEqual(docFormatVersion);
  });
});

describe("doc block ids", () => {
  it("are letters, digits, _ and - up to 64 characters", () => {
    expect(isValidDocBlockId(crypto.randomUUID())).toBe(true);
    expect(isValidDocBlockId("a_B-9")).toBe(true);
    expect(isValidDocBlockId("a".repeat(64))).toBe(true);
    expect(isValidDocBlockId("a".repeat(65))).toBe(false);
    expect(isValidDocBlockId("")).toBe(false);
    expect(isValidDocBlockId("unassigned:3")).toBe(false);
    expect(isValidDocBlockId("block 1")).toBe(false);
    expect(isValidDocBlockId("blöck")).toBe(false);
  });
});

describe("a new comment's target", () => {
  it("marks text or stands on a block, never both", () => {
    const anchor = { start: "AA==", end: "AA==" };
    expect(docCommentTargetProblem({})).toBeUndefined();
    expect(docCommentTargetProblem({ anchor })).toBeUndefined();
    expect(docCommentTargetProblem({ anchor, targetBlockId: null })).toBeUndefined();
    expect(docCommentTargetProblem({ anchor: null, targetBlockId: "block-1" })).toBeUndefined();
    expect(docCommentTargetProblem({ anchor, targetBlockId: "block-1" })).toBe("both");
    expect(docCommentTargetProblem({ targetBlockId: "unassigned:0" })).toBe("block-id");
  });
});

describe("normalizeSpaceDescription", () => {
  it("trims, stores an empty one as none, and refuses a long or unstorable one", () => {
    expect(normalizeSpaceDescription("  Launch plans ")).toBe("Launch plans");
    expect(normalizeSpaceDescription("   ")).toBeNull();
    expect(normalizeSpaceDescription("")).toBeNull();
    expect(normalizeSpaceDescription(null)).toBeNull();
    const longest = "d".repeat(spaceDescriptionMaxLength);
    expect(normalizeSpaceDescription(longest)).toBe(longest);
    expect(normalizeSpaceDescription(`${longest}d`)).toBeUndefined();
    expect(normalizeSpaceDescription("bad\u0000text")).toBeUndefined();
    expect(normalizeSpaceDescription("lone \ud800")).toBeUndefined();
  });
});
