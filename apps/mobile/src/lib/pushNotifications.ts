import { isRecord, isUuid } from "./wire.ts";

/**
 * The pure rules of pushes on the phone: what a device token and an
 * environment must be (`RegisterPushDeviceRequest`), where a push's tap goes
 * (the target the server writes beside `aps`, `apnsClient.ts`), and whether
 * a push that arrives while the app is open shows a banner.
 */

/** The platforms the mobile app registers push devices for. */
export type PushDevicePlatform = "ios" | "android";

/** An APNs device token as the server takes it: 64 to 200 hexadecimal characters. */
const apnsTokenPattern = /^[0-9a-fA-F]{64,200}$/;

/** An FCM registration token as the server takes it: 32 to 512 case-sensitive token characters. */
const fcmTokenPattern = /^[A-Za-z0-9:_.-]{32,512}$/;

export const isApnsDeviceToken = (value: unknown): value is string =>
  typeof value === "string" && apnsTokenPattern.test(value);

export const isFcmDeviceToken = (value: unknown): value is string =>
  typeof value === "string" && fcmTokenPattern.test(value);

export const isPushDeviceToken = (platform: PushDevicePlatform, value: unknown): value is string =>
  platform === "ios" ? isApnsDeviceToken(value) : isFcmDeviceToken(value);

/**
 * APNs' gateway for this run: a development run of the app (Xcode, a
 * development client) gets sandbox tokens, a TestFlight or App Store build
 * production ones.
 */
export const pushEnvironmentOf = (isDevRuntime: boolean): "production" | "sandbox" =>
  isDevRuntime ? "sandbox" : "production";

/** Where a message push's tap goes: the message, in its channel, or in its thread. */
export interface MessagePushTarget {
  readonly kind: "message";
  readonly workspaceId: string;
  readonly channelId: string;
  readonly messageId: string;
  /** The thread's parent for a reply, else `null`. */
  readonly parentMessageId: string | null;
}

/** Where a doc push's tap goes: the doc, at one of its comments, or at its top. */
export interface DocPushTarget {
  readonly kind: "doc";
  readonly workspaceId: string;
  readonly docId: string;
  /** The comment to open (a comment, a reply or a mention), or `null` for a public link. */
  readonly commentId: string | null;
}

/** Where a push's tap goes. */
export type PushTarget = MessagePushTarget | DocPushTarget;

/** An optional id: absent and `null` are none, anything else must be a UUID. */
const optionalUuid = (value: unknown): string | null | undefined => {
  if (value === undefined || value === null) {
    return null;
  }
  return isUuid(value) ? value : undefined;
};

/**
 * The target of a push's custom data, or `undefined` when it carries none
 * this app can trust: every id must be a UUID, so nothing else becomes a
 * route. A doc's push says `kind: "doc"` (`apnsClient.ts`); a message's
 * has no `kind`, as builds from before docs read it.
 */
export const pushTargetOf = (data: unknown): PushTarget | undefined => {
  if (!isRecord(data)) {
    return undefined;
  }
  const { workspaceId } = data;
  if (!isUuid(workspaceId)) {
    return undefined;
  }
  if (data["kind"] === "doc") {
    const { docId } = data;
    const commentId = optionalUuid(data["commentId"]);
    if (!isUuid(docId) || commentId === undefined) {
      return undefined;
    }
    return { kind: "doc", workspaceId, docId, commentId };
  }
  if (data["kind"] !== undefined) {
    return undefined;
  }
  const { channelId, messageId } = data;
  const parentMessageId = optionalUuid(data["parentMessageId"]);
  if (!isUuid(channelId) || !isUuid(messageId) || parentMessageId === undefined) {
    return undefined;
  }
  return { kind: "message", workspaceId, channelId, messageId, parentMessageId };
};

/** The route of a channel, or of a thread in it. */
export const channelTargetPath = (target: {
  readonly channelId: string;
  readonly parentMessageId: string | null;
}): string => {
  const channel = `/channel/${encodeURIComponent(target.channelId)}`;
  return target.parentMessageId === null
    ? channel
    : `${channel}/thread/${encodeURIComponent(target.parentMessageId)}`;
};

/** The route of a doc, opening `commentId`'s thread when one is given. */
export const docTargetPath = (target: {
  readonly docId: string;
  readonly commentId: string | null;
}): string => {
  const doc = `/doc/${encodeURIComponent(target.docId)}`;
  return target.commentId === null
    ? doc
    : `${doc}?commentId=${encodeURIComponent(target.commentId)}`;
};

/**
 * The route of one message, opened at it: a reply in its thread, any other
 * in its channel. A reply's `sequence`, when known, tells the thread when it
 * has read back past it. The screen reads them with `messageTargetOf`.
 */
export const messageTargetPath = (target: {
  readonly channelId: string;
  readonly messageId: string;
  readonly parentMessageId: string | null;
  readonly sequence?: number | null;
}): string => {
  const query = new URLSearchParams({ messageId: target.messageId });
  if (
    target.parentMessageId !== null &&
    target.sequence !== undefined &&
    target.sequence !== null
  ) {
    query.set("sequence", String(target.sequence));
  }
  return `${channelTargetPath(target)}?${query.toString()}`;
};

/**
 * The route a tap opens: a message in its thread (a reply) or its channel,
 * opened at it, so a saved message's reminder lands on the message it is
 * about; a doc, at its comment.
 */
export const pushTargetPath = (target: PushTarget): string =>
  target.kind === "doc" ? docTargetPath(target) : messageTargetPath(target);

/** A channel, a thread or a doc on screen, which needs no banner for its own pushes. */
export type PushFocus =
  | {
      readonly kind: "channel";
      readonly channelId: string;
      readonly parentMessageId: string | null;
    }
  | { readonly kind: "doc"; readonly docId: string };

/**
 * Whether a push that arrives while the app is open shows its banner: only
 * the exact channel (or thread) on screen stays quiet, since its message is
 * already in view, and so does any push of the doc on screen, whose
 * comments and link show in it. A push this app cannot read shows, as iOS
 * would.
 */
export const shouldPresent = (target: PushTarget | undefined, focus: PushFocus | null): boolean => {
  if (target === undefined || focus === null) {
    return true;
  }
  if (target.kind === "doc" || focus.kind === "doc") {
    return !(target.kind === "doc" && focus.kind === "doc" && target.docId === focus.docId);
  }
  return target.channelId !== focus.channelId || target.parentMessageId !== focus.parentMessageId;
};

/**
 * The comment to focus when a doc push's tap lands on the doc already on
 * screen (`currentPath`, as `usePathname` reads it): the same doc is not
 * opened twice, its screen only moves to the comment. `undefined` when
 * the tap opens a new screen.
 */
export const sameDocCommentOf = (currentPath: string, path: string): string | null | undefined => {
  const [route, query = ""] = path.split("?");
  if (route === undefined || !route.startsWith("/doc/") || currentPath !== route) {
    return undefined;
  }
  // `docTargetPath` writes at most `commentId=<uuid>`, which needs no decoding.
  const commentId = /^commentId=([^&]+)$/.exec(query)?.[1];
  return commentId !== undefined && isUuid(commentId) ? commentId : null;
};

export type PushPermission = "granted" | "denied" | "undetermined";
