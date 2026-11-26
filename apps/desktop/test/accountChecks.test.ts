import { describe, expect, it } from "vitest";
import {
  finishCheck,
  forget,
  markWrongAccount,
  noChecks,
  startChecks,
  statusOf,
} from "../src/main/accounts/accountChecks.ts";

const account = { token: "token-a" };

describe("accountChecks", () => {
  it("applies only the latest check's answer", () => {
    const [first, afterFirst] = startChecks(noChecks, [account]);
    const [second, afterSecond] = startChecks(afterFirst, [account]);
    const late = finishCheck(afterSecond, "token-a", first[0]?.check ?? 0, "unreachable");
    expect(statusOf(late, "token-a", true)).toBe("checking");
    const answered = finishCheck(late, "token-a", second[0]?.check ?? 0, "signed-in");
    expect(statusOf(answered, "token-a", true)).toBe("signed-in");
  });

  it("forgetting a token cancels its check, and a late answer does not bring it back", () => {
    const [started, checking] = startChecks(noChecks, [account]);
    const forgotten = forget(checking, "token-a");
    const late = finishCheck(forgotten, "token-a", started[0]?.check ?? 0, "signed-in");
    expect(late.byToken.has("token-a")).toBe(false);
    expect(markWrongAccount(late, "token-a").byToken.has("token-a")).toBe(false);
  });

  it("keeps a token that answered for someone else signed out, and checks it no more", () => {
    const [, checking] = startChecks(noChecks, [account]);
    const wrong = markWrongAccount(checking, "token-a");
    expect(statusOf(wrong, "token-a", true)).toBe("signed-out");
    const [started, after] = startChecks(wrong, [account]);
    expect(started).toEqual([]);
    expect(statusOf(after, "token-a", true)).toBe("signed-out");
  });
});
