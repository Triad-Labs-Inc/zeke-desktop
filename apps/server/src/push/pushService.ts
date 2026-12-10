import {
  type Database,
  deletePushDeviceByToken,
  listPushRecipientsForMessage,
  listPushRecipientsForReaction,
  readPushBadge,
  recordSentBadges,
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
import {
  type ApnsAlert,
  type ApnsBadge,
  type ApnsClient,
  type ApnsOutcome,
  type ApnsTarget,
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
 * 3. One alert to each of the others' iOS devices of a bundle APNs is set
 *    up for, to that bundle's topic (only the job's
 *    `targetDeviceId` for a retry of one device), worded by the shared
 *    rules with that person's "Show the message", carrying their app
 *    badge as it is now (`aps.badge`, `listBadgeCounts`).
 * 4. A token APNs says is dead is deleted. When every alert should be
 *    tried again, the whole job is retried; when only some should, each of
 *    those devices gets a delayed job of its own so devices already reached
 *    are normally not alerted twice. If handing off those jobs fails, the
 *    whole job is retried instead (trading a possible duplicate, softened
 *    by the collapse ID, for never dropping pending phones).
 *
 * Whether the person has the desktop app open never matters: the phone
 * gets every push the rules allow. Guessing that someone is at their
 * computer (a click within minutes, a laptop asleep but not yet timed out)
 * dropped pushes nobody saw anywhere; a push that also shows on desktop
 * costs a second buzz, not a missed message.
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
  /** Queues per-device retries with their delays; `false` retries the original job. */
  readonly enqueueDelayed: PushWork["enqueueDelayed"];
}

/** One push planned for one device: an alert, or a badge alone. */
type PlannedPush =
  | { readonly kind: "alert"; readonly device: PushDeviceTarget; readonly alert: ApnsAlert }
  | { readonly kind: "badge"; readonly device: PushDeviceTarget; readonly badge: ApnsBadge };

/** The badge `planned` sets, noted on its device once sent; `null` for none. */
const badgeOf = (planned: PlannedPush) =>
  planned.kind === "alert" ? planned.alert.badge : planned.badge.badge;

/** Where APNs sends to `device`. */
const apnsTargetOf = (device: PushDeviceTarget): ApnsTarget => ({
  token: device.token,
  topic: device.bundleId,
  environment: device.environment,
});

/** Whether `device` may get `job`'s push: iOS, a bundle APNs is set up for, the retry's device. */
const reachable = (device: PushDeviceTarget, job: PushJob, apnsBundleIds: ReadonlyArray<string>) =>
  device.platform === "ios" &&
  // Never send to a device registered for a bundle APNs is not set up for:
  // APNs would answer DeviceTokenNotForTopic and delete healthy tokens if
  // APNS_BUNDLE_ID were misconfigured.
  apnsBundleIds.includes(device.bundleId) &&
  (job.targetDeviceId === undefined || device.id === job.targetDeviceId);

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
): ReadonlyArray<PlannedPush> =>
  recipient.devices
    .filter((device) => reachable(device, job, apnsBundleIds))
    .map((device): PlannedPush => ({
      kind: "alert",
      device,
      alert: {
        ...apnsTargetOf(device),
        title: content.title,
        subtitle: content.subtitle,
        body: content.body,
        threadId: message.channelId,
        playSound: recipient.playSound,
        badge: recipient.badgeCount,
        collapseId,
        target: {
          workspaceId: message.workspaceId,
          channelId: message.channelId,
          messageId: message.messageId,
          parentMessageId: message.parentMessageId,
        },
      },
    }));

/** A badge alone for each of the person's devices not already sent `badgeCount`. */
const badgePushesFor = (
  job: PushJob,
  apnsBundleIds: ReadonlyArray<string>,
  found: { readonly badgeCount: number; readonly devices: ReadonlyArray<PushDeviceTarget> },
): ReadonlyArray<PlannedPush> =>
  found.devices
    .filter(
      (device) =>
        reachable(device, job, apnsBundleIds) &&
        // The phone was sent this count already: nothing to send.
        device.sentBadge !== found.badgeCount,
    )
    .map((device) => ({
      kind: "badge",
      device,
      badge: { ...apnsTargetOf(device), badge: found.badgeCount },
    }));

export const makePushDelivery = (deps: PushDeliveryDeps) => {
  const { apns, run } = deps;

  /** The job's pushes, or `undefined` when its read failed and it should be tried again. */
  const plan = (job: PushJob, apnsBundleIds: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      if (job.kind === "badge") {
        const found = yield* run(readPushBadge(job.userId));
        return found === undefined ? [] : badgePushesFor(job, apnsBundleIds, found);
      }
      if (job.kind === "message") {
        const found = yield* run(listPushRecipientsForMessage(job));
        if (found === undefined) {
          return [];
        }
        const { message } = found;
        const place = displayPlaceOf(message);
        return found.recipients.flatMap((recipient) =>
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
      return alertsFor(
        job,
        apnsBundleIds,
        message,
        recipient,
        reactionNotificationContent({
          showMessage: recipient.showMessage,
          place: displayPlaceOf(message),
          workspaceName: message.workspaceName,
          firstReactorName: found.reactorName,
          reactorCount: 1,
          emoji: [found.emoji],
          text: message.text,
          mentions: message.mentions,
        }),
        `react:${message.messageId}`,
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

  /** Notes the badges that reached their devices; a failure only costs a repeated badge later. */
  const noteSent = (sent: ReadonlyArray<{ readonly deviceId: string; readonly badge: number }>) =>
    run(recordSentBadges(sent)).pipe(
      Effect.catch(() =>
        Effect.logWarning("Noting the badges sent failed; a later read may send one again."),
      ),
    );

  const deliver = (job: PushJob): Effect.Effect<PushResult> =>
    Effect.gen(function* () {
      if (apns === undefined) {
        return done;
      }
      const pushes = yield* plan(job, apns.bundleIds);
      if (pushes === undefined) {
        return { retryInSeconds: defaultRetrySeconds };
      }
      const outcomes = yield* Effect.forEach(
        pushes,
        (planned) =>
          Effect.map(
            planned.kind === "alert" ? apns.send(planned.alert) : apns.sendBadge(planned.badge),
            (outcome): readonly [PlannedPush, ApnsOutcome] => [planned, outcome],
          ),
        { concurrency: 4 },
      );
      const retries: Array<{ readonly device: PushDeviceTarget; readonly seconds: number }> = [];
      const sent: Array<{ readonly deviceId: string; readonly badge: number }> = [];
      for (const [planned, outcome] of outcomes) {
        const { device } = planned;
        const badge = badgeOf(planned);
        if (outcome.kind === "delete-token") {
          yield* forget(device);
        } else if (outcome.kind === "retry") {
          retries.push({ device, seconds: outcome.retryInSeconds });
        } else if (outcome.kind === "sent" && badge !== null) {
          sent.push({ deviceId: device.id, badge });
        }
      }
      yield* noteSent(sent);
      if (retries.length === 0) {
        return done;
      }
      const maxRetrySeconds = Math.max(...retries.map((retry) => retry.seconds));
      if (retries.length === outcomes.length) {
        // Nobody was reached: trying the whole job again alerts nobody twice.
        return { retryInSeconds: maxRetrySeconds };
      }
      const handedOff = yield* deps.enqueueDelayed(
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
