import type * as Cloudflare from "@alchemy.run/cloudflare";
import {
  Database,
  makeAuthDatabase,
  makeDatabase,
  sweepAgentWritesDone,
  sweepOAuthTokens as sweepExpiredOAuthTokens,
  sweepUnapprovedOAuthClients,
} from "@zeke/db";
import { RuntimeContext } from "alchemy";
import { Context, Effect, type Redacted } from "effect";
import { Analytics, reportDefects } from "./analytics/Analytics.ts";
import type { PostHogAnalyticsSetUp } from "./analytics/analyticsSetUp.ts";
import { IngestProxy, type IngestProxyService } from "./analytics/ingestProxy.ts";
import { makePostHogAnalytics } from "./analytics/postHogAnalytics.ts";
import { AnalyticsPreferences } from "./AnalyticsPreferences.ts";
import { AndroidAssetLinks } from "./androidAssetLinks.ts";
import { AppleAppSiteAssociation } from "./appleAppSiteAssociation.ts";
import { Auth } from "./Auth.ts";
import { Channels } from "./Channels.ts";
import { ConnectedAgents } from "./connectedAgents/ConnectedAgents.ts";
import { Conversations } from "./Conversations.ts";
import { CustomEmoji } from "./CustomEmoji.ts";
import { DatabaseHealth } from "./DatabaseHealth.ts";
import { DocMedia } from "./DocMedia.ts";
import { DocRooms } from "./DocRooms.ts";
import { Docs } from "./Docs.ts";
import { docRoomsFromNamespace } from "./docs/cloudflareDocRooms.ts";
import type DocRoom from "./docs/DocRoom.ts";
import type { DocProjectionOutcome, SendDocProjection } from "./docs/docProjectionQueue.ts";
import { Downloads } from "./Downloads.ts";
import { Email } from "./email/Email.ts";
import type { PostHogEmailSetUp } from "./email/emailSetUp.ts";
import { makePostHogEmail } from "./email/postHogEmail.ts";
import { sweepFiles } from "./files/fileRemoval.ts";
import { FileStore } from "./FileStore.ts";
import { runSweepsApart } from "./hourlySweeps.ts";
import { Inbox } from "./Inbox.ts";
import { Invites } from "./Invites.ts";
import { LinkPreviews } from "./LinkPreviews.ts";
import { dnsOverHttpsResolver } from "./linkPreviews/dnsOverHttps.ts";
import { roomsFromNamespace } from "./live/cloudflareRooms.ts";
import type Room from "./live/Room.ts";
import { Members } from "./Members.ts";
import { MessageDrafts } from "./MessageDrafts.ts";
import { MessageFiles } from "./MessageFiles.ts";
import { makeRetentionSweep, noRetentionSweep } from "./messageRetentionSweep.ts";
import { Messages } from "./Messages.ts";
import { makeSendAsAgent } from "./messageSending.ts";
import { NotificationSettings } from "./NotificationSettings.ts";
import type { PictureCache } from "./pictureCache.ts";
import { Pins } from "./Pins.ts";
import { makeApnsClient } from "./push/apnsClient.ts";
import type { ApnsSetUp } from "./push/apnsSetUp.ts";
import { makeFcmClient } from "./push/fcmClient.ts";
import type { FcmSetUp } from "./push/fcmSetUp.ts";
import type { PushWork } from "./push/pushJobs.ts";
import { makePushDelivery, type PushResult } from "./push/pushService.ts";
import { Push } from "./Push.ts";
import { PushDevices } from "./PushDevices.ts";
import { Rooms } from "./Rooms.ts";
import { RoutingNotes } from "./RoutingNotes.ts";
import { SavedItems } from "./SavedItems.ts";
import { savedReminderSweep } from "./savedReminderSweep.ts";
import { Search } from "./Search.ts";
import type { ConnectedServerDatabase } from "./serverDatabase.ts";
import { Slack } from "./Slack.ts";
import type { SlackSetUp } from "./slack/slackTypes.ts";
import type { SlackWork } from "./slack/slackWork.ts";
import { Spaces } from "./Spaces.ts";
import { abandonedPublishesSweep, spacesSweep } from "./spacesSweep.ts";
import { hourlyCallBudget, makeSweepBudget } from "./sweepBudget.ts";
import { tellSlackChange } from "./tellRooms.ts";
import { runOn, Workspaces } from "./Workspaces.ts";

/**
 * The Worker's database, service, sweep, and HTTP request wiring, kept in its
 * own module and loaded dynamically from `Server.ts` so Cloudflare's 400 ms
 * script-startup CPU budget does not pay to parse and initialize `@zeke/db`,
 * Slack, Better Auth, Tiptap/ProseMirror, or the route handlers at upload time.
 */

export interface SignInSecrets {
  readonly betterAuthSecret: Redacted.Redacted;
  readonly googleClientId: Redacted.Redacted;
  readonly googleClientSecret: Redacted.Redacted;
}

export interface DatabaseSetUps {
  readonly secrets: SignInSecrets;
  readonly publicOrigin: string;
  readonly slackSetUp: SlackSetUp | undefined;
  readonly emailSetUp: PostHogEmailSetUp | undefined;
  readonly analyticsSetUp: PostHogAnalyticsSetUp | undefined;
  readonly appleAppSiteAssociation: AppleAppSiteAssociation["Service"];
  readonly androidAssetLinks: AndroidAssetLinks["Service"];
  readonly apnsSetUp: ApnsSetUp | undefined;
  readonly fcmSetUp: FcmSetUp | undefined;
  readonly connectedAgentsOn: boolean;
}

export interface RateLimiter {
  readonly limit: (options: {
    readonly key: string;
  }) => Effect.Effect<{ readonly success: boolean }, unknown, RuntimeContext>;
}

/** The limits of connected agents: by network address, and `call` and `send` by connection. */
export interface AgentsRateLimits {
  readonly registration: RateLimiter;
  readonly request: RateLimiter;
  readonly call: RateLimiter;
  readonly send: RateLimiter;
  readonly lookup: RateLimiter;
}

/** Whether `limiter` lets an address or a connection through. One that fails lets it: it must not cost us our own users. */
const allowedBy = (limiter: RateLimiter) => (key: string) =>
  limiter.limit({ key }).pipe(
    Effect.map(({ success }) => success),
    Effect.provide(RuntimeContext.phantom),
    Effect.catchCause(() => Effect.succeed(true)),
  );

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

const makeDatabaseServices = (
  { connectionString }: ConnectedServerDatabase,
  setUps: DatabaseSetUps,
  rooms: Rooms["Service"],
  slackWork: SlackWork,
  fileStore: FileStore["Service"],
  pushWork: PushWork,
  docRooms: DocRooms["Service"],
  agentsRateLimits: AgentsRateLimits | undefined,
) =>
  Effect.gen(function* () {
    const database = yield* makeDatabase(connectionString);
    const {
      secrets,
      publicOrigin,
      slackSetUp,
      emailSetUp,
      analyticsSetUp,
      appleAppSiteAssociation,
      androidAssetLinks,
      apnsSetUp,
      fcmSetUp,
      connectedAgentsOn,
    } = setUps;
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
    const [{ authFromBetterAuth, makeBetterAuth }, { makeDocProjection }] = yield* Effect.promise(
      () => Promise.all([import("./betterAuth.ts"), import("./docs/docProjectionService.ts")]),
    );
    const authDatabase = makeAuthDatabase(connectionString);
    const betterAuth = yield* makeBetterAuth(authDatabase, secrets, publicOrigin);
    const auth = authFromBetterAuth(betterAuth, {
      database,
      secret: secrets.betterAuthSecret,
      publicOrigin,
    });
    const docs = Docs.fromDatabase(database, publicOrigin);
    const linkPreviews = LinkPreviews.fromDatabase(database, {
      // Called as a plain function, never as a method of another object.
      fetch: (input, init) => fetch(input, init),
      resolve: dnsOverHttpsResolver((input, init) => fetch(input, init)),
      cache: cloudflarePictureCache,
      publicOrigin,
    });
    const messages = Messages.fromDatabase(database, { slackBot: slackSetUp?.botOn === true });
    const push = Push.make(
      pushWork,
      rooms.inBackground,
      PushDevices.fromDatabase(database).hasDevice,
    );
    const routingNotes = RoutingNotes.fromDatabase(database);
    const workspaces = Workspaces.fromDatabase(database, fileStore);
    const slack = Slack.fromDatabase(database, {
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
    });
    const connectedAgents =
      connectedAgentsOn && agentsRateLimits !== undefined
        ? (yield* Effect.promise(
            () => import("./connectedAgents/connectedAgentsService.ts"),
          )).makeConnectedAgents({
            authDatabase,
            database,
            currentSession: auth.currentSession,
            secret: secrets.betterAuthSecret,
            publicOrigin,
            // Called as a plain function, never as a method of another object.
            fetch: (input, init) => fetch(input, init),
            resolve: dnsOverHttpsResolver((input, init) => fetch(input, init)),
            allowsRegistration: allowedBy(agentsRateLimits.registration),
            allowsRequest: allowedBy(agentsRateLimits.request),
            allowsCall: allowedBy(agentsRateLimits.call),
            sending: {
              allowsSend: allowedBy(agentsRateLimits.send),
              sendAsAgent: makeSendAsAgent(
                Context.make(Messages, messages).pipe(
                  Context.add(Rooms, rooms),
                  Context.add(Push, push),
                  Context.add(Slack, slack),
                  Context.add(LinkPreviews, linkPreviews),
                  Context.add(RoutingNotes, routingNotes),
                  Context.add(Workspaces, workspaces),
                ),
              ),
            },
            readSnapshot: docRooms.readSnapshot,
            services: Context.make(Docs, docs).pipe(
              Context.add(DocRooms, docRooms),
              Context.add(Rooms, rooms),
            ),
            allowsLookup: allowedBy(agentsRateLimits.lookup),
          })
        : ConnectedAgents.none;
    return {
      analytics,
      analyticsPreferences,
      connectedAgents,
      // Run switched off too: what was left while it was on still goes.
      sweepOAuthClients: sweepUnapprovedOAuthClients.pipe(
        Effect.provideService(Database, database),
        Effect.asVoid,
      ),
      sweepOAuthTokens: sweepExpiredOAuthTokens.pipe(
        Effect.provideService(Database, database),
        Effect.asVoid,
      ),
      sweepAgentWrites: sweepAgentWritesDone.pipe(
        Effect.provideService(Database, database),
        Effect.asVoid,
      ),
      ingestProxy,
      appleAppSiteAssociation,
      androidAssetLinks,
      databaseHealth: DatabaseHealth.fromDatabase(database),
      retentionSweep: makeRetentionSweep(database),
      linkPreviews,
      auth,
      workspaces,
      members: Members.fromDatabase(database),
      invites: Invites.fromDatabase(database, publicOrigin, email),
      channels: Channels.fromDatabase(database, { slackBot: slackSetUp?.botOn === true }),
      conversations: Conversations.fromDatabase(database),
      docs,
      spaces: Spaces.fromDatabase(database),
      docMedia: DocMedia.fromDatabase(database, fileStore),
      messages,
      messageFiles: MessageFiles.fromDatabase(database),
      customEmoji: CustomEmoji.fromDatabase(database, fileStore),
      notificationSettings: NotificationSettings.fromDatabase(database),
      pushDevices: PushDevices.fromDatabase(database),
      push,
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
      messageDrafts: MessageDrafts.fromDatabase(database),
      routingNotes,
      slack,
    };
  });

/** The services of a stage without a database: each one says it is unavailable. */
const servicesWithoutDatabase = {
  analytics: Analytics.disabled,
  analyticsPreferences: AnalyticsPreferences.unavailable,
  connectedAgents: ConnectedAgents.none,
  sweepOAuthClients: Effect.void,
  sweepOAuthTokens: Effect.void,
  sweepAgentWrites: Effect.void,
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
  messageDrafts: MessageDrafts.unavailable,
  routingNotes: RoutingNotes.unavailable,
  linkPreviews: LinkPreviews.none,
  slack: Slack.unavailable,
};

/** Builds the Worker's services, queue/cron handlers, and `fetch` effect. */
export const makeServerRuntime = (input: {
  readonly serverDatabase: ConnectedServerDatabase | { readonly kind: "none" };
  readonly setUps: DatabaseSetUps | undefined;
  readonly roomNamespace: Cloudflare.DurableObject<Room>;
  readonly docRoomNamespace: Cloudflare.DurableObject<DocRoom>;
  readonly sendDocJob: SendDocProjection;
  readonly slackWork: SlackWork;
  readonly fileStore: FileStore["Service"];
  readonly pushWork: PushWork;
  readonly downloads: Downloads["Service"];
  readonly ingestRateLimit: RateLimiter | undefined;
  readonly agentsRateLimits: AgentsRateLimits | undefined;
}) =>
  Effect.gen(function* () {
    const {
      serverDatabase,
      setUps,
      roomNamespace,
      docRoomNamespace,
      sendDocJob,
      slackWork,
      fileStore,
      pushWork,
      downloads,
      ingestRateLimit,
      agentsRateLimits,
    } = input;
    const rooms = roomsFromNamespace(roomNamespace);
    const docRooms = docRoomsFromNamespace(docRoomNamespace, (docId) =>
      sendDocJob({ kind: "delete", docId }).pipe(
        Effect.provide(RuntimeContext.phantom),
        // A fixed sentence, never the cause: it could hold an id.
        Effect.catchCause(() =>
          Effect.logWarning("A deleted doc's room could not be queued for wiping."),
        ),
      ),
    );
    const services =
      serverDatabase.kind === "none" || setUps === undefined
        ? servicesWithoutDatabase
        : yield* makeDatabaseServices(
            serverDatabase,
            setUps,
            rooms,
            slackWork,
            fileStore,
            pushWork,
            docRooms,
            agentsRateLimits,
          );
    const {
      analytics,
      analyticsPreferences,
      connectedAgents,
      sweepOAuthClients,
      sweepOAuthTokens,
      sweepAgentWrites,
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
      messageDrafts,
      routingNotes,
      linkPreviews,
      retentionSweep,
      slack,
    } = services;

    // Each queue job reports a defect to error tracking, as the push and doc queues do.
    const reported =
      (job: string) =>
      <Args extends ReadonlyArray<unknown>, A, E, R>(
        step: (...args: Args) => Effect.Effect<A, E, R>,
      ) =>
      (...args: Args) =>
        step(...args).pipe(reportDefects(analytics, job));

    const runHourlySweeps = () =>
      Effect.suspend(() => {
        const budget = makeSweepBudget(hourlyCallBudget);
        return runSweepsApart(
          [
            sweepFiles(fileStore, messageFiles, undefined, budget),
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
            sweepOAuthClients,
            sweepOAuthTokens,
            sweepAgentWrites,
            // "Keep messages" (`messageRetentionSweep.ts`): after the files
            // sweep, so the bytes it leaves wait for the next run's.
            retentionSweep(fileStore, messageFiles, budget).pipe(
              Effect.provideService(Rooms, rooms),
            ),
            messageDrafts.sweep,
            // Space publishes left unfinished for a day: their rooms are
            // wiped, from what the run has left, before the Spaces sweep.
            abandonedPublishesSweep(spaces, budget).pipe(Effect.provideService(DocRooms, docRooms)),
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
      }).pipe(reportDefects(analytics, "hourly-sweeps"));

    const runSavedReminderSweep = () =>
      savedReminderSweep(savedItems).pipe(
        Effect.provideService(Rooms, rooms),
        Effect.provideService(Push, push),
        Effect.asVoid,
        reportDefects(analytics, "saved-reminder-sweep"),
      );

    const fetchHandler = Effect.promise(() => import("./handleRequest.ts"))
      .pipe(
        Effect.flatMap(({ handleRequest }) => handleRequest),
        Effect.provideService(Analytics, analytics),
        Effect.provideService(
          IngestProxy,
          ingestRateLimit === undefined
            ? ingestProxy
            : {
                ...ingestProxy,
                allowsAddress: allowedBy(ingestRateLimit),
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
            Context.add(ConnectedAgents, connectedAgents),
            Context.add(PushDevices, pushDevices),
            Context.add(Push, push),
            Context.add(Pins, pins),
            Context.add(SavedItems, savedItems),
            Context.add(MessageDrafts, messageDrafts),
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
      );

    return {
      analytics,
      slack,
      deliverPush,
      projectDoc,
      reported,
      runHourlySweeps,
      runSavedReminderSweep,
      fetch: fetchHandler,
    };
  });
