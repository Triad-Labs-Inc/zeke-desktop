import type { LiveSpaceDocCount } from "@zeke/shared/Server";
import type { RoomMember } from "./roomProtocol.ts";

/**
 * "Here now" in a workspace's room: how many people have each open
 * document of a Space open, as the documents' rooms tell it
 * (`SpaceDocPresence`, sent by `docs/docRoomSpaceCount.ts`). Memory only,
 * never the room's storage nor Postgres: a room that restarts or wakes
 * from hibernation starts with none, and learns each count again from the
 * doc's room, which repeats a count that is not `0` every
 * {@link spaceDocCountRepeatMs}. A count not repeated for
 * {@link spaceDocCountStaleMs} (its doc's room went away without saying
 * `0`) is dropped at the room's next sweep (`expire`), and the Space's
 * members hear `0`.
 *
 * Who hears a count is decided by `roomRouting.ts`: the live connections
 * whose note lists the Space (`RoomMember.spaceIds`), read from Postgres
 * by the Worker. These functions only say which Space each notice is for.
 */

/** How often a doc's room repeats a count that is not `0`. */
export const spaceDocCountRepeatMs = 60_000;

/** A count not heard again for this long is dropped: three repeats missed. */
export const spaceDocCountStaleMs = 3 * spaceDocCountRepeatMs;

/** The count the room holds for one doc. */
export interface SpaceDocCount {
  readonly spaceId: string;
  readonly count: number;
  /** When the doc's room last told it (the room's clock). */
  readonly heardAt: number;
}

/** The counts held, by doc id; only counts above `0` are held. */
export type SpaceDocCounts = ReadonlyMap<string, SpaceDocCount>;

/** A notice for the members of `spaceId` alone. */
export interface SpaceCountNotice {
  readonly spaceId: string;
  readonly docId: string;
  readonly count: number;
}

/** What a doc's room told (`SpaceDocPresence` in `roomProtocol.ts`). */
export interface SpaceDocCountHeard {
  readonly docId: string;
  readonly spaceId: string | null;
  readonly previousSpaceId: string | null;
  readonly count: number;
}

/**
 * The counts after a doc's room told `heard` at `now`, and what to tell
 * which Space's members: `0` to the Space the doc left (the one held, else
 * the one the doc's room names), and the count to its Space now unless it
 * is the one already held there (a repeat only refreshes it).
 */
export const spaceDocCountHeard = (
  counts: SpaceDocCounts,
  heard: SpaceDocCountHeard,
  now: number,
): { readonly counts: SpaceDocCounts; readonly notices: ReadonlyArray<SpaceCountNotice> } => {
  const held = counts.get(heard.docId);
  const count = Math.max(0, Math.floor(heard.count));
  const notices: Array<SpaceCountNotice> = [];
  const left = held?.spaceId ?? heard.previousSpaceId;
  if (left !== null && left !== heard.spaceId) {
    notices.push({ spaceId: left, docId: heard.docId, count: 0 });
  }
  const next = new Map(counts);
  if (heard.spaceId === null || count === 0) {
    next.delete(heard.docId);
  } else {
    next.set(heard.docId, { spaceId: heard.spaceId, count, heardAt: now });
  }
  if (heard.spaceId !== null && !(held?.spaceId === heard.spaceId && held.count === count)) {
    // A `0` the room never held a count for still goes out: the room may
    // have woken without it while the members' apps still show it.
    notices.push({ spaceId: heard.spaceId, docId: heard.docId, count });
  }
  return { counts: next, notices };
};

/** The counts without those not heard for {@link spaceDocCountStaleMs}, and a `0` for each dropped. */
export const withoutStaleSpaceDocCounts = (
  counts: SpaceDocCounts,
  now: number,
): { readonly counts: SpaceDocCounts; readonly notices: ReadonlyArray<SpaceCountNotice> } => {
  const notices: Array<SpaceCountNotice> = [];
  for (const [docId, held] of counts) {
    if (held.heardAt + spaceDocCountStaleMs <= now) {
      notices.push({ spaceId: held.spaceId, docId, count: 0 });
    }
  }
  if (notices.length === 0) {
    return { counts, notices };
  }
  const next = new Map(counts);
  for (const notice of notices) {
    next.delete(notice.docId);
  }
  return { counts: next, notices };
};

/** Whether `member`'s note puts them in `spaceId`. */
export const inSpace = (member: RoomMember, spaceId: string) => member.spaceIds.includes(spaceId);

/**
 * The counts of `member`'s Spaces at `now`, for their `Hello`: never one
 * the sweep would drop, which the next sweep's `0` could not undo for them.
 */
export const spaceDocCountsFor = (
  counts: SpaceDocCounts,
  member: RoomMember,
  now: number,
): Array<LiveSpaceDocCount> => {
  const seen: Array<LiveSpaceDocCount> = [];
  for (const [docId, held] of counts) {
    if (inSpace(member, held.spaceId) && now - held.heardAt < spaceDocCountStaleMs) {
      seen.push({ spaceId: held.spaceId, docId, count: held.count });
    }
  }
  return seen;
};
