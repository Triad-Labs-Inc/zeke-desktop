import type { DateTime } from "effect";
import {
  type Channel,
  type ChannelList,
  type ChannelMember,
  type ChannelSlackPerson,
  type ChannelsStatus,
  type ChannelView,
  type Conversation,
  type ConversationCandidate,
  type ConversationLastEntryPreview,
  conversationTitleOf,
  rememberedConversationName,
  type WorkspaceChannelsView,
} from "@zeke/shared";
import {
  conversationPreviewOf,
  conversationPreviewSourceLength,
} from "@zeke/shared/conversationPreviews";
import type { ChannelKey } from "../channelKey.ts";
import {
  freshViewedChannel,
  maxRememberedChannels,
  selectedChannelId,
  viewedAfterList,
} from "./viewedChannels.ts";

/**
 * What the app knows about the channels of the selected workspace. Plain
 * values and pure functions; `Channels` keeps them in one `Ref` and tells
 * the window after every change.
 *
 * Rules:
 *
 * - The lists follow the selection (`followSelection`), as the members do:
 *   they are loaded with the selecting account's token, and only while that
 *   account is `signed-in`.
 * - Another workspace starts from the person's channels as the local
 *   cache last saved them, whatever the account's status: the cache file
 *   is the account's own. While the account is being checked the list
 *   reads as `loading`, and once the check failed as `unreachable`, both
 *   with the cached channels still listed; the first load replaces them.
 * - Only the latest load of each list counts: the person's channels, the
 *   public channels and the people of a channel each keep the number of the
 *   load still out, and an answer applies only while it is still that
 *   number. Selecting another workspace starts afresh, so a late answer
 *   changes nothing. An action's answer applies only while the target is
 *   still the workspace and token it was sent with (`isTarget`). An answer
 *   that changes the person's channels forgets the list's load still out,
 *   which may predate it (`setChannels`; `removeChannel` sends a new one
 *   in its place).
 * - A failed load keeps the list it had and only changes the status: a
 *   failure is not "no channels".
 * - The channel on screen is computed, never stored: the channel being
 *   viewed, if any, else the one the person last chose in this workspace
 *   while they are still in it, else "general", else the first, else none
 *   (`selectedChannelId`). So a channel that leaves the list moves the
 *   selection on by itself.
 * - A channel being viewed (`viewedChannel`) is a public channel the person opened
 *   from Browse without joining it, so they can read it. It is the channel
 *   on screen although it is not in the list, and it is never remembered.
 *   It goes when the person chooses, creates or joins a channel
 *   (`rememberChoice`), when another workspace is selected, when it is found
 *   gone (`removeChannel`, or a Browse list without it), and when a load
 *   shows the person is now in it: then it is in the list, and
 *   `adoptViewedChannel` remembers it, as a join would.
 * - A hidden conversation (`hiddenConversations`, out of the list but
 *   reachable) opened from the DMs list is viewed the same way
 *   (`startViewingConversation`): on screen without coming back to the
 *   list, so Home still leaves it out. Its next message brings it back to
 *   the list (a load, which `Live` starts for a channel the list lacks),
 *   and `adoptViewedChannel` then remembers it. A load that no longer
 *   names it among the hidden or listed ones stops viewing it.
 * - The choices are remembered per account and workspace, the most recent
 *   first, at most `maxRememberedChannels` of them. `Channels` writes
 *   them only when the person chooses, creates or joins a channel, or a load
 *   shows they joined the channel they were viewing, so an outage at
 *   start-up cannot overwrite them.
 * - A conversation (direct messages) is a channel of the list too, with
 *   `conversation` set (see `ChannelView`): the server's list is its
 *   channels, then its conversations, and the state keeps that order. So
 *   selecting, remembering, the channel on screen and every service that
 *   follows it (`Messages`, the cache, the send queue, `Live`) handle a
 *   conversation by its id, as a channel. Only the channel actions
 *   (rename, join, leave, add or remove a person) are never sent for one
 *   (`isConversation`), and its name in words is its title
 *   (`placeNameOf`), never with a `#`.
 */

/**
 * The workspace the lists are for, and the token they are loaded with:
 * the selected workspace, as `Channels` reads it from `Workspaces` and
 * `Accounts`.
 */
export interface ChannelsTarget {
  readonly accountId: string;
  readonly workspaceId: string;
  /** Its name in the rail, for "You are no longer in …". */
  readonly workspaceName: string;
  /** The account's signed-in token; `undefined` while the account is not `signed-in`. */
  readonly token: string | undefined;
  /**
   * Whether the account is being checked with the server right now, so a
   * list without a token reads as `loading` rather than `unreachable`.
   */
  readonly accountChecking: boolean;
}

/** The channel the person last chose in one workspace, reached through one account. */
export interface RememberedChannel {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly channelId: string;
}

/** The people of one channel, loaded when the window asks. */
export interface ChannelPeople {
  readonly channelId: string;
  readonly status: ChannelsStatus;
  readonly members: ReadonlyArray<ChannelMember>;
  /** Unmatched Slack-only people mentionable in a Slack-linked channel. */
  readonly slackPeople: ReadonlyArray<ChannelSlackPerson>;
  /** Whether more Slack-only people exist on the server beyond the initial cap. */
  readonly slackPeopleHasMore: boolean;
  /** Incremented whenever a full load replaces `slackPeople`, so stale searches cannot merge over it. */
  readonly slackPeopleVersion: number;
  /** The number of the load still out, if any. */
  readonly load: number | undefined;
}

/** The workspace's public channels, loaded when the window opens Browse. */
export interface PublicChannels {
  readonly status: ChannelsStatus;
  readonly channels: ReadonlyArray<ChannelView>;
  /** The number of the load still out, if any. */
  readonly load: number | undefined;
}

/** The people the person may message, loaded when the window asks. */
export interface ConversationCandidates {
  readonly status: ChannelsStatus;
  readonly people: ReadonlyArray<ConversationCandidate>;
  /** The number of the load still out, if any. */
  readonly load: number | undefined;
}

export interface ChannelsState {
  /** `undefined` when no workspace is selected. */
  readonly target: ChannelsTarget | undefined;
  readonly status: ChannelsStatus;
  /**
   * The channels the person is in, "general" first, then by name (see
   * `inListOrder`), then their conversations in the server's order.
   */
  readonly channels: ReadonlyArray<ChannelView>;
  /**
   * The conversations the person can reach that the list leaves out
   * (those with an entry: in practice hidden), newest entry first, as the
   * server last answered with the list (see
   * `ChannelList.hiddenConversations`; empty from a server before it): for
   * the DMs list, and out of the list but not lost, so the cache keeps
   * their unsent messages waiting. Never one the list names.
   */
  readonly hiddenConversations: ReadonlyArray<ChannelView>;
  /**
   * The conversations out of the list the person can still reach, by id,
   * as the server last answered with the list (`ChannelList.unlistedConversationIds`):
   * a server before `hiddenConversations` names them only so, and the
   * cache must still keep their unsent messages waiting.
   */
  readonly unlistedIds: ReadonlyArray<string>;
  /**
   * The newest sequence heard for each conversation of the list since the
   * list was last put in place, from a live notice or the person's own
   * send saved, so one no newer than one already heard does not move it
   * again ({@link bumpConversation}). Emptied whenever a whole list is put
   * in place, and for another workspace.
   */
  readonly conversationSequences: ReadonlyMap<string, number>;
  /**
   * Of those, the sequence of the message each preview was made from here
   * ({@link enterMessage}): behind `conversationSequences` when the newest
   * entry has no words of its own for the DMs list (a plain reply). Emptied
   * with it.
   */
  readonly previewSequences: ReadonlyMap<string, number>;
  /**
   * Whether a conversation moved ({@link bumpConversation}) while the
   * channel list's load was out: that load's answer can be older than the
   * move and put the old order back, so one more load follows it
   * ({@link loadAgainAfterBump}).
   */
  readonly bumpedDuringLoad: boolean;
  /**
   * The conversations whose optimistic hide is in flight, mapped to their
   * pre-hide snapshot so a refused hide can restore them cleanly. A whole
   * list put in place, a newer message bump, a re-open, or a removal clears
   * the entry so stale rollbacks never undo newer server state.
   */
  readonly hidesOut: ReadonlyMap<string, ChannelView>;
  /**
   * Whether a completed hide deferred its post-hide reload because another
   * hide was still in flight; cleared once the last in-flight hide settles.
   */
  readonly needsReloadAfterHide: boolean;
  /**
   * Monotonic counter incremented each time an authoritative list replaces
   * `channels` (`finishLoad` loaded, `setChannels`, `followSelection`).
   */
  readonly listVersion: number;
  /**
   * Per-channel optimistic membership version (`join`, `leave`, `removeChannel`),
   * cleared whenever an authoritative whole list increments `listVersion`. Keeps
   * overlapping optimistic joins/leaves on distinct channels from blocking each
   * other's rollback while still rejecting stale rollbacks on the same channel.
   */
  readonly channelVersions: ReadonlyMap<string, number>;
  /** The number of the channel list's load still out, if any. */
  readonly load: number | undefined;
  /** The number of the last load of any list, to number the next one. */
  readonly lastLoad: number;
  readonly people: ChannelPeople | null;
  readonly browse: PublicChannels | null;
  readonly candidates: ConversationCandidates | null;
  /**
   * A public channel the person opened from Browse without joining it, a
   * hidden conversation opened from the DMs list, or `null`.
   */
  readonly viewedChannel: ChannelView | null;
  /** Every workspace's remembered choice, the most recent first. */
  readonly remembered: ReadonlyArray<RememberedChannel>;
  readonly notice: string | null;
}

/** Nothing selected and nothing loaded, with the choices read from the file. */
export const noChannels = (remembered: ReadonlyArray<RememberedChannel>): ChannelsState => ({
  target: undefined,
  status: "loading",
  channels: [],
  hiddenConversations: [],
  unlistedIds: [],
  conversationSequences: new Map(),
  previewSequences: new Map(),
  bumpedDuringLoad: false,
  hidesOut: new Map(),
  needsReloadAfterHide: false,
  listVersion: 0,
  channelVersions: new Map(),
  load: undefined,
  lastLoad: 0,
  people: null,
  browse: null,
  candidates: null,
  viewedChannel: null,
  remembered: remembered.slice(0, maxRememberedChannels),
  notice: null,
});

/** A load to run with `token`, for `workspaceId`'s lists. */
export interface StartedChannelsLoad {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly token: string;
  readonly load: number;
}

/**
 * Whether the lists are for this account's workspace, whatever token they
 * are loaded with: the workspace on screen, which the window's actions name.
 */
export const isOnScreen = (state: ChannelsState, accountId: string, workspaceId: string) =>
  state.target !== undefined &&
  state.target.accountId === accountId &&
  state.target.workspaceId === workspaceId;

/**
 * Whether the lists are still those of `workspaceId`, loaded with `token`:
 * an action's answer applies only then. The token names the account.
 */
export const isTarget = (state: ChannelsState, workspaceId: string, token: string) =>
  state.target !== undefined &&
  state.target.workspaceId === workspaceId &&
  state.target.token === token;

/**
 * Numbers a new load of one of the target's lists, if it has a token.
 * `begin` records the number on the list it is for.
 */
const startAnyLoad = (
  state: ChannelsState,
  begin: (state: ChannelsState, load: number) => ChannelsState,
): readonly [StartedChannelsLoad | undefined, ChannelsState] => {
  const { target } = state;
  if (target === undefined || target.token === undefined) {
    return [undefined, state];
  }
  const load = state.lastLoad + 1;
  return [
    { accountId: target.accountId, workspaceId: target.workspaceId, token: target.token, load },
    begin({ ...state, lastLoad: load }, load),
  ];
};

/** Starts a new load of the person's channels, if the target has a token. */
export const startLoad = (state: ChannelsState) =>
  startAnyLoad(state, (current, load) => ({ ...current, load }));

/**
 * Starts a load of `channelId`'s people. Another channel's people are
 * forgotten; the same channel's stay on screen while they load again.
 */
export const startPeopleLoad = (state: ChannelsState, channelId: string) =>
  startAnyLoad(state, (current, load) => ({
    ...current,
    people:
      current.people?.channelId === channelId
        ? { ...current.people, load }
        : {
            channelId,
            status: "loading",
            members: [],
            slackPeople: [],
            slackPeopleHasMore: false,
            slackPeopleVersion: 0,
            load,
          },
  }));

/** Starts a load of the public channels; the ones loaded before stay meanwhile. */
export const startBrowseLoad = (state: ChannelsState) =>
  startAnyLoad(state, (current, load) => ({
    ...current,
    browse:
      current.browse === null
        ? { status: "loading", channels: [], load }
        : { ...current.browse, load },
  }));

/** Starts a load of the people the person may message; those loaded before stay meanwhile. */
export const startCandidatesLoad = (state: ChannelsState) =>
  startAnyLoad(state, (current, load) => ({
    ...current,
    candidates:
      current.candidates === null
        ? { status: "loading", people: [], load }
        : { ...current.candidates, load },
  }));

/**
 * The status of a list, or of the messages, whose account has no token to
 * load with now: `loading` while the account is being checked, else
 * `unreachable` (see {@link ChannelsTarget.accountChecking}).
 */
export const statusWithoutToken = (target: {
  readonly accountChecking: boolean;
}): "loading" | "unreachable" => (target.accountChecking ? "loading" : "unreachable");

/**
 * Brings the state in line with the selection. Another workspace starts
 * from its `cached` channels (see the rules above) and no notice; the same
 * workspace with a new token is loaded again and keeps its lists
 * meanwhile. The remembered choices are kept either way. Returns the load
 * to start, if any.
 */
export const followSelection = (
  state: ChannelsState,
  selection: ChannelsTarget | null,
  cached: ReadonlyArray<ChannelView>,
  cachedHidden: ReadonlyArray<ChannelView> = [],
): readonly [StartedChannelsLoad | undefined, ChannelsState] => {
  const empty = {
    ...noChannels(state.remembered),
    lastLoad: state.lastLoad,
    // Monotonic across workspace switches so a stale failure from a prior visit
    // can never match a fresh load's listVersion after switching back.
    listVersion: state.listVersion + 1,
  };
  if (selection === null) {
    return [undefined, empty];
  }
  const target = selection;
  if (!isOnScreen(state, selection.accountId, selection.workspaceId)) {
    return startLoad({
      ...empty,
      target,
      channels: cached,
      hiddenConversations: cachedHidden,
      status: selection.token === undefined ? statusWithoutToken(selection) : "loading",
    });
  }
  if (state.target?.token === selection.token) {
    if (selection.token === undefined && state.status !== statusWithoutToken(selection)) {
      // The account's check ended, or started again.
      return [undefined, { ...state, target, status: statusWithoutToken(selection) }];
    }
    // Only the name can have changed.
    return [undefined, { ...state, target }];
  }
  if (selection.token === undefined) {
    // The account is being checked again, or could not be: keep the lists,
    // send nothing, and forget the loads still out.
    return [
      undefined,
      {
        ...state,
        target,
        status: statusWithoutToken(selection),
        load: undefined,
        people: state.people === null ? null : { ...state.people, load: undefined },
        browse: state.browse === null ? null : { ...state.browse, load: undefined },
        candidates: state.candidates === null ? null : { ...state.candidates, load: undefined },
      },
    ];
  }
  return startLoad({ ...state, target });
};

/** What a load answered: the list. */
export interface LoadedList<A> {
  readonly list: ReadonlyArray<A>;
}

/**
 * What a load of the person's own channel list answered: the list, and the
 * conversations out of it they can still reach, in full (see
 * `ChannelList.hiddenConversations`).
 */
export interface LoadedChannelList extends LoadedList<ChannelView> {
  readonly hiddenConversations: ReadonlyArray<ChannelView>;
  /**
   * The ids of the conversations out of the list (`unlistedConversationIds`);
   * left out, they are those of `hiddenConversations`.
   */
  readonly unlistedIds?: ReadonlyArray<string>;
}

/** The ids of the conversations out of the list a loaded list names. */
const unlistedIdsOf = (loaded: LoadedChannelList) =>
  loaded.unlistedIds ?? loaded.hiddenConversations.map((conversation) => conversation.id);

/** What a load's answer was: what it loaded, or a failure. */
export type ChannelsLoadOutcome<Loaded> =
  ({ readonly kind: "loaded" } & Loaded) | { readonly kind: "failed" };

/**
 * Records the answer of the channel list's load number `load`, if it is
 * still the latest. A list put in place forgets the sequences heard and
 * the hides out (see {@link ChannelsState}); `bumpedDuringLoad` stays for
 * {@link loadAgainAfterBump}, after a failure too.
 */
export const finishLoad = (
  state: ChannelsState,
  load: number,
  outcome: ChannelsLoadOutcome<LoadedChannelList>,
): ChannelsState => {
  if (state.load !== load) {
    return state;
  }
  return outcome.kind === "loaded"
    ? {
        ...state,
        status: "loaded",
        channels: outcome.list,
        hiddenConversations: outcome.hiddenConversations,
        unlistedIds: unlistedIdsOf(outcome),
        viewedChannel: viewedAfterList(
          state.viewedChannel,
          outcome.list,
          outcome.hiddenConversations,
        ),
        browse:
          state.browse === null
            ? null
            : {
                ...state.browse,
                channels: state.browse.channels.map(
                  (candidate) =>
                    outcome.list.find((channel) => channel.id === candidate.id) ?? candidate,
                ),
              },
        conversationSequences: new Map(),
        previewSequences: new Map(),
        hidesOut: new Map(),
        needsReloadAfterHide: false,
        listVersion: state.listVersion + 1,
        channelVersions: new Map(),
        load: undefined,
      }
    : { ...state, status: "unreachable", load: undefined };
};

/**
 * After a channel list's load answered or failed: when a conversation
 * moved while it was out, starts one more load, so the server's order wins
 * shortly after the move. That load follows no other unless a conversation
 * moves again, so a server that stays down is not asked over and over.
 * Returns the load to start, if any.
 */
export const loadAgainAfterBump = (state: ChannelsState) =>
  state.bumpedDuringLoad && state.load === undefined
    ? startLoad({ ...state, bumpedDuringLoad: false })
    : ([undefined, state] as const);

/** What a load of one channel's people answered: its Zeke members and any Slack-only people. */
export interface LoadedChannelPeople extends LoadedList<ChannelMember> {
  readonly slackPeople: ReadonlyArray<ChannelSlackPerson>;
  readonly slackPeopleHasMore: boolean;
}

/** Records the answer of a people load, if it is still the latest. */
export const finishPeopleLoad = (
  state: ChannelsState,
  load: number,
  outcome: ChannelsLoadOutcome<LoadedChannelPeople>,
): ChannelsState => {
  const { people } = state;
  if (people === null || people.load !== load) {
    return state;
  }
  return outcome.kind === "loaded"
    ? setPeople(
        state,
        people.channelId,
        outcome.list,
        outcome.slackPeople,
        outcome.slackPeopleHasMore,
      )
    : { ...state, people: { ...people, status: "unreachable", load: undefined } };
};

/** Records the answer of a candidates load, if it is still the latest. */
export const finishCandidatesLoad = (
  state: ChannelsState,
  load: number,
  outcome: ChannelsLoadOutcome<LoadedList<ConversationCandidate>>,
): ChannelsState => {
  const { candidates } = state;
  if (candidates === null || candidates.load !== load) {
    return state;
  }
  return outcome.kind === "loaded"
    ? { ...state, candidates: { status: "loaded", people: outcome.list, load: undefined } }
    : { ...state, candidates: { ...candidates, status: "unreachable", load: undefined } };
};

/** Records the answer of a public channels load, if it is still the latest. */
export const finishBrowseLoad = (
  state: ChannelsState,
  load: number,
  outcome: ChannelsLoadOutcome<LoadedList<ChannelView>>,
): ChannelsState => {
  const { browse } = state;
  if (browse === null || browse.load !== load) {
    return state;
  }
  if (outcome.kind === "failed") {
    return { ...state, browse: { ...browse, status: "unreachable", load: undefined } };
  }
  return {
    ...state,
    browse: { status: "loaded", channels: outcome.list, load: undefined },
    // Browse lists every public channel, so a channel being viewed that it
    // no longer lists was deleted or made private: it stops being viewed.
    // A hidden conversation being viewed is never in Browse; the channel
    // list's loads keep it (`viewedAfterList`).
    viewedChannel:
      state.viewedChannel === null || state.viewedChannel.conversation !== null
        ? state.viewedChannel
        : (outcome.list.find((channel) => channel.id === state.viewedChannel?.id) ?? null),
  };
};

/**
 * "general" first, then by name: close to the server's order, which sorts
 * names with Postgres' collation and may place `-` and `_` differently.
 * It places a channel just created or renamed only until the next load,
 * which `create` and `rename` start at once and which puts the server's own
 * order back.
 */
const inListOrder = (left: ChannelView, right: ChannelView) => {
  if (left.isGeneral !== right.isGeneral) {
    return left.isGeneral ? -1 : 1;
  }
  return left.name.localeCompare(right.name);
};

/** The list with its channels in `inListOrder`, and its conversations after them as they were. */
const withChannelsInOrder = (list: ReadonlyArray<ChannelView>) => [
  ...list.filter((entry) => entry.conversation === null).toSorted(inListOrder),
  ...list.filter((entry) => entry.conversation !== null),
];

/** A channel of the server's lists, as the state keeps it: without its tag, and no conversation. */
export const fromChannel = ({ _tag, ...fields }: Channel): ChannelView => ({
  ...fields,
  conversation: null,
});

/**
 * A conversation of the server's list as a channel of the state, for the
 * person `accountId` (see `ChannelView` for the fields a conversation
 * fills in). The pictures are left out: the window draws initials.
 */
export const fromConversation = (conversation: Conversation, accountId: string): ChannelView => ({
  id: conversation.id,
  name: "",
  visibility: "private",
  isGeneral: false,
  isInChannel: true,
  isCreator: false,
  // Includes Slack-only participants so group size and header counts match everyone in the DM.
  memberCount: conversation.people.length + (conversation.slackPeople?.length ?? 0),
  ...(conversation.isFavorite === undefined ? {} : { isFavorite: conversation.isFavorite }),
  ...(conversation.pinnedCount === undefined ? {} : { pinnedCount: conversation.pinnedCount }),
  conversation: {
    people: conversation.people.map((person) => ({
      userId: person.userId,
      name: person.name,
      isYou: person.userId === accountId,
      isInWorkspace: person.isInWorkspace,
    })),
    ...(conversation.slackPeople !== undefined && conversation.slackPeople.length > 0
      ? { slackPeople: conversation.slackPeople }
      : {}),
    ...(conversation.slack !== undefined ? { slack: conversation.slack } : {}),
    ...(conversation.slackStopped === true ? { slackStopped: true as const } : {}),
    isNotes: conversation.isNotes,
    lastEntryAt: conversation.lastEntryAt,
    ...(conversation.lastEntryPreview === undefined
      ? {}
      : { lastEntryPreview: conversation.lastEntryPreview }),
  },
});

/**
 * The server's list of the person's channels and conversations, as the
 * state keeps it, with the conversations out of it they can still reach.
 */
export const fromChannelList = (list: ChannelList, accountId: string): LoadedChannelList => ({
  list: [
    ...list.channels.map(fromChannel),
    ...list.conversations.map((conversation) => fromConversation(conversation, accountId)),
  ],
  hiddenConversations: (list.hiddenConversations ?? []).map((conversation) =>
    fromConversation(conversation, accountId),
  ),
  // A server before `hiddenConversations` names them only by id.
  unlistedIds:
    list.hiddenConversations === undefined
      ? list.unlistedConversationIds
      : list.hiddenConversations.map((conversation) => conversation.id),
});

/**
 * Every conversation out of the list whose unsent messages the cache keeps
 * waiting: those the server named, and the hidden ones known here (a hide
 * answered since).
 */
export const unlistedIdsOfState = (state: ChannelsState): ReadonlyArray<string> => [
  ...new Set([
    ...state.unlistedIds,
    ...state.hiddenConversations.map((conversation) => conversation.id),
  ]),
];

/**
 * Puts the person's channels from a join or leave answer in place, and
 * updates the public channels they appear in, so Browse shows Open for a
 * channel just joined. It marks the list loaded, since the answer it puts
 * in place is the whole list.
 *
 * It also forgets the channel list's load still out, if any. That load was
 * sent before this answer arrived, so its answer can be older than the
 * join or leave: applied after it, a channel just left would come back, or
 * one just joined would vanish. `finishLoad` applies only the answer of
 * the load whose number is recorded in `load`, so with none recorded it
 * drops that answer. A load started after this one gets a new number and
 * counts as usual. Like a load's answer, it forgets the sequences heard
 * and the hides out.
 */
export const setChannels = (
  state: ChannelsState,
  channels: ReadonlyArray<ChannelView>,
  hiddenConversations: ReadonlyArray<ChannelView>,
  unlistedIds: ReadonlyArray<string> = hiddenConversations.map((conversation) => conversation.id),
): ChannelsState => ({
  ...state,
  status: "loaded",
  channels,
  hiddenConversations,
  unlistedIds,
  conversationSequences: new Map(),
  previewSequences: new Map(),
  hidesOut: new Map(),
  needsReloadAfterHide: false,
  listVersion: state.listVersion + 1,
  channelVersions: new Map(),
  load: undefined,
  viewedChannel: viewedAfterList(state.viewedChannel, channels, hiddenConversations),
  browse:
    state.browse === null
      ? null
      : {
          ...state.browse,
          channels: state.browse.channels.map(
            (candidate) => channels.find((channel) => channel.id === candidate.id) ?? candidate,
          ),
        },
});

/** When a conversation's newest entry was saved, in milliseconds; none sorts last. */
const newestEntryOf = (entry: ChannelView) =>
  entry.conversation?.lastEntryAt === null || entry.conversation?.lastEntryAt === undefined
    ? Number.NEGATIVE_INFINITY
    : entry.conversation.lastEntryAt.epochMilliseconds;

/**
 * The hidden conversations with `conversation` among them, newest entry
 * first, as the server orders them (an empty one, which has none, last).
 */
export const withHiddenConversation = (
  hiddenConversations: ReadonlyArray<ChannelView>,
  conversation: ChannelView,
) =>
  [
    ...hiddenConversations.filter((candidate) => candidate.id !== conversation.id),
    conversation,
  ].toSorted((left, right) => newestEntryOf(right) - newestEntryOf(left));

/** `hidesOut` without `channelId`; returns the same map when absent. */
export const withoutHideOut = (
  hidesOut: ReadonlyMap<string, ChannelView>,
  channelId: string,
): ReadonlyMap<string, ChannelView> => {
  if (!hidesOut.has(channelId)) {
    return hidesOut;
  }
  const next = new Map(hidesOut);
  next.delete(channelId);
  return next;
};

/** Updates a single channel in `browse`, if `browse` is loaded. */
export const updateBrowseChannel = (
  browse: PublicChannels | null,
  channelId: string,
  update: (channel: ChannelView) => ChannelView,
): PublicChannels | null =>
  browse === null
    ? null
    : {
        ...browse,
        channels: browse.channels.map((candidate) =>
          candidate.id === channelId ? update(candidate) : candidate,
        ),
      };

/** The hidden conversations without `channelId`: it is in the list now. */
const withoutHidden = (state: ChannelsState, channelId: string) =>
  state.hiddenConversations.some((conversation) => conversation.id === channelId)
    ? state.hiddenConversations.filter((conversation) => conversation.id !== channelId)
    : state.hiddenConversations;

/** Adds a channel just created to the list, in the list's order. */
export const addChannel = (state: ChannelsState, channel: ChannelView): ChannelsState => ({
  ...state,
  channels: withChannelsInOrder([
    ...state.channels.filter((candidate) => candidate.id !== channel.id),
    channel,
  ]),
  hiddenConversations: withoutHidden(state, channel.id),
});

/**
 * Adds a conversation just started or opened to the list: first among the
 * conversations, after the notes (its newest entry is the newest, or it
 * is the one just opened), or in place of the one with its id, and out
 * of the hidden ones (starting a conversation the person hid lists it
 * again). It holds that place only until the next load, which
 * `startConversation` starts at once and which puts the server's order
 * back.
 */
export const addConversation = (state: ChannelsState, conversation: ChannelView): ChannelsState => {
  const others = state.channels.filter((candidate) => candidate.id !== conversation.id);
  const channels = others.filter((entry) => entry.conversation === null);
  const notes = others.filter((entry) => entry.conversation?.isNotes === true);
  const rest = others.filter((entry) => entry.conversation !== null && !entry.conversation.isNotes);
  return {
    ...state,
    channels:
      conversation.conversation?.isNotes === true
        ? [...channels, conversation, ...notes, ...rest]
        : [...channels, ...notes, conversation, ...rest],
    hiddenConversations: withoutHidden(state, conversation.id),
    hidesOut: withoutHideOut(state.hidesOut, conversation.id),
  };
};

/** Puts a renamed channel in place of the one with its id, in the list's order. */
export const replaceChannel = (state: ChannelsState, channel: ChannelView): ChannelsState => ({
  ...state,
  channels: withChannelsInOrder(
    state.channels.map((candidate) => (candidate.id === channel.id ? channel : candidate)),
  ),
  viewedChannel: freshViewedChannel(state.viewedChannel, [channel]),
  browse: updateBrowseChannel(state.browse, channel.id, () => channel),
});

/**
 * A conversation of the list got an entry with sequence `sequence` at
 * `now`: it moves to the top of the conversations, after the notes, with
 * `now` as its newest entry, when that sequence is newer than any heard
 * for it since the list was put in place. A channel, a conversation the
 * list lacks, or a sequence already heard changes nothing (the same
 * state). A move while the list's load is out makes one more load follow
 * that load's answer ({@link loadAgainAfterBump}), and a move cancels a
 * hide still out (`startHide` / `rollbackHide`).
 *
 * `preview` is the entry's preview when it is known here
 * ({@link enterMessage}). A live notice whose message could not be read
 * has none: its caller loads the list after a move for the server's
 * preview (`loadFollows`), so that load, sent after the move, takes the
 * place of {@link loadAgainAfterBump}'s.
 */
export const bumpConversation = (
  state: ChannelsState,
  channelId: string,
  sequence: number,
  now: DateTime.Utc,
  options: {
    readonly preview?: ConversationLastEntryPreview;
    readonly loadFollows?: boolean;
  } = {},
): ChannelsState => {
  const conversation =
    state.channels.find((channel) => channel.id === channelId) ??
    (state.hidesOut.has(channelId)
      ? state.hiddenConversations.find((channel) => channel.id === channelId)
      : undefined);
  if (
    conversation?.conversation === null ||
    conversation?.conversation === undefined ||
    sequence <= (state.conversationSequences.get(channelId) ?? 0)
  ) {
    return state;
  }
  const conversationSequences = new Map(state.conversationSequences);
  conversationSequences.set(channelId, sequence);
  const bumped = addConversation(state, {
    ...conversation,
    conversation: {
      ...conversation.conversation,
      lastEntryAt: now,
      ...(options.preview === undefined ? {} : { lastEntryPreview: options.preview }),
    },
  });
  return {
    ...bumped,
    conversationSequences,
    bumpedDuringLoad:
      state.bumpedDuringLoad || (options.loadFollows !== true && state.load !== undefined),
  };
};

/** What a conversation's preview is made from: a `Message` is one. */
export interface EntryWords {
  readonly text: string;
  readonly author: { readonly userId: string; readonly name: string } | null;
  readonly slackAuthor?: { readonly name: string } | null | undefined;
  readonly files?: ReadonlyArray<unknown> | undefined;
  readonly event: object | null;
  readonly docShared?: object | undefined;
  readonly deletedAt?: DateTime.Utc | null | undefined;
  readonly reply: { readonly alsoInChannel: boolean } | null;
}

/** An entry of a conversation, with its place: a `Message` is one. */
export interface EntryMessage extends EntryWords {
  readonly sequence: number;
  readonly createdAt: DateTime.Utc;
}

/**
 * The preview of `message`, just saved in or read from conversation
 * `channelId`, made as the server makes it (`conversationRowsQuery` and
 * `selectConversations` in `@zeke/db`: mentions named from the
 * conversation's people, see `conversationPreviews.ts`); `undefined` when
 * the lists do not know the conversation, or the server would keep the
 * preview before it: for a plain reply, a history line, a doc card, or a
 * message deleted since.
 */
export const savedEntryPreview = (
  state: ChannelsState,
  channelId: string,
  message: EntryWords,
): ConversationLastEntryPreview | undefined => {
  if (
    (message.reply !== null && !message.reply.alsoInChannel) ||
    message.event !== null ||
    message.docShared !== undefined ||
    (message.deletedAt !== undefined && message.deletedAt !== null)
  ) {
    return undefined;
  }
  const conversation = channelOf(state, channelId)?.conversation;
  if (conversation === null || conversation === undefined) {
    return undefined;
  }
  return {
    ...conversationPreviewOf({
      // The server reads only the start of a long text, in code points.
      text:
        message.text.length <= conversationPreviewSourceLength
          ? message.text
          : Array.from(message.text).slice(0, conversationPreviewSourceLength).join(""),
      deleted: false,
      fileCount: message.files?.length ?? 0,
      nameOf: (mentioned) =>
        conversation.people.find((person) => person.userId === mentioned)?.name ??
        conversation.slackPeople?.find((person) => person.id === mentioned)?.name,
    }),
    authorName: message.author?.name ?? message.slackAuthor?.name ?? null,
    isSelf: message.author !== null && message.author.userId === state.target?.accountId,
  };
};

/**
 * Whether message `sequence` of conversation `channelId` may still change
 * its place or preview: neither the lists nor a message newer than it said
 * so already.
 */
export const lacksEntry = (state: ChannelsState, channelId: string, sequence: number) =>
  isConversation(state, channelId) &&
  sequence !== state.conversationSequences.get(channelId) &&
  sequence > (state.previewSequences.get(channelId) ?? 0);

/**
 * Puts `message`, saved in or read from conversation `channelId`, in the
 * list as the server's own list would show it: the conversation moves up
 * for it ({@link bumpConversation}), with its time and, when it has one,
 * its preview.
 *
 * Messages read at once can answer in any order, and a list can land while
 * one is read. So `isUnsure` answers that `message` cannot be placed for
 * certain, with the state unchanged, and the caller loads the list: it is
 * behind a newer entry that left the preview alone, or older than the
 * newest entry of a list put in place since.
 */
export const enterMessage = (
  state: ChannelsState,
  channelId: string,
  message: EntryMessage,
): { readonly state: ChannelsState; readonly isUnsure: boolean } => {
  const { sequence, createdAt } = message;
  if (!lacksEntry(state, channelId, sequence)) {
    return { state, isUnsure: false };
  }
  const preview = savedEntryPreview(state, channelId, message);
  const heard = state.conversationSequences.get(channelId);
  if (heard !== undefined && sequence < heard) {
    return { state, isUnsure: preview !== undefined };
  }
  const listedAt = channelOf(state, channelId)?.conversation?.lastEntryAt;
  if (heard === undefined && listedAt !== null && listedAt !== undefined) {
    const behind = listedAt.epochMilliseconds - createdAt.epochMilliseconds;
    if (behind >= 0) {
      // At the same time it is the entry the list shows already, maybe
      // with the words of an edit since.
      return { state, isUnsure: behind > 0 };
    }
  }
  const moved = bumpConversation(
    state,
    channelId,
    sequence,
    createdAt,
    preview === undefined ? {} : { preview },
  );
  return {
    state:
      preview === undefined || moved === state
        ? moved
        : {
            ...moved,
            previewSequences: new Map(moved.previewSequences).set(channelId, sequence),
          },
    isUnsure: false,
  };
};

/**
 * Takes a channel the person can no longer see out of every list at once:
 * they were removed from it, or it no longer exists. Returns the load to
 * start, if any.
 *
 * The channel list's load still out is forgotten, as in `setChannels`, so
 * an answer sent before the channel went cannot bring it back, on screen
 * or in the cache. Its answer was also what would have marked the list
 * loaded (a workspace just opened from the cache is `loading`), so a new
 * load takes its place, sent after the server refused the channel.
 */
export const withBumpedChannelVersion = (
  versions: ReadonlyMap<string, number>,
  channelId: string,
): ReadonlyMap<string, number> =>
  new Map(versions).set(channelId, (versions.get(channelId) ?? 0) + 1);

export const removeChannel = (
  state: ChannelsState,
  channelId: string,
): readonly [StartedChannelsLoad | undefined, ChannelsState] => {
  const removed: ChannelsState = {
    ...state,
    channels: state.channels.filter((channel) => channel.id !== channelId),
    hiddenConversations: state.hiddenConversations.filter((channel) => channel.id !== channelId),
    unlistedIds: state.unlistedIds.filter((id) => id !== channelId),
    hidesOut: withoutHideOut(state.hidesOut, channelId),
    channelVersions: withBumpedChannelVersion(state.channelVersions, channelId),
    load: undefined,
    people: state.people?.channelId === channelId ? null : state.people,
    viewedChannel: state.viewedChannel?.id === channelId ? null : state.viewedChannel,
    browse:
      state.browse === null
        ? null
        : {
            ...state.browse,
            channels: state.browse.channels.filter((channel) => channel.id !== channelId),
          },
  };
  return state.load === undefined ? [undefined, removed] : startLoad(removed);
};

/**
 * Puts `channelId`'s people in place, if they are the ones on screen, and
 * makes the channel's member count agree with them. Preserves existing
 * `slackPeople` when `slackPeople` is omitted (e.g. after adding or removing
 * a Zeke member).
 */
export const setPeople = (
  state: ChannelsState,
  channelId: string,
  members: ReadonlyArray<ChannelMember>,
  slackPeople?: ReadonlyArray<ChannelSlackPerson>,
  slackPeopleHasMore?: boolean,
): ChannelsState => ({
  ...state,
  people:
    state.people?.channelId === channelId
      ? {
          channelId,
          status: "loaded",
          members,
          slackPeople: slackPeople ?? state.people.slackPeople,
          slackPeopleHasMore: slackPeopleHasMore ?? state.people.slackPeopleHasMore,
          slackPeopleVersion:
            slackPeople !== undefined
              ? Math.max(state.lastLoad, state.people.slackPeopleVersion + 1)
              : state.people.slackPeopleVersion,
          load: undefined,
        }
      : state.people,
  channels: state.channels.map((channel) =>
    channel.id === channelId ? { ...channel, memberCount: members.length } : channel,
  ),
});

/** Cap on Slack-only people held in memory for one channel across searches. */
const maxHeldChannelSlackPeople = 2000;

/**
 * Merges scoped search results (`found`) into `channelId`'s held `slackPeople`
 * (deduplicated by id, preserving `inChannel: true`), so searched teammates
 * remain available to the picker, `MentionPeopleContext`, and `SlackPictures`.
 * Ignores stale responses whose `expectedVersion` predates a newer people load,
 * and evicts oldest non-channel roster rows before dropping active search hits.
 */
export const mergeChannelSlackPeople = (
  state: ChannelsState,
  channelId: string,
  found: ReadonlyArray<ChannelSlackPerson>,
  expectedVersion?: number,
): ChannelsState => {
  const { people } = state;
  if (
    people === null ||
    people.channelId !== channelId ||
    found.length === 0 ||
    (expectedVersion !== undefined &&
      (people.slackPeopleVersion !== expectedVersion || !people.slackPeopleHasMore))
  ) {
    return state;
  }
  const foundById = new Map<string, ChannelSlackPerson>();
  for (const person of found) {
    foundById.set(person.id, person);
  }
  const merged: Array<ChannelSlackPerson> = [];
  const seen = new Set<string>();
  let changed = false;
  for (const existing of people.slackPeople) {
    const incoming = foundById.get(existing.id);
    if (incoming !== undefined && incoming.inChannel && !existing.inChannel) {
      merged.push(incoming);
      changed = true;
    } else {
      merged.push(existing);
    }
    seen.add(existing.id);
  }
  const additions: Array<ChannelSlackPerson> = [];
  for (const person of found) {
    if (!seen.has(person.id)) {
      additions.push(person);
      seen.add(person.id);
      changed = true;
    }
  }
  if (!changed) {
    return state;
  }
  let nextSlackPeople = [...merged, ...additions];
  if (nextSlackPeople.length > maxHeldChannelSlackPeople) {
    let overflow = nextSlackPeople.length - maxHeldChannelSlackPeople;
    nextSlackPeople = nextSlackPeople.filter((person) => {
      if (overflow > 0 && !person.inChannel && !foundById.has(person.id)) {
        overflow -= 1;
        return false;
      }
      return true;
    });
    if (nextSlackPeople.length > maxHeldChannelSlackPeople) {
      nextSlackPeople = nextSlackPeople.slice(nextSlackPeople.length - maxHeldChannelSlackPeople);
    }
  }
  return {
    ...state,
    people: {
      ...people,
      slackPeople: nextSlackPeople,
    },
  };
};

/**
 * Whether the on-screen channel of `accountId` in `workspaceId` currently
 * lists `slackPersonId` with a Slack picture (either in the loaded channel's
 * `slackPeople` or in the selected conversation's `slackPeople`).
 */
export const heldSlackPersonIn = (
  state: ChannelsState,
  accountId: string,
  workspaceId: string,
  slackPersonId: string,
): boolean => {
  if (!isOnScreen(state, accountId, workspaceId)) {
    return false;
  }
  const channelId = selectedChannelId(state);
  if (channelId === null) {
    return false;
  }
  if (
    state.people?.channelId === channelId &&
    state.people.slackPeople.some(
      (person) => person.id === slackPersonId && person.hasPicture === true,
    )
  ) {
    return true;
  }
  const selected = channelOf(state, channelId);
  return (
    selected?.conversation?.slackPeople?.some(
      (person) => person.id === slackPersonId && person.hasPicture === true,
    ) === true
  );
};

/**
 * Whether `channelId` is one of the person's conversations, as far as the
 * lists know: in the list, hidden, or being viewed.
 */
export const isConversation = (state: ChannelsState, channelId: string) => {
  const channel = channelOf(state, channelId);
  return channel !== undefined && channel.conversation !== null;
};

/** The channel `channelId` as the lists know it, if they do. */
export const channelOf = (state: ChannelsState, channelId: string) =>
  state.channels.find((channel) => channel.id === channelId) ??
  state.hiddenConversations.find((channel) => channel.id === channelId) ??
  state.browse?.channels.find((channel) => channel.id === channelId) ??
  (state.viewedChannel?.id === channelId ? state.viewedChannel : undefined);

/** The title of a conversation for the target's account, or `undefined` for a channel. */
const titleOf = (state: ChannelsState, channel: ChannelView) =>
  channel.conversation === null
    ? undefined
    : conversationTitleOf(channel.conversation, state.target?.accountId ?? "");

/**
 * The channel's name as the send queue keeps it with an unsent message: a
 * channel's bare name, or a conversation's title after its mark
 * (`rememberedConversationName`); `undefined` when the lists do not know
 * the channel.
 */
export const channelNameOf = (state: ChannelsState, channelId: string) => {
  const channel = channelOf(state, channelId);
  if (channel === undefined) {
    return undefined;
  }
  const title = titleOf(state, channel);
  return title === undefined ? channel.name : rememberedConversationName(title);
};

/**
 * The channel in words, for a notice: "#design", or a conversation's
 * title; `undefined` when the lists do not know it.
 */
export const placeNameOf = (
  state: ChannelsState,
  channelId: string,
): { readonly kind: "channel" | "conversation"; readonly name: string } | undefined => {
  const channel = channelOf(state, channelId);
  if (channel === undefined) {
    return undefined;
  }
  const title = titleOf(state, channel);
  return title === undefined
    ? { kind: "channel", name: `#${channel.name}` }
    : { kind: "conversation", name: title };
};

/**
 * The channel on screen, with the token to read it with. `Messages` keeps
 * it as the channel its messages are for.
 */
export interface ChannelOnScreen extends ChannelKey {
  /** The account's signed-in token; `undefined` while the account is not `signed-in`. */
  readonly token: string | undefined;
  /** Whether the account is being checked with the server right now. */
  readonly accountChecking: boolean;
}

/** The channel on screen, or `undefined` when no workspace or no channel is. */
export const channelOnScreen = (state: ChannelsState): ChannelOnScreen | undefined => {
  const { target } = state;
  const channelId = selectedChannelId(state);
  if (target === undefined || channelId === null) {
    return undefined;
  }
  return {
    accountId: target.accountId,
    workspaceId: target.workspaceId,
    channelId,
    token: target.token,
    accountChecking: target.accountChecking,
  };
};

/**
 * The lists as the window sees them: no token, no load numbers, and no
 * dates it does not show. `null` when no workspace is selected.
 */
export const channelsForView = (state: ChannelsState): WorkspaceChannelsView | null => {
  const { target, people, browse, candidates } = state;
  if (target === undefined) {
    return null;
  }
  return {
    accountId: target.accountId,
    workspaceId: target.workspaceId,
    status: state.status,
    channels: state.channels,
    hiddenConversations: state.hiddenConversations,
    selectedChannelId: selectedChannelId(state),
    viewedChannel: state.viewedChannel,
    people:
      people === null
        ? null
        : {
            channelId: people.channelId,
            status: people.status,
            people: people.members.map((member) => ({
              userId: member.userId,
              name: member.name,
              email: member.email,
              image: member.image,
              role: member.role,
              isYou: member.userId === target.accountId,
            })),
            ...(people.slackPeople.length === 0 ? {} : { slackPeople: people.slackPeople }),
            ...(people.slackPeopleHasMore ? { slackPeopleHasMore: true } : {}),
          },
    browse: browse === null ? null : { status: browse.status, channels: browse.channels },
    candidates:
      candidates === null
        ? null
        : {
            status: candidates.status,
            people: candidates.people.map((person) => ({
              userId: person.userId,
              name: person.name,
              email: person.email,
              role: person.role,
              ...(person.canShareWith === undefined ? {} : { canShareWith: person.canShareWith }),
            })),
          },
  };
};
