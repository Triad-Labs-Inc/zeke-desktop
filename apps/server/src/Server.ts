import * as Cloudflare from "@alchemy.run/cloudflare";
import { makeAuthDatabase, makeDatabase } from "@zeke/db";
import { RuntimeContext } from "alchemy";
import { Config, Context, Effect } from "effect";
import { Analytics, reportDefects } from "./analytics/Analytics.ts";
import { readAnalyticsSetUp } from "./analytics/analyticsSetUp.ts";
import { IngestProxy, type IngestProxyService } from "./analytics/ingestProxy.ts";
import { makePostHogAnalytics } from "./analytics/postHogAnalytics.ts";
import { AnalyticsPreferences } from "./AnalyticsPreferences.ts";
import { AndroidAssetLinks, readAndroidAssetLinks } from "./androidAssetLinks.ts";
import { AppleAppSiteAssociation, readAppleAppSiteAssociation } from "./appleAppSiteAssociation.ts";
import { Auth } from "./Auth.ts";
import { authFromBetterAuth, makeBetterAuth } from "./betterAuth.ts";
import { Channels } from "./Channels.ts";
import { Conversations } from "./Conversations.ts";
import { CustomEmoji } from "./CustomEmoji.ts";
import { DatabaseHealth } from "./DatabaseHealth.ts";
import { DocMedia } from "./DocMedia.ts";
import { DocRooms } from "./DocRooms.ts";
import { Docs } from "./Docs.ts";
import { docRoomsFromNamespace } from "./docs/cloudflareDocRooms.ts";
import DocRoom from "./docs/DocRoom.ts";
import {
  connectDocProjectionQueue,
  connectDocProjectionWriter,
  consumeDocProjectionQueue,
  type DocProjectionOutcome,
} from "./docs/docProjectionQueue.ts";
import { makeDocProjection } from "./docs/docProjectionService.ts";
import { Downloads } from "./Downloads.ts";
import { connectReleaseDownloads } from "./downloads/releasesBucket.ts";
import { Email } from "./email/Email.ts";
import { readEmailSetUp } from "./email/emailSetUp.ts";
import { makePostHogEmail } from "./email/postHogEmail.ts";
import { sweepFiles, sweepSchedule } from "./files/fileRemoval.ts";
import { runSweepsApart } from "./hourlySweeps.ts";
import { hourlyCallBudget, makeSweepBudget } from "./sweepBudget.ts";
import { connectMessageFiles } from "./files/messageFilesBucket.ts";
import { FileStore } from "./FileStore.ts";
import { handleRequest } from "./handleRequest.ts";
import { Invites } from "./Invites.ts";
import { roomsFromNamespace } from "./live/cloudflareRooms.ts";
import Room from "./live/Room.ts";
import { Members } from "./Members.ts";
import { MessageFiles } from "./MessageFiles.ts";
import { Messages } from "./Messages.ts";
import { Inbox } from "./Inbox.ts";
import { Pins } from "./Pins.ts";
import { SavedItems } from "./SavedItems.ts";
import { savedReminderSchedule, savedReminderSweep } from "./savedReminderSweep.ts";
import { Search } from "./Search.ts";
import { Spaces } from "./Spaces.ts";
import { NotificationSettings } from "./NotificationSettings.ts";
import { readPublicOrigin } from "./publicOrigin.ts";
import { Push } from "./Push.ts";
import { makeApnsClient } from "./push/apnsClient.ts";
import { readApnsSetUp } from "./push/apnsSetUp.ts";
import { makeFcmClient } from "./push/fcmClient.ts";
import { readFcmSetUp } from "./push/fcmSetUp.ts";
import { noPushWork, type PushWork } from "./push/pushJobs.ts";
import { connectPushQueue, consumePushQueue } from "./push/pushQueue.ts";
import { makePushDelivery, type PushResult } from "./push/pushService.ts";
import { PushDevices } from "./PushDevices.ts";
import { HttpRateLimit, makeCloudflareHttpRateLimit, rateLimitTierConfigs } from "./RateLimit.ts";
import { Rooms } from "./Rooms.ts";
import { RoutingNotes } from "./RoutingNotes.ts";
import { abandonedPublishesSweep, spacesSweep } from "./spacesSweep.ts";
import { tellSlackChange } from "./tellRooms.ts";
import {
  type ConnectedServerDatabase,
  connectServerDatabase,
  planDatabaseKind,
  productionWorkerPlacement,
} from "./serverDatabase.ts";
import { Slack } from "./Slack.ts";
import { connectSlackHistoryQueue, consumeSlackHistoryQueue } from "./slack/slackHistoryQueue.ts";
import { connectSlackLiveQueue, consumeSlackLiveQueue } from "./slack/slackLiveQueue.ts";
import type { PictureCache } from "./pictureCache.ts";
import { LinkPreviews } from "./LinkPreviews.ts";
import { makeRetentionSweep, noRetentionSweep } from "./messageRetentionSweep.ts";
import { dnsOverHttpsResolver } from "./linkPreviews/dnsOverHttps.ts";
import { readSlackSetUp } from "./slack/slackSetUp.ts";
import { noSlackWork, type SlackWork } from "./slack/slackWork.ts";
import { runOn, Workspaces } from "./Workspaces.ts";

/**
 * The sign-in secrets, from Infisical (see `alchemy.run.ts`). Reading a
 * Config here binds it to the Worker as a secret, so only a Worker with a
 * database gets them, and a stage without one needs none. A missing secret
 * fails `alchemy dev`, and fails a `prod` plan or deploy before anything
 * changes: there is no default.
 */
const readSignInSecrets = Effect.gen(function* () {
  return {
    betterAuthSecret: yield* Config.Redacted("BETTER_AUTH_SECRET"),
    googleClientId: yield* Config.Redacted("GOOGLE_CLIENT_ID"),
    googleClientSecret: yield* Config.Redacted("GOOGLE_CLIENT_SECRET"),
  };
});

/**
 * Cloudflare's cache of the data centre running the request
 * (`caches.default`, https://developers.cloudflare.com/workers/runtime-apis/cache/),
 * in front of Google for the bot posts' icons, and of other sites for
 * link previews' pictures (`pictureCache.ts`). Reached only when a
 * picture is asked for, inside the Worker: the Stack's plan runs in
 * Node, which has no such cache.
 */
const cloudflarePictureCache: PictureCache = {
  match: (key) => defaultCache()?.match(key) ?? Promise.resolve(undefined),
  put: (key, response) => defaultCache()?.put(key, response) ?? Promise.resolve(),
};

/** Whether `value` has a cache's `match` and `put`. */
const isPictureCache = (value: unknown): value is PictureCache =>
  typeof value === "object" &&
  value !== null &&
  "match" in value &&
  typeof value.match === "function" &&
  "put" in value &&
  typeof value.put === "function";

/** `caches.default`, or `undefined` outside Cloudflare's runtime. */
const defaultCache = (): PictureCache | undefined => {
  const storage: unknown = Reflect.get(globalThis, "caches");
  if (typeof storage !== "object" || storage === null || !("default" in storage)) {
    return undefined;
  }
  return isPictureCache(storage.default) ? storage.default : undefined;
};

/**
 * The services that need a database, reached through Hyperdrive: the
 * health check, sign-in, workspaces, members, invites, channels,
 * conversations, messages, message files, notification settings, the
 * routing notes of live delivery and the Slack bridge (whose secrets are
 * optional: `slack/slackSetUp.ts`), the optional Apple team ID and Android
 * signing fingerprints of the mobile app's deep links
 * (`appleAppSiteAssociation.ts`, `androidAssetLinks.ts`), and push devices
 * with the push queue's consumer, which sends to APNs / FCM only when their
 * optional credentials are set (`push/apnsSetUp.ts`, `push/fcmSetUp.ts`),
 * and PostHog product analytics, error tracking and the `/ingest` proxy,
 * on only when its optional project token is set (`analytics/analyticsSetUp.ts`).
 *
 * The public origin (see `publicOrigin.ts`) is read here only, so a stage
 * without a database never binds it.
 */
const makeDatabaseServices = (
  { kind, connectionString }: ConnectedServerDatabase,
  rooms: Rooms["Service"],
  slackWork: SlackWork,
  fileStore: FileStore["Service"],
  pushWork: PushWork,
  docRooms: DocRooms["Service"],
) =>
  Effect.gen(function* () {
    const database = yield* makeDatabase(connectionString);
    const secrets = yield* readSignInSecrets;
    const publicOrigin = yield* readPublicOrigin(kind);
    const slackSetUp = yield* readSlackSetUp;
    const emailSetUp = yield* readEmailSetUp;
    const analyticsSetUp = yield* readAnalyticsSetUp;
    const appleAppSiteAssociation = yield* readAppleAppSiteAssociation;
    const androidAssetLinks = yield* readAndroidAssetLinks;
    const apnsSetUp = yield* readApnsSetUp;
    const fcmSetUp = yield* readFcmSetUp;
    const email =
      emailSetUp === undefined
        ? Email.disabled
        : makePostHogEmail(emailSetUp, (input, init) => fetch(input, init));
    const analyticsPreferences = AnalyticsPreferences.fromDatabase(database);
    const analytics =
      analyticsSetUp === undefined
        ? Analytics.disabled
        : makePostHogAnalytics(analyticsSetUp, {
            // After the response, so PostHog never holds a request up.
            inBackground: rooms.inBackground,
            allowsPerson: analyticsPreferences.find,
            // Called as a plain function, never as a method of another object.
            fetch: (input, init) => fetch(input, init),
          });
    const ingestProxy: IngestProxyService = {
      setUp: analyticsSetUp,
      // Called as a plain function, never as a method of another object.
      fetch: (input, init) => fetch(input, init),
    };
    const betterAuth = yield* makeBetterAuth(
      makeAuthDatabase(connectionString),
      secrets,
      publicOrigin,
    );
    const linkPreviews = LinkPreviews.fromDatabase(database, {
      // Called as a plain function, never as a method of another object.
      fetch: (input, init) => fetch(input, init),
      resolve: dnsOverHttpsResolver((input, init) => fetch(input, init)),
      cache: cloudflarePictureCache,
      publicOrigin,
    });
    return {
      analytics,
      analyticsPreferences,
      ingestProxy,
      appleAppSiteAssociation,
      androidAssetLinks,
      databaseHealth: DatabaseHealth.fromDatabase(database),
      retentionSweep: makeRetentionSweep(database),
      linkPreviews,
      auth: authFromBetterAuth(betterAuth, {
        database,
        secret: secrets.betterAuthSecret,
        publicOrigin,
      }),
      workspaces: Workspaces.fromDatabase(database, fileStore),
      members: Members.fromDatabase(database),
      invites: Invites.fromDatabase(database, publicOrigin, email),
      channels: Channels.fromDatabase(database, { slackBot: slackSetUp?.botOn === true }),
      conversations: Conversations.fromDatabase(database),
      docs: Docs.fromDatabase(database, publicOrigin),
      spaces: Spaces.fromDatabase(database),
      docMedia: DocMedia.fromDatabase(database, fileStore),
      messages: Messages.fromDatabase(database, { slackBot: slackSetUp?.botOn === true }),
      messageFiles: MessageFiles.fromDatabase(database),
      customEmoji: CustomEmoji.fromDatabase(database, fileStore),
      notificationSettings: NotificationSettings.fromDatabase(database),
      pushDevices: PushDevices.fromDatabase(database),
      push: Push.make(pushWork, rooms.inBackground, PushDevices.fromDatabase(database).hasDevice),
      projectDoc: makeDocProjection({
        readSnapshot: docRooms.readSnapshot,
        docDeleted: docRooms.wipeDeletedDoc,
        run: runOn(database),
        // In the background, like `tellDocsChanged`: a slow room never
        // holds up the projection job.
        docsChanged: (workspaceId, userIds) =>
          rooms.inBackground(rooms.tell(workspaceId, { kind: "DocsChanged", userIds })),
      }).handle,
      deliverPush: makePushDelivery({
        run: runOn(database),
        apns:
          apnsSetUp === undefined
            ? undefined
            : // Called as a plain function, never as a method of another object.
              makeApnsClient(apnsSetUp, { fetch: (input, init) => fetch(input, init) }),
        fcm:
          fcmSetUp === undefined
            ? undefined
            : // Called as a plain function, never as a method of another object.
              makeFcmClient(fcmSetUp, { fetch: (input, init) => fetch(input, init) }),
        enqueueDelayed: pushWork.enqueueDelayed,
      }).deliver,
      inbox: Inbox.fromDatabase(database),
      search: Search.fromDatabase(database),
      pins: Pins.fromDatabase(database),
      savedItems: SavedItems.fromDatabase(database),
      routingNotes: RoutingNotes.fromDatabase(database),
      slack: Slack.fromDatabase(database, {
        publicOrigin,
        setUp: slackSetUp,
        // Called as a plain function, never as a method of another object.
        fetch: (input, init) => fetch(input, init),
        rooms,
        work: slackWork,
        push: pushWork,
        fileStore,
        iconCache: cloudflarePictureCache,
        linkPreviews,
      }),
    };
  });

/** The services of a stage without a database: each one says it is unavailable. */
const servicesWithoutDatabase = {
  analytics: Analytics.disabled,
  analyticsPreferences: AnalyticsPreferences.unavailable,
  ingestProxy: IngestProxy.none,
  appleAppSiteAssociation: AppleAppSiteAssociation.none,
  androidAssetLinks: AndroidAssetLinks.none,
  databaseHealth: DatabaseHealth.none,
  retentionSweep: noRetentionSweep,
  auth: Auth.unavailable,
  workspaces: Workspaces.unavailable,
  members: Members.unavailable,
  invites: Invites.unavailable,
  channels: Channels.unavailable,
  conversations: Conversations.unavailable,
  docs: Docs.unavailable,
  spaces: Spaces.unavailable,
  docMedia: DocMedia.unavailable,
  messages: Messages.unavailable,
  messageFiles: MessageFiles.unavailable,
  customEmoji: CustomEmoji.unavailable,
  notificationSettings: NotificationSettings.unavailable,
  pushDevices: PushDevices.unavailable,
  push: Push.none,
  deliverPush: (): Effect.Effect<PushResult> => Effect.succeed({ retryInSeconds: null }),
  projectDoc: (): Effect.Effect<DocProjectionOutcome> => Effect.succeed("ack"),
  inbox: Inbox.unavailable,
  search: Search.unavailable,
  pins: Pins.unavailable,
  savedItems: SavedItems.unavailable,
  routingNotes: RoutingNotes.unavailable,
  linkPreviews: LinkPreviews.none,
  slack: Slack.unavailable,
};

/**
 * The Cloudflare Worker. The Stack in `alchemy.run.ts` deploys it; Alchemy
 * bundles this file (`main`) as the Worker's entry point.
 */
export default class Server extends Cloudflare.Worker<Server>()(
  "Server",
  Effect.gen(function* () {
    const databaseKind = yield* planDatabaseKind;
    return {
      main: import.meta.url,
      // A fixed local address, because Google sign-in needs an exact
      // redirect URL (see `publicOrigin.ts`). `strictPort` fails
      // `alchemy dev` when 1337 is taken, in place of quietly moving to the
      // next free port.
      dev: { port: 1337, strictPort: true },
      // The `prod` Worker answers only at its public address
      // (`productionDomain.ts`): no `workers.dev` address and no version
      // preview addresses, where sign-in would not work anyway. Every
      // other Worker keeps both, Cloudflare's default.
      workersDev: databaseKind !== "production",
      // Only the `prod` Worker has a database far from some callers, so
      // only it runs next to its database (`productionWorkerPlacement`).
      // Placement moves the fetch handler; a room (Durable Object) that
      // exists stays where it is, and a new one starts near the Worker.
      ...(databaseKind === "production" ? { placement: productionWorkerPlacement } : {}),
    };
  }),
  Effect.gen(function* () {
    // The workspaces' rooms, which hold the live connections: a Durable
    // Object namespace, declared on every stage. Without a database nothing
    // reaches them, since every live route asks `Auth` first.
    const rooms = roomsFromNamespace(yield* Room);
    const docRoomNamespace = yield* DocRoom;

    // Which database this Worker has: local under `alchemy dev`,
    // PlanetScale on the `prod` stage, none elsewhere (`serverDatabase.ts`).
    // Without one the Stack neither declares nor binds the Hyperdrive
    // connection or the sign-in secrets, `/health` reports
    // `database: "none"`, and every sign-in route answers 503, the
    // workspace, member, invite, channel, message and live routes included.
    const serverDatabase = yield* connectServerDatabase;
    // The Slack bridge's live queue (`slack/slackLiveQueue.ts`), for exactly
    // a Worker with a database, as the message files' bucket below: the
    // events address sends stored Slack events to it, and this Worker
    // consumes it.
    const slackLive = serverDatabase.kind === "none" ? undefined : yield* connectSlackLiveQueue;
    // And its history queue (`slack/slackHistoryQueue.ts`), decided the
    // same way: the steps of history copies, apart from live messages.
    const slackHistory =
      serverDatabase.kind === "none" ? undefined : yield* connectSlackHistoryQueue;
    // The push queue (`push/pushQueue.ts`), decided the same way: the jobs
    // of mobile pushes the writes leave, consumed by this Worker.
    const pushQueue = serverDatabase.kind === "none" ? undefined : yield* connectPushQueue;
    const pushWork = pushQueue?.work ?? noPushWork;
    // The doc projection queue (`docs/docProjectionQueue.ts`), decided the
    // same way: the doc rooms send to it (their setup binds the producer),
    // and this Worker consumes it into the docs' readable copies.
    const docProjectionQueue =
      serverDatabase.kind === "none" ? undefined : yield* connectDocProjectionQueue;
    // The docs' rooms, one per doc, which hold each doc's editing copy in
    // their own SQLite storage (`docs/DocRoom.ts`): declared on every stage
    // too, and reached only after the doc routes ask `Auth` and `Docs`. A
    // delete that cannot reach its doc's room at once leaves a `delete` job
    // on the projection queue, so the room is still wiped.
    const sendDocJob = yield* connectDocProjectionWriter;
    const docRooms = docRoomsFromNamespace(docRoomNamespace, (docId) =>
      sendDocJob({ kind: "delete", docId }).pipe(
        Effect.provide(RuntimeContext.phantom),
        // A fixed sentence, never the cause: it could hold an id.
        Effect.catchCause(() =>
          Effect.logWarning("A deleted doc's room could not be queued for wiping."),
        ),
      ),
    );
    const slackWork: SlackWork =
      slackLive === undefined || slackHistory === undefined
        ? noSlackWork
        : {
            ...slackLive.work,
            enqueueHistory: slackHistory.enqueueHistory,
            enqueueSlackFiles: slackHistory.enqueueSlackFiles,
            enqueueSlackUploads: slackHistory.enqueueSlackUploads,
            enqueueEmojiImport: slackHistory.enqueueEmojiImport,
            enqueueDmRemoval: slackHistory.enqueueDmRemoval,
            enqueueDmPromotion: slackHistory.enqueueDmPromotion,
          };
    // Message files: their private bucket (`files/messageFilesBucket.ts`),
    // for exactly a Worker with a database, decided by the same kind in
    // both phases, so the plan and the running Worker agree on the binding.
    // Under `alchemy dev` it is Alchemy's local stand-in. A stage without a
    // database has no files. The Slack bridge copies files into it too.
    const fileStore =
      serverDatabase.kind === "none"
        ? FileStore.unavailable
        : yield* connectMessageFiles(serverDatabase.kind);
    // How much one address may send through `/ingest` (`analytics/ingestProxy.ts`),
    // counted per Cloudflare location. Generous, since a whole office can share
    // an address: an app sends a request every few seconds at its busiest.
    const ingestRateLimit =
      serverDatabase.kind === "none"
        ? undefined
        : yield* Cloudflare.Workers.RateLimit("INGEST_RATE_LIMIT", {
            namespaceId: 4011,
            simple: { limit: 2000, period: 60 },
          });
    // Tiered HTTP rate limits for auth, public lookups, authenticated APIs, and
    // webhooks (`RateLimit.ts`), enforced centrally in `handleRequest.ts`.
    const authRateLimit =
      serverDatabase.kind === "none"
        ? undefined
        : yield* Cloudflare.Workers.RateLimit("AUTH_RATE_LIMIT", {
            namespaceId: 4012,
            simple: {
              limit: rateLimitTierConfigs.auth.limit,
              period: rateLimitTierConfigs.auth.period,
            },
          });
    const publicRateLimit =
      serverDatabase.kind === "none"
        ? undefined
        : yield* Cloudflare.Workers.RateLimit("PUBLIC_RATE_LIMIT", {
            namespaceId: 4013,
            simple: {
              limit: rateLimitTierConfigs.public.limit,
              period: rateLimitTierConfigs.public.period,
            },
          });
    const apiUserRateLimit =
      serverDatabase.kind === "none"
        ? undefined
        : yield* Cloudflare.Workers.RateLimit("API_USER_RATE_LIMIT", {
            namespaceId: 4014,
            simple: {
              limit: rateLimitTierConfigs.apiUser.limit,
              period: rateLimitTierConfigs.apiUser.period,
            },
          });
    const apiIpRateLimit =
      serverDatabase.kind === "none"
        ? undefined
        : yield* Cloudflare.Workers.RateLimit("API_IP_RATE_LIMIT", {
            namespaceId: 4015,
            simple: {
              limit: rateLimitTierConfigs.apiIp.limit,
              period: rateLimitTierConfigs.apiIp.period,
            },
          });
    const webhookRateLimit =
      serverDatabase.kind === "none"
        ? undefined
        : yield* Cloudflare.Workers.RateLimit("WEBHOOK_RATE_LIMIT", {
            namespaceId: 4016,
            simple: {
              limit: rateLimitTierConfigs.webhook.limit,
              period: rateLimitTierConfigs.webhook.period,
            },
          });
    const httpRateLimit =
      authRateLimit === undefined ||
      publicRateLimit === undefined ||
      apiIpRateLimit === undefined ||
      apiUserRateLimit === undefined ||
      webhookRateLimit === undefined
        ? HttpRateLimit.none
        : makeCloudflareHttpRateLimit({
            auth: {
              limit: (options) =>
                authRateLimit.limit(options).pipe(Effect.provide(RuntimeContext.phantom)),
            },
            public: {
              limit: (options) =>
                publicRateLimit.limit(options).pipe(Effect.provide(RuntimeContext.phantom)),
            },
            apiIp: {
              limit: (options) =>
                apiIpRateLimit.limit(options).pipe(Effect.provide(RuntimeContext.phantom)),
            },
            apiUser: {
              limit: (options) =>
                apiUserRateLimit.limit(options).pipe(Effect.provide(RuntimeContext.phantom)),
            },
            webhook: {
              limit: (options) =>
                webhookRateLimit.limit(options).pipe(Effect.provide(RuntimeContext.phantom)),
            },
          });
    const {
      analytics,
      analyticsPreferences,
      ingestProxy,
      appleAppSiteAssociation,
      androidAssetLinks,
      databaseHealth,
      auth,
      workspaces,
      members,
      invites,
      channels,
      conversations,
      docs,
      spaces,
      docMedia,
      messages,
      messageFiles,
      customEmoji,
      notificationSettings,
      pushDevices,
      push,
      deliverPush,
      projectDoc,
      inbox,
      search,
      pins,
      savedItems,
      routingNotes,
      linkPreviews,
      retentionSweep,
      slack,
    } =
      serverDatabase.kind === "none"
        ? servicesWithoutDatabase
        : yield* makeDatabaseServices(
            serverDatabase,
            rooms,
            slackWork,
            fileStore,
            pushWork,
            docRooms,
          );
    // Each queue job reports a defect to error tracking, as the push and doc queues do.
    const reported =
      (job: string) =>
      <Args extends ReadonlyArray<unknown>, A, E, R>(
        step: (...args: Args) => Effect.Effect<A, E, R>,
      ) =>
      (...args: Args) =>
        step(...args).pipe(reportDefects(analytics, job));
    if (slackLive !== undefined) {
      const live = reported("slack-live-queue");
      yield* consumeSlackLiveQueue(
        slackLive.queue,
        live(slack.takeEvents),
        live(slack.rewriteAuthors),
        live(slack.takeOutbound),
        live(slack.takeReadMarks),
      );
    }
    if (slackHistory !== undefined) {
      const history = reported("slack-history-queue");
      yield* consumeSlackHistoryQueue(slackHistory.queue, {
        history: history(slack.takeHistoryStep),
        sendHistory: slackHistory.sendHistory,
        files: history(slack.takeFileStep),
        enqueueSlackFiles: slackHistory.enqueueSlackFiles,
        uploads: history(slack.takeUploadStep),
        emojiImport: history(slack.takeEmojiImportStep),
        enqueueEmojiImport: slackHistory.enqueueEmojiImport,
        dmRemoval: history(slack.takeDmRemovalStep),
        enqueueDmRemoval: slackHistory.enqueueDmRemoval,
        dmPromotion: history(slack.takeDmPromotionStep),
        sendDmPromotion: slackHistory.sendDmPromotion,
      });
    }

    if (pushQueue !== undefined) {
      yield* consumePushQueue(pushQueue.queue, (job) =>
        deliverPush(job).pipe(reportDefects(analytics, "push-queue")),
      );
    }

    if (docProjectionQueue !== undefined) {
      yield* consumeDocProjectionQueue(docProjectionQueue, (job) =>
        projectDoc(job).pipe(reportDefects(analytics, "doc-projection-queue")),
      );
    }

    // The message files' hourly sweep (`files/fileRemoval.ts`), for exactly
    // a Worker with a database, as the bucket above, so the plan and the
    // running Worker agree on the Cron Trigger. Under `alchemy dev` the cron
    // runs on a local timer.
    if (serverDatabase.kind !== "none") {
      const store = fileStore;
      // The same hourly run sweeps expired Slack connection attempts and
      // goes on with the reads of Slack's people still due, telling the
      // rooms of the workspaces whose people changed, each sweep on its
      // own: a failure of one never skips the other. Link previews sweep
      // the pages no message links any more, and the counts of fetches
      // whose window ended.
      //
      // The files sweep and the "Keep messages" sweep share one budget of
      // calls a run (`sweepBudget.ts`), made afresh for each run, so their
      // store calls and the rooms' notices stay inside the invocation's
      // subrequest limit together.
      yield* Cloudflare.Workers.cron(sweepSchedule, () =>
        Effect.suspend(() => {
          const budget = makeSweepBudget(hourlyCallBudget);
          return runSweepsApart(
            [
              sweepFiles(store, messageFiles, undefined, budget),
              customEmoji.sweep,
              // Doc images: after the files sweep, from what the run has left.
              docMedia.sweep(budget),
              slack.sweep.pipe(
                Effect.flatMap((changes) =>
                  Effect.forEach(changes, tellSlackChange, { discard: true }).pipe(
                    Effect.provideService(Rooms, rooms),
                    Effect.provideService(RoutingNotes, routingNotes),
                  ),
                ),
              ),
              slack.sweepInbox,
              slack.sweepHistory,
              linkPreviews.sweep,
              // "Keep messages" (`messageRetentionSweep.ts`): after the files
              // sweep, so the bytes it leaves wait for the next run's.
              retentionSweep(store, messageFiles, budget).pipe(Effect.provideService(Rooms, rooms)),
              // Space publishes left unfinished for a day: their rooms are
              // wiped, from what the run has left, before the Spaces sweep.
              abandonedPublishesSweep(spaces, budget).pipe(
                Effect.provideService(DocRooms, docRooms),
              ),
              // Spaces left with members but no editor, as when an editor's
              // guest access ended, get one; their rooms hear of it from what
              // the run has left, last, so they never crowd out the above.
              spacesSweep(spaces, budget).pipe(
                Effect.provideService(Rooms, rooms),
                Effect.provideService(DocRooms, docRooms),
              ),
            ],
            (cause) =>
              analytics.captureException({ error: cause, properties: { job: "hourly-sweeps" } }),
          );
        }).pipe(reportDefects(analytics, "hourly-sweeps")),
      );
    }

    // Saved messages' reminders (`savedReminderSweep.ts`): their own Cron
    // Trigger, every minute, apart from the hourly sweeps above, for
    // exactly a Worker with a database, as they are.
    if (serverDatabase.kind !== "none") {
      yield* Cloudflare.Workers.cron(savedReminderSchedule, () =>
        savedReminderSweep(savedItems).pipe(
          Effect.provideService(Rooms, rooms),
          Effect.provideService(Push, push),
          Effect.asVoid,
          reportDefects(analytics, "saved-reminder-sweep"),
        ),
      );
    }

    // The desktop app's downloads and update feed, from the releases bucket
    // that only the Worker with the production database has
    // (`downloads/releasesBucket.ts`). The kind comes from the same decision
    // as the database, in both phases, so the plan and the running Worker
    // always agree on whether the bucket is bound. Everywhere else the
    // download routes are the plain 404.
    const downloads =
      serverDatabase.kind === "production" ? yield* connectReleaseDownloads : Downloads.none;

    return {
      fetch: handleRequest
        .pipe(
          Effect.provideService(Analytics, analytics),
          Effect.provideService(HttpRateLimit, httpRateLimit),
          Effect.provideService(
            IngestProxy,
            ingestRateLimit === undefined
              ? ingestProxy
              : {
                  ...ingestProxy,
                  allowsAddress: (address) =>
                    ingestRateLimit.limit({ key: address }).pipe(
                      Effect.map(({ success }) => success),
                      Effect.provide(RuntimeContext.phantom),
                      // A limiter that fails must not cost us our own events.
                      Effect.catchCause(() => Effect.succeed(true)),
                    ),
                },
          ),
          Effect.provideService(Docs, docs),
          Effect.provideService(Spaces, spaces),
          Effect.provideService(DocMedia, docMedia),
          Effect.provideService(DocRooms, docRooms),
          Effect.provideService(AndroidAssetLinks, androidAssetLinks),
        )
        .pipe(
          Effect.provideService(DatabaseHealth, databaseHealth),
          Effect.provideService(Auth, auth),
          Effect.provideService(Workspaces, workspaces),
          Effect.provideService(Members, members),
          Effect.provideService(Invites, invites),
          Effect.provideService(Channels, channels),
          Effect.provideService(Conversations, conversations),
          Effect.provideService(Messages, messages),
          Effect.provideService(MessageFiles, messageFiles),
          Effect.provideService(FileStore, fileStore),
          Effect.provideService(CustomEmoji, customEmoji),
          // One provide for the account's services: a pipe takes at most 20 steps.
          Effect.provide(
            Context.make(NotificationSettings, notificationSettings).pipe(
              Context.add(AnalyticsPreferences, analyticsPreferences),
              Context.add(PushDevices, pushDevices),
              Context.add(Push, push),
              Context.add(Pins, pins),
              Context.add(SavedItems, savedItems),
            ),
          ),
          Effect.provideService(Inbox, inbox),
          Effect.provideService(Search, search),
          Effect.provideService(RoutingNotes, routingNotes),
          Effect.provideService(Rooms, rooms),
          Effect.provideService(Downloads, downloads),
          Effect.provideService(AppleAppSiteAssociation, appleAppSiteAssociation),
          Effect.provideService(Slack, slack),
          Effect.provideService(LinkPreviews, linkPreviews),
        ),
    };
  }).pipe(
    Effect.provide([
      Cloudflare.Hyperdrive.ConnectBinding,
      Cloudflare.R2.ReadBucketBinding,
      Cloudflare.R2.ReadWriteBucketBinding,
      Cloudflare.Workers.CronEventSourceLive,
      Cloudflare.Queues.WriteQueueBinding,
      Cloudflare.Queues.EventSourceLive,
      Cloudflare.Workers.RateLimitBinding,
    ]),
  ),
) {}
