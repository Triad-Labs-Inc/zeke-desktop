import { describe, expect, it } from "vitest";
import { badgeCountOfChannel } from "../src/unreadCounts.ts";

describe("what a channel adds to the app badge", () => {
  const counts = { unreadCount: 7, mentionCount: 2 };

  it("counts a conversation's unread messages, and a channel's mentions only", () => {
    expect(badgeCountOfChannel({ isConversation: true, muted: false, ...counts })).toBe(7);
    expect(badgeCountOfChannel({ isConversation: false, muted: false, ...counts })).toBe(2);
  });

  it("counts only the mentions of a muted conversation or channel", () => {
    expect(badgeCountOfChannel({ isConversation: true, muted: true, ...counts })).toBe(2);
    expect(badgeCountOfChannel({ isConversation: false, muted: true, ...counts })).toBe(2);
  });
});
