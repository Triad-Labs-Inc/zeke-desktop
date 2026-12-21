import { describe, expect, it } from "vitest";
import { asksAnything, noFilters } from "../src/renderer/lib/channelSearch.ts";
import { scopeLabel, workspaceSearchOf } from "../src/renderer/lib/inChannelFind.ts";

/*
 * Search inside a channel's pure parts: where it looks, what "Search all
 * workspace" hands on, and when it asks the server anything at all.
 */

describe("Where it looks", () => {
  it("names where it looks, and hands the words on in that channel or conversation", () => {
    const design = { name: "design", isConversation: false };
    const grace = { name: "Grace Hopper", isConversation: true };
    expect(scopeLabel(design)).toBe("in:#design");
    expect(scopeLabel(grace)).toBe("in:Grace Hopper");
    expect(workspaceSearchOf(design, "  deploy ")).toBe("in:#design deploy");
  });
});

describe("Asking", () => {
  it("asks nothing for an empty box with no filter, and something for words or any filter", () => {
    expect(asksAnything("  ", noFilters)).toBe(false);
    expect(asksAnything("deploy", noFilters)).toBe(true);
    expect(asksAnything("", { ...noFilters, pinned: true })).toBe(true);
    expect(asksAnything("", { ...noFilters, hasFile: true })).toBe(true);
    expect(asksAnything("", { ...noFilters, from: { userId: "u-1", name: "Grace" } })).toBe(true);
  });
});
