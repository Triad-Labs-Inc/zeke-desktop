import { canEditWithDocRole } from "@zeke/shared/docRules";
import { decodeDocSyncFrame, encodeDocSyncFrame } from "@zeke/shared/docSyncProtocol";
import { docMaxUpdateBytes } from "./docSyncRules.ts";

/**
 * "Save as a new private doc": a new doc is created, then the rescued copy
 * (the unsent edits merged with the cached snapshot) is uploaded into its
 * room in one shot: connect, wait for the room's `Hello` with `edit` (the
 * person owns the new doc), send the whole merged state as one `Update`
 * with `clientSeq` {@link docRescueUploadSeq}, and wait for its `Ack`.
 * Anything else (a refusal, a close, the time running out) deletes the new
 * doc again, and the caller keeps the rescued edits for another try.
 *
 * The protocol is {@link makeDocRescueUpload}, free of I/O; each app runs
 * it over its own socket and server calls.
 */

/** The `clientSeq` of the one update an upload sends. */
export const docRescueUploadSeq = 1;

/** Whether a rescued copy is too large for one `Update` frame, so it can never be uploaded. */
export const isRescueCopyTooLarge = (update: Uint8Array) => update.length > docMaxUpdateBytes;

/**
 * What to do after a frame of the upload's room: wait for the next one,
 * send `frame` (and wait), or stop, the copy stored (`done`) or not
 * (`failed`).
 */
export type DocRescueStep =
  | { readonly kind: "wait" }
  | { readonly kind: "send"; readonly frame: Uint8Array }
  | { readonly kind: "done" }
  | { readonly kind: "failed" };

export interface DocRescueUpload {
  /** One binary frame from the room. Once `done` or `failed`, it answers that again. */
  readonly receive: (bytes: Uint8Array) => DocRescueStep;
}

const wait: DocRescueStep = { kind: "wait" };
const done: DocRescueStep = { kind: "done" };
const failed: DocRescueStep = { kind: "failed" };

/**
 * The upload of `update` as a new doc's whole content, one frame of its
 * room at a time. The caller checks {@link isRescueCopyTooLarge} before
 * connecting at all: the room refuses a frame that large.
 */
export const makeDocRescueUpload = (update: Uint8Array): DocRescueUpload => {
  let sent = false;
  let ended: DocRescueStep | undefined;
  const end = (step: DocRescueStep) => {
    ended = step;
    return step;
  };
  return {
    receive: (bytes) => {
      if (ended !== undefined) {
        return ended;
      }
      const frame = decodeDocSyncFrame(bytes);
      if (frame?.kind === "Hello" && !sent) {
        if (!canEditWithDocRole(frame.role)) {
          return end(failed);
        }
        sent = true;
        return {
          kind: "send",
          frame: encodeDocSyncFrame({ kind: "Update", clientSeq: docRescueUploadSeq, update }),
        };
      }
      // Only the answer to the update counts: an `Ack` before it was sent stores nothing.
      if (sent && frame?.kind === "Ack" && frame.clientSeq === docRescueUploadSeq) {
        return end(done);
      }
      if (frame?.kind === "Error") {
        return end(failed);
      }
      // The room's own `SyncStep1` needs no answer: the update carries everything.
      return wait;
    },
  };
};
