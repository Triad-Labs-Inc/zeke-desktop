import type { SlackReadMarkKey } from "@zeke/db";
import { Effect } from "effect";
import type { SlackDmPromotionTarget, SlackDmRemovalTarget } from "./slackDmRules.ts";

/**
 * Where the Slack bridge hands its background work: the live queue on
 * Cloudflare (`slackLiveQueue.ts`) for stored events, the jobs Zeke's
 * writes leave for Slack (`slackOutbound.ts`) and the rewrite of Slack
 * people's messages whose match changed (`slackAuthors.ts` in
 * `@zeke/db`) and the read marks for Slack (`slackReadMarks.ts`), and
 * the history queue (`slackHistoryQueue.ts`) for the steps of history
 * copies and of the file copy, all consumed by this same Worker. A queue
 * message carries one id (a `slack_inbox` row, a `slack_outbound` job, a
 * workspace whose authors wait, a person in a channel to mark read, a
 * `slack_history_copies` row, a message whose Slack files wait, a post
 * whose uploads wait, an import of Slack's emoji), never
 * text.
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
  /**
   * Sends jobs to Slack to the live queue. Never fails: a job not sent
   * waits for the hourly sweep.
   */
  readonly enqueueOutbound: (jobIds: ReadonlyArray<string>) => Effect.Effect<void>;
  /**
   * Sends read marks for Slack, one person in one channel each, to the
   * live queue. Never fails: a mark not sent waits for the person's next
   * read, or the hourly sweep when one was promised.
   */
  readonly enqueueReadMarks: (keys: ReadonlyArray<SlackReadMarkKey>) => Effect.Effect<void>;
  /** Sends history copies' next steps to the history queue. Never fails, as {@link enqueue}. */
  readonly enqueueHistory: (copyIds: ReadonlyArray<string>) => Effect.Effect<void>;
  /**
   * Sends the file copy's steps for messages from Slack with files to copy
   * (`slackFiles.ts`) to the history queue. Never fails, as {@link enqueue}.
   */
  readonly enqueueSlackFiles: (messageIds: ReadonlyArray<string>) => Effect.Effect<void>;
  /**
   * Sends the next upload of posts of files to Slack (`slackOutbound.ts`)
   * to the history queue. Never fails: one not sent waits for the live
   * queue to hand it over again.
   */
  readonly enqueueSlackUploads: (jobIds: ReadonlyArray<string>) => Effect.Effect<void>;
  /**
   * Sends the next step of imports of Slack's custom emoji
   * (`slackEmojiImport.ts`) to the history queue. Never fails: one not sent
   * waits for the hourly sweep.
   */
  readonly enqueueEmojiImport: (importIds: ReadonlyArray<string>) => Effect.Effect<void>;
  /**
   * Sends the next step of batched Slack DM copy removals
   * (`slackDmRemoval.ts`) to the history queue. Never fails: one not sent
   * waits for the hourly sweep.
   */
  readonly enqueueDmRemoval: (targets: ReadonlyArray<SlackDmRemovalTarget>) => Effect.Effect<void>;
  /**
   * Continues Slack DM participant promotion (`slackDmDiscovery.ts`) from a
   * channel cursor when a match affects more than one trigger's page budget.
   */
  readonly enqueueDmPromotion: (
    targets: ReadonlyArray<SlackDmPromotionTarget>,
  ) => Effect.Effect<void>;
}

/** For a server without the queues: nothing is sent, and nothing is consumed. */
export const noSlackWork: SlackWork = {
  enqueue: () => Effect.void,
  enqueueAuthors: () => Effect.void,
  enqueueOutbound: () => Effect.void,
  enqueueReadMarks: () => Effect.void,
  enqueueHistory: () => Effect.void,
  enqueueSlackFiles: () => Effect.void,
  enqueueSlackUploads: () => Effect.void,
  enqueueEmojiImport: () => Effect.void,
  enqueueDmRemoval: () => Effect.void,
  enqueueDmPromotion: () => Effect.void,
};
