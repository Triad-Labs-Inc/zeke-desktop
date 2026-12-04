import {
  continueSlackDmRemoval,
  type Database,
  type FileObjects,
  listSlackDmRemovals,
} from "@zeke/db";
import { Effect } from "effect";
import type { TimeoutError } from "effect/Cause";
import type { Rooms } from "../Rooms.ts";
import type { RoutingNotes } from "../RoutingNotes.ts";
import { tellDmUsersRefreshed } from "./slackDmDiscovery.ts";
import type { SlackDmRemovalTarget } from "./slackDmRules.ts";

/**
 * Batched Slack DM copy removal step runner for the history queue and
 * hourly sweep (`slackDmRemoval.ts` in `@zeke/db`).
 *
 * Each step removes up to a few batches of Slack-origin messages/files,
 * deletes R2 bytes before rows via `removeFilesNow`, emits `MessagesChanged`
 * for tombstoned copies on surviving conversations so desktop caches catch
 * up, and emits `NotesRefreshed` + `SlackChanged` when empty conversations
 * are removed or removal finishes.
 */

const batchesPerStep = 3;
const sweepRemovalsPerRun = 10;
const retryAfterErrorSeconds = 30;
/** Slightly past `forgetFiles`'s 1-minute grace for recently created sent files. */
const retryAfterFilesWaitingSeconds = 65;

export type DmRemovalStepResult =
  | { readonly kind: "done" }
  | { readonly kind: "next" }
  | { readonly kind: "retry"; readonly seconds: number };

export interface SlackDmRemovalInput {
  readonly run: <A, E>(query: Effect.Effect<A, E, Database>) => Effect.Effect<A, E | TimeoutError>;
  readonly removeFilesNow: (files: ReadonlyArray<FileObjects>) => Effect.Effect<void>;
  readonly enqueueRemoval: (targets: ReadonlyArray<SlackDmRemovalTarget>) => Effect.Effect<void>;
  readonly rooms: Rooms["Service"];
  readonly routingNotes: RoutingNotes["Service"];
}

export const makeSlackDmRemoval = (input: SlackDmRemovalInput) => {
  const step = (target: SlackDmRemovalTarget): Effect.Effect<DmRemovalStepResult> =>
    Effect.gen(function* () {
      const result = yield* input
        .run(
          continueSlackDmRemoval({
            workspaceId: target.workspaceId,
            userId: target.userId,
            batches: batchesPerStep,
          }),
        )
        .pipe(
          Effect.catch(() =>
            Effect.logWarning("A Slack DM copy removal step failed; it will be retried.").pipe(
              Effect.as(null),
            ),
          ),
        );
      if (result === null) {
        return { kind: "retry", seconds: retryAfterErrorSeconds } as const;
      }

      if (result.files.length > 0) {
        yield* input.removeFilesNow(result.files);
      }

      // Notify connected apps so desktop caches drop tombstoned copies on surviving DMs.
      for (const changed of result.changedChannels) {
        yield* input.rooms.tell(target.workspaceId, {
          kind: "MessagesChanged",
          channelId: changed.channelId,
          change: changed.change,
          isPublic: false,
          mentioned: null,
          mentionsRemoved: changed.mentionsRemoved,
          countsChanged: changed.countsChanged,
          deletedSequence: changed.countedSequence,
          reactionOnly: false,
          copied: false,
          reacted: null,
        });
      }

      if (result.removedChannelIds.length > 0 || result.done) {
        yield* tellDmUsersRefreshed({
          rooms: input.rooms,
          routingNotes: input.routingNotes,
          workspaceId: target.workspaceId,
          userIds: result.affectedUserIds,
          linksChanged: true,
        });
      }

      if (result.done) {
        return { kind: "done" } as const;
      }
      if (result.filesWaiting) {
        return { kind: "retry", seconds: retryAfterFilesWaitingSeconds } as const;
      }
      return { kind: "next" } as const;
    });

  const sweep = (onlyWorkspaceIds?: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const pending = yield* input
        .run(
          listSlackDmRemovals({
            limit: sweepRemovalsPerRun,
            ...(onlyWorkspaceIds === undefined ? {} : { onlyWorkspaceIds }),
          }),
        )
        .pipe(
          Effect.catch(() =>
            Effect.logWarning("Listing pending Slack DM copy removals failed.").pipe(Effect.as([])),
          ),
        );
      if (pending.length > 0) {
        yield* input.enqueueRemoval(pending);
      }
    });

  return { step, sweep };
};
