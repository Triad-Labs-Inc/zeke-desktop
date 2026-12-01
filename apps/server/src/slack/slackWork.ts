import { Effect } from "effect";

/**
 * Where the events address hands the Slack events it stored: the live
 * queue on Cloudflare (`slackLiveQueue.ts`), consumed by this same Worker.
 * A queue message carries one `slack_inbox` row id, never text, or one
 * workspace id whose Slack people's messages wait for their match
 * (`slackAuthors.ts` in `@zeke/db`).
 *
 * Tests give their own, which keeps the ids for the test to hand the
 * consumer when it chooses.
 */
export interface SlackWork {
  /** Sends the rows to the queue. Never fails: a row not sent waits for the hourly sweep. */
  readonly enqueue: (rowIds: ReadonlyArray<string>) => Effect.Effect<void>;
  /**
   * Sends a pass of the authors' rewrite for each workspace. Never fails:
   * one not sent waits for the next change or the hourly sweep.
   */
  readonly enqueueAuthors: (workspaceIds: ReadonlyArray<string>) => Effect.Effect<void>;
}

/** For a server without the queue: nothing is sent, and nothing is consumed. */
export const noSlackWork: SlackWork = {
  enqueue: () => Effect.void,
  enqueueAuthors: () => Effect.void,
};
