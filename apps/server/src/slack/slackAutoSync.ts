import {
  continueSlackAutoSyncRemoval,
  type Database,
  type FileObjects,
  findWorkspaceMember,
  followSlackAutoSyncMembers,
  listSlackAutoSyncChannels,
  listSlackAutoSyncRemovals,
  listSlackAutoSyncWorkspaces,
  listSlackReadTokens,
  pruneSlackAutoSyncNotes,
  resolveHeldSlackChannel,
  saveSlackChannelSeen,
  setSlackAutoSync,
  settleSlackAutoSync,
  type SlackLinkMade,
  type SlackReadToken,
  startSlackChannelSeen,
  undoSlackAutoSync,
  type WorkspaceMember,
} from "@zeke/db";
import {
  ChannelNameTaken,
  ChannelNotFound,
  type ChannelVisibility,
  InvalidWorkspaceRequest,
  type SlackAutoSyncAction,
  SlackAutoSyncKept,
  type SlackAutoSyncList,
  SlackAutoSyncNotFound,
  type SlackChannel,
  SlackChannelNotFound,
  SlackLinkNotPrivate,
  SlackLinkNotPublic,
  SlackLinkTaken,
  SlackLinkWidensAccess,
  SlackNotConnected,
  type SlackNotSetUp,
  type WorkspaceActionNotAllowed,
  type WorkspaceNotFound,
  type WorkspacesUnavailable,
} from "@zeke/shared/Server";
import { channelNameRule } from "@zeke/shared/channelNames";
import { canManageSlack } from "@zeke/shared/workspacePermissions";
import { Effect, type Redacted, Result } from "effect";
import type { TimeoutError } from "effect/Cause";
import type { SlackChange } from "./slackTypes.ts";
import { databaseFailures, workspaceActionNotAllowed, writeFailures } from "../Workspaces.ts";
import {
  archivedChannelNotLinked,
  linkNotPrivate,
  linkNotPublic,
  linkTaken,
  notConnected,
  notSetUp,
  slackChannelNotFound,
  zekeChannelNotFound,
} from "./slackRefusals.ts";
import {
  type SlackApi,
  type SlackCallFailure,
  SlackRateLimited,
  type SlackTokenRevoked,
  SlackUnavailable,
} from "./slackApi.ts";

/**
 * Auto-sync of new Slack channels on the server (`slackAutoSync.ts` in
 * `@zeke/db` says the rules): linking what it would after every read of
 * the channels, every channel event and in the hourly sweep, a
 * `channel_created` asked about with `conversations.info`, the switch, the
 * list, an owner's or admin's decisions, and the removal an Undo starts.
 * Each link it makes then takes the steps every link takes after its
 * commit (`afterLinked`: the boundary, the bot, the history copy).
 *
 * Every failure is logged as a fixed sentence: never a token, a name or an id.
 */

/**
 * How many Slack channels auto-sync links in one go (a channel event, a
 * read, a workspace in the hourly sweep): each reads its boundary from
 * Slack, so the rest wait for the next one.
 */
export const autoSyncPerRun = 5;

/** How many workspaces' auto-sync the hourly sweep looks at, and how many removals it goes on with. */
const sweepWorkspaces = 20;
const sweepRemovals = 10;

/**
 * How many batches of messages (`removalBatchSize` each) one step of a
 * removal deletes: right after an Undo, and per removal in the sweep.
 */
const removalBatchesNow = 25;
const removalBatchesInSweep = 100;

/** How many connected accounts are asked about a channel Slack's `channel_created` named. */
const channelInfoReadersAtMost = 3;

const autoSyncNotFound = new SlackAutoSyncNotFound({
  message: "That channel is no longer waiting for a decision.",
});

const autoSyncKept = new SlackAutoSyncKept({
  message: "Someone wrote in that channel from Zeke, so it stays.",
});

const nameTaken = new ChannelNameTaken({ message: "A channel with that name already exists." });

const invalidChannelName = new InvalidWorkspaceRequest({ message: channelNameRule });

/** "Link to it" would let `count` people newly see a private Slack channel's history, unconfirmed. */
const widensAccess = (count: number) =>
  new SlackLinkWidensAccess({
    message:
      count === 1
        ? "1 person in that channel would newly see its Slack history. Confirm them first."
        : `${count} people in that channel would newly see its Slack history. Confirm them first.`,
    count,
  });

/**
 * The changes of one piece of work as one per workspace: the channel list
 * changed if any said so, and every person whose channels changed.
 */
export const mergeChanges = (changes: ReadonlyArray<SlackChange>): ReadonlyArray<SlackChange> => {
  const byWorkspace = new Map<string, SlackChange>();
  for (const change of changes) {
    const earlier = byWorkspace.get(change.workspaceId);
    const notesFor = [...new Set([...(earlier?.notesFor ?? []), ...(change.notesFor ?? [])])];
    const peopleChangedIn = [
      ...new Set([...(earlier?.peopleChangedIn ?? []), ...(change.peopleChangedIn ?? [])]),
    ];
    byWorkspace.set(change.workspaceId, {
      workspaceId: change.workspaceId,
      linksChanged: (earlier?.linksChanged ?? false) || change.linksChanged,
      ...(notesFor.length === 0 ? {} : { notesFor }),
      ...(peopleChangedIn.length === 0 ? {} : { peopleChangedIn }),
    });
  }
  return [...byWorkspace.values()];
};

/** What an owner's or admin's decision on auto-sync did, for the route to tell. */
export interface AutoSyncActed {
  /** The link a held channel's `link` or `create` made. */
  readonly made: SlackLinkMade | null;
  /** Who an Undo took out of the channel it removed, and that channel. */
  readonly undone: {
    readonly channelId: string;
    readonly visibility: ChannelVisibility;
    readonly removedUserIds: ReadonlyArray<string>;
  } | null;
  /** The tab's row after it, `null` if not listed for them, `undefined` if unread. */
  readonly channel: SlackChannel | null | undefined;
}

export type AutoSyncActFailure =
  | SlackNotSetUp
  | SlackAutoSyncNotFound
  | SlackAutoSyncKept
  | SlackChannelNotFound
  | SlackLinkTaken
  | SlackLinkNotPrivate
  | SlackLinkNotPublic
  | SlackLinkWidensAccess
  | ChannelNotFound
  | ChannelNameTaken
  | InvalidWorkspaceRequest
  | WorkspaceNotFound
  | WorkspaceActionNotAllowed
  | WorkspacesUnavailable;

export interface SlackAutoSync {
  /**
   * Links what auto-sync would link now in the workspace (an id read from
   * our rows), at most {@link autoSyncPerRun}, each followed by a link's
   * own steps. Answers the change to tell: the channel list (a new
   * channel) and the people put in new channels, or only the tab (a held
   * channel). Never fails.
   */
  readonly settle: (workspaceId: string) => Effect.Effect<ReadonlyArray<SlackChange>>;
  /**
   * Slack's `channel_created`: asks Slack about the channel, saves it as
   * a read's page would (only Slack's answer makes it public), then
   * settles. A channel Zeke already dated goes straight to settling.
   */
  readonly channelCreated: (
    teamId: string,
    slackChannelId: string,
    creatorSlackUserId: string | undefined,
  ) => Effect.Effect<ReadonlyArray<SlackChange>, WorkspacesUnavailable>;
  readonly setAutoSync: (
    member: WorkspaceMember,
    on: boolean,
  ) => Effect.Effect<
    { readonly changed: boolean },
    SlackNotConnected | WorkspaceNotFound | WorkspaceActionNotAllowed | WorkspacesUnavailable
  >;
  /**
   * The held and auto-synced channels, for owners and admins, after
   * settling the workspace (a held channel whose clash is gone is linked
   * or held again): answers the change that settling made, to tell.
   */
  readonly list: (
    member: WorkspaceMember,
  ) => Effect.Effect<
    { readonly list: SlackAutoSyncList; readonly changes: ReadonlyArray<SlackChange> },
    WorkspaceActionNotAllowed | WorkspacesUnavailable
  >;
  /**
   * The private channels auto-sync made follow Slack's members
   * (`followSlackAutoSyncMembers`): after a member event, that channel,
   * judging only the event's person (`judgedSlackUserId`) and, for a join,
   * putting them in (`joinedSlackUserId`); after a read and in the sweep,
   * every channel of the workspace with a departure still to apply. Only a
   * departure takes anyone out. Answers the change to tell: the people who
   * left or joined, and their channels. Never fails.
   */
  readonly follow: (
    workspaceId: string,
    options?: {
      readonly slackChannelId?: string;
      readonly judgedSlackUserId?: string;
      readonly joinedSlackUserId?: string;
    },
  ) => Effect.Effect<ReadonlyArray<SlackChange>>;
  readonly act: (
    member: WorkspaceMember,
    slackChannelRowId: string,
    action: SlackAutoSyncAction,
  ) => Effect.Effect<AutoSyncActed, AutoSyncActFailure>;
  /** The hourly sweep's part: settling, following memberships, the removals Undo started, old notes. Never fails. */
  readonly sweep: Effect.Effect<ReadonlyArray<SlackChange>>;
}

export const makeSlackAutoSync = (deps: {
  readonly run: <A, E>(query: Effect.Effect<A, E, Database>) => Effect.Effect<A, E | TimeoutError>;
  /** Whether this server has the Slack app set up: without it nothing links. */
  readonly setUp: boolean;
  /** `SLACK_BOT=on`. */
  readonly withBot: boolean;
  readonly slackApi: SlackApi;
  readonly withReadToken: <A>(
    workspaceId: string,
    entry: SlackReadToken,
    call: (token: Redacted.Redacted) => Effect.Effect<A, SlackCallFailure>,
  ) => Effect.Effect<A, SlackCallFailure | SlackTokenRevoked>;
  /** What every link does after its commit: the boundary, the bot (`inviter` invites it to a private channel), the history copy. */
  readonly afterLinked: (
    workspaceId: string,
    made: { readonly linkId: string; readonly historyCopyIds: ReadonlyArray<string> },
    inviter: WorkspaceMember | null,
  ) => Effect.Effect<void>;
  /** Deletes files' bytes, then their rows, now (`Slack.ts`'s `removeFiles` runs it after the work). */
  readonly removeFilesNow: (objects: ReadonlyArray<FileObjects>) => Effect.Effect<void>;
  readonly inBackground: (work: Effect.Effect<void>) => Effect.Effect<void>;
  readonly rowAfterChange: (
    member: WorkspaceMember,
    slackChannelRowId: string,
  ) => Effect.Effect<SlackChannel | null | undefined>;
  /** Tests name their own workspaces: test files share one Postgres. */
  readonly sweepOnly: ReadonlyArray<string> | undefined;
}): SlackAutoSync => {
  const { run, withBot } = deps;

  const memberOrNull = (workspaceId: string, userId: string | null) =>
    userId === null
      ? Effect.succeed(null)
      : run(findWorkspaceMember({ workspaceId, userId })).pipe(
          Effect.orElseSucceed((): WorkspaceMember | null => null),
        );

  const settle = (workspaceId: string): Effect.Effect<ReadonlyArray<SlackChange>> =>
    !deps.setUp
      ? Effect.succeed([])
      : Effect.gen(function* () {
          const settled = yield* run(
            settleSlackAutoSync({ workspaceId, limit: autoSyncPerRun, withBot }),
          );
          if (settled.made.length === 0) {
            return settled.held > 0 ? [{ workspaceId, linksChanged: false }] : [];
          }
          const notesFor = new Set<string>();
          for (const made of settled.made) {
            // The person who connected the workspace invites the bot to a private channel.
            yield* deps.afterLinked(
              workspaceId,
              made,
              yield* memberOrNull(workspaceId, made.connectorUserId),
            );
            for (const userId of made.addedUserIds) {
              notesFor.add(userId);
            }
          }
          return [
            {
              workspaceId,
              linksChanged: true,
              ...(notesFor.size === 0 ? {} : { notesFor: [...notesFor] }),
            },
          ];
        }).pipe(
          Effect.catch(() =>
            Effect.logWarning("Auto-syncing new Slack channels failed: a query failed.").pipe(
              Effect.as<ReadonlyArray<SlackChange>>([]),
            ),
          ),
        );

  const follow = (
    workspaceId: string,
    options: {
      readonly slackChannelId?: string;
      readonly judgedSlackUserId?: string;
      readonly joinedSlackUserId?: string;
    } = {},
  ): Effect.Effect<ReadonlyArray<SlackChange>> =>
    !deps.setUp
      ? Effect.succeed([])
      : run(followSlackAutoSyncMembers({ workspaceId, ...options })).pipe(
          Effect.map((followed): ReadonlyArray<SlackChange> => {
            if (followed.length === 0) {
              return [];
            }
            const notesFor = [
              ...new Set(
                followed.flatMap((entry) => [...entry.removedUserIds, ...entry.addedUserIds]),
              ),
            ];
            return [
              {
                workspaceId,
                linksChanged: false,
                notesFor,
                peopleChangedIn: followed.map((entry) => entry.channelId),
              },
            ];
          }),
          Effect.catch(() =>
            Effect.logWarning(
              "Following Slack's members of a channel auto-sync made failed: a query failed.",
            ).pipe(Effect.as<ReadonlyArray<SlackChange>>([])),
          ),
        );

  const channelCreated = (
    teamId: string,
    slackChannelId: string,
    creatorSlackUserId: string | undefined,
  ): Effect.Effect<ReadonlyArray<SlackChange>, WorkspacesUnavailable> =>
    Effect.gen(function* () {
      if (!deps.setUp) {
        return [];
      }
      const start = yield* run(startSlackChannelSeen({ teamId, slackChannelId })).pipe(
        Effect.catchTags(databaseFailures),
      );
      if (start === undefined) {
        return [];
      }
      const { workspaceId } = start;
      if (start.known) {
        return yield* settle(workspaceId);
      }
      const tokens = yield* run(listSlackReadTokens(workspaceId)).pipe(
        Effect.catchTags(databaseFailures),
      );
      // The creator's own account first: Slack says they are in it.
      const readers = [
        ...tokens.filter((entry) => entry.slackUserId === creatorSlackUserId),
        ...tokens.filter((entry) => entry.slackUserId !== creatorSlackUserId),
      ];
      for (const entry of readers.slice(0, channelInfoReadersAtMost)) {
        const answer = yield* deps
          .withReadToken(workspaceId, entry, (token) =>
            deps.slackApi.channelInfo(token, slackChannelId),
          )
          .pipe(Effect.result);
        if (Result.isFailure(answer)) {
          if (
            answer.failure instanceof SlackRateLimited ||
            answer.failure instanceof SlackUnavailable
          ) {
            break;
          }
          // A dead token was marked; another refusal: the next account asks.
          continue;
        }
        const info = answer.success;
        if (info.name === null) {
          // No name to make a channel of (its id is no name): the next read names it.
          yield* Effect.logInfo("A new Slack channel waits for the next read of the channels.");
          return [];
        }
        const saved = yield* run(
          saveSlackChannelSeen({
            workspaceId,
            teamId,
            startedAt: start.startedAt,
            channel: {
              slackChannelId,
              name: info.name,
              isPrivate: info.isPrivate,
              isShared: info.isShared,
              isArchived: info.isArchived,
              memberCount: null,
              createdSeconds: info.createdSeconds,
              creatorSlackUserId: info.creatorSlackUserId,
            },
            // Slack said the asking person is in it: their membership, as a page would.
            memberSlackUserId: info.isMember === true ? entry.slackUserId : null,
          }),
        ).pipe(Effect.catchTags(databaseFailures));
        return mergeChanges([
          ...(saved.saved ? [{ workspaceId, linksChanged: saved.linksChanged }] : []),
          ...(yield* settle(workspaceId)),
        ]);
      }
      yield* Effect.logInfo("A new Slack channel waits for the next read of the channels.");
      return [];
    });

  /**
   * One step of an Undo's removal: the files' bytes it marks go first,
   * then the next step (the hourly sweep's) finds their rows gone. Never
   * fails.
   */
  const continueRemoval = (removalId: string, batches: number): Effect.Effect<void> =>
    run(continueSlackAutoSyncRemoval({ removalId, batches })).pipe(
      Effect.flatMap((step) => deps.removeFilesNow(step.files)),
      Effect.catch(() =>
        Effect.logWarning("Removing a channel auto-sync made failed; the sweep goes on with it."),
      ),
    );

  const sweepScope = deps.sweepOnly === undefined ? {} : { onlyWorkspaceIds: deps.sweepOnly };

  return {
    settle,
    channelCreated,

    setAutoSync: (member, on) =>
      run(setSlackAutoSync(member, on)).pipe(
        Effect.catchTags({
          ...writeFailures,
          SlackChannelsNotConnected: () => Effect.fail(notConnected),
        }),
      ),

    list: (member) =>
      Effect.gen(function* () {
        // Only owners and admins, checked before anything settles.
        if (!canManageSlack(member.role)) {
          return yield* workspaceActionNotAllowed;
        }
        const changes = yield* settle(member.workspaceId);
        const lists = yield* run(listSlackAutoSyncChannels(member, { withBot })).pipe(
          Effect.catchTags({
            ...databaseFailures,
            WorkspaceRoleNotAllowed: writeFailures.WorkspaceRoleNotAllowed,
          }),
        );
        const list: SlackAutoSyncList = {
          _tag: "SlackAutoSyncList",
          held: lists.held,
          synced: lists.synced,
          ...(lists.heldPrivateUnseen > 0 ? { heldPrivateUnseen: lists.heldPrivateUnseen } : {}),
        };
        return { list, changes };
      }),

    follow,

    act: (member, slackChannelRowId, action) =>
      Effect.gen(function* () {
        // The role read with this request: nobody else makes Zeke call
        // Slack. The write checks it again, locked.
        if (!canManageSlack(member.role)) {
          return yield* workspaceActionNotAllowed;
        }
        if (!deps.setUp) {
          return yield* notSetUp;
        }
        if (action.kind === "undo") {
          const undone = yield* run(undoSlackAutoSync(member, slackChannelRowId)).pipe(
            Effect.catchTags({
              ...writeFailures,
              SlackAutoSyncMissing: () => Effect.fail(autoSyncNotFound),
              SlackAutoSyncKept: () => Effect.fail(autoSyncKept),
            }),
          );
          // The files' bytes, then a first step of the removal, after the answer.
          yield* deps.inBackground(
            deps
              .removeFilesNow(undone.files)
              .pipe(Effect.andThen(continueRemoval(undone.removalId, removalBatchesNow))),
          );
          return {
            made: null,
            undone: {
              channelId: undone.channelId,
              visibility: undone.visibility,
              removedUserIds: undone.removedUserIds,
            },
            channel: yield* deps.rowAfterChange(member, slackChannelRowId),
          } satisfies AutoSyncActed;
        }
        const made = yield* run(resolveHeldSlackChannel(member, slackChannelRowId, action)).pipe(
          Effect.catchTags({
            ...writeFailures,
            NoChannelAccess: () => Effect.fail(zekeChannelNotFound),
            SlackAutoSyncMissing: () => Effect.fail(autoSyncNotFound),
            SlackChannelMissing: () => Effect.fail(slackChannelNotFound),
            SlackLinkTaken: () => Effect.fail(linkTaken),
            SlackLinkNotPrivate: () => Effect.fail(linkNotPrivate),
            SlackLinkNotPublic: () => Effect.fail(linkNotPublic),
            ChannelArchived: () => Effect.fail(archivedChannelNotLinked),
            SlackLinkWidensAccess: (refusal) => Effect.fail(widensAccess(refusal.count)),
            // The request's Schema checks the name already.
            SlackChannelNameNotValid: () => Effect.fail(invalidChannelName),
            ChannelNameInUse: () => Effect.fail(nameTaken),
          }),
        );
        if (made !== null) {
          yield* deps.afterLinked(member.workspaceId, made, member);
        }
        return {
          made,
          undone: null,
          channel: yield* deps.rowAfterChange(member, slackChannelRowId),
        } satisfies AutoSyncActed;
      }),

    sweep: Effect.gen(function* () {
      if (!deps.setUp) {
        return [];
      }
      const workspaces = yield* run(
        listSlackAutoSyncWorkspaces({ limit: sweepWorkspaces, ...sweepScope }),
      ).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      const changes: Array<SlackChange> = [];
      for (const workspaceId of workspaces) {
        changes.push(...(yield* settle(workspaceId)));
        changes.push(...(yield* follow(workspaceId)));
      }
      const removals = yield* run(
        listSlackAutoSyncRemovals({ limit: sweepRemovals, ...sweepScope }),
      ).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      for (const removalId of removals) {
        yield* continueRemoval(removalId, removalBatchesInSweep);
      }
      yield* run(pruneSlackAutoSyncNotes(sweepScope)).pipe(Effect.ignore);
      return mergeChanges(changes);
    }),
  };
};
