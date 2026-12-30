import {
  findSlackBotTarget,
  findSlackChannelRow,
  findSlackLinkToRead,
  listSlackBotTargets,
  listSlackReadTokens,
  markSlackLinkBoundaryFailed,
  pauseSlackLinkBoundaryReads,
  saveSlackLinkBoundary,
  type SlackBotTarget,
  type SlackLinkToRead,
  type SlackReadToken,
  type WorkspaceMember,
} from "@zeke/db";
import type { SlackChannel, WorkspacesUnavailable } from "@zeke/shared/Server";
import { DateTime, Effect, Option, type Redacted, Result } from "effect";
import { databaseFailures } from "../Workspaces.ts";
import {
  type SlackApi,
  type SlackCallFailure,
  SlackRateLimited,
  type SlackTokenRevoked,
  SlackUnavailable,
} from "./slackApi.ts";
import type { BotMembership } from "./slackBotMembership.ts";
import type { ReadAsBot } from "./slackBotReads.ts";
import type { RunDatabase, SlackChange } from "./slackTypes.ts";
import type { SlackWork } from "./slackWork.ts";

/**
 * Link-boundary reads (`conversations.history` newest message `ts`),
 * post-link side effects (`afterLinked`), Channels tab row refreshes, and
 * batched bot membership joins/invites.
 */

/**
 * How many connected accounts one boundary read tries, inside the link's
 * request or the sweep: each try is a call to Slack, and a link request
 * should not wait on dozens. The sweep tries again the next hour.
 */
export const boundaryReadersAtMost = 3;

/**
 * The accounts one boundary read tries, from `candidates` in their order
 * of preference: at most {@link boundaryReadersAtMost}, starting `turn`
 * places in and wrapping round, so the sweep's next hour tries others
 * than the hour before when there are more.
 */
export const boundaryReadersOf = <T>(candidates: ReadonlyArray<T>, turn: number) => {
  const start = candidates.length === 0 ? 0 : (turn * boundaryReadersAtMost) % candidates.length;
  return [...candidates.slice(start), ...candidates.slice(0, start)].slice(
    0,
    boundaryReadersAtMost,
  );
};

/**
 * How many linked channels the bot is put in after Zeke Sync is approved,
 * within the background's time after the request: a join or an invite
 * each. The sweep takes the public ones left, and marks the private ones
 * for a person to add.
 */
const approvalTargetsAtMost = 20;

export interface SlackLinkBoundaryDeps {
  readonly run: RunDatabase;
  readonly slackApi: SlackApi;
  readonly withBot: boolean;
  readonly botChangesLinks: boolean;
  readonly withReadToken: <A, E = SlackCallFailure>(
    workspaceId: string,
    entry: SlackReadToken,
    call: (token: Redacted.Redacted) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | SlackTokenRevoked>;
  readonly readAsBot: ReadAsBot;
  readonly botMembership: BotMembership;
  readonly enqueueHistory: SlackWork["enqueueHistory"];
}

export const makeSlackLinkBoundary = (deps: SlackLinkBoundaryDeps) => {
  const {
    run,
    slackApi,
    withBot,
    botChangesLinks,
    withReadToken,
    readAsBot,
    botMembership,
    enqueueHistory,
  } = deps;

  /**
   * Puts the bot in each of `targets`' channels, one after another, as
   * `actor`; a method Slack asked to wait is not called again in the
   * workspace in the same run. Answers whether the tab shows something
   * else.
   */
  const ensureBotIn = (
    targets: ReadonlyArray<SlackBotTarget>,
    actor: WorkspaceMember | null,
    ensureOptions: { readonly recheck?: boolean } = {},
  ) =>
    Effect.gen(function* () {
      const paused = new Set<string>();
      let changed = false;
      for (const target of targets) {
        const key = `${target.workspaceId}:${target.isPrivate ? "invite" : "join"}`;
        if (paused.has(key)) {
          continue;
        }
        const tried = yield* botMembership.ensure(target, actor, ensureOptions);
        changed ||= tried.changed;
        if (tried.paused) {
          paused.add(key);
        }
      }
      return changed;
    });

  /**
   * After Zeke Sync was approved by `member`: the bot put in the
   * workspace's linked channels it was not taken out of, at most
   * {@link approvalTargetsAtMost} (the sweep takes the public ones left),
   * whether or not Zeke saw it there before (a bot approved again may
   * not be), as the approver, whose token alone invites it to a private
   * channel they are in. Only the rows the approver's tab lists, as for
   * "Add Zeke Sync".
   */
  const addApprovedBot = (member: WorkspaceMember) =>
    run(
      listSlackBotTargets({ workspaceId: member.workspaceId, limit: approvalTargetsAtMost }),
    ).pipe(
      // Only the rows the approver's tab lists, as "Add Zeke Sync" asks:
      // a private channel they are in neither in Slack nor in Zeke is
      // left for the sweep or a person who can see it.
      Effect.flatMap((targets) =>
        Effect.filter(targets, (target) =>
          run(findSlackChannelRow(member, target.slackChannelRowId)).pipe(
            Effect.map((row) => row !== undefined),
          ),
        ),
      ),
      Effect.flatMap((targets) => ensureBotIn(targets, member, { recheck: true })),
      Effect.map((changed): ReadonlyArray<SlackChange> =>
        changed ? [{ workspaceId: member.workspaceId, linksChanged: botChangesLinks }] : [],
      ),
      Effect.catch(() =>
        Effect.logWarning(
          "Adding Zeke Sync to the linked Slack channels failed: a query failed.",
        ).pipe(Effect.as<ReadonlyArray<SlackChange>>([])),
      ),
    );

  /**
   * The `ts` of the Slack channel's newest message (`null` for an empty
   * channel), read as the Zeke Sync bot where it is in the channel
   * (`readAsBot`, `SLACK_BOT=on`), else with the first connected account
   * that can: those Zeke knows are in it first, then, for a public
   * channel, the others, at most {@link boundaryReadersAtMost} of them,
   * starting further along that order each hour
   * ({@link boundaryReadersOf}). `paused` when Slack asked to wait: saved
   * for the whole workspace (`pauseSlackLinkBoundaryReads`), since its
   * limit is per workspace and method, so no other boundary read of it
   * calls Slack before then.
   * `failed` when Slack could not be reached or no account tried could
   * read it (the sweep tries again).
   */
  const boundaryOf = (
    link: SlackLinkToRead,
  ): Effect.Effect<
    | { readonly kind: "read"; readonly ts: string | null }
    | { readonly kind: "paused" }
    | { readonly kind: "failed" },
    WorkspacesUnavailable
  > =>
    Effect.gen(function* () {
      // Slack's rate limit pauses every boundary read of the workspace,
      // whoever read; Slack out of reach fails this one. `undefined` for
      // any other answer: the next reader tries.
      const stopsOn = (failure: unknown) =>
        Effect.gen(function* () {
          if (failure instanceof SlackRateLimited) {
            yield* run(
              pauseSlackLinkBoundaryReads({
                workspaceId: link.workspaceId,
                seconds: failure.retryAfterSeconds,
              }),
            ).pipe(Effect.catchTags(databaseFailures));
            return { kind: "paused" } as const;
          }
          if (failure instanceof SlackUnavailable) {
            return { kind: "failed" } as const;
          }
          return undefined;
        });
      // The bot first for named channels where it is in the channel (`SLACK_BOT=on`); never for DMs.
      if (!link.isDm) {
        const asBot = yield* readAsBot(link, "conversations.history", (token) =>
          slackApi.newestMessageTs(token, link.slackChannelId),
        ).pipe(Effect.result);
        if (Result.isSuccess(asBot) && Option.isSome(asBot.success)) {
          return { kind: "read", ts: asBot.success.value } as const;
        }
        if (Result.isFailure(asBot)) {
          const stopped = yield* stopsOn(asBot.failure);
          if (stopped !== undefined) {
            return stopped;
          }
        }
      }
      const tokens = yield* run(listSlackReadTokens(link.workspaceId)).pipe(
        Effect.catchTags(databaseFailures),
      );
      const inChannel = tokens.filter((entry) =>
        link.memberSlackUserIds.includes(entry.slackUserId),
      );
      const hour = Math.floor((yield* DateTime.now).epochMilliseconds / 3_600_000);
      const readers = boundaryReadersOf(
        link.isDm || link.isPrivate
          ? inChannel
          : [...inChannel, ...tokens.filter((entry) => !inChannel.includes(entry))],
        hour,
      );
      for (const entry of readers) {
        const answer = yield* withReadToken(link.workspaceId, entry, (token) =>
          slackApi.newestMessageTs(token, link.slackChannelId),
        ).pipe(Effect.result);
        if (Result.isSuccess(answer)) {
          return { kind: "read", ts: answer.success } as const;
        }
        const stopped = yield* stopsOn(answer.failure);
        if (stopped !== undefined) {
          return stopped;
        }
        // A dead or unreadable token was marked by `withStoredToken`;
        // the next account tries.
      }
      return { kind: "failed" } as const;
    });

  /**
   * Reads and saves the boundary of a link whose boundary is not read
   * yet, or marks that the read failed, for the sweep to try again. A
   * link whose workspace Slack asked to wait is marked without calling
   * Slack. Answers whether the link's attention changed (`saved`), and
   * whether the workspace's boundary reads are paused now.
   */
  const readBoundary = (link: SlackLinkToRead) =>
    Effect.gen(function* () {
      const read = link.paused ? ({ kind: "paused" } as const) : yield* boundaryOf(link);
      const ids = {
        workspaceId: link.workspaceId,
        linkId: link.linkId,
        activation: link.activation,
      };
      if (read.kind !== "read") {
        yield* Effect.logWarning(
          read.kind === "paused"
            ? "Reading a linked Slack channel's newest message waits for Slack's rate limit."
            : "Reading a linked Slack channel's newest message failed.",
        );
        yield* run(markSlackLinkBoundaryFailed(ids)).pipe(
          Effect.catch(() =>
            Effect.logWarning("Could not record a failed Slack channel boundary read."),
          ),
        );
        return { saved: false, paused: read.kind === "paused" };
      }
      return {
        saved: yield* run(saveSlackLinkBoundary({ ...ids, boundaryTs: read.ts })),
        paused: false,
      };
    });

  /**
   * The Channels tab's row as `member` sees it after their link or
   * unlink committed, for the answer: `null` when it is no longer theirs
   * to see, `undefined` when it could not be read (the app loads the tab
   * again, as for a server before the answer carried it).
   */
  const rowAfterChange = (member: WorkspaceMember, slackChannelRowId: string) =>
    run(findSlackChannelRow(member, slackChannelRowId, { withBot })).pipe(
      Effect.map((row): SlackChannel | null => row ?? null),
      Effect.orElseSucceed(() => undefined),
    );

  /**
   * What every link does once it has committed: reads the Slack
   * channel's newest message for its boundary (after the commit, so a
   * message posted from now on is live's, never lost between the two),
   * puts the Zeke Sync bot in it (`SLACK_BOT=on`; `inviter`'s token
   * alone invites it to a private channel), and queues its history
   * copies, which wait for the boundary.
   */
  const afterLinked = (
    workspaceId: string,
    made: { readonly linkId: string; readonly historyCopyIds: ReadonlyArray<string> },
    inviter: WorkspaceMember | null,
  ) =>
    Effect.gen(function* () {
      const toRead = yield* run(findSlackLinkToRead({ workspaceId, linkId: made.linkId })).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (toRead !== undefined) {
        yield* readBoundary(toRead).pipe(
          Effect.catch(() =>
            Effect.logWarning("Saving a linked Slack channel's newest message failed."),
          ),
        );
      }
      if (withBot) {
        const target = yield* run(findSlackBotTarget({ workspaceId, linkId: made.linkId })).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        if (target !== undefined) {
          yield* botMembership.ensure(target, inviter);
        }
      }
      if (made.historyCopyIds.length > 0) {
        yield* enqueueHistory(made.historyCopyIds);
      }
    });

  return {
    ensureBotIn,
    addApprovedBot,
    boundaryOf,
    readBoundary,
    rowAfterChange,
    afterLinked,
  };
};

export type SlackLinkBoundary = ReturnType<typeof makeSlackLinkBoundary>;
