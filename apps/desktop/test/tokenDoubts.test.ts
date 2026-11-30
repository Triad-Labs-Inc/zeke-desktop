import { describe, expect, it } from "vitest";
import {
  followRefusals,
  noTokenDoubts,
  refusedOnSend,
  tokenWorked,
} from "../src/main/tokenDoubts.ts";

/** The one rule of tokens the server refused (`tokenDoubts.ts`), which the send queue and the uploads follow. */

describe("tokens the server refused", () => {
  it("goes on by itself once with each token confirmed, two refused at once included", () => {
    const refused = new Set(["token-a", "token-b"]);
    // Both checked by Accounts: they leave the signed-in sessions.
    const checking = followRefusals(noTokenDoubts, refused, new Set());
    expect([...checking.doubts.beingChecked]).toEqual(["token-a", "token-b"]);
    expect(checking.confirmed).toEqual([]);
    // Both back: confirmed, each once.
    const back = followRefusals(checking.doubts, refused, new Set(["token-a", "token-b"]));
    expect(back.confirmed).toEqual(["token-a", "token-b"]);
    expect([...back.doubts.resumed]).toEqual(["token-a", "token-b"]);
    // Refused and confirmed again: not again by itself.
    const again = followRefusals(
      followRefusals(back.doubts, refused, new Set()).doubts,
      refused,
      new Set(["token-a", "token-b"]),
    );
    expect(again.confirmed).toEqual([]);
  });

  it("does not count a token that never left the signed-in sessions as confirmed", () => {
    const followed = followRefusals(noTokenDoubts, new Set(["token-a"]), new Set(["token-a"]));
    expect(followed.confirmed).toEqual([]);
    expect(followed.doubts.beingChecked.size).toBe(0);
  });

  it("doubts a token refused again after it went on by itself, and only that one", () => {
    const resumed = { ...noTokenDoubts, resumed: new Set(["token-a"]) };
    const first = refusedOnSend(resumed, "token-a");
    expect(first.doubted).toBe(true);
    expect([...first.doubts.doubted]).toEqual(["token-a"]);
    const other = refusedOnSend(first.doubts, "token-b");
    expect(other.doubted).toBe(false);
    expect([...other.doubts.doubted]).toEqual(["token-a"]);
  });
  it("forgets everything about a token once a send with it succeeds, and only that one", () => {
    const doubts = {
      beingChecked: new Set(["token-b"]),
      resumed: new Set(["token-a", "token-b"]),
      doubted: new Set(["token-a"]),
    };
    const worked = tokenWorked(doubts, "token-a");
    expect([...worked.resumed]).toEqual(["token-b"]);
    expect([...worked.doubted]).toEqual([]);
    expect([...worked.beingChecked]).toEqual(["token-b"]);
    // Refused again later, it is handled as the first time.
    expect(refusedOnSend(worked, "token-a").doubted).toBe(false);
    // Nothing known of it: the same object.
    expect(tokenWorked(worked, "token-c")).toBe(worked);
  });
});
