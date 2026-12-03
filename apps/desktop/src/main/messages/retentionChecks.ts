import type { AccountWorkspaces, WorkspaceChannelsView } from "@zeke/shared";
import { retentionForever } from "@zeke/shared/messageRetention";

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

/** One workspace reached through one account, with what it keeps in words of its own. */
export interface RetentionCandidate {
  readonly accountId: string;
  readonly workspaceId: string;
  /** What it keeps, as far as the views say: compared, never read. */
  readonly signature: string;
}

/** The last check of each workspace, by `retentionKeyOf`. */
export type RetentionChecks = ReadonlyMap<
  string,
  { readonly at: number; readonly signature: string }
>;

/** A signature's own choice, without its channels. */
const ownOnly = (signature: string) => signature.slice(0, signature.indexOf(";"));

const retentionKeyOf = (accountId: string, workspaceId: string) => `${accountId} ${workspaceId}`;

/**
 * Every listed workspace, with a signature of what it keeps: its own
 * choice, and, for the workspace whose channels are on screen, what each
 * of them keeps.
 */
export const retentionCandidates = (
  accounts: ReadonlyArray<AccountWorkspaces>,
  channels: WorkspaceChannelsView | null,
): ReadonlyArray<RetentionCandidate> =>
  accounts.flatMap((account) =>
    account.workspaces.map((workspace) => {
      const own = workspace.messageRetention ?? retentionForever;
      const shown =
        channels !== null &&
        channels.accountId === account.accountId &&
        channels.workspaceId === workspace.id
          ? channels.channels
              .map((channel) => `${channel.id}:${channel.messageRetention?.keep ?? ""}`)
              .join(",")
          : "";
      return {
        accountId: account.accountId,
        workspaceId: workspace.id,
        signature: `${own};${shown}`,
      };
    }),
  );

/**
 * The candidates due a check at `nowMillis`, and the checks with them
 * counted as done. A candidate is due when it was never checked, its
 * signature changed, or {@link retentionCheckSpacingMillis} have passed.
 * A signature that only lost its channels (another workspace's channels
 * on screen now) keeps the time of the last check: the channels' rows are
 * in the cache already.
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
    const changed =
      last === undefined ||
      (last.signature !== candidate.signature &&
        !(
          candidate.signature.endsWith(";") &&
          ownOnly(candidate.signature) === ownOnly(last.signature)
        ));
    if (changed || nowMillis - last.at >= retentionCheckSpacingMillis) {
      due.push(candidate);
      next.set(key, { at: nowMillis, signature: candidate.signature });
    }
  }
  return { due, checks: next };
};
