import {
  AttachmentsSendAnswer,
  type AttachmentsSendAnswerEncoded,
  AttachmentsSendRequest,
  AttachmentsView,
  type AttachmentsViewEncoded,
  DraftPlace,
  ImageSide,
  MediaDuration,
  PdfPageCount,
} from "@zeke/shared";
import { filePreviewMaxSize, pastedFileMaxSize } from "@zeke/shared/messageFileRules";
import { Effect, Option, Schema } from "effect";
import { type AttachmentsChannel, handedFilesMaxCount, IpcChannel } from "../../ipc.ts";
import { Attachments, type HandedFile } from "./Attachments.ts";

/**
 * The main process's answers to the window's requests about attachments,
 * without Electron: `index.ts` registers each with `ipcMain.handle`, and
 * tests call them directly.
 *
 * The window is not trusted. Every argument is decoded before use, sizes
 * are checked against the limits, and a bad one changes nothing. A path
 * comes only from the preload, which reads it from a dropped or pasted
 * `File`; `Attachments` checks it all the same. A log line here never
 * repeats what the window sent: it may be a path, a name or bytes.
 */

/** The view as it crosses IPC, for answers and for pushes. */
export const encodeAttachmentsView = Schema.encodeSync(AttachmentsView);
const encodeSendAnswer = Schema.encodeSync(AttachmentsSendAnswer);

/** The longest path the window may hand over. */
const pathMaxLength = 4096;

/** Bytes of at most `maxSize`. */
const bytesUpTo = (maxSize: number) =>
  Schema.Uint8Array.check(
    Schema.makeFilter((bytes: Uint8Array) =>
      bytes.byteLength <= maxSize ? undefined : "Too many bytes.",
    ),
  );

/**
 * A file the window hands over (`handedFilesOf` in the preload): its path,
 * or, for one with no file behind it, its name, size and bytes, `null`
 * past `maxBytes`. Shared with the custom emoji's add (`customEmojiIpc.ts`),
 * whose limit is an emoji's.
 */
export const handedFileOf = (maxBytes: number) =>
  Schema.Union([
    Schema.Struct({
      path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(pathMaxLength)),
    }),
    Schema.Struct({
      name: Schema.String.check(Schema.isMaxLength(pathMaxLength)),
      size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      bytes: Schema.NullOr(bytesUpTo(maxBytes)),
    }),
  ]);

const HandedFileRequest = Schema.Union([
  handedFileOf(pastedFileMaxSize),
  // A file past the cap the preload did not read: only counted.
  Schema.Struct({ pastCap: Schema.Literal(true) }),
]);

const decodeDraft = Schema.decodeUnknownOption(Schema.Struct({ draft: DraftPlace }));
const decodeAttachment = Schema.decodeUnknownOption(
  Schema.Struct({ draft: DraftPlace, attachmentId: Schema.String }),
);
const decodeAdd = Schema.decodeUnknownOption(
  Schema.Struct({
    draft: DraftPlace,
    files: Schema.Array(HandedFileRequest).check(Schema.isMaxLength(handedFilesMaxCount)),
  }),
);
const decodePreview = Schema.decodeUnknownOption(
  Schema.Struct({
    draft: DraftPlace,
    attachmentId: Schema.String,
    preview: Schema.NullOr(bytesUpTo(filePreviewMaxSize)),
    width: Schema.NullOr(ImageSide),
    height: Schema.NullOr(ImageSide),
    // Missing from a window before videos.
    durationMillis: Schema.optionalKey(Schema.NullOr(MediaDuration)),
    // Missing from a window before PDFs.
    pages: Schema.optionalKey(Schema.NullOr(PdfPageCount)),
  }),
);
const decodeSend = Schema.decodeUnknownOption(AttachmentsSendRequest);
const decodeSendEnded = Schema.decodeUnknownOption(
  Schema.Struct({ draft: DraftPlace, clientMessageId: Schema.String }),
);

const refused = (what: string) =>
  Effect.logWarning(`The window sent ${what} that is not valid; nothing was done.`);

export type AttachmentsIpcHandlers = Record<
  Exclude<
    AttachmentsChannel,
    typeof IpcChannel.sendWithAttachments | typeof IpcChannel.readAttachmentImage
  >,
  (input: unknown) => Effect.Effect<AttachmentsViewEncoded>
> &
  Record<
    typeof IpcChannel.sendWithAttachments,
    (input: unknown) => Effect.Effect<AttachmentsSendAnswerEncoded>
  > &
  Record<
    typeof IpcChannel.readAttachmentImage,
    (input: unknown) => Effect.Effect<Uint8Array | null>
  >;

export const makeAttachmentsIpcHandlers = Effect.gen(function* () {
  const attachments = yield* Attachments;

  const answer = (action: Effect.Effect<void>) =>
    action.pipe(Effect.andThen(attachments.view), Effect.map(encodeAttachmentsView));

  /** Runs `act` with the decoded request, or logs a request that is not valid. */
  const withRequest =
    <A>(
      decode: (input: unknown) => Option.Option<A>,
      what: string,
      act: (request: A) => Effect.Effect<void>,
    ) =>
    (input: unknown) => {
      const request = decode(input);
      return answer(Option.isSome(request) ? act(request.value) : refused(what));
    };

  const handlers: AttachmentsIpcHandlers = {
    [IpcChannel.getAttachments]: () => answer(Effect.void),
    [IpcChannel.chooseFiles]: withRequest(decodeDraft, "a file chooser request", (request) =>
      attachments.chooseFiles(request.draft),
    ),
    [IpcChannel.addFiles]: withRequest(decodeAdd, "files to add", (request) =>
      attachments.addFiles(
        request.draft,
        request.files.map((file): HandedFile =>
          "path" in file
            ? { kind: "path", path: file.path }
            : "pastCap" in file
              ? { kind: "past-cap" }
              : { kind: "bytes", name: file.name, size: file.size, bytes: file.bytes },
        ),
      ),
    ),
    [IpcChannel.setAttachmentPreview]: withRequest(decodePreview, "a preview", (request) =>
      attachments.setPreview(
        request.draft,
        request.attachmentId,
        request.preview,
        request.width,
        request.height,
        request.durationMillis ?? null,
        request.pages ?? null,
      ),
    ),
    [IpcChannel.removeAttachment]: withRequest(
      decodeAttachment,
      "an attachment to remove",
      (request) => attachments.remove(request.draft, request.attachmentId),
    ),
    [IpcChannel.retryAttachment]: withRequest(
      decodeAttachment,
      "an attachment to retry",
      (request) => attachments.retry(request.draft, request.attachmentId),
    ),
    [IpcChannel.dismissAttachmentNotice]: withRequest(
      decodeDraft,
      "a notice to dismiss",
      (request) => attachments.dismissNotice(request.draft),
    ),
    [IpcChannel.clearAttachmentsSendEnded]: withRequest(
      decodeSendEnded,
      "a send's end to clear",
      (request) => attachments.clearSendEnded(request.draft, request.clientMessageId),
    ),
    [IpcChannel.sendWithAttachments]: (input: unknown) =>
      Effect.gen(function* () {
        const request = decodeSend(input);
        const result = Option.isSome(request)
          ? yield* attachments.send(
              request.value.draft,
              request.value.text,
              request.value.attachmentIds,
              request.value.alsoInChannel,
              request.value.draftId ?? null,
            )
          : yield* Effect.as(refused("a message with files"), {
              outcome: "not-valid" as const,
              clientMessageId: null,
            });
        return encodeSendAnswer({ ...result, view: yield* attachments.view });
      }),
    [IpcChannel.readAttachmentImage]: (input: unknown) => {
      const request = decodeAttachment(input);
      return Option.isSome(request)
        ? attachments.readImage(request.value.draft, request.value.attachmentId)
        : Effect.as(refused("an image request"), null);
    },
  };
  return handlers;
});
