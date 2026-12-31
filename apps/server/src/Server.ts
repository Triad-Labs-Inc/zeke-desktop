import * as Cloudflare from "@alchemy.run/cloudflare";
import { Config, Effect } from "effect";
import { readAnalyticsSetUp } from "./analytics/analyticsSetUp.ts";
import { readAndroidAssetLinks } from "./androidAssetLinks.ts";
import { readAppleAppSiteAssociation } from "./appleAppSiteAssociation.ts";
import { readConnectedAgentsOn } from "./connectedAgents/connectedAgentsSwitch.ts";
import DocRoom from "./docs/DocRoom.ts";
import {
  connectDocProjectionQueue,
  connectDocProjectionWriter,
  consumeDocProjectionQueue,
} from "./docs/docProjectionQueue.ts";
import { Downloads } from "./Downloads.ts";
import { connectReleaseDownloads } from "./downloads/releasesBucket.ts";
import { readEmailSetUp } from "./email/emailSetUp.ts";
import { savedReminderSchedule, sweepSchedule } from "./cronSchedules.ts";
import { connectMessageFiles } from "./files/messageFilesBucket.ts";
import { FileStore } from "./FileStore.ts";
import Room from "./live/Room.ts";
import { readPublicOrigin } from "./publicOrigin.ts";
import { readApnsSetUp } from "./push/apnsSetUp.ts";
import { readFcmSetUp } from "./push/fcmSetUp.ts";
import { noPushWork } from "./push/pushJobs.ts";
import { connectPushQueue, consumePushQueue } from "./push/pushQueue.ts";
import {
  type ConnectedDatabaseKind,
  connectServerDatabase,
  planDatabaseKind,
  productionWorkerPlacement,
} from "./serverDatabase.ts";
import type { DatabaseSetUps } from "./serverRuntime.ts";
import { connectSlackHistoryQueue, consumeSlackHistoryQueue } from "./slack/slackHistoryQueue.ts";
import { connectSlackLiveQueue, consumeSlackLiveQueue } from "./slack/slackLiveQueue.ts";
import { readSlackSetUp } from "./slack/slackSetUp.ts";
import { noSlackWork, type SlackWork } from "./slack/slackWork.ts";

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

/** Reads every secret and config binding needed by a Worker with a database. */
const readDatabaseSetUps = (kind: ConnectedDatabaseKind) =>
  Effect.gen(function* () {
    const secrets = yield* readSignInSecrets;
    const publicOrigin = yield* readPublicOrigin(kind);
    const slackSetUp = yield* readSlackSetUp;
    const emailSetUp = yield* readEmailSetUp;
    const analyticsSetUp = yield* readAnalyticsSetUp;
    const appleAppSiteAssociation = yield* readAppleAppSiteAssociation;
    const androidAssetLinks = yield* readAndroidAssetLinks;
    const apnsSetUp = yield* readApnsSetUp;
    const fcmSetUp = yield* readFcmSetUp;
    const connectedAgentsOn = yield* readConnectedAgentsOn(kind);
    return {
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
    } satisfies DatabaseSetUps;
  });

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
      // A fetch of an address in our own zone comes in from the internet, as
      // anyone's would. Without it such a fetch skips Cloudflare and goes to
      // the zone's origin, a way in for the addresses strangers give us
      // (link previews, connected apps' documents), whose rules refuse our
      // zone too. Nothing here fetches our own zone, so nothing else changes.
      compatibility: { flags: ["global_fetch_strictly_public"] },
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
    const roomNamespace = yield* Room;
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
    // How often one address may ask to connect an app
    // (`connectedAgents/connectedAgentsService.ts`). Registering writes a
    // row for a stranger, so it is kept low; the rest is generous, since
    // Claude's and ChatGPT's servers send every user's from few addresses.
    const agentsRateLimits =
      serverDatabase.kind === "none"
        ? undefined
        : {
            registration: yield* Cloudflare.Workers.RateLimit("AGENTS_REGISTRATION_RATE_LIMIT", {
              namespaceId: 4012,
              simple: { limit: 30, period: 60 },
            }),
            request: yield* Cloudflare.Workers.RateLimit("AGENTS_REQUEST_RATE_LIMIT", {
              namespaceId: 4013,
              simple: { limit: 1000, period: 60 },
            }),
            call: yield* Cloudflare.Workers.RateLimit("AGENTS_CALL_RATE_LIMIT", {
              namespaceId: 4014,
              simple: { limit: 300, period: 60 },
            }),
            // What a person could still read and stop: others are notified of each.
            send: yield* Cloudflare.Workers.RateLimit("AGENTS_SEND_RATE_LIMIT", {
              namespaceId: 4016,
              simple: { limit: 10, period: 60 },
            }),
            // Wide: many people's agents call from the few addresses of one service.
            lookup: yield* Cloudflare.Workers.RateLimit("AGENTS_LOOKUP_RATE_LIMIT", {
              namespaceId: 4015,
              simple: { limit: 6000, period: 60 },
            }),
          };
    // The desktop app's downloads and update feed, from the releases bucket
    // that only the Worker with the production database has
    // (`downloads/releasesBucket.ts`). The kind comes from the same decision
    // as the database, in both phases, so the plan and the running Worker
    // always agree on whether the bucket is bound. Everywhere else the
    // download routes are the plain 404.
    const downloads =
      serverDatabase.kind === "production" ? yield* connectReleaseDownloads : Downloads.none;
    const setUps =
      serverDatabase.kind === "none" ? undefined : yield* readDatabaseSetUps(serverDatabase.kind);

    const { makeServerRuntime } = yield* Effect.promise(() => import("./serverRuntime.ts"));
    const runtime = yield* makeServerRuntime({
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
    });

    if (slackLive !== undefined) {
      const live = runtime.reported("slack-live-queue");
      yield* consumeSlackLiveQueue(
        slackLive.queue,
        live(runtime.slack.takeEvents),
        live(runtime.slack.rewriteAuthors),
        live(runtime.slack.takeOutbound),
        live(runtime.slack.takeReadMarks),
      );
    }
    if (slackHistory !== undefined) {
      const history = runtime.reported("slack-history-queue");
      yield* consumeSlackHistoryQueue(slackHistory.queue, {
        history: history(runtime.slack.takeHistoryStep),
        sendHistory: slackHistory.sendHistory,
        files: history(runtime.slack.takeFileStep),
        enqueueSlackFiles: slackHistory.enqueueSlackFiles,
        uploads: history(runtime.slack.takeUploadStep),
        emojiImport: history(runtime.slack.takeEmojiImportStep),
        enqueueEmojiImport: slackHistory.enqueueEmojiImport,
        dmRemoval: history(runtime.slack.takeDmRemovalStep),
        enqueueDmRemoval: slackHistory.enqueueDmRemoval,
        dmPromotion: history(runtime.slack.takeDmPromotionStep),
        sendDmPromotion: slackHistory.sendDmPromotion,
      });
    }

    if (pushQueue !== undefined) {
      yield* consumePushQueue(pushQueue.queue, runtime.reported("push-queue")(runtime.deliverPush));
    }

    if (docProjectionQueue !== undefined) {
      yield* consumeDocProjectionQueue(
        docProjectionQueue,
        runtime.reported("doc-projection-queue")(runtime.projectDoc),
      );
    }

    // The message files' hourly sweep (`files/fileRemoval.ts`), for exactly
    // a Worker with a database, as the bucket above, so the plan and the
    // running Worker agree on the Cron Trigger. Under `alchemy dev` the cron
    // runs on a local timer.
    if (serverDatabase.kind !== "none") {
      yield* Cloudflare.Workers.cron(sweepSchedule, runtime.runHourlySweeps);
    }

    // Saved messages' reminders (`savedReminderSweep.ts`): their own Cron
    // Trigger, every minute, apart from the hourly sweeps above, for
    // exactly a Worker with a database, as they are.
    if (serverDatabase.kind !== "none") {
      yield* Cloudflare.Workers.cron(savedReminderSchedule, runtime.runSavedReminderSweep);
    }

    return {
      fetch: runtime.fetch,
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
