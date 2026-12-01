import { Effect } from "effect";

/**
 * Where the Slack bridge hands its background work: the live queue on
 * Cloudflare (`slackLiveQueue.ts`) for stored events and the rewrite of
 * Slack people's messages whose match changed (`slackAuthors.ts` in
 * `@zeke/db`), and the history queue (`slackHistoryQueue.ts`) for the steps
 * of history copies, all consumed by this same Worker. A queue message
 * carries one id (a `slack_inbox` row, a workspace whose authors wait, a
 * `slack_history_copies` row), never text.
 *
 * Tests give their own, which keeps the ids for the test to hand the
 * consumers when it chooses.
 */
export interface SlackWork {
  /** Sends the rows to the live queue. Never fails: a row not sent waits for the hourly sweep. */
  readonly enqueue: (rowIds: ReadonlyArray<string>) => Effect.Effect<void>;
  /**
   * Sends a pass of the authors' rewrite for each workspace. Never fails:
   * one not sent waits for the next change or the hourly sweep.
   */
  readonly enqueueAuthors: (workspaceIds: ReadonlyArray<string>) => Effect.Effect<void>;
  /** Sends history copies' next steps to the history queue. Never fails, as {@link enqueue}. */
  readonly enqueueHistory: (copyIds: ReadonlyArray<string>) => Effect.Effect<void>;
}

/** For a server without the queues: nothing is sent, and nothing is consumed. */
export const noSlackWork: SlackWork = {
  enqueue: () => Effect.void,
  enqueueAuthors: () => Effect.void,
  enqueueHistory: () => Effect.void,
};
