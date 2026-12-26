import { markdownToDoc, type MarkdownDoc } from "@zeke/doc-format/markdown";
import type { StudioDocumentEnvelope, StudioScope } from "@zeke/shared";
import { newestDocFormatVersionOf } from "@zeke/shared/docRules";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import { Effect } from "effect";
import type { StudioPublishFailureReason } from "../../studioPublishIpc.ts";
import {
  isStudioMarkdownFile,
  studioMarkdownNameOf,
  studioPublishNotices,
} from "../../studioPublishKinds.ts";
import type { StudioStoreService } from "./store/StudioStore.ts";
import { sha256Hex } from "./studioDocImages.ts";
import type { StudioFileOperationsService } from "./studioFileOperations.ts";

export type MarkdownAsDoc =
  | {
      readonly ok: true;
      readonly envelope: StudioDocumentEnvelope;
      readonly bytes: Uint8Array;
      readonly leftOut: MarkdownDoc["leftOut"];
    }
  | { readonly ok: false; readonly reason: StudioPublishFailureReason; readonly message: string };

/**
 * The latest bytes of the library file `fileId` as the doc the window shows
 * them as, for publishing and for Edit; `null` when it is not a Markdown file.
 * The file itself is only ever read.
 */
export const readMarkdownAsDoc = (
  studio: Pick<StudioFileOperationsService, "readLibraryFilePreview">,
  store: Pick<StudioStoreService, "getLibraryFile">,
  scope: StudioScope,
  {
    fileId,
    contentSha256,
  }: {
    readonly fileId: string;
    /** Of the content the person was shown; anything the agent wrote since is not theirs to send yet. */
    readonly contentSha256: string | undefined;
  },
): Effect.Effect<MarkdownAsDoc | null> =>
  Effect.gen(function* () {
    const file = yield* store
      .getLibraryFile(scope, fileId)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (file === undefined || !isStudioMarkdownFile(file)) {
      return null;
    }
    const read = yield* studio.readLibraryFilePreview({ fileId, expectedScope: scope });
    if (!read.ok) {
      // `invalid_state`: over the bytes a preview reads, so far over what a doc is made from.
      return read.error === "invalid_state"
        ? { ok: false, reason: "too-large", message: studioPublishNotices.markdownTooLong }
        : { ok: false, reason: "not-publishable", message: read.message };
    }
    if (contentSha256 !== undefined && sha256Hex(read.data.bytes) !== contentSha256) {
      return { ok: false, reason: "changed", message: studioPublishNotices.changed };
    }
    const doc = markdownToDoc(new TextDecoder().decode(read.data.bytes));
    if (doc === null || doc.update.byteLength > docMaxEncodedBytes) {
      return { ok: false, reason: "too-large", message: studioPublishNotices.markdownTooLong };
    }
    return {
      ok: true,
      bytes: read.data.bytes,
      leftOut: doc.leftOut,
      envelope: {
        schemaVersion: 1,
        kind: "doc",
        docId: fileId,
        title: doc.title ?? studioMarkdownNameOf(file.displayName),
        elements: [],
        assets: [],
        charts: [],
        metadata: {},
        body: {
          snapshot: Buffer.from(doc.update).toString("base64"),
          formatVersion: newestDocFormatVersionOf("doc"),
        },
      },
    };
  });
