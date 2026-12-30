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
import { decodeDocSyncFrame, encodeDocSyncFrame } from "@zeke/shared/docSyncProtocol";
import { desktopDocLiveSocketUrl } from "../serverApi/docKindsRoutes.ts";
import { type Duration, Effect, Exit, Queue, Result } from "effect";
import type { DocsAnswer, SavedDocCopy } from "../../docsIpc.ts";
import { describeFailure } from "../accounts/accountSessions.ts";
import type { ServerApi } from "../ServerApi.ts";
import { docNotices } from "./docNotices.ts";
import type { DocSocket } from "./DocSocket.ts";
import { keepRescuePictures, picturesNotKeptNotice } from "./rescuePictures.ts";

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

interface DocRoomTarget {
  readonly token: string;
  readonly workspaceId: string;
  readonly docId: string;
}
type RoomStep<Answer> =
  | { readonly kind: "wait" }
  | { readonly kind: "send"; readonly frame: Uint8Array }
  | { readonly kind: "answer"; readonly answer: Answer };

/**
 * A short talk with a doc's room over a connection of its own: `receive`
 * says what to do after each frame. `undefined` when the room was not
 * reached, closed, or took too long.
 */
const talkToRoom = <Answer>(
  docSocket: DocSocket["Service"],
  address: string,
  target: DocRoomTarget,
  receive: (bytes: Uint8Array) => RoomStep<Answer>,
  within: Duration.Input = docUploadWithinMillis,
): Effect.Effect<Answer | undefined> =>
  Effect.scoped(
    Effect.gen(function* () {
      const socket = yield* docSocket.open(
        desktopDocLiveSocketUrl(address, target.workspaceId, target.docId),
        target.token,
      );
      for (;;) {
        const event = yield* Queue.take(socket.events);
        if (event.kind === "closed") {
          return undefined;
        }
        if (event.kind !== "binary") {
          continue;
        }
        const step = receive(event.bytes);
        if (step.kind === "answer") {
          return step.answer;
        }
        if (step.kind === "send") {
          yield* socket.sendBinary(step.frame);
        }
      }
    }),
  ).pipe(Effect.timeoutOrElse({ duration: within, orElse: () => Effect.undefined }));

/**
 * Whether the room stored `update` with what the doc holds already. The caller checks `isRescueCopyTooLarge` first.
 */
export const uploadDocState = (
  docSocket: DocSocket["Service"],
  address: string,
  target: DocRoomTarget,
  update: Uint8Array,
): Effect.Effect<boolean> => {
  const upload = makeDocRescueUpload(update);
  return talkToRoom(docSocket, address, target, (bytes): RoomStep<boolean> => {
    const step = upload.receive(bytes);
    return step.kind === "done" || step.kind === "failed"
      ? { kind: "answer", answer: step.kind === "done" }
      : step;
  }).pipe(Effect.map((isStored) => isStored === true));
};

/** The state vector the doc's room says on every connect; `undefined` when it was not reached. */
export const readRoomStateVector = (
  docSocket: DocSocket["Service"],
  address: string,
  target: DocRoomTarget,
): Effect.Effect<Uint8Array | undefined> =>
  talkToRoom(docSocket, address, target, (bytes): RoomStep<Uint8Array> => {
    const frame = decodeDocSyncFrame(bytes);
    return frame?.kind === "SyncStep1"
      ? { kind: "answer", answer: frame.stateVector }
      : { kind: "wait" };
  });

/** A state vector that holds nothing, so the room's answer is all it has. */
const emptyStateVector = Uint8Array.of(0);

/**
 * The doc's whole state as its room has it now, as one Yjs update, which
 * changes nothing there; `undefined` when the room was not reached in time.
 * It asks only once the room's own `SyncStep1` says that it is ready.
 */
export const readRoomDocState = (
  docSocket: DocSocket["Service"],
  address: string,
  target: DocRoomTarget,
  within: Duration.Input,
): Effect.Effect<Uint8Array | undefined> =>
  talkToRoom(
    docSocket,
    address,
    target,
    (bytes): RoomStep<Uint8Array> => {
      const frame = decodeDocSyncFrame(bytes);
      if (frame?.kind === "SyncStep1") {
        return {
          kind: "send",
          frame: encodeDocSyncFrame({ kind: "SyncStep1", stateVector: emptyStateVector }),
        };
      }
      return frame?.kind === "SyncStep2"
        ? { kind: "answer", answer: frame.update }
        : { kind: "wait" };
    },
    within,
  );

/**
 * Creates a new private doc titled "`title` (copy)" in the workspace and
 * uploads `bytes` (one Yjs update) as its content. A deck's or
 * whiteboard's pictures held on this computer go with it as the copy's own
 * images (`rescuePictures.ts`). Answers the new doc, with a sentence when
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
      const pictures = yield* keepRescuePictures({
        kind: options.kind,
        bytes,
        keptImage: options.keptImage,
        upload: (image) =>
          server.uploadDocImage(token, workspaceId, copy.id, image).pipe(
            Effect.map((uploaded) => uploaded.image.id),
            Effect.catch((failure) =>
              Effect.logWarning(
                `Keeping a picture in a doc's copy failed: ${describeFailure(failure)}`,
              ).pipe(Effect.as(undefined)),
            ),
          ),
      });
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
