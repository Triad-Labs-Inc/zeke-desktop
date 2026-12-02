import { describe, expect, it } from "vitest";
import {
  limitReachedOutcome,
  makeSendPauses,
  pausedProbePause,
} from "../src/main/messages/sendPauses.ts";

/** The rules of pausing sending in a workspace (`sendPauses.ts`), through its operations. */

const key = (channelId: string, workspaceId = "engine") => ({
  accountId: "ada",
  workspaceId,
  channelId,
});

describe("the pause between the tries of a workspace whose sending is paused", () => {
  it.each([
    [1, 30_000],
    [2, 60_000],
    [3, 120_000],
    [4, 240_000],
    [5, 300_000],
    [40, 300_000],
    [0, 30_000],
  ])("before try %d is %d ms", (probes, pause) => {
    expect(pausedProbePause(probes)).toBe(pause);
  });

  it("grows with each try in a row, survives the pause ending, and starts again only after a success", () => {
    const pauses = makeSendPauses();
    pauses.pause("ada", "engine");
    expect([1, 2, 3].map(() => pauses.nextProbePause("ada", "engine"))).toEqual([
      30_000, 60_000, 120_000,
    ]);
    expect(pauses.end("ada", "engine")).toBe(true);
    pauses.pause("ada", "engine");
    expect(pauses.nextProbePause("ada", "engine")).toBe(240_000);
    pauses.noteSuccess("ada", "engine");
    expect(pauses.nextProbePause("ada", "engine")).toBe(30_000);
  });
});

describe("a message that reached its unexpected answers", () => {
  it("is not sent when another send of its workspace succeeded since its first", () => {
    expect(limitReachedOutcome(3, 2)).toBe("not-sent");
    const pauses = makeSendPauses();
    const atFirst = pauses.noteUnexpected("ada", "engine", undefined);
    // Its later answers keep the count of its first.
    expect(pauses.noteUnexpected("ada", "engine", atFirst)).toBe(atFirst);
    pauses.noteSuccess("ada", "engine");
    expect(pauses.limitReached("ada", "engine", atFirst)).toBe("not-sent");
  });

  it("pauses the workspace when none did, there", () => {
    expect(limitReachedOutcome(2, 2)).toBe("pause");
    const pauses = makeSendPauses();
    const atFirst = pauses.noteUnexpected("ada", "engine", undefined);
    // A success in another workspace says nothing of this one.
    pauses.noteSuccess("ada", "compilers");
    expect(pauses.limitReached("ada", "engine", atFirst)).toBe("pause");
  });
});

describe("the records of sending", () => {
  it("pauses and ends once, and says so", () => {
    const pauses = makeSendPauses();
    expect(pauses.end("ada", "engine")).toBe(false);
    expect(pauses.pause("ada", "engine")).toBe(true);
    expect(pauses.pause("ada", "engine")).toBe(false);
    expect(pauses.isPaused("ada", "engine")).toBe(true);
    expect(pauses.pausedIn("ada")).toEqual(["engine"]);
    expect(pauses.pausedAll()).toEqual([["ada", "engine"]]);
    expect(pauses.end("ada", "engine")).toBe(true);
    expect(pauses.pausedAll()).toEqual([]);
  });

  it("lets only a paused workspace's chosen channel start, once", () => {
    const pauses = makeSendPauses();
    expect(pauses.takeStart("ada", "engine", "general")).toBe(true);
    pauses.pause("ada", "engine");
    expect(pauses.mayFlush("ada", "engine", "general")).toBe(false);
    expect(pauses.takeStart("ada", "engine", "general")).toBe(false);
    // The channels take turns.
    const waiting = [key("general"), key("design")];
    expect(pauses.chooseNext("ada", "engine", waiting)?.channelId).toBe("general");
    expect(pauses.mayFlush("ada", "engine", "general")).toBe(true);
    expect(pauses.mayFlush("ada", "engine", "general")).toBe(true);
    expect(pauses.mayFlush("ada", "engine", "design")).toBe(false);
    expect(pauses.takeStart("ada", "engine", "general")).toBe(true);
    expect(pauses.takeStart("ada", "engine", "general")).toBe(false);
    expect(pauses.chooseNext("ada", "engine", waiting)?.channelId).toBe("design");
    // A choice that started nothing is forgotten.
    pauses.clearChoice("ada", "engine");
    expect(pauses.mayFlush("ada", "engine", "design")).toBe(false);
    // The person's Try again chooses its channel.
    pauses.choose("ada", "engine", "general");
    expect(pauses.takeStart("ada", "engine", "general")).toBe(true);
    // Another workspace, and another account, are not paused.
    expect(pauses.takeStart("ada", "compilers", "general")).toBe(true);
    expect(pauses.takeStart("grace", "engine", "general")).toBe(true);
    // Nothing is chosen where sending is not paused.
    expect(pauses.chooseNext("ada", "compilers", [key("general", "compilers")])).toBeUndefined();
  });

  it("forgets the accounts that are gone, and says which paused workspaces went", () => {
    const pauses = makeSendPauses();
    pauses.pause("ada", "engine");
    pauses.pause("grace", "engine");
    pauses.noteSuccess("grace", "compilers");
    expect(pauses.forgetAccountsExcept(new Set(["ada"]))).toEqual([["grace", "engine"]]);
    expect(pauses.isPaused("grace", "engine")).toBe(false);
    expect(pauses.isPaused("ada", "engine")).toBe(true);
  });
});
