import type { ChannelList, ChannelMember, ChannelView, Conversation } from "@zeke/shared";
import { DateTime } from "effect";
import { describe, expect, it } from "vitest";
import {
  addChannel,
  addConversation,
  adoptViewedChannel,
  bumpConversation,
  channelNameOf,
  channelOnScreen,
  channelsForView,
  type ChannelsState,
  finishBrowseLoad,
  finishCandidatesLoad,
  finishLoad,
  finishPeopleLoad,
  followSelection,
  fromChannelList,
  hideConversationHere,
  isConversation,
  loadAgainAfterBump,
  maxRememberedChannels,
  noChannels,
  placeNameOf,
  rememberChannel,
  rememberChoice,
  removeChannel,
  replaceChannel,
  selectedChannelId,
  setChannels,
  startBrowseLoad,
  startCandidatesLoad,
  startHide,
  startLoad,
  startPeopleLoad,
  startViewingChannel,
} from "../src/main/channels/channelLists.ts";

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
    unlistedConversationIds: [],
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
      unlistedConversationIds: [],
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
      unlistedConversationIds: [],
    });
    expect(late.channels.map((candidate) => candidate.name)).toEqual(["general"]);
    // A load started afterwards still counts.
    const [next, loading] = startLoad(late);
    const loaded = finishLoad(loading, next?.load ?? 0, {
      kind: "loaded",
      list: [channel("general"), channel("lounge")],
      unlistedConversationIds: [],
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
      unlistedConversationIds: [],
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
      unlistedConversationIds: [],
    });
    expect(stale.channels.map((candidate) => candidate.name)).toEqual(["general"]);
    expect(stale.status).toBe("loading");
    // The new load, sent after the refusal, marks the list loaded.
    expect(fresh).toBeDefined();
    const answer = finishLoad(stale, fresh?.load ?? 0, {
      kind: "loaded",
      list: [channel("general")],
      unlistedConversationIds: [],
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
      finishLoad(gone, retry?.load ?? 0, { kind: "loaded", list: [], unlistedConversationIds: [] }),
    ).toBe(gone);
    const answer = finishLoad(gone, fresh?.load ?? 0, {
      kind: "loaded",
      list: [channel("general")],
      unlistedConversationIds: [],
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
      unlistedConversationIds: [],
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
      ...fromChannelList(serverList(), "ada"),
    });
    expect(loaded.unlistedConversationIds).toEqual(["id-hidden"]);
    const answered = setChannels(loaded, loaded.channels, ["id-other"]);
    expect(answered.unlistedConversationIds).toEqual(["id-other"]);
    // A failed load keeps the ids the list had.
    const failed = finishLoad(...startLoadOf(answered), { kind: "failed" });
    expect(failed.unlistedConversationIds).toEqual(["id-other"]);
  });

  it("hides a conversation here as unlisted, and loads the list again with a new number", () => {
    const state = loadedWith(fromChannelList(serverList(), "ada").list, [
      { accountId: "ada", workspaceId: engine.workspaceId, channelId: "id-grace" },
    ]);
    // A load is out when the hide is answered: its answer, sent before
    // the hide, no longer counts.
    const [out, loading] = startLoad(startHide(state, "id-grace"));
    const [load, hidden] = hideConversationHere(loading, "id-grace");
    expect(hidden.channels.map((entry) => entry.id)).not.toContain("id-grace");
    expect(hidden.unlistedConversationIds).toEqual(["id-grace"]);
    expect(selectedChannelId(hidden)).toBe("id-general");
    expect(load?.load).toBeGreaterThan(out?.load ?? 0);
    expect(
      finishLoad(hidden, out?.load ?? 0, {
        kind: "loaded",
        list: state.channels,
        unlistedConversationIds: [],
      }),
    ).toBe(hidden);
    // The new load's answer decides, whatever it says.
    const back = finishLoad(hidden, load?.load ?? 0, {
      kind: "loaded",
      list: state.channels,
      unlistedConversationIds: [],
    });
    expect(back.channels.map((entry) => entry.id)).toContain("id-grace");
  });

  it("takes a hidden conversation out only when nothing moved it while the hide was out", () => {
    const state = loadedWith(fromChannelList(serverList(), "ada").list, [
      { accountId: "ada", workspaceId: engine.workspaceId, channelId: "id-grace" },
    ]);
    const now = DateTime.makeUnsafe("2026-11-28T12:00:00.000Z");
    const hiding = startHide(state, "id-grace");

    // A newer entry moved it, then the answer: it stays on screen, and a load follows.
    const moved = bumpConversation(hiding, "id-grace", 9, now);
    const [afterMove, keptAfterMove] = hideConversationHere(moved, "id-grace");
    expect(idsOf(keptAfterMove)).toContain("id-grace");
    expect(selectedChannelId(keptAfterMove)).toBe("id-grace");
    expect(keptAfterMove.unlistedConversationIds).not.toContain("id-grace");
    expect(afterMove).toBeDefined();

    // A list was put in place, then the answer: likewise.
    const listed = finishLoad(...startLoadOf(hiding), {
      kind: "loaded",
      list: state.channels,
      unlistedConversationIds: [],
    });
    const [afterList, keptAfterList] = hideConversationHere(listed, "id-grace");
    expect(idsOf(keptAfterList)).toContain("id-grace");
    expect(selectedChannelId(keptAfterList)).toBe("id-grace");
    expect(afterList).toBeDefined();
    const answered = setChannels(hiding, state.channels, []);
    expect(idsOf(hideConversationHere(answered, "id-grace")[1])).toContain("id-grace");

    // The answer first, then the news: it leaves at once, and the news brings it back.
    const [load, hidden] = hideConversationHere(hiding, "id-grace");
    expect(idsOf(hidden)).not.toContain("id-grace");
    expect(selectedChannelId(hidden)).toBe("id-general");
    const back = finishLoad(hidden, load?.load ?? 0, {
      kind: "loaded",
      list: state.channels,
      unlistedConversationIds: [],
    });
    expect(idsOf(back)).toContain("id-grace");
    expect(selectedChannelId(back)).toBe("id-grace");
  });

  it("forgets the sequences heard whenever a whole list is put in place, and for another workspace", () => {
    const state = loadedWith(fromChannelList(serverList(), "ada").list);
    const now = DateTime.makeUnsafe("2026-11-28T12:00:00.000Z");
    const heard = bumpConversation(state, "id-grace", 4, now);
    expect(heard.conversationSequences.get("id-grace")).toBe(4);
    const loaded = finishLoad(...startLoadOf(heard), {
      kind: "loaded",
      list: state.channels,
      unlistedConversationIds: [],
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
      unlistedConversationIds: [],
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
      unlistedConversationIds: [],
    });
    expect(loadAgainAfterBump(settled)[0]).toBeUndefined();
    // A failed load clears it: nothing to correct.
    const failed = finishLoad(moved, number, { kind: "failed" });
    expect(loadAgainAfterBump(failed)[0]).toBeUndefined();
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

/** The ids of `state`'s list, in order. */
const idsOf = (state: ChannelsState) => state.channels.map((entry) => entry.id);

/** Starts a load of `state`'s list, as `finishLoad`'s first two arguments. */
const startLoadOf = (state: ChannelsState) => {
  const [started, loading] = startLoad(state);
  return [loading, started?.load ?? 0] as const;
};
