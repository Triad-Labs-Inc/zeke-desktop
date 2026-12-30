import type {
  ChannelList,
  ChannelMember,
  ChannelView,
  Conversation,
  MessageFile,
} from "@zeke/shared";
import { DateTime } from "effect";
import { describe, expect, it } from "vitest";
import {
  addChannel,
  addConversation,
  bumpConversation,
  channelNameOf,
  channelOnScreen,
  channelsForView,
  type ChannelsState,
  enterMessage,
  type EntryWords,
  finishBrowseLoad,
  finishCandidatesLoad,
  finishLoad,
  finishPeopleLoad,
  followSelection,
  fromChannelList,
  fromConversation,
  heldSlackPersonIn,
  isConversation,
  lacksEntry,
  loadAgainAfterBump,
  mergeChannelSlackPeople,
  noChannels,
  placeNameOf,
  removeChannel,
  replaceChannel,
  savedEntryPreview,
  setChannels,
  setPeople,
  startBrowseLoad,
  startCandidatesLoad,
  startLoad,
  startPeopleLoad,
  unlistedIdsOfState,
} from "../src/main/channels/channelLists.ts";
import {
  applyChannelFieldOptimistically,
  channelFieldPatch,
  finishHide,
  joinChannelHere,
  leaveChannelHere,
  restoreJoinedChannel,
  restoreLeftChannel,
  revertChannelFieldIfUnchanged,
  rollbackHide,
  startHide,
} from "../src/main/channels/optimisticChannels.ts";
import {
  adoptViewedChannel,
  isListed,
  maxRememberedChannels,
  rememberChannel,
  rememberChoice,
  selectedChannelId,
  startViewingChannel,
  startViewingConversation,
} from "../src/main/channels/viewedChannels.ts";

const engine = {
  accountId: "ada",
  workspaceId: "00000000-0000-4000-8000-000000000001",
  workspaceName: "Analytical Engine",
  token: "token-1",
  accountChecking: false,
};

const channel = (name: string, extra: Partial<ChannelView> = {}): ChannelView => ({
  id: `id-${name}`,
  name,
  visibility: "public",
  isGeneral: name === "general",
  isInChannel: true,
  isCreator: false,
  memberCount: 2,
  conversation: null,
  ...extra,
});

const person = (userId: string): ChannelMember => ({
  _tag: "ChannelMember",
  userId,
  name: userId,
  email: `${userId}@test.invalid`,
  image: null,
  role: "member",
  joinedAt: DateTime.makeUnsafe("2026-11-01T00:00:00.000Z"),
});

/** The state after `engine`'s list loaded with `channels`. */
const loadedWith = (
  channels: ReadonlyArray<ChannelView>,
  remembered = noChannels([]).remembered,
) => {
  const [started, loading] = followSelection(noChannels(remembered), engine, []);
  return finishLoad(loading, started?.load ?? 0, {
    kind: "loaded",
    list: channels,
    hiddenConversations: [],
  });
};

describe("followSelection", () => {
  it("starts a load for a newly selected workspace, and none without a token", () => {
    const [started, state] = followSelection(noChannels([]), engine, []);
    expect(started).toEqual({
      accountId: "ada",
      workspaceId: engine.workspaceId,
      token: "token-1",
      load: 1,
    });
    expect(state.status).toBe("loading");

    const [none, unconfirmed] = followSelection(
      noChannels([]),
      { ...engine, token: undefined },
      [],
    );
    expect(none).toBeUndefined();
    expect(unconfirmed.status).toBe("unreachable");
  });

  it("drops a late answer after the selection moved on, and keeps what is remembered", () => {
    const remembered = [{ accountId: "ada", workspaceId: "other", channelId: "id-x" }];
    const [first, loading] = followSelection(noChannels(remembered), engine, []);
    const [, other] = followSelection(loading, { ...engine, workspaceId: "other" }, []);
    const late = finishLoad(other, first?.load ?? 0, {
      kind: "loaded",
      list: [channel("general")],
      hiddenConversations: [],
    });
    expect(late).toBe(other);
    expect(other.remembered).toEqual(remembered);
  });

  it("starts another workspace from its cached channels, loading while the account is checked", () => {
    const cached = [channel("general"), channel("design")];
    const offline = { ...engine, token: undefined, accountChecking: true };
    const [none, checking] = followSelection(noChannels([]), offline, cached);
    expect(none).toBeUndefined();
    expect(checking.status).toBe("loading");
    expect(checking.channels).toEqual(cached);
    expect(channelOnScreen(checking)?.channelId).toBe("id-general");
    // The check failed: the same channels, now unreachable.
    const [, unreachable] = followSelection(checking, { ...offline, accountChecking: false }, []);
    expect(unreachable.status).toBe("unreachable");
    expect(unreachable.channels).toEqual(cached);
    // Confirmed: a load starts and the cached channels stay until it answers.
    const [started, loading] = followSelection(unreachable, engine, []);
    expect(started?.token).toBe("token-1");
    expect(loading.channels).toEqual(cached);
  });

  it("starts from empty lists and no notice for another workspace", () => {
    const state = { ...loadedWith([channel("general")]), notice: "Something" };
    const [, other] = followSelection(state, { ...engine, workspaceId: "other" }, []);
    expect(other.channels).toEqual([]);
    expect(other.notice).toBeNull();
  });
});

describe("finishLoad", () => {
  it("keeps the list it had when a load fails", () => {
    const state = loadedWith([channel("general")]);
    const [started, reloading] = followSelection(state, { ...engine, token: "token-2" }, []);
    const failed = finishLoad(reloading, started?.load ?? 0, { kind: "failed" });
    expect(failed.status).toBe("unreachable");
    expect(failed.channels).toEqual([channel("general")]);
  });
});

describe("selectedChannelId", () => {
  it("is the remembered channel while the person is in it", () => {
    const state = loadedWith(
      [channel("general"), channel("design")],
      [{ accountId: "ada", workspaceId: engine.workspaceId, channelId: "id-design" }],
    );
    expect(selectedChannelId(state)).toBe("id-design");
  });

  it("falls back to general, then the first, then none", () => {
    const remembered = [
      { accountId: "ada", workspaceId: engine.workspaceId, channelId: "id-gone" },
    ];
    expect(selectedChannelId(loadedWith([channel("general"), channel("a")], remembered))).toBe(
      "id-general",
    );
    expect(selectedChannelId(loadedWith([channel("b"), channel("c")], remembered))).toBe("id-b");
    expect(selectedChannelId(loadedWith([], remembered))).toBeNull();
  });

  it("never uses another workspace's or account's choice", () => {
    const state = loadedWith(
      [channel("general"), channel("design")],
      [
        { accountId: "grace", workspaceId: engine.workspaceId, channelId: "id-design" },
        { accountId: "ada", workspaceId: "other", channelId: "id-design" },
      ],
    );
    expect(selectedChannelId(state)).toBe("id-general");
  });

  it("moves on when the selected channel leaves the list", () => {
    const state = loadedWith(
      [channel("general"), channel("design")],
      [{ accountId: "ada", workspaceId: engine.workspaceId, channelId: "id-design" }],
    );
    expect(selectedChannelId(removeChannel(state, "id-design")[1])).toBe("id-general");
  });
});

describe("rememberChannel", () => {
  it("puts the newest choice first, in place of its workspace's earlier one", () => {
    const remembered = rememberChannel(
      [
        { accountId: "ada", workspaceId: "w1", channelId: "c1" },
        { accountId: "ada", workspaceId: "w2", channelId: "c2" },
      ],
      { accountId: "ada", workspaceId: "w2", channelId: "c3" },
    );
    expect(remembered).toEqual([
      { accountId: "ada", workspaceId: "w2", channelId: "c3" },
      { accountId: "ada", workspaceId: "w1", channelId: "c1" },
    ]);
  });

  it(`keeps at most ${maxRememberedChannels}, dropping the oldest`, () => {
    const many = Array.from({ length: maxRememberedChannels }, (_, index) => ({
      accountId: "ada",
      workspaceId: `w${index}`,
      channelId: "c",
    }));
    const remembered = rememberChannel(many, {
      accountId: "ada",
      workspaceId: "new",
      channelId: "c",
    });
    expect(remembered).toHaveLength(maxRememberedChannels);
    expect(remembered[0]?.workspaceId).toBe("new");
    expect(remembered.at(-1)?.workspaceId).toBe(`w${maxRememberedChannels - 2}`);
  });
});

describe("the lists", () => {
  it("adds a created channel in the list's order: general first, then by name", () => {
    const state = addChannel(loadedWith([channel("general"), channel("zoo")]), channel("art"));
    expect(state.channels.map((candidate) => candidate.name)).toEqual(["general", "art", "zoo"]);
  });

  it("updates Browse with a join's answer", () => {
    const [, browsing] = startBrowseLoad(loadedWith([channel("general")]));
    const withBrowse = {
      ...browsing,
      browse: {
        status: "loaded" as const,
        load: undefined,
        channels: [channel("lounge", { isInChannel: false, memberCount: 1 })],
      },
    };
    const joined = setChannels(withBrowse, [channel("general"), channel("lounge")], []);
    expect(joined.browse?.channels[0]?.isInChannel).toBe(true);
    expect(joined.browse?.channels[0]?.memberCount).toBe(2);
  });

  it("drops a list load that started before a join or leave answer", () => {
    const state = loadedWith([channel("general"), channel("design")]);
    // A refresh is out when the leave's answer arrives.
    const [refresh, refreshing] = startLoad(state);
    const left = setChannels(refreshing, [channel("general")], []);
    const late = finishLoad(left, refresh?.load ?? 0, {
      kind: "loaded",
      list: [channel("general"), channel("design")],
      hiddenConversations: [],
    });
    expect(late.channels.map((candidate) => candidate.name)).toEqual(["general"]);
    // A load started afterwards still counts.
    const [next, loading] = startLoad(late);
    const loaded = finishLoad(loading, next?.load ?? 0, {
      kind: "loaded",
      list: [channel("general"), channel("lounge")],
      hiddenConversations: [],
    });
    expect(loaded.channels.map((candidate) => candidate.name)).toEqual(["general", "lounge"]);
  });

  it("drops a list load that started before a channel was found gone, and sends a new one", () => {
    const state = loadedWith([channel("general"), channel("plans")]);
    const [refresh, refreshing] = startLoad(state);
    const [, gone] = removeChannel(refreshing, "id-plans");
    const late = finishLoad(gone, refresh?.load ?? 0, {
      kind: "loaded",
      list: [channel("general"), channel("plans")],
      hiddenConversations: [],
    });
    expect(late.channels.map((candidate) => candidate.name)).toEqual(["general"]);
    // No load out, no new one.
    const [none] = removeChannel(state, "id-plans");
    expect(none).toBeUndefined();
  });

  it("does not let the first load of a workspace opened from the cache bring a gone channel back", () => {
    // Opened from the cache: the list is loading, and its first load is
    // out. That load was answered just before the person lost "plans",
    // which a messages call then finds gone.
    const cached = [channel("general"), channel("plans")];
    const [first, loading] = followSelection(noChannels([]), engine, cached);
    expect(loading.status).toBe("loading");
    const [fresh, gone] = removeChannel(loading, "id-plans");
    const stale = finishLoad(gone, first?.load ?? 0, {
      kind: "loaded",
      list: cached,
      hiddenConversations: [],
    });
    expect(stale.channels.map((candidate) => candidate.name)).toEqual(["general"]);
    expect(stale.status).toBe("loading");
    // The new load, sent after the refusal, marks the list loaded.
    expect(fresh).toBeDefined();
    const answer = finishLoad(stale, fresh?.load ?? 0, {
      kind: "loaded",
      list: [channel("general")],
      hiddenConversations: [],
    });
    expect(answer.status).toBe("loaded");
    expect(answer.channels.map((candidate) => candidate.name)).toEqual(["general"]);
  });

  it("sends a new list load after a failed one when a channel is found gone", () => {
    const state = loadedWith([channel("general"), channel("plans")]);
    const [failedLoad, failing] = startLoad(state);
    const failed = finishLoad(failing, failedLoad?.load ?? 0, { kind: "failed" });
    expect(failed.status).toBe("unreachable");
    // "Try again" starts a load, and a channel is found gone while it is out.
    const [retry, retrying] = startLoad(failed);
    const [fresh, gone] = removeChannel(retrying, "id-plans");
    expect(
      finishLoad(gone, retry?.load ?? 0, { kind: "loaded", list: [], hiddenConversations: [] }),
    ).toBe(gone);
    const answer = finishLoad(gone, fresh?.load ?? 0, {
      kind: "loaded",
      list: [channel("general")],
      hiddenConversations: [],
    });
    expect(answer.status).toBe("loaded");
  });

  it("forgets another channel's people when a new channel's load starts, and counts them", () => {
    const state = loadedWith([channel("general"), channel("design")]);
    const [started, loading] = startPeopleLoad(state, "id-design");
    expect(loading.people).toMatchObject({ channelId: "id-design", status: "loading" });
    const loaded = finishPeopleLoad(loading, started?.load ?? 0, {
      kind: "loaded",
      list: [person("ada"), person("grace"), person("linus")],
      slackPeople: [],
      slackPeopleHasMore: false,
    });
    expect(loaded.people?.status).toBe("loaded");
    expect(loaded.channels.find((candidate) => candidate.id === "id-design")?.memberCount).toBe(3);
    const [, other] = startPeopleLoad(loaded, "id-general");
    expect(other.people).toMatchObject({ channelId: "id-general", members: [] });
  });
});

describe("channelsForView", () => {
  it("carries no token, no load numbers, and marks the person", () => {
    const [started, loading] = startPeopleLoad(loadedWith([channel("general")]), "id-general");
    const state = finishPeopleLoad(loading, started?.load ?? 0, {
      kind: "loaded",
      list: [person("ada"), person("grace")],
      slackPeople: [],
      slackPeopleHasMore: false,
    });
    const view = channelsForView(state);
    expect(JSON.stringify(view)).not.toContain("token-1");
    expect(view?.channels[0]).not.toHaveProperty("_tag");
    expect(view?.selectedChannelId).toBe("id-general");
    expect(view?.people?.people.map((member) => member.isYou)).toEqual([true, false]);
    expect(channelsForView(noChannels([]))).toBeNull();
  });
});

const lounge = channel("lounge", { isInChannel: false, memberCount: 1 });

/** `state` with Browse loaded with `channels`. */
const browsing = (state: ChannelsState, channels: ReadonlyArray<ChannelView>) => {
  const [started, loading] = startBrowseLoad(state);
  return finishBrowseLoad(loading, started?.load ?? 0, { kind: "loaded", list: channels });
};

/** `engine` loaded with general and design, Browse open, and #lounge viewed. */
const viewingLounge = () => {
  const state = browsing(loadedWith([channel("general"), channel("design")]), [
    channel("design"),
    channel("general"),
    lounge,
  ]);
  const viewing = startViewingChannel(state, "id-lounge");
  if (viewing === undefined) throw new Error("#lounge could not be viewed");
  return viewing;
};

describe("viewing a channel without joining it", () => {
  it("shows a public channel from Browse that the person is not in, without remembering it", () => {
    const state = viewingLounge();
    expect(selectedChannelId(state)).toBe("id-lounge");
    expect(state.remembered).toEqual([]);
    const view = channelsForView(state);
    expect(view?.selectedChannelId).toBe("id-lounge");
    expect(view?.viewedChannel).toEqual({
      id: "id-lounge",
      name: "lounge",
      visibility: "public",
      isGeneral: false,
      isInChannel: false,
      isCreator: false,
      memberCount: 1,
      conversation: null,
    });
    expect(view?.channels.map((candidate) => candidate.name)).toEqual(["general", "design"]);
    expect(channelOnScreen(state)).toEqual({
      accountId: "ada",
      workspaceId: engine.workspaceId,
      channelId: "id-lounge",
      token: "token-1",
      accountChecking: false,
    });
  });

  it("refuses a channel Browse does not offer as one to view", () => {
    const loaded = loadedWith([channel("general")]);
    // Browse has not been opened.
    expect(startViewingChannel(loaded, "id-lounge")).toBeUndefined();
    const state = browsing(loaded, [
      channel("general"),
      lounge,
      channel("hidden", { visibility: "private", isInChannel: false }),
    ]);
    // One the person is in, a private one, and one Browse does not list.
    expect(startViewingChannel(state, "id-general")).toBeUndefined();
    expect(startViewingChannel(state, "id-hidden")).toBeUndefined();
    expect(startViewingChannel(state, "id-nowhere")).toBeUndefined();
    expect(startViewingChannel(state, "id-lounge")).toBeDefined();
  });

  it("stops when the person chooses one of their channels, or another workspace", () => {
    const state = viewingLounge();
    const chosen = rememberChoice(state, {
      accountId: "ada",
      workspaceId: engine.workspaceId,
      channelId: "id-design",
    });
    expect(chosen.viewedChannel).toBeNull();
    expect(selectedChannelId(chosen)).toBe("id-design");
    const [, other] = followSelection(state, { ...engine, workspaceId: "other" }, []);
    expect(other.viewedChannel).toBeNull();
    // The same workspace with a new token keeps it.
    const [, reloading] = followSelection(state, { ...engine, token: "token-2" }, []);
    expect(selectedChannelId(reloading)).toBe("id-lounge");
  });

  it("stops when the channel is found gone, or Browse no longer lists it", () => {
    const [, gone] = removeChannel(viewingLounge(), "id-lounge");
    expect(gone.viewedChannel).toBeNull();
    expect(selectedChannelId(gone)).toBe("id-general");
    const unlisted = browsing(viewingLounge(), [channel("general")]);
    expect(unlisted.viewedChannel).toBeNull();
  });

  it("keeps its fields fresh from Browse and from a rename", () => {
    const fresh = browsing(viewingLounge(), [{ ...lounge, memberCount: 4 }]);
    expect(fresh.viewedChannel?.memberCount).toBe(4);
    const renamed = replaceChannel(fresh, { ...lounge, name: "hall" });
    expect(channelsForView(renamed)?.viewedChannel?.name).toBe("hall");
  });

  it("becomes the remembered choice once a load shows the person is in it", () => {
    const state = viewingLounge();
    expect(adoptViewedChannel(state)[0]).toBeUndefined();
    const [started, loading] = startLoad(state);
    const loaded = finishLoad(loading, started?.load ?? 0, {
      kind: "loaded",
      list: [channel("general"), channel("design"), channel("lounge")],
      hiddenConversations: [],
    });
    // Until it is adopted, the viewed channel stays on screen.
    expect(selectedChannelId(loaded)).toBe("id-lounge");
    const [remembered, adopted] = adoptViewedChannel(loaded);
    expect(remembered).toEqual([
      { accountId: "ada", workspaceId: engine.workspaceId, channelId: "id-lounge" },
    ]);
    expect(adopted.viewedChannel).toBeNull();
    expect(selectedChannelId(adopted)).toBe("id-lounge");
  });
});

/** A conversation of Ada's on the server, with `others` and Ada. */
const conversationOf = (id: string, others: ReadonlyArray<string>): Conversation => ({
  _tag: "Conversation",
  id,
  people: [
    { userId: "ada", name: "Ada", image: null, isInWorkspace: true },
    ...others.map((name) => ({
      userId: name.toLowerCase(),
      name,
      image: null,
      isInWorkspace: name !== "Linus",
    })),
  ],
  lastEntryAt: null,
  isNotes: others.length === 0,
});

/** The ids of the hidden conversations, in their order. */
const hiddenIds = (state: ChannelsState) => state.hiddenConversations.map((entry) => entry.id);

const serverList = (): ChannelList => ({
  _tag: "ChannelList",
  channels: [
    { ...channel("general"), _tag: "Channel" },
    { ...channel("design"), _tag: "Channel" },
  ],
  conversations: [
    conversationOf("id-notes", []),
    conversationOf("id-grace", ["Grace"]),
    conversationOf("id-group", ["Grace", "Linus"]),
  ],
  unlistedConversationIds: ["id-hidden"],
});

describe("a channel synced with Slack in the list", () => {
  it("carries whether its Slack side is synced from the server's answer to the view", () => {
    const answer: ChannelList = {
      ...serverList(),
      channels: [
        {
          ...channel("general"),
          _tag: "Channel",
          slack: { channelName: "general", history: null, synced: false },
        },
      ],
    };
    const [general] = fromChannelList(answer, "ada").list;
    expect(general?.slack).toEqual({ channelName: "general", history: null, synced: false });
  });
});

describe("conversations in the list", () => {
  it("keeps the server's order, channels then conversations, as channels of the list", () => {
    const list = fromChannelList(serverList(), "ada").list;
    expect(list.map((entry) => entry.id)).toEqual([
      "id-general",
      "id-design",
      "id-notes",
      "id-grace",
      "id-group",
    ]);
    const group = list[4];
    expect(group).toEqual({
      id: "id-group",
      name: "",
      visibility: "private",
      isGeneral: false,
      isInChannel: true,
      isCreator: false,
      memberCount: 3,
      conversation: {
        people: [
          { userId: "ada", name: "Ada", isYou: true, isInWorkspace: true },
          { userId: "grace", name: "Grace", isYou: false, isInWorkspace: true },
          { userId: "linus", name: "Linus", isYou: false, isInWorkspace: false },
        ],
        isNotes: false,
        lastEntryAt: null,
      },
    });
    expect(list[2]?.conversation?.isNotes).toBe(true);
    expect(list[0]?.conversation).toBeNull();
  });

  it("names a conversation by its title, never with a #", () => {
    const state = loadedWith(fromChannelList(serverList(), "ada").list);
    expect(isConversation(state, "id-group")).toBe(true);
    expect(isConversation(state, "id-design")).toBe(false);
    expect(placeNameOf(state, "id-group")).toEqual({
      kind: "conversation",
      name: "Grace, Linus",
    });
    expect(placeNameOf(state, "id-notes")).toEqual({ kind: "conversation", name: "Ada (you)" });
    expect(placeNameOf(state, "id-design")).toEqual({ kind: "channel", name: "#design" });
    expect(channelNameOf(state, "id-grace")).toBe("@Grace");
    expect(channelNameOf(state, "id-design")).toBe("design");
    expect(channelNameOf(state, "id-unknown")).toBeUndefined();
  });

  it("selects a remembered conversation as it does a channel", () => {
    const state = loadedWith(fromChannelList(serverList(), "ada").list, [
      { accountId: "ada", workspaceId: engine.workspaceId, channelId: "id-grace" },
    ]);
    expect(selectedChannelId(state)).toBe("id-grace");
    const [, hidden] = removeChannel(state, "id-grace");
    expect(selectedChannelId(hidden)).toBe("id-general");
  });

  it("places a conversation just opened after the notes, and the notes first", () => {
    const state = loadedWith(fromChannelList(serverList(), "ada").list);
    const [opened] = fromChannelList(
      {
        _tag: "ChannelList",
        channels: [],
        conversations: [conversationOf("id-new", ["Alan"])],
        unlistedConversationIds: [],
      },
      "ada",
    ).list;
    const withNew = addConversation(state, opened ?? channel("never"));
    expect(withNew.channels.map((entry) => entry.id)).toEqual([
      "id-general",
      "id-design",
      "id-notes",
      "id-new",
      "id-grace",
      "id-group",
    ]);
    const reopened = addConversation(withNew, withNew.channels[5] ?? channel("never"));
    expect(reopened.channels.map((entry) => entry.id).slice(2)).toEqual([
      "id-notes",
      "id-group",
      "id-new",
      "id-grace",
    ]);
    // A channel created meanwhile still goes among the channels.
    const created = addChannel(reopened, channel("alpha"));
    expect(created.channels.map((entry) => entry.id).slice(0, 3)).toEqual([
      "id-general",
      "id-alpha",
      "id-design",
    ]);
    expect(created.channels.at(-1)?.id).toBe("id-grace");
  });

  it("loads the people to message, keeping only the latest load", () => {
    const state = loadedWith([channel("general")]);
    const [first, loading] = startCandidatesLoad(state);
    const [second, again] = startCandidatesLoad(loading);
    const candidate = {
      _tag: "ConversationCandidate" as const,
      userId: "grace",
      name: "Grace",
      email: "grace@test.invalid",
      image: null,
      role: "member" as const,
    };
    const late = finishCandidatesLoad(again, first?.load ?? 0, { kind: "loaded", list: [] });
    expect(late).toBe(again);
    const loaded = finishCandidatesLoad(again, second?.load ?? 0, {
      kind: "loaded",
      list: [candidate],
    });
    expect(channelsForView(loaded)?.candidates).toEqual({
      status: "loaded",
      people: [{ userId: "grace", name: "Grace", email: "grace@test.invalid", role: "member" }],
    });
  });

  it("keeps the conversations out of the list that the person can reach, from a load or an answer", () => {
    const [started, loading] = startLoad(loadedWith([channel("general")]));
    const loaded = finishLoad(loading, started?.load ?? 0, {
      kind: "loaded",
      ...fromChannelList(
        {
          ...serverList(),
          hiddenConversations: [conversationOf("id-hidden", ["Linus"])],
        },
        "ada",
      ),
    });
    expect(hiddenIds(loaded)).toEqual(["id-hidden"]);
    const [other] = fromChannelList(
      { ...serverList(), conversations: [conversationOf("id-other", ["Alan"])] },
      "ada",
    ).list.filter((entry) => entry.conversation !== null);
    const answered = setChannels(loaded, loaded.channels, other === undefined ? [] : [other]);
    expect(hiddenIds(answered)).toEqual(["id-other"]);
    // A failed load keeps the ones the list had.
    const failed = finishLoad(...startLoadOf(answered), { kind: "failed" });
    expect(hiddenIds(failed)).toEqual(["id-other"]);
  });

  it("hides a conversation optimistically, drops stale loads, and reloads when confirmed", () => {
    const state = loadedWith(fromChannelList(serverList(), "ada").list, [
      { accountId: "ada", workspaceId: engine.workspaceId, channelId: "id-grace" },
    ]);
    // A load started before the hide no longer counts once startHide runs.
    const [out, loading] = startLoad(state);
    const hidden = startHide(loading, "id-grace");
    expect(hidden.channels.map((entry) => entry.id)).not.toContain("id-grace");
    expect(hidden.hiddenConversations.map((entry) => entry.id)).toEqual(["id-grace"]);
    expect(selectedChannelId(hidden)).toBe("id-general");
    expect(
      finishLoad(hidden, out?.load ?? 0, {
        kind: "loaded",
        list: state.channels,
        hiddenConversations: [],
      }),
    ).toBe(hidden);

    // Server confirms: a fresh reload starts with a newer number and decides.
    const [load, finished] = finishHide(hidden, "id-grace");
    expect(load?.load).toBeGreaterThan(out?.load ?? 0);
    const back = finishLoad(finished, load?.load ?? 0, {
      kind: "loaded",
      list: state.channels,
      hiddenConversations: [],
    });
    expect(back.channels.map((entry) => entry.id)).toContain("id-grace");
  });

  it("rolls back a refused optimistic hide unless newer state superseded it, and defers reload across concurrent hides", () => {
    const state = loadedWith(fromChannelList(serverList(), "ada").list, [
      { accountId: "ada", workspaceId: engine.workspaceId, channelId: "id-grace" },
    ]);
    const hiding = startHide(state, "id-grace");

    // Refused with nothing newer: restores conversation and remembered selection.
    const [rollbackLoad, restored] = rollbackHide(hiding, "id-grace");
    expect(rollbackLoad).toBeUndefined();
    expect(idsOf(restored)).toContain("id-grace");
    expect(selectedChannelId(restored)).toBe("id-grace");
    expect(restored.hiddenConversations).toEqual([]);

    // A fresh server list landed while hide was in flight: rollback does not clobber it.
    const listed = finishLoad(...startLoadOf(hiding), {
      kind: "loaded",
      list: state.channels.filter((c) => c.id !== "id-grace"),
      hiddenConversations: [],
    });
    const [, afterListed] = rollbackHide(listed, "id-grace");
    expect(idsOf(afterListed)).not.toContain("id-grace");

    // ChannelNotFound removed it from everywhere: rollback does not restore it.
    const [, gone] = removeChannel(hiding, "id-grace");
    const [, afterGone] = rollbackHide(gone, "id-grace");
    expect(idsOf(afterGone)).not.toContain("id-grace");

    // Two concurrent hides: first finish defers reload until second settles.
    const withTwo = loadedWith(
      [
        ...fromChannelList(serverList(), "ada").list,
        fromConversation(hiddenOf("id-alan", ["Alan"], "2026-11-02T00:00:00.000Z"), "ada"),
      ],
      [{ accountId: "ada", workspaceId: engine.workspaceId, channelId: "id-grace" }],
    );
    const bothHiding = startHide(startHide(withTwo, "id-grace"), "id-alan");
    const [firstLoad, afterFirst] = finishHide(bothHiding, "id-grace");
    expect(firstLoad).toBeUndefined();
    expect(afterFirst.needsReloadAfterHide).toBe(true);
    const [secondLoad, afterSecond] = rollbackHide(afterFirst, "id-alan");
    expect(secondLoad).toBeDefined();
    expect(idsOf(afterSecond)).toContain("id-alan");
    expect(idsOf(afterSecond)).not.toContain("id-grace");
  });

  it("supports optimistic leave, join, and single-channel edits with race-safe rollback", () => {
    const initial = loadedWith(fromChannelList(serverList(), "ada").list, [
      { accountId: "ada", workspaceId: engine.workspaceId, channelId: "id-design" },
    ]);
    const design = initial.channels.find((c) => c.id === "id-design")!;
    const [browseLoad, browseState] = startBrowseLoad(initial);
    const withBrowse = finishBrowseLoad(browseState, browseLoad?.load ?? 0, {
      kind: "loaded",
      list: [design, { ...channel("lounge"), isInChannel: false }],
    });

    // Optimistic leave + rollback.
    const left = leaveChannelHere(withBrowse, "id-design");
    expect(idsOf(left)).not.toContain("id-design");
    expect(selectedChannelId(left)).toBe("id-general");
    expect(left.browse?.channels.find((c) => c.id === "id-design")?.isInChannel).toBe(false);
    const restoredLeft = restoreLeftChannel(left, design);
    expect(idsOf(restoredLeft)).toContain("id-design");
    expect(restoredLeft.browse?.channels.find((c) => c.id === "id-design")?.isInChannel).toBe(true);

    // Optimistic join + rollback preserving later navigation.
    const loungeChannel = withBrowse.browse!.channels.find((c) => c.id === "id-lounge")!;
    const [joinSnap, joined] = joinChannelHere(
      withBrowse,
      "ada",
      engine.workspaceId,
      loungeChannel,
    );
    expect(idsOf(joined)).toContain("id-lounge");
    expect(selectedChannelId(joined)).toBe("id-lounge");
    expect(joined.browse?.channels.find((c) => c.id === "id-lounge")?.isInChannel).toBe(true);
    const restoredJoin = restoreJoinedChannel(joined, joinSnap);
    expect(idsOf(restoredJoin)).not.toContain("id-lounge");
    expect(selectedChannelId(restoredJoin)).toBe("id-design");

    // Per-field optimistic edits: failing description rollback does not revert a concurrent rename.
    const renamePatch = channelFieldPatch(design, { kind: "name", value: "brand" });
    const descPatch = channelFieldPatch(design, { kind: "description", value: "Visual systems" });
    const renamed = applyChannelFieldOptimistically(initial, "id-design", renamePatch);
    const withDescription = applyChannelFieldOptimistically(renamed, "id-design", descPatch);
    const afterDescRollback = revertChannelFieldIfUnchanged(
      withDescription,
      "id-design",
      descPatch,
    );
    expect(afterDescRollback.channels.find((c) => c.id === "id-design")?.name).toBe("brand");
    expect(afterDescRollback.channels.find((c) => c.id === "id-design")?.description).toBe(
      design.description ?? null,
    );

    // Superseded rename rollback is skipped; matching rename rolls back cleanly.
    const studioPatch = channelFieldPatch(
      { ...design, name: "brand" },
      { kind: "name", value: "studio" },
    );
    const superseded = applyChannelFieldOptimistically(renamed, "id-design", studioPatch);
    expect(
      revertChannelFieldIfUnchanged(superseded, "id-design", renamePatch).channels.find(
        (c) => c.id === "id-design",
      )?.name,
    ).toBe("studio");
    expect(
      revertChannelFieldIfUnchanged(renamed, "id-design", renamePatch).channels.find(
        (c) => c.id === "id-design",
      )?.name,
    ).toBe("design");

    // listVersion increases monotonically across workspace switches so stale rollbacks never match.
    const [, switched] = followSelection(
      renamed,
      { ...engine, workspaceId: "00000000-0000-4000-8000-000000000002" },
      [],
    );
    expect(switched.listVersion).toBeGreaterThan(renamed.listVersion);
  });

  it("forgets the sequences heard whenever a whole list is put in place, and for another workspace", () => {
    const state = loadedWith(fromChannelList(serverList(), "ada").list);
    const now = DateTime.makeUnsafe("2026-11-28T12:00:00.000Z");
    const heard = bumpConversation(state, "id-grace", 4, now);
    expect(heard.conversationSequences.get("id-grace")).toBe(4);
    const loaded = finishLoad(...startLoadOf(heard), {
      kind: "loaded",
      list: state.channels,
      hiddenConversations: [],
    });
    expect(loaded.conversationSequences.size).toBe(0);
    expect(setChannels(heard, state.channels, []).conversationSequences.size).toBe(0);
    const [, other] = followSelection(
      heard,
      { ...engine, workspaceId: "00000000-0000-4000-8000-000000000002" },
      [],
    );
    expect(other.conversationSequences.size).toBe(0);
    // The same workspace with the same token keeps them.
    expect(followSelection(heard, engine, [])[1].conversationSequences.get("id-grace")).toBe(4);
  });

  it("loads once more after an answer to a load that was out when a conversation moved", () => {
    const state = loadedWith(fromChannelList(serverList(), "ada").list);
    const now = DateTime.makeUnsafe("2026-11-28T12:00:00.000Z");
    // A move with no load out needs none.
    const quiet = bumpConversation(state, "id-group", 4, now);
    expect(loadAgainAfterBump(quiet)[0]).toBeUndefined();
    const [loading, number] = startLoadOf(state);
    const moved = bumpConversation(loading, "id-group", 4, now);
    // Not while that load is still out.
    expect(loadAgainAfterBump(moved)[0]).toBeUndefined();
    // Its answer, older than the move, puts the old order back for now…
    const answered = finishLoad(moved, number, {
      kind: "loaded",
      list: state.channels,
      hiddenConversations: [],
    });
    expect(answered.channels.map((entry) => entry.id).slice(2)).toEqual([
      "id-notes",
      "id-grace",
      "id-group",
    ]);
    // …and one more load follows, once.
    const [again, reloading] = loadAgainAfterBump(answered);
    expect(again?.load).toBeGreaterThan(number);
    expect(reloading.load).toBe(again?.load);
    const settled = finishLoad(reloading, again?.load ?? 0, {
      kind: "loaded",
      list: state.channels,
      hiddenConversations: [],
    });
    expect(loadAgainAfterBump(settled)[0]).toBeUndefined();
    // A failed load is followed by one more too: the move asked for no load
    // of its own, and the failed one may have been to repair other rows.
    const failed = finishLoad(moved, number, { kind: "failed" });
    const [retry, retrying] = loadAgainAfterBump(failed);
    expect(retry?.load).toBeGreaterThan(number);
    // Once: a server that stays down is not asked again.
    const failedAgain = finishLoad(retrying, retry?.load ?? 0, { kind: "failed" });
    expect(loadAgainAfterBump(failedAgain)[0]).toBeUndefined();
  });

  it("moves a conversation up for a newer entry only, and leaves channels and unknown ones alone", () => {
    const state = loadedWith(fromChannelList(serverList(), "ada").list);
    const now = DateTime.makeUnsafe("2026-11-28T12:00:00.000Z");
    const bumped = bumpConversation(state, "id-group", 4, now);
    expect(bumped.channels.map((entry) => entry.id)).toEqual([
      "id-general",
      "id-design",
      "id-notes",
      "id-group",
      "id-grace",
    ]);
    expect(bumped.channels[3]?.conversation?.lastEntryAt).toEqual(now);
    // A notice no newer than one heard does not move it again.
    const graceFirst = bumpConversation(bumped, "id-grace", 2, now);
    expect(bumpConversation(graceFirst, "id-group", 4, now)).toBe(graceFirst);
    expect(bumpConversation(graceFirst, "id-group", 3, now)).toBe(graceFirst);
    expect(bumpConversation(graceFirst, "id-group", 5, now).channels[3]?.id).toBe("id-group");
    // The notes keep their place at the top.
    expect(bumpConversation(state, "id-notes", 9, now).channels[2]?.id).toBe("id-notes");
    expect(bumpConversation(state, "id-design", 9, now)).toBe(state);
    expect(bumpConversation(state, "id-unknown", 9, now)).toBe(state);
  });
});

/** A file of a message, as a send carries it. */
const file = (id: string): MessageFile => ({
  id,
  name: `${id}.txt`,
  size: 1,
  kind: null,
  width: null,
  height: null,
  hasPreview: false,
});

/** The person's own message just saved, with what its preview reads. */
const saved = (
  text: string,
  files: ReadonlyArray<MessageFile> = [],
  reply: EntryWords["reply"] = null,
): EntryWords => ({
  text,
  author: { userId: "ada", name: "Ada" },
  files,
  reply,
  event: null,
});

describe("a conversation's preview after a move", () => {
  const now = DateTime.makeUnsafe("2026-11-28T12:00:00.000Z");
  it("shows the person's own message saved as the server would", () => {
    const state = loadedWith(fromChannelList(serverList(), "ada").list);
    const preview = savedEntryPreview(state, "id-grace", saved("Hi  <@grace>\nsee **you**"));
    expect(preview).toEqual({
      kind: "message",
      text: "Hi @Grace see you",
      authorName: "Ada",
      isSelf: true,
    });
    expect(savedEntryPreview(state, "id-grace", saved("", [file("a"), file("b")]))?.text).toBe(
      "Shared 2 files",
    );
    expect(savedEntryPreview(state, "id-design", saved("hello"))).toBeUndefined();
    // Thread-only replies never replace the main-list preview; also-in-channel replies do.
    expect(
      savedEntryPreview(state, "id-grace", saved("side note", [], { alsoInChannel: false })),
    ).toBeUndefined();
    expect(
      savedEntryPreview(state, "id-grace", saved("broadcast", [], { alsoInChannel: true }))?.text,
    ).toBe("broadcast");
    if (preview === undefined) throw new Error("No preview");
    const moved = bumpConversation(state, "id-grace", 4, now, { preview });
    expect(moved.channels.find((entry) => entry.id === "id-grace")?.conversation).toMatchObject({
      lastEntryAt: now,
      lastEntryPreview: preview,
    });
  });

  it("asks for no load after the one that follows a live notice's move", () => {
    const state = loadedWith(fromChannelList(serverList(), "ada").list);
    const [loading] = startLoadOf(state);
    expect(
      bumpConversation(loading, "id-grace", 4, now, { loadFollows: true }).bumpedDuringLoad,
    ).toBe(false);
    expect(bumpConversation(loading, "id-grace", 4, now).bumpedDuringLoad).toBe(true);
  });
});

/** Message `sequence` of someone else, saved `sequence` minutes past noon. */
const heardFrom = (sequence: number, text: string, more: Partial<EntryWords> = {}) => ({
  ...saved(text),
  author: { userId: "grace", name: "Grace" },
  ...more,
  sequence,
  createdAt: DateTime.makeUnsafe(Date.UTC(2026, 10, 28, 12, sequence)),
});
const loadedList = () => loadedWith(fromChannelList(serverList(), "ada").list);
const graceIn = (state: ChannelsState) =>
  state.channels.find((entry) => entry.id === "id-grace")?.conversation;

describe("a message read for a conversation of the list", () => {
  const reply = { alsoInChannel: false };

  it("shows it as the server's list would: whose it is, and nothing for an entry without words", () => {
    const state = loadedList();
    const previewOf = (message: EntryWords) => savedEntryPreview(state, "id-grace", message);
    expect(previewOf(heardFrom(5, "Hi <@ada>, <@nobody>"))).toEqual({
      kind: "message",
      text: "Hi @Ada, @unknown",
      authorName: "Grace",
      isSelf: false,
    });
    expect(previewOf(heardFrom(5, "", { files: [file("a")] }))).toMatchObject({
      kind: "file",
      text: "Shared a file",
      isSelf: false,
    });
    const slackAuthor = {
      slackPersonId: "slack-1",
      name: "Linus",
      kind: "person" as const,
      company: null,
      hasPicture: false,
    };
    expect(previewOf(heardFrom(5, "From Slack", { author: null, slackAuthor }))).toMatchObject({
      authorName: "Linus",
      isSelf: false,
    });
    // An account that is gone.
    expect(previewOf(heardFrom(5, "Bye", { author: null }))).toMatchObject({
      authorName: null,
      isSelf: false,
    });
    expect(previewOf(heardFrom(5, "aside", { reply }))).toBeUndefined();
    expect(previewOf(heardFrom(5, "", { deletedAt: DateTime.makeUnsafe(0) }))).toBeUndefined();
    expect(
      previewOf(
        heardFrom(5, "", { event: { _tag: "PeopleAdded", people: [], sharedHistory: false } }),
      ),
    ).toBeUndefined();
    // The server reads only the first 1,000 code points of a text.
    expect(previewOf(heardFrom(5, `👋${" ".repeat(999)}late`))?.text).toBe("👋");
  });

  it("moves the conversation up with the message's own time and words", () => {
    const { state, isUnsure } = enterMessage(loadedList(), "id-group", heardFrom(5, "Both of you"));
    expect(isUnsure).toBe(false);
    expect(state.channels.map((entry) => entry.id).slice(2)).toEqual([
      "id-notes",
      "id-group",
      "id-grace",
    ]);
    expect(state.channels[3]?.conversation).toMatchObject({
      lastEntryAt: heardFrom(5, "").createdAt,
      lastEntryPreview: { text: "Both of you" },
    });
    // The same message again changes nothing, and is not worth reading.
    expect(lacksEntry(state, "id-group", 5)).toBe(false);
    expect(lacksEntry(state, "id-group", 6)).toBe(true);
    expect(enterMessage(state, "id-group", heardFrom(5, "Both of you")).state).toBe(state);
    // A channel, and one the list lacks.
    expect(lacksEntry(state, "id-design", 9)).toBe(false);
    expect(lacksEntry(state, "id-unknown", 9)).toBe(false);
  });

  it("keeps the newest of two messages read at once, whichever answers first", () => {
    const newest = enterMessage(loadedList(), "id-grace", heardFrom(6, "Second")).state;
    const late = enterMessage(newest, "id-grace", heardFrom(5, "First"));
    expect(late).toEqual({ state: newest, isUnsure: false });
    expect(graceIn(late.state)?.lastEntryPreview?.text).toBe("Second");
  });

  it("moves for a plain reply without its words, and is unsure of a message read after it", () => {
    const before = enterMessage(loadedList(), "id-grace", heardFrom(5, "Before")).state;
    const replied = enterMessage(before, "id-grace", heardFrom(7, "aside", { reply })).state;
    expect(graceIn(replied)).toMatchObject({
      lastEntryAt: heardFrom(7, "").createdAt,
      lastEntryPreview: { text: "Before" },
    });
    // Its words are the newest the DMs list shows, or an older one's: the list says.
    expect(lacksEntry(replied, "id-grace", 6)).toBe(true);
    expect(enterMessage(replied, "id-grace", heardFrom(6, "Between"))).toEqual({
      state: replied,
      isUnsure: true,
    });
    // A reply behind it has no words to lose.
    expect(enterMessage(replied, "id-grace", heardFrom(6, "aside", { reply })).isUnsure).toBe(
      false,
    );
  });

  it("never puts a message read before a list landed over that list", () => {
    const at = (sequence: number, text: string) => {
      const entered = enterMessage(loadedList(), "id-grace", heardFrom(sequence, text)).state;
      return setChannels(entered, entered.channels, []);
    };
    // The list holds the message already, edited since it was read.
    const edited = at(5, "Edited");
    expect(enterMessage(edited, "id-grace", heardFrom(5, "Old words"))).toEqual({
      state: edited,
      isUnsure: false,
    });
    // The list is past it.
    const newer = at(6, "Newer");
    expect(enterMessage(newer, "id-grace", heardFrom(5, "Older"))).toEqual({
      state: newer,
      isUnsure: true,
    });
    // The list is from before it.
    const older = at(5, "Older");
    expect(
      graceIn(enterMessage(older, "id-grace", heardFrom(6, "Newer")).state)?.lastEntryPreview?.text,
    ).toBe("Newer");
  });

  it("asks for one more load when it moved during one, whose answer may be older", () => {
    const [loading] = startLoadOf(loadedList());
    expect(enterMessage(loading, "id-grace", heardFrom(5, "Hi")).state.bumpedDuringLoad).toBe(true);
  });
});

/** The ids of `state`'s list, in order. */ /** The ids of `state`'s list, in order. */
const idsOf = (state: ChannelsState) => state.channels.map((entry) => entry.id);

/** Starts a load of `state`'s list, as `finishLoad`'s first two arguments. */
const startLoadOf = (state: ChannelsState) => {
  const [started, loading] = startLoad(state);
  return [loading, started?.load ?? 0] as const;
};

/** A conversation hidden from Home, as the server sends it, with its newest entry. */
const hiddenOf = (id: string, others: ReadonlyArray<string>, lastEntryAt: string) => ({
  ...conversationOf(id, others),
  lastEntryAt: DateTime.makeUnsafe(lastEntryAt),
  lastEntryPreview: {
    kind: "message" as const,
    text: "see you",
    authorName: others[0] ?? null,
    isSelf: false,
  },
});

/** The server's list with one conversation hidden from Home. */
const withHidden = (): ChannelList => ({
  ...serverList(),
  hiddenConversations: [hiddenOf("id-hidden", ["Linus"], "2026-11-02T00:00:00.000Z")],
});

/** The state after `engine`'s list loaded from the server's `answer`. */
const loadedFrom = (answer: ChannelList, from: ChannelsState = loadedWith([])) => {
  const [loading, load] = startLoadOf(from);
  return finishLoad(loading, load, { kind: "loaded", ...fromChannelList(answer, "ada") });
};

describe("hidden conversations for the DMs list", () => {
  it("keeps them apart from the list, with their previews, and shows them to the window", () => {
    const state = loadedFrom(withHidden());
    expect(state.channels.map((entry) => entry.id)).not.toContain("id-hidden");
    expect(state.hiddenConversations.map((entry) => entry.id)).toEqual(["id-hidden"]);
    expect(state.hiddenConversations[0]?.conversation?.lastEntryPreview?.text).toBe("see you");
    expect(channelsForView(state)?.hiddenConversations?.map((entry) => entry.id)).toEqual([
      "id-hidden",
    ]);
    expect(isConversation(state, "id-hidden")).toBe(true);
    // A server before them sends none.
    expect(loadedFrom(serverList()).hiddenConversations).toEqual([]);
  });

  it("keeps the ids a server before them names, so the cache keeps their unsent messages", () => {
    // `serverList` names "id-hidden" only among `unlistedConversationIds`.
    const older = loadedFrom(serverList());
    expect(older.hiddenConversations).toEqual([]);
    expect(unlistedIdsOfState(older)).toEqual(["id-hidden"]);
    // A newer server's hidden conversations are the ids it names.
    const newer = loadedFrom({ ...withHidden(), unlistedConversationIds: ["id-hidden"] });
    expect(unlistedIdsOfState(newer)).toEqual(["id-hidden"]);
    // A conversation taken away leaves them.
    expect(unlistedIdsOfState(removeChannel(older, "id-hidden")[1])).toEqual([]);
  });

  it("views a hidden one without bringing it back to the list or remembering it", () => {
    const state = loadedFrom(withHidden());
    const viewing = startViewingConversation(state, "id-hidden");
    expect(viewing?.viewedChannel?.id).toBe("id-hidden");
    expect(selectedChannelId(viewing ?? state)).toBe("id-hidden");
    expect(viewing?.channels.map((entry) => entry.id)).toEqual(state.channels.map((e) => e.id));
    expect(viewing?.remembered).toEqual(state.remembered);
    // Only what the DMs list offers.
    expect(startViewingConversation(state, "id-grace")).toBeUndefined();
    expect(startViewingConversation(state, "id-unknown")).toBeUndefined();
  });

  it("keeps viewing it across loads and Browse, and adopts it once a message brings it back", () => {
    const viewing = startViewingConversation(loadedFrom(withHidden()), "id-hidden");
    if (viewing === undefined) {
      throw new Error("not viewing");
    }
    const [browseStarted, browseLoading] = startBrowseLoad(viewing);
    const browsed = finishBrowseLoad(browseLoading, browseStarted?.load ?? 0, {
      kind: "loaded",
      list: [channel("general")],
    });
    expect(browsed.viewedChannel?.id).toBe("id-hidden");
    expect(loadedFrom(withHidden(), browsed).viewedChannel?.id).toBe("id-hidden");
    const back: ChannelList = {
      ...serverList(),
      conversations: [...serverList().conversations, conversationOf("id-hidden", ["Linus"])],
      unlistedConversationIds: [],
      hiddenConversations: [],
    };
    const loaded = loadedFrom(back, browsed);
    const [remembered, adopted] = adoptViewedChannel(loaded);
    expect(remembered?.[0]?.channelId).toBe("id-hidden");
    expect(adopted.viewedChannel).toBeNull();
    expect(selectedChannelId(adopted)).toBe("id-hidden");
    // Gone from both: no longer viewed.
    const gone = loadedFrom({ ...serverList(), hiddenConversations: [] }, browsed);
    expect(gone.viewedChannel).toBeNull();
  });

  it("puts a conversation just hidden among the hidden ones, newest first", () => {
    const listed = loadedFrom({
      ...withHidden(),
      conversations: [
        ...serverList().conversations,
        hiddenOf("id-newer", ["Grace"], "2026-11-05T00:00:00.000Z"),
      ],
    });
    const hidden = startHide(listed, "id-newer");
    expect(hidden.channels.map((entry) => entry.id)).not.toContain("id-newer");
    expect(hidden.hiddenConversations.map((entry) => entry.id)).toEqual(["id-newer", "id-hidden"]);
    // Found gone, it leaves the hidden ones too.
    const [, removed] = removeChannel(hidden, "id-hidden");
    expect(removed.hiddenConversations.map((entry) => entry.id)).toEqual(["id-newer"]);
  });

  it("takes a conversation the person hid out of the hidden ones when they start or open it again", () => {
    const loaded = loadedFrom(withHidden());
    const [hidden] = loaded.hiddenConversations;
    if (hidden === undefined) {
      throw new Error("no hidden conversation");
    }
    const started = addConversation(loaded, hidden);
    expect(started.hiddenConversations).toEqual([]);
    expect(started.channels.filter((entry) => entry.id === "id-hidden")).toHaveLength(1);
    expect(isListed(started, "id-hidden")).toBe(true);
    // Opened while being viewed from the DMs list: listed once, and adopted.
    const viewing = startViewingConversation(loaded, "id-hidden");
    if (viewing === undefined) {
      throw new Error("not viewing");
    }
    const [remembered, adopted] = adoptViewedChannel(addConversation(viewing, hidden));
    expect(remembered?.[0]?.channelId).toBe("id-hidden");
    expect(adopted.hiddenConversations).toEqual([]);
    expect(
      channelsForView(adopted)?.channels.filter((entry) => entry.id === "id-hidden"),
    ).toHaveLength(1);
    expect(channelsForView(adopted)?.hiddenConversations).toEqual([]);
  });

  it("stores and preserves channel slackPeople across member updates and tracks pictured Slack people on screen", () => {
    const base = loadedWith([channel("general")]);
    const [started, loading] = startPeopleLoad(base, "id-general");
    const slackPerson = {
      id: "sp-nadia",
      name: "Nadia Rivera",
      external: true,
      company: "Example Partner",
      inChannel: true,
      hasPicture: true,
    };
    const member: ChannelMember = {
      _tag: "ChannelMember",
      userId: "ada",
      name: "Ada",
      email: "ada@test.invalid",
      image: null,
      role: "owner",
      joinedAt: DateTime.makeUnsafe("2026-11-01T00:00:00.000Z"),
    };
    const loaded = finishPeopleLoad(loading, started?.load ?? 0, {
      kind: "loaded",
      list: [member],
      slackPeople: [slackPerson],
      slackPeopleHasMore: true,
    });
    expect(channelsForView(loaded)?.people?.slackPeople).toEqual([slackPerson]);
    expect(channelsForView(loaded)?.people?.slackPeopleHasMore).toBe(true);
    expect(heldSlackPersonIn(loaded, "ada", engine.workspaceId, "sp-nadia")).toBe(true);
    expect(heldSlackPersonIn(loaded, "ada", engine.workspaceId, "sp-other")).toBe(false);
    // Merging scoped search results adds new teammates, deduplicates, and authorizes their avatars.
    const searched = {
      id: "sp-zoe",
      name: "Zoe Zhang",
      external: false,
      company: null,
      inChannel: false,
      hasPicture: true,
    };
    const merged = mergeChannelSlackPeople(
      loaded,
      "id-general",
      [slackPerson, searched],
      loaded.people?.slackPeopleVersion,
    );
    expect(channelsForView(merged)?.people?.slackPeople).toEqual([slackPerson, searched]);
    expect(heldSlackPersonIn(merged, "ada", engine.workspaceId, "sp-zoe")).toBe(true);
    // Updating Zeke members without slackPeople (add/remove member) preserves slackPeople, hasMore, and version.
    const updated = setPeople(merged, "id-general", [member]);
    expect(channelsForView(updated)?.people?.slackPeople).toEqual([slackPerson, searched]);
    expect(channelsForView(updated)?.people?.slackPeopleHasMore).toBe(true);
    // A full people reload bumps slackPeopleVersion so a stale search response is ignored.
    const staleVersion = merged.people?.slackPeopleVersion ?? 0;
    const [reloadedStart, reloading] = startPeopleLoad(updated, "id-general");
    const reloaded = finishPeopleLoad(reloading, reloadedStart?.load ?? 0, {
      kind: "loaded",
      list: [member],
      slackPeople: [slackPerson],
      slackPeopleHasMore: true,
    });
    const staleIgnored = mergeChannelSlackPeople(reloaded, "id-general", [searched], staleVersion);
    expect(channelsForView(staleIgnored)?.people?.slackPeople).toEqual([slackPerson]);
    // Switching channels A -> B -> A gives the fresh load a strictly higher slackPeopleVersion so stale searches from the first visit are rejected.
    const [otherStart, loadingOther] = startPeopleLoad(reloaded, "id-other");
    const loadedOther = finishPeopleLoad(loadingOther, otherStart?.load ?? 0, {
      kind: "loaded",
      list: [member],
      slackPeople: [],
      slackPeopleHasMore: false,
    });
    const [backStart, loadingBack] = startPeopleLoad(loadedOther, "id-general");
    const back = finishPeopleLoad(loadingBack, backStart?.load ?? 0, {
      kind: "loaded",
      list: [member],
      slackPeople: [slackPerson],
      slackPeopleHasMore: true,
    });
    expect(back.people?.slackPeopleVersion).toBeGreaterThan(
      reloaded.people?.slackPeopleVersion ?? 0,
    );
    expect(
      mergeChannelSlackPeople(back, "id-general", [searched], reloaded.people?.slackPeopleVersion),
    ).toBe(back);
    // At the 2,000-person cap, merging new search hits evicts oldest non-channel rows rather than dropping hits.
    const rosterFill = Array.from({ length: 1999 }, (_, index) => ({
      id: `sp-fill-${index}`,
      name: `Roster ${index}`,
      external: false,
      company: null,
      inChannel: false,
    }));
    const full = mergeChannelSlackPeople(
      reloaded,
      "id-general",
      rosterFill,
      reloaded.people?.slackPeopleVersion,
    );
    expect(full.people?.slackPeople).toHaveLength(2000);
    const afterEvict = mergeChannelSlackPeople(
      full,
      "id-general",
      [searched],
      full.people?.slackPeopleVersion,
    );
    expect(afterEvict.people?.slackPeople).toHaveLength(2000);
    expect(afterEvict.people?.slackPeople.some((entry) => entry.id === "sp-nadia")).toBe(true);
    expect(afterEvict.people?.slackPeople.some((entry) => entry.id === "sp-zoe")).toBe(true);
    expect(afterEvict.people?.slackPeople.some((entry) => entry.id === "sp-fill-0")).toBe(false);
  });
});
