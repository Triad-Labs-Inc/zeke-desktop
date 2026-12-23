import { parseSearchQuery, searchTextParts } from "@zeke/shared/searchQuery";
import { describe, expect, it } from "vitest";
import { createApiClient } from "../src/lib/apiClient.ts";
import { type MessageTarget, targetNotice } from "../src/lib/messageModel.ts";
import {
  appendedHits,
  blockedNoticeOf,
  filterTokensOf,
  messageTargetOf,
  namedChannelsOf,
  needsPublicChannels,
  noResultsText,
  personDetailOf,
  recoveryActionsOf,
  resolveChannel,
  resolvePerson,
  scopedSearchPlanOf,
  type SearchPersonName,
  type SearchScope,
  searchFailureSentence,
  searchHitKey,
  searchHitPath,
  searchPeopleOf,
  searchPlanOf,
  searchRowOf,
  searchTabOptions,
  tabFilterTokensOf,
  textWithAuthor,
  textWithHasFilter,
  textWithOperatorStarted,
  textWithoutFilter,
} from "../src/lib/searchModel.ts";
import {
  type Channel,
  type Member,
  readSearchHit,
  type SearchHit,
  type WorkspaceRole,
} from "../src/lib/wire.ts";
import { createSearchController, searchDebounceMs } from "../src/state/searchController.ts";
import type { WorkspaceSnapshot } from "../src/state/workspaceController.ts";
import { adaInAcme, fakeHub, serverOrigin, workspaceSnapshot } from "./chatServer.ts";
import { localTime, uuidOf } from "./chatSamples.ts";
import { acmeWorkspace, ada, bram, designWorkspace, fakeClock, json, settle } from "./fakes.ts";
import { bramDm, designChannel, generalChannel, partnersChannel } from "./shellSamples.ts";

// ---------------------------------------------------------------------------
// Samples.

const member = (
  userId: string,
  name: string,
  email: string,
  role: WorkspaceRole = "member",
): Member => ({
  _tag: "Member",
  userId,
  name,
  email,
  image: null,
  role,
  accessEndsAt: null,
  joinedAt: "2026-01-01T00:00:00.000Z",
});

const members: ReadonlyArray<Member> = [
  member(ada.id, ada.name, ada.email, "owner"),
  member(bram.id, bram.name, bram.email),
  member("grace1", "Grace Hopper", "hopper@navy.example"),
  member("grace2", "Grace Hopper", "ghopper@acme.example"),
  member("lin1", "Lin Chen", "lchen@acme.example"),
];

const people: ReadonlyArray<SearchPersonName> = members.map(({ userId, name, email }) => ({
  userId,
  name,
  email,
}));

/** A public channel Ada is not in, which only `public-channels` lists. */
const lobbyChannel = {
  ...partnersChannel,
  id: "9a4b5c6d-7e8f-4a9b-8c0d-3e4f5a6b7c8d",
  name: "lobby",
  slack: null,
  isInChannel: false,
};

const messageHit = (n: number, text = `Message ${n}`, change: Record<string, unknown> = {}) => ({
  _tag: "SearchMessageHit",
  messageId: uuidOf(n, 1),
  sequence: n,
  parentMessageId: null,
  channelId: generalChannel.id,
  channelKind: "channel",
  channelName: "general",
  channelVisibility: "public",
  people: [],
  slackPeople: [],
  author: { _tag: "Person", userId: bram.id, name: bram.name, image: null },
  slackAuthor: null,
  excerpt: text,
  excerptCutBefore: false,
  excerptCut: false,
  createdAt: localTime(10, n),
  replyCount: 0,
  fileCount: 0,
  hasLink: false,
  ...change,
});

const hitOf = (body: unknown): SearchHit => {
  const hit = readSearchHit(body);
  if (hit === undefined) {
    throw new Error("A valid hit was expected.");
  }
  return hit;
};

// ---------------------------------------------------------------------------
// The model.

describe("search model: filters in the box", () => {
  it("lists the operators as chips and takes each one off", () => {
    const text = 'deploy in:#design from:@"Grace Hopper" has:file has:link';
    expect(filterTokensOf(parseSearchQuery(text)).map(({ key, label }) => [key, label])).toEqual([
      ["in", "in:#design"],
      ["from", "from:@Grace Hopper"],
      ["hasFile", "has:file"],
      ["hasLink", "has:link"],
    ]);
    expect(textWithoutFilter(text, "in")).toBe('from:@"Grace Hopper" has:file has:link deploy');
    expect(textWithoutFilter(text, "from")).toBe("in:#design has:file has:link deploy");
    expect(textWithoutFilter(text, "hasFile")).toBe(
      'in:#design from:@"Grace Hopper" has:link deploy',
    );
    expect(textWithoutFilter("has:link", "hasLink")).toBe("");
  });

  it("turns has: filters on and off, sets the author, and starts an operator to type", () => {
    expect(textWithHasFilter("deploy", "hasFile", true)).toBe("has:file deploy");
    expect(textWithHasFilter("has:file has:link deploy", "hasFile", false)).toBe("has:link deploy");
    expect(textWithAuthor("from:@gra deploy", "Grace Hopper")).toBe('from:@"Grace Hopper" deploy');
    expect(textWithOperatorStarted("", "in")).toBe("in:#");
    expect(textWithOperatorStarted("deploy  ", "from")).toBe("deploy from:@");
    // Started twice, it is still one.
    expect(textWithOperatorStarted("deploy from:@", "from")).toBe("deploy from:@");
    expect(textWithOperatorStarted("in:#", "in")).toBe("in:#");
    // An operator with no name yet searches nothing for it.
    expect(parseSearchQuery(textWithOperatorStarted("deploy", "in"))).toMatchObject({
      text: "deploy",
      inChannel: null,
    });
  });
});

describe("search model: resolving in: and from:", () => {
  const named = namedChannelsOf(
    {
      channels: [generalChannel, designChannel] as ReadonlyArray<Channel>,
      conversations: [bramDm],
      publicChannels: [generalChannel, lobbyChannel] as ReadonlyArray<Channel>,
    },
    ada.id,
  );

  it("names channels by name, conversations by title and public channels once each", () => {
    expect(named.map(({ name }) => name)).toEqual(["general", "design", "Bram", "lobby"]);
  });

  it("resolves a channel in any case, with or without #, and waits while channels load", () => {
    expect(resolveChannel(null, named, "loaded")).toEqual({ status: "none" });
    expect(resolveChannel("Design", named, "loaded")).toEqual({
      status: "resolved",
      id: designChannel.id,
    });
    expect(resolveChannel("#bram", named, "loaded")).toEqual({ status: "resolved", id: bramDm.id });
    expect(resolveChannel("random", named, "loading")).toEqual({ status: "pending" });
    expect(resolveChannel("random", named, "unreachable")).toEqual({
      status: "unreachable",
      name: "random",
    });
    expect(resolveChannel("random", named, "loaded")).toEqual({
      status: "unresolved",
      name: "random",
    });
    // A match counts even while other channels still load.
    expect(resolveChannel("general", named, "loading")).toMatchObject({ status: "resolved" });
  });

  it("loads public channels only for a name not listed, and never for a guest", () => {
    expect(needsPublicChannels(null, named, "member")).toBe(false);
    expect(needsPublicChannels("design", named, "member")).toBe(false);
    expect(needsPublicChannels("random", named, "member")).toBe(true);
    expect(needsPublicChannels("random", named, null)).toBe(false);
    expect(needsPublicChannels("random", named, "guest")).toBe(false);
  });

  it("resolves me, a whole name, an email name and a first name, and never guesses between two", () => {
    expect(resolvePerson("me", people, ada.id, false)).toEqual({ status: "resolved", id: ada.id });
    expect(resolvePerson("@ME", people, ada.id, false)).toEqual({
      status: "resolved",
      id: ada.id,
    });
    expect(resolvePerson("bram", people, ada.id, false)).toEqual({
      status: "resolved",
      id: bram.id,
    });
    expect(resolvePerson("lchen", people, ada.id, false)).toEqual({
      status: "resolved",
      id: "lin1",
    });
    expect(resolvePerson("lin", people, ada.id, false)).toEqual({
      status: "resolved",
      id: "lin1",
    });
    expect(resolvePerson("ghopper", people, ada.id, false)).toEqual({
      status: "resolved",
      id: "grace2",
    });
    const ambiguous = resolvePerson("Grace Hopper", people, ada.id, false);
    expect(ambiguous).toMatchObject({ status: "ambiguous", name: "Grace Hopper" });
    expect(ambiguous.status === "ambiguous" ? ambiguous.matches.map((p) => p.userId) : []).toEqual([
      "grace1",
      "grace2",
    ]);
    expect(resolvePerson("grace", people, ada.id, false)).toMatchObject({ status: "ambiguous" });
    // The person picked from the chooser, while the box still names them.
    expect(
      resolvePerson("grace hopper", people, ada.id, false, {
        name: "Grace Hopper",
        userId: "grace2",
      }),
    ).toEqual({ status: "resolved", id: "grace2" });
    // A pick of someone no longer listed does not count.
    expect(
      resolvePerson("Grace Hopper", people, ada.id, false, { name: "Grace Hopper", userId: "x" }),
    ).toMatchObject({ status: "ambiguous" });
    expect(resolvePerson("nobody", people, ada.id, true)).toEqual({ status: "pending" });
    expect(resolvePerson("nobody", people, ada.id, false)).toEqual({
      status: "unresolved",
      name: "nobody",
    });
  });

  it("tells people with the same name apart by email, and lists conversation people too", () => {
    const [grace1, grace2] = people.filter(({ name }) => name === "Grace Hopper");
    if (grace1 === undefined || grace2 === undefined) {
      throw new Error("Two Graces expected.");
    }
    expect(personDetailOf(grace1, people)).toBe("hopper@navy.example");
    expect(personDetailOf(people[1] ?? grace1, people)).toBeNull();
    const extra = searchPeopleOf(members.slice(0, 1), [bramDm]);
    expect(extra).toEqual([
      { userId: ada.id, name: ada.name, email: ada.email },
      { userId: bram.id, name: bram.name, email: null },
    ]);
  });
});

describe("search model: what a search asks", () => {
  const none = { status: "none" } as const;
  const controls = { tab: "messages", sort: "newest", fileType: "all" } as const;

  it("asks nothing on Messages and Files without words or filters, but lists Channels and People", () => {
    const empty = parseSearchQuery("   ");
    expect(searchPlanOf(empty, controls, none, none)).toEqual({ kind: "empty" });
    expect(searchPlanOf(empty, { ...controls, tab: "files" }, none, none)).toEqual({
      kind: "empty",
    });
    expect(searchPlanOf(empty, { ...controls, tab: "channels" }, none, none)).toMatchObject({
      kind: "search",
      options: { tab: "channels" },
    });
  });

  it("asks with ids, flags, sort and type only where they apply", () => {
    const query = parseSearchQuery("in:#design from:@bram has:file has:link ship it");
    const channel = { status: "resolved", id: designChannel.id } as const;
    const person = { status: "resolved", id: bram.id } as const;
    expect(
      searchPlanOf(query, { tab: "files", sort: "relevant", fileType: "pdf" }, channel, person),
    ).toMatchObject({
      kind: "search",
      options: {
        q: "ship it",
        tab: "files",
        channelId: designChannel.id,
        authorUserId: bram.id,
        hasFile: true,
        hasLink: true,
        sort: "relevant",
        fileType: "pdf",
      },
    });
    const messages = searchPlanOf(query, { ...controls, fileType: "pdf" }, channel, person);
    expect(messages.kind === "search" ? messages.options : {}).not.toHaveProperty("fileType");
    const peopleTab = searchPlanOf(
      query,
      { tab: "people", sort: "relevant", fileType: "pdf" },
      { status: "unresolved", name: "x" },
      { status: "ambiguous", name: "y", matches: [] },
    );
    // Channels and People take no filters, so names that do not resolve never stop them.
    expect(peopleTab).toEqual({
      kind: "search",
      key: JSON.stringify({ q: "ship it", tab: "people" }),
      options: { q: "ship it", tab: "people" },
    });
  });

  it("stops at a filter that names nothing, too many, or what could not load", () => {
    const query = parseSearchQuery("in:#x from:@y deploy");
    expect(searchPlanOf(query, controls, { status: "unresolved", name: "x" }, none)).toEqual({
      kind: "unresolved",
      filter: "in",
      label: "in:#x",
    });
    expect(searchPlanOf(query, controls, { status: "unreachable", name: "x" }, none)).toEqual({
      kind: "channels-unreachable",
      label: "in:#x",
    });
    expect(searchPlanOf(query, controls, none, { status: "unresolved", name: "y" })).toEqual({
      kind: "unresolved",
      filter: "from",
      label: "from:@y",
    });
    const ambiguous = searchPlanOf(query, controls, none, {
      status: "ambiguous",
      name: "y",
      matches: people.slice(2, 4),
    });
    expect(ambiguous).toMatchObject({ kind: "ambiguous-author", name: "y", label: "from:@y" });
    expect(searchPlanOf(query, controls, { status: "pending" }, none)).toEqual({
      kind: "pending",
    });
    expect(blockedNoticeOf(ambiguous)).toBe(
      "More than one person matches from:@y. Choose who you mean.",
    );
    expect(blockedNoticeOf({ kind: "unresolved", filter: "in", label: "in:#x" })).toBe(
      "No channel you can search matches in:#x.",
    );
    expect(blockedNoticeOf({ kind: "empty" })).toBeNull();
  });
});

const targetAt = (status: MessageTarget["status"]) => ({ messageId: uuidOf(1, 1), status });

describe("search model: tabs", () => {
  it("offers every tab in the desktop app's order, Docs included", () => {
    expect(searchTabOptions.map((option) => option.label)).toEqual([
      "Messages",
      "Docs",
      "Files",
      "Channels",
      "People",
    ]);
  });
});

const docHit = (change: Record<string, unknown> = {}) =>
  hitOf({
    _tag: "SearchDocHit",
    docId: uuidOf(1, 8),
    title: "January board update",
    ownerId: bram.id,
    ownerName: bram.name,
    isOwner: false,
    isShared: true,
    role: "edit",
    sharedChannelNames: ["launch"],
    excerpt: "The board wants activation numbers first",
    excerptCutBefore: true,
    excerptCut: true,
    editedAt: localTime(0),
    updatedAt: localTime(0),
    ...change,
  });

describe("search model: docs (Paper M24)", () => {
  const context = {
    viewerId: ada.id,
    now: Date.parse(localTime(0)) + 2 * 60_000,
    parts: searchTextParts("board"),
    nameOf: () => undefined,
  };

  it("opens a doc found in the doc screen", () => {
    expect(searchHitKey(docHit())).toBe(`doc:${uuidOf(1, 8)}`);
    expect(searchHitPath(docHit())).toBe(`/doc/${uuidOf(1, 8)}`);
  });

  it("shows its title marked, where it lives, whose it is, when it changed, and its text", () => {
    const row = searchRowOf(docHit(), context);
    expect(row.title).toBe("January board update");
    expect(row.segments).toEqual([
      { text: "January ", matched: false },
      { text: "board", matched: true },
      { text: " update", matched: false },
    ]);
    expect(row.detail).toBe(`#launch · ${bram.name} · Edited 2m ago`);
    expect(row.excerptSegments?.map(({ text }) => text).join("")).toBe(
      "…The board wants activation numbers first…",
    );
    expect(row.excerptSegments?.some((segment) => segment.matched)).toBe(true);
    expect(row.timeLabel).toBeNull();
    expect(row.accessibilityLabel).toBe(
      `Doc January board update, #launch, ${bram.name}, Edited 2m ago, …The board wants activation numbers first…`,
    );
    // The person's own Private doc, untitled, with no text matched.
    const own = searchRowOf(
      docHit({
        title: "",
        isOwner: true,
        isShared: false,
        sharedChannelNames: [],
        excerpt: "",
        excerptCutBefore: false,
        excerptCut: false,
      }),
      context,
    );
    expect(own).toMatchObject({ title: "Untitled", detail: "Private · Edited 2m ago" });
    expect(own.excerptSegments).toBeNull();
    expect(searchRowOf(docHit({ sharedChannelNames: [] }), context).detail).toBe(
      `Shared · ${bram.name} · Edited 2m ago`,
    );
  });

  it("takes in: and from: on Docs, never has:, and offers no has: to remove", () => {
    const query = parseSearchQuery("in:#design from:@Bram has:file board");
    expect(
      recoveryActionsOf(query, { tab: "docs", sort: "newest", fileType: "all" }).map(
        ({ label }) => label,
      ),
    ).toEqual([
      "Remove in:#design",
      "Remove from:@Bram",
      "Search messages instead",
      "Clear search",
    ]);
    // Its chips leave `has:` out too; Messages and Files keep it; Channels show none.
    expect(tabFilterTokensOf(query, "docs").map(({ label }) => label)).toEqual([
      "in:#design",
      "from:@Bram",
    ]);
    expect(tabFilterTokensOf(query, "messages").map(({ key }) => key)).toEqual([
      "in",
      "from",
      "hasFile",
    ]);
    expect(tabFilterTokensOf(query, "channels")).toEqual([]);
    const plan = searchPlanOf(
      parseSearchQuery("has:link board"),
      { tab: "docs", sort: "relevant", fileType: "all" },
      { status: "none" },
      { status: "none" },
    );
    expect(plan).toMatchObject({
      kind: "search",
      options: { q: "board", tab: "docs", sort: "relevant" },
    });
    expect(plan.kind === "search" ? plan.options.hasLink : undefined).toBeUndefined();
  });
});

describe("search model: hits", () => {
  it("keys hits by kind and id, and appends a page without listing a hit twice", () => {
    const one = hitOf(messageHit(1));
    const two = hitOf(messageHit(2));
    const three = hitOf(messageHit(3));
    expect(searchHitKey(one)).toBe(`message:${uuidOf(1, 1)}`);
    expect(appendedHits([one, two], [two, three, three]).map(searchHitKey)).toEqual(
      [one, two, three].map(searchHitKey),
    );
    const loaded = [one];
    expect(appendedHits(loaded, [one])).toBe(loaded);
  });

  it("opens a reply's thread, a parent's thread, a channel, or nothing for a person", () => {
    const channel = `/channel/${generalChannel.id}`;
    // A top-level message without replies opens its channel at the message.
    expect(searchHitPath(hitOf(messageHit(1)))).toBe(`${channel}?messageId=${uuidOf(1, 1)}`);
    // A parent opens its thread, where it is at the top.
    expect(searchHitPath(hitOf(messageHit(1, "x", { replyCount: 2 })))).toBe(
      `${channel}/thread/${uuidOf(1, 1)}`,
    );
    // A reply opens its thread at the reply, with the sequence thread pages read by.
    expect(searchHitPath(hitOf(messageHit(3, "x", { parentMessageId: uuidOf(2, 1) })))).toBe(
      `${channel}/thread/${uuidOf(2, 1)}?messageId=${uuidOf(3, 1)}&sequence=3`,
    );
    const file = {
      ...messageHit(4),
      _tag: "SearchFileHit",
      fileId: uuidOf(1, 7),
      name: "plan.pdf",
      kind: null,
      media: "pdf",
      fileType: "pdf",
      size: 10,
      hasPreview: false,
    };
    // A file opens at its message, in the channel or in the thread.
    expect(searchHitPath(hitOf(file))).toBe(`${channel}?messageId=${uuidOf(4, 1)}`);
    expect(searchHitPath(hitOf({ ...file, parentMessageId: uuidOf(2, 1) }))).toBe(
      `${channel}/thread/${uuidOf(2, 1)}?messageId=${uuidOf(4, 1)}&sequence=4`,
    );
    expect(
      searchHitPath(
        hitOf({
          _tag: "SearchChannelHit",
          channelId: lobbyChannel.id,
          name: "lobby",
          visibility: "public",
          isGeneral: false,
          isMember: false,
          memberCount: 3,
          createdAt: localTime(9),
        }),
      ),
    ).toBe(`/channel/${lobbyChannel.id}`);
    expect(
      searchHitPath(
        hitOf({
          _tag: "SearchPersonHit",
          userId: bram.id,
          name: bram.name,
          image: null,
          role: "member",
          isSelf: false,
        }),
      ),
    ).toBeNull();
  });

  it("reads the message a route opens at, and never trusts a malformed one", () => {
    const id = uuidOf(3, 1);
    const path = searchHitPath(hitOf(messageHit(3, "x", { parentMessageId: uuidOf(2, 1) })));
    const query = new URLSearchParams(path?.split("?")[1] ?? "");
    expect(messageTargetOf(query.get("messageId"), query.get("sequence"))).toEqual({
      messageId: id,
      sequence: 3,
    });
    expect(messageTargetOf(id, undefined)).toEqual({ messageId: id, sequence: null });
    expect(messageTargetOf([id, uuidOf(4, 1)], ["7", "8"])).toEqual({ messageId: id, sequence: 7 });
    // A sequence that is not a positive whole number is left out; the message still opens.
    for (const sequence of ["0", "-3", "1.5", "1e3", " 4", "abc", "", "99999999999999999"]) {
      expect(messageTargetOf(id, sequence)).toEqual({ messageId: id, sequence: null });
    }
    // A message id that is not a UUID names no message.
    for (const messageId of [undefined, null, "", "not-a-uuid", `${id}/../x`, 42, []]) {
      expect(messageTargetOf(messageId, "3")).toBeNull();
    }
  });

  it("says why a screen could not show the message it opened at, and nothing otherwise", () => {
    expect(targetNotice(targetAt("missing"))).toBe(
      "That message isn't here any more. It may have been deleted.",
    );
    expect(targetNotice(targetAt("far"))).toBe(
      "That message is further back. Scroll up to find it.",
    );
    for (const status of ["seeking", "found", "failed"] as const) {
      expect(targetNotice(targetAt(status))).toBeNull();
    }
    expect(targetNotice(null)).toBeNull();
  });

  it("writes rows with highlights on what the words matched, names for mentions, and cut marks", () => {
    const context = {
      viewerId: ada.id,
      now: Date.parse(localTime(10, 30)),
      parts: searchTextParts("dep ada"),
      nameOf: (userId: string) => (userId === ada.id ? "Ada" : undefined),
    };
    const row = searchRowOf(
      hitOf(
        messageHit(5, "ask <@adaUser01> to deploy", {
          excerptCutBefore: true,
          excerptCut: true,
          parentMessageId: uuidOf(1, 1),
          fileCount: 2,
        }),
      ),
      context,
    );
    expect(row.title).toBe("Bram");
    expect(row.segments).toEqual([
      { text: "…ask @", matched: false },
      { text: "Ada", matched: true },
      { text: " to ", matched: false },
      { text: "dep", matched: true },
      { text: "loy…", matched: false },
    ]);
    expect(row.detail).toBe("#general · In a thread · 2 files");
    expect(row.timeLabel).toBe("25m");
    expect(row.accessibilityLabel).toContain("…ask @Ada to deploy…");

    const channel = searchRowOf(
      hitOf({
        _tag: "SearchChannelHit",
        channelId: lobbyChannel.id,
        name: "deploys",
        visibility: "private",
        isGeneral: false,
        isMember: false,
        memberCount: 1,
        createdAt: localTime(9),
      }),
      context,
    );
    expect(channel.segments).toEqual([
      { text: "#", matched: false },
      { text: "dep", matched: true },
      { text: "loys", matched: false },
    ]);
    expect(channel.detail).toBe("Private · 1 member · Not joined");

    const self = searchRowOf(
      hitOf({
        _tag: "SearchPersonHit",
        userId: ada.id,
        name: "Ada",
        image: null,
        role: "owner",
        isSelf: true,
      }),
      context,
    );
    expect(self.detail).toBe("You · Owner");
    expect(self.accessibilityLabel).toContain("Opens your notes");

    const shared = searchRowOf(hitOf(messageHit(6, "", { fileCount: 1 })), context);
    expect(shared.segments).toEqual([{ text: "Shared a file", matched: false }]);
  });

  it("offers ways out of no results, and says what was not found", () => {
    const query = parseSearchQuery("in:#design has:file deploy");
    expect(
      recoveryActionsOf(query, { tab: "files", sort: "newest", fileType: "pdf" }).map(
        ({ label }) => label,
      ),
    ).toEqual([
      "Remove in:#design",
      "Remove has:file",
      "Show all files",
      "Search messages instead",
      "Clear search",
    ]);
    expect(
      recoveryActionsOf(query, { tab: "people", sort: "newest", fileType: "all" }).map(
        ({ kind }) => kind,
      ),
    ).toEqual(["messages", "clear"]);
    expect(
      recoveryActionsOf(parseSearchQuery(""), { tab: "channels", sort: "newest", fileType: "all" }),
    ).toEqual([{ kind: "messages", label: "Search messages instead" }]);
    expect(noResultsText(query, "messages")).toEqual({
      title: "No messages match “deploy”",
      body: "Try other words, or fewer filters.",
    });
    expect(noResultsText(parseSearchQuery(""), "people").title).toBe("No people found");
  });

  it("words a refused search as a search, not a workspace name", () => {
    expect(
      searchFailureSentence({ kind: "refused", tag: "InvalidWorkspaceRequest", status: 400 }),
    ).toBe("Zeke couldn't run that search. Try other words.");
    expect(searchFailureSentence({ kind: "offline", reason: "network" })).toContain("offline");
  });
});

// ---------------------------------------------------------------------------
// The controller.

interface SeenRequest {
  readonly url: URL;
  readonly signal: AbortSignal | null;
  readonly respond: (status: number, body: unknown) => void;
}

/**
 * The search and public-channels routes. `hold` keeps search answers
 * until the test gives them; `ignoreAbort` answers even an aborted
 * request, to prove the controller drops an answer that comes too late.
 */
const searchServer = () => {
  const requests: Array<SeenRequest> = [];
  let holding = false;
  let ignoreAbort = false;
  let searchStatus = 200;
  let publicStatus = 200;
  const answerSearch = (url: URL) => {
    if (searchStatus !== 200) {
      return { status: searchStatus, body: { _tag: "InvalidWorkspaceRequest", message: "No." } };
    }
    const q = url.searchParams.get("q") ?? "";
    const tab = url.searchParams.get("tab") ?? "messages";
    if (url.searchParams.has("afterKey")) {
      return {
        status: 200,
        body: {
          _tag: "SearchResults",
          tab,
          hits: [messageHit(2, `${q} 2`), messageHit(3, `${q} 3`)],
          nextCursor: null,
        },
      };
    }
    return {
      status: 200,
      body: {
        _tag: "SearchResults",
        tab,
        hits: [messageHit(1, `${q} 1`), messageHit(2, `${q} 2`)],
        nextCursor: { key: "2026-12-09 10:02:00.000001+00", id: uuidOf(2, 1), rank: "0.5" },
      },
    };
  };
  const fetch = (input: string, init: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      const url = new URL(input);
      const signal = init.signal ?? null;
      const respond = (status: number, body: unknown) => resolve(json(status, body));
      if (!ignoreAbort) {
        signal?.addEventListener("abort", () => reject(new TypeError("Aborted")));
      }
      const seen = { url, signal, respond };
      requests.push(seen);
      if (url.pathname.endsWith("/public-channels")) {
        respond(
          publicStatus,
          publicStatus === 200
            ? { _tag: "PublicChannelList", channels: [generalChannel, lobbyChannel] }
            : {},
        );
        return;
      }
      if (!holding) {
        const answer = answerSearch(url);
        respond(answer.status, answer.body);
      }
    });
  return {
    fetch,
    requests,
    searches: () => requests.filter(({ url }) => url.pathname.endsWith("/search")),
    publicAsks: () => requests.filter(({ url }) => url.pathname.endsWith("/public-channels")),
    /** Answers a held search as the server would. */
    answer: (request: SeenRequest | undefined) => {
      if (request === undefined) {
        throw new Error("No such request.");
      }
      const answer = answerSearch(request.url);
      request.respond(answer.status, answer.body);
    },
    hold: (value: boolean) => {
      holding = value;
    },
    ignoreAbort: () => {
      ignoreAbort = true;
    },
    failSearches: (status: number) => {
      searchStatus = status;
    },
    failPublicChannels: (status: number) => {
      publicStatus = status;
    },
  };
};

const setup = (
  options: {
    readonly role?: WorkspaceRole | null;
    readonly snapshot?: Partial<WorkspaceSnapshot>;
    readonly scope?: SearchScope | null;
  } = {},
) => {
  const server = searchServer();
  const api = createApiClient({
    serverOrigin,
    scheme: "zeke-mobile",
    fetch: server.fetch,
    getRetries: 0,
  });
  const hub = fakeHub(
    workspaceSnapshot({
      channels: [{ ...generalChannel }, { ...designChannel }],
      conversations: [bramDm],
      members,
      ...options.snapshot,
    }),
  );
  const clock = fakeClock();
  const ended: Array<string> = [];
  const role = options.role === undefined ? "member" : options.role;
  const search = createSearchController(
    {
      api,
      workspace: hub,
      workspaceRole: () => role,
      setTimer: clock.setTimer,
      onSessionEnded: (accountId) => ended.push(accountId),
    },
    { scope: options.scope ?? null },
  );
  hub.bind(adaInAcme);
  search.start();
  /** The search's query, less the doc kinds every search names (checked here). */
  const params = (index: number) => {
    const asked = server.searches()[index];
    const { kinds, ...rest } = Object.fromEntries(asked?.url.searchParams.entries() ?? []);
    if (asked !== undefined) expect(kinds).toBe("doc,slides,sheets,whiteboard");
    return rest;
  };
  return { server, hub, clock, ended, search, params };
};

describe("search controller: typing, submitting and clearing", () => {
  it("waits for typing to pause, then searches once with the last words", async () => {
    const { server, clock, search, params } = setup();
    search.setText("de");
    await clock.advance(searchDebounceMs - 50);
    search.setText("deploy");
    await clock.advance(searchDebounceMs - 1);
    expect(server.searches()).toHaveLength(0);
    expect(search.getSnapshot()).toMatchObject({ text: "deploy", status: "idle" });
    await clock.advance(1);
    expect(server.searches()).toHaveLength(1);
    expect(params(0)).toEqual({ q: "deploy" });
    expect(search.getSnapshot()).toMatchObject({ status: "ready", hasMore: true });
    expect(search.getSnapshot().hits).toHaveLength(2);
  });

  it("searches at once on submit, and clears at once without a search", async () => {
    const { server, clock, search } = setup();
    search.setText("deploy");
    search.submit();
    await settle();
    expect(server.searches()).toHaveLength(1);
    // The pause timer was dropped with the submit.
    await clock.advance(searchDebounceMs * 2);
    expect(server.searches()).toHaveLength(1);
    search.setText("deploys");
    search.clear();
    await clock.advance(searchDebounceMs * 2);
    expect(server.searches()).toHaveLength(1);
    expect(search.getSnapshot()).toMatchObject({ text: "", status: "idle", hits: [] });
  });

  it("does not search again for the same search, and spaces change nothing", async () => {
    const { server, clock, search } = setup();
    search.setText("deploy");
    search.submit();
    await settle();
    search.setText("deploy  ");
    await clock.advance(searchDebounceMs);
    search.submit();
    await settle();
    expect(server.searches()).toHaveLength(1);
  });
});

describe("search controller: never showing a stale answer", () => {
  it("aborts the search before and drops its late answer", async () => {
    const { server, search } = setup();
    server.hold(true);
    server.ignoreAbort();
    search.setText("alpha");
    search.submit();
    await settle();
    search.setText("beta");
    search.submit();
    await settle();
    const [alpha, beta] = server.searches();
    expect(alpha?.signal?.aborted).toBe(true);
    expect(beta?.signal?.aborted).toBe(false);
    server.answer(beta);
    await settle();
    server.answer(alpha);
    await settle();
    expect(search.getSnapshot().status).toBe("ready");
    expect(
      search.getSnapshot().hits.map((hit) => hit["_tag"] === "SearchMessageHit" && hit.excerpt),
    ).toEqual(["beta 1", "beta 2"]);
  });

  it("drops an older answer that arrives after a newer one too", async () => {
    const { server, search } = setup();
    server.hold(true);
    server.ignoreAbort();
    search.setText("alpha");
    search.submit();
    await settle();
    search.setTab("files");
    await settle();
    const [messages, files] = server.searches();
    expect(files?.url.searchParams.get("tab")).toBe("files");
    server.answer(messages);
    await settle();
    expect(search.getSnapshot().status).toBe("loading");
    server.answer(files);
    await settle();
    expect(search.getSnapshot()).toMatchObject({ status: "ready", controls: { tab: "files" } });
  });

  it("starts empty in another workspace or account, and after signing out", async () => {
    const { server, hub, search } = setup();
    server.hold(true);
    server.ignoreAbort();
    search.setText("from:me deploy");
    search.setTab("files");
    await settle();
    const [held] = server.searches();
    hub.bind({ accountId: ada.id, workspaceId: designWorkspace.id, token: "ada-token" });
    expect(held?.signal?.aborted).toBe(true);
    expect(search.getSnapshot()).toMatchObject({
      text: "",
      status: "idle",
      hits: [],
      controls: { tab: "messages" },
    });
    server.answer(held);
    await settle();
    expect(search.getSnapshot()).toMatchObject({ text: "", status: "idle", hits: [] });

    hub.bind(adaInAcme);
    search.setText("deploy");
    search.submit();
    await settle();
    const second = server.searches().at(-1);
    hub.bind({ accountId: bram.id, workspaceId: acmeWorkspace.id, token: "bram-token" });
    expect(second?.signal?.aborted).toBe(true);
    expect(search.getSnapshot().text).toBe("");

    search.setText("deploy");
    search.submit();
    await settle();
    const third = server.searches().at(-1);
    hub.bind(null);
    expect(third?.signal?.aborted).toBe(true);
    expect(search.getSnapshot()).toMatchObject({ text: "", status: "idle" });
    // While signed out, typing searches nothing.
    const asked = server.searches().length;
    search.setText("deploy");
    search.submit();
    await settle();
    expect(server.searches()).toHaveLength(asked);
  });

  it("keeps filtered results while the same workspace reloads its lists", async () => {
    const { server, hub, search } = setup();
    search.setText("in:#design deploy");
    search.submit();
    await settle();
    expect(search.getSnapshot().status).toBe("ready");
    expect(search.getSnapshot().hits).toHaveLength(2);

    // Token refresh temporarily puts the workspace lists back into loading.
    hub.setSnapshot({ status: "loading", channels: [], conversations: [], members: [] });
    hub.bind({ ...adaInAcme, token: "ada-token-2" });
    expect(search.getSnapshot().status).toBe("ready");
    expect(search.getSnapshot().hits).toHaveLength(2);

    // Once the lists return, the same search stays ready without a duplicate request.
    hub.setSnapshot({
      status: "ready",
      channels: [{ ...generalChannel }, { ...designChannel }],
      conversations: [bramDm],
      members,
    });
    await settle();
    expect(server.searches()).toHaveLength(1);
    expect(search.getSnapshot().hits).toHaveLength(2);
  });

  it("keeps text typed before the first workspace connects and searches once bound", async () => {
    const { server, hub, search, params } = setup();
    hub.bind(null);
    search.setText("deploy");
    expect(search.getSnapshot().text).toBe("deploy");
    hub.bind(adaInAcme);
    await settle();
    expect(search.getSnapshot().text).toBe("deploy");
    expect(params(0)).toEqual({ q: "deploy" });
    expect(server.searches()).toHaveLength(1);
  });

  it("keeps the search when only the token changes", async () => {
    const { hub, search } = setup();
    search.setText("deploy");
    search.submit();
    await settle();
    hub.bind({ ...adaInAcme, token: "ada-token-2" });
    expect(search.getSnapshot()).toMatchObject({ text: "deploy", status: "ready" });
    expect(search.getSnapshot().hits).toHaveLength(2);
  });

  it("stops: aborts what is asked and shows nothing more", async () => {
    const { server, search } = setup();
    server.hold(true);
    server.ignoreAbort();
    search.setText("deploy");
    search.submit();
    await settle();
    search.stop();
    const [held] = server.searches();
    expect(held?.signal?.aborted).toBe(true);
    server.answer(held);
    await settle();
    expect(search.getSnapshot()).toMatchObject({ status: "idle", hits: [] });
  });
});

describe("search controller: in: and from:", () => {
  it("searches a listed channel and a conversation by id", async () => {
    const { server, search, params } = setup();
    search.setText("in:#Design deploy");
    search.submit();
    await settle();
    expect(params(0)).toEqual({ q: "deploy", channelId: designChannel.id });
    search.setText("in:bram");
    search.submit();
    await settle();
    expect(params(1)).toEqual({ channelId: bramDm.id });
    expect(server.publicAsks()).toHaveLength(0);
  });

  it("loads public channels once for a name not listed, then searches it or says it is not there", async () => {
    const { server, search, params } = setup();
    search.setText("in:#lobby deploy");
    search.submit();
    expect(search.getSnapshot().status).toBe("waiting");
    await settle();
    expect(server.publicAsks()).toHaveLength(1);
    expect(params(0)).toEqual({ q: "deploy", channelId: lobbyChannel.id });

    search.setText("in:#nowhere deploy");
    search.submit();
    await settle();
    expect(server.publicAsks()).toHaveLength(1);
    expect(server.searches()).toHaveLength(1);
    expect(search.getSnapshot()).toMatchObject({
      status: "blocked",
      hits: [],
      plan: { kind: "unresolved", filter: "in", label: "in:#nowhere" },
    });
    search.removeFilter("in");
    await settle();
    expect(search.getSnapshot().text).toBe("deploy");
    expect(params(1)).toEqual({ q: "deploy" });
  });

  it("never calls public channels while the viewer's role is unknown", async () => {
    const { server, search } = setup({
      role: null,
      snapshot: { members: members.filter((person) => person.userId !== ada.id) },
    });
    search.setText("in:#lobby deploy");
    search.submit();
    await settle();
    expect(server.publicAsks()).toHaveLength(0);
    expect(search.getSnapshot()).toMatchObject({
      status: "blocked",
      plan: { kind: "unresolved", filter: "in", label: "in:#lobby" },
    });
  });

  it("never loads public channels for a guest", async () => {
    const { server, search } = setup({ role: "guest" });
    search.setText("in:#lobby deploy");
    search.submit();
    await settle();
    expect(server.publicAsks()).toHaveLength(0);
    expect(search.getSnapshot()).toMatchObject({
      status: "blocked",
      plan: { kind: "unresolved", filter: "in" },
    });
  });

  it("loads public channels only where in: counts: not on Channels or People", async () => {
    const { server, search, params } = setup();
    search.setTab("channels");
    search.setText("in:#lobby gen");
    search.submit();
    await settle();
    expect(server.publicAsks()).toHaveLength(0);
    expect(params(1)).toEqual({ q: "gen", tab: "channels" });
    search.setTab("messages");
    await settle();
    expect(server.publicAsks()).toHaveLength(1);
    expect(params(2)).toEqual({ q: "gen", channelId: lobbyChannel.id });
  });

  it("says when public channels could not load, and tries again on request", async () => {
    const { server, search, params } = setup();
    server.failPublicChannels(503);
    search.setText("in:#lobby");
    search.submit();
    await settle();
    expect(search.getSnapshot()).toMatchObject({
      status: "blocked",
      plan: { kind: "channels-unreachable", label: "in:#lobby" },
    });
    expect(server.searches()).toHaveLength(0);
    server.failPublicChannels(200);
    search.retryPublicChannels();
    await settle();
    expect(server.publicAsks()).toHaveLength(2);
    expect(params(0)).toEqual({ channelId: lobbyChannel.id });
  });

  it("searches from:me and from:@me as the person themselves", async () => {
    const { search, params } = setup();
    search.setText("from:me");
    search.submit();
    await settle();
    search.setText("from:@ME deploy");
    search.submit();
    await settle();
    expect(params(0)).toEqual({ authorUserId: ada.id });
    expect(params(1)).toEqual({ q: "deploy", authorUserId: ada.id });
  });

  it("asks who is meant when a name fits two people, and keeps the pick while the name stays", async () => {
    const { server, search, params } = setup();
    search.setText("from:@grace deploy");
    search.submit();
    await settle();
    const blocked = search.getSnapshot();
    expect(blocked.status).toBe("blocked");
    expect(server.searches()).toHaveLength(0);
    const matches = blocked.plan.kind === "ambiguous-author" ? blocked.plan.matches : [];
    expect(matches.map(({ userId }) => userId)).toEqual(["grace1", "grace2"]);
    const picked = matches[1];
    if (picked === undefined) {
      throw new Error("A match expected.");
    }
    search.pickAuthor(picked);
    await settle();
    expect(search.getSnapshot().text).toBe('from:@"Grace Hopper" deploy');
    expect(params(0)).toEqual({ q: "deploy", authorUserId: "grace2" });

    // More words keep the pick.
    search.setText('from:@"Grace Hopper" deploy now');
    search.submit();
    await settle();
    expect(params(1)).toEqual({ q: "deploy now", authorUserId: "grace2" });

    // Another name drops it: the old name is ambiguous again.
    search.setText("from:@bram deploy");
    search.submit();
    await settle();
    search.setText('from:@"Grace Hopper" deploy');
    search.submit();
    await settle();
    expect(search.getSnapshot()).toMatchObject({ plan: { kind: "ambiguous-author" } });
  });

  it("waits for the workspace's lists before resolving, then searches", async () => {
    const { server, hub, search, params } = setup({ snapshot: { status: "loading", members: [] } });
    search.setText("from:@bram in:#design");
    search.submit();
    await settle();
    expect(search.getSnapshot().status).toBe("waiting");
    expect(server.searches()).toHaveLength(0);
    expect(server.publicAsks()).toHaveLength(0);
    hub.setSnapshot({ status: "ready", members });
    await settle();
    expect(params(0)).toEqual({ channelId: designChannel.id, authorUserId: bram.id });
    // Lists that change without changing the search ask nothing more.
    hub.setSnapshot({ problem: "Offline" });
    await settle();
    expect(server.searches()).toHaveLength(1);
  });
});

describe("search controller: filters, sort, type and tabs", () => {
  it("turns has: filters on and off, toggles the sort, and sends the type only on Files", async () => {
    const { server, search, params } = setup();
    search.setText("deploy");
    search.setHasFilter("hasFile", true);
    await settle();
    expect(search.getSnapshot().text).toBe("has:file deploy");
    expect(params(0)).toEqual({ q: "deploy", hasFile: "1" });
    search.setHasFilter("hasLink", true);
    await settle();
    expect(params(1)).toEqual({ q: "deploy", hasFile: "1", hasLink: "1" });
    search.setSort("relevant");
    await settle();
    expect(params(2)).toMatchObject({ sort: "relevant" });
    // Messages take no type: choosing one there asks nothing new.
    search.setFileType("image");
    await settle();
    expect(server.searches()).toHaveLength(3);
    search.setTab("files");
    await settle();
    expect(params(3)).toMatchObject({ tab: "files", fileType: "image", sort: "relevant" });
    search.setTab("channels");
    await settle();
    // Channels take no filters, sort or type.
    expect(params(4)).toEqual({ q: "deploy", tab: "channels" });
    search.removeFilter("hasFile");
    await settle();
    expect(search.getSnapshot().text).toBe("has:link deploy");
  });

  it("lists channels and people with an empty box", async () => {
    const { search, params } = setup();
    search.setTab("people");
    await settle();
    expect(params(0)).toEqual({ tab: "people" });
    expect(search.getSnapshot().status).toBe("ready");
  });

  it("a tab change searches the words typed so far without waiting", async () => {
    const { server, search, params } = setup();
    search.setText("deploy");
    search.setTab("files");
    await settle();
    expect(server.searches()).toHaveLength(1);
    expect(params(0)).toEqual({ q: "deploy", tab: "files" });
  });
});

describe("search controller: pages and failures", () => {
  it("loads the next page from the cursor, each hit once", async () => {
    const { search, params } = setup();
    search.setText("deploy");
    search.setSort("relevant");
    await settle();
    await search.loadMore();
    expect(params(1)).toEqual({
      q: "deploy",
      sort: "relevant",
      afterKey: "2026-12-09 10:02:00.000001+00",
      afterId: uuidOf(2, 1),
      afterRank: "0.5",
    });
    expect(search.getSnapshot()).toMatchObject({ hasMore: false, loadingMore: false });
    expect(search.getSnapshot().hits.map(searchHitKey)).toEqual(
      [1, 2, 3].map((n) => `message:${uuidOf(n, 1)}`),
    );
    // No more pages: nothing more is asked.
    await search.loadMore();
    expect(params(2)).toEqual({});
  });

  it("drops a page that arrives after a newer search", async () => {
    const { server, search } = setup();
    search.setText("alpha");
    search.submit();
    await settle();
    server.hold(true);
    server.ignoreAbort();
    const more = search.loadMore();
    await settle();
    expect(search.getSnapshot().loadingMore).toBe(true);
    search.setText("beta");
    search.submit();
    await settle();
    const [, page, beta] = server.searches();
    expect(page?.signal?.aborted).toBe(true);
    server.answer(beta);
    await settle();
    server.answer(page);
    await more;
    await settle();
    expect(
      search.getSnapshot().hits.map((hit) => hit["_tag"] === "SearchMessageHit" && hit.excerpt),
    ).toEqual(["beta 1", "beta 2"]);
    expect(search.getSnapshot().loadingMore).toBe(false);
  });

  it("keeps the hits when a page fails, and tries again", async () => {
    const { server, search } = setup();
    search.setText("deploy");
    search.submit();
    await settle();
    server.failSearches(503);
    await search.loadMore();
    expect(search.getSnapshot()).toMatchObject({
      status: "ready",
      loadingMore: false,
      moreProblem: "Zeke isn't available right now. Try again in a moment.",
    });
    expect(search.getSnapshot().hits).toHaveLength(2);
    server.failSearches(200);
    await search.loadMore();
    expect(search.getSnapshot()).toMatchObject({ moreProblem: null, hasMore: false });
  });

  it("shows why a search failed, retries it, and reports an ended session", async () => {
    const { server, search, ended, params } = setup();
    server.failSearches(400);
    search.setText("deploy");
    search.submit();
    await settle();
    expect(search.getSnapshot()).toMatchObject({
      status: "error",
      problem: "Zeke couldn't run that search. Try other words.",
    });
    server.failSearches(200);
    search.retry();
    await settle();
    expect(search.getSnapshot().status).toBe("ready");
    expect(params(1)).toEqual({ q: "deploy" });

    server.failSearches(401);
    search.setText("ship");
    search.submit();
    await settle();
    expect(search.getSnapshot().status).toBe("error");
    expect(ended).toEqual([ada.id]);
    // Submitting the same words after a failure asks again.
    server.failSearches(200);
    search.submit();
    await settle();
    expect(search.getSnapshot().status).toBe("ready");
  });
});

describe("one channel's search, and pinned messages", () => {
  const scope: SearchScope = { channelId: designChannel.id, label: "#design" };

  it("plans a search in the scope's channel, and Pinned alone lists its pins", () => {
    const controls = {
      tab: "messages" as const,
      sort: "newest" as const,
      fileType: "all" as const,
    };
    const none = { status: "none" as const };
    expect(scopedSearchPlanOf(parseSearchQuery("ship"), controls, none, none, scope)).toMatchObject(
      {
        kind: "search",
        options: { q: "ship", channelId: designChannel.id },
      },
    );
    // The scope alone asks nothing; Pinned alone asks for its pins.
    expect(scopedSearchPlanOf(parseSearchQuery(""), controls, none, none, scope)).toEqual({
      kind: "empty",
    });
    expect(
      scopedSearchPlanOf(parseSearchQuery("is:pinned"), controls, none, none, scope),
    ).toMatchObject({
      kind: "search",
      options: { channelId: designChannel.id, pinned: true, sort: "newest" },
    });
    expect(
      scopedSearchPlanOf(parseSearchQuery("is:pinned"), controls, none, none, null),
    ).toMatchObject({ kind: "search", options: { pinned: true } });
    // An `in:` typed in the box wins over the scope.
    expect(
      scopedSearchPlanOf(
        parseSearchQuery("in:#general ship"),
        controls,
        { status: "resolved", id: generalChannel.id },
        none,
        scope,
      ),
    ).toMatchObject({ options: { channelId: generalChannel.id } });
    // Docs never take `is:pinned`.
    expect(
      scopedSearchPlanOf(
        parseSearchQuery("is:pinned plan"),
        { ...controls, tab: "docs" },
        none,
        none,
        scope,
      ),
    ).not.toMatchObject({ options: { pinned: true } });
    expect(recoveryActionsOf(parseSearchQuery("is:pinned"), controls, scope)).toEqual([
      { kind: "unpin", label: "Remove is:pinned" },
      { kind: "unscope", label: "Remove in:#design" },
      { kind: "clear", label: "Clear search" },
    ]);
    expect(noResultsText(parseSearchQuery("is:pinned"), "messages").title).toBe(
      "No pinned messages",
    );
  });

  it("searches the channel, then all of the workspace with the same words", async () => {
    const { clock, search, params } = setup({ scope });
    expect(search.getSnapshot().scope).toEqual(scope);
    search.setText("ship");
    await clock.advance(searchDebounceMs);
    expect(params(0)).toEqual({ q: "ship", channelId: designChannel.id });
    search.setPinnedFilter(true);
    await settle();
    expect(search.getSnapshot().text).toBe("is:pinned ship");
    expect(params(1)).toEqual({ q: "ship", channelId: designChannel.id, pinned: "1" });
    // Pinned alone lists the channel's pins.
    search.setText("is:pinned");
    search.submit();
    await settle();
    expect(params(2)).toEqual({ channelId: designChannel.id, pinned: "1" });
    // Older pins past the first page stay reachable, with the same filter.
    await search.loadMore();
    expect(params(3)).toMatchObject({ channelId: designChannel.id, pinned: "1" });
    expect(params(3)["afterKey"]).toBeDefined();
    expect(search.getSnapshot().hits).toHaveLength(3);
    search.clearScope();
    await settle();
    expect(search.getSnapshot()).toMatchObject({ scope: null, text: "is:pinned" });
    expect(params(4)).toEqual({ pinned: "1" });
  });

  it("drops the scope in another workspace, never searching its channel there", async () => {
    const { hub, clock, search, server } = setup({ scope });
    search.setText("ship");
    await clock.advance(searchDebounceMs);
    hub.bind({ ...adaInAcme, workspaceId: designWorkspace.id });
    await settle();
    expect(search.getSnapshot()).toMatchObject({ scope: null, text: "", hits: [] });
    expect(server.searches()).toHaveLength(1);
  });

  it("shows Pinned on a pinned hit", () => {
    const hit = readSearchHit({
      ...messageHit(1, "Ship it"),
      isPinned: true,
    });
    if (hit === undefined) {
      throw new Error("The sample is not a hit.");
    }
    const row = searchRowOf(hit, {
      viewerId: ada.id,
      now: Date.parse(localTime(12)),
      parts: searchTextParts(""),
      nameOf: () => undefined,
    });
    expect(row.pinned).toBe(true);
    expect(row.accessibilityLabel).toMatch(/Pinned/);
  });
});
