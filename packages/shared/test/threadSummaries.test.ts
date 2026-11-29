import { describe, expect, it } from "vitest";
import { threadHasNewReplies, type ThreadSeenFacts } from "../src/threadSummaries.ts";

/** A thread Ada follows, at reply 9, with Linus's reply newest, seen up to 7. */
const summary = (changes: Partial<ThreadSeenFacts> = {}): ThreadSeenFacts => ({
  following: true,
  lastReplySequence: 9,
  lastSeenSequence: 7,
  recentRepliers: [{ userId: "linus" }, { userId: "ada" }],
  ...changes,
});

describe("threadHasNewReplies", () => {
  it.each([
    ["a followed thread with someone else's reply past what was seen", summary(), true],
    ["a thread the person does not follow", summary({ following: false }), false],
    ["a thread seen up to its last reply", summary({ lastSeenSequence: 9 }), false],
    [
      "a thread whose newest reply is the person's own",
      summary({ recentRepliers: [{ userId: "ada" }, { userId: "linus" }] }),
      false,
    ],
    ["a followed thread with nothing seen yet", summary({ lastSeenSequence: 0 }), true],
    [
      "a thread whose newest replier's account is gone (still someone else)",
      summary({ recentRepliers: [{ userId: "gone" }] }),
      true,
    ],
    ["a summary that names no replier (an older server)", summary({ recentRepliers: [] }), true],
  ])("%s", (_what, facts, expected) => {
    expect(threadHasNewReplies(facts, "ada")).toBe(expected);
  });
});
