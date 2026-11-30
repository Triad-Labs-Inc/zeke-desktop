import { reactionToggleLimit, reactionToggleWindowSeconds } from "@zeke/shared";
import { describe, expect, it } from "vitest";
import { admitReaction, admitReactionOf, type ReactionWindow } from "../src/live/reactionLimits.ts";

describe("a person's reaction requests in a room", () => {
  it("admits the limit in a window, refuses the next, and starts afresh once it ends", () => {
    let window: ReactionWindow | undefined;
    for (let request = 0; request < reactionToggleLimit; request += 1) {
      const admitted = admitReaction(window, 1_000 + request);
      expect(admitted.allowed).toBe(true);
      window = admitted.window;
    }
    const refused = admitReaction(window, 5_000);
    expect(refused.allowed).toBe(false);
    // A refused request counts too.
    expect(admitReaction(refused.window, 6_000).allowed).toBe(false);
    expect(admitReaction(refused.window, 1_000 + reactionToggleWindowSeconds * 1000).allowed).toBe(
      true,
    );
  });

  it("keeps people apart, and forgets windows that ended", () => {
    const windows = new Map<string, ReactionWindow>();
    for (let request = 0; request < reactionToggleLimit; request += 1) {
      expect(admitReactionOf(windows, "ada", 0)).toBe(true);
    }
    expect(admitReactionOf(windows, "ada", 1)).toBe(false);
    expect(admitReactionOf(windows, "linus", 1)).toBe(true);
    expect(admitReactionOf(windows, "linus", reactionToggleWindowSeconds * 1000)).toBe(true);
    expect([...windows.keys()]).toEqual(["linus"]);
  });
});
