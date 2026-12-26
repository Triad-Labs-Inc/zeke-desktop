/**
 * Back, Forward and Recents for one workspace: plain values and pure
 * functions, so `useWorkspacePage` only holds the state and calls the
 * main process. Each workspace of each account keeps its own history
 * (the hook keys them by `accountId/workspaceId`), so nothing visited in
 * one is ever offered in another.
 */

/**
 * Where in a workspace the window is: the rail's places (Invite is the
 * owner's and admins', Docs the workspace's docs), Drafts and Saved,
 * pages inside Home, and
 * Browse channels, a page of its own that the sidebar, the menus and the
 * quick switcher open.
 */
export type Place =
  "home" | "dms" | "inbox" | "drafts" | "saved" | "docs" | "studio" | "invite" | "browse-channels";

/**
 * One stop in the history: a place, and the channel or conversation shown
 * there. `channelId` is `null` where a place shows none (Inbox, Docs,
 * Invite, Browse channels) or nothing is picked yet (DMs before a conversation is
 * picked).
 */
export interface Location {
  readonly place: Place;
  readonly channelId: string | null;
}

export interface NavigationHistory {
  /** Oldest first. */
  readonly entries: ReadonlyArray<Location>;
  /** The entry on screen; `-1` while there is none. */
  readonly index: number;
  /** Newest first, one per channel or place. */
  readonly recents: ReadonlyArray<Location>;
}

/** How many stops Back can go through. */
export const historyLimit = 50;

/** How many recent places the title bar lists. */
export const recentsLimit = 12;

export const emptyHistory: NavigationHistory = { entries: [], index: -1, recents: [] };

export const sameLocation = (a: Location | undefined, b: Location | undefined): boolean =>
  a !== undefined && b !== undefined && a.place === b.place && a.channelId === b.channelId;

/** The entry on screen. */
export const currentLocation = (history: NavigationHistory): Location | undefined =>
  history.entries[history.index];

export const canGoBack = (history: NavigationHistory): boolean => history.index > 0;

export const canGoForward = (history: NavigationHistory): boolean =>
  history.index >= 0 && history.index < history.entries.length - 1;

/** A channel is one recent wherever it was seen; a place without one is its own. */
const recentKey = (location: Location) => location.channelId ?? `place:${location.place}`;

/** Home with nothing picked is only a moment while channels load: never a recent. */
const isWorthRecalling = (location: Location) =>
  location.channelId !== null || location.place !== "home";

function withRecent(recents: ReadonlyArray<Location>, location: Location): ReadonlyArray<Location> {
  if (!isWorthRecalling(location)) {
    return recents;
  }
  const key = recentKey(location);
  return [location, ...recents.filter((recent) => recentKey(recent) !== key)].slice(
    0,
    recentsLimit,
  );
}

/**
 * Keeps the entries `keep` says, then merges stops that end up side by
 * side and alike, so Back never steps to what is already on screen. The
 * index follows its entry, or the nearest one kept before it. The same
 * history comes back when nothing changes.
 */
function keepEntries(
  history: NavigationHistory,
  keep: (location: Location, at: number) => boolean,
): NavigationHistory {
  const entries: Array<Location> = [];
  let index = -1;
  history.entries.forEach((location, at) => {
    if (keep(location, at) && !sameLocation(entries.at(-1), location)) {
      entries.push(location);
    }
    if (at === history.index) {
      index = entries.length - 1;
    }
  });
  if (entries.length === history.entries.length) {
    return history;
  }
  return { ...history, entries, index: entries.length === 0 ? -1 : Math.max(index, 0) };
}

/**
 * Records that `location` is now on screen. The same stop again changes
 * nothing. A place with nothing picked yet is replaced by the first pick
 * in it, so Back skips the moment before. Anything ahead of the current
 * stop (after Back) is dropped, as a browser does, and the oldest stops
 * go past {@link historyLimit}.
 */
export function visit(history: NavigationHistory, location: Location): NavigationHistory {
  const current = currentLocation(history);
  if (sameLocation(current, location)) {
    return history;
  }
  const replacesCurrent =
    current !== undefined && current.channelId === null && current.place === location.place;
  const kept = history.entries.slice(0, replacesCurrent ? history.index : history.index + 1);
  // Replacing "nothing picked" with the stop before it returns to that stop.
  const entries = sameLocation(kept.at(-1), location)
    ? kept
    : [...kept, location].slice(-historyLimit);
  return {
    entries,
    index: entries.length - 1,
    recents: withRecent(history.recents, location),
  };
}

/** Moves to the stop at `index`, which then counts as the newest recent too. */
function moveTo(history: NavigationHistory, index: number): NavigationHistory {
  const location = history.entries[index];
  return location === undefined
    ? history
    : { ...history, index, recents: withRecent(history.recents, location) };
}

/** One stop back, or the same history when there is none. */
export function back(history: NavigationHistory): NavigationHistory {
  return canGoBack(history) ? moveTo(history, history.index - 1) : history;
}

/** One stop forward, or the same history when there is none. */
export function forward(history: NavigationHistory): NavigationHistory {
  return canGoForward(history) ? moveTo(history, history.index + 1) : history;
}

/**
 * What the main process shows for the workspace, as the history reads
 * it. `channels` is `null` while the workspace's channels are not known
 * yet (just after switching to it, or while the first load has nothing
 * selected): Home and DMs then record nothing.
 */
export interface Screen {
  readonly channels: {
    readonly selectedChannelId: string | null;
    readonly selectedIsConversation: boolean;
    /**
     * The channels the main process would select (the person's own, as
     * `Channels.ts` checks), or `null` until a load has listed them.
     */
    readonly listed: ReadonlySet<string> | null;
  } | null;
}

/** The rail's Home: its chats, and the pages inside it. */
export const isInHome = (place: Place) =>
  place === "home" || place === "drafts" || place === "saved";

/** The places that never show a channel of their own. */
const placesWithoutChannel: ReadonlySet<Place> = new Set([
  "inbox",
  "drafts",
  "saved",
  "docs",
  "studio",
  "invite",
  "browse-channels",
]);

/** The place and channel on screen, or `undefined` while it cannot be told yet. */
export function locationOn(place: Place, screen: Screen): Location | undefined {
  if (placesWithoutChannel.has(place)) {
    return { place, channelId: null };
  }
  const channels = screen.channels;
  if (channels === null) {
    return undefined;
  }
  if (place === "home") {
    return { place, channelId: channels.selectedChannelId };
  }
  return {
    place,
    channelId: channels.selectedIsConversation ? channels.selectedChannelId : null,
  };
}

/**
 * A stop the window is on its way to, waiting for the main process to
 * select its channel: what shows meanwhile is not recorded. `traverse`
 * (Back, Forward) has moved the history already; `push` records the stop
 * once it is on screen. `settled` is set once the main process has
 * answered: a target still not on screen then never comes.
 */
export interface Pending {
  readonly target: Location;
  readonly mode: "push" | "traverse";
  readonly settled: boolean;
  /**
   * True when this move re-selected the channel already on screen to
   * supersede an earlier in-flight channel selection: wait for `settled`
   * before clearing so a late push from the superseded request is ignored.
   */
  readonly waitForSettle: boolean;
}

/** One workspace's navigation: the place on screen, its history, and a move on its way. */
export interface Navigation {
  readonly place: Place;
  readonly history: NavigationHistory;
  readonly pending: Pending | null;
}

export const startNavigation = (history: NavigationHistory = emptyHistory): Navigation => ({
  place: currentLocation(history)?.place ?? "home",
  history,
  pending: null,
});

/**
 * Whether a channel can still be shown: listed, or on screen (a channel
 * previewed from Browse is selected without being listed). Before the
 * channels are listed, every channel may be.
 */
function isLive(screen: Screen, channelId: string | null): boolean {
  const channels = screen.channels;
  return (
    channelId === null ||
    channels === null ||
    channels.listed === null ||
    channels.listed.has(channelId) ||
    channels.selectedChannelId === channelId
  );
}

/** Drops the stops and recents of channels that have gone (left, deleted, a preview left behind). */
function withoutGone(history: NavigationHistory, screen: Screen): NavigationHistory {
  const kept = keepEntries(history, (location) => isLive(screen, location.channelId));
  const recents = kept.recents.filter((location) => isLive(screen, location.channelId));
  return recents.length === kept.recents.length ? kept : { ...kept, recents };
}

/**
 * Whether `location` is what `target` asked for. A stop with nothing
 * picked shows whatever its place has selected now.
 */
const hasArrived = (target: Location, location: Location) =>
  sameLocation(target, location) || (target.channelId === null && target.place === location.place);

/**
 * Finds `location` in `entries` by searching outward from `from`,
 * preferring the earlier entry on a tie.
 */
function findStopIndex(
  entries: ReadonlyArray<Location>,
  location: Location,
  from: number,
): number | undefined {
  if (sameLocation(entries[from], location)) {
    return from;
  }
  for (let distance = 1; distance < entries.length; distance += 1) {
    if (sameLocation(entries[from - distance], location)) {
      return from - distance;
    }
    if (sameLocation(entries[from + distance], location)) {
      return from + distance;
    }
  }
  return undefined;
}

/**
 * Points the history at the stop on screen after a move that did not
 * arrive: Back or Forward to a stop whose channel never came. That stop
 * goes, and the index returns to `location`, so Forward and Back stay as
 * they were; failing that, `location` is recorded.
 */
function returnTo(
  history: NavigationHistory,
  target: Location,
  location: Location,
): NavigationHistory {
  const dropped = sameLocation(currentLocation(history), target)
    ? keepEntries(history, (_entry, at) => at !== history.index)
    : history;
  const index = findStopIndex(dropped.entries, location, dropped.index);
  return index === undefined ? visit(dropped, location) : { ...dropped, index };
}

/**
 * Brings a workspace's navigation in line with the screen. Run on every
 * render, it changes nothing (the same object comes back) once they agree:
 *
 * - Stops of channels that have gone are dropped from Back, Forward and
 *   Recents, so neither ever steps to a channel the main process will not
 *   select.
 * - While in DMs viewing a still-listed conversation with no move on its way,
 *   a main-process switch to a non-conversation channel (such as clicking a
 *   channel notification) moves straight to Home without recording an empty
 *   DMs stop. When the viewed conversation itself disappears, DMs stays put.
 * - While a move is on its way, nothing is recorded, until its stop is on
 *   screen (and settled when it superseded an earlier selection of the
 *   channel already shown): a pushed stop is recorded then, and a stop Back
 *   or Forward reached with nothing picked takes what its place shows, in
 *   place.
 * - A move whose channel never comes is abandoned: Back or Forward drops
 *   its stop and stays where the screen is, keeping Forward.
 * - Otherwise what is on screen is recorded as a visit.
 */
export function reconcile(navigation: Navigation, screen: Screen): Navigation {
  const onScreen = currentLocation(navigation.history);
  const history = withoutGone(navigation.history, screen);
  const pending = navigation.pending;
  if (
    navigation.place === "dms" &&
    pending === null &&
    onScreen?.place === "dms" &&
    onScreen.channelId !== null &&
    isLive(screen, onScreen.channelId) &&
    screen.channels !== null &&
    screen.channels.selectedChannelId !== null &&
    !screen.channels.selectedIsConversation
  ) {
    return {
      place: "home",
      history: visit(history, { place: "home", channelId: screen.channels.selectedChannelId }),
      pending: null,
    };
  }
  const current = currentLocation(history);
  const location = locationOn(navigation.place, screen);
  const result = (next: NavigationHistory, nextPending: Pending | null): Navigation =>
    next === navigation.history && nextPending === pending
      ? navigation
      : { ...navigation, history: next, pending: nextPending };
  if (location === undefined) {
    return result(history, pending);
  }
  if (pending !== null) {
    if (hasArrived(pending.target, location) && (!pending.waitForSettle || pending.settled)) {
      if (pending.mode === "push") {
        return result(visit(history, location), null);
      }
      const arrived =
        current === undefined || sameLocation(current, location)
          ? history
          : keepEntries(
              {
                ...history,
                entries: history.entries.map((entry, at) =>
                  at === history.index ? location : entry,
                ),
                recents: withRecent(history.recents, location),
              },
              () => true,
            );
      return result(arrived, null);
    }
    if (!pending.settled && isLive(screen, pending.target.channelId)) {
      return result(history, pending);
    }
    if (pending.mode === "traverse") {
      return result(returnTo(history, pending.target, location), null);
    }
  }
  return result(visit(history, location), null);
}

/**
 * Leaves a move that has not arrived, for another one: Back or Forward
 * puts the index back on the stop on screen, so the next move starts
 * from there.
 */
function abandon(navigation: Navigation, screen: Screen): NavigationHistory {
  const pending = navigation.pending;
  const location = locationOn(navigation.place, screen);
  if (pending === null || pending.mode !== "traverse" || location === undefined) {
    return navigation.history;
  }
  if (hasArrived(pending.target, location)) {
    return navigation.history;
  }
  const history = navigation.history;
  const index = findStopIndex(history.entries, location, history.index);
  return index === undefined ? history : { ...history, index };
}

/** Shows `place`, with its selected channel, as a new stop once on screen. */
export function goTo(navigation: Navigation, place: Place, screen: Screen): Navigation {
  return { place, history: abandon(navigation, screen), pending: null };
}

/**
 * Moves to `target`: its place now, and its channel once the main
 * process has selected it. `select` is the channel to ask for, when it
 * is not the one selected already, or when an earlier selection is still
 * in flight and could otherwise overwrite it.
 */
function arrive(
  history: NavigationHistory,
  target: Location,
  mode: Pending["mode"],
  screen: Screen,
  previousPending: Pending | null,
): { navigation: Navigation; select: string | null } {
  const selected = screen.channels?.selectedChannelId ?? null;
  const hasInFlightSelect = previousPending !== null && !previousPending.settled;
  const alreadySelected = target.channelId !== null && target.channelId === selected;
  const select = alreadySelected ? (hasInFlightSelect ? target.channelId : null) : target.channelId;
  const waitForSettle = select !== null && alreadySelected;
  // A push with nothing to select is a visit the screen records by itself.
  const pending: Pending | null =
    mode === "push" && select === null
      ? null
      : { target, mode, settled: select === null, waitForSettle };
  return { navigation: { place: target.place, history, pending }, select };
}

/** Goes to a recorded place and channel, as a new stop in the history once on screen. */
export function open(
  navigation: Navigation,
  target: Location,
  screen: Screen,
): { navigation: Navigation; select: string | null } {
  return arrive(abandon(navigation, screen), target, "push", screen, navigation.pending);
}

/**
 * Back or Forward (`step`), from the stop the history is on, even one on
 * its way (two quick presses step twice). Stops of channels that have
 * gone are skipped. `undefined` when there is nowhere to go.
 */
export function traverse(
  navigation: Navigation,
  step: (history: NavigationHistory) => NavigationHistory,
  screen: Screen,
): { navigation: Navigation; select: string | null } | undefined {
  const history = withoutGone(navigation.history, screen);
  const moved = step(history);
  const target = currentLocation(moved);
  if (moved === history || target === undefined) {
    return undefined;
  }
  return arrive(moved, target, "traverse", screen, navigation.pending);
}

/** Marks `waiting` answered by the main process, if it is still the move on its way. */
export function settle(navigation: Navigation, waiting: Pending): Navigation {
  return navigation.pending === waiting
    ? { ...navigation, pending: { ...waiting, settled: true } }
    : navigation;
}
