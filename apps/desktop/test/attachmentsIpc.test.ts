import { assert, describe, it } from "@effect/vitest";
import { filePreviewMaxSize, maxFilesPerMessage } from "@zeke/shared";
import { maxPdfPages } from "@zeke/shared/messageFileRules";
import { Effect, Layer } from "effect";
import { handedFilesMaxCount, IpcChannel } from "../src/ipc.ts";
import { Attachments, type HandedFile } from "../src/main/attachments/Attachments.ts";
import { makeAttachmentsIpcHandlers } from "../src/main/attachments/attachmentsIpc.ts";

/**
 * The window's attachment calls (`attachmentsIpc.ts`): every argument is
 * decoded and checked against the limits before `Attachments` hears of it,
 * and a call that is not valid changes nothing.
 */

const draft = {
  accountId: "adaUserId0000000000000000000000a",
  workspaceId: "00000000-0000-4000-8000-000000000001",
  channelId: "20000000-0000-4000-8000-000000000001",
  parentMessageId: null,
};

/** An `Attachments` that records what it was asked. */
const recordingAttachments = () => {
  const calls: Array<readonly [string, ...ReadonlyArray<unknown>]> = [];
  const view = { _tag: "AttachmentsView" as const, drafts: [] };
  const layer = Layer.succeed(
    Attachments,
    Attachments.of({
      view: Effect.succeed(view),
      chooseFiles: (place) => Effect.sync(() => void calls.push(["chooseFiles", place])),
      addFiles: (place, files: ReadonlyArray<HandedFile>) =>
        Effect.sync(() => void calls.push(["addFiles", place, files])),
      setPreview: (_place, id, preview, width, height, durationMillis, pages) =>
        Effect.sync(
          () =>
            void calls.push([
              "setPreview",
              id,
              preview?.length ?? null,
              width,
              height,
              durationMillis ?? null,
              pages ?? null,
            ]),
        ),
      remove: (_place, id) => Effect.sync(() => void calls.push(["remove", id])),
      retry: (_place, id) => Effect.sync(() => void calls.push(["retry", id])),
      dismissNotice: () => Effect.sync(() => void calls.push(["dismissNotice"])),
      clearSendEnded: (_place, clientMessageId) =>
        Effect.sync(() => void calls.push(["clearSendEnded", clientMessageId])),
      send: (_place, text, ids, alsoInChannel) =>
        Effect.sync(() => {
          calls.push(["send", text, ids, alsoInChannel]);
          return { outcome: "queued" as const, clientMessageId: "made-here" };
        }),
      removeUnsentUploads: Effect.void,
      readImage: (_place, id) =>
        Effect.sync(() => {
          calls.push(["readImage", id]);
          return new Uint8Array([1, 2, 3]);
        }),
    }),
  );
  return { calls, layer };
};

const withHandlers = <A>(
  use: (handlers: Effect.Success<typeof makeAttachmentsIpcHandlers>) => Effect.Effect<A>,
) => {
  const recording = recordingAttachments();
  return makeAttachmentsIpcHandlers.pipe(
    Effect.flatMap(use),
    Effect.map((result) => ({ result, calls: recording.calls })),
    Effect.provide(recording.layer),
  );
};

/** A PDF's preview request with `pages`, valid or not. */
const pdfPreview = (pages: unknown) => ({
  draft,
  attachmentId: "p",
  preview: new Uint8Array(10),
  width: 816,
  height: 1056,
  durationMillis: null,
  pages,
});

describe("the window's attachment calls", () => {
  it.effect("pass decoded requests on, and answer with the view", () =>
    Effect.gen(function* () {
      const { result, calls } = yield* withHandlers((handlers) =>
        Effect.all([
          handlers[IpcChannel.chooseFiles]({ draft }),
          handlers[IpcChannel.addFiles]({
            draft,
            files: [
              { path: "/Users/ada/notes.txt" },
              { name: "", size: 3, bytes: new Uint8Array([1, 2, 3]) },
              { name: "film.mov", size: 400_000_000, bytes: null },
              { pastCap: true },
            ],
          }),
          handlers[IpcChannel.setAttachmentPreview]({
            draft,
            attachmentId: "a",
            preview: new Uint8Array(10),
            width: 640,
            height: 480,
          }),
          handlers[IpcChannel.removeAttachment]({ draft, attachmentId: "a" }),
          handlers[IpcChannel.retryAttachment]({ draft, attachmentId: "a" }),
          handlers[IpcChannel.dismissAttachmentNotice]({ draft }),
          handlers[IpcChannel.sendWithAttachments]({
            draft,
            text: "",
            attachmentIds: ["a"],
            alsoInChannel: false,
          }),
          handlers[IpcChannel.readAttachmentImage]({ draft, attachmentId: "a" }),
          handlers[IpcChannel.clearAttachmentsSendEnded]({ draft, clientMessageId: "m-1" }),
        ]),
      );
      assert.deepStrictEqual(result[0], { _tag: "AttachmentsView", drafts: [] });
      assert.deepStrictEqual(result[6], {
        outcome: "queued",
        clientMessageId: "made-here",
        view: { _tag: "AttachmentsView", drafts: [] },
      });
      assert.deepStrictEqual(result[7], new Uint8Array([1, 2, 3]));
      assert.deepStrictEqual(
        calls.map(([name]) => name),
        [
          "chooseFiles",
          "addFiles",
          "setPreview",
          "remove",
          "retry",
          "dismissNotice",
          "send",
          "readImage",
          "clearSendEnded",
        ],
      );
      assert.deepStrictEqual(calls[1]?.[2], [
        { kind: "path", path: "/Users/ada/notes.txt" },
        { kind: "bytes", name: "", size: 3, bytes: new Uint8Array([1, 2, 3]) },
        { kind: "bytes", name: "film.mov", size: 400_000_000, bytes: null },
        { kind: "past-cap" },
      ]);
    }),
  );

  it.effect("change nothing for a request that is not valid or breaks a limit", () =>
    Effect.gen(function* () {
      const { result, calls } = yield* withHandlers((handlers) =>
        Effect.all([
          handlers[IpcChannel.chooseFiles]({ draft: { ...draft, channelId: "not-a-uuid" } }),
          handlers[IpcChannel.addFiles]({ draft, files: [{ path: "x".repeat(5000) }] }),
          handlers[IpcChannel.addFiles]({ draft, files: [{ path: 42 }] }),
          handlers[IpcChannel.setAttachmentPreview]({
            draft,
            attachmentId: "a",
            preview: new Uint8Array(filePreviewMaxSize + 1),
            width: null,
            height: null,
          }),
          handlers[IpcChannel.setAttachmentPreview]({
            draft,
            attachmentId: "a",
            preview: null,
            width: 0,
            height: 10,
          }),
          handlers[IpcChannel.sendWithAttachments]({ draft, text: "", attachmentIds: ["a"] }),
          handlers[IpcChannel.readAttachmentImage]({ draft }),
          // More ids than a message holds files.
          handlers[IpcChannel.sendWithAttachments]({
            draft,
            text: "",
            attachmentIds: Array.from(
              { length: maxFilesPerMessage + 1 },
              (_, index) => `a${index}`,
            ),
            alsoInChannel: false,
          }),
          handlers[IpcChannel.addFiles]({
            draft,
            files: Array.from({ length: handedFilesMaxCount + 1 }, () => ({ pastCap: true })),
          }),
        ]),
      );
      assert.deepStrictEqual(calls, []);
      assert.deepInclude(result[5], { outcome: "not-valid", clientMessageId: null });
      assert.isNull(result[6]);
      assert.deepInclude(result[7], { outcome: "not-valid", clientMessageId: null });
    }),
  );
  it.effect("pass a PDF's page count on, and refuse one no PDF can have", () =>
    Effect.gen(function* () {
      const { calls } = yield* withHandlers((handlers) =>
        Effect.all([
          handlers[IpcChannel.setAttachmentPreview](pdfPreview(3)),
          handlers[IpcChannel.setAttachmentPreview](pdfPreview(null)),
          handlers[IpcChannel.setAttachmentPreview](pdfPreview(0)),
          handlers[IpcChannel.setAttachmentPreview](pdfPreview(maxPdfPages + 1)),
          handlers[IpcChannel.setAttachmentPreview](pdfPreview(2.5)),
        ]),
      );
      assert.deepStrictEqual(calls, [
        ["setPreview", "p", 10, 816, 1056, null, 3],
        ["setPreview", "p", 10, 816, 1056, null, null],
      ]);
    }),
  );
});
