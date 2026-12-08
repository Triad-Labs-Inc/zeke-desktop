import { useMemo, useState } from "react";
import { isConversation } from "./conversations.ts";
import {
  back,
  canGoBack,
  canGoForward,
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
 * is picked, the members page, or the Inbox. Which channel is selected is
 * the main process's (`ChannelsView`), since it is remembered across
 * restarts.
 */
export type WorkspacePage = "channel" | "pick-conversation" | "members" | "inbox";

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
}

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
 * workspace's pages.
 */
export function useWorkspacePage(
  selected: AccountWorkspace | undefined,
  channels: ChannelsController,
  onNavigate: () => void,
): WorkspacePageController {
  const key = keyOf(selected);
  const [state, setState] = useState<PagesState>({ key: null, navigations: {} });
  const shown = selected === undefined ? undefined : channelsOf(channels, selected);
  const screen = useMemo(() => screenOf(shown), [shown]);

  // Followed while rendering, React's way to track a value without an
  // effect: each update runs only while it changes something, and
  // `reconcile` returns the same navigation once it agrees with the screen.
  if (state.key !== key) {
    setState((previous) =>
      key === null
        ? { ...previous, key }
        : {
            key,
            navigations: {
              ...previous.navigations,
              [key]: startNavigation(previous.navigations[key]?.history),
            },
          },
    );
  } else if (key !== null) {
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
    setState((previous) => withNavigation(previous, key, result.navigation));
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

  const location = locationOn(place, screen) ?? { place, channelId: null };
  const page: WorkspacePage =
    place === "members"
      ? "members"
      : place === "inbox"
        ? "inbox"
        : place === "dms" && location.channelId === null
          ? "pick-conversation"
          : "channel";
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
  };
}
