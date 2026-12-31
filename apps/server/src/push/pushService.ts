import {
  type Database,
  deletePushDeviceByToken,
  listPushRecipientsForDocComment,
  listPushRecipientsForMessage,
  listPushRecipientsForReaction,
  readPushBadge,
  readPushRecipientForDocPublicLink,
  readPushRecipientForSavedReminder,
  recordSentBadges,
  type PushDeviceTarget,
  type PushMessage,
  type PushRecipient,
} from "@zeke/db";
import {
  docCommentNotificationContent,
  docPublicLinkNotificationContent,
  type NotificationContent,
  notificationContent,
  type NotifyPlace,
  reactionNotificationContent,
  savedReminderNotificationContent,
} from "@zeke/shared/notificationRules";
import { Effect } from "effect";
import type { TimeoutError } from "effect/Cause";
import {
  type ApnsAlert,
  type ApnsAlertTarget,
  type ApnsBadge,
  type ApnsClient,
  type ApnsOutcome,
  type ApnsTarget,
  defaultRetrySeconds,
} from "./apnsClient.ts";
import type { FcmAlert, FcmClient } from "./fcmClient.ts";
import type { PushJob, PushWork } from "./pushJobs.ts";

/**
 * The push queue's consumer: what one job (`pushJobs.ts`) becomes.
 *
 * 1. With neither APNs (`apnsSetUp.ts`) nor FCM (`fcmSetUp.ts`) set up,
 *    nothing: the job is done.
 * 2. Who it notifies, read from Postgres by the shared rules
 *    (`listPushRecipientsForMessage` / `listPushRecipientsForReaction`, for
 *    a doc `listPushRecipientsForDocComment` /
 *    `readPushRecipientForDocPublicLink`, and for a saved message's
 *    reminder `readPushRecipientForSavedReminder`): every membership, role,
 *    setting and device as they are now. A doc comment never reaches a
 *    viewer; a reminder reaches its owner alone, unless paused.
 * 3. One alert to each of the others' reachable iOS (APNs) and Android (FCM)
 *    devices of a bundle that gateway is set up for (only the job's
 *    `targetDeviceId` for a retry of one device), worded by the shared
 *    rules with that person's "Show the message", carrying their app
 *    badge as it is now (`aps.badge` / `notification_count`, `listBadgeCounts`).
 *    Silent badge-only jobs (`job.kind === "badge"`) go to iOS only.
 * 4. A token APNs or FCM says is dead is deleted. When every alert should be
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
 * Nothing here logs an id, a token, a message's or a comment's words, or a
 * doc's title.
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
  /** `undefined` when FCM is not set up. */
  readonly fcm?: FcmClient | undefined;
  /** Queues per-device retries with their delays; `false` retries the original job. */
  readonly enqueueDelayed: PushWork["enqueueDelayed"];
}

/** One push planned for one device: an iOS alert, an iOS badge alone, or an Android alert. */
type PlannedPush =
  | { readonly kind: "ios-alert"; readonly device: PushDeviceTarget; readonly alert: ApnsAlert }
  | { readonly kind: "ios-badge"; readonly device: PushDeviceTarget; readonly badge: ApnsBadge }
  | { readonly kind: "android-alert"; readonly device: PushDeviceTarget; readonly alert: FcmAlert };

/** The badge `planned` sets on iOS, noted on its device once sent; `null` for none or Android. */
const recordedBadgeOf = (planned: PlannedPush) =>
  planned.kind === "ios-alert"
    ? planned.alert.badge
    : planned.kind === "ios-badge"
      ? planned.badge.badge
      : null;

/** Where APNs sends to `device`. */
const apnsTargetOf = (device: PushDeviceTarget): ApnsTarget => ({
  token: device.token,
  topic: device.bundleId,
  environment: device.environment,
});

interface GatewayBundles {
  readonly apns: ReadonlyArray<string> | undefined;
  readonly fcm: ReadonlyArray<string> | undefined;
}

/** Whether `device` matches `job`'s optional retry target and its platform gateway's bundles. */
const reachableForAlert = (device: PushDeviceTarget, job: PushJob, bundles: GatewayBundles) => {
  if (job.targetDeviceId !== undefined && device.id !== job.targetDeviceId) {
    return false;
  }
  if (device.platform === "ios") {
    // Never send to a device registered for a bundle APNs is not set up for:
    // APNs would answer DeviceTokenNotForTopic and delete healthy tokens if
    // APNS_BUNDLE_ID were misconfigured.
    return bundles.apns !== undefined && bundles.apns.includes(device.bundleId);
  }
  return bundles.fcm !== undefined && bundles.fcm.includes(device.bundleId);
};

/** Whether `device` may get a badge-only push: iOS only, with APNs configured for its bundle. */
const reachableForBadge = (
  device: PushDeviceTarget,
  job: PushJob,
  apnsBundleIds: ReadonlyArray<string>,
) =>
  device.platform === "ios" &&
  apnsBundleIds.includes(device.bundleId) &&
  (job.targetDeviceId === undefined || device.id === job.targetDeviceId);

/** The place a push's words name (notes conversations never reach here). */
const displayPlaceOf = (message: PushMessage): NotifyPlace =>
  message.isConversation
    ? { kind: "conversation", isNotes: false }
    : { kind: "channel", name: message.channelName ?? "" };

/** Where a tap on a message's alert goes. */
const messageTargetOf = (message: PushMessage): ApnsAlertTarget => ({
  kind: "message",
  workspaceId: message.workspaceId,
  channelId: message.channelId,
  messageId: message.messageId,
  parentMessageId: message.parentMessageId,
});

/** What one push's alerts share, whoever gets them. */
interface AlertPlace {
  /** Groups its alerts on the phone: the channel's id, or the doc's. */
  readonly threadId: string;
  readonly collapseId: string;
  readonly target: ApnsAlertTarget;
}

const alertsFor = (
  job: PushJob,
  bundles: GatewayBundles,
  place: AlertPlace,
  recipient: PushRecipient,
  content: NotificationContent,
): ReadonlyArray<PlannedPush> =>
  recipient.devices
    .filter((device) => reachableForAlert(device, job, bundles))
    .map((device): PlannedPush => {
      if (device.platform === "android") {
        return {
          kind: "android-alert",
          device,
          alert: {
            token: device.token,
            bundleId: device.bundleId,
            title: content.title,
            subtitle: content.subtitle,
            body: content.body,
            playSound: recipient.playSound,
            badge: recipient.badgeCount,
            collapseId: place.collapseId,
            target: place.target,
          },
        };
      }
      return {
        kind: "ios-alert",
        device,
        alert: {
          ...apnsTargetOf(device),
          title: content.title,
          subtitle: content.subtitle,
          body: content.body,
          threadId: place.threadId,
          playSound: recipient.playSound,
          badge: recipient.badgeCount,
          collapseId: place.collapseId,
          target: place.target,
        },
      };
    });

/** Why a doc comment reaches `recipient`, as its Inbox item says (`doc_reason`). */
const docCommentReasonOf = (recipient: PushRecipient, replyId: string | null) => {
  if (recipient.mentionsRecipient) {
    return "mention";
  }
  return replyId === null ? "comment" : "reply";
};

/** A badge alone for each of the person's iOS devices not already sent `badgeCount`. */
const badgePushesFor = (
  job: PushJob,
  apnsBundleIds: ReadonlyArray<string>,
  found: { readonly badgeCount: number; readonly devices: ReadonlyArray<PushDeviceTarget> },
): ReadonlyArray<PlannedPush> =>
  found.devices
    .filter(
      (device) =>
        reachableForBadge(device, job, apnsBundleIds) &&
        // The phone was sent this count already: nothing to send.
        device.sentBadge !== found.badgeCount,
    )
    .map((device) => ({
      kind: "ios-badge",
      device,
      badge: { ...apnsTargetOf(device), badge: found.badgeCount },
    }));

export const makePushDelivery = (deps: PushDeliveryDeps) => {
  const { apns, fcm, run } = deps;

  /** The job's pushes, or `undefined` when its read failed and it should be tried again. */
  const plan = (job: PushJob, bundles: GatewayBundles) =>
    Effect.gen(function* () {
      if (job.kind === "badge") {
        if (bundles.apns === undefined) {
          return [];
        }
        const found = yield* run(readPushBadge(job.userId));
        return found === undefined ? [] : badgePushesFor(job, bundles.apns, found);
      }
      if (job.kind === "message") {
        const found = yield* run(listPushRecipientsForMessage(job));
        if (found === undefined) {
          return [];
        }
        const { message } = found;
        const place = displayPlaceOf(message);
        const alertPlace: AlertPlace = {
          threadId: message.channelId,
          collapseId: `msg:${message.messageId}`,
          target: messageTargetOf(message),
        };
        return found.recipients.flatMap((recipient) =>
          alertsFor(
            job,
            bundles,
            alertPlace,
            recipient,
            notificationContent({
              showMessage: recipient.showMessage,
              mentionsReader: recipient.mentionsRecipient,
              place,
              workspaceName: message.workspaceName,
              authorName: message.authorName,
              sentByAgent: message.sentByAgent,
              text: message.text,
              mentions: message.mentions,
            }),
          ),
        );
      }
      if (job.kind === "doc_comment") {
        const found = yield* run(listPushRecipientsForDocComment(job));
        if (found === undefined) {
          return [];
        }
        const { comment } = found;
        const alertPlace: AlertPlace = {
          threadId: `doc:${comment.docId}`,
          collapseId: `doc-comment:${comment.replyId ?? comment.commentId}`,
          target: {
            kind: "doc",
            workspaceId: comment.workspaceId,
            docId: comment.docId,
            commentId: comment.commentId,
          },
        };
        return found.recipients.flatMap((recipient) =>
          alertsFor(
            job,
            bundles,
            alertPlace,
            recipient,
            docCommentNotificationContent({
              showMessage: recipient.showMessage,
              reason: docCommentReasonOf(recipient, comment.replyId),
              workspaceName: comment.workspaceName,
              authorName: comment.authorName,
              docTitle: comment.docTitle,
              text: comment.text,
              mentions: comment.mentions,
            }),
          ),
        );
      }
      if (job.kind === "saved_reminder") {
        const found = yield* run(readPushRecipientForSavedReminder(job));
        if (found === undefined) {
          return [];
        }
        const { message } = found;
        return alertsFor(
          job,
          bundles,
          {
            threadId: message.channelId,
            collapseId: `saved:${job.savedItemId}`,
            target: messageTargetOf(message),
          },
          found.recipient,
          savedReminderNotificationContent({
            showMessage: found.recipient.showMessage,
            place: found.place,
            workspaceName: message.workspaceName,
            authorName: message.authorName,
            text: message.text,
            mentions: message.mentions,
          }),
        );
      }
      if (job.kind === "doc_public_link") {
        const found = yield* run(readPushRecipientForDocPublicLink(job));
        if (found === undefined) {
          return [];
        }
        const { link } = found;
        return alertsFor(
          job,
          bundles,
          {
            threadId: `doc:${link.docId}`,
            collapseId: `doc-link:${link.docId}`,
            target: {
              kind: "doc",
              workspaceId: link.workspaceId,
              docId: link.docId,
              commentId: null,
            },
          },
          found.recipient,
          docPublicLinkNotificationContent(link),
        );
      }
      const found = yield* run(listPushRecipientsForReaction(job));
      if (found === undefined) {
        return [];
      }
      const { message, recipient } = found;
      return alertsFor(
        job,
        bundles,
        {
          threadId: message.channelId,
          collapseId: `react:${message.messageId}`,
          target: messageTargetOf(message),
        },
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

  /** Notes the badges that reached their iOS devices; a failure only costs a repeated badge later. */
  const noteSent = (sent: ReadonlyArray<{ readonly deviceId: string; readonly badge: number }>) =>
    run(recordSentBadges(sent)).pipe(
      Effect.catch(() =>
        Effect.logWarning("Noting the badges sent failed; a later read may send one again."),
      ),
    );

  const sendPlanned = (planned: PlannedPush): Effect.Effect<ApnsOutcome> => {
    if (planned.kind === "android-alert") {
      return fcm === undefined ? Effect.succeed({ kind: "drop" }) : fcm.send(planned.alert);
    }
    if (apns === undefined) {
      return Effect.succeed({ kind: "drop" });
    }
    return planned.kind === "ios-alert" ? apns.send(planned.alert) : apns.sendBadge(planned.badge);
  };

  const deliver = (job: PushJob): Effect.Effect<PushResult> =>
    Effect.gen(function* () {
      if (apns === undefined && fcm === undefined) {
        return done;
      }
      if (job.kind === "badge" && apns === undefined) {
        return done;
      }
      const pushes = yield* plan(job, { apns: apns?.bundleIds, fcm: fcm?.bundleIds });
      if (pushes === undefined) {
        return { retryInSeconds: defaultRetrySeconds };
      }
      const outcomes = yield* Effect.forEach(
        pushes,
        (planned) =>
          Effect.map(sendPlanned(planned), (outcome): readonly [PlannedPush, ApnsOutcome] => [
            planned,
            outcome,
          ]),
        { concurrency: 4 },
      );
      const retries: Array<{ readonly device: PushDeviceTarget; readonly seconds: number }> = [];
      const sent: Array<{ readonly deviceId: string; readonly badge: number }> = [];
      for (const [planned, outcome] of outcomes) {
        const { device } = planned;
        const badge = recordedBadgeOf(planned);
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
