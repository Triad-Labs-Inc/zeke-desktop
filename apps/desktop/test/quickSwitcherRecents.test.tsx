// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyView, emptyWorkspaces } from "./fakeZeke.tsx";
import {
  clearRecentSearches,
  noRecents,
  parseQuickSwitcherRecents,
  pruneQuickSwitcherRecents,
  readQuickSwitcherRecents,
  recentChannelsLimit,
  recentSearchesLimit,
  recordChannelVisit,
  recordRecentSearch,
  removeRecentSearch,
} from "../src/renderer/lib/quickSwitcherRecents.ts";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("parseQuickSwitcherRecents", () => {
  it("reads empty lists from anything that is not what was written", () => {
    expect(parseQuickSwitcherRecents(null)).toEqual(noRecents);
    expect(parseQuickSwitcherRecents("{not json")).toEqual(noRecents);
    expect(parseQuickSwitcherRecents("[1,2]")).toEqual(noRecents);
    expect(parseQuickSwitcherRecents('{"channelIds":"c-1","searches":[3,null]}')).toEqual(
      noRecents,
    );
  });

  it("keeps the strings, each once, within the limits", () => {
    const many = Array.from({ length: 30 }, (_, index) => `c-${index}`);
    const parsed = parseQuickSwitcherRecents(
      JSON.stringify({
        channelIds: ["c-1", "c-1", 7, ...many],
        searches: ["deploy", " ", "deploy"],
        docIds: [],
      }),
    );
    expect(parsed.channelIds[0]).toBe("c-1");
    expect(parsed.channelIds).toHaveLength(recentChannelsLimit);
    expect(parsed.searches).toEqual(["deploy"]);
  });
});

describe("The switcher's recents", () => {
  it("keep each workspace of each account apart", () => {
    recordChannelVisit("u-ada", "w-engine", "c-design");
    recordChannelVisit("u-ada", "w-compilers", "c-lexers");
    recordChannelVisit("u-grace", "w-engine", "c-ideas");
    recordRecentSearch("u-ada", "w-engine", "  deploy  ");

    expect(readQuickSwitcherRecents("u-ada", "w-engine")).toEqual({
      channelIds: ["c-design"],
      searches: ["deploy"],
      docIds: [],
    });
    expect(readQuickSwitcherRecents("u-ada", "w-compilers").channelIds).toEqual(["c-lexers"]);
    expect(readQuickSwitcherRecents("u-grace", "w-engine")).toEqual({
      channelIds: ["c-ideas"],
      searches: [],
      docIds: [],
    });
  });

  it("put the newest first, each once, and drop the oldest past the limits", () => {
    for (let index = 0; index < recentChannelsLimit + 3; index += 1) {
      recordChannelVisit("u-ada", "w-engine", `c-${index}`);
    }
    recordChannelVisit("u-ada", "w-engine", "c-5");
    const { channelIds } = readQuickSwitcherRecents("u-ada", "w-engine");
    expect(channelIds).toHaveLength(recentChannelsLimit);
    expect(channelIds[0]).toBe("c-5");
    expect(channelIds.filter((id) => id === "c-5")).toHaveLength(1);
    expect(channelIds).not.toContain("c-0");

    for (let index = 0; index < recentSearchesLimit + 2; index += 1) {
      recordRecentSearch("u-ada", "w-engine", `query ${index}`);
    }
    recordRecentSearch("u-ada", "w-engine", "   ");
    const { searches } = readQuickSwitcherRecents("u-ada", "w-engine");
    expect(searches).toHaveLength(recentSearchesLimit);
    expect(searches[0]).toBe(`query ${recentSearchesLimit + 1}`);
  });

  it("forget one search, or all of them, and keep the channels", () => {
    recordChannelVisit("u-ada", "w-engine", "c-design");
    recordRecentSearch("u-ada", "w-engine", "deploy");
    recordRecentSearch("u-ada", "w-engine", "has:file");

    expect(removeRecentSearch("u-ada", "w-engine", "deploy").searches).toEqual(["has:file"]);
    expect(clearRecentSearches("u-ada", "w-engine")).toEqual({
      channelIds: ["c-design"],
      searches: [],
      docIds: [],
    });
    expect(readQuickSwitcherRecents("u-ada", "w-engine").searches).toEqual([]);
  });

  it("hold for the run when storage refuses writes, and read empty when it refuses reads", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    recordChannelVisit("u-ada", "w-full", "c-design");
    expect(readQuickSwitcherRecents("u-ada", "w-full").channelIds).toEqual(["c-design"]);

    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("SecurityError");
    });
    expect(readQuickSwitcherRecents("u-ada", "w-blocked")).toEqual(noRecents);
  });

  it("drops recents for signed-out accounts and left workspaces", () => {
    recordChannelVisit("u-ada", "w-engine", "c-design");
    recordRecentSearch("u-ada", "w-engine", "deploy");
    recordChannelVisit("u-ada", "w-left", "c-old");
    recordRecentSearch("u-gone", "w-other", "secret query");

    pruneQuickSwitcherRecents(
      {
        ...emptyView,
        accounts: [
          {
            id: "u-ada",
            name: "Ada",
            email: "ada@example.com",
            status: "signed-in",
          },
        ],
      },
      {
        ...emptyWorkspaces,
        accounts: [
          {
            accountId: "u-ada",
            status: "loaded",
            workspaces: [{ id: "w-engine", name: "Engine", role: "owner" }],
          },
        ],
        selected: { accountId: "u-ada", workspaceId: "w-engine" },
      },
    );

    expect(readQuickSwitcherRecents("u-ada", "w-engine")).toEqual({
      channelIds: ["c-design"],
      searches: ["deploy"],
      docIds: [],
    });
    expect(readQuickSwitcherRecents("u-ada", "w-left")).toEqual(noRecents);
    expect(readQuickSwitcherRecents("u-gone", "w-other")).toEqual(noRecents);
  });
});
