import {
  type Database,
  type FileObjects,
  findSlackBotTarget,
  findSlackBotToken,
  findSlackLinkToRead,
  markSlackBotNotInChannel,
  slackBotCheckStart,
} from "@zeke/db";
import { Context, Effect, Option } from "effect";
import { deleteFileObjects } from "./files/fileRemoval.ts";
import { FileStore, fileKeys } from "./FileStore.ts";
import { MessageFiles } from "./MessageFiles.ts";
import { noPictureCache } from "./pictureCache.ts";
import { Rooms } from "./Rooms.ts";
import { RoutingNotes } from "./RoutingNotes.ts";
import { defaultPeopleReadSettings, makePeopleReader } from "./slack/peopleRead.ts";
import { makeSlackApi, SlackTokenRevoked, SlackUnavailable } from "./slack/slackApi.ts";
import { makeSlackAutoSync } from "./slack/slackAutoSync.ts";
import { makeBotMembership } from "./slack/slackBotMembership.ts";
import { makeReadAsBot } from "./slack/slackBotReads.ts";
import { makeSlackCallback } from "./slack/slackCallback.ts";
import { defaultChannelsReadSettings, makeChannelsReader } from "./slack/slackChannelsRead.ts";
import { makeSlackChannelsService } from "./slack/slackChannelsService.ts";
import { makeSlackConnectService } from "./slack/slackConnectService.ts";
import { makeSlackDmDiscovery } from "./slack/slackDmDiscovery.ts";
import { makeSlackDmPromotion } from "./slack/slackDmPromotion.ts";
import { makeSlackDmRemoval } from "./slack/slackDmRemoval.ts";
import { makeSlackDmSync } from "./slack/slackDmSync.ts";
import { makeSlackEmojiImport } from "./slack/slackEmojiImport.ts";
import { makeSlackTeamIconImport } from "./slack/slackTeamIcon.ts";
import { makeSlackFileDownloads } from "./slack/slackFileDownloads.ts";
import { slackFileReaderSources } from "./slack/slackFileReaders.ts";
import { makeSlackFiles } from "./slack/slackFiles.ts";
import { defaultHistorySettings, makeSlackHistory } from "./slack/slackHistory.ts";
import { makeSlackIcons } from "./slack/slackIcons.ts";
import { makeSlackInbound } from "./slack/slackInbound.ts";
import { makeSlackInbox } from "./slack/slackInbox.ts";
import { makeSlackLinkBoundary } from "./slack/slackLinkBoundary.ts";
import { makeModeratorSlackDelete } from "./slack/slackModeratorDeletes.ts";
import { makeSlackOutbound } from "./slack/slackOutbound.ts";
import { makeSlackPeopleService } from "./slack/slackPeopleService.ts";
import { makeSlackReadMarks } from "./slack/slackReadMarks.ts";
import type { SlackService } from "./slack/slackService.ts";
import { makeSlackSharedChannels } from "./slack/slackSharedChannels.ts";
import { makeSlackSweepService } from "./slack/slackSweepService.ts";
import { makeSlackTokenVault } from "./slack/slackTokenVault.ts";
import type { SlackFromDatabaseOptions } from "./slack/slackTypes.ts";
import { noPushWork } from "./push/pushJobs.ts";
import { unavailableSlack } from "./slack/slackUnavailable.ts";
import { tellCustomEmojiChanged } from "./tellRooms.ts";
import { databaseFailures, runOn } from "./Workspaces.ts";

export type {
  SlackCallbackOutcome,
  SlackChange,
  SlackChannelCreated,
  SlackSetUp,
} from "./slack/slackTypes.ts";
export { boundaryReadersAtMost, boundaryReadersOf } from "./slack/slackLinkBoundary.ts";
export { revokeRetrySeconds } from "./slack/slackTokenVault.ts";

/**
 * The Slack bridge's server side: a workspace's connection and the steps
 * that make and end it (`slackConnections.ts` in `@zeke/db` says the
 * rules), Slack's signed events, and the sweep. `Server.ts` picks the
 * implementation, and tests provide their own Slack (`test/fakeSlack.ts`).
 * Failed queries are logged by category only (`databaseFailures`), failed
 * Slack calls by tag.
 */
export class Slack extends Context.Service<Slack, SlackService>()("@zeke/server/Slack") {
  /** For a server without a database: nothing is set up, and nothing can be read. */
  static readonly unavailable = Slack.of(unavailableSlack);

  /**
   * For a server with a database. `setUp` is `undefined` when the Slack
   * app's secrets are not set: the connection still reads (as not
   * available), and nobody can connect. `fetch` reaches Slack. `rooms`
   * runs work after the current request (`Rooms.inBackground`) and tells
   * a workspace's room `SlackChanged` for a change no route made (a token
   * found dead), and the consumer's writes. `peopleRead` paces reads of
   * Slack's people (tests make it instant).
   */
  static readonly fromDatabase = (
    database: Database["Service"],
    options: SlackFromDatabaseOptions,
  ) => {
    const run = runOn(database);
    const { setUp, rooms } = options;
    const inBackground = rooms.inBackground;
    /** Tells the workspace's room `SlackChanged`, after the request. */
    const tellChanged = (workspaceId: string, linksChanged: boolean) =>
      inBackground(rooms.tell(workspaceId, { kind: "SlackChanged", linksChanged }));
    /**
     * A change of the Zeke Sync bot (its state, or where it is): with
     * `SLACK_BOT=on` the channel list says it (`botPosts`), so the apps
     * read that again too (`linksChanged`); with it off, as before.
     */
    const botChangesLinks = setUp?.botOn === true;
    /** Whether the workspace's linked rows say where the bot stands: `SLACK_BOT=on`. */
    const withBot = setUp?.botOn === true;
    const tellBotChanged = (workspaceId: string) => tellChanged(workspaceId, botChangesLinks);
    const slackApi = makeSlackApi(options.fetch);
    const icons = makeSlackIcons({
      run,
      fetch: options.fetch,
      cache: options.iconCache ?? noPictureCache,
      inBackground: options.rooms.inBackground,
    });

    const tokens = makeSlackTokenVault({
      run,
      setUp,
      publicOrigin: options.publicOrigin,
      slackApi,
      inBackground,
      tellChanged,
      tellBotChanged,
      sweepOnly: options.sweepOnly,
    });

    /**
     * A read as the bot, first, in a linked channel it is in
     * (`slack/slackBotReads.ts`); `None` leaves it to people's tokens.
     */
    const readAsBot = makeReadAsBot({
      botOn: withBot,
      run,
      withBotToken: tokens.withBotToken,
      // A bot noted out of a channel: the channel list's `botPosts` may change.
      tellChanged: tellBotChanged,
    });

    const botMembership = makeBotMembership({
      botOn: withBot,
      run,
      slackApi,
      withBotToken: tokens.withBotToken,
      withAccountToken: tokens.withAccountToken,
    });

    const linkBoundary = makeSlackLinkBoundary({
      run,
      slackApi,
      withBot,
      botChangesLinks,
      withReadToken: tokens.withReadToken,
      readAsBot,
      botMembership,
      enqueueHistory: options.work.enqueueHistory,
    });

    const store = options.fileStore ?? FileStore.unavailable;
    const messageFiles = MessageFiles.fromDatabase(database);
    /**
     * Deletes the bytes of files a write marked `removing`, then their
     * rows, after the current work (`Rooms.inBackground`); the files sweep
     * finishes a removal that fails.
     */
    const removeFilesNow = (objects: ReadonlyArray<FileObjects>) =>
      objects.length === 0
        ? Effect.void
        : deleteFileObjects(store, messageFiles, objects).pipe(
            Effect.flatMap(({ deleted }) => messageFiles.forget(deleted)),
            Effect.asVoid,
            Effect.catchCause(() =>
              Effect.logWarning("Removing Slack files' bytes failed; the sweep will."),
            ),
          );
    const removeFiles = (objects: ReadonlyArray<FileObjects>) =>
      objects.length === 0 ? Effect.void : inBackground(removeFilesNow(objects));

    const autoSync = makeSlackAutoSync({
      run,
      setUp: setUp !== undefined,
      withBot,
      slackApi,
      withReadToken: tokens.withReadToken,
      afterLinked: linkBoundary.afterLinked,
      removeFilesNow,
      inBackground,
      rowAfterChange: linkBoundary.rowAfterChange,
      sweepOnly: options.sweepOnly,
    });

    const channelsReader = makeChannelsReader({
      run,
      slackApi,
      withToken: tokens.withReadToken,
      settings: options.channelsRead ?? defaultChannelsReadSettings,
      afterWholeRead: botMembership.readBotChannels,
    });

    const channelsService = makeSlackChannelsService({
      run,
      setUp,
      withBot,
      channelsReader,
      autoSync,
      botMembership,
      linkBoundary,
    });

    const inbound = makeSlackInbound({
      run,
      slackApi,
      withReaderToken: tokens.withReadToken,
      readAsBot,
      botOn: withBot,
      rooms,
      enqueueFiles: options.work.enqueueSlackFiles,
      enqueuePush: (options.push ?? noPushWork).enqueue,
      removeFiles,
      linkPreviews: options.linkPreviews,
      channelMadePrivate: (teamId, slackChannelId, eventTime) =>
        channelsService
          .channelChanged(teamId, { kind: "madePrivate", slackChannelId }, eventTime)
          .pipe(
            Effect.flatMap((changes) =>
              Effect.forEach(
                changes,
                ({ workspaceId, linksChanged }) =>
                  rooms.tell(workspaceId, { kind: "SlackChanged", linksChanged }),
                { discard: true },
              ),
            ),
          ),
    });

    const outbound = makeSlackOutbound({
      run,
      slackApi,
      rooms,
      withJobToken: tokens.withJobToken,
      identity: tokens.botPostIdentity,
      readAsBot,
      botCheckStart: run(slackBotCheckStart),
      botNotInChannel: (job, linked, input) =>
        Effect.gen(function* () {
          const changed = yield* run(
            markSlackBotNotInChannel({
              workspaceId: job.workspaceId,
              slackChannelId: linked.slackChannelId,
              botUserId: job.slackUserId,
              startedAt: input.startedAt,
            }),
          );
          if (changed) {
            yield* tellBotChanged(job.workspaceId);
          }
          if (!input.join) {
            return false;
          }
          const target = yield* run(
            findSlackBotTarget({ workspaceId: job.workspaceId, linkId: linked.linkId }),
          );
          // A private channel is never joined, nor one someone took the bot out of.
          if (target === undefined || target.isPrivate || target.botRemoved) {
            return false;
          }
          const tried = yield* botMembership.ensure(target, null, { recheck: true });
          if (tried.changed) {
            yield* tellBotChanged(job.workspaceId);
          }
          const after = yield* run(
            findSlackBotTarget({ workspaceId: job.workspaceId, linkId: linked.linkId }),
          );
          return after?.botMember === true;
        }).pipe(
          Effect.catch(() =>
            Effect.logWarning("Zeke Sync could not be put back in a linked channel.").pipe(
              Effect.as(false),
            ),
          ),
        ),
      enqueue: (jobIds) => options.work.enqueueOutbound(jobIds),
      enqueueUploads: (jobIds) => options.work.enqueueSlackUploads(jobIds),
      readFile: (workspaceId, fileId) => store.read(fileKeys(workspaceId, fileId).file, undefined),
    });

    const deleteForModerator = makeModeratorSlackDelete({
      setUp: setUp !== undefined,
      run: (query) => run(query).pipe(Effect.catchTags(databaseFailures)),
      slackApi,
      withAccountToken: tokens.withAccountToken,
      withBotToken: tokens.withBotToken,
      botCheckStart: run(slackBotCheckStart).pipe(Effect.catchTags(databaseFailures)),
      botNotInChannel: (input) =>
        Effect.gen(function* () {
          const bot = yield* run(findSlackBotToken(input.workspaceId));
          if (bot === undefined) {
            return;
          }
          const changed = yield* run(
            markSlackBotNotInChannel({ ...input, botUserId: bot.botUserId }),
          );
          if (changed) {
            yield* tellBotChanged(input.workspaceId);
          }
        }).pipe(
          Effect.catch(() =>
            Effect.logWarning("Noting Zeke Sync out of a linked Slack channel failed."),
          ),
        ),
    });

    const readMarks = makeSlackReadMarks({
      run,
      slackApi,
      work: options.work,
      readMarksOn: setUp?.askReadMarks === true,
      withMarkToken: (key, token, call) =>
        setUp === undefined
          ? Effect.fail(new SlackTokenRevoked())
          : tokens.withStoredToken(
              setUp.tokenKeyBytes,
              { workspaceId: key.workspaceId, userId: key.userId },
              token,
              call,
            ),
      tellChanged: (workspaceId) => tellChanged(workspaceId, false),
      ...(options.sweepOnly === undefined ? {} : { sweepOnly: options.sweepOnly }),
      ...(options.readsFromSlackBudgetMillis === undefined
        ? {}
        : { readsFromSlackBudgetMillis: options.readsFromSlackBudgetMillis }),
    });

    const inbox = makeSlackInbox({
      run,
      work: options.work,
      rooms,
      take: inbound.take,
      authorsPassRows: options.authorsPassRows,
      sweepOnly: options.sweepOnly,
    });

    const history = makeSlackHistory({
      run,
      slackApi,
      rooms: options.rooms,
      reading: inbound.reading,
      enqueueLive: options.work.enqueue,
      enqueueFiles: options.work.enqueueSlackFiles,
      settings: options.history ?? defaultHistorySettings,
    });

    const files = makeSlackFiles({
      run,
      slackApi,
      rooms,
      store,
      readSlack: inbound.reading.readSlack,
      removeFiles,
      ...(options.fileCopy === undefined ? {} : { timing: options.fileCopy }),
    });

    const ownSources = slackFileReaderSources({
      run,
      withReadToken: tokens.withReadToken,
      readAsBot: withBot ? readAsBot : null,
    });
    const fileDownloads = makeSlackFileDownloads({
      run,
      slackApi,
      sources: options.fileReaderSources?.(ownSources) ?? ownSources,
      ...(options.fileDownload === undefined ? {} : { timing: options.fileDownload }),
    });

    const emojiImports = makeSlackEmojiImport({
      run,
      slackApi,
      store: options.fileStore,
      withMemberToken:
        setUp === undefined
          ? undefined
          : (member, token, call) =>
              tokens.withStoredToken(setUp.tokenKeyBytes, member, token, call),
      enqueue: options.work.enqueueEmojiImport,
      tellChanged: (workspaceId) =>
        tellCustomEmojiChanged(workspaceId).pipe(Effect.provideService(Rooms, rooms)),
    });

    const dmSync = makeSlackDmSync({ run });
    const sharedChannels = makeSlackSharedChannels({
      run,
      setUp,
      withBot,
      slackApi,
      withAccountToken: tokens.withAccountToken,
      withBotToken: tokens.withBotToken,
    });
    const routingNotes = RoutingNotes.fromDatabase(database);

    const readDmBoundary = ({ workspaceId, linkId }: { workspaceId: string; linkId: string }) =>
      run(findSlackLinkToRead({ workspaceId, linkId })).pipe(
        Effect.flatMap((link) =>
          link === undefined ? Effect.void : linkBoundary.readBoundary(link),
        ),
        Effect.catch(() =>
          Effect.logWarning(
            "Reading a newly linked Slack DM's boundary failed; the sweep will retry.",
          ),
        ),
        Effect.asVoid,
      );
    const dmDiscovery = makeSlackDmDiscovery({
      api: slackApi,
      run,
      withToken: (owner, token, call) =>
        setUp === undefined
          ? Effect.fail(new SlackUnavailable())
          : tokens.withStoredToken(setUp.tokenKeyBytes, owner, token, call),
      readBoundary: readDmBoundary,
      enqueueHistory: options.work.enqueueHistory,
      rooms,
      routingNotes,
    });
    const dmPromotion = makeSlackDmPromotion({
      run,
      rooms,
      routingNotes,
      readBoundary: readDmBoundary,
      enqueueHistory: options.work.enqueueHistory,
      removeFilesNow,
      enqueuePromotion: options.work.enqueueDmPromotion,
    });

    /**
     * Sends the live queue a pass of the authors' rewrite for the
     * workspace, after a write that may have changed someone's match: a
     * pass with nothing to do is one indexed read.
     */
    const authorsSoon = (workspaceId: string) => options.work.enqueueAuthors([workspaceId]);

    const afterMatchChanged = (workspaceId: string) =>
      authorsSoon(workspaceId).pipe(
        Effect.andThen(inBackground(dmPromotion.promoteAfterMatch(workspaceId))),
      );

    const dmRemoval = makeSlackDmRemoval({
      run,
      removeFilesNow,
      enqueueRemoval: options.work.enqueueDmRemoval,
      rooms,
      routingNotes,
    });

    const peopleReader = makePeopleReader({
      run,
      slackApi,
      withToken: tokens.withReadToken,
      settings: options.peopleRead ?? defaultPeopleReadSettings,
    });

    const peopleService = makeSlackPeopleService({
      run,
      setUp,
      slackApi,
      peopleReader,
      authorsSoon,
      afterMatchChanged,
      readChannelsSoon: channelsService.readChannelsSoon,
    });

    const completeCallback = makeSlackCallback({
      run,
      setUp,
      publicOrigin: options.publicOrigin,
      slackApi,
      keyOf: tokens.keyOf,
      queueGrant: tokens.queueGrant,
    });

    const connectService = makeSlackConnectService({
      run,
      setUp,
      publicOrigin: options.publicOrigin,
      withBot,
      botChangesLinks,
      inBackground,
      tokens,
      readPeopleSoon: peopleService.readPeopleSoon,
      readChannelsSoon: channelsService.readChannelsSoon,
      addApprovedBot: linkBoundary.addApprovedBot,
      afterMatchChanged,
      runDmDiscoveryForMember: (target) => dmDiscovery.runForMember(target).pipe(Effect.asVoid),
      enqueueDmRemoval: options.work.enqueueDmRemoval,
      importTeamIcon: makeSlackTeamIconImport({
        run,
        slackApi,
        store,
        withAccountToken: tokens.withAccountToken,
      }),
    });

    const sweepService = makeSlackSweepService({
      run,
      setUp,
      withBot,
      botChangesLinks,
      work: options.work,
      sweepOnly: options.sweepOnly,
      revokeQueued: () => tokens.revokeQueued(),
      peopleReader,
      channelsReader,
      authorsSoon,
      autoSync,
      linkBoundary,
      historyPickUp: history.pickUp,
      sweepEmojiImports: emojiImports.sweep,
      sweepDmDiscovery: dmDiscovery.sweep,
      sweepDmPromotions: dmPromotion.sweepPromotions,
      sweepDmMerges: dmPromotion.sweepMerges,
      sweepDmRemoval: dmRemoval.sweep,
    });

    return Slack.of({
      available: setUp !== undefined,
      connection: connectService.connection,
      startConnect: connectService.startConnect,
      completeCallback,
      finish: connectService.finish,
      disconnect: connectService.disconnect,
      revokeQueuedSoon: tokens.revokeQueuedSoon,
      disconnectOwn: connectService.disconnectOwn,
      people: peopleService.people,
      picture: peopleService.picture,
      matchPerson: peopleService.matchPerson,
      refreshPeople: peopleService.refreshPeople,
      channels: channelsService.channels,
      link: channelsService.link,
      botOn: withBot,
      icon: (token) => (withBot ? icons.icon(token) : Effect.succeed(Option.none())),
      addBot: channelsService.addBot,
      unlink: channelsService.unlink,
      linkChoices: channelsService.linkChoices,
      setAutoSync: autoSync.setAutoSync,
      autoSyncList: autoSync.list,
      autoSyncAct: autoSync.act,
      zekeWroteIn: channelsService.zekeWroteIn,
      channelChanged: channelsService.channelChanged,
      personChanged: peopleService.personChanged,
      matchJoinedMember: (workspaceId, userId) =>
        inBackground(peopleService.matchJoinedMember(workspaceId, userId)),
      withAccountToken: tokens.withAccountToken,
      withBotToken: tokens.withBotToken,
      deleteForModerator,
      isSigned: connectService.isSigned,
      tokensRevoked: connectService.tokensRevoked,
      appUninstalled: connectService.appUninstalled,
      ...inbox,
      sweepInbox: inbox.sweepInbox.pipe(Effect.andThen(readMarks.sweep)),
      takeOutbound: outbound.take,
      sendToSlack: (jobIds) => options.work.enqueueOutbound(jobIds),
      markReadInSlack: readMarks.markSoon,
      readFromSlack: (member, admit) =>
        setUp === undefined
          ? Effect.succeed({ checked: 0, moved: [] })
          : readMarks.readFromSlack(member, admit).pipe(Effect.catchTags(databaseFailures)),
      takeReadMarks: readMarks.take,
      takeHistoryStep: (copyId) =>
        history
          .step(copyId)
          .pipe(
            Effect.tap((result) =>
              result.kind === "ended" ? dmPromotion.copyEnded(copyId) : Effect.void,
            ),
          ),
      takeFileStep: files.step,
      takeUploadStep: outbound.takeUploads,
      fileRemovedInSlack: files.removedInSlack,
      downloadFile: fileDownloads.downloadFile,
      sweepHistory: sweepService.sweepHistory,
      emojiImport: emojiImports.status,
      startEmojiImport: emojiImports.start,
      takeEmojiImportStep: emojiImports.step,
      setAllowDmSync: dmSync.setAllow,
      startDmSync: (member) =>
        dmSync
          .start(member)
          .pipe(
            Effect.tap(({ activated }) =>
              activated
                ? inBackground(
                    dmDiscovery
                      .runForMember({ workspaceId: member.workspaceId, userId: member.userId })
                      .pipe(Effect.asVoid),
                  )
                : Effect.void,
            ),
          ),
      stopDmSync: (member, stopOptions) =>
        dmSync
          .stop(member, stopOptions)
          .pipe(
            Effect.tap(({ removing }) =>
              removing
                ? options.work.enqueueDmRemoval([
                    { workspaceId: member.workspaceId, userId: member.userId },
                  ])
                : Effect.void,
            ),
          ),
      stopChannelDmSync: dmSync.stopChannel,
      resumeChannelDmSync: (access) =>
        dmSync.resumeChannel(access).pipe(
          Effect.tap((resumed) => {
            if (!resumed.changed) {
              return Effect.void;
            }
            const copyIds = [
              ...resumed.resumedCopyIds,
              ...(resumed.copyId === null ? [] : [resumed.copyId]),
            ];
            return resumed.needsBoundary || copyIds.length > 0
              ? inBackground(
                  Effect.gen(function* () {
                    if (resumed.needsBoundary) {
                      yield* readDmBoundary({
                        workspaceId: access.workspaceId,
                        linkId: resumed.linkId,
                      });
                    }
                    if (copyIds.length > 0) {
                      yield* options.work.enqueueHistory(copyIds);
                    }
                  }),
                )
              : Effect.void;
          }),
        ),
      takeDmRemovalStep: dmRemoval.step,
      discoverUnseenDm: dmDiscovery.discoverUnseenDm,
      takeDmPromotionStep: dmPromotion.takePromotionStep,
      setSharedChannels: sharedChannels.setEnabled,
      createSharedChannel: sharedChannels.create,
      sharedInviteResolved: sharedChannels.inviteResolved,
      sweep: sweepService.sweep,
    });
  };
}
