import { describe, expect, it } from "vitest";
import {
  conversationCompanyOf,
  conversationTitle,
  isRememberedConversation,
  placeOfRememberedName,
  rememberedConversationName,
} from "../src/conversationTitles.ts";

const ada = { userId: "ada", name: "Ada" };
const grace = { userId: "grace", name: "Grace" };
const linus = { userId: "linus", name: "Linus" };
const dana = { name: "Dana Okafor", external: true, company: "Kestrel Freight" };
const sam = { name: "Sam Patel", external: false, company: null };

describe("conversationTitle", () => {
  it("names the others, in the server's order, and the notes as the person's own", () => {
    expect(conversationTitle([ada, grace], "ada")).toBe("Grace");
    expect(conversationTitle([grace, ada, linus], "ada")).toBe("Grace, Linus");
    expect(conversationTitle([ada], "ada")).toBe("Ada (you)");
  });

  it("includes Slack-only and external participants after Zeke members", () => {
    expect(conversationTitle([ada], "ada", [dana])).toBe("Dana Okafor");
    expect(conversationTitle([ada, grace], "ada", [sam, dana])).toBe(
      "Grace, Sam Patel, Dana Okafor",
    );
    expect(conversationTitle([ada], "ada", [])).toBe("Ada (you)");
  });
});

describe("conversationCompanyOf", () => {
  it("returns distinct external company names and ignores internal or blank entries", () => {
    expect(conversationCompanyOf(undefined)).toBeNull();
    expect(conversationCompanyOf([])).toBeNull();
    expect(conversationCompanyOf([sam])).toBeNull();
    expect(conversationCompanyOf([dana])).toBe("Kestrel Freight");
    expect(
      conversationCompanyOf([
        sam,
        dana,
        { name: "Alex", external: true, company: "Kestrel Freight" },
        { name: "Priya", external: true, company: "Northwind" },
        { name: "Unknown", external: true, company: "   " },
      ]),
    ).toBe("Kestrel Freight, Northwind");
  });
});

describe("the names the send queue keeps", () => {
  it("tells a conversation's title from a channel's name, and says each in words", () => {
    const kept = rememberedConversationName("Grace, Linus");
    expect(isRememberedConversation(kept)).toBe(true);
    expect(isRememberedConversation("design")).toBe(false);
    expect(placeOfRememberedName(kept)).toBe("Grace, Linus");
    expect(placeOfRememberedName("design")).toBe("#design");
    expect(placeOfRememberedName("")).toBeUndefined();
  });
});
