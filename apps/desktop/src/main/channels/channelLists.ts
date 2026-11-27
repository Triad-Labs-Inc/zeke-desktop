import type {
  Channel,
  ChannelMember,
  ChannelsStatus,
  ChannelView,
  WorkspaceChannelsView,
} from "@zeke/shared";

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
 * - Only the latest load of each list counts: the person's channels, the
 *   public channels and the people of a channel each keep the number of the
 *   load still out, and an answer applies only while it is still that
 *   number. Selecting another workspace starts afresh, so a late answer
 *   changes nothing. An action's answer applies only while the target is
 *   still the workspace and token it was sent with (`isTarget`). An answer
 *   that changes the person's channels forgets the list's load still out,
 *   which may predate it (`setChannels`, `removeChannel`).
 * - A failed load keeps the list it had and only changes the status: a
 *   failure is not "no channels".
 * - The channel on screen is computed, never stored: the one the person last
 *   chose in this workspace while they are still in it, else "general", else
 *   the first, else none (`selectedChannelId`). So a channel that leaves the
 *   list moves the selection on by itself.
 * - The choices are remembered per account and workspace, the most recent
 *   first, at most {@link maxRememberedChannels} of them. `Channels` writes
 *   them only when the person chooses, creates or joins a channel, never
 *   after a load, so an outage at start-up cannot overwrite them.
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
}

/** The channel the person last chose in one workspace, reached through one account. */
export interface RememberedChannel {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly channelId: string;
}

/**
 * How many workspaces' choices are remembered. Each is three ids, so the
 * file stays small however many workspaces someone has passed through;
 * the oldest choice is dropped first.
 */
export const maxRememberedChannels = 100;

/** The people of one channel, loaded when the window asks. */
export interface ChannelPeople {
  readonly channelId: string;
  readonly status: ChannelsStatus;
  readonly members: ReadonlyArray<ChannelMember>;
  /** The number of the load still out, if any. */
  readonly load: number | undefined;
}

/** The workspace's public channels, loaded when the window opens Browse. */
export interface PublicChannels {
  readonly status: ChannelsStatus;
  readonly channels: ReadonlyArray<Channel>;
  /** The number of the load still out, if any. */
  readonly load: number | undefined;
}

export interface ChannelsState {
  /** `undefined` when no workspace is selected. */
  readonly target: ChannelsTarget | undefined;
  readonly status: ChannelsStatus;
  /** The channels the person is in, "general" first, then by name (see `inListOrder`). */
  readonly channels: ReadonlyArray<Channel>;
  /** The number of the channel list's load still out, if any. */
  readonly load: number | undefined;
  /** The number of the last load of any list, to number the next one. */
  readonly lastLoad: number;
  readonly people: ChannelPeople | null;
  readonly browse: PublicChannels | null;
  /** Every workspace's remembered choice, the most recent first. */
  readonly remembered: ReadonlyArray<RememberedChannel>;
  readonly notice: string | null;
}

/** Nothing selected and nothing loaded, with the choices read from the file. */
export const noChannels = (remembered: ReadonlyArray<RememberedChannel>): ChannelsState => ({
  target: undefined,
  status: "loading",
  channels: [],
  load: undefined,
  lastLoad: 0,
  people: null,
  browse: null,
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
        : { channelId, status: "loading", members: [], load },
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

/**
 * Brings the state in line with the selection. Another workspace starts
 * from empty lists and no notice; the same workspace with a new token is
 * loaded again and keeps its lists meanwhile. The remembered choices are
 * kept either way. Returns the load to start, if any.
 */
export const followSelection = (
  state: ChannelsState,
  selection: ChannelsTarget | null,
): readonly [StartedChannelsLoad | undefined, ChannelsState] => {
  const empty = { ...noChannels(state.remembered), lastLoad: state.lastLoad };
  if (selection === null) {
    return [undefined, empty];
  }
  const target = selection;
  if (!isOnScreen(state, selection.accountId, selection.workspaceId)) {
    return startLoad({
      ...empty,
      target,
      status: selection.token === undefined ? "unreachable" : "loading",
    });
  }
  if (state.target?.token === selection.token) {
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
        status: "unreachable",
        load: undefined,
        people: state.people === null ? null : { ...state.people, load: undefined },
        browse: state.browse === null ? null : { ...state.browse, load: undefined },
      },
    ];
  }
  return startLoad({ ...state, target });
};

/** What a load's answer was: the list, or a failure. */
export type ChannelsLoadOutcome<A> =
  { readonly kind: "loaded"; readonly list: ReadonlyArray<A> } | { readonly kind: "failed" };

/** Records the answer of the channel list's load number `load`, if it is still the latest. */
export const finishLoad = (
  state: ChannelsState,
  load: number,
  outcome: ChannelsLoadOutcome<Channel>,
): ChannelsState => {
  if (state.load !== load) {
    return state;
  }
  return outcome.kind === "loaded"
    ? { ...state, status: "loaded", channels: outcome.list, load: undefined }
    : { ...state, status: "unreachable", load: undefined };
};

/** Records the answer of a people load, if it is still the latest. */
export const finishPeopleLoad = (
  state: ChannelsState,
  load: number,
  outcome: ChannelsLoadOutcome<ChannelMember>,
): ChannelsState => {
  const { people } = state;
  if (people === null || people.load !== load) {
    return state;
  }
  return outcome.kind === "loaded"
    ? setPeople(state, people.channelId, outcome.list)
    : { ...state, people: { ...people, status: "unreachable", load: undefined } };
};

/** Records the answer of a public channels load, if it is still the latest. */
export const finishBrowseLoad = (
  state: ChannelsState,
  load: number,
  outcome: ChannelsLoadOutcome<Channel>,
): ChannelsState => {
  const { browse } = state;
  if (browse === null || browse.load !== load) {
    return state;
  }
  return {
    ...state,
    browse:
      outcome.kind === "loaded"
        ? { status: "loaded", channels: outcome.list, load: undefined }
        : { ...browse, status: "unreachable", load: undefined },
  };
};

/**
 * "general" first, then by name: close to the server's order, which sorts
 * names with Postgres' collation and may place `-` and `_` differently.
 * It places a channel just created or renamed only until the next load,
 * which `create` and `rename` start at once and which puts the server's own
 * order back.
 */
const inListOrder = (left: Channel, right: Channel) => {
  if (left.isGeneral !== right.isGeneral) {
    return left.isGeneral ? -1 : 1;
  }
  return left.name.localeCompare(right.name);
};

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
 * counts as usual.
 */
export const setChannels = (
  state: ChannelsState,
  channels: ReadonlyArray<Channel>,
): ChannelsState => ({
  ...state,
  status: "loaded",
  channels,
  load: undefined,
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

/** Adds a channel just created to the list, in the list's order. */
export const addChannel = (state: ChannelsState, channel: Channel): ChannelsState => ({
  ...state,
  channels: [
    ...state.channels.filter((candidate) => candidate.id !== channel.id),
    channel,
  ].toSorted(inListOrder),
});

/** Puts a renamed channel in place of the one with its id, in the list's order. */
export const replaceChannel = (state: ChannelsState, channel: Channel): ChannelsState => ({
  ...state,
  channels: state.channels
    .map((candidate) => (candidate.id === channel.id ? channel : candidate))
    .toSorted(inListOrder),
  browse:
    state.browse === null
      ? null
      : {
          ...state.browse,
          channels: state.browse.channels.map((candidate) =>
            candidate.id === channel.id ? channel : candidate,
          ),
        },
});

/**
 * Takes a channel the person can no longer see out of every list at once:
 * they left it, were removed from it, or it no longer exists.
 */
export const removeChannel = (state: ChannelsState, channelId: string): ChannelsState => ({
  ...state,
  channels: state.channels.filter((channel) => channel.id !== channelId),
  // The load still out is forgotten, as in `setChannels`, so an answer
  // sent before the channel went cannot bring it back. A load still out
  // while the list is not loaded is kept, because its answer is what marks
  // the list loaded: forgetting it would leave the list loading or
  // unreachable.
  load: state.status === "loaded" ? undefined : state.load,
  people: state.people?.channelId === channelId ? null : state.people,
  browse:
    state.browse === null
      ? null
      : {
          ...state.browse,
          channels: state.browse.channels.filter((channel) => channel.id !== channelId),
        },
});

/**
 * Puts `channelId`'s people in place, if they are the ones on screen, and
 * makes the channel's member count agree with them.
 */
export const setPeople = (
  state: ChannelsState,
  channelId: string,
  members: ReadonlyArray<ChannelMember>,
): ChannelsState => ({
  ...state,
  people:
    state.people?.channelId === channelId
      ? { channelId, status: "loaded", members, load: undefined }
      : state.people,
  channels: state.channels.map((channel) =>
    channel.id === channelId ? { ...channel, memberCount: members.length } : channel,
  ),
});

/** The remembered choice of the target's workspace, if any. */
const rememberedFor = (state: ChannelsState) =>
  state.remembered.find(
    (entry) =>
      entry.accountId === state.target?.accountId &&
      entry.workspaceId === state.target?.workspaceId,
  )?.channelId;

/**
 * The channel on screen: the remembered one if the person is still in it,
 * else "general", else the first, else `null`.
 */
export const selectedChannelId = (state: ChannelsState): string | null => {
  const remembered = rememberedFor(state);
  const chosen =
    state.channels.find((channel) => channel.id === remembered) ??
    state.channels.find((channel) => channel.isGeneral) ??
    state.channels[0];
  return chosen?.id ?? null;
};

/** Whether the person is in `channelId`, as far as the list knows. */
export const isListed = (state: ChannelsState, channelId: string) =>
  state.channels.some((channel) => channel.id === channelId);

/** The channel's name, for a notice, if the lists know it. */
export const channelNameOf = (state: ChannelsState, channelId: string) =>
  (
    state.channels.find((channel) => channel.id === channelId) ??
    state.browse?.channels.find((channel) => channel.id === channelId)
  )?.name;

/**
 * The remembered choices with `choice` first, in place of its workspace's
 * earlier one, keeping at most {@link maxRememberedChannels}.
 */
export const rememberChannel = (
  remembered: ReadonlyArray<RememberedChannel>,
  choice: RememberedChannel,
): ReadonlyArray<RememberedChannel> =>
  [
    choice,
    ...remembered.filter(
      (entry) => entry.accountId !== choice.accountId || entry.workspaceId !== choice.workspaceId,
    ),
  ].slice(0, maxRememberedChannels);

const toChannelView = ({ _tag, ...fields }: Channel): ChannelView => fields;

/**
 * The lists as the window sees them: no token, no load numbers, and no
 * dates it does not show. `null` when no workspace is selected.
 */
export const channelsForView = (state: ChannelsState): WorkspaceChannelsView | null => {
  const { target, people, browse } = state;
  if (target === undefined) {
    return null;
  }
  return {
    accountId: target.accountId,
    workspaceId: target.workspaceId,
    status: state.status,
    channels: state.channels.map(toChannelView),
    selectedChannelId: selectedChannelId(state),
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
          },
    browse:
      browse === null
        ? null
        : { status: browse.status, channels: browse.channels.map(toChannelView) },
  };
};
