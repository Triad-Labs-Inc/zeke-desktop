import { defaultExtensionForDocumentKind, type StudioScope } from "@zeke/shared";
import { studioDisplayTitle } from "@zeke/shared/studioDisplayNames";
import {
  sanitizeDocumentFileStem,
  studioMaxDocumentTitleLength,
} from "@zeke/shared/studioDocumentContracts";
import { Effect } from "effect";
import type {
  StudioAnswer,
  StudioEditMarkdownFileRequest,
  StudioEditMarkdownFileResult,
} from "../../studioIpc.ts";
import { studioMarkdownNotes } from "../../studioPublishKinds.ts";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import { callKeyOf, uuidOfCall } from "./studioCallKey.ts";
import type { StudioDocumentOpsService } from "./studioDocumentOps.ts";
import type { StudioFileOperationsService } from "./studioFileOperations.ts";
import { pickFreeRelativePath } from "./studioFreePath.ts";
import { readMarkdownAsDoc } from "./studioMarkdownDoc.ts";
import { titleIsOnlyAName } from "./studioMentionNote.ts";
import { cleanThreadLabel } from "./studioThreadReading.ts";

/**
 * Edit on a Markdown file: a Zeke doc with the same words, for the person to
 * type in. The file is only ever read. The doc's id comes from the file and
 * its content, so pressing Edit again finds the doc already made from that
 * very content, also when an answer was lost or the last step failed.
 */

const refusal = (error: "invalid_state" | "not_found" | "storage_error", message: string) =>
  ({ ok: false, error, message }) as const;

const failed = refusal("storage_error", "Couldn't open this file for editing. Try again.");
const tooLong = refusal(
  "invalid_state",
  "This file is too long or too complex to edit as a doc. Split it into smaller files and try again.",
);
const notText = refusal(
  "invalid_state",
  "This file can't be edited as a doc: some of it isn't readable text.",
);
const changed = refusal(
  "invalid_state",
  "This file changed after you opened it. Check the new version, then press Edit again.",
);

const isText = (bytes: Uint8Array): boolean => {
  try {
    return !new TextDecoder("utf-8", { fatal: true }).decode(bytes).includes("\0");
  } catch {
    return false;
  }
};

export const makeEditMarkdownFile =
  (deps: {
    readonly store: StudioStoreService;
    readonly docOps: Pick<StudioDocumentOpsService, "createDocument">;
    readonly readLibraryFilePreview: StudioFileOperationsService["readLibraryFilePreview"];
    readonly withActiveScope: <A>(
      expectedScope: StudioScope | undefined,
      work: (scope: StudioScope) => Effect.Effect<StudioAnswer<A>>,
    ) => Effect.Effect<StudioAnswer<A>>;
    readonly recordScopeError: (scope: StudioScope, error: StudioStoreError) => void;
  }) =>
  (
    request: StudioEditMarkdownFileRequest,
  ): Effect.Effect<StudioAnswer<StudioEditMarkdownFileResult>> =>
    Effect.gen(function* () {
      const { store, docOps } = deps;
      const { fileId, contentSha256 } = request;
      const active = yield* deps.withActiveScope(request.expectedScope, (scope) =>
        Effect.succeed({ ok: true as const, data: scope }),
      );
      if (!active.ok) return active;
      const source = yield* readMarkdownAsDoc(deps, store, active.data, { fileId, contentSha256 });
      if (source === null) return refusal("not_found", "This file can't be edited as a doc.");
      if (!source.ok) {
        return source.reason === "too-large"
          ? tooLong
          : source.reason === "changed"
            ? changed
            : refusal("not_found", source.message);
      }
      if (!isText(source.bytes)) return notText;
      const { title: ownTitle, body } = source.envelope;

      // One at a time in a scope, so two presses never make two docs.
      return yield* deps.withActiveScope(active.data, (scope) =>
        Effect.gen(function* () {
          const file = yield* store.getLibraryFile(scope, fileId);
          if (file === undefined || file.deletedAt !== null) {
            return refusal("not_found", "This file is no longer in Studio.");
          }
          const chatIds: Array<string> = [];
          for (const chatId of [file.sourceChatId, request.chatId]) {
            const chat =
              typeof chatId === "string" ? yield* store.getChat(scope, chatId) : undefined;
            if (chat !== undefined && chat.deletedAt === null) chatIds.push(chat.chatId);
          }

          // A doc the person deleted stays deleted: the next one has the next id.
          let docFileId: string;
          let doc: StudioEditMarkdownFileResult["file"] | undefined;
          let round = 0;
          do {
            docFileId = uuidOfCall(callKeyOf(fileId, "edit", { contentSha256, round }));
            doc = yield* store.getLibraryFile(scope, docFileId, { includeDeleted: true });
            round += 1;
          } while (doc !== undefined && doc.deletedAt !== null);

          const isFound = doc !== undefined;
          const hasOther = yield* store.hasOtherEditedDoc(scope, fileId, docFileId);
          if (doc === undefined) {
            const project =
              file.projectId === null ? null : yield* store.getProject(scope, file.projectId);
            // The store puts nothing new in an archived project, so the doc goes with its thread then.
            const isProjectOpen = project === null || project?.archivedAt === null;
            const title = ownTitle.trim().slice(0, studioMaxDocumentTitleLength).trim();
            const made = yield* docOps.createDocument(
              { scope, chatId: chatIds[0] ?? null },
              {
                kind: "doc",
                title: title === "" ? "Untitled" : title,
                relativePath: yield* pickFreeRelativePath(
                  store,
                  scope,
                  sanitizeDocumentFileStem(title),
                  defaultExtensionForDocumentKind("doc"),
                ),
                initialBody: body,
              },
              // Beside the file, which may have been moved to another project than its thread's.
              { fileId: docFileId, ...(isProjectOpen ? { projectId: file.projectId } : {}) },
            );
            if (!made.ok) {
              return made.error === "invalid_payload" || made.error === "limit_exceeded"
                ? tooLong
                : failed;
            }
            doc = made.data.file;
          }
          yield* store.recordEditedFile(scope, { fileId, docFileId, chatIds });
          return {
            ok: true as const,
            data: {
              file: doc,
              outcome: isFound
                ? ("opened" as const)
                : hasOther
                  ? ("made-again" as const)
                  : ("made" as const),
              notes: studioMarkdownNotes(source.leftOut, "doc"),
            },
          };
        }).pipe(
          Effect.catch((error) => {
            deps.recordScopeError(scope, error);
            return Effect.succeed(failed);
          }),
        ),
      );
    });

/**
 * What a thread's agent is told, with each message, of the files the person
 * edits as docs, or `null` without any. With each, and not once: a new session,
 * another agent or a message that failed would never hear of it.
 */
export const editedFilesNote = (
  store: Pick<StudioStoreService, "listEditedFiles">,
  scope: StudioScope,
  chatId: string,
): Effect.Effect<string | null> =>
  store.listEditedFiles(scope, chatId).pipe(
    Effect.map((files) =>
      files.length === 0
        ? null
        : [
            "<edited_as_docs>",
            `The person now edits these files as Zeke docs. Read and change the doc, by its fileId, and leave the file as it is unless they ask for the file itself. ${titleIsOnlyAName}`,
            ...files.map((file) => {
              // JSON, so no name can end its line and start another.
              const line = JSON.stringify({
                // One the person brought has a path of Zeke's own, which its agent never saw.
                file: cleanThreadLabel(
                  file.relativePath.startsWith("imports/") ? file.displayName : file.relativePath,
                  "Untitled file",
                ),
                doc: cleanThreadLabel(
                  studioDisplayTitle({
                    displayName: file.docDisplayName,
                    relativePath: file.docRelativePath,
                  }),
                  "Untitled doc",
                ),
                fileId: file.docFileId,
              });
              return `- ${line.replaceAll("<", "\\u003c")}`;
            }),
            "</edited_as_docs>",
          ].join("\n"),
    ),
    Effect.orElseSucceed(() => null),
  );
