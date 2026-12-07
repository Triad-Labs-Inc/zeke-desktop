import { useEffect, useMemo, useRef, useState } from "react";
import { isConversation } from "./conversations.ts";
import type { InboxChoice } from "./inboxItems.ts";
import {
  back,
  canGoBack,
  canGoForward,
  currentLocation,
  forward,
  goTo,
  type Location,
  locationOn,
  type Navigation,
  type NavigationHistory,
  open as openLocation,
  type Place,
  reconcile,
  type Screen,
  settle,
  startNavigation,
  traverse,
} from "./navigationHistory.ts";
import {
  type ChannelsController,
  channelsOf,
  knownChannelOf,
  selectedChannelOf,
  type WorkspaceChannels,
} from "./useChannels.ts";
import type { AccountWorkspace } from "./workspaces.ts";

export type { Location, Place } from "./navigationHistory.ts";

/**
 * What the main area shows: the selected channel's page (Home, and DMs
 * with a conversation picked), a quiet line in DMs until a conversation
 * is picked, the members page, the Inbox, or Home's Threads view (the
 * followed threads beside a thread opened on its own). Which channel is
 * selected is the main process's (`ChannelsView`), since it is
 * remembered across restarts.
 */
export type WorkspacePage = "channel" | "pick-conversation" | "members" | "inbox" | "threads";

/** Home's two views: the channels and conversations, or the followed threads. */
export type HomeView = "chats" | "threads";

/**
 * The list that takes the sidebar's place, at its own width: the direct
 * messages in DMs, the Inbox's items, or the followed threads in Home's
 * Threads view. `null` is the workspace's own sidebar.
 */
export type WorkspaceDirectory = "dms" | "inbox" | "threads";

/** An item picked in the Inbox, numbered so each pick brings its message into view once. */
export interface InboxPick {
  readonly choice: InboxChoice;
  readonly pick: number;
}

/** A thread picked in the Threads view: its channel, and its parent. */
export interface ThreadChoice {
  readonly channelId: string;
  readonly parentMessageId: string;
}

export interface WorkspacePageController {
  /** The rail's place on screen. */
  readonly place: Place;
  /** The place and channel on screen, as the history records it. */
  readonly location: Location;
  readonly page: WorkspacePage;
  /**
   * Shows a page: `members` is Members; `channel` is for callers whose
   * main-process action has already selected the channel (notifications,
   * creating/joining/starting a channel or DM), staying in DMs while DMs is
   * the place and `channelId` (when known) is a conversation, else Home.
   * For sidebar clicks, use `openChannel` instead.
   */
  readonly show: (page: "channel" | "members", channelId?: string) => void;
  /** Goes to a place of the rail, keeping the selected channel. */
  readonly go: (place: Place) => void;
  /** Goes to a recorded place and channel, as a new stop in the history. */
  readonly open: (location: Location) => void;
  /** Selects a channel and shows its page, by the same rule as `show`. */
  readonly openChannel: (channelId: string) => void;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  readonly goBack: () => void;
  readonly goForward: () => void;
  /** The workspace's recent places, newest first. */
  readonly recents: ReadonlyArray<Location>;
  /** Home's view: Chats or Threads, Chats again after any move and in each workspace. */
  readonly homeView: HomeView;
  /**
   * Switches Home's view. Back to Chats from Threads, the channel Chats
   * showed is selected again (picking a thread selected its channel).
   */
  readonly setHomeView: (view: HomeView) => void;
  /** The thread picked in the Threads view, if any. */
  readonly thread: ThreadChoice | null;
  /** Picks a thread in the Threads view: its channel is selected, and the thread opens. */
  readonly openThread: (thread: ThreadChoice) => void;
  /**
   * Leaves the Threads view for Chats, staying on the channel on screen
   * (its picked thread's): "View in #channel", which then brings the
   * parent into view.
   */
  readonly showThreadInChannel: () => void;
  /** The item picked in the Inbox, while the Inbox is the place. */
  readonly inboxPick: InboxPick | null;
  /**
   * The thread picked beside a list, the only one then on screen: the
   * Threads view's, or the Inbox's for a reply or a thread. `null` with
   * none, or elsewhere.
   */
  readonly pickedThread: ThreadChoice | null;
  /** The list in the sidebar's place, if any (see {@link WorkspaceDirectory}). */
  readonly directory: WorkspaceDirectory | null;
  /** Picks an item in the Inbox: its channel is selected, and its thread or message shows beside. */
  readonly openInboxItem: (choice: InboxChoice) => void;
}

const keyOf = (entry: AccountWorkspace | undefined) =>
  entry === undefined ? null : `${entry.accountId}/${entry.workspace.id}`;

/** What the history reads of the workspace's channels (see `Screen`). */
function screenOf(shown: WorkspaceChannels | undefined): Screen {
  if (shown === undefined || (shown.status === "loading" && shown.selectedChannelId === null)) {
    return { channels: null };
  }
  const selected = selectedChannelOf(shown);
  return {
    channels: {
      selectedChannelId: shown.selectedChannelId,
      selectedIsConversation: selected !== undefined && isConversation(selected),
      // The direct messages hidden from Home are selected too, from the DMs list.
      listed:
        shown.status === "loaded"
          ? new Set(
              [...shown.channels, ...(shown.hiddenConversations ?? [])].map(
                (channel) => channel.id,
              ),
            )
          : null,
    },
  };
}

/**
 * The window's navigation: the workspace it belongs to, and each
 * workspace's own place, history and move on its way. One object, so a
 * move and the history it steps through always change together.
 */
interface PagesState {
  readonly key: string | null;
  readonly navigations: Readonly<Record<string, Navigation>>;
  /** Home's Threads view of the workspace on screen, with the thread picked: `null` is Chats. */
  readonly threadsView: { readonly thread: ThreadChoice | null } | null;
  /**
   * The number of the thread pick the main process is still opening, if
   * any: it may select the thread's channel even after the person left
   * the Threads view, so the history waits for it (see `useWorkspacePage`).
   */
  readonly threadOpening: number | null;
  /** The item picked in the Inbox; any move leaves it. */
  readonly inboxPick: InboxPick | null;
}

/** Leaves the Threads view and the Inbox's pick, for a move. */
const withoutPicks = (state: PagesState): PagesState =>
  state.threadsView === null && state.inboxPick === null
    ? state
    : { ...state, threadsView: null, inboxPick: null };

/** The thread an Inbox pick opens, for a reply or a thread. */
const threadOfPick = (pick: InboxPick | null): ThreadChoice | null => {
  const target = pick?.choice.target;
  return target === undefined || target.parentMessageId === null
    ? null
    : { channelId: target.channelId, parentMessageId: target.parentMessageId };
};

const navigationOf = (state: PagesState, key: string) =>
  state.navigations[key] ?? startNavigation();

const withNavigation = (state: PagesState, key: string, navigation: Navigation): PagesState =>
  state.navigations[key] === navigation
    ? state
    : { ...state, navigations: { ...state.navigations, [key]: navigation } };

/**
 * Window state for the place shown, and each workspace's own Back,
 * Forward and Recents (`navigationHistory.ts`, which decides what is
 * recorded; this hook holds the state and asks the main process for
 * channels). Any change of workspace starts a fresh workspace at Home and
 * resumes a previously visited workspace at its last place with its history
 * (including Forward) kept.
 *
 * Every move (`show`, `go`, `open`, `openChannel`, `goBack`, `goForward`)
 * calls `onNavigate` first, which closes Settings, since it covers the
 * workspace's pages, and brings Home back to Chats.
 *
 * Home's Threads view opens a picked thread by selecting its channel in
 * the main process, the one place a thread can open. The history is not
 * reconciled meanwhile, so those channels are no stops of Back or
 * Recents; switching back to Chats selects the channel Chats showed
 * again, and "View in #channel" stays on the thread's. A pick still
 * opening when the person leaves the Threads view (Chats, or any move)
 * may select its channel late: the history keeps waiting until it is
 * done, and then the channel the history shows is selected again.
 *
 * The Inbox opens a picked item the same way, by selecting its channel;
 * the Inbox has no channel of its own in the history, so nothing is
 * recorded, and Home afterwards shows the channel last opened there.
 */
export function useWorkspacePage(
  selected: AccountWorkspace | undefined,
  channels: ChannelsController,
  onNavigate: () => void,
): WorkspacePageController {
  const key = keyOf(selected);
  const [state, setState] = useState<PagesState>({
    key: null,
    navigations: {},
    threadsView: null,
    threadOpening: null,
    inboxPick: null,
  });
  // The latest thread pick, or leaving the Threads view since: a pick
  // that answers after either is no longer what the person wants.
  const threadPicks = useRef(0);
  // The channel the history shows, outside the Threads view: what a late
  // pick's answer puts back.
  const historyChannel = useRef<string | null>(null);
  const shown = selected === undefined ? undefined : channelsOf(channels, selected);
  const screen = useMemo(() => screenOf(shown), [shown]);

  // Followed while rendering, React's way to track a value without an
  // effect: each update runs only while it changes something, and
  // `reconcile` returns the same navigation once it agrees with the screen.
  const { threadsView } = state;
  if (state.key !== key) {
    setState((previous) => ({
      key,
      navigations:
        key === null
          ? previous.navigations
          : {
              ...previous.navigations,
              [key]: startNavigation(previous.navigations[key]?.history),
            },
      // Chats again in each workspace picked.
      threadsView: null,
      threadOpening: null,
      inboxPick: null,
    }));
  } else if (key !== null && threadsView === null && state.threadOpening === null) {
    // While the Threads view is shown the history waits (see above).
    const navigation = navigationOf(state, key);
    if (reconcile(navigation, screen) !== navigation) {
      setState((previous) =>
        withNavigation(previous, key, reconcile(navigationOf(previous, key), screen)),
      );
    }
  }
  const navigation = key === null || state.key !== key ? undefined : navigationOf(state, key);
  const place = navigation?.place ?? "home";
  const history: NavigationHistory | undefined = navigation?.history;

  const accountId = selected?.accountId;
  const workspaceId = selected?.workspace.id;
  const { act } = channels;

  const move = (
    next: (navigation: Navigation) => { navigation: Navigation; select: string | null } | undefined,
  ) => {
    if (
      navigation === undefined ||
      key === null ||
      accountId === undefined ||
      workspaceId === undefined
    ) {
      return;
    }
    const result = next(navigation);
    if (result === undefined) {
      return;
    }
    onNavigate();
    if (threadsView !== null) {
      threadPicks.current += 1;
    }
    setState((previous) => withNavigation(withoutPicks(previous), key, result.navigation));
    const waiting = result.navigation.pending;
    const channelId = result.select;
    if (channelId === null || waiting === null) {
      return;
    }
    // A channel the main process does not select never arrives: once it
    // has answered, the move gives way to whatever is on screen.
    void act(() => window.zeke.selectChannel(accountId, workspaceId, channelId)).finally(() =>
      setState((previous) =>
        withNavigation(previous, key, settle(navigationOf(previous, key), waiting)),
      ),
    );
  };

  /** The place a channel's page shows in: DMs for a conversation while in DMs, else Home. */
  const placeForChannel = (channelId: string | undefined): Place => {
    if (place !== "dms") {
      return "home";
    }
    if (channelId === undefined) {
      return "dms";
    }
    const channel = knownChannelOf(shown, channelId);
    return channel !== undefined && isConversation(channel) ? "dms" : "home";
  };

  const go = (next: Place) =>
    move((current) => ({ navigation: goTo(current, next, screen), select: null }));
  const show = (page: "channel" | "members", channelId?: string) =>
    go(page === "members" ? "members" : placeForChannel(channelId));
  const open = (target: Location) => move((current) => openLocation(current, target, screen));
  const openChannel = (channelId: string) => open({ place: placeForChannel(channelId), channelId });
  const goBack = () => move((current) => traverse(current, back, screen));
  const goForward = () => move((current) => traverse(current, forward, screen));

  const inThreads = place === "home" && threadsView !== null;
  const chatsLocation = history === undefined ? undefined : currentLocation(history);
  // While a pick is still opening, the history's channel, not the one it selects.
  const location = (inThreads || state.threadOpening !== null ? chatsLocation : undefined) ??
    locationOn(place, screen) ?? { place, channelId: null };
  const shownChannel = inThreads ? null : (chatsLocation?.channelId ?? null);
  useEffect(() => {
    historyChannel.current = shownChannel;
  }, [historyChannel, shownChannel]);

  const setHomeView = (view: HomeView) => {
    if (key === null || place !== "home" || (view === "threads") === inThreads) {
      return;
    }
    if (view === "threads") {
      setState((previous) => ({ ...previous, threadsView: { thread: null } }));
      return;
    }
    threadPicks.current += 1;
    const chatsChannel = chatsLocation?.channelId ?? null;
    const selectedNow = screen.channels?.selectedChannelId ?? null;
    if (
      chatsLocation !== undefined &&
      chatsChannel !== null &&
      chatsChannel !== selectedNow &&
      screen.channels?.listed?.has(chatsChannel) !== false
    ) {
      // A move: Chats shows its channel again, and the Threads view goes.
      open(chatsLocation);
      return;
    }
    setState(withoutPicks);
  };
  const openThread = (thread: ThreadChoice) => {
    if (key === null || !inThreads || accountId === undefined || workspaceId === undefined) {
      return;
    }
    onNavigate();
    threadPicks.current += 1;
    const pick = threadPicks.current;
    setState((previous) => ({ ...previous, threadsView: { thread }, threadOpening: pick }));
    void act(async () => {
      await window.zeke.openFollowedThread(
        accountId,
        workspaceId,
        thread.channelId,
        thread.parentMessageId,
      );
      const shownBefore = historyChannel.current;
      if (
        threadPicks.current !== pick &&
        shownBefore !== null &&
        shownBefore !== thread.channelId
      ) {
        // Left the Threads view meanwhile: its channel, not the thread's.
        await window.zeke.selectChannel(accountId, workspaceId, shownBefore);
      }
      return window.zeke.getChannels();
    }).finally(() =>
      setState((previous) =>
        previous.threadOpening === pick ? { ...previous, threadOpening: null } : previous,
      ),
    );
  };
  const showThreadInChannel = () => {
    if (key === null || !inThreads) {
      return;
    }
    onNavigate();
    setState(withoutPicks);
  };

  const openInboxItem = (choice: InboxChoice) => {
    if (key === null || place !== "inbox" || accountId === undefined || workspaceId === undefined) {
      return;
    }
    onNavigate();
    setState((previous) => ({
      ...previous,
      inboxPick: { choice, pick: (previous.inboxPick?.pick ?? 0) + 1 },
    }));
    void act(async () => {
      await window.zeke.openInboxItem(accountId, workspaceId, choice.target);
      return window.zeke.getChannels();
    });
  };

  const page: WorkspacePage =
    place === "members"
      ? "members"
      : place === "inbox"
        ? "inbox"
        : inThreads
          ? "threads"
          : place === "dms" && location.channelId === null
            ? "pick-conversation"
            : "channel";
  const inboxPick = place === "inbox" ? state.inboxPick : null;
  const pickedThread = page === "threads" ? (threadsView?.thread ?? null) : threadOfPick(inboxPick);
  return {
    place,
    location,
    page,
    show,
    go,
    open,
    openChannel,
    canGoBack: history !== undefined && canGoBack(history),
    canGoForward: history !== undefined && canGoForward(history),
    goBack,
    goForward,
    recents: history?.recents ?? [],
    homeView: inThreads ? "threads" : "chats",
    setHomeView,
    thread: threadsView?.thread ?? null,
    openThread,
    showThreadInChannel,
    inboxPick,
    openInboxItem,
    pickedThread,
    directory:
      key === null
        ? null
        : place === "dms" || place === "inbox"
          ? place
          : page === "threads"
            ? "threads"
            : null,
  };
}
