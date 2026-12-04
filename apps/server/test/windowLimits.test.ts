import {
  emailInvitesPerWindow,
  emailInviteWindowSeconds,
  reactionToggleLimit,
  reactionToggleWindowSeconds,
} from "@zeke/shared";
import { describe, expect, it } from "vitest";
import {
  admitCountInWindow,
  admitInWindow,
  admitOf,
  emailInviteLimit,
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

  it("counts batches against the per-workspace email invite window without consuming capacity on refusal", () => {
    // Refusing an oversized batch on an empty window does not start a window.
    const tooBig = admitCountInWindow(undefined, 500, emailInviteLimit, emailInvitesPerWindow + 1);
    expect(tooBig.allowed).toBe(false);
    expect(tooBig.window).toBeUndefined();

    const first = admitCountInWindow(tooBig.window, 1_000, emailInviteLimit, 50);
    expect(first.allowed).toBe(true);
    expect(first.window?.taken).toBe(50);

    const second = admitCountInWindow(first.window, 2_000, emailInviteLimit, 40);
    expect(second.allowed).toBe(true);
    expect(second.window?.taken).toBe(90);

    // Asking for more than remaining (20 > 10) is refused without spending the remaining 10.
    const refused = admitCountInWindow(second.window, 3_000, emailInviteLimit, 20);
    expect(refused.allowed).toBe(false);
    expect(refused.window?.taken).toBe(90);

    // A batch of 10 still fits; then 1 more is refused until the window ends.
    const exact = admitCountInWindow(refused.window, 4_000, emailInviteLimit, 10);
    expect(exact.allowed).toBe(true);
    expect(exact.window?.taken).toBe(emailInvitesPerWindow);
    expect(admitCountInWindow(exact.window, 5_000, emailInviteLimit, 1).allowed).toBe(false);

    // After the window expires, the budget resets cleanly.
    const reset = admitCountInWindow(
      exact.window,
      1_000 + emailInviteWindowSeconds * 1000,
      emailInviteLimit,
      50,
    );
    expect(reset.allowed).toBe(true);
    expect(reset.window?.taken).toBe(50);
  });
});
