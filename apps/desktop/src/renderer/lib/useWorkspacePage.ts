import type { ChannelsViewEncoded } from "@zeke/shared";
import { canInvitePeople } from "@zeke/shared/workspacePermissions";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { DraftPlaceFields } from "@zeke/shared/draftKeys";
import type { SavedItemTarget } from "../../savedItemsIpc.ts";
import type { SearchResultTarget } from "../../searchIpc.ts";
import { isConversation } from "./conversations.ts";
import type { InboxChoice } from "./inboxItems.ts";
import {
  back,
  canGoBack,
  canGoForward,
  currentLocation,
  forward,
  goTo,
  isInHome,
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
import { type AccountWorkspace, entryKey } from "./workspaces.ts";
import { pageFor, type WorkspacePage } from "./workspacePage.ts";

export type { Location, Place } from "./navigationHistory.ts";
export type { WorkspacePage } from "./workspacePage.ts";

/**
 * The search results shown over the place, with the query they opened
 * with; `opening` counts the openings, so each one starts the page afresh.
 */
export interface SearchPage {
  readonly query: string;
  readonly opening: number;
}

/** A search hit to open: where it is, and whether that is a conversation (which may stay in DMs). */
export interface SearchOpening {
  readonly target: SearchResultTarget;
  readonly isConversation: boolean;
}

/** Home's two views: the channels and conversations, or the followed threads. */
export type HomeView = "chats" | "threads";

/**
 * The list that takes the sidebar's place, at the sidebar's width: the direct
 * messages in DMs, the Inbox's items, or the docs and folders in Docs.
 * `null` is the workspace's own sidebar (Home's Chats and Threads views
 * both stay inside it).
 */
export type WorkspaceDirectory = "dms" | "inbox" | "docs" | "studio";

const isDirectory = (place: Place): place is WorkspaceDirectory =>
  place === "dms" || place === "inbox" || place === "docs" || place === "studio";

/**
 * A message picked in Saved: where it opens, and the thread that was open
 * when Saved was, which leaving puts back; numbered so each pick brings its
 * message into view once.
 */
export interface SavedPick {
  readonly target: SavedItemTarget;
  readonly threadBefore: ThreadChoice | null;
  readonly pick: number;
}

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
   * Shows the channel's page, for callers whose
   * main-process action has already selected the channel (notifications,
   * creating/joining/starting a channel or DM), staying in DMs while DMs is
   * the place and `channelId` (when known) is a conversation, else Home.
   * For sidebar clicks, use `openChannel` instead.
   */
  readonly showChannel: (channelId?: string) => void;
  /** Goes to a place of the rail, keeping the selected channel. */
  readonly go: (place: Place) => void;
  /**
   * Goes to a recorded place and channel, as a new stop in the history.
   * `keepsThread` leaves the thread of Saved's pick open there.
   */
  readonly open: (location: Location, options?: { readonly keepsThread: boolean }) => void;
  /** Selects a channel and shows its page, by the same rule as `showChannel`. */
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
  /** The item picked in Saved, while Saved is the place. */
  readonly savedPick: SavedPick | null;
  /** Whether the main process is still opening {@link savedPick}. */
  readonly savedPickOpening: boolean;
  /** Picks a saved item in Saved: its channel is selected, and its thread shows beside the list. */
  readonly openSavedItem: (target: SavedItemTarget, threadBefore: ThreadChoice | null) => void;
  /** Leaves the saved item picked: the list alone again, its channel as it was before. */
  readonly closeSavedItem: () => void;
  /** The search results on screen, if any (`page` is then `search`). */
  readonly search: SearchPage | null;
  /**
   * Shows the search results for `query` in the main column, over the
   * place: the rail and the sidebar stay. Any move leaves them, and so
   * does Back, which returns to what was on screen before.
   */
  readonly openSearch: (query: string) => void;
  /** Leaves the search results for what was on screen before (Escape, Close). */
  readonly closeSearch: () => void;
  /**
   * Leaves the search results for a hit: the main process shows its
   * channel (a public one only viewed too) and, for a message, its thread,
   * and brings it into view. A conversation stays in DMs while DMs is the
   * place. A pick like the Inbox's: any move meanwhile wins.
   */
  readonly openSearchResult: (opening: SearchOpening) => void;
  /** Shows a message where it was written, as a search hit does, from any page. */
  readonly openMessage: (opening: SearchOpening) => void;
  /** Shows a draft's channel, and its thread for a thread's, from Drafts. */
  readonly openDraft: (box: DraftPlaceFields) => void;
  /** Marks a search/pin jump started from a channel drawer so navigation cancels it. */
  readonly markSearchJump: () => void;
  /** Cancels any pending search/pin jump in the main process. */
  readonly stopSearchJump: () => void;
  /**
   * Starts a one-to-one with someone found in People, the results staying
   * until it opens; any move meanwhile (Escape too) wins, and the channel
   * moved to comes back. Resolves once the main process answered.
   */
  readonly startSearchConversation: (userId: string) => Promise<void>;
}

const keyOf = (entry: AccountWorkspace | undefined) =>
  entry === undefined ? null : entryKey(entry);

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
   * The number of the pick (a thread of the Threads view, an Inbox item)
   * the main process is still opening, if any: it may select the pick's
   * channel even after the person moved on, so the history waits for it
   * (see `useWorkspacePage`).
   */
  readonly pickOpening: number | null;
  /** The item picked in the Inbox; any move leaves it. */
  readonly inboxPick: InboxPick | null;
  /** The item picked in Saved; any move leaves it. */
  readonly savedPick: SavedPick | null;
  /** The search results over the place; any move leaves them. */
  readonly search: SearchPage | null;
}

/** Leaves the Threads view, the Inbox's pick and the search results, for a move. */
const withoutPicks = (state: PagesState): PagesState =>
  state.threadsView === null &&
  state.inboxPick === null &&
  state.savedPick === null &&
  state.search === null
    ? state
    : { ...state, threadsView: null, inboxPick: null, savedPick: null, search: null };

/** The thread a pick of the Inbox or of Saved opens, if any. */
const threadOfTarget = (
  target: InboxChoice["target"] | SavedItemTarget | undefined,
): ThreadChoice | null => {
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
 * Every move (`showChannel`, `go`, `open`, `openChannel`, `goBack`, `goForward`)
 * calls `onNavigate` first, which closes Settings, since it covers the
 * workspace's pages, and brings Home back to Chats.
 *
 * Drafts and Saved are places of their own in the history, inside Home: the
 * rail's Home and its sidebar stay, and Chats | Threads leads out of them.
 *
 * Home's Threads view opens a picked thread by selecting its channel in
 * the main process, the one place a thread can open. The history is not
 * reconciled meanwhile, so those channels are no stops of Back or
 * Recents; switching back to Chats selects the channel Chats showed
 * again, and "View in #channel" stays on the thread's.
 *
 * The Inbox opens a picked item the same way, by selecting its channel;
 * the Inbox has no channel of its own in the history, so nothing is
 * recorded, and Home afterwards shows the channel last opened there.
 *
 * The search results open a hit, or a conversation started from People,
 * as a pick too: the main process selects or views its channel, and the
 * history records it once that answered.
 *
 * A pick of any of these still opening when the person moves on (Chats,
 * any move, closing the results, another workspace) may select its channel late: the history
 * keeps waiting until it is done, and then the channel the person moved
 * to (or the one on screen when they did) is selected again.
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
    pickOpening: null,
    inboxPick: null,
    savedPick: null,
    search: null,
  });
  // The latest pick, or a move or another workspace since: a pick that
  // answers after any of these is no longer what the person wants.
  const pickOpens = useRef(0);
  // Where the person went after the latest pick (its workspace, the channel
  // moved to or on screen then, and whether it was a public channel viewed
  // without joining): what a late pick's answer puts back. `null` until they
  // move: a newer pick puts back nothing.
  const destination = useRef<{ key: string; channelId: string; viewed: boolean } | null>(null);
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
      // Chats again in each workspace picked, and no other workspace's results.
      threadsView: null,
      pickOpening: null,
      inboxPick: null,
      savedPick: null,
      search: null,
    }));
  } else if (key !== null && threadsView === null && state.pickOpening === null) {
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
  const { act, actView } = channels;
  const inThreads = place === "home" && threadsView !== null;
  const chatsLocation = history === undefined ? undefined : currentLocation(history);

  // Another workspace: a pick still opening in the last one is not wanted,
  // and puts nothing back there.
  const shownKey = useRef(key);
  // Whether a search hit was opened since the last stop: the main process
  // may still be paging back to its message, and would then show its
  // channel over wherever the person went.
  const searchJumpOut = useRef(false);
  /** Marks a search/pin jump started from a channel drawer so navigation cancels it. */
  const markSearchJump = () => {
    searchJumpOut.current = true;
  };
  /** Stops a search hit still opening in the background, if any, for a move elsewhere. */
  const stopSearchJump = useCallback(() => {
    searchJumpOut.current = false;
    window.zeke
      .stopOpeningSearchResult()
      .catch((error: unknown) => console.error("Could not stop opening a search result", error));
  }, []);
  const leaveSearchJump = () => {
    if (searchJumpOut.current) {
      stopSearchJump();
    }
  };
  // Before any component's effect, which may move in the workspace just shown.
  useLayoutEffect(() => {
    shownKey.current = key;
    pickOpens.current += 1;
    if (searchJumpOut.current) {
      stopSearchJump();
    }
  }, [key, stopSearchJump]);
  /** Closes Settings and cancels any pending search jump before a workspace move. */
  const navigate = () => {
    onNavigate();
    leaveSearchJump();
  };

  // The pick of Saved left last, whose thread a late open would show again.
  const leftSavedPick = useRef<SavedPick | null>(null);
  /** Its channel gets back the thread it had, or none, so Saved leaves no thread behind there. */
  const putThreadBack = ({ target, threadBefore }: SavedPick) => {
    if (accountId === undefined || workspaceId === undefined) {
      return;
    }
    const { channelId } = target;
    void (
      threadBefore?.channelId === channelId
        ? window.zeke.openThread(accountId, workspaceId, channelId, threadBefore.parentMessageId)
        : window.zeke.closeThread(accountId, workspaceId, channelId)
    ).catch((error: unknown) => console.error("Could not close a saved message's thread", error));
  };

  /**
   * The person moved on from any pick: a late answer puts back `channelId`
   * (the channel moved to), else the channel Chats showed when leaving the
   * Threads view, else the one on screen. Saved's thread goes, unless the
   * move `keepsThread`.
   */
  const leavePicks = (channelId: string | null, keepsThread = false) => {
    leaveSearchJump();
    if (state.savedPick !== null && !keepsThread) {
      leftSavedPick.current = state.savedPick;
      putThreadBack(state.savedPick);
    }
    pickOpens.current += 1;
    const putBack =
      channelId ??
      (inThreads
        ? (chatsLocation?.channelId ?? null)
        : (screen.channels?.selectedChannelId ?? null));
    const viewed = putBack !== null && screen.channels?.listed?.has(putBack) === false;
    destination.current =
      key === null || putBack === null ? null : { key, channelId: putBack, viewed };
  };

  /**
   * Asks the main process to open a pick in `channelId` (`openInMain`, or
   * `null` while the channel is not known yet): the history waits for it,
   * and once it answers, a person who moved on meanwhile gets their
   * channel back (see {@link leavePicks}); otherwise its answer is shown,
   * and `onOpened` follows with it when it has no notice.
   */
  const startPickOpen = (
    pickAccountId: string,
    pickWorkspaceId: string,
    channelId: string | null,
    openInMain: () => Promise<ChannelsViewEncoded | void>,
    onOpened?: (opened: ChannelsViewEncoded) => void,
  ): Promise<void> => {
    pickOpens.current += 1;
    const pick = pickOpens.current;
    destination.current = null;
    setState((previous) => ({ ...previous, pickOpening: pick }));
    return actView(async () => {
      const answered = await openInMain();
      const movedTo = destination.current;
      if (pickOpens.current === pick) {
        return answered ?? window.zeke.getChannels();
      }
      if (movedTo !== null && movedTo.key === shownKey.current && movedTo.channelId !== channelId) {
        if (movedTo.viewed) {
          const settled = pickOpens.current;
          const stillWanted = () =>
            pickOpens.current === settled && shownKey.current === movedTo.key;
          const afterView = await window.zeke.viewChannel(
            pickAccountId,
            pickWorkspaceId,
            movedTo.channelId,
          );
          if (afterView.workspace?.selectedChannelId !== movedTo.channelId && stillWanted()) {
            await window.zeke.browseChannels(pickAccountId, pickWorkspaceId);
            if (stillWanted()) {
              await window.zeke.viewChannel(pickAccountId, pickWorkspaceId, movedTo.channelId);
            }
          }
        } else {
          await window.zeke.selectChannel(pickAccountId, pickWorkspaceId, movedTo.channelId);
        }
      }
      return window.zeke.getChannels();
    })
      .then((opened) => {
        if (opened !== undefined && opened.notice === null && pickOpens.current === pick) {
          onOpened?.(opened);
        }
      })
      .finally(() =>
        setState((previous) =>
          previous.pickOpening === pick ? { ...previous, pickOpening: null } : previous,
        ),
      );
  };

  const move = (
    next: (navigation: Navigation) => { navigation: Navigation; select: string | null } | undefined,
    keepsThread = false,
  ) => {
    if (
      navigation === undefined ||
      key === null ||
      accountId === undefined ||
      workspaceId === undefined ||
      // Asked for by an answer that came after the person left this workspace.
      key !== shownKey.current
    ) {
      return;
    }
    const result = next(navigation);
    if (result === undefined) {
      return;
    }
    navigate();
    leavePicks(result.select, keepsThread);
    setState((previous) => withNavigation(withoutPicks(previous), key, result.navigation));
    const waiting = result.navigation.pending;
    const channelId = result.select;
    if (channelId === null || waiting === null) {
      return;
    }
    const threadBefore = keepsThread ? null : (state.savedPick?.threadBefore ?? null);
    // A channel the main process does not select never arrives: once it
    // has answered, the move gives way to whatever is on screen.
    void act(async () => {
      const answered = await window.zeke.selectChannel(accountId, workspaceId, channelId);
      // The pick was in another channel: this one's thread closed when that was selected.
      if (threadBefore?.channelId === channelId) {
        const { parentMessageId } = threadBefore;
        await window.zeke.openThread(accountId, workspaceId, channelId, parentMessageId);
      }
      return answered;
    }).finally(() =>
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
  // What the main process already shows there may be a thread.
  const showChannel = (channelId?: string) =>
    move(
      (current) => ({
        navigation: goTo(current, placeForChannel(channelId), screen),
        select: null,
      }),
      true,
    );
  const open = (target: Location, options?: { readonly keepsThread: boolean }) =>
    move((current) => openLocation(current, target, screen), options?.keepsThread);
  const openChannel = (channelId: string) => open({ place: placeForChannel(channelId), channelId });
  const searching = key !== null && state.search !== null;
  const goBack = () => {
    // The results were never a stop of their own: Back returns to what they covered.
    if (searching) {
      closeSearch();
    } else {
      move((current) => traverse(current, back, screen));
    }
  };
  const goForward = () => move((current) => traverse(current, forward, screen));

  // While a pick is still opening, the history's channel, not the one it
  // selects; the screen's once the person left the place the history shows.
  const location = (inThreads || (state.pickOpening !== null && chatsLocation?.place === place)
    ? chatsLocation
    : undefined) ??
    locationOn(place, screen) ?? { place, channelId: null };

  const setHomeView = (view: HomeView) => {
    if (key === null || !isInHome(place) || (view === "threads") === inThreads) {
      return;
    }
    if (view === "threads" && place !== "home") {
      // Home first, with its channel as the stop that Chats comes back to.
      leavePicks(null);
      setState((previous) => ({
        ...withNavigation(
          withoutPicks(previous),
          key,
          reconcile(goTo(navigationOf(previous, key), "home", screen), screen),
        ),
        threadsView: { thread: null },
      }));
      return;
    }
    if (view === "threads") {
      leaveSearchJump();
      setState((previous) => ({ ...previous, threadsView: { thread: null } }));
      return;
    }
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
    leavePicks(chatsChannel);
    setState(withoutPicks);
  };
  const openThread = (thread: ThreadChoice) => {
    if (key === null || !inThreads || accountId === undefined || workspaceId === undefined) {
      return;
    }
    navigate();
    setState((previous) => ({ ...previous, threadsView: { thread }, search: null }));
    void startPickOpen(accountId, workspaceId, thread.channelId, () =>
      window.zeke.openFollowedThread(
        accountId,
        workspaceId,
        thread.channelId,
        thread.parentMessageId,
      ),
    );
  };
  const showThreadInChannel = () => {
    if (key === null || !inThreads) {
      return;
    }
    // Leaving the Threads view for a channel also stops any lingering search jump.
    navigate();
    setState(withoutPicks);
  };

  const openInboxItem = (choice: InboxChoice) => {
    if (key === null || place !== "inbox" || accountId === undefined || workspaceId === undefined) {
      return;
    }
    navigate();
    setState((previous) => ({
      ...previous,
      inboxPick: { choice, pick: (previous.inboxPick?.pick ?? 0) + 1 },
      search: null,
    }));
    void startPickOpen(accountId, workspaceId, choice.target.channelId, () =>
      window.zeke.openInboxItem(accountId, workspaceId, choice.target),
    );
  };

  const openSavedItem = (target: SavedItemTarget, threadBefore: ThreadChoice | null) => {
    if (key === null || place !== "saved" || accountId === undefined || workspaceId === undefined) {
      return;
    }
    navigate();
    const savedPick = { target, threadBefore, pick: (state.savedPick?.pick ?? 0) + 1 };
    leftSavedPick.current = null;
    setState((previous) => ({ ...previous, savedPick, search: null }));
    void startPickOpen(accountId, workspaceId, target.channelId, async () => {
      await window.zeke.openSavedItem(accountId, workspaceId, target);
      if (leftSavedPick.current === savedPick) {
        putThreadBack(savedPick);
      }
    });
  };

  const closeSavedItem = () => {
    leavePicks(null);
    setState((previous) => ({ ...previous, savedPick: null }));
  };

  const openSearch = (query: string) => {
    if (key === null) {
      return;
    }
    onNavigate();
    // Always stop unconditionally so reopening results cancels any open still running.
    stopSearchJump();
    leavePicks(null);
    setState((previous) => ({
      ...withoutPicks(previous),
      search: { query, opening: (previous.search?.opening ?? 0) + 1 },
    }));
  };
  function closeSearch() {
    if (!searching) {
      return;
    }
    // A conversation still starting from People is no longer wanted.
    leavePicks(null);
    setState((previous) => (previous.search === null ? previous : { ...previous, search: null }));
  }
  const openMessage = ({ target, isConversation: inConversation }: SearchOpening) => {
    if (accountId === undefined || workspaceId === undefined) {
      return;
    }
    const nextPlace: Place = inConversation && place === "dms" ? "dms" : "home";
    // Leaving the results stops a hit opened before (`leavePicks`).
    move((current) => ({ navigation: goTo(current, nextPlace, screen), select: null }));
    // The main process selects the channel (or views it), which the
    // history records once it answers, and asks this window to bring the
    // message into view (`useNotificationTarget`); any move after stops it.
    void startPickOpen(accountId, workspaceId, target.channelId, () =>
      window.zeke.openSearchResult(accountId, workspaceId, target),
    );
    searchJumpOut.current = true;
  };
  const openDraft = (box: DraftPlaceFields) => {
    if (accountId !== box.accountId || workspaceId !== box.workspaceId) {
      return;
    }
    // Home first, as `openMessage` does: the history records the channel once it is on screen.
    move((current) => ({ navigation: goTo(current, "home", screen), select: null }));
    void startPickOpen(accountId, workspaceId, box.channelId, () => window.zeke.openDraft(box));
  };
  const openSearchResult = (opening: SearchOpening) => {
    if (searching) {
      openMessage(opening);
    }
  };
  // Read when a conversation started: the moves of the render it answers in.
  const latestShowChannel = useRef(showChannel);
  useEffect(() => {
    latestShowChannel.current = showChannel;
  });
  const startSearchConversation = (userId: string) => {
    if (!searching || accountId === undefined || workspaceId === undefined) {
      return Promise.resolve();
    }
    return startPickOpen(
      accountId,
      workspaceId,
      null,
      () => window.zeke.startConversation(accountId, workspaceId, [userId]),
      (opened) => {
        const channelId = opened.workspace?.selectedChannelId ?? null;
        if (channelId !== null) {
          latestShowChannel.current(channelId);
        }
      },
    );
  };

  const page = pageFor(place, location, {
    searching,
    inThreads,
    canInvite: selected !== undefined && canInvitePeople(selected.workspace.role),
  });
  const inboxPick = place === "inbox" ? state.inboxPick : null;
  const savedPick = place === "saved" ? state.savedPick : null;
  // The results leave every pick (`withoutPicks`), so none shows under them.
  const pickedThread =
    page === "threads"
      ? (threadsView?.thread ?? null)
      : threadOfTarget(savedPick?.target ?? inboxPick?.choice.target);
  return {
    place,
    location,
    page,
    showChannel,
    go,
    open,
    openChannel,
    canGoBack: searching || (history !== undefined && canGoBack(history)),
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
    savedPick,
    savedPickOpening: savedPick !== null && state.pickOpening !== null,
    openSavedItem,
    closeSavedItem,
    pickedThread,
    search: searching ? state.search : null,
    openSearch,
    closeSearch,
    openSearchResult,
    openMessage,
    openDraft,
    markSearchJump,
    stopSearchJump,
    startSearchConversation,
    directory: key !== null && isDirectory(place) ? place : null,
  };
}
