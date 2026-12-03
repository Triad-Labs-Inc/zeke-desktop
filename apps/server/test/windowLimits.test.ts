import { reactionToggleLimit, reactionToggleWindowSeconds } from "@zeke/shared";
import { describe, expect, it } from "vitest";
import {
  admitInWindow,
  admitOf,
  type LimitWindow,
  linkPreviewPageLimit,
  reactionLimit,
} from "../src/live/windowLimits.ts";

describe("a person's requests in a room's fixed window", () => {
  it("admits the limit in a window, refuses the next, and starts afresh once it ends", () => {
    let window: LimitWindow | undefined;
    for (let request = 0; request < reactionToggleLimit; request += 1) {
      const admitted = admitInWindow(window, 1_000 + request, reactionLimit);
      expect(admitted.allowed).toBe(true);
      window = admitted.window;
    }
    const refused = admitInWindow(window, 5_000, reactionLimit);
    expect(refused.allowed).toBe(false);
    // A refused request counts too.
    expect(admitInWindow(refused.window, 6_000, reactionLimit).allowed).toBe(false);
    expect(
      admitInWindow(refused.window, 1_000 + reactionToggleWindowSeconds * 1000, reactionLimit)
        .allowed,
    ).toBe(true);
  });

  it("keeps people apart, and forgets windows that ended", () => {
    const windows = new Map<string, LimitWindow>();
    for (let request = 0; request < reactionToggleLimit; request += 1) {
      expect(admitOf(windows, "ada", 0, reactionLimit)).toBe(true);
    }
    expect(admitOf(windows, "ada", 1, reactionLimit)).toBe(false);
    expect(admitOf(windows, "linus", 1, reactionLimit)).toBe(true);
    expect(admitOf(windows, "linus", reactionToggleWindowSeconds * 1000, reactionLimit)).toBe(true);
    expect([...windows.keys()]).toEqual(["linus"]);
  });

  it("holds each limit's own numbers", () => {
    const windows = new Map<string, LimitWindow>();
    for (let request = 0; request < linkPreviewPageLimit.limit; request += 1) {
      expect(admitOf(windows, "ada", 0, linkPreviewPageLimit)).toBe(true);
    }
    expect(admitOf(windows, "ada", 1, linkPreviewPageLimit)).toBe(false);
    expect(
      admitOf(windows, "ada", linkPreviewPageLimit.windowSeconds * 1000, linkPreviewPageLimit),
    ).toBe(true);
  });
});
