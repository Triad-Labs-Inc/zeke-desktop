import type { ChannelKey } from "../channelKey.ts";

/**
 * Each channel's latest sequence as far as the app has heard, for every
 * channel the accounts are in (and any viewed), not only the one on
 * screen: from the live connection, the latest sequences of a workspace
 * after a reconnect, and every page's `latestSequence`. Ahead of what the
 * app holds of the channel on screen, it is what catching up loads up to
 * (`messageLists.ts`). A number that arrives late, twice or out of order
 * only raises one that is already as high, so it changes nothing. Plain
 * values and pure functions.
 */

/** The latest sequences, by {@link keyOf}. */
export type LatestKnown = ReadonlyMap<string, number>;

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

/** `key`'s latest sequence as far as the app has heard; 0 when it has heard nothing. */
export const latestKnownOf = (known: LatestKnown, key: ChannelKey) => known.get(keyOf(key)) ?? 0;

/** `known` with `key`'s latest sequence raised to `sequence`, if that is higher; else `known` itself. */
export const raiseLatestKnown = (
  known: LatestKnown,
  key: ChannelKey,
  sequence: number,
): LatestKnown =>
  sequence <= latestKnownOf(known, key) ? known : new Map(known).set(keyOf(key), sequence);

/** `known` without the channel `key`: it is gone for the person. */
export const forgetChannelIn = (known: LatestKnown, key: ChannelKey): LatestKnown => {
  const next = new Map(known);
  next.delete(keyOf(key));
  return next;
};

/** `known` without every channel of a workspace that is gone for the person. */
export const forgetWorkspaceIn = (
  known: LatestKnown,
  accountId: string,
  workspaceId: string,
): LatestKnown => {
  const prefix = workspacePrefixOf(accountId, workspaceId);
  return new Map([...known].filter(([key]) => !key.startsWith(prefix)));
};

/**
 * `known` with only the channels of `accountIds`: an account that signed
 * out or was removed has no channel to catch up. `known` itself when
 * nothing was noted for another account.
 */
export const keepAccountsIn = (
  known: LatestKnown,
  accountIds: ReadonlySet<string>,
): LatestKnown => {
  const kept = [...known].filter(([key]) => accountIds.has(accountOfKey(key)));
  return kept.length === known.size ? known : new Map(kept);
};
