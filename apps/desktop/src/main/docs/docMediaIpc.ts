import {
  AccountId,
  DocImageUploaded,
  DocLinkPreview,
  DocLinkPreviewResolved,
  WorkspaceId,
} from "@zeke/shared";
import { docImageMaxBytes } from "@zeke/shared/docImageRules";
import { linkUrlMaxLength } from "@zeke/shared/messageLinks";
import { Effect, Option, Schema } from "effect";
import type {
  DocImageUploadedEncoded,
  DocLinkPreviewEncoded,
  DocLinkPreviewResolvedEncoded,
  DocsAnswer,
  PickedDocImage,
} from "../../docsIpc.ts";
import { IpcChannel } from "../../ipc.ts";
import { DocMedia } from "./DocMedia.ts";
import { notValidSentence } from "./docsIpc.ts";

/**
 * The main process's answers to the window's calls of a doc's images and
 * link previews, without Electron: `index.ts` registers each with
 * `ipcMain.handle` (for the app's own page only, `answerWindowCalls`);
 * tests call them directly. The window is not trusted: its arguments are
 * decoded here, once, and a bad one changes nothing and asks nothing.
 */

const encodeUploaded = Schema.encodeSync(DocImageUploaded);
const encodePreview = Schema.encodeSync(DocLinkPreview);
const encodeResolved = Schema.encodeSync(DocLinkPreviewResolved);

const Uuid = Schema.String.check(Schema.isUUID());
const DocCall = { accountId: AccountId, workspaceId: WorkspaceId, docId: Uuid };
const decodeDocCall = Schema.decodeUnknownOption(Schema.Struct(DocCall));
/** An image's bytes, structured-cloned as a `Uint8Array`; `DocMedia` checks them again. */
const decodeUpload = Schema.decodeUnknownOption(
  Schema.Struct({
    ...DocCall,
    bytes: Schema.Uint8Array.check(
      Schema.makeFilter(
        (bytes: Uint8Array) => bytes.length >= 1 && bytes.length <= docImageMaxBytes,
      ),
    ),
  }),
);
const decodePick = Schema.decodeUnknownOption(
  Schema.Struct({ multiple: Schema.optionalKey(Schema.Boolean) }),
);
const decodeImageCall = Schema.decodeUnknownOption(
  Schema.Struct({
    ...DocCall,
    imageId: Uuid,
    suggestedName: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1000))),
  }),
);
const decodeResolve = Schema.decodeUnknownOption(
  Schema.Struct({
    ...DocCall,
    url: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(linkUrlMaxLength)),
  }),
);

/** What each channel answers the window. */
interface DocMediaIpcAnswers {
  readonly [IpcChannel.uploadDocImage]: DocsAnswer<DocImageUploadedEncoded>;
  readonly [IpcChannel.pickDocImages]: DocsAnswer<ReadonlyArray<PickedDocImage>>;
  readonly [IpcChannel.saveDocImage]: DocsAnswer<"saved" | "canceled">;
  readonly [IpcChannel.copyDocImage]: DocsAnswer<null>;
  readonly [IpcChannel.listDocLinkPreviews]: DocsAnswer<ReadonlyArray<DocLinkPreviewEncoded>>;
  readonly [IpcChannel.resolveDocLinkPreview]: DocsAnswer<DocLinkPreviewResolvedEncoded | null>;
}

export type DocMediaIpcHandlers = {
  readonly [Channel in keyof DocMediaIpcAnswers]: (
    input: unknown,
  ) => Effect.Effect<DocMediaIpcAnswers[Channel]>;
};

/** Answers `act` on a decoded call, or a calm refusal after saying it was not valid. */
const onValid = <I, A>(
  request: Option.Option<I>,
  what: string,
  act: (request: I) => Effect.Effect<DocsAnswer<A>>,
): Effect.Effect<DocsAnswer<A>> =>
  Option.isSome(request)
    ? act(request.value)
    : Effect.logWarning(`The window sent ${what} that is not valid; nothing was done.`).pipe(
        Effect.as({ status: "error", message: notValidSentence } as const),
      );

/** `answer` with its value encoded for IPC. */
const encoded =
  <A, B>(encode: (value: A) => B) =>
  (answer: DocsAnswer<A>): DocsAnswer<B> =>
    answer.status === "done" ? { status: "done", value: encode(answer.value) } : answer;

export const makeDocMediaIpcHandlers = Effect.gen(function* () {
  const media = yield* DocMedia;

  const handlers: DocMediaIpcHandlers = {
    [IpcChannel.uploadDocImage]: (input) =>
      onValid(
        decodeUpload(input),
        "a doc image to upload",
        ({ accountId, workspaceId, docId, bytes }) =>
          media
            .uploadImage(accountId, workspaceId, docId, bytes)
            .pipe(Effect.map(encoded(encodeUploaded))),
      ),
    [IpcChannel.pickDocImages]: (input) =>
      onValid(decodePick(input), "a doc image pick", ({ multiple }) =>
        media.pickImages(multiple !== false),
      ),
    [IpcChannel.saveDocImage]: (input) =>
      onValid(
        decodeImageCall(input),
        "a doc image to save",
        ({ accountId, workspaceId, docId, imageId, suggestedName }) =>
          media.saveImage(accountId, workspaceId, docId, imageId, suggestedName),
      ),
    [IpcChannel.copyDocImage]: (input) =>
      onValid(
        decodeImageCall(input),
        "a doc image to copy",
        ({ accountId, workspaceId, docId, imageId }) =>
          media.copyImage(accountId, workspaceId, docId, imageId),
      ),
    [IpcChannel.listDocLinkPreviews]: (input) =>
      onValid(
        decodeDocCall(input),
        "a doc's link previews to read",
        ({ accountId, workspaceId, docId }) =>
          media
            .listLinkPreviews(accountId, workspaceId, docId)
            .pipe(
              Effect.map(encoded((previews) => previews.map((preview) => encodePreview(preview)))),
            ),
      ),
    [IpcChannel.resolveDocLinkPreview]: (input) =>
      onValid(
        decodeResolve(input),
        "a doc link preview to resolve",
        ({ accountId, workspaceId, docId, url }) =>
          media
            .resolveLinkPreview(accountId, workspaceId, docId, url)
            .pipe(
              Effect.map(
                encoded((resolved) => (resolved === null ? null : encodeResolved(resolved))),
              ),
            ),
      ),
  };

  return handlers;
});
