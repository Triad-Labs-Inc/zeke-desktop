import { describe, expect, it } from "vitest";
import {
  activeMatchIndex,
  findMatches,
  findNeedle,
  matchCounter,
  scopeLabel,
  stepMatch,
  workspaceSearchOf,
} from "../src/renderer/lib/inChannelFind.ts";

/*
 * Find in the channel's rules (`inChannelFind.ts`): which loaded messages
 * match, the match stepped to, stepping round, the counter, and what
 * "Search the workspace" hands on.
 */

const message = (
  id: string,
  text: string,
  extra: { deleted?: boolean; history?: boolean } = {},
) => ({
  id,
  text,
  deleted: extra.deleted ?? false,
  isHistoryLine: extra.history ?? false,
});

describe("Matching", () => {
  it("matches in any case with spaces as one, oldest first, never a deleted message or a history line", () => {
    const loaded = [
      message("m-1", "Deploy is  scheduled"),
      message("m-2", "Lunch?"),
      message("m-3", "", { deleted: true }),
      message("m-4", "Ada added the deploy bot", { history: true }),
      message("m-5", "rolling back the DEPLOY IS done"),
    ];
    expect(findMatches(loaded, "  deploy   is ")).toEqual(["m-1", "m-5"]);
    expect(findMatches(loaded, "   ")).toEqual([]);
    expect(findNeedle(" Deploy\tNow ")).toBe("deploy now");
  });
});

describe("The match stepped to", () => {
  const matches = ["m-1", "m-3", "m-5"];

  it("starts at the newest, and stays on its message as older matches load above", () => {
    expect(activeMatchIndex(matches, null)).toBe(2);
    expect(activeMatchIndex(matches, "m-3")).toBe(1);
    expect(activeMatchIndex(["m--2", "m--1", ...matches], "m-3")).toBe(3);
  });

  it("goes back to the newest once its message no longer matches, and is -1 with none", () => {
    expect(activeMatchIndex(matches, "m-4")).toBe(2);
    expect(activeMatchIndex([], null)).toBe(-1);
  });

  it("steps round at either end", () => {
    expect(stepMatch(2, 3, 1)).toBe(0);
    expect(stepMatch(0, 3, -1)).toBe(2);
    expect(stepMatch(1, 3, -1)).toBe(0);
    expect(stepMatch(0, 0, 1)).toBe(0);
  });
});

describe("Words", () => {
  it("counts from 1, says 0 of 0 for none, and nothing while the box is empty", () => {
    expect(matchCounter("deploy", 2, 3)).toBe("3 of 3");
    expect(matchCounter("deploy", 0, 0)).toBe("0 of 0");
    expect(matchCounter("  ", 0, 3)).toBe("");
  });

  it("names where it looks, and hands the words on in that channel or conversation", () => {
    const design = { name: "design", isConversation: false };
    const grace = { name: "Grace Hopper", isConversation: true };
    expect(scopeLabel(design)).toBe("in:#design");
    expect(scopeLabel(grace)).toBe("in:Grace Hopper");
    expect(workspaceSearchOf(design, "  deploy ")).toBe("in:#design deploy");
  });
});
