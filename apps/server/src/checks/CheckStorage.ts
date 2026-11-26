import * as Cloudflare from "@alchemy.run/cloudflare";

/**
 * THROWAWAY first-days check, not product code. Delete it once real uploads
 * and queues exist.
 *
 * It answers one question: do an R2 bucket and a Queue deploy and bind to the
 * Worker the way Alchemy documents? Under `alchemy dev` both run locally.
 */

/** `forceDestroy` empties the bucket on destroy, so tearing the check down cannot get stuck. */
export const CheckBucket = Cloudflare.R2.Bucket("CheckBucket", { forceDestroy: true });

export const CheckQueue = Cloudflare.Queues.Queue("CheckQueue");

/** What `/check/queue` sends and the consumer writes to the bucket. */
export interface CheckQueueMessage {
  readonly id: string;
  readonly note: string;
  readonly sentAt: number;
}

/** Where the queue consumer stores a message it received. */
export const queueResultKey = (id: string) => `queue/${id}`;
