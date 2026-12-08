import { emptySearchQuery, parseSearchQuery } from "@zeke/shared/searchQuery";
import { describe, expect, it } from "vitest";
import {
  fileBadgeOf,
  filterTokensOf,
  fitsSearch,
  personDetailOf,
  queryWithDraft,
  recoveryActionsOf,
  resolveChannel,
  resolvePerson,
  type SearchControls,
  searchPlanOf,
  withoutFilter,
} from "../src/renderer/lib/searchResults.ts";

/*
 * The search results page's rules (`searchResults.ts`): the filter tokens
 * and taking one off, what typed text adds, resolving `in:` and `from:`,
 * what a search asks, and the ways out of no results.
 */

const messages: SearchControls = { tab: "messages", sort: "newest", fileType: "all" };
const channels = [
  { id: "c-design", name: "design" },
  { id: "d-grace", name: "Grace Hopper" },
];
const people = [
  { userId: "u-grace", name: "Grace Hopper", email: "grace@example.com" },
  { userId: "u-gracie", name: "Gracie Allen", email: null },
  { userId: "u-linus", name: "Linus Torvalds", email: "torvalds@example.com" },
  { userId: "u-pauling", name: "Linus Pauling", email: null },
];

describe("Filter tokens", () => {
  it("lists a query's operators in the box's order, and takes each off", () => {
    const query = parseSearchQuery("has:link deploy from:@Grace in:#design has:file");
    expect(filterTokensOf(query).map((token) => token.label)).toEqual([
      "in:#design",
      "from:@Grace",
      "has:file",
      "has:link",
    ]);
    expect(filterTokensOf(withoutFilter(query, "in")).map((token) => token.key)).toEqual([
      "from",
      "hasFile",
      "hasLink",
    ]);
    expect(withoutFilter(query, "hasLink").hasLink).toBe(false);
    expect(withoutFilter(query, "from").text).toBe("deploy");
  });

  it("joins operators typed in the box to the tokens, a new in: replacing the old", () => {
    const query = parseSearchQuery("in:#design has:file plans");
    expect(queryWithDraft(query, "in:#general rollback")).toEqual({
      ...emptySearchQuery,
      text: "rollback",
      inChannel: "general",
      hasFile: true,
    });
  });

  it("refuses a query longer than the server takes", () => {
    expect(fitsSearch({ ...emptySearchQuery, text: "x".repeat(200) })).toBe(true);
    expect(fitsSearch({ ...emptySearchQuery, text: "x".repeat(195), inChannel: "design" })).toBe(
      false,
    );
  });
});

describe("Resolving names", () => {
  it("finds a channel by its name in any case, waits while loading, else says so", () => {
    expect(resolveChannel(null, channels, "loaded")).toEqual({ status: "none" });
    expect(resolveChannel("#Design", channels, "loaded")).toEqual({
      status: "resolved",
      id: "c-design",
    });
    expect(resolveChannel("lab", channels, "loading")).toEqual({ status: "pending" });
    expect(resolveChannel("lab", channels, "loaded")).toEqual({
      status: "unresolved",
      name: "lab",
    });
  });

  it("finds a person as me, by whole name, by email handle, or by a first name only one has", () => {
    expect(resolvePerson("me", people, "u-ada", false)).toEqual({
      status: "resolved",
      id: "u-ada",
    });
    expect(resolvePerson("@grace hopper", people, "u-ada", false)).toEqual({
      status: "resolved",
      id: "u-grace",
    });
    expect(resolvePerson("torvalds", people, "u-ada", false)).toEqual({
      status: "resolved",
      id: "u-linus",
    });
    expect(resolvePerson("Gracie", people, "u-ada", false)).toEqual({
      status: "resolved",
      id: "u-gracie",
    });
    // A first name two people share is theirs to choose between, never the first's.
    expect(resolvePerson("Linus", people, "u-ada", false)).toEqual({
      status: "ambiguous",
      name: "Linus",
      matches: [
        { userId: "u-linus", name: "Linus Torvalds", email: "torvalds@example.com" },
        { userId: "u-pauling", name: "Linus Pauling", email: null },
      ],
    });
    expect(resolvePerson("Ada", people, "u-ada", true)).toEqual({ status: "pending" });
    expect(resolvePerson("Ada", people, "u-ada", false)).toEqual({
      status: "unresolved",
      name: "Ada",
    });
  });

  it("says when the public channels an in: may name could not load", () => {
    expect(resolveChannel("lab", channels, "unreachable")).toEqual({
      status: "unreachable",
      name: "lab",
    });
    // A channel already listed still resolves.
    expect(resolveChannel("design", channels, "unreachable")).toEqual(resolved("c-design"));
    expect(
      searchPlanOf(
        parseSearchQuery("in:#lab deploy"),
        messages,
        { status: "unreachable", name: "lab" },
        none,
      ),
    ).toEqual({ kind: "channels-unreachable", label: "in:#lab" });
  });

  it("never picks one of two people with the same whole name, unless one was picked by id", () => {
    const alex = { userId: "u-alex-1", name: "Alex Rivera", email: "alex@example.com" };
    const otherAlex = { userId: "u-alex-2", name: "Alex Rivera", email: "arivera@example.com" };
    const grace = { userId: "u-grace", name: "Grace Hopper", email: "grace@example.com" };
    const twins = [alex, otherAlex, ...people];
    const ambiguous = resolvePerson("Alex Rivera", twins, "u-ada", false);
    expect(ambiguous).toEqual({
      status: "ambiguous",
      name: "Alex Rivera",
      matches: [alex, otherAlex],
    });
    expect(searchPlanOf(parseSearchQuery("from:@Alex Rivera"), messages, none, ambiguous)).toEqual({
      kind: "ambiguous-author",
      name: "Alex Rivera",
      label: "from:@Alex Rivera",
      matches: [alex, otherAlex],
    });
    expect(
      resolvePerson("alex rivera", twins, "u-ada", false, {
        name: "Alex Rivera",
        userId: "u-alex-2",
      }),
    ).toEqual(resolved("u-alex-2"));
    // A pin for another name, or for someone no longer known, is not used.
    expect(
      resolvePerson("Alex Rivera", twins, "u-ada", false, { name: "Grace", userId: "u-alex-2" }),
    ).toEqual(ambiguous);
    expect(
      resolvePerson("Alex Rivera", twins, "u-ada", false, {
        name: "Alex Rivera",
        userId: "u-gone",
      }),
    ).toEqual(ambiguous);
    // Their emails tell them apart; a name only one has needs nothing.
    expect(personDetailOf(otherAlex, twins)).toBe("arivera@example.com");
    expect(personDetailOf(grace, twins)).toBeNull();
  });
});

const resolved = (id: string) => ({ status: "resolved", id }) as const;
const none = { status: "none" } as const;

describe("What a search asks", () => {
  it("asks with the resolved ids, the filters and the sort on Messages", () => {
    const plan = searchPlanOf(
      parseSearchQuery("in:#design from:@Grace has:link deploy"),
      { ...messages, sort: "relevant" },
      resolved("c-design"),
      resolved("u-grace"),
    );
    expect(plan.kind === "search" ? plan.options : null).toEqual({
      q: "deploy",
      tab: "messages",
      channelId: "c-design",
      authorUserId: "u-grace",
      hasLink: true,
      sort: "relevant",
    });
  });

  it("keeps the file type on Files only, and leaves filters out of Channels and People", () => {
    const query = parseSearchQuery("in:#design deploy has:file");
    const files = searchPlanOf(
      query,
      { tab: "files", sort: "newest", fileType: "pdf" },
      resolved("c-design"),
      none,
    );
    expect(files.kind === "search" ? files.options : null).toEqual({
      q: "deploy",
      tab: "files",
      channelId: "c-design",
      hasFile: true,
      sort: "newest",
      fileType: "pdf",
    });
    const peopleTab = searchPlanOf(
      query,
      { ...messages, tab: "people" },
      { status: "unresolved", name: "design" },
      none,
    );
    expect(peopleTab.kind === "search" ? peopleTab.options : null).toEqual({
      q: "deploy",
      tab: "people",
    });
  });

  it("never searches without a name that matches nothing, waits while one resolves, and asks nothing with nothing to find", () => {
    const query = parseSearchQuery("from:@Linus deploy");
    expect(searchPlanOf(query, messages, none, { status: "unresolved", name: "Linus" })).toEqual({
      kind: "unresolved",
      filter: "from",
      label: "from:@Linus",
    });
    expect(searchPlanOf(query, messages, none, { status: "pending" })).toEqual({
      kind: "pending",
    });
    expect(searchPlanOf(emptySearchQuery, messages, none, none)).toEqual({ kind: "empty" });
  });

  it("gives the same key to the same search, and another to another", () => {
    const query = parseSearchQuery("deploy");
    const once = searchPlanOf(query, messages, none, none);
    const again = searchPlanOf(query, messages, none, none);
    const sorted = searchPlanOf(query, { ...messages, sort: "relevant" }, none, none);
    expect(once.kind === "search" && again.kind === "search" && once.key === again.key).toBe(true);
    expect(once.kind === "search" && sorted.kind === "search" && once.key !== sorted.key).toBe(
      true,
    );
  });
});

describe("Ways out of no results", () => {
  it("offers to remove each filter, reset the type, and search messages instead", () => {
    const query = parseSearchQuery("in:#design has:file deploy");
    expect(
      recoveryActionsOf(query, { tab: "files", sort: "newest", fileType: "image" }).map(
        (action) => action.label,
      ),
    ).toEqual([
      "Remove in:#design filter",
      "Remove has:file filter",
      "Reset file type",
      "Search messages instead",
    ]);
    expect(recoveryActionsOf(query, { ...messages, tab: "people" })).toEqual([
      { kind: "messages", label: "Search messages instead" },
    ]);
    expect(recoveryActionsOf(parseSearchQuery("deploy"), messages)).toEqual([]);
  });
});

describe("Words", () => {
  it("badges a file by its short extension, else by its kind", () => {
    expect(fileBadgeOf("plan.pdf", "pdf")).toBe("PDF");
    expect(fileBadgeOf("data.json", "other")).toBe("JSON");
    expect(fileBadgeOf("archive.backup", "other")).toBe("FILE");
    expect(fileBadgeOf("README", "other")).toBe("FILE");
    expect(fileBadgeOf("clip.webm", "video")).toBe("WEBM");
  });
});
