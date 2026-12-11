import { type Doc, docLiveSocketUrl } from "@zeke/shared";
import { canEditWithDocRole } from "@zeke/shared/docRules";
import { decodeDocSyncFrame, encodeDocSyncFrame } from "@zeke/shared/docSyncProtocol";
import { Effect, Queue, Result } from "effect";
import type { DocsAnswer } from "../../docsIpc.ts";
import { describeFailure } from "../accounts/accountSessions.ts";
import type { ServerApi } from "../ServerApi.ts";
import { docNotices } from "./docNotices.ts";
import type { DocSocket } from "./DocSocket.ts";
import { copyTitleOf, docMaxUpdateBytes, docUploadWithinMillis } from "./docSyncRules.ts";

/**
 * "Save as a new private doc" (`DocSync.saveUnsentDocCopy`): a new doc is
 * created, then the rescued copy is uploaded into its room in one shot:
 * connect, wait for the room's `Hello` with `edit` (the person owns the
 * new doc), send the whole merged state as one `Update` with `clientSeq`
 * 1, and wait for its `Ack`. Anything else (a refusal, a close, the time
 * running out) deletes the new doc again, and the caller keeps the
 * rescued edits for another try.
 *
 * Nothing here logs an id, a title or a doc's bytes: fixed sentences, with
 * at most a failure's name.
 */

/** The `clientSeq` of the one update an upload sends. */
const uploadSeq = 1;

/** Whether the room stored `update` as the doc's content. */
const uploadDocState = (
  docSocket: DocSocket["Service"],
  address: string,
  target: { readonly token: string; readonly workspaceId: string; readonly docId: string },
  update: Uint8Array,
): Effect.Effect<boolean> =>
  update.length > docMaxUpdateBytes
    ? Effect.succeed(false)
    : Effect.scoped(
        Effect.gen(function* () {
          const socket = yield* docSocket.open(
            docLiveSocketUrl(address, target.workspaceId, target.docId),
            target.token,
          );
          let sent = false;
          for (;;) {
            const event = yield* Queue.take(socket.events);
            if (event.kind === "closed") {
              return false;
            }
            if (event.kind !== "binary") {
              continue;
            }
            const frame = decodeDocSyncFrame(event.bytes);
            if (frame?.kind === "Hello" && !sent) {
              if (!canEditWithDocRole(frame.role)) {
                return false;
              }
              yield* socket.sendBinary(
                encodeDocSyncFrame({ kind: "Update", clientSeq: uploadSeq, update }),
              );
              sent = true;
            } else if (frame?.kind === "Ack" && frame.clientSeq === uploadSeq) {
              return true;
            } else if (frame?.kind === "Error") {
              return false;
            }
            // The room's own `SyncStep1` needs no answer: the update carries everything.
          }
        }),
      ).pipe(
        Effect.timeoutOrElse({
          duration: docUploadWithinMillis,
          orElse: () => Effect.succeed(false),
        }),
      );

/**
 * Creates a new private doc titled "`title` (copy)" in the workspace and
 * uploads `bytes` (one Yjs update) as its content. Answers the new doc,
 * or a calm sentence; a doc that could not be filled is deleted again.
 */
export const saveRescueCopy = (options: {
  readonly server: ServerApi["Service"];
  readonly docSocket: DocSocket["Service"];
  readonly address: string;
  readonly token: string;
  readonly workspaceId: string;
  readonly title: string;
  readonly bytes: Uint8Array;
}): Effect.Effect<DocsAnswer<Doc>> =>
  Effect.gen(function* () {
    const { server, token, workspaceId, bytes } = options;
    if (bytes.length > docMaxUpdateBytes) {
      return { status: "error", message: docNotices.copyTooLarge } as const;
    }
    const created = yield* server
      .createDoc(token, workspaceId, { title: copyTitleOf(options.title) })
      .pipe(Effect.result);
    if (Result.isFailure(created)) {
      yield* Effect.logWarning(
        `Saving a doc's unsent edits as a copy failed: ${describeFailure(created.failure)}`,
      );
      return { status: "error", message: docNotices.copyFailed } as const;
    }
    const copy = created.success;
    const uploaded = yield* uploadDocState(
      options.docSocket,
      options.address,
      { token, workspaceId, docId: copy.id },
      bytes,
    );
    if (!uploaded) {
      yield* Effect.logWarning("Saving a doc's unsent edits as a copy did not finish.");
      // An empty copy helps nobody; the edits stay here for another try.
      yield* server.deleteDoc(token, workspaceId, copy.id).pipe(Effect.ignore);
      return { status: "error", message: docNotices.copyFailed } as const;
    }
    return { status: "done", value: copy } as const;
  });
