import {
  claimSlackDmDiscovery,
  type Database,
  type DatabaseError,
  type EncryptedSlackToken,
  finishSlackDmDiscovery,
  linkDiscoveredSlackDm,
  listDueSlackDmDiscoveries,
  listKnownSlackPeopleByIds,
  listMemberActiveDmChannelIds,
  listWorkspacesWithPendingDmPromotion,
  markSlackDmPermissionRevoked,
  type PromotedSlackPeopleResult,
  promoteMatchedSlackPeople,
  releaseSlackDmDiscovery,
  saveSlackDmDiscoveryCursor,
  saveSlackPersonFromEvent,
  type SlackDmDiscoveryLease,
} from "@zeke/db";
import { grantedScopeSet } from "@zeke/shared/slackDms";
import { Clock, Effect, Option, type Redacted } from "effect";
import type { TimeoutError } from "effect/Cause";
import type { Rooms } from "../Rooms.ts";
import type { RoutingNotes } from "../RoutingNotes.ts";
import {
  type SlackApi,
  type SlackCallFailure,
  SlackMissingScope,
  SlackRateLimited,
  SlackTokenRevoked,
  SlackUnavailable,
} from "./slackApi.ts";
import {
  encodeDiscoveryCheckpoint,
  type ParsedSlackDm,
  parseDiscoveredDm,
  parseDiscoveryCheckpoint,
  type SlackDmPromotionTarget,
  sortDmsByRecentActivity,
} from "./slackDmRules.ts";
import { toPersonInput } from "./slackUsers.ts";

/**
 * Per-person Slack DM discovery (`users.conversations?types=im,mpim&exclude_archived=true`)
 * and post-match Slack-only participant promotion.
 *
 * Security & privacy guarantees:
 * - Strictly uses the opted-in member's own Slack token — NEVER the Zeke Sync
 *   bot token and NEVER another member's token.
 * - Skips Slackbot (`USLACKBOT`) and all bot/app DMs.
 * - Resumable via cursor + lease; respects 429 `Retry-After` pauses and time
 *   budgets so discovery completes across invocations without losing progress.
 * - Delegates boundary reads to the shared `readBoundary` path so 429 pauses,
 *   failed-boundary marking, and hourly sweep recovery behave identically for
 *   DMs and named channels.
 */

const slackbotId = "USLACKBOT";
const leaseSeconds = 60;
const pageSize = 100;
const sweepPageSize = 25;
const maxPagesPerRun = 20;
const maxPromotionPagesPerTrigger = 20;
const defaultDiscoveryBudgetMillis = 25_000;
const sweepDiscoveryBudgetMillis = 5_000;
const sweepDiscoveriesPerRun = 3;

interface UserTokenOwner {
  readonly workspaceId: string;
  readonly userId: string;
}

export interface SlackDmDiscoveryInput {
  readonly api: SlackApi;
  readonly run: <A, E>(query: Effect.Effect<A, E, Database>) => Effect.Effect<A, E | TimeoutError>;
  readonly withToken: <A, E>(
    owner: UserTokenOwner,
    token: EncryptedSlackToken,
    call: (token: Redacted.Redacted) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | SlackTokenRevoked | SlackUnavailable>;
  readonly readBoundary: (input: {
    readonly workspaceId: string;
    readonly linkId: string;
  }) => Effect.Effect<void>;
  readonly enqueueHistory: (copyIds: ReadonlyArray<string>) => Effect.Effect<void>;
  readonly enqueuePromotion?: (
    targets: ReadonlyArray<SlackDmPromotionTarget>,
  ) => Effect.Effect<void>;
  readonly rooms: Rooms["Service"];
  readonly routingNotes: RoutingNotes["Service"];
  readonly budgetMillis?: number;
}

export interface DmDiscoveryRunOutcome {
  readonly linked: number;
  readonly done: boolean;
}

type LeaseSettlement =
  | { readonly kind: "release"; readonly cursor?: string | null }
  | { readonly kind: "pause"; readonly retryAfterSeconds: number; readonly cursor?: string | null }
  | { readonly kind: "revoke-permission" };

/** Outcome of one queued Slack DM participant promotion pass. */
export type DmPromotionStepResult =
  | { readonly kind: "done" }
  | { readonly kind: "next"; readonly afterChannelId: string }
  | { readonly kind: "retry"; readonly seconds: number; readonly afterChannelId: string | null };

const promotionRetrySeconds = 30;

/**
 * Refreshes routing notes for `userIds` and emits `NotesRefreshed` + `SlackChanged`
 * to the workspace room. Shared by DM discovery, promotion, and copy removal.
 */
export const tellDmUsersRefreshed = (input: {
  readonly rooms: Rooms["Service"];
  readonly routingNotes: RoutingNotes["Service"];
  readonly workspaceId: string;
  readonly userIds: ReadonlyArray<string>;
  readonly linksChanged: boolean;
}) =>
  Effect.gen(function* () {
    const unique = [...new Set(input.userIds)];
    if (unique.length > 0) {
      const read = yield* input.routingNotes.forUsersInWorkspace(input.workspaceId, unique).pipe(
        Effect.tapError(() =>
          Effect.logWarning("Routing notes for DM participants could not be read."),
        ),
        Effect.option,
      );
      yield* input.rooms.tell(input.workspaceId, {
        kind: "NotesRefreshed",
        read: Option.getOrNull(read),
        channelsChangedFor: unique,
        inChannel: null,
        isPublic: false,
        membersChanged: false,
        thenMessage: null,
      });
    }
    yield* input.rooms.tell(input.workspaceId, {
      kind: "SlackChanged",
      linksChanged: input.linksChanged,
    });
  });

/**
 * Runs one bounded pass of post-match Slack-only DM participant promotion
 * starting after `afterChannelId`. Returns `"next"` with the continuation
 * cursor if the page cap is reached with more candidates remaining.
 */
export const runDmPromotionPass = (input: {
  readonly run: SlackDmDiscoveryInput["run"];
  readonly rooms: Rooms["Service"];
  readonly routingNotes: RoutingNotes["Service"];
  readonly workspaceId: string;
  readonly afterChannelId?: string | null;
  readonly maxPages?: number;
  readonly pageSize?: number;
}): Effect.Effect<DmPromotionStepResult> =>
  Effect.suspend(() => {
    let afterChannelId: string | undefined = input.afterChannelId ?? undefined;
    return Effect.gen(function* () {
      let nextCursor: string | null = null;
      let promotedCount = 0;
      const revealedUserIds = new Set<string>();
      const pageCap = input.maxPages ?? maxPromotionPagesPerTrigger;
      for (let page = 0; page < pageCap; page += 1) {
        const result: PromotedSlackPeopleResult = yield* input.run(
          promoteMatchedSlackPeople(input.workspaceId, {
            ...(afterChannelId === undefined ? {} : { afterChannelId }),
            ...(input.pageSize === undefined ? {} : { limit: input.pageSize }),
          }),
        );
        promotedCount += result.promotedConversations.length;
        for (const userId of result.revealedUserIds) {
          revealedUserIds.add(userId);
        }
        nextCursor = result.nextChannelId;
        if (nextCursor === null) {
          break;
        }
        afterChannelId = nextCursor;
      }
      if (promotedCount > 0) {
        yield* tellDmUsersRefreshed({
          rooms: input.rooms,
          routingNotes: input.routingNotes,
          workspaceId: input.workspaceId,
          userIds: [...revealedUserIds],
          linksChanged: true,
        });
      }
      if (nextCursor !== null) {
        return { kind: "next", afterChannelId: nextCursor } as const;
      }
      return { kind: "done" } as const;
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
 * Promotes newly matched Slack-only DM participants after a match change.
 * When a workspace has more candidates than one trigger's page cap, or if the
 * initial pass hits a transient failure, enqueues a history-queue continuation
 * carrying the last safe `afterChannelId` cursor.
 */
export const promoteDmPeopleAfterMatch = (input: {
  readonly run: SlackDmDiscoveryInput["run"];
  readonly rooms: Rooms["Service"];
  readonly routingNotes: RoutingNotes["Service"];
  readonly enqueuePromotion: (
    targets: ReadonlyArray<SlackDmPromotionTarget>,
  ) => Effect.Effect<void>;
  readonly workspaceId: string;
  readonly maxPages?: number;
  readonly pageSize?: number;
}) =>
  runDmPromotionPass(input).pipe(
    Effect.flatMap((result) =>
      result.kind === "next" || result.kind === "retry"
        ? input.enqueuePromotion([
            { workspaceId: input.workspaceId, afterChannelId: result.afterChannelId },
          ])
        : Effect.void,
    ),
  );

/**
 * Paginates across all connected workspaces with pending DM participant
 * promotions (`afterWorkspaceId` keyset) and enqueues a recovery job for each,
 * so workspaces with persistent key collisions never starve later workspaces.
 */
export const sweepPendingDmPromotions = (input: {
  readonly run: SlackDmDiscoveryInput["run"];
  readonly enqueuePromotion: (
    targets: ReadonlyArray<SlackDmPromotionTarget>,
  ) => Effect.Effect<void>;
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

export const makeSlackDmDiscovery = (input: SlackDmDiscoveryInput) => {
  const budgetMillis = input.budgetMillis ?? defaultDiscoveryBudgetMillis;

  /**
   * Ensures every non-actor participant in `slackUserIds` exists in `slack_people`
   * and is a human (not a bot/app or `USLACKBOT`).
   */
  const ensureParticipantsKnown = (
    lease: SlackDmDiscoveryLease,
    owner: UserTokenOwner,
    participantSlackUserIds: ReadonlyArray<string>,
    teamNameCache: Map<string, string | null>,
  ): Effect.Effect<
    { readonly ok: boolean; readonly anyExternal: boolean },
    SlackCallFailure | DatabaseError | TimeoutError
  > =>
    Effect.gen(function* () {
      const others = [...new Set(participantSlackUserIds.filter((id) => id !== lease.slackUserId))];
      if (others.length === 0) {
        return { ok: true, anyExternal: false };
      }
      if (others.includes(slackbotId)) {
        return { ok: false, anyExternal: false };
      }

      const known = yield* input.run(listKnownSlackPeopleByIds(lease.workspaceId, others));
      let anyExternal = false;
      const missing: Array<string> = [];
      for (const slackUserId of others) {
        const found = known.get(slackUserId);
        if (found !== undefined) {
          if (found.kind === "app") {
            return { ok: false, anyExternal: false };
          }
          if (found.isExternal) {
            anyExternal = true;
          }
        } else {
          missing.push(slackUserId);
        }
      }

      const emailsReadable = grantedScopeSet(lease.scopes).has("users:read.email");
      for (const slackUserId of missing) {
        const rawUser = yield* input
          .withToken(owner, lease.token, (token) => input.api.userInfo(token, slackUserId))
          .pipe(
            Effect.map((user) => Option.some(user)),
            Effect.catchTag("SlackRefused", () => Effect.succeed(Option.none())),
          );
        if (Option.isNone(rawUser)) {
          return { ok: false, anyExternal: false };
        }
        const parsedBaseOption = toPersonInput(rawUser.value, lease.slackTeamId, emailsReadable);
        if (Option.isNone(parsedBaseOption)) {
          return { ok: false, anyExternal: false };
        }
        const parsedBase = parsedBaseOption.value;
        if (parsedBase.kind === "app") {
          // Persist app users to `slack_people` so later runs reject them from DB without `users.info`.
          yield* input.run(
            saveSlackPersonFromEvent({ teamId: lease.slackTeamId, person: parsedBase }),
          );
          return { ok: false, anyExternal: false };
        }
        let companyName: string | null = null;
        if (parsedBase.isExternal) {
          anyExternal = true;
          const externalTeamId = parsedBase.slackTeamId;
          if (externalTeamId !== null && externalTeamId !== lease.slackTeamId) {
            if (teamNameCache.has(externalTeamId)) {
              companyName = teamNameCache.get(externalTeamId) ?? null;
            } else {
              // Graceful fallback if Slack omits team.info or refuses for an external org.
              companyName = yield* input
                .withToken(owner, lease.token, (token) => input.api.teamName(token, externalTeamId))
                .pipe(
                  Effect.tapError(() =>
                    Effect.logWarning(
                      "Reading an external Slack workspace's name for a DM participant failed.",
                    ),
                  ),
                  Effect.orElseSucceed(() => null),
                );
              teamNameCache.set(externalTeamId, companyName);
            }
          }
        }
        const personInput = companyName === null ? parsedBase : { ...parsedBase, companyName };
        yield* input.run(
          saveSlackPersonFromEvent({ teamId: lease.slackTeamId, person: personInput }),
        );
      }

      return { ok: true, anyExternal };
    });

  /**
   * Reads the members of an `mpim` group DM via a single `conversations.members`
   * call (`limit: 100`). Slack group DMs hold at most 9 people; if a response
   * unexpectedly carries `nextCursor`, returns `null` rather than truncating to
   * a wrong `people_key`.
   */
  const readMpimMembers = (
    lease: SlackDmDiscoveryLease,
    owner: UserTokenOwner,
    slackChannelId: string,
  ): Effect.Effect<ReadonlyArray<string> | null, SlackCallFailure> =>
    input
      .withToken(owner, lease.token, (token) =>
        input.api.listConversationMembers(token, slackChannelId, { cursor: null, limit: pageSize }),
      )
      .pipe(
        Effect.map((answer) => (answer.nextCursor !== null ? null : answer.members)),
        Effect.catchTag("SlackRefused", () => Effect.succeed(null)),
      );

  /** Settles a held discovery lease cleanly and logs any DB recovery error. */
  const settleLease = (lease: SlackDmDiscoveryLease, settlement: LeaseSettlement) => {
    const base = { workspaceId: lease.workspaceId, userId: lease.userId, leaseId: lease.leaseId };
    if (settlement.kind === "revoke-permission") {
      return input
        .run(
          markSlackDmPermissionRevoked({
            workspaceId: lease.workspaceId,
            userId: lease.userId,
            leaseId: lease.leaseId,
          }),
        )
        .pipe(
          Effect.tap((changed) =>
            changed
              ? input.rooms.tell(lease.workspaceId, { kind: "SlackChanged", linksChanged: false })
              : Effect.void,
          ),
          Effect.catch(() =>
            Effect.logWarning("Marking a member's Slack DM sync permission-revoked failed."),
          ),
          Effect.asVoid,
        );
    }
    return input
      .run(
        releaseSlackDmDiscovery({
          ...base,
          ...(settlement.cursor === undefined ? {} : { cursor: settlement.cursor }),
          ...(settlement.kind === "pause" ? { pauseSeconds: settlement.retryAfterSeconds } : {}),
        }),
      )
      .pipe(
        Effect.catch(() =>
          Effect.logWarning(
            settlement.kind === "pause"
              ? "Pausing a Slack DM discovery lease failed."
              : "Releasing a Slack DM discovery lease failed.",
          ),
        ),
        Effect.asVoid,
      );
  };

  /** Runs one budgeted discovery pass for `(workspaceId, userId)`. */
  const runForMember = (
    target: UserTokenOwner,
    runBudgetMillis: number = budgetMillis,
    runPageSize: number = pageSize,
  ): Effect.Effect<DmDiscoveryRunOutcome> =>
    Effect.gen(function* () {
      const lease = yield* input
        .run(
          claimSlackDmDiscovery({
            workspaceId: target.workspaceId,
            userId: target.userId,
            seconds: leaseSeconds,
          }),
        )
        .pipe(
          Effect.catch(() =>
            Effect.logWarning("Claiming a Slack DM discovery lease failed.").pipe(
              Effect.as(undefined),
            ),
          ),
        );
      if (lease === undefined) {
        return { linked: 0, done: false };
      }

      const owner: UserTokenOwner = { workspaceId: lease.workspaceId, userId: lease.userId };
      const startedAt = yield* Clock.currentTimeMillis;
      const teamNameCache = new Map<string, string | null>();
      const initialCheckpoint = parseDiscoveryCheckpoint(lease.cursor);
      let pageCursor = initialCheckpoint.pageCursor;
      const settledOnPage = new Set<string>(initialCheckpoint.settledIds);
      let done = false;
      let revealedAny = false;
      let linksChanged = false;
      const newlyLinked: Array<{
        readonly linkId: string;
        readonly needsBoundary: boolean;
        readonly copyId: string | null;
        readonly activityMillis: number;
      }> = [];

      const linkOneDm = (dm: ParsedSlackDm) =>
        Effect.gen(function* () {
          let participants: ReadonlyArray<string>;
          if (dm.kind === "im") {
            participants =
              dm.imUserId === null || dm.imUserId === lease.slackUserId
                ? [lease.slackUserId]
                : [lease.slackUserId, dm.imUserId];
          } else {
            const members = yield* readMpimMembers(lease, owner, dm.slackChannelId);
            if (members === null || members.length === 0) {
              return;
            }
            participants = members.includes(lease.slackUserId)
              ? members
              : [lease.slackUserId, ...members];
          }

          const ensured = yield* ensureParticipantsKnown(lease, owner, participants, teamNameCache);
          if (!ensured.ok) {
            return;
          }

          const linked = yield* input.run(
            linkDiscoveredSlackDm({
              workspaceId: lease.workspaceId,
              actorUserId: lease.userId,
              actorSlackUserId: lease.slackUserId,
              slackTeamId: lease.slackTeamId,
              slackChannelId: dm.slackChannelId,
              kind: dm.kind,
              isExternal: dm.isExternal || ensured.anyExternal,
              createdAt: dm.createdAt,
              participantSlackUserIds: participants,
              leaseId: lease.leaseId,
            }),
          );
          if (linked === undefined) {
            return;
          }
          if (linked.revealedForActor) {
            revealedAny = true;
          }
          if (linked.copyId !== null || linked.needsBoundary) {
            linksChanged = true;
            newlyLinked.push({
              linkId: linked.linkId,
              needsBoundary: linked.needsBoundary,
              copyId: linked.copyId,
              activityMillis: dm.activityMillis,
            });
          }
        });

      const checkpointCursor = () =>
        settledOnPage.size > 0 ? encodeDiscoveryCheckpoint(pageCursor, settledOnPage) : undefined;

      const runPages = Effect.gen(function* () {
        for (let page = 0; page < maxPagesPerRun; page += 1) {
          const nowMillis = yield* Clock.currentTimeMillis;
          if (page > 0 && nowMillis - startedAt >= runBudgetMillis) {
            yield* settleLease(lease, { kind: "release" });
            return;
          }

          const answer = yield* input.withToken(owner, lease.token, (token) =>
            input.api.listOwnDms(token, { cursor: pageCursor, limit: runPageSize }),
          );
          const parsedDms: Array<ParsedSlackDm> = [];
          for (const raw of answer.channels) {
            const parsed = parseDiscoveredDm(raw, nowMillis);
            if (parsed !== null) {
              parsedDms.push(parsed);
            }
          }

          // Skip DMs already linked or terminally settled on this page before any per-DM Slack API call.
          const alreadyLinked = yield* input.run(
            listMemberActiveDmChannelIds({
              workspaceId: lease.workspaceId,
              userId: lease.userId,
              slackChannelIds: parsedDms
                .filter((dm) => !settledOnPage.has(dm.slackChannelId))
                .map((dm) => dm.slackChannelId),
            }),
          );
          const pendingDms = parsedDms.filter(
            (dm) => !settledOnPage.has(dm.slackChannelId) && !alreadyLinked.has(dm.slackChannelId),
          );

          for (let index = 0; index < pendingDms.length; index += 1) {
            const dm = pendingDms[index];
            if (dm === undefined) {
              continue;
            }
            if (index > 0 && (yield* Clock.currentTimeMillis) - startedAt >= runBudgetMillis) {
              // Persist mid-page settled DMs so the next run strictly advances past linked and skipped DMs.
              const nextCursor = checkpointCursor();
              yield* settleLease(lease, {
                kind: "release",
                ...(nextCursor === undefined ? {} : { cursor: nextCursor }),
              });
              return;
            }
            yield* linkOneDm(dm);
            // Record only after `linkOneDm` finishes cleanly (linked or terminally skipped);
            // transient failures throw before here and remain retryable on resume.
            settledOnPage.add(dm.slackChannelId);
          }

          settledOnPage.clear();
          pageCursor = answer.nextCursor;
          if (pageCursor === null) {
            done = yield* input.run(
              finishSlackDmDiscovery({
                workspaceId: lease.workspaceId,
                userId: lease.userId,
                leaseId: lease.leaseId,
              }),
            );
            return;
          }
          const kept = yield* input.run(
            saveSlackDmDiscoveryCursor({
              workspaceId: lease.workspaceId,
              userId: lease.userId,
              leaseId: lease.leaseId,
              cursor: pageCursor,
              extendSeconds: leaseSeconds,
            }),
          );
          if (!kept) {
            return;
          }
        }
        yield* settleLease(lease, { kind: "release" });
      });

      yield* runPages.pipe(
        Effect.catch((failure) => {
          const midPageCursor = checkpointCursor();
          const withMidPage = midPageCursor === undefined ? {} : { cursor: midPageCursor };
          if (failure instanceof SlackMissingScope) {
            return settleLease(lease, { kind: "revoke-permission" });
          }
          if (failure instanceof SlackRateLimited) {
            return settleLease(lease, {
              kind: "pause",
              retryAfterSeconds: failure.retryAfterSeconds,
              ...withMidPage,
            });
          }
          if (failure instanceof SlackTokenRevoked) {
            return settleLease(lease, { kind: "release", ...withMidPage }).pipe(
              Effect.andThen(
                input.rooms.tell(lease.workspaceId, { kind: "SlackChanged", linksChanged: false }),
              ),
            );
          }
          return Effect.logWarning("A Slack DM discovery step failed; it will be retried.").pipe(
            Effect.andThen(settleLease(lease, { kind: "release", ...withMidPage })),
          );
        }),
      );

      // Prioritize most recently active DMs first for boundary reads (within budget) and history copies.
      if (newlyLinked.length > 0) {
        const prioritized = sortDmsByRecentActivity(newlyLinked);
        const copyIdsToEnqueue: Array<string> = [];
        for (const item of prioritized) {
          if (
            item.needsBoundary &&
            (yield* Clock.currentTimeMillis) - startedAt < runBudgetMillis
          ) {
            yield* input.readBoundary({
              workspaceId: lease.workspaceId,
              linkId: item.linkId,
            });
          }
          if (item.copyId !== null) {
            copyIdsToEnqueue.push(item.copyId);
          }
        }
        if (copyIdsToEnqueue.length > 0) {
          yield* input.enqueueHistory(copyIdsToEnqueue);
        }
      }

      if (revealedAny || linksChanged || done) {
        yield* tellDmUsersRefreshed({
          rooms: input.rooms,
          routingNotes: input.routingNotes,
          workspaceId: lease.workspaceId,
          userIds: revealedAny ? [lease.userId] : [],
          linksChanged,
        });
      }

      return { linked: newlyLinked.length, done };
    });

  /** Sweeps due per-person DM discoveries (called ONLY by the hourly sweep). */
  const sweep = (onlyWorkspaceIds?: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const due = yield* input
        .run(
          listDueSlackDmDiscoveries({
            limit: sweepDiscoveriesPerRun,
            ...(onlyWorkspaceIds === undefined ? {} : { onlyWorkspaceIds }),
          }),
        )
        .pipe(
          Effect.catch(() =>
            Effect.logWarning("Listing due Slack DM discoveries failed.").pipe(Effect.as([])),
          ),
        );
      for (const item of due) {
        yield* runForMember(item, sweepDiscoveryBudgetMillis, sweepPageSize);
      }
    });

  const enqueuePromotion = input.enqueuePromotion ?? (() => Effect.void);

  const promoteAfterMatch = (workspaceId: string) =>
    promoteDmPeopleAfterMatch({
      run: input.run,
      rooms: input.rooms,
      routingNotes: input.routingNotes,
      enqueuePromotion,
      workspaceId,
    });

  const takePromotionStep = (target: SlackDmPromotionTarget) =>
    runDmPromotionPass({
      run: input.run,
      rooms: input.rooms,
      routingNotes: input.routingNotes,
      workspaceId: target.workspaceId,
      afterChannelId: target.afterChannelId,
    });

  const sweepPromotions = (onlyWorkspaceIds?: ReadonlyArray<string>) =>
    sweepPendingDmPromotions({
      run: input.run,
      enqueuePromotion,
      ...(onlyWorkspaceIds === undefined ? {} : { onlyWorkspaceIds }),
    });

  return { runForMember, sweep, promoteAfterMatch, takePromotionStep, sweepPromotions };
};
