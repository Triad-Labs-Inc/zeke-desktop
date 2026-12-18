import {
  copyTitleOf,
  docUploadWithinMillis,
  isRescueCopyTooLarge,
  makeDocRescueUpload,
} from "@zeke/doc-sync";
import type { Doc } from "@zeke/shared";
import type { DocKind } from "@zeke/shared/docRules";
import { docLiveSocketUrl } from "@zeke/shared/docUrls";
import { withDesktopDocKinds } from "../../desktopDocKinds.ts";
import { Effect, Queue, Result } from "effect";
import type { DocsAnswer } from "../../docsIpc.ts";
import { describeFailure } from "../accounts/accountSessions.ts";
import type { ServerApi } from "../ServerApi.ts";
import { docNotices } from "./docNotices.ts";
import type { DocSocket } from "./DocSocket.ts";

/**
 * "Save as a new private doc" (`DocSync.saveUnsentDocCopy`), over this
 * app's server calls and sockets: what the upload sends and waits for is
 * `docRescue.ts` in `@zeke/doc-sync`.
 *
 * Nothing here logs an id, a title or a doc's bytes: fixed sentences, with
 * at most a failure's name.
 */

/**
 * Whether the room stored `update` as the doc's content. `saveRescueCopy`
 * checked `isRescueCopyTooLarge` first.
 */
const uploadDocState = (
  docSocket: DocSocket["Service"],
  address: string,
  target: { readonly token: string; readonly workspaceId: string; readonly docId: string },
  update: Uint8Array,
): Effect.Effect<boolean> =>
  Effect.scoped(
    Effect.gen(function* () {
      const socket = yield* docSocket.open(
        withDesktopDocKinds(docLiveSocketUrl(address, target.workspaceId, target.docId)),
        target.token,
      );
      const upload = makeDocRescueUpload(update);
      for (;;) {
        const event = yield* Queue.take(socket.events);
        if (event.kind === "closed") {
          return false;
        }
        if (event.kind !== "binary") {
          continue;
        }
        const step = upload.receive(event.bytes);
        if (step.kind === "send") {
          yield* socket.sendBinary(step.frame);
        } else if (step.kind !== "wait") {
          return step.kind === "done";
        }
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
  /** The kind of the doc the edits are of; a prose doc when left out. */
  readonly kind?: DocKind;
}): Effect.Effect<DocsAnswer<Doc>> =>
  Effect.gen(function* () {
    const { server, token, workspaceId, bytes } = options;
    if (isRescueCopyTooLarge(bytes)) {
      return { status: "error", message: docNotices.copyTooLarge } as const;
    }
    // Of the same kind as the doc the edits are of: its room takes only that kind's bytes.
    const created = yield* server
      .createDoc(token, workspaceId, {
        title: copyTitleOf(options.title),
        ...(options.kind === undefined ? {} : { kind: options.kind }),
      })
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
