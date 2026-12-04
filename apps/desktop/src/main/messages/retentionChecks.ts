import type { AccountWorkspaces, WorkspaceChannelsView } from "@zeke/shared";
import {
  effectiveRetention,
  type RetentionChoice,
  retentionForever,
} from "@zeke/shared/messageRetention";

/**
 * When `Messages` asks the cache to drop the runs that hold messages past
 * "Keep messages" (`Cache.dropRunsPastRetention`, whose rules are
 * `cache/retentionRuns.ts`), as pure functions.
 *
 * A workspace is checked when what it keeps is first known or changes
 * (its own choice, or a choice of one of its channels on screen), and
 * again once {@link retentionCheckSpacingMillis} have passed, since
 * messages age by themselves; the triggers are `Workspaces`' and
 * `Channels`' changes, which come at least with every focus of the window.
 * A workspace that keeps everything, with no channel on screen that says
 * otherwise, is still checked: a channel off screen may keep less, and its
 * row in the cache says so. Each check is a few indexed statements per
 * channel with a cached run.
 */

/** How long after a check a workspace whose choices did not change is checked again. */
export const retentionCheckSpacingMillis = 15 * 60 * 1000;

/** What each channel on screen keeps, in the list's order: `null` when it says nothing. */
export interface ShownRetention {
  readonly channelId: string;
  readonly keep: RetentionChoice | null;
}

/**
 * What a workspace keeps, as far as the views say: its own choice, and,
 * while its channels are on screen, what each of them keeps (`null` while
 * they are not).
 */
export interface RetentionSnapshot {
  readonly own: RetentionChoice;
  readonly shown: ReadonlyArray<ShownRetention> | null;
}

/** One workspace reached through one account, with what it keeps. */
export interface RetentionCandidate {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly snapshot: RetentionSnapshot;
}

/** The last check of each workspace, by `retentionKeyOf`. */
export type RetentionChecks = ReadonlyMap<
  string,
  { readonly at: number; readonly snapshot: RetentionSnapshot }
>;

const retentionKeyOf = (accountId: string, workspaceId: string) => `${accountId} ${workspaceId}`;

const sameShown = (
  a: ReadonlyArray<ShownRetention> | null,
  b: ReadonlyArray<ShownRetention> | null,
) =>
  a === null || b === null
    ? a === b
    : a.length === b.length &&
      a.every(
        (channel, index) =>
          channel.channelId === b[index]?.channelId && channel.keep === b[index]?.keep,
      );

const sameSnapshot = (a: RetentionSnapshot, b: RetentionSnapshot) =>
  a.own === b.own && sameShown(a.shown, b.shown);

/**
 * Every listed workspace, with what it keeps: its own choice, and, for the
 * workspace whose channels are on screen, what each of them keeps.
 */
export const retentionCandidates = (
  accounts: ReadonlyArray<AccountWorkspaces>,
  channels: WorkspaceChannelsView | null,
): ReadonlyArray<RetentionCandidate> =>
  accounts.flatMap((account) =>
    account.workspaces.map((workspace) => {
      const own = workspace.messageRetention ?? retentionForever;
      const onScreen =
        channels !== null &&
        channels.accountId === account.accountId &&
        channels.workspaceId === workspace.id;
      return {
        accountId: account.accountId,
        workspaceId: workspace.id,
        snapshot: {
          own,
          // What each keeps now, from the workspace's current choice: the
          // channel's `keep` is as old as its channel list.
          shown: onScreen
            ? channels.channels.map((channel) => ({
                channelId: channel.id,
                keep:
                  channel.messageRetention === undefined
                    ? null
                    : effectiveRetention(channel.messageRetention.own, own),
              }))
            : null,
        },
      };
    }),
  );

/**
 * The candidates due a check at `nowMillis`, and the checks with them
 * counted as done. A candidate is due when it was never checked, what it
 * keeps changed, or {@link retentionCheckSpacingMillis} have passed. One
 * that only lost its channels (another workspace's channels on screen
 * now), its own choice the same, keeps the time of the last check: the
 * channels' rows are in the cache already.
 */
export const dueRetentionChecks = (
  checks: RetentionChecks,
  candidates: ReadonlyArray<RetentionCandidate>,
  nowMillis: number,
): { readonly due: ReadonlyArray<RetentionCandidate>; readonly checks: RetentionChecks } => {
  const next = new Map(checks);
  const due: Array<RetentionCandidate> = [];
  for (const candidate of candidates) {
    const key = retentionKeyOf(candidate.accountId, candidate.workspaceId);
    const last = checks.get(key);
    const { snapshot } = candidate;
    const onlyLostChannels =
      last !== undefined && snapshot.shown === null && snapshot.own === last.snapshot.own;
    const changed =
      last === undefined || (!sameSnapshot(last.snapshot, snapshot) && !onlyLostChannels);
    if (changed || nowMillis - last.at >= retentionCheckSpacingMillis) {
      due.push(candidate);
      next.set(key, { at: nowMillis, snapshot });
    }
  }
  return { due, checks: next };
};
