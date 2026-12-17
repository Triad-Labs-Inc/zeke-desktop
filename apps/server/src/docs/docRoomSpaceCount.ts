import { spaceDocCountRepeatMs } from "../live/roomSpacePresence.ts";
import type { DocRoomAttachment } from "./docRoomProtocol.ts";

/**
 * "Here now" from a doc's room: how many people have a Space's document
 * open, told to the workspace's room (`SpaceDocPresence`), which passes
 * it on to the Space's members only (`live/roomSpacePresence.ts`).
 * Nothing is stored: the count comes from the open sockets' attachments
 * each time, and what was last told lives in memory.
 *
 * - The count is one per person, however many connections they have open.
 * - The doc's Space is the one on the attachment read most recently from
 *   Postgres (`spaceReadAtMicros`): connects, checks and the writes that
 *   move a doc (`accessChanged`) each carry it.
 * - A doc in no Space, and never told as in one, tells nothing: private
 *   and channel docs are unchanged.
 * - A change goes out at most once every {@link spaceCountCoalesceMs}, the
 *   latest count then, so a burst of joins and leaves is a few notices;
 *   the drop to `0` after the last person leaves is a change like any
 *   other and always goes out. A count above `0` is repeated every
 *   `spaceDocCountRepeatMs`, so a workspace room that woke without it
 *   learns it again, and one that stops hearing it drops it.
 * - A report that could not be sent is tried again after the same wait.
 * - One report at a time: a later one waits until the earlier is done, so
 *   a stale count can never arrive after the `0`.
 * - A deleted doc tells its `0` at once, without the wait.
 * - Only a Space whose members were shown a count above `0` hears that the
 *   doc left it (`previousSpaceId`). After a `0`, the doc's next Space is
 *   news only to that Space: one it left while empty never hears of it.
 *
 * Memory is lost on eviction: a room that wakes with people still here
 * takes their count as told long ago, so it repeats it at once, and the
 * last of them leaving tells `0` even when that is the first event after
 * the wake; one that wakes with nobody has nothing to tell, and the
 * workspace room drops the count it holds when it is not repeated.
 */

/** The shortest wait between two reports of a changed count. */
export const spaceCountCoalesceMs = 2_000;

/** What to tell the doc's workspace room. */
export interface SpaceCountReport {
  readonly workspaceId: string;
  readonly docId: string;
  readonly spaceId: string | null;
  readonly previousSpaceId: string | null;
  readonly count: number;
}

/** What the Space's members were last told, while it is a count above `0` in a Space. */
interface Told {
  readonly spaceId: string;
  readonly count: number;
}

/** The doc, its Space and its head count, from one read of the open sockets. */
interface Seen {
  readonly workspaceId: string;
  readonly docId: string;
  readonly spaceId: string | null;
  readonly count: number;
}

/** The doc's Space now among `attachments`: the one read most recently. */
export const spaceOf = (attachments: ReadonlyArray<DocRoomAttachment>): string | null => {
  let newest: DocRoomAttachment | undefined;
  for (const attachment of attachments) {
    if (newest === undefined || attachment.spaceReadAtMicros > newest.spaceReadAtMicros) {
      newest = attachment;
    }
  }
  return newest?.spaceId ?? null;
};

/** How many people `attachments` belong to. */
export const headCountOf = (attachments: ReadonlyArray<DocRoomAttachment>) =>
  new Set(attachments.map((attachment) => attachment.userId)).size;

export type DocRoomSpaceCount = ReturnType<typeof makeDocRoomSpaceCount>;

/**
 * The reporter over the open sockets' attachments `attachments` lists,
 * which already holds the sockets that outlived a hibernation.
 */
export const makeDocRoomSpaceCount = (attachments: () => ReadonlyArray<DocRoomAttachment>) => {
  // `null` once a `0` (or a move out of every Space) was told: the Space
  // the doc was in then never hears of it again, wherever it goes next.
  let told: Told | null = null;
  // When the last report went out or was tried.
  let triedAt: number | undefined;
  // At most one report on its way: one sent later could arrive first.
  let sending = false;
  // The doc this room holds and its Space, kept for the `0` after everyone left.
  let known: { workspaceId: string; docId: string; spaceId: string | null } | undefined;

  // Woke with people here: their Space may have been shown their count
  // before the eviction, so it is owed a `0` when they leave. Tried at `0`,
  // the count is repeated at once.
  const woke = attachments();
  const wokeSpaceId = spaceOf(woke);
  if (woke[0] !== undefined && wokeSpaceId !== null) {
    known = { workspaceId: woke[0].workspaceId, docId: woke[0].docId, spaceId: wokeSpaceId };
    told = { spaceId: wokeSpaceId, count: headCountOf(woke) };
    triedAt = 0;
  }

  /** Reads the open sockets once, and remembers the doc for when they are gone. */
  const see = (): Seen | undefined => {
    const open = attachments();
    const first = open[0];
    if (first !== undefined) {
      known = { workspaceId: first.workspaceId, docId: first.docId, spaceId: spaceOf(open) };
      return { ...known, count: headCountOf(open) };
    }
    return known === undefined ? undefined : { ...known, count: 0 };
  };

  /** When a report of `seen` is due; `immediate` skips the wait between changes. */
  const dueAtOf = (seen: Seen | undefined, immediate: boolean): number | undefined => {
    if (seen === undefined || sending) {
      return undefined;
    }
    if (told === null) {
      // Nothing shown anywhere: only a count above `0` in a Space is news.
      if (seen.spaceId === null || seen.count === 0) {
        return undefined;
      }
    } else if (told.spaceId === seen.spaceId && told.count === seen.count) {
      return triedAt === undefined ? undefined : triedAt + spaceDocCountRepeatMs;
    }
    return immediate || triedAt === undefined ? 0 : triedAt + spaceCountCoalesceMs;
  };

  return {
    /** When the alarm should fire for the next report, or `undefined`. */
    dueAt: (): number | undefined => dueAtOf(see(), false),

    /**
     * The report to send at `now`, or `null` when none is due; then
     * {@link done}. `immediate` (the doc was deleted) sends a change without
     * waiting out {@link spaceCountCoalesceMs}.
     */
    take: (now: number, immediate = false): SpaceCountReport | null => {
      const seen = see();
      const due = dueAtOf(seen, immediate);
      if (seen === undefined || due === undefined || due > now) {
        return null;
      }
      sending = true;
      return {
        workspaceId: seen.workspaceId,
        docId: seen.docId,
        spaceId: seen.spaceId,
        // Only a Space that was shown a count above `0` hears the doc left it.
        previousSpaceId: told !== null && told.spaceId !== seen.spaceId ? told.spaceId : null,
        count: seen.count,
      };
    },

    /** `report` was sent (`ok`), or could not be: it is tried again after a wait. */
    done: (report: SpaceCountReport, ok: boolean, now: number) => {
      sending = false;
      triedAt = now;
      if (ok) {
        told =
          report.spaceId === null || report.count === 0
            ? null
            : { spaceId: report.spaceId, count: report.count };
      }
    },
  };
};
