import { describe, expect, it } from "vitest";
import {
  conversationTitle,
  isRememberedConversation,
  placeOfRememberedName,
  rememberedConversationName,
} from "../src/conversationTitles.ts";

const ada = { userId: "ada", name: "Ada" };
const grace = { userId: "grace", name: "Grace" };
const linus = { userId: "linus", name: "Linus" };

describe("conversationTitle", () => {
  it("names the others, in the server's order, and the notes as the person's own", () => {
    expect(conversationTitle([ada, grace], "ada")).toBe("Grace");
    expect(conversationTitle([grace, ada, linus], "ada")).toBe("Grace, Linus");
    expect(conversationTitle([ada], "ada")).toBe("Ada (you)");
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
