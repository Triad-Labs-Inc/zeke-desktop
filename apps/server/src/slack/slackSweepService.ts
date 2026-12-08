import {
  listDueSlackChannelsReads,
  listDueSlackPeopleReads,
  listSlackBotTargetsDue,
  listSlackLinksToRead,
  listStuckSlackFiles,
  listStuckSlackHistoryCopies,
  releaseSlackBotsOfDisconnected,
  type SlackBotTarget,
  type SlackLinkToRead,
  sweepSlackConnectAttempts,
} from "@zeke/db";
import { Duration, Effect } from "effect";
import { databaseFailures } from "../Workspaces.ts";
import type { PeopleReader } from "./peopleRead.ts";
import { mergeChanges, type SlackAutoSync } from "./slackAutoSync.ts";
import type { ChannelsReader } from "./slackChannelsRead.ts";
import type { SlackLinkBoundary } from "./slackLinkBoundary.ts";
import type { RunDatabase, SlackChange, SlackSetUp } from "./slackTypes.ts";
import type { SlackWork } from "./slackWork.ts";

/**
 * Hourly sweeps for the Slack bridge:
 * - `sweep`: expired connect attempts, disconnected bots, queued revocations,
 *   due people/channel reads, auto-sync, link boundaries, bot membership, and
 *   DM discovery/promotion sweeps.
 * - `sweepHistory`: stuck history copies, stuck file copies, file-only message
 *   pickup, emoji imports, and DM copy removals.
 */

/** How long the sweep reads each workspace's people, and how many workspaces a run takes. */
const sweepReadBudget = Duration.seconds(30);
const sweepReadsPerRun = 10;

/**
 * How many links with no boundary yet one sweep reads, oldest first: one
 * `conversations.history` call each (more only when a token fails).
 */
const sweepLinksPerRun = 20;

/** How many linked channels one hourly sweep puts the bot in. */
const sweepBotTargetsPerRun = 20;

/** The most history copies one hourly sweep sends the history queue again. */
const historySweepCopies = 50;

/** The most messages whose Slack files one hourly sweep sends the file copy again. */
const filesSweepMessages = 100;

export interface SlackSweepServiceDeps {
  readonly run: RunDatabase;
  readonly setUp: SlackSetUp | undefined;
  readonly withBot: boolean;
  readonly botChangesLinks: boolean;
  readonly work: SlackWork;
  readonly sweepOnly?: ReadonlyArray<string> | undefined;
  readonly revokeQueued: () => Effect.Effect<void>;
  readonly peopleReader: PeopleReader;
  readonly channelsReader: ChannelsReader;
  readonly authorsSoon: (workspaceId: string) => Effect.Effect<void>;
  readonly autoSync: Pick<SlackAutoSync, "sweep">;
  readonly linkBoundary: Pick<SlackLinkBoundary, "readBoundary" | "ensureBotIn">;
  readonly historyPickUp: (sweepOnly?: ReadonlyArray<string>) => Effect.Effect<void>;
  readonly sweepEmojiImports: (sweepOnly?: ReadonlyArray<string>) => Effect.Effect<void>;
  readonly sweepDmDiscovery: (sweepOnly?: ReadonlyArray<string>) => Effect.Effect<void>;
  readonly sweepDmPromotions: (sweepOnly?: ReadonlyArray<string>) => Effect.Effect<void>;
  readonly sweepDmMerges: (sweepOnly?: ReadonlyArray<string>) => Effect.Effect<void>;
  readonly sweepDmRemoval: (sweepOnly?: ReadonlyArray<string>) => Effect.Effect<void>;
}

export const makeSlackSweepService = (deps: SlackSweepServiceDeps) => {
  const {
    run,
    setUp,
    withBot,
    botChangesLinks,
    work,
    sweepOnly,
    revokeQueued,
    peopleReader,
    channelsReader,
    authorsSoon,
    autoSync,
    linkBoundary,
    historyPickUp,
    sweepEmojiImports,
    sweepDmDiscovery,
    sweepDmPromotions,
    sweepDmMerges,
    sweepDmRemoval,
  } = deps;

  /** Sends the history queue the copies that have not moved for a while. */
  const sweepCopies = run(
    listStuckSlackHistoryCopies({
      limit: historySweepCopies,
      ...(sweepOnly === undefined ? {} : { onlyWorkspaceIds: sweepOnly }),
    }),
  ).pipe(
    Effect.flatMap((stuck) =>
      stuck.length === 0
        ? Effect.void
        : work
            .enqueueHistory(stuck)
            .pipe(
              Effect.andThen(
                Effect.logInfo(`The Slack sweep sent ${stuck.length} history copies again.`),
              ),
            ),
    ),
    Effect.catchTags(databaseFailures),
    Effect.ignore,
  );

  const sweepHistory = Effect.gen(function* () {
    yield* sweepCopies;
    yield* run(
      listStuckSlackFiles({
        limit: filesSweepMessages,
        ...(sweepOnly === undefined ? {} : { onlyWorkspaceIds: sweepOnly }),
      }),
    ).pipe(
      Effect.flatMap((stuck) =>
        stuck.length === 0
          ? Effect.void
          : work
              .enqueueSlackFiles(stuck)
              .pipe(
                Effect.andThen(
                  Effect.logInfo(`The Slack sweep sent ${stuck.length} messages' files again.`),
                ),
              ),
      ),
      Effect.catchTags(databaseFailures),
      Effect.ignore,
    );
    if (setUp !== undefined) {
      yield* historyPickUp(sweepOnly);
    }
    yield* sweepEmojiImports(sweepOnly);
    yield* sweepDmRemoval(sweepOnly);
  });

  const sweep: Effect.Effect<ReadonlyArray<SlackChange>> = Effect.gen(function* () {
    yield* run(
      sweepSlackConnectAttempts(sweepOnly === undefined ? {} : { onlyWorkspaceIds: sweepOnly }),
    ).pipe(
      Effect.tap(({ deleted }) =>
        deleted === 0
          ? Effect.void
          : Effect.logInfo(`The Slack sweep removed ${deleted} expired attempts.`),
      ),
      Effect.catchTags(databaseFailures),
      Effect.ignore,
    );
    // A bot a Worker from before the bot left ready on a disconnected
    // workspace (a rollback) is queued, then revoked with the rest.
    yield* run(
      releaseSlackBotsOfDisconnected(
        sweepOnly === undefined ? {} : { onlyWorkspaceIds: sweepOnly },
      ),
    ).pipe(
      Effect.tap((queued) =>
        queued.length === 0
          ? Effect.void
          : Effect.logInfo(
              `The Slack sweep queued ${queued.length} bot tokens of disconnected workspaces.`,
            ),
      ),
      Effect.catchTags(databaseFailures),
      Effect.ignore,
    );
    // The attempts' failure never skips the queue: it holds what earlier
    // paths queued as well.
    yield* revokeQueued();
    if (setUp === undefined) {
      return [];
    }
    const due = yield* run(
      listDueSlackPeopleReads(
        sweepOnly === undefined
          ? { limit: sweepReadsPerRun }
          : { limit: sweepReadsPerRun, onlyWorkspaceIds: sweepOnly },
      ),
    ).pipe(
      Effect.catchTags(databaseFailures),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    );
    // Each workspace that changed, and whether its links did.
    const changed = new Map<string, boolean>();
    const note = (workspaceId: string, linksChanged: boolean) =>
      changed.set(workspaceId, (changed.get(workspaceId) ?? false) || linksChanged);
    for (const workspaceId of due) {
      const outcome = yield* peopleReader.read(workspaceId, sweepReadBudget);
      if (outcome.ended) {
        note(workspaceId, false);
        yield* authorsSoon(workspaceId);
      }
    }
    const channelsDue = yield* run(
      listDueSlackChannelsReads(
        sweepOnly === undefined
          ? { limit: sweepReadsPerRun }
          : { limit: sweepReadsPerRun, onlyWorkspaceIds: sweepOnly },
      ),
    ).pipe(
      Effect.catchTags(databaseFailures),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    );
    for (const workspaceId of channelsDue) {
      const outcome = yield* channelsReader.read(workspaceId, sweepReadBudget);
      if (outcome.ended || outcome.linksChanged) {
        note(workspaceId, outcome.linksChanged);
      }
    }
    // Auto-sync: what the reads (or events missed) left to link, the
    // removals Undo started, and the old notes of joins.
    const synced = yield* autoSync.sweep;
    // Links whose boundary a read could not save at the link.
    const linksToRead = yield* run(
      listSlackLinksToRead(
        sweepOnly === undefined
          ? { limit: sweepLinksPerRun }
          : { limit: sweepLinksPerRun, onlyWorkspaceIds: sweepOnly },
      ),
    ).pipe(
      Effect.catchTags(databaseFailures),
      Effect.orElseSucceed((): ReadonlyArray<SlackLinkToRead> => []),
    );
    // A workspace Slack asked to wait gets no more boundary reads this sweep.
    const paused = new Set<string>();
    for (const link of linksToRead) {
      if (paused.has(link.workspaceId)) {
        continue;
      }
      const read = yield* linkBoundary
        .readBoundary(link)
        .pipe(Effect.orElseSucceed(() => ({ saved: false, paused: false })));
      if (read.paused) {
        paused.add(link.workspaceId);
      }
      if (read.saved) {
        // A boundary changes only the tab's attention, never the channel list.
        note(link.workspaceId, false);
      }
    }
    // The bot, once approved (`SLACK_BOT=on`): public links to try
    // again, private ones never tried (noted for a person to add).
    if (withBot) {
      const botTargets = yield* run(
        listSlackBotTargetsDue(
          sweepOnly === undefined
            ? { limit: sweepBotTargetsPerRun }
            : { limit: sweepBotTargetsPerRun, onlyWorkspaceIds: sweepOnly },
        ),
      ).pipe(
        Effect.catchTags(databaseFailures),
        Effect.orElseSucceed((): ReadonlyArray<SlackBotTarget> => []),
      );
      for (const workspaceId of new Set(botTargets.map((target) => target.workspaceId))) {
        const ofWorkspace = botTargets.filter((target) => target.workspaceId === workspaceId);
        if (yield* linkBoundary.ensureBotIn(ofWorkspace, null)) {
          note(workspaceId, botChangesLinks);
        }
      }
    }
    // Sweeps due per-person DM discoveries (paused/resumable/missed).
    yield* sweepDmDiscovery(sweepOnly);
    // Paginates all workspaces with pending DM participant promotions so
    // persistent key collisions in earlier workspaces never starve later ones.
    yield* sweepDmPromotions(sweepOnly);
    // Merges whose copy stopped outside a history step, that wait for file copies,
    // or that are still being deleted.
    yield* sweepDmMerges(sweepOnly);
    return mergeChanges([
      ...[...changed].map(([workspaceId, linksChanged]) => ({ workspaceId, linksChanged })),
      ...synced,
    ]);
  });

  return {
    sweep,
    sweepHistory,
  };
};
