import {
  continueSlackDmMerge,
  type Database,
  type FileObjects,
  listSlackDmMerges,
  listWorkspacesWithPendingDmPromotion,
  type PromotedSlackPeopleResult,
  promoteMatchedSlackPeople,
} from "@zeke/db";
import { Effect } from "effect";
import type { TimeoutError } from "effect/Cause";
import type { Rooms } from "../Rooms.ts";
import type { RoutingNotes } from "../RoutingNotes.ts";
import { tellDmUsersRefreshed } from "./slackDmDiscovery.ts";
import type { SlackDmPromotionTarget } from "./slackDmRules.ts";

/**
 * Post-match promotion of Slack-only DM participants
 * (`slackDmPromotion.ts` in `@zeke/db`), including merging a Slack DM into
 * the Zeke DM of the same people (`slackDmMerge.ts`), and what follows a
 * merge once its history copy stops: retiring and deleting the
 * Slack-created conversation, or dropping the merge.
 */

const maxPromotionPagesPerTrigger = 20;
const promotionRetrySeconds = 30;
const sweepMergesPerRun = 10;
/** Message batches per step of deleting a merged conversation, as an auto-sync Undo takes. */
const mergeDeletionBatches = 25;

/** Outcome of one queued Slack DM participant promotion pass. */
export type DmPromotionStepResult =
  | { readonly kind: "done" }
  | { readonly kind: "next"; readonly afterChannelId: string }
  | { readonly kind: "retry"; readonly seconds: number; readonly afterChannelId: string | null };

export interface SlackDmPromotionInput {
  readonly run: <A, E>(query: Effect.Effect<A, E, Database>) => Effect.Effect<A, E | TimeoutError>;
  readonly rooms: Rooms["Service"];
  readonly routingNotes: RoutingNotes["Service"];
  readonly readBoundary: (input: {
    readonly workspaceId: string;
    readonly linkId: string;
  }) => Effect.Effect<void>;
  readonly enqueueHistory: (copyIds: ReadonlyArray<string>) => Effect.Effect<void>;
  /** Deletes the bytes, then the rows, of files a merged conversation's deletion marked `removing`. */
  readonly removeFilesNow: (files: ReadonlyArray<FileObjects>) => Effect.Effect<void>;
  readonly enqueuePromotion: (
    targets: ReadonlyArray<SlackDmPromotionTarget>,
  ) => Effect.Effect<void>;
}

/**
 * One bounded pass of promotion starting after `afterChannelId`. Each page
 * is told and followed up at once (a later page that fails must not lose
 * it): who now sees a conversation or lost one, and each merge's boundary
 * read and history copy. `"next"` with the cursor when the page cap is
 * reached with more candidates left.
 */
export const runDmPromotionPass = (
  input: Omit<SlackDmPromotionInput, "removeFilesNow" | "enqueuePromotion"> & {
    readonly workspaceId: string;
    readonly afterChannelId?: string | null;
    readonly maxPages?: number;
    readonly pageSize?: number;
  },
): Effect.Effect<DmPromotionStepResult> =>
  Effect.suspend(() => {
    let afterChannelId: string | undefined = input.afterChannelId ?? undefined;
    return Effect.gen(function* () {
      const pageCap = input.maxPages ?? maxPromotionPagesPerTrigger;
      for (let page = 0; page < pageCap; page += 1) {
        const result: PromotedSlackPeopleResult = yield* input.run(
          promoteMatchedSlackPeople(input.workspaceId, {
            ...(afterChannelId === undefined ? {} : { afterChannelId }),
            ...(input.pageSize === undefined ? {} : { limit: input.pageSize }),
          }),
        );
        if (result.promotedConversations.length > 0 || result.merged.length > 0) {
          yield* tellDmUsersRefreshed({
            rooms: input.rooms,
            routingNotes: input.routingNotes,
            workspaceId: input.workspaceId,
            userIds: [
              ...result.revealedUserIds,
              ...result.merged.flatMap((entry) => entry.affectedUserIds),
            ],
            linksChanged: true,
          });
        }
        for (const { link } of result.merged) {
          if (link.needsBoundary) {
            yield* input.readBoundary({ workspaceId: input.workspaceId, linkId: link.linkId });
          }
        }
        const copyIds = result.merged.flatMap(({ link }) => [
          ...link.resumedCopyIds,
          ...(link.copyId === null ? [] : [link.copyId]),
        ]);
        if (copyIds.length > 0) {
          yield* input.enqueueHistory(copyIds);
        }
        if (result.nextChannelId === null) {
          return { kind: "done" } as const;
        }
        afterChannelId = result.nextChannelId;
      }
      return afterChannelId === undefined
        ? ({ kind: "done" } as const)
        : ({ kind: "next", afterChannelId } as const);
    }).pipe(
      Effect.catch(() =>
        Effect.logWarning("Promoting matched Slack DM participants failed; it will retry.").pipe(
          Effect.as({
            kind: "retry",
            seconds: promotionRetrySeconds,
            afterChannelId: afterChannelId ?? null,
          } as const),
        ),
      ),
    );
  });

/**
 * After a match change: one pass, and a queued continuation from the last
 * safe cursor when the page cap is reached or the pass failed.
 */
export const promoteDmPeopleAfterMatch = (
  input: Omit<SlackDmPromotionInput, "removeFilesNow"> & {
    readonly workspaceId: string;
    readonly maxPages?: number;
    readonly pageSize?: number;
  },
): Effect.Effect<void> =>
  runDmPromotionPass(input).pipe(
    Effect.flatMap((result) =>
      result.kind === "done"
        ? Effect.void
        : input.enqueuePromotion([
            { workspaceId: input.workspaceId, afterChannelId: result.afterChannelId },
          ]),
    ),
  );

/**
 * Paginates across all connected workspaces with pending DM participant
 * promotions (`afterWorkspaceId` keyset) and enqueues a recovery job for each,
 * so workspaces with persistent key collisions never starve later workspaces.
 */
export const sweepPendingDmPromotions = (input: {
  readonly run: SlackDmPromotionInput["run"];
  readonly enqueuePromotion: SlackDmPromotionInput["enqueuePromotion"];
  readonly onlyWorkspaceIds?: ReadonlyArray<string>;
  readonly pageSize?: number;
}): Effect.Effect<void> =>
  Effect.gen(function* () {
    const limit = Math.max(1, input.pageSize ?? 100);
    let afterWorkspaceId: string | undefined = undefined;
    while (true) {
      const workspaceIds: ReadonlyArray<string> = yield* input.run(
        listWorkspacesWithPendingDmPromotion({
          limit,
          ...(afterWorkspaceId === undefined ? {} : { afterWorkspaceId }),
          ...(input.onlyWorkspaceIds === undefined
            ? {}
            : { onlyWorkspaceIds: input.onlyWorkspaceIds }),
        }),
      );
      if (workspaceIds.length === 0) {
        break;
      }
      yield* input.enqueuePromotion(
        workspaceIds.map((workspaceId) => ({ workspaceId, afterChannelId: null })),
      );
      if (workspaceIds.length < limit) {
        break;
      }
      const last = workspaceIds[workspaceIds.length - 1];
      if (last === undefined || last === afterWorkspaceId) {
        break;
      }
      afterWorkspaceId = last;
    }
  }).pipe(
    Effect.catch(() =>
      Effect.logWarning("Sweeping pending Slack DM participant promotions failed."),
    ),
  );

/**
 * One step of each merge to act on (`continueSlackDmMerge`): its retired
 * members told, then its files' bytes deleted. With `copyId`, only the
 * merge waiting for that copy. Never fails: a merge that fails is left for
 * the next sweep, and the others go on.
 */
export const continueMergedDms = (
  input: Pick<SlackDmPromotionInput, "run" | "rooms" | "routingNotes" | "removeFilesNow">,
  filter: { readonly copyId?: string; readonly onlyWorkspaceIds?: ReadonlyArray<string> },
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const due = yield* input.run(listSlackDmMerges({ limit: sweepMergesPerRun, ...filter }));
    for (const target of due) {
      yield* Effect.gen(function* () {
        const step = yield* input.run(
          continueSlackDmMerge({ ...target, batches: mergeDeletionBatches }),
        );
        if (step.retiredUserIds.length > 0) {
          yield* tellDmUsersRefreshed({
            rooms: input.rooms,
            routingNotes: input.routingNotes,
            workspaceId: target.workspaceId,
            userIds: step.retiredUserIds,
            linksChanged: false,
          });
        }
        yield* input.removeFilesNow(step.files);
      }).pipe(
        Effect.catch(() =>
          Effect.logWarning(
            "A step of a merged Slack DM conversation failed; the next sweep goes on.",
          ),
        ),
      );
    }
  }).pipe(Effect.catch(() => Effect.logWarning("Listing merged Slack DM conversations failed.")));

export const makeSlackDmPromotion = (input: SlackDmPromotionInput) => ({
  promoteAfterMatch: (workspaceId: string) => promoteDmPeopleAfterMatch({ ...input, workspaceId }),
  takePromotionStep: (target: SlackDmPromotionTarget) =>
    runDmPromotionPass({
      ...input,
      workspaceId: target.workspaceId,
      afterChannelId: target.afterChannelId,
    }),
  sweepPromotions: (onlyWorkspaceIds?: ReadonlyArray<string>) =>
    sweepPendingDmPromotions({
      run: input.run,
      enqueuePromotion: input.enqueuePromotion,
      ...(onlyWorkspaceIds === undefined ? {} : { onlyWorkspaceIds }),
    }),
  sweepMerges: (onlyWorkspaceIds?: ReadonlyArray<string>) =>
    continueMergedDms(input, onlyWorkspaceIds === undefined ? {} : { onlyWorkspaceIds }),
  /** After a history copy's step ended: the merge waiting for that copy, if any, goes on now. */
  copyEnded: (copyId: string) => continueMergedDms(input, { copyId }),
});
