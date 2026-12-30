import {
  applySlackChannelEvent,
  type ChannelAccess,
  endsAutoSyncUndo,
  findSlackBotTarget,
  findSlackBotToken,
  findSlackChannelRow,
  linkSlackChannel,
  listSlackChannels,
  listSlackLinkChoices,
  type SlackChannelEvent,
  unlinkSlackChannel,
  type WorkspaceMember,
} from "@zeke/db";
import {
  ChannelNameTaken,
  type LinkSlackChannelRequest,
  SlackLinkNotFound,
  type WorkspacesUnavailable,
} from "@zeke/shared/Server";
import { canManageSlack } from "@zeke/shared/workspacePermissions";
import { Effect, Option } from "effect";
import { databaseFailures, workspaceActionNotAllowed, writeFailures } from "../Workspaces.ts";
import { decodeChannelsCursor, encodeChannelsCursor } from "./channelsCursor.ts";
import { mergeChanges, type SlackAutoSync } from "./slackAutoSync.ts";
import type { BotMembership } from "./slackBotMembership.ts";
import type { ChannelsReader } from "./slackChannelsRead.ts";
import type { SlackLinkBoundary } from "./slackLinkBoundary.ts";
import {
  archivedChannelNotLinked,
  linkNotPrivate,
  linkNotPublic,
  linkTaken,
  notSetUp,
  slackChannelNotFound,
  zekeChannelNotFound,
} from "./slackRefusals.ts";
import {
  backgroundReadBudget,
  type RunDatabase,
  type SlackChange,
  type SlackChannelCreated,
  type SlackSetUp,
} from "./slackTypes.ts";

/**
 * Slack Channels tab operations and channel webhook orchestration: listing
 * channels, link choices, linking/unlinking, adding Zeke Sync to a link,
 * ending auto-sync Undo on Zeke writes, and applying channel events.
 */

const linkNotFound = new SlackLinkNotFound({ message: "That channel is no longer linked." });

const channelNameTaken = new ChannelNameTaken({
  message: "Every name Zeke tried for the new channel is taken. Link an existing channel instead.",
});

export interface SlackChannelsServiceDeps {
  readonly run: RunDatabase;
  readonly setUp: SlackSetUp | undefined;
  readonly withBot: boolean;
  readonly channelsReader: ChannelsReader;
  readonly autoSync: SlackAutoSync;
  readonly botMembership: BotMembership;
  readonly linkBoundary: Pick<SlackLinkBoundary, "afterLinked" | "rowAfterChange">;
}

export const makeSlackChannelsService = (deps: SlackChannelsServiceDeps) => {
  const { run, setUp, withBot, channelsReader, autoSync, botMembership, linkBoundary } = deps;

  /**
   * A read of the workspace's channels after a request, within the
   * background's time, then auto-sync (`autoSync.settle`), which may
   * link what the read found, and the private channels it made follow
   * any departure not applied yet (`autoSync.follow`): answers the
   * changes to tell.
   */
  const readChannelsSoon = (workspaceId: string): Effect.Effect<ReadonlyArray<SlackChange>> =>
    setUp === undefined
      ? Effect.succeed([])
      : Effect.gen(function* () {
          const read = yield* channelsReader.read(workspaceId, backgroundReadBudget);
          return mergeChanges([
            ...(read.ended || read.linksChanged
              ? [{ workspaceId, linksChanged: read.linksChanged }]
              : []),
            ...(yield* autoSync.settle(workspaceId)),
            ...(yield* autoSync.follow(workspaceId)),
          ]);
        });

  /** One of Slack's channel events (the service's `channelChanged`). */
  const channelChanged = (
    teamId: string,
    event: SlackChannelEvent | SlackChannelCreated,
    eventTime: number | null,
  ): Effect.Effect<ReadonlyArray<SlackChange>, WorkspacesUnavailable> =>
    Effect.gen(function* () {
      if (event.kind === "created") {
        return yield* autoSync.channelCreated(
          teamId,
          event.slackChannelId,
          event.creatorSlackUserId,
        );
      }
      // With `SLACK_BOT=off` the bot's Slack user is a stranger's, as before the bot.
      const outcome = yield* run(applySlackChannelEvent({ teamId, event, eventTime, withBot }));
      if (outcome === undefined) {
        return [];
      }
      const { workspaceId } = outcome;
      const changed =
        outcome.changed || outcome.linksChanged
          ? [{ workspaceId, linksChanged: outcome.linksChanged }]
          : [];
      // A read when one is due, which settles auto-sync after; else
      // auto-sync alone (a join of the person who connected).
      const readOrSettled = outcome.readDue
        ? yield* readChannelsSoon(workspaceId)
        : yield* autoSync.settle(workspaceId);
      // Slack said who is in a channel: the private channels auto-sync
      // made follow it, after the read a join to a linked channel makes
      // due (which writes the membership).
      const membership =
        event.kind === "memberJoined" || event.kind === "memberLeft"
          ? yield* autoSync.follow(workspaceId, {
              slackChannelId: event.slackChannelId,
              // A member event judges only its own person.
              judgedSlackUserId: event.slackUserId,
              ...(event.kind === "memberJoined" ? { joinedSlackUserId: event.slackUserId } : {}),
            })
          : [];
      return mergeChanges([...changed, ...readOrSettled, ...membership]);
    }).pipe(Effect.catchTags(databaseFailures));

  const channels = (
    member: WorkspaceMember,
    input: { readonly query: string; readonly cursor: string | null; readonly limit: number },
  ) =>
    Effect.gen(function* () {
      const after = yield* decodeChannelsCursor(input.cursor);
      const page = yield* run(
        listSlackChannels(member, { query: input.query, after, limit: input.limit, withBot }),
      ).pipe(
        Effect.catchTags({
          ...databaseFailures,
          WorkspaceRoleNotAllowed: writeFailures.WorkspaceRoleNotAllowed,
        }),
      );
      return {
        _tag: "SlackChannelsPage" as const,
        channels: page.channels,
        nextCursor: page.next === null ? null : encodeChannelsCursor(page.next),
      };
    });

  const link = (member: WorkspaceMember, request: LinkSlackChannelRequest) =>
    Effect.gen(function* () {
      // The role read with this request: nobody else makes Zeke call
      // Slack. The write checks it again, locked.
      if (!canManageSlack(member.role)) {
        return yield* workspaceActionNotAllowed;
      }
      if (setUp === undefined) {
        return yield* notSetUp;
      }
      const made = yield* run(
        linkSlackChannel(member, {
          slackChannelRowId: request.slackChannelId,
          target: request.target,
        }),
      ).pipe(
        Effect.catchTags({
          ...writeFailures,
          NoChannelAccess: () => Effect.fail(zekeChannelNotFound),
          SlackChannelMissing: () => Effect.fail(slackChannelNotFound),
          SlackLinkTaken: () => Effect.fail(linkTaken),
          SlackLinkNotPrivate: () => Effect.fail(linkNotPrivate),
          // Only auto-sync's "Link to it" asks for the same visibility.
          SlackLinkNotPublic: () => Effect.fail(linkNotPublic),
          ChannelArchived: () => Effect.fail(archivedChannelNotLinked),
          ChannelNameInUse: () => Effect.fail(channelNameTaken),
        }),
      );
      // The person who linked invites the bot to a private channel.
      yield* linkBoundary.afterLinked(member.workspaceId, made, member);
      return {
        ...made,
        channel: yield* linkBoundary.rowAfterChange(member, request.slackChannelId),
      };
    });

  const addBot = (member: WorkspaceMember, linkId: string) =>
    Effect.gen(function* () {
      // With `SLACK_BOT=off` the same answer for every member, before
      // anything else is asked.
      if (!withBot) {
        return Option.none();
      }
      // The role read with this request; the bot is put back only by
      // an owner's or admin's press.
      if (!canManageSlack(member.role)) {
        return yield* workspaceActionNotAllowed;
      }
      const ready = yield* run(findSlackBotToken(member.workspaceId)).pipe(
        Effect.catchTags(databaseFailures),
      );
      if (ready === undefined) {
        return Option.none();
      }
      const target = yield* run(
        findSlackBotTarget({ workspaceId: member.workspaceId, linkId }),
      ).pipe(Effect.catchTags(databaseFailures));
      if (target === undefined) {
        return yield* linkNotFound;
      }
      // A row the tab does not list for them (a private channel they
      // are not in, in Slack or in its Zeke channel): the same answer
      // as a link that is not there, and nothing written.
      const seen = yield* run(findSlackChannelRow(member, target.slackChannelRowId)).pipe(
        Effect.catchTags(databaseFailures),
      );
      if (seen === undefined) {
        return yield* linkNotFound;
      }
      yield* botMembership.ensure(target, member, { force: true });
      const channel = yield* linkBoundary.rowAfterChange(member, target.slackChannelRowId);
      return Option.some({ channel: channel ?? null });
    });

  const unlink = (member: WorkspaceMember, linkId: string) =>
    Effect.gen(function* () {
      const ended = yield* run(unlinkSlackChannel(member, linkId)).pipe(
        Effect.catchTags({
          ...writeFailures,
          SlackLinkMissing: () => Effect.fail(linkNotFound),
        }),
      );
      return {
        ...ended,
        channel: yield* linkBoundary.rowAfterChange(member, ended.slackChannelRowId),
      };
    });

  const linkChoices = (member: WorkspaceMember, slackChannelId: string) =>
    run(listSlackLinkChoices(member, slackChannelId)).pipe(
      Effect.map((list) => ({ _tag: "SlackLinkChoices" as const, channels: list })),
      Effect.catchTags({
        ...databaseFailures,
        WorkspaceRoleNotAllowed: writeFailures.WorkspaceRoleNotAllowed,
        SlackChannelMissing: () => Effect.fail(slackChannelNotFound),
      }),
    );

  const zekeWroteIn = (access: ChannelAccess) =>
    run(endsAutoSyncUndo(access)).pipe(
      Effect.map((ended): ReadonlyArray<SlackChange> =>
        ended ? [{ workspaceId: access.workspaceId, linksChanged: false }] : [],
      ),
      Effect.orElseSucceed((): ReadonlyArray<SlackChange> => []),
    );

  return {
    readChannelsSoon,
    channelChanged,
    channels,
    link,
    addBot,
    unlink,
    linkChoices,
    zekeWroteIn,
  };
};
