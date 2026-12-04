import {
  type Database,
  listSlackAuthorsDue,
  listStuckSlackInboxRows,
  listStuckSlackJobs,
  pruneSlackInbox,
  pruneSlackJobs,
  rewriteSlackAuthors,
  storeSlackEvent,
} from "@zeke/db";
import { Effect } from "effect";
import type { TimeoutError } from "effect/Cause";
import { Rooms } from "../Rooms.ts";
import { tellAuthorsChanged } from "../tellRooms.ts";
import { databaseFailures } from "../Workspaces.ts";
import type { InboxResult } from "./slackInbound.ts";
import type { SlackWork } from "./slackWork.ts";

/**
 * The Slack service's inbox and the authors' rewrite: storing a signed
 * event and handing it to the live queue, the consumer of that queue
 * (`slackInbound.ts`), the hourly sweep of the inbox, and one pass of the
 * rewrite of Slack people's messages (`slackAuthors.ts` in `@zeke/db`).
 * `Slack.ts` spreads these into its service, as it does the readers.
 * Logs are fixed sentences: never an id.
 */

/** The most waiting events one hourly sweep sends the queue again. */
const inboxSweepRows = 500;

/** The most events done with one hourly sweep deletes. */
const inboxPruneRows = 5000;

/** The most workspaces whose rewrite of authors one hourly sweep sends again. */
const authorsSweepWorkspaces = 100;

/** The most messages and reactions one pass of the authors' rewrite changes. */
const authorsPassRows = 2000;

export interface SlackInboxDeps {
  readonly run: <A, E>(query: Effect.Effect<A, E, Database>) => Effect.Effect<A, E | TimeoutError>;
  readonly work: SlackWork;
  readonly rooms: Rooms["Service"];
  /** The live queue's consumer (`makeSlackInbound`'s `take`). */
  readonly take: (rowIds: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<InboxResult>>;
  /** The most rows one pass of the authors' rewrite changes (tests make it small). */
  readonly authorsPassRows?: number | undefined;
  /** The workspaces the sweep acts on; every one when left out (tests name their own). */
  readonly sweepOnly?: ReadonlyArray<string> | undefined;
}

export const makeSlackInbox = (deps: SlackInboxDeps) => {
  const { run, work, rooms } = deps;
  const only = deps.sweepOnly === undefined ? {} : { onlyWorkspaceIds: deps.sweepOnly };

  return {
    /**
     * A signed `message`, `reaction_added` or `reaction_removed` event of
     * Slack channel `slackChannelId`: stored only when that channel has an
     * active link (a second delivery adds nothing, nor does the same
     * message or reaction under another `event_id`: `dedupeKey`) and
     * handed to the live queue. Answers `"stored"` when enqueued,
     * `"duplicate"` when already stored and settled, `"unlinked"` when no
     * active link exists, and `"failed"` only when the database failed.
     */
    receiveEvent: (input: {
      readonly teamId: string;
      readonly slackChannelId: string;
      readonly dedupeKey: string | null;
      readonly eventId: string;
      readonly eventType: string;
      readonly eventTime: number;
      readonly payload: unknown;
    }): Effect.Effect<"stored" | "duplicate" | "unlinked" | "failed"> =>
      run(storeSlackEvent(input)).pipe(
        Effect.flatMap((result) =>
          result.kind === "stored"
            ? work.enqueue([result.id]).pipe(Effect.as("stored" as const))
            : Effect.succeed(result.kind),
        ),
        Effect.catchTags({
          DatabaseError: () =>
            Effect.logWarning("A Slack event could not be stored.").pipe(
              Effect.as("failed" as const),
            ),
          TimeoutError: () =>
            Effect.logWarning("A Slack event could not be stored in time.").pipe(
              Effect.as("failed" as const),
            ),
        }),
      ),

    takeEvents: deps.take,

    /**
     * The hourly sweep of the inbox: sends the queue the rows that have
     * not moved for a while, at most {@link inboxSweepRows}, deletes the
     * rows done with three days ago, at most {@link inboxPruneRows}, and
     * sends any rewrite of authors a lost queue message left waiting.
     */
    sweepInbox: Effect.gen(function* () {
      const stuck = yield* run(listStuckSlackInboxRows({ limit: inboxSweepRows, ...only }));
      if (stuck.length > 0) {
        yield* work.enqueue(stuck);
        yield* Effect.logInfo(`The Slack sweep sent ${stuck.length} waiting events again.`);
      }
      const pruned = yield* run(pruneSlackInbox({ limit: inboxPruneRows, ...only }));
      if (pruned > 0) {
        yield* Effect.logInfo(`The Slack sweep removed ${pruned} events done with.`);
      }
      const authorsDue = yield* run(
        listSlackAuthorsDue({ limit: authorsSweepWorkspaces, ...only }),
      );
      yield* work.enqueueAuthors(authorsDue);
      const stuckJobs = yield* run(listStuckSlackJobs({ limit: inboxSweepRows, ...only }));
      if (stuckJobs.length > 0) {
        yield* work.enqueueOutbound(stuckJobs);
        yield* Effect.logInfo(
          `The Slack sweep sent ${stuckJobs.length} waiting jobs to Slack again.`,
        );
      }
      const prunedJobs = yield* run(pruneSlackJobs({ limit: inboxPruneRows, ...only }));
      if (prunedJobs > 0) {
        yield* Effect.logInfo(`The Slack sweep removed ${prunedJobs} jobs to Slack done with.`);
      }
    }).pipe(Effect.catchTags(databaseFailures), Effect.ignore),

    /**
     * One pass of the authors' rewrite for the workspace, each channel it
     * changed told, and the next pass sent while more waits.
     */
    rewriteAuthors: (workspaceId: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        const pass = yield* run(
          rewriteSlackAuthors(workspaceId, { maxRows: deps.authorsPassRows ?? authorsPassRows }),
        );
        yield* Effect.forEach(
          pass.channels,
          (place) =>
            tellAuthorsChanged(place, place.change).pipe(Effect.provideService(Rooms, rooms)),
          { discard: true },
        );
        if (pass.more) {
          yield* work.enqueueAuthors([workspaceId]);
        }
      }).pipe(
        Effect.catchTags({
          DatabaseError: (error) =>
            Effect.logWarning(
              `A rewrite of Slack authors stopped: ${error.reason} failed; the sweep sends it again.`,
            ),
          TimeoutError: () =>
            Effect.logWarning(
              "A rewrite of Slack authors stopped: timed out; the sweep sends it again.",
            ),
        }),
        // Any other failure stops this pass alone, as a fixed sentence.
        Effect.catchDefect(() =>
          Effect.logError("A rewrite of Slack authors failed; the sweep sends it again."),
        ),
      ),
  };
};
