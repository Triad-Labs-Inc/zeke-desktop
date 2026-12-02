import type { ChannelKey } from "../channelKey.ts";
import { probeChannel } from "./sendQueue.ts";

/**
 * What `Messages` knows of sending in each workspace of each account, and
 * the rules of pausing it (see the top of `sendQueue.ts`):
 *
 * - A message that reached `maxUnexpectedAnswers` while another send in
 *   its workspace succeeded since its first counted one is the problem:
 *   sends work there, this one does not, so it is "Not sent", as any
 *   refused message ({@link limitReachedOutcome}).
 * - With no send succeeding there meanwhile, the send route is taken for
 *   broken while the rest of the server works: sending pauses in the
 *   workspace, every message keeps waiting, and the window shows one
 *   notice with Retry all.
 * - While paused, one message is tried at a time: a channel is chosen
 *   (`chooseNext`, or `choose` for the person's Try again), `flushAccount`
 *   may start only it (`mayFlush`), and its loop takes the one start
 *   (`takeStart`). Tries come after a pause that grows
 *   ({@link pausedProbePause}) with each try in a row (`nextProbePause`);
 *   a pause that ends some other way (Retry all, the queue emptied) keeps
 *   that count, which only a send that succeeds there resets
 *   (`noteSuccess`).
 *
 * The records are this run's only, in memory, and change only through the
 * operations here. `Messages` keeps one store, with the timers of the
 * tries beside it, and prunes it with the accounts (`forgetAccountsExcept`).
 */

/** The first pause, in milliseconds, before a paused workspace tries one message again. */
export const firstPausedProbePause = 30_000;

/** The longest pause, in milliseconds, between two tries of a paused workspace. */
export const longestPausedProbePause = 5 * 60_000;

/**
 * The pause before try number `probes` (at least 1) of a workspace whose
 * sending is paused: one message at a time, the pause doubling up to
 * {@link longestPausedProbePause}, so a broken send route is asked a few
 * times an hour, not once per message every minute.
 */
export const pausedProbePause = (probes: number) =>
  Math.min(firstPausedProbePause * 2 ** Math.max(0, probes - 1), longestPausedProbePause);

/**
 * What a message's answer the app does not expect means once it is the
 * message's `maxUnexpectedAnswers`-th that counted: `not-sent` when a send
 * in its workspace succeeded since its first one (`successesNow`, the
 * workspace's count of sends that succeeded, past `successesAtFirst`, the
 * count then), else `pause`.
 */
export const limitReachedOutcome = (
  successesNow: number,
  successesAtFirst: number,
): "not-sent" | "pause" => (successesNow > successesAtFirst ? "not-sent" : "pause");

/** Sending in one workspace of one account. */
interface WorkspaceSending {
  /** How many sends there succeeded this run. */
  successes: number;
  /** Whether sending is paused there. */
  paused: boolean;
  /** The tries in a row while paused, for the pause; 0 again only after a send succeeds. */
  probes: number;
  /** The next turn of the channels a try takes (`probeChannel`). */
  turn: number;
  /** The channel whose next message may go while paused (a try), until it starts. */
  chosen: string | undefined;
}

/** The records of sending, by account, then by workspace. */
export const makeSendPauses = () => {
  const byAccount = new Map<string, Map<string, WorkspaceSending>>();

  const find = (accountId: string, workspaceId: string) =>
    byAccount.get(accountId)?.get(workspaceId);

  /** The record of `workspaceId` of `accountId`, made when there is none. */
  const recordOf = (accountId: string, workspaceId: string): WorkspaceSending => {
    let workspaces = byAccount.get(accountId);
    if (workspaces === undefined) {
      workspaces = new Map();
      byAccount.set(accountId, workspaces);
    }
    let sending = workspaces.get(workspaceId);
    if (sending === undefined) {
      sending = { successes: 0, paused: false, probes: 0, turn: 0, chosen: undefined };
      workspaces.set(workspaceId, sending);
    }
    return sending;
  };

  return {
    /** Whether sending is paused in `workspaceId` of `accountId`. */
    isPaused: (accountId: string, workspaceId: string) =>
      find(accountId, workspaceId)?.paused ?? false,

    /** Every paused workspace, as pairs of account and workspace. */
    pausedAll: (): ReadonlyArray<readonly [string, string]> =>
      [...byAccount].flatMap(([accountId, workspaces]) =>
        [...workspaces]
          .filter(([, sending]) => sending.paused)
          .map(([workspaceId]) => [accountId, workspaceId] as const),
      ),

    /** The workspaces of `accountId` where sending is paused. */
    pausedIn: (accountId: string): ReadonlyArray<string> =>
      [...(byAccount.get(accountId) ?? new Map<string, WorkspaceSending>())]
        .filter(([, sending]) => sending.paused)
        .map(([workspaceId]) => workspaceId),

    /** Pauses sending in the workspace; says whether it was not paused before. */
    pause: (accountId: string, workspaceId: string) => {
      const sending = recordOf(accountId, workspaceId);
      if (sending.paused) {
        return false;
      }
      sending.paused = true;
      return true;
    },

    /**
     * Ends the pause of the workspace, if any, and says whether it was
     * paused. The tries' count is kept: only `noteSuccess` resets it.
     */
    end: (accountId: string, workspaceId: string) => {
      const sending = find(accountId, workspaceId);
      if (sending === undefined || !sending.paused) {
        return false;
      }
      sending.paused = false;
      sending.chosen = undefined;
      return true;
    },

    /** A send there succeeded: it counts, and the tries' count starts again. */
    noteSuccess: (accountId: string, workspaceId: string) => {
      const sending = recordOf(accountId, workspaceId);
      sending.successes += 1;
      sending.probes = 0;
    },

    /**
     * A message there got an answer the app does not expect that counted:
     * the workspace's sends that had succeeded at the message's first one,
     * `atFirst` when an earlier one counted already, else now.
     */
    noteUnexpected: (accountId: string, workspaceId: string, atFirst: number | undefined) =>
      atFirst ?? recordOf(accountId, workspaceId).successes,

    /** {@link limitReachedOutcome} for a message whose first counted answer saw `atFirst`. */
    limitReached: (accountId: string, workspaceId: string, atFirst: number) =>
      limitReachedOutcome(recordOf(accountId, workspaceId).successes, atFirst),

    /** The pause before the workspace's next try, which counts as one more in a row. */
    nextProbePause: (accountId: string, workspaceId: string) => {
      const sending = recordOf(accountId, workspaceId);
      sending.probes += 1;
      return pausedProbePause(sending.probes);
    },

    /**
     * Chooses the channel of the paused workspace's next try among
     * `waiting`, a different one each time (`probeChannel`); `undefined`
     * when not paused or none waits.
     */
    chooseNext: (
      accountId: string,
      workspaceId: string,
      waiting: ReadonlyArray<ChannelKey>,
    ): ChannelKey | undefined => {
      const sending = find(accountId, workspaceId);
      if (sending === undefined || !sending.paused) {
        return undefined;
      }
      const key = probeChannel(waiting, sending.turn);
      if (key !== undefined) {
        sending.turn += 1;
        sending.chosen = key.channelId;
      }
      return key;
    },

    /** Chooses `channelId` for the paused workspace's next try (the person's Try again). */
    choose: (accountId: string, workspaceId: string, channelId: string) => {
      const sending = find(accountId, workspaceId);
      if (sending !== undefined && sending.paused) {
        sending.chosen = channelId;
      }
    },

    /** Forgets the chosen channel, whose try did not start. */
    clearChoice: (accountId: string, workspaceId: string) => {
      const sending = find(accountId, workspaceId);
      if (sending !== undefined) {
        sending.chosen = undefined;
      }
    },

    /** Whether `flushAccount` may start a channel: anywhere not paused, and a paused workspace's chosen one. */
    mayFlush: (accountId: string, workspaceId: string, channelId: string) => {
      const sending = find(accountId, workspaceId);
      return sending === undefined || !sending.paused || sending.chosen === channelId;
    },

    /**
     * Takes the start of a channel's loop: always where sending is not
     * paused; in a paused workspace only for its chosen channel, once (the
     * choice is used up).
     */
    takeStart: (accountId: string, workspaceId: string, channelId: string) => {
      const sending = find(accountId, workspaceId);
      if (sending === undefined || !sending.paused) {
        return true;
      }
      if (sending.chosen !== channelId) {
        return false;
      }
      sending.chosen = undefined;
      return true;
    },

    /**
     * Forgets every account but `kept`, with its pauses; returns the
     * paused workspaces forgotten, whose timers the caller stops.
     */
    forgetAccountsExcept: (kept: ReadonlySet<string>): ReadonlyArray<readonly [string, string]> => {
      const forgotten: Array<readonly [string, string]> = [];
      for (const [accountId, workspaces] of byAccount) {
        if (kept.has(accountId)) {
          continue;
        }
        for (const [workspaceId, sending] of workspaces) {
          if (sending.paused) {
            forgotten.push([accountId, workspaceId]);
          }
        }
        byAccount.delete(accountId);
      }
      return forgotten;
    },
  };
};
