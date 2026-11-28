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
 */

/** The latest sequences, by {@link keyOf}. */
export type LatestKnown = ReadonlyMap<string, number>;

/** A state that holds the latest sequences: the messages' (`MessagesState`). */
interface HoldsLatestKnown {
  readonly latestKnown: LatestKnown;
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

/** `state` with `latestKnown` in place, or `state` itself when it is the same map. */
const withLatestKnown = <S extends HoldsLatestKnown>(state: S, latestKnown: LatestKnown): S =>
  latestKnown === state.latestKnown ? state : { ...state, latestKnown };

/** `key`'s latest sequence as far as the app has heard; 0 when it has heard nothing. */
export const latestKnownOf = (state: HoldsLatestKnown, key: ChannelKey) =>
  state.latestKnown.get(keyOf(key)) ?? 0;

/** `state` with `key`'s latest sequence raised to `sequence`, if that is higher. */
export const raiseLatestKnown = <S extends HoldsLatestKnown>(
  state: S,
  key: ChannelKey,
  sequence: number,
): S =>
  sequence <= latestKnownOf(state, key)
    ? state
    : withLatestKnown(state, new Map(state.latestKnown).set(keyOf(key), sequence));

/**
 * The server answered the latest sequence of each channel the person is
 * in in a workspace, as `{ channelId, latestSequence }`: each is raised as
 * {@link raiseLatestKnown} does.
 */
export const raiseLatestKnownOfWorkspace = <S extends HoldsLatestKnown>(
  state: S,
  accountId: string,
  workspaceId: string,
  sequences: ReadonlyArray<{ readonly channelId: string; readonly latestSequence: number }>,
): S =>
  sequences.reduce(
    (next, { channelId, latestSequence }) =>
      raiseLatestKnown(next, { accountId, workspaceId, channelId }, latestSequence),
    state,
  );

/**
 * `state` without the latest sequence of the channel `key`: it is gone for
 * the person. Its unsent messages stay in the queue, marked not sent.
 */
export const forgetChannel = <S extends HoldsLatestKnown>(state: S, key: ChannelKey): S => {
  if (!state.latestKnown.has(keyOf(key))) {
    return state;
  }
  const next = new Map(state.latestKnown);
  next.delete(keyOf(key));
  return withLatestKnown(state, next);
};

/** `state` without the latest sequences of a workspace that is gone for the person, likewise. */
export const forgetWorkspace = <S extends HoldsLatestKnown>(
  state: S,
  accountId: string,
  workspaceId: string,
): S => {
  const prefix = workspacePrefixOf(accountId, workspaceId);
  const kept = [...state.latestKnown].filter(([key]) => !key.startsWith(prefix));
  return kept.length === state.latestKnown.size ? state : withLatestKnown(state, new Map(kept));
};

/**
 * `state` with the latest sequences of the accounts `accountIds` only: an
 * account that signed out or was removed has no channel to catch up.
 */
export const keepLatestKnownOf = <S extends HoldsLatestKnown>(
  state: S,
  accountIds: ReadonlySet<string>,
): S => {
  const kept = [...state.latestKnown].filter(([key]) => accountIds.has(accountOfKey(key)));
  return kept.length === state.latestKnown.size ? state : withLatestKnown(state, new Map(kept));
};
