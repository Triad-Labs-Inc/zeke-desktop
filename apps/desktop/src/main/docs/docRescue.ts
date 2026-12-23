import {
  copyTitleOf,
  docSyncNoticesOf,
  docUploadWithinMillis,
  isRescueCopyTooLarge,
  makeDocRescueUpload,
} from "@zeke/doc-sync";
import type { Doc } from "@zeke/shared";
import { stripDeckCommentAnchorsFromYjsUpdate } from "@zeke/doc-format/deckEditing";
import { stripWhiteboardCommentAnchorsFromYjsUpdate } from "@zeke/doc-format/whiteboardEditing";
import { stripWorkbookCommentAnchorsFromYjsUpdate } from "@zeke/doc-format/workbookEditing";
import type { DocKind } from "@zeke/shared/docRules";
import { desktopDocLiveSocketUrl } from "../serverApi/docKindsRoutes.ts";
import { Effect, Exit, Queue, Result } from "effect";
import type { DocsAnswer, SavedDocCopy } from "../../docsIpc.ts";
import { describeFailure } from "../accounts/accountSessions.ts";
import type { ServerApi } from "../ServerApi.ts";
import { keepDeckRescuePictures, picturesNotKeptNotice } from "./deckRescuePictures.ts";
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
 * A deck's, workbook's or whiteboard's whole state without its comment
 * anchors, or `undefined` when it cannot be stripped. A prose doc's edits hold no
 * anchors of their own (its comment marks go with the text they mark).
 */
const withoutCommentAnchors = (kind: DocKind, bytes: Uint8Array): Uint8Array | undefined => {
  if (kind === "doc") return bytes;
  const strip = {
    slides: stripDeckCommentAnchorsFromYjsUpdate,
    sheets: stripWorkbookCommentAnchorsFromYjsUpdate,
    whiteboard: stripWhiteboardCommentAnchorsFromYjsUpdate,
  }[kind];
  try {
    return strip(bytes);
  } catch {
    return undefined;
  }
};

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
        desktopDocLiveSocketUrl(address, target.workspaceId, target.docId),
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
 * uploads `bytes` (one Yjs update) as its content. A deck's pictures held
 * on this computer go with it as the copy's own images
 * (`deckRescuePictures.ts`). Answers the new doc, with a sentence when
 * some pictures could not be kept, or a calm sentence; a doc that could
 * not be filled is deleted again, its images with it.
 */
export const saveRescueCopy = (options: {
  readonly server: ServerApi["Service"];
  readonly docSocket: DocSocket["Service"];
  readonly address: string;
  readonly token: string;
  readonly workspaceId: string;
  readonly title: string;
  readonly bytes: Uint8Array;
  /** The kind of the doc the edits are of: the copy is of the same kind. */
  readonly kind: DocKind;
  /**
   * The bytes of the old doc's image `imageId` this computer holds now, or
   * `undefined`; never read from the server, where access may be gone.
   */
  readonly keptImage: (imageId: string) => Effect.Effect<Uint8Array | undefined>;
}): Effect.Effect<DocsAnswer<SavedDocCopy<Doc>>> =>
  Effect.gen(function* () {
    const { server, token, workspaceId } = options;
    if (isRescueCopyTooLarge(options.bytes)) {
      return { status: "error", message: docSyncNoticesOf(options.kind).copyTooLarge } as const;
    }
    // A deck's or workbook's copy has none of the old one's comments, so
    // none of their anchors; bytes that cannot be stripped are never sent
    // with them.
    const bytes = withoutCommentAnchors(options.kind, options.bytes);
    if (bytes === undefined) {
      yield* Effect.logWarning("Saving a doc's unsent edits as a copy failed: unreadable edits.");
      return { status: "error", message: docNotices.copyFailed } as const;
    }
    // Of the same kind as the doc the edits are of: its room takes only that kind's bytes.
    const created = yield* server
      .createDoc(token, workspaceId, {
        title: copyTitleOf(options.title),
        kind: options.kind,
      })
      .pipe(Effect.result);
    if (Result.isFailure(created)) {
      yield* Effect.logWarning(
        `Saving a doc's unsent edits as a copy failed: ${describeFailure(created.failure)}`,
      );
      return { status: "error", message: docNotices.copyFailed } as const;
    }
    const copy = created.success;
    // An empty copy helps nobody; the edits stay here for another try.
    const deleteCopy = server.deleteDoc(token, workspaceId, copy.id).pipe(Effect.ignore);
    return yield* Effect.gen(function* () {
      // Only a deck's pictures for now: a prose doc's copy names the old doc's images.
      const pictures =
        options.kind === "slides"
          ? yield* keepDeckRescuePictures({
              bytes,
              keptImage: options.keptImage,
              upload: (image) =>
                server.uploadDocImage(token, workspaceId, copy.id, image).pipe(
                  Effect.map((uploaded) => uploaded.image.id),
                  Effect.catch((failure) =>
                    Effect.logWarning(
                      `Keeping a picture in a deck's copy failed: ${describeFailure(failure)}`,
                    ).pipe(Effect.as(undefined)),
                  ),
                ),
            })
          : { bytes, notKept: 0 };
      if (isRescueCopyTooLarge(pictures.bytes)) {
        yield* deleteCopy;
        return { status: "error", message: docSyncNoticesOf(options.kind).copyTooLarge } as const;
      }
      const uploaded = yield* uploadDocState(
        options.docSocket,
        options.address,
        { token, workspaceId, docId: copy.id },
        pictures.bytes,
      );
      if (!uploaded) {
        yield* Effect.logWarning("Saving a doc's unsent edits as a copy did not finish.");
        yield* deleteCopy;
        return { status: "error", message: docNotices.copyFailed } as const;
      }
      return {
        status: "done",
        value: {
          doc: copy,
          notice: pictures.notKept === 0 ? null : picturesNotKeptNotice(pictures.notKept),
        },
      } as const;
    }).pipe(
      // Interrupted or dead after the copy was made: it goes too.
      Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : deleteCopy)),
    );
  });
