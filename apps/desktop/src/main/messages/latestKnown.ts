import type { ChannelKey } from "../channelKey.ts";

/**
 * Each channel's latest sequence as far as the app has heard, for every
 * channel the accounts are in (and any viewed), not only the one on
 * screen: from the live connection, the latest sequences of a workspace
 * after a reconnect, and every page's `latestSequence`. Ahead of what the
 * app holds of the channel on screen, it is what catching up loads up to
 * (`messageLists.ts`). A number that arrives late, twice or out of order
 * only raises one that is already as high, so it changes nothing. Plain
 * values and pure functions over the state that holds them, which return
 * the very same state when nothing changed.
 *
 * Each channel's latest change to existing messages (an edit, today) is
 * kept the same way, beside it (`latestChanges`): from the live
 * `MessagesChanged`, the latest sequences of a workspace (their
 * `latestChange`), every page's `latestChange` and every edit's answer.
 * Ahead of the changes the app knows for the channel on screen
 * (`changesKnown`, see `messageRuns.ts`), it is what the catch-up of
 * changes reads up to (`changeCatchUp.ts`).
 */

/** The latest sequences, or the latest changes, by {@link keyOf}. */
export type LatestKnown = ReadonlyMap<string, number>;

/** A state that holds the latest sequences and changes: the messages' (`MessagesState`). */
interface HoldsLatestKnown {
  readonly latestKnown: LatestKnown;
  readonly latestChanges: LatestKnown;
}

/**
 * The start of the {@link keyOf} of every channel of one workspace,
 * reached through one account. Ids hold no space, so no other
 * workspace's keys start with it.
 */
const workspacePrefixOf = (accountId: string, workspaceId: string) =>
  `${accountId} ${workspaceId} `;

/** The key of a channel in {@link LatestKnown}. */
const keyOf = (key: ChannelKey) =>
  `${workspacePrefixOf(key.accountId, key.workspaceId)}${key.channelId}`;

/** The account id at the start of a {@link keyOf}. */
const accountOfKey = (key: string) => key.slice(0, key.indexOf(" "));

/** `map` with `key` raised to `value`, if that is higher; `map` itself otherwise. */
const raisedIn = (map: LatestKnown, key: ChannelKey, value: number): LatestKnown =>
  value <= (map.get(keyOf(key)) ?? 0) ? map : new Map(map).set(keyOf(key), value);

/** `map` without the keys `drop` says; `map` itself when it drops none. */
const without = (map: LatestKnown, drop: (key: string) => boolean): LatestKnown => {
  const kept = [...map].filter(([key]) => !drop(key));
  return kept.length === map.size ? map : new Map(kept);
};

/** `map` without the one key `key`, or `map` itself when it does not hold it. */
const withoutKey = (map: LatestKnown, key: string): LatestKnown => {
  if (!map.has(key)) {
    return map;
  }
  const next = new Map(map);
  next.delete(key);
  return next;
};

/** `state` with both maps in place, or `state` itself when both are the same maps. */
const withMaps = <S extends HoldsLatestKnown>(
  state: S,
  latestKnown: LatestKnown,
  latestChanges: LatestKnown,
): S =>
  latestKnown === state.latestKnown && latestChanges === state.latestChanges
    ? state
    : { ...state, latestKnown, latestChanges };

/** `key`'s latest sequence as far as the app has heard; 0 when it has heard nothing. */
export const latestKnownOf = (state: HoldsLatestKnown, key: ChannelKey) =>
  state.latestKnown.get(keyOf(key)) ?? 0;

/** `state` with `key`'s latest sequence raised to `sequence`, if that is higher. */
export const raiseLatestKnown = <S extends HoldsLatestKnown>(
  state: S,
  key: ChannelKey,
  sequence: number,
): S => withMaps(state, raisedIn(state.latestKnown, key, sequence), state.latestChanges);

/** `key`'s latest change as far as the app has heard; 0 when it has heard none. */
export const latestChangeOf = (state: HoldsLatestKnown, key: ChannelKey) =>
  state.latestChanges.get(keyOf(key)) ?? 0;

/**
 * `state` with `key`'s latest change raised to `change`, if that is
 * higher; `undefined` (a server from before edits) changes nothing.
 */
export const raiseLatestChange = <S extends HoldsLatestKnown>(
  state: S,
  key: ChannelKey,
  change: number | undefined,
): S =>
  change === undefined
    ? state
    : withMaps(state, state.latestKnown, raisedIn(state.latestChanges, key, change));

/**
 * The server answered the latest sequence of each channel the person is
 * in in a workspace, as `{ channelId, latestSequence, latestChange? }`:
 * each is raised as {@link raiseLatestKnown} and {@link raiseLatestChange} do.
 */
export const raiseLatestKnownOfWorkspace = <S extends HoldsLatestKnown>(
  state: S,
  accountId: string,
  workspaceId: string,
  sequences: ReadonlyArray<{
    readonly channelId: string;
    readonly latestSequence: number;
    readonly latestChange?: number | undefined;
  }>,
): S =>
  sequences.reduce((next, { channelId, latestSequence, latestChange }) => {
    const key = { accountId, workspaceId, channelId };
    return raiseLatestChange(raiseLatestKnown(next, key, latestSequence), key, latestChange);
  }, state);

/**
 * `state` without the latest sequence and change of the channel `key`: it
 * is gone for the person. Its unsent messages stay in the queue, marked
 * not sent.
 */
export const forgetChannel = <S extends HoldsLatestKnown>(state: S, key: ChannelKey): S => {
  const text = keyOf(key);
  return withMaps(
    state,
    withoutKey(state.latestKnown, text),
    withoutKey(state.latestChanges, text),
  );
};

/** `state` without the latest sequences and changes of a workspace that is gone for the person, likewise. */
export const forgetWorkspace = <S extends HoldsLatestKnown>(
  state: S,
  accountId: string,
  workspaceId: string,
): S => {
  const prefix = workspacePrefixOf(accountId, workspaceId);
  const drop = (key: string) => key.startsWith(prefix);
  return withMaps(state, without(state.latestKnown, drop), without(state.latestChanges, drop));
};

/**
 * `state` with the latest sequences and changes of the accounts
 * `accountIds` only: an account that signed out or was removed has no
 * channel to catch up.
 */
export const keepLatestKnownOf = <S extends HoldsLatestKnown>(
  state: S,
  accountIds: ReadonlySet<string>,
): S => {
  const drop = (key: string) => !accountIds.has(accountOfKey(key));
  return withMaps(state, without(state.latestKnown, drop), without(state.latestChanges, drop));
};
