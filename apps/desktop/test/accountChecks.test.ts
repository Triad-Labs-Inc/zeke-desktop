import { describe, expect, it } from "vitest";
import {
  finishCheck,
  forget,
  isConfirmed,
  markSignedIn,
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

  it("keeps a confirmed token confirmed through checks again, even two at once", () => {
    const [first, checking] = startChecks(noChecks, [account]);
    // Never confirmed this run: a first check is not.
    expect(isConfirmed(checking, "token-a")).toBe(false);
    const confirmed = finishCheck(checking, "token-a", first[0]?.check ?? 0, "signed-in");
    expect(isConfirmed(confirmed, "token-a")).toBe(true);
    const [, again] = startChecks(confirmed, [account]);
    expect(statusOf(again, "token-a", true)).toBe("checking");
    expect(isConfirmed(again, "token-a")).toBe(true);
    // A second check before the first answers keeps it.
    const [second, twice] = startChecks(again, [account]);
    expect(isConfirmed(twice, "token-a")).toBe(true);
    const answered = finishCheck(twice, "token-a", second[0]?.check ?? 0, "signed-in");
    expect(isConfirmed(answered, "token-a")).toBe(true);
    // So does a new sign-in's token, confirmed when it signed in.
    const [, signedIn] = startChecks(markSignedIn(noChecks, "token-a"), [account]);
    expect(isConfirmed(signedIn, "token-a")).toBe(true);
  });

  it("ends the confirmation when a check again finds the token unreachable, dead or someone else's", () => {
    const confirmed = markSignedIn(noChecks, "token-a");
    const [started, checking] = startChecks(confirmed, [account]);
    const check = started[0]?.check ?? 0;
    const unreachable = finishCheck(checking, "token-a", check, "unreachable");
    expect(isConfirmed(unreachable, "token-a")).toBe(false);
    // A check after that starts from unreachable, not from confirmed.
    expect(isConfirmed(startChecks(unreachable, [account])[1], "token-a")).toBe(false);
    expect(isConfirmed(forget(checking, "token-a"), "token-a")).toBe(false);
    expect(isConfirmed(markWrongAccount(checking, "token-a"), "token-a")).toBe(false);
  });
});
