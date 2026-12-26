import { mobileLinkScheme } from "@zeke/shared/desktopSignIn";
import type { J1Screen } from "../state/j1Router.ts";
import { channelRow, conversationRow, type SidebarInput, type SidebarRow } from "./sidebarModel.ts";
import type { Conversation } from "./wire.ts";

/**
 * Plain rules of an incoming share from another app (iOS Share Extension or
 * Android `ACTION_SEND` / `ACTION_SEND_MULTIPLE`): reading the handoff link,
 * combining shared text and links with an existing draft, normalizing local
 * file addresses, and listing the channels and conversations a person may
 * share into. No React Native here, so every rule runs in Vitest.
 */

const mobileSchemes: ReadonlyArray<string> = Object.values(mobileLinkScheme);

/** Matches `deepLinks.ts`: longer than any real handoff link. */
const maxShareLinkLength = 1024;

/**
 * Whether `link` is `expo-share-intent`'s iOS handoff URL for `scheme`:
 * `<scheme>://dataUrl=<key>` (optionally with a `#media`/`#file`/`#weburl`/`#text`
 * fragment). Checked strictly so foreign schemes never steer the router.
 */
export const isShareIntentLink = (link: string, scheme: string): boolean => {
  if (!mobileSchemes.includes(scheme) || link.length > maxShareLinkLength) {
    return false;
  }
  return link.startsWith(`${scheme}://dataUrl=`);
};

/** One file reported by `expo-share-intent`, before local checks or copying. */
export interface IncomingShareFile {
  readonly path: string | null | undefined;
  readonly fileName: string | null | undefined;
  readonly mimeType: string | null | undefined;
  readonly size: number | null | undefined;
  readonly width: number | null | undefined;
  readonly height: number | null | undefined;
}

/** What `expo-share-intent` hands over from the share sheet. */
export interface IncomingSharePayload {
  readonly text: string | null | undefined;
  readonly webUrl: string | null | undefined;
  readonly title: string | null | undefined;
  readonly files: ReadonlyArray<IncomingShareFile> | null | undefined;
}

/**
 * Turns a share's `text` and `webUrl` into one message draft string without
 * duplicating the link when `text` already contains it.
 */
export const composeSharedText = (
  payload: Pick<IncomingSharePayload, "text" | "webUrl">,
): string => {
  const text = payload.text?.trim() ?? "";
  const webUrl = payload.webUrl?.trim() ?? "";
  if (text !== "" && webUrl !== "") {
    return text.includes(webUrl) ? text : `${text}\n${webUrl}`;
  }
  return text || webUrl;
};

/**
 * Appends `sharedText` to an unsent draft already in a channel's message box
 * without clobbering what the person typed or duplicating an identical tail.
 */
export const mergeSharedDraft = (existingDraft: string, sharedText: string): string => {
  const shared = sharedText.trim();
  if (shared === "") {
    return existingDraft;
  }
  const existing = existingDraft.trimEnd();
  if (existing.trim() === "") {
    return shared;
  }
  if (existing.endsWith(shared)) {
    return existingDraft;
  }
  return `${existing}\n${shared}`;
};

/**
 * Normalizes a local file address from iOS or Android into a `file://` or
 * `content://` URI, refusing remote URLs or blank strings.
 */
export const normalizeLocalFileUri = (rawPath: string | null | undefined): string | null => {
  const trimmed = rawPath?.trim() ?? "";
  if (trimmed === "") {
    return null;
  }
  if (trimmed.startsWith("file://") || trimmed.startsWith("content://")) {
    return trimmed;
  }
  if (trimmed.startsWith("/")) {
    // Encode each segment so spaces, `#`, and `%` in POSIX paths stay valid `file://` URIs.
    const encoded = trimmed
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    return `file://${encoded}`;
  }
  return null;
};

const heicMimeTypes = new Set([
  "image/heic",
  "image/heif",
  "image/heic-sequence",
  "image/heif-sequence",
]);

const rasterImageExtensions = new Set(["jpg", "jpeg", "png", "gif", "webp", "heic", "heif"]);

const extensionOf = (name: string): string => {
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : "";
};

/** Whether a shared file is a HEIC/HEIF photo that should convert to JPEG for every Zeke app. */
export const isHeicImage = (name: string, mimeType: string | null): boolean => {
  const mime = mimeType?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (heicMimeTypes.has(mime)) {
    return true;
  }
  const ext = extensionOf(name);
  return ext === "heic" || ext === "heif";
};

/**
 * Whether a shared file is a raster picture (excluding SVG, which Zeke treats
 * as a file card rather than an image thumbnail).
 */
export const isImageShareFile = (name: string, mimeType: string | null): boolean => {
  const mime = mimeType?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mime === "image/svg+xml") {
    return false;
  }
  if (mime.startsWith("image/")) {
    return true;
  }
  return rasterImageExtensions.has(extensionOf(name));
};

/** Replaces `name`'s last extension (or appends `.nextExt` when it has none). */
export const replaceExtension = (name: string, nextExt: string): string => {
  const cleanExt = nextExt.replace(/^\./, "");
  const dot = name.lastIndexOf(".");
  if (dot > 0 && dot < name.length - 1) {
    return `${name.slice(0, dot)}.${cleanExt}`;
  }
  return `${name}.${cleanExt}`;
};

const fallbackNameForMime = (mimeType: string | null, index: number): string => {
  const mime = mimeType?.split(";")[0]?.trim().toLowerCase() ?? "";
  const suffix = index === 0 ? "" : `-${String(index + 1)}`;
  if (mime === "application/pdf") {
    return `Shared-document${suffix}.pdf`;
  }
  if (mime.startsWith("image/")) {
    const ext = mime === "image/png" ? "png" : mime === "image/gif" ? "gif" : "jpg";
    return `Shared-photo${suffix}.${ext}`;
  }
  if (mime.startsWith("video/")) {
    return `Shared-video${suffix}.mp4`;
  }
  if (mime.startsWith("audio/")) {
    return `Shared-audio${suffix}.m4a`;
  }
  if (mime === "text/plain") {
    return `Shared-text${suffix}.txt`;
  }
  return `Shared-file${suffix}`;
};

/** Picks a displayable file name from a shared file's URI or MIME type when none was supplied. */
export const fallbackShareFileName = (
  uri: string,
  mimeType: string | null,
  index: number,
): string => {
  const withoutQuery = uri.split(/[?#]/, 1)[0] ?? "";
  const raw = withoutQuery.split("/").pop() ?? "";
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw).trim();
  } catch {
    decoded = raw.trim();
  }
  if (decoded !== "" && !decoded.startsWith(".") && decoded !== "content") {
    return decoded;
  }
  return fallbackNameForMime(mimeType, index);
};

/** Stable fingerprint of one incoming share so re-renders or foregrounding never re-open it. */
export const sharePayloadSignature = (payload: IncomingSharePayload): string => {
  const text = payload.text?.trim() ?? "";
  const webUrl = payload.webUrl?.trim() ?? "";
  const title = payload.title?.trim() ?? "";
  const files = (payload.files ?? []).map((file) =>
    [
      file.path ?? "",
      file.fileName ?? "",
      file.mimeType ?? "",
      file.size === null || file.size === undefined ? "" : String(file.size),
    ].join("|"),
  );
  return JSON.stringify({ text, webUrl, title, files });
};

export interface ShareDestinationInput extends SidebarInput {
  readonly hiddenConversations: ReadonlyArray<Conversation>;
}

export type ShareDestinationSectionKey = "recent" | "channels" | "dms";

export interface ShareDestinationSection {
  readonly key: ShareDestinationSectionKey;
  readonly title: string;
  readonly rows: ReadonlyArray<SidebarRow>;
}

/** Spoken label for a destination; the lock of a private channel is only drawn. */
export const shareDestinationLabel = ({
  kind,
  title,
  isPrivate,
}: Pick<SidebarRow, "kind" | "title" | "isPrivate">) =>
  kind === "channel" ? `Share to #${title}${isPrivate ? ", private" : ""}` : `Share to ${title}`;

const maxRecentDestinations = 6;

const byTitle = (a: SidebarRow, b: SidebarRow) =>
  a.title.localeCompare(b.title, undefined, { sensitivity: "base" }) || a.id.localeCompare(b.id);

const byRecent = (a: SidebarRow, b: SidebarRow) => {
  if (a.activityAt !== b.activityAt) {
    if (a.activityAt === null) {
      return 1;
    }
    if (b.activityAt === null) {
      return -1;
    }
    return b.activityAt - a.activityAt;
  }
  return byTitle(a, b);
};

const matchesDestination = (row: SidebarRow, needle: string): boolean => {
  if (row.title.toLocaleLowerCase().includes(needle)) {
    return true;
  }
  if (row.kind === "channel" && `#${row.title}`.toLocaleLowerCase().includes(needle)) {
    return true;
  }
  return row.company !== null && row.company.toLocaleLowerCase().includes(needle);
};

/**
 * The channels and conversations the person can share into, grouped into
 * Recent, Channels, and Direct messages when idle, or matching Channels and
 * Direct messages while searching. Archived channels are left out because
 * nobody can post in them.
 */
export const shareDestinationSections = (
  input: ShareDestinationInput,
  query: string,
): ReadonlyArray<ShareDestinationSection> => {
  const channelRows = input.channels
    .filter((channel) => channel.archivedAt === undefined || channel.archivedAt === null)
    .map((channel) => channelRow(channel, input))
    .sort(byTitle);

  const seenConversationIds = new Set<string>();
  const allConversations: Array<Conversation> = [];
  for (const conversation of [...input.conversations, ...input.hiddenConversations]) {
    if (!seenConversationIds.has(conversation.id)) {
      seenConversationIds.add(conversation.id);
      allConversations.push(conversation);
    }
  }
  const dmRows = allConversations
    .map((conversation) => conversationRow(conversation, input))
    .sort((a, b) => {
      if ((a.kind === "notes") !== (b.kind === "notes")) {
        return a.kind === "notes" ? -1 : 1;
      }
      return byTitle(a, b);
    });

  const needle = query.trim().toLocaleLowerCase();
  if (needle !== "") {
    const matchingChannels = channelRows.filter((row) => matchesDestination(row, needle));
    const matchingDms = dmRows.filter((row) => matchesDestination(row, needle));
    const sections: Array<ShareDestinationSection> = [];
    if (matchingChannels.length > 0) {
      sections.push({ key: "channels", title: "Channels", rows: matchingChannels });
    }
    if (matchingDms.length > 0) {
      sections.push({ key: "dms", title: "Direct messages", rows: matchingDms });
    }
    return sections;
  }

  const recentRows = [...channelRows, ...dmRows]
    .filter((row) => row.activityAt !== null)
    .sort(byRecent)
    .slice(0, maxRecentDestinations);
  const recentIds = new Set(recentRows.map(({ id }) => id));
  const remainingChannels = channelRows.filter((row) => !recentIds.has(row.id));
  const remainingDms = dmRows.filter((row) => !recentIds.has(row.id));

  const sections: Array<ShareDestinationSection> = [];
  if (recentRows.length > 0) {
    sections.push({ key: "recent", title: "Recent", rows: recentRows });
  }
  if (remainingChannels.length > 0) {
    sections.push({ key: "channels", title: "Channels", rows: remainingChannels });
  }
  if (remainingDms.length > 0) {
    sections.push({ key: "dms", title: "Direct messages", rows: remainingDms });
  }
  return sections;
};

export type ShareNavigationAction = { readonly kind: "open-share" };

/**
 * When a share arrived from another app, open `/share` as soon as the person is
 * signed in and inside a workspace; anywhere else (splash, sign-in, invite,
 * workspace picker) the share waits until they reach a workspace.
 */
export const shareNavigationAction = (
  screen: J1Screen | undefined,
  pathname: string,
  hasPendingShare: boolean,
): ShareNavigationAction | null => {
  if (!hasPendingShare || screen !== "workspace" || pathname === "/share") {
    return null;
  }
  return { kind: "open-share" };
};

/**
 * Whether a React Navigation `beforeRemove` action type represents the person
 * leaving `/share` via Back or a swipe gesture (rather than a programmatic
 * `REPLACE` redirect from `RouteGuard` to `/sign-in` or `/workspace-picker`,
 * or `deliverToChannel`'s `router.replace`).
 */
export const isShareDismissAction = (actionType: string): boolean =>
  actionType === "GO_BACK" || actionType === "POP" || actionType === "POP_TO_TOP";
