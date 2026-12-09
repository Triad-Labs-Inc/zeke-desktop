import { isRecord, isUuid } from "./wire.ts";

/**
 * The pure rules of pushes on the phone: what a device token and an
 * environment must be (`RegisterPushDeviceRequest`), where a push's tap goes
 * (the target the server writes beside `aps`, `apnsClient.ts`), and whether
 * a push that arrives while the app is open shows a banner.
 */

/** An APNs device token as the server takes it: 64 to 200 hexadecimal characters. */
const apnsTokenPattern = /^[0-9a-fA-F]{64,200}$/;

export const isApnsDeviceToken = (value: unknown): value is string =>
  typeof value === "string" && apnsTokenPattern.test(value);

/**
 * APNs' gateway for this run: a development run of the app (Xcode, a
 * development client) gets sandbox tokens, a TestFlight or App Store build
 * production ones.
 */
export const pushEnvironmentOf = (isDevRuntime: boolean): "production" | "sandbox" =>
  isDevRuntime ? "sandbox" : "production";

/** Where a push's tap goes: the message, in its channel, or in its thread. */
export interface PushTarget {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly messageId: string;
  /** The thread's parent for a reply, else `null`. */
  readonly parentMessageId: string | null;
}

/**
 * The target of a push's custom data, or `undefined` when it carries none
 * this app can trust: every id must be a UUID, so nothing else becomes a
 * route.
 */
export const pushTargetOf = (data: unknown): PushTarget | undefined => {
  if (!isRecord(data)) {
    return undefined;
  }
  const { workspaceId, channelId, messageId, parentMessageId } = data;
  if (!isUuid(workspaceId) || !isUuid(channelId) || !isUuid(messageId)) {
    return undefined;
  }
  if (parentMessageId !== undefined && parentMessageId !== null && !isUuid(parentMessageId)) {
    return undefined;
  }
  return {
    workspaceId,
    channelId,
    messageId,
    parentMessageId: typeof parentMessageId === "string" ? parentMessageId : null,
  };
};

/** The route a tap opens: the thread of a reply, else the channel. */
export const pushTargetPath = (
  target: Pick<PushTarget, "channelId" | "parentMessageId">,
): string => {
  const channel = `/channel/${encodeURIComponent(target.channelId)}`;
  return target.parentMessageId === null
    ? channel
    : `${channel}/thread/${encodeURIComponent(target.parentMessageId)}`;
};

/** A channel or thread on screen, which needs no banner for its own messages. */
export interface PushFocus {
  readonly channelId: string;
  readonly parentMessageId: string | null;
}

/**
 * Whether a push that arrives while the app is open shows its banner: only
 * the exact channel (or thread) on screen stays quiet, since its message is
 * already in view. A push this app cannot read shows, as iOS would.
 */
export const shouldPresent = (target: PushTarget | undefined, focus: PushFocus | null): boolean =>
  target === undefined ||
  focus === null ||
  target.channelId !== focus.channelId ||
  target.parentMessageId !== focus.parentMessageId;

export type PushPermission = "granted" | "denied" | "undetermined";
