import type { StudioDocumentOpFailureWire, StudioLibraryFile, StudioScope } from "@zeke/shared";
import { Effect } from "effect";
import { isSafeIdSegment } from "../../studio/fsHelpers.ts";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import { failDocOp, isSafeDocumentRelativePath } from "./studioDocumentValidation.ts";

/**
 * Resolves a Studio document reference (`fileId`, or fallback unique active
 * scoped `relativePath` / `displayName`) strictly within `scope`.
 *
 * Security invariants:
 * - Never matches soft-deleted (`deletedAt !== null`) or out-of-scope rows.
 * - Rejects host filesystem paths, traversal (`..`/`.`), URI schemes, control
 *   chars, and prototype-polluting keys (`__proto__`, `constructor`, `prototype`).
 * - Fails closed (`invalid_payload`) with matching candidate `fileId`s when
 *   more than one active document shares a `relativePath` or `displayName`.
 */

const forbiddenDocumentRefKeys: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);
const documentRefUriSchemeRegex = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const maxDocumentRefCandidates = 6;

const matchUniqueDocumentRef = (
  files: ReadonlyArray<StudioLibraryFile>,
  ref: string,
):
  | { readonly kind: "matched"; readonly fileId: string }
  | { readonly kind: "ambiguous"; readonly fileIds: ReadonlyArray<string> }
  | { readonly kind: "none" } => {
  const byRelativePath = files.filter(
    (file) => file.deletedAt === null && file.relativePath === ref,
  );
  if (byRelativePath.length === 1) {
    return { kind: "matched", fileId: byRelativePath[0]!.fileId };
  }
  if (byRelativePath.length > 1) {
    return { kind: "ambiguous", fileIds: byRelativePath.map((file) => file.fileId) };
  }
  const byDisplayName = files.filter((file) => file.deletedAt === null && file.displayName === ref);
  if (byDisplayName.length === 1) {
    return { kind: "matched", fileId: byDisplayName[0]!.fileId };
  }
  if (byDisplayName.length > 1) {
    return { kind: "ambiguous", fileIds: byDisplayName.map((file) => file.fileId) };
  }
  // The name a document was made with stays its name on disk after a new
  // title renames it in the library, so an agent's earlier name still finds it.
  const byStoredName = files.filter(
    (file) =>
      file.deletedAt === null && file.storagePath === `library/${file.fileId}/current/${ref}`,
  );
  if (byStoredName.length === 1) {
    return { kind: "matched", fileId: byStoredName[0]!.fileId };
  }
  if (byStoredName.length > 1) {
    return { kind: "ambiguous", fileIds: byStoredName.map((file) => file.fileId) };
  }
  return { kind: "none" };
};

export const resolveScopedDocumentFileId = (args: {
  readonly store: StudioStoreService;
  readonly scope: StudioScope;
  readonly chatId?: string | null;
  readonly rawRef: string;
  readonly onStoreError?: (scope: StudioScope, error: StudioStoreError) => void;
}): Effect.Effect<{ readonly ok: true; readonly fileId: string } | StudioDocumentOpFailureWire> =>
  Effect.gen(function* () {
    const { store, scope, chatId, rawRef, onStoreError } = args;
    const isExactSafeId = isSafeIdSegment(rawRef);
    const hasUnsafeRefChars =
      rawRef.trim().length === 0 ||
      rawRef.trim() !== rawRef ||
      rawRef.length > 512 ||
      forbiddenDocumentRefKeys.has(rawRef) ||
      /\p{Cc}/u.test(rawRef) ||
      documentRefUriSchemeRegex.test(rawRef) ||
      rawRef === "~" ||
      rawRef.startsWith("~/");

    if (hasUnsafeRefChars || (!isExactSafeId && !isSafeDocumentRelativePath(rawRef))) {
      return failDocOp("invalid_payload", "Invalid Studio file identifier.");
    }

    if (isExactSafeId) {
      const direct = yield* store.getLibraryFile(scope, rawRef, { includeDeleted: true }).pipe(
        Effect.map((file) => ({ ok: true as const, file })),
        Effect.catch((err) => {
          onStoreError?.(scope, err);
          return Effect.succeed({ ok: false as const });
        }),
      );
      if (!direct.ok) {
        return failDocOp("storage_error", "Could not read Studio document metadata.");
      }
      if (direct.file !== undefined) {
        if (direct.file.deletedAt === null) {
          return { ok: true as const, fileId: direct.file.fileId };
        }
        return failDocOp("not_found", "Studio document was not found.");
      }
    }

    const findCandidates = (
      sourceChatId?: string,
    ): Effect.Effect<
      | { readonly ok: true; readonly files: ReadonlyArray<StudioLibraryFile> }
      | { readonly ok: false }
    > =>
      store
        .findActiveLibraryFilesByRef(scope, rawRef, {
          ...(sourceChatId !== undefined ? { sourceChatId } : {}),
          limit: maxDocumentRefCandidates,
        })
        .pipe(
          Effect.map((files) => ({ ok: true as const, files })),
          Effect.catch((err) => {
            onStoreError?.(scope, err);
            return Effect.succeed({ ok: false as const });
          }),
        );

    const formatAmbiguous = (fileIds: ReadonlyArray<string>, scopedLabel: string) => {
      const previewIds = fileIds.slice(0, 5).join(", ");
      const suffix = fileIds.length > 5 ? ", +more" : "";
      return failDocOp(
        "invalid_payload",
        `Multiple active Studio documents${scopedLabel} match "${rawRef}" (${previewIds}${suffix}). Specify an exact fileId.`,
      );
    };

    if (typeof chatId === "string" && chatId.length > 0) {
      const chatFiles = yield* findCandidates(chatId);
      if (!chatFiles.ok) {
        return failDocOp("storage_error", "Could not search Studio documents.");
      }
      const chatMatch = matchUniqueDocumentRef(chatFiles.files, rawRef);
      if (chatMatch.kind === "matched") {
        return isSafeIdSegment(chatMatch.fileId)
          ? { ok: true as const, fileId: chatMatch.fileId }
          : failDocOp("invalid_payload", "Invalid Studio file identifier.");
      }
      if (chatMatch.kind === "ambiguous") {
        return formatAmbiguous(chatMatch.fileIds, " in this conversation");
      }
    }

    const scopeFiles = yield* findCandidates();
    if (!scopeFiles.ok) {
      return failDocOp("storage_error", "Could not search Studio documents.");
    }
    const scopeMatch = matchUniqueDocumentRef(scopeFiles.files, rawRef);
    if (scopeMatch.kind === "matched") {
      return isSafeIdSegment(scopeMatch.fileId)
        ? { ok: true as const, fileId: scopeMatch.fileId }
        : failDocOp("invalid_payload", "Invalid Studio file identifier.");
    }
    if (scopeMatch.kind === "ambiguous") {
      return formatAmbiguous(scopeMatch.fileIds, "");
    }
    return failDocOp("not_found", "Studio document was not found.");
  });
