/**
 * Pure parsing, sorting, and queue-target types for Slack DM discovery and
 * batched copy removal. Kept free of IO and wall-clock reads so unit tests
 * exercise every branch deterministically.
 */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const slackTsToMillis = (ts: unknown): number | null => {
  if (typeof ts !== "string") {
    return null;
  }
  const seconds = Number(ts);
  return Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds * 1000) : null;
};

/** One parsed Slack DM (`im` or `mpim`) from `users.conversations`. */
export interface ParsedSlackDm {
  readonly slackChannelId: string;
  readonly kind: "im" | "mpim";
  /** For `im`: the other person's Slack user id (or the actor's own id for a self-DM). */
  readonly imUserId: string | null;
  readonly isExternal: boolean;
  readonly createdAt: Date;
  /** Best-effort activity timestamp in epoch ms for sorting most recently active DMs first. */
  readonly activityMillis: number;
}

/**
 * Parses one raw Slack `users.conversations` item into a {@link ParsedSlackDm},
 * or `null` if it is not an active `im` or `mpim` (archived, deleted, or a
 * named channel). `nowMillis` is supplied by the caller for determinism.
 */
export const parseDiscoveredDm = (raw: unknown, nowMillis: number): ParsedSlackDm | null => {
  if (!isRecord(raw)) {
    return null;
  }
  const id = typeof raw["id"] === "string" ? raw["id"] : null;
  if (id === null || id === "") {
    return null;
  }
  if (raw["is_archived"] === true || raw["is_deleted"] === true) {
    return null;
  }
  const isIm = raw["is_im"] === true;
  const isMpim = raw["is_mpim"] === true;
  if (!isIm && !isMpim) {
    return null;
  }
  const imUserId =
    isIm && typeof raw["user"] === "string" && raw["user"] !== "" ? raw["user"] : null;
  if (isIm && imUserId === null) {
    return null;
  }
  const createdSec =
    typeof raw["created"] === "number" && Number.isFinite(raw["created"]) ? raw["created"] : null;
  const createdMillis =
    createdSec !== null && createdSec > 0 ? Math.floor(createdSec * 1000) : nowMillis;
  const latest = isRecord(raw["latest"]) ? raw["latest"] : null;
  const latestMillis = slackTsToMillis(latest?.["ts"]);
  // Slack's `updated` field on `users.conversations` is Unix milliseconds in newer
  // responses (>= 1e12) and Unix seconds in older payloads.
  const updatedRaw =
    typeof raw["updated"] === "number" && Number.isFinite(raw["updated"]) ? raw["updated"] : null;
  const updatedMillis =
    updatedRaw !== null && updatedRaw > 0
      ? updatedRaw > 1_000_000_000_000
        ? Math.floor(updatedRaw)
        : Math.floor(updatedRaw * 1000)
      : null;
  const activityMillis = latestMillis ?? updatedMillis ?? createdMillis;
  const isExternal =
    raw["is_ext_shared"] === true || raw["is_shared"] === true || raw["is_org_shared"] === true;
  return {
    slackChannelId: id,
    kind: isIm ? "im" : "mpim",
    imUserId,
    isExternal,
    createdAt: new Date(createdMillis),
    activityMillis,
  };
};

/** Sorts discovered DMs by most recently active first (descending `activityMillis`). */
export const sortDmsByRecentActivity = <T extends { readonly activityMillis: number }>(
  items: ReadonlyArray<T>,
): ReadonlyArray<T> => items.toSorted((a, b) => b.activityMillis - a.activityMillis);

/** Structured history-queue payload identifying one member's DM copy removal. */
export interface SlackDmRemovalTarget {
  readonly workspaceId: string;
  readonly userId: string;
}

/** Structured history-queue payload for continuing Slack DM participant promotion from a cursor. */
export interface SlackDmPromotionTarget {
  readonly workspaceId: string;
  readonly afterChannelId: string | null;
}

/** Resumable discovery cursor: Slack's page cursor plus DM ids already settled on that page. */
export interface DiscoveryCheckpoint {
  readonly pageCursor: string | null;
  readonly settledIds: ReadonlySet<string>;
}

/**
 * Parses `slack_dm_syncs.cursor`, supporting both plain Slack pagination
 * cursors and mid-page JSON checkpoints (`{ pageCursor, settledIds }`).
 */
export const parseDiscoveryCheckpoint = (raw: string | null): DiscoveryCheckpoint => {
  if (raw === null || raw === "") {
    return { pageCursor: null, settledIds: new Set() };
  }
  if (raw.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isRecord(parsed)) {
        const pageCursor =
          typeof parsed["pageCursor"] === "string" && parsed["pageCursor"] !== ""
            ? parsed["pageCursor"]
            : null;
        const settledIds = new Set<string>();
        const rawIds = parsed["settledIds"];
        if (Array.isArray(rawIds)) {
          for (const item of rawIds) {
            if (typeof item === "string" && item.length > 0 && item.length <= 64) {
              settledIds.add(item);
            }
          }
        }
        return { pageCursor, settledIds };
      }
    } catch {
      // Fall through to treat as a plain opaque Slack cursor.
    }
  }
  return { pageCursor: raw, settledIds: new Set() };
};

/**
 * Encodes a discovery page cursor and any mid-page settled DM channel ids for
 * `slack_dm_syncs.cursor`. When no mid-page ids are settled, returns the plain
 * Slack cursor unchanged.
 */
export const encodeDiscoveryCheckpoint = (
  pageCursor: string | null,
  settledIds: ReadonlySet<string>,
): string | null =>
  settledIds.size === 0 ? pageCursor : JSON.stringify({ pageCursor, settledIds: [...settledIds] });
