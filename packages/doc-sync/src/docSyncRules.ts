import { type DocKind, docTitleMaxLength, newestDocFormatVersionOf } from "@zeke/shared/docRules";
import {
  docCheckIntervalSeconds,
  docHeartbeatSeconds,
  docMaxFrameBytes,
  docSyncCloseCodes,
} from "@zeke/shared/docSyncProtocol";

/**
 * The rules of a doc's live connection that need no Yjs: its own timings
 * (the shared ones are in `@zeke/shared/reconnectTimings`), what a close code means,
 * how unsent edits are grouped into frames, and a rescued copy's title.
 * `docSession.ts`, `docRescue.ts` and each app's connection act on them.
 */

/** How often a ping goes out. */
export const docHeartbeatMillis = docHeartbeatSeconds * 1000;

/**
 * The pause before the next regular check: around `docCheckIntervalSeconds`,
 * a little earlier at random, so docs opened together do not all check at
 * once, and always well inside the room's deadline (`docCheckDeadlineSeconds`).
 */
export const docCheckDelayMillis = (random: number) =>
  Math.round(docCheckIntervalSeconds * 1000 * (0.85 + 0.15 * random));

/**
 * How long a local edit waits before it is sent, so a burst (a paste, an
 * undo of many steps, fast typing) leaves as one frame: the room closes a
 * connection that sends more than 120 frames in 5 seconds (24 a second),
 * and a held key sends at most one frame per wait (under 17 a second).
 */
export const docSendDelayMillis = 60;

/**
 * How long the merged copy may stay unsaved after a change: a burst of the
 * room's edits writes it once, never once per frame. A close writes it at
 * once. The person's own edits are written durably as they come
 * (`unsent_doc_updates`), so a crash loses nothing of theirs.
 */
export const docSnapshotDelayMillis = 2000;

/** How long a one-shot upload of a rescued copy may take, from connect to `Ack`. */
export const docUploadWithinMillis = 30_000;

/** The bytes a frame adds before an update's own: its kind and its `clientSeq`. */
const docUpdateFrameOverhead = 5;

/** The largest update one `Update` frame may carry. */
export const docMaxUpdateBytes = docMaxFrameBytes - docUpdateFrameOverhead;

/**
 * What the end of a socket means:
 *
 * - `access-ended` (`accessEnded`): the person lost the doc. Never
 *   reconnect.
 * - `deleted` (`docDeleted`): the doc is gone. Never reconnect.
 * - `check-again` (`checkAgain`): ask the check route, which renews the
 *   room's deadline or says why not, then reconnect at once.
 * - `reconnect-later`: anything else, a policy violation (an app bug) or
 *   a lost network included: reconnect after the growing pause.
 */
export type DocCloseReaction = "access-ended" | "deleted" | "check-again" | "reconnect-later";

export const docReactionToClose = (code: number): DocCloseReaction => {
  switch (code) {
    case docSyncCloseCodes.accessEnded:
      return "access-ended";
    case docSyncCloseCodes.docDeleted:
      return "deleted";
    case docSyncCloseCodes.checkAgain:
      return "check-again";
    default:
      return "reconnect-later";
  }
};

/** Whether this app can edit a document of `kind` stored in `formatVersion`. */
export const isKnownDocFormat = (formatVersion: number, kind: DocKind = "doc") =>
  formatVersion <= newestDocFormatVersionOf(kind);

/** A rescued copy's title: "<title> (copy)", or "Untitled (copy)", within `docTitleMaxLength`. */
export const copyTitleOf = (title: string) => {
  const suffix = " (copy)";
  const base = Array.from(title.trim() === "" ? "Untitled" : title.trim());
  const room = docTitleMaxLength - Array.from(suffix).length;
  return `${base.slice(0, room).join("").trimEnd()}${suffix}`;
};

/**
 * Groups `updates` (oldest first) into frames: each group's total size
 * stays within {@link docMaxUpdateBytes}, so its merged update does too
 * (merging never grows past the sum). An update larger on its own is never
 * here: the window's are checked when they arrive.
 */
export const groupForFrames = <A extends { readonly update: Uint8Array }>(
  updates: ReadonlyArray<A>,
): ReadonlyArray<ReadonlyArray<A>> => {
  const groups: Array<Array<A>> = [];
  let current: Array<A> = [];
  let size = 0;
  for (const each of updates) {
    if (current.length > 0 && size + each.update.length > docMaxUpdateBytes) {
      groups.push(current);
      current = [];
      size = 0;
    }
    current.push(each);
    size += each.update.length;
  }
  if (current.length > 0) {
    groups.push(current);
  }
  return groups;
};

/**
 * What an open document does with unsent edits the room refuses (its
 * person lost `edit`, or it reached its size limit):
 *
 * - `keep-for-rescue`: a prose doc keeps them on screen, to save as a new
 *   private doc or discard.
 * - `drop`: a deck, a workbook or a whiteboard has no place to show edits nobody else will see:
 *   ones made on a live connection go, and its copy starts again from the
 *   room's. Ones made offline (or kept from an earlier session) are never
 *   dropped unasked: they wait for a rescue, as a prose doc's do.
 */
export type DocRefusedEdits = "keep-for-rescue" | "drop";

export const refusedEditsOf = (kind: DocKind): DocRefusedEdits => {
  switch (kind) {
    case "doc":
      return "keep-for-rescue";
    case "sheets":
    case "slides":
    case "whiteboard":
      return "drop";
  }
  return kind satisfies never;
};
