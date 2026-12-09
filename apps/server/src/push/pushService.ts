import {
  type Database,
  deletePushDeviceByToken,
  listPushRecipientsForMessage,
  listPushRecipientsForReaction,
  type PushDeviceTarget,
  type PushMessage,
  type PushRecipient,
} from "@zeke/db";
import {
  type NotificationContent,
  notificationContent,
  type NotifyPlace,
  reactionNotificationContent,
} from "@zeke/shared/notificationRules";
import { Effect } from "effect";
import type { TimeoutError } from "effect/Cause";
import type { Rooms } from "../Rooms.ts";
import {
  type ApnsAlert,
  type ApnsClient,
  type ApnsOutcome,
  defaultRetrySeconds,
} from "./apnsClient.ts";
import type { PushJob, PushWork } from "./pushJobs.ts";

/**
 * The push queue's consumer: what one job (`pushJobs.ts`) becomes.
 *
 * 1. With APNs not set up (`apnsSetUp.ts`), nothing: the job is done.
 * 2. Who it notifies, read from Postgres by the shared rules
 *    (`listPushRecipientsForMessage` / `listPushRecipientsForReaction`):
 *    every membership, setting and device as they are now.
 * 3. Someone with the desktop app open in that workspace (online on desktop
 *    in its room, `Rooms.desktopOnlineUsers`) gets no push: the computer
 *    shows it. Someone open only on a phone still gets APNs alerts so iOS
 *    can present banners for other channels while keeping the open one quiet.
 * 4. One alert to each of the others' iOS devices of a bundle APNs is set
 *    up for, to that bundle's topic (only the job's
 *    `targetDeviceId` for a retry of one device), worded by the shared
 *    rules with that person's "Show the message".
 * 5. A token APNs says is dead is deleted. When every alert should be
 *    tried again, the whole job is retried; when only some should, each of
 *    those devices gets a delayed job of its own so devices already reached
 *    are normally not alerted twice. If handing off those jobs fails, the
 *    whole job is retried instead (trading a possible duplicate, softened
 *    by the collapse ID, for never dropping pending phones).
 *
 * Nothing here logs an id, a token or a message's words.
 */

/** What became of a job: done, or tried again in so many seconds. */
export interface PushResult {
  readonly retryInSeconds: number | null;
}

const done: PushResult = { retryInSeconds: null };

export interface PushDeliveryDeps {
  readonly run: <A, E>(query: Effect.Effect<A, E, Database>) => Effect.Effect<A, E | TimeoutError>;
  /** `undefined` when APNs is not set up. */
  readonly apns: ApnsClient | undefined;
  readonly rooms: Rooms["Service"];
  /** Queues per-device retries with their delays; `false` retries the original job. */
  readonly enqueueRetries: PushWork["enqueueRetries"];
}

/** One alert planned for one device. */
interface PlannedAlert {
  readonly device: PushDeviceTarget;
  readonly alert: ApnsAlert;
}

/** The place a push's words name (notes conversations never reach here). */
const displayPlaceOf = (message: PushMessage): NotifyPlace =>
  message.isConversation
    ? { kind: "conversation", isNotes: false }
    : { kind: "channel", name: message.channelName ?? "" };

const alertsFor = (
  job: PushJob,
  apnsBundleIds: ReadonlyArray<string>,
  message: PushMessage,
  recipient: PushRecipient,
  content: NotificationContent,
  collapseId: string,
): ReadonlyArray<PlannedAlert> =>
  recipient.devices
    .filter(
      (device) =>
        device.platform === "ios" &&
        // Never send to a device registered for a bundle APNs is not set up for:
        // APNs would answer DeviceTokenNotForTopic and delete healthy tokens if
        // APNS_BUNDLE_ID were misconfigured.
        apnsBundleIds.includes(device.bundleId) &&
        (job.targetDeviceId === undefined || device.id === job.targetDeviceId),
    )
    .map((device) => ({
      device,
      alert: {
        token: device.token,
        topic: device.bundleId,
        environment: device.environment,
        title: content.title,
        subtitle: content.subtitle,
        body: content.body,
        threadId: message.channelId,
        playSound: recipient.playSound,
        collapseId,
        target: {
          workspaceId: message.workspaceId,
          channelId: message.channelId,
          messageId: message.messageId,
          parentMessageId: message.parentMessageId,
        },
      },
    }));

export const makePushDelivery = (deps: PushDeliveryDeps) => {
  const { apns, rooms, run } = deps;

  /** Who is online on desktop in the workspace, asked only when someone would get a push. */
  const offline = (workspaceId: string, recipients: ReadonlyArray<PushRecipient>) =>
    Effect.gen(function* () {
      if (recipients.length === 0) {
        return recipients;
      }
      const online = new Set(yield* rooms.desktopOnlineUsers(workspaceId));
      return recipients.filter((recipient) => !online.has(recipient.userId));
    });

  /** The job's alerts, or `undefined` when its read failed and it should be tried again. */
  const plan = (job: PushJob, apnsBundleIds: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      if (job.kind === "message") {
        const found = yield* run(listPushRecipientsForMessage(job));
        if (found === undefined) {
          return [];
        }
        const { message } = found;
        const place = displayPlaceOf(message);
        const recipients = yield* offline(message.workspaceId, found.recipients);
        return recipients.flatMap((recipient) =>
          alertsFor(
            job,
            apnsBundleIds,
            message,
            recipient,
            notificationContent({
              showMessage: recipient.showMessage,
              mentionsReader: recipient.mentionsRecipient,
              place,
              workspaceName: message.workspaceName,
              authorName: message.authorName,
              text: message.text,
              mentions: message.mentions,
            }),
            `msg:${message.messageId}`,
          ),
        );
      }
      const found = yield* run(listPushRecipientsForReaction(job));
      if (found === undefined) {
        return [];
      }
      const { message, recipient } = found;
      const recipients = yield* offline(message.workspaceId, [recipient]);
      return recipients.flatMap((reached) =>
        alertsFor(
          job,
          apnsBundleIds,
          message,
          reached,
          reactionNotificationContent({
            showMessage: reached.showMessage,
            place: displayPlaceOf(message),
            workspaceName: message.workspaceName,
            firstReactorName: found.reactorName,
            reactorCount: 1,
            emoji: [found.emoji],
            text: message.text,
            mentions: message.mentions,
          }),
          `react:${message.messageId}`,
        ),
      );
    }).pipe(
      Effect.catch(() =>
        Effect.logWarning("Reading a push's recipients failed; it is tried again.").pipe(
          Effect.as(undefined),
        ),
      ),
    );

  const forget = (device: PushDeviceTarget) =>
    run(
      deletePushDeviceByToken({
        platform: device.platform,
        environment: device.environment,
        token: device.token,
      }),
    ).pipe(
      Effect.asVoid,
      Effect.catch(() =>
        Effect.logWarning("Removing a dead push token failed; its next push removes it."),
      ),
    );

  const deliver = (job: PushJob): Effect.Effect<PushResult> =>
    Effect.gen(function* () {
      if (apns === undefined) {
        return done;
      }
      const alerts = yield* plan(job, apns.bundleIds);
      if (alerts === undefined) {
        return { retryInSeconds: defaultRetrySeconds };
      }
      const outcomes = yield* Effect.forEach(
        alerts,
        (planned) =>
          Effect.map(apns.send(planned.alert), (outcome): readonly [PlannedAlert, ApnsOutcome] => [
            planned,
            outcome,
          ]),
        { concurrency: 4 },
      );
      const retries: Array<{ readonly device: PushDeviceTarget; readonly seconds: number }> = [];
      for (const [{ device }, outcome] of outcomes) {
        if (outcome.kind === "delete-token") {
          yield* forget(device);
        } else if (outcome.kind === "retry") {
          retries.push({ device, seconds: outcome.retryInSeconds });
        }
      }
      if (retries.length === 0) {
        return done;
      }
      const maxRetrySeconds = Math.max(...retries.map((retry) => retry.seconds));
      if (retries.length === outcomes.length) {
        // Nobody was reached: trying the whole job again alerts nobody twice.
        return { retryInSeconds: maxRetrySeconds };
      }
      const handedOff = yield* deps.enqueueRetries(
        retries.map(({ device, seconds }) => ({
          job: { ...job, targetDeviceId: device.id },
          delaySeconds: seconds,
        })),
      );
      // Preserve unfinished work when the retry handoff fails so the queue
      // never acknowledges and drops the pending devices.
      return handedOff ? done : { retryInSeconds: maxRetrySeconds };
    });

  return { deliver };
};
