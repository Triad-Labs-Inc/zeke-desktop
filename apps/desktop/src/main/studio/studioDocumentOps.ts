import {
  canonicalJsonStringify,
  defaultMimeTypeForDocumentKind,
  defaultExtensionForDocumentKind,
  defaultRelativePathForDocument,
  getStudioDocumentGuide,
  isSafeLibraryAssetFileId,
  renderStudioChartSvg,
  sanitizeDocumentFileStem,
  StudioDocumentCreateRequestSchema,
  type StudioDocumentCreateResult,
  type StudioDocumentEnvelope,
  StudioDocumentEnvelopeSchema,
  StudioDocumentExportRequestSchema,
  type StudioDocumentExportResult,
  StudioDocumentGuideRequestSchema,
  type StudioDocumentGuideResult,
  studioDocumentHistoryDefaultLimit,
  StudioDocumentHistoryListRequestSchema,
  type StudioDocumentHistoryListResult,
  StudioDocumentHistoryRestoreRequestSchema,
  type StudioDocumentHistoryRestoreResult,
  type StudioDocumentOpFailureWire,
  type StudioDocumentOpResponse,
  type StudioDocumentOpResult,
  StudioDocumentPatchRequestSchema,
  type StudioDocumentPatchResult,
  StudioDocumentPreviewRequestSchema,
  type StudioDocumentPreviewResult,
  StudioDocumentReadRequestSchema,
  type StudioDocumentReadResult,
  studioDocumentSchemaVersion,
  type StudioLibraryFile,
  type StudioLibraryFileVersion,
  type StudioDocumentKind,
  studioMaxDocumentBytes,
  studioMaxDocumentPatchOps,
  studioMaxDocumentTitleLength,
  type StudioScope,
  studioDocumentKinds,
} from "@zeke/shared";
import {
  emptyStudioBoardRunChanges,
  mergeStudioBoardRunChanges,
  studioBoardRunChangesBeside,
  studioBoardRunChangesBetween,
  takeBackStudioBoardRunChanges,
} from "@zeke/doc-format/studioBoardAgents";
import { emptyStudioBoardBody, sameStudioBoard } from "@zeke/doc-format/whiteboardFile";
import {
  extractStudioBoardBodyFromEnvelope,
  isStudioBoardPath,
  studioBoardVersion,
} from "@zeke/shared/studioBoards";
import { newestDocFormatVersionOf } from "@zeke/shared/docRules";
import { studioDisplayTitle } from "@zeke/shared/studioDisplayNames";
import { extractStudioDocBodyFromEnvelope, isStudioDocPath } from "@zeke/shared/studioDocs";
import { Effect, Option, Schema } from "effect";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import {
  isSafeIdSegment,
  sha256FileNoFollowAsync,
  studioMaxFileBytes,
} from "../../studio/fsHelpers.ts";
import type { StudioDocUndone, StudioSettleBoardRunResult } from "../../studioIpc.ts";
import type {
  BoardRunWrite,
  DocRunUndone,
  DocRunWrite,
  StudioLibraryCheckpoint,
  StudioStoreError,
  StudioStoreService,
} from "./store/StudioStore.ts";
import {
  carriesDocumentFile,
  makeStudioBoardAgents,
  newerBoardRefusal,
  outlinedBoardItems,
} from "./studioBoardAgents.ts";
import { sanitizeAttachmentName, type StudioDirectoriesService } from "./StudioDirectories.ts";
import { stripControlAndBidiChars } from "./studioDirectoryPaths.ts";
import { callKeyOf, uuidOfCall } from "./studioCallKey.ts";
import {
  makeStudioDocAgents,
  type StudioDocAgentEdit,
  type StudioDocAgentWork,
  type StudioDocsSeen,
} from "./studioDocAgents.ts";
import {
  docEditsSaved,
  docReadingAs,
  type StudioDocChange,
  type StudioDocChanged,
} from "./studioDocChanges.ts";
import { docTraceOf, takeBackDocRun } from "./studioDocRuns.ts";
import { mergePrivateDocUpdate } from "./studioDocYjs.ts";
import { resolveScopedDocumentFileId } from "./studioDocumentRef.ts";
import {
  applyDocumentPatchOps,
  authorizeDocumentAssets,
  classifyRawDocumentValidationFailure,
  dropGoneUnshownAssets,
  failDocOp,
  findChartInDocument,
  isGoneFromOwnLibrary,
  isPlainRecord,
  isSafeDocumentRelativePath,
  makeStudioDocumentHandlerRegistry,
  readContainedUtf8Async,
  stageCanonicalDocumentAsync,
  type StudioDocumentHandlerRegistry,
  type StudioDocumentKindHandler,
  validateDocumentStructureAndSerialize,
} from "./studioDocumentValidation.ts";
import {
  makeLibraryFileLock,
  promoteFileVersionToLibrary,
  studioMaxLibraryVersions,
  StudioPromotionError,
  type StudioLibraryFileLock,
} from "./studioLibraryPromotion.ts";
import {
  backfillCheckpointsFromVersions,
  listCheckpointEntries,
  readCheckpointBytes,
  studioDocumentKindOfPath,
} from "./studioLibraryCheckpoints.ts";
import { resolveContainedLibraryFile } from "./studioPreviewReader.ts";
import type { StudioProjection } from "./studioProjection.ts";
import { restoreLibraryCheckpoint } from "./studioVersionHistory.ts";

export {
  makeStudioDocumentHandlerRegistry,
  type StudioDocumentHandlerRegistry,
  type StudioDocumentKindHandler,
};

/**
 * Authoritative Main-process Shared Document Operations service (`Effect 4`).
 *
 * Security & durability invariants:
 * - Every operation binds strictly to Main's verified `StudioScope` (never
 *   trusts account/workspace IDs or filesystem paths from renderer/runner).
 * - Serializes per-`(scope, fileId)` via `fileLock` and enforces strict
 *   base-version optimistic concurrency on `patch` (`version_conflict`). A
 *   prose doc's edits are merged instead (`changeDoc`), so none is refused
 *   for having been made on an older version.
 * - Authorizes every `libraryFileId` in `assets` and every `assetId` referenced
 *   by an element against active, non-deleted rows in the EXACT SAME scope
 *   (`unauthorized_asset`), rejecting host paths, traversal, and URI schemes.
 * - Stages canonical JSON into a contained temp file and commits atomically via
 *   `promoteFileVersionToLibrary` so the last good version is ALWAYS preserved
 *   on validation, conflict, asset, limit, or I/O failure.
 */

export interface StudioDocumentExecutionContext {
  readonly scope: StudioScope;
  readonly chatId?: string | null;
  readonly runId?: string | null;
  readonly isActive?: () => boolean;
  /**
   * `"agent"` for a run's tool call: it reads and changes a doc or whiteboard
   * by its blocks or items, never its file. Left out for the user's own.
   */
  readonly caller?: "agent";
  /** Of an agent's call: what its chat had seen of each doc when it arrived. `execute` fills it in. */
  readonly seenDocs?: StudioDocsSeen;
}

/**
 * The library name of a Studio document titled `title`: the title on one
 * line, then its kind's suffix (`Q3 Board Deck.slides.json`), which the
 * window never shows. `undefined` for an empty title, which keeps the name.
 */
export const studioDocumentDisplayNameFor = (
  title: string,
  kind: StudioDocumentKind,
): string | undefined => {
  const withoutControls = stripControlAndBidiChars(
    Array.from(title, (ch) => {
      const code = ch.codePointAt(0) ?? 0;
      if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || ch === "/" || ch === "\\") {
        return " ";
      }
      return ch;
    }).join(""),
  );
  const oneLine = withoutControls
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, studioMaxDocumentTitleLength);
  return oneLine.length === 0 ? undefined : `${oneLine}${defaultExtensionForDocumentKind(kind)}`;
};

export interface StudioDocumentOpsDeps {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly projection: StudioProjection;
  readonly fileLock?: StudioLibraryFileLock;
  readonly registry?: StudioDocumentHandlerRegistry;
  readonly isScopeActive?: (scope: StudioScope) => boolean;
  readonly onStoreError?: (scope: StudioScope, error: StudioStoreError) => void;
  readonly onVersionCommitted?: (
    scope: StudioScope,
    file: StudioLibraryFile,
    version: StudioLibraryFileVersion,
  ) => void;
  /** After a checkpoint is restored (clears an external-rename notice on the file). */
  readonly onRestored?: (scope: StudioScope, fileId: string) => void;
}

export interface StudioDocChangeRequest {
  /** The doc's file id, or the name or path an agent knows it by. */
  readonly fileId: string;
  /** What the file's history calls this change. */
  readonly checkpointSummary: string;
  readonly change: StudioDocChange;
  /** The change makes the doc read as an earlier version, whoever asked for it. */
  readonly isRestore?: boolean;
  /** Called once a version holds the change, whatever may still go wrong after that. */
  readonly onSaved?: () => void;
}

export interface StudioNewDocumentFile {
  /** An id that finds the file again. Left out, it gets a new one. */
  readonly fileId?: string;
  /** The project it goes in, or `null` for none. Left out, it is its thread's. */
  readonly projectId?: string | null;
}

/**
 * Where a document made from the file `source` goes: beside it, as it may have
 * been moved to another project than its thread's. The store puts nothing new
 * in an archived project, so the document goes with its thread then.
 */
export const projectBeside = (
  store: Pick<StudioStoreService, "getProject">,
  scope: StudioScope,
  { projectId }: Pick<StudioLibraryFile, "projectId">,
): Effect.Effect<Pick<StudioNewDocumentFile, "projectId">, StudioStoreError> =>
  projectId === null
    ? Effect.succeed({ projectId })
    : store
        .getProject(scope, projectId)
        .pipe(Effect.map((project) => (project?.archivedAt === null ? { projectId } : {})));

export interface StudioDocumentOpsService {
  readonly registry: StudioDocumentHandlerRegistry;
  readonly guideDocument: (
    rawRequest: unknown,
  ) => Effect.Effect<StudioDocumentOpResult<StudioDocumentGuideResult>>;
  readonly createDocument: (
    ctx: StudioDocumentExecutionContext,
    rawRequest: unknown,
    /** What Main itself says of the new file; never from a request. */
    newFile?: StudioNewDocumentFile,
  ) => Effect.Effect<StudioDocumentOpResult<StudioDocumentCreateResult>>;
  readonly readDocument: (
    ctx: StudioDocumentExecutionContext,
    rawRequest: unknown,
  ) => Effect.Effect<StudioDocumentOpResult<StudioDocumentReadResult>>;
  readonly patchDocument: (
    ctx: StudioDocumentExecutionContext,
    rawRequest: unknown,
  ) => Effect.Effect<StudioDocumentOpResult<StudioDocumentPatchResult>>;
  /**
   * Changes a private prose doc: the one way in for everything that writes
   * one, the person's editor and a restore alike. `change` gets the doc as the
   * file holds it, under the file's lock, and what it answers is merged into
   * that and saved as one version. Main's to call: `ctx.caller` is not checked.
   */
  readonly changeDoc: (
    ctx: StudioDocumentExecutionContext,
    request: StudioDocChangeRequest,
  ) => Effect.Effect<StudioDocumentOpResult<StudioDocumentPatchResult>>;
  readonly previewDocument: (
    ctx: StudioDocumentExecutionContext,
    rawRequest: unknown,
  ) => Effect.Effect<StudioDocumentOpResult<StudioDocumentPreviewResult>>;
  readonly prepareExport: (
    ctx: StudioDocumentExecutionContext,
    rawRequest: unknown,
  ) => Effect.Effect<
    | {
        readonly ok: true;
        readonly render: () => Effect.Effect<StudioDocumentOpResult<StudioDocumentExportResult>>;
      }
    | StudioDocumentOpFailureWire
  >;
  /** Keeps or takes back what a finished run changed on a whiteboard: the person's to ask, never an agent's. */
  readonly settleBoardRun: (
    ctx: StudioDocumentExecutionContext,
    request: {
      readonly fileId: string;
      readonly runId: string;
      readonly action: "keep" | "discard";
    },
  ) => Effect.Effect<StudioDocumentOpResult<StudioSettleBoardRunResult>>;
  /** Takes back what an ended run changed on a private doc: the person's to ask, never an agent's. */
  readonly undoDocRun: (
    ctx: StudioDocumentExecutionContext,
    request: { readonly fileId: string; readonly runId: string },
  ) => Effect.Effect<StudioDocumentOpResult<StudioDocUndone>>;
  readonly exportDocument: (
    ctx: StudioDocumentExecutionContext,
    rawRequest: unknown,
  ) => Effect.Effect<StudioDocumentOpResult<StudioDocumentExportResult>>;
  readonly listDocumentHistory: (
    ctx: StudioDocumentExecutionContext,
    rawRequest: unknown,
  ) => Effect.Effect<StudioDocumentOpResult<StudioDocumentHistoryListResult>>;
  readonly restoreDocumentHistory: (
    ctx: StudioDocumentExecutionContext,
    rawRequest: unknown,
  ) => Effect.Effect<StudioDocumentOpResult<StudioDocumentHistoryRestoreResult>>;
  /** An agent's call. Call it as the request arrives: the Effect goes by what the chat had seen then. */
  readonly execute: (
    ctx: StudioDocumentExecutionContext,
    rawRequest: unknown,
  ) => Effect.Effect<StudioDocumentOpResponse>;
}

const decodeGuideRequest = Schema.decodeUnknownOption(StudioDocumentGuideRequestSchema);
const decodeCreateRequest = Schema.decodeUnknownOption(StudioDocumentCreateRequestSchema);
const decodeReadRequest = Schema.decodeUnknownOption(StudioDocumentReadRequestSchema);
const decodePatchRequest = Schema.decodeUnknownOption(StudioDocumentPatchRequestSchema);
const decodePreviewRequest = Schema.decodeUnknownOption(StudioDocumentPreviewRequestSchema);
const decodeExportRequest = Schema.decodeUnknownOption(StudioDocumentExportRequestSchema);
const decodeEnvelope = Schema.decodeUnknownOption(StudioDocumentEnvelopeSchema);
const decodeHistoryListRequest = Schema.decodeUnknownOption(StudioDocumentHistoryListRequestSchema);
const decodeHistoryRestoreRequest = Schema.decodeUnknownOption(
  StudioDocumentHistoryRestoreRequestSchema,
);

const guideDocument: StudioDocumentOpsService["guideDocument"] = (rawRequest) => {
  const parsed = decodeGuideRequest(rawRequest);
  if (Option.isNone(parsed)) {
    return Effect.succeed(
      failDocOp(
        "invalid_payload",
        'Document guide requires kind: "slides", "sheets", "doc" or "whiteboard".',
      ),
    );
  }
  return Effect.succeed({
    ok: true as const,
    data: getStudioDocumentGuide(parsed.value.kind),
  });
};

/** The app a person edits a kind of Studio document in, for a checkpoint's note. */
const documentAppName: Readonly<Record<StudioDocumentKind, string>> = {
  doc: "Docs",
  slides: "Slides",
  sheets: "Sheets",
  whiteboard: "Whiteboards",
};

const boardStateOf = (document: StudioDocumentEnvelope) => ({
  title: document.title,
  body: extractStudioBoardBodyFromEnvelope(document) ?? emptyStudioBoardBody,
  assets: document.assets,
});

const parseJsonOrUndefined = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
};

const normalizedTitle = (title: string): string => title.trim().replace(/\s+/g, " ").toLowerCase();

const inactiveCtxError = () =>
  failDocOp("storage_error", "Studio session or scope is no longer active.");

/** How often a doc's change is made again when the file changes on disk under it. */
const docChangeAttempts = 3;
const docFileChanged = failDocOp(
  "storage_error",
  "The doc's file changed while it was being saved. Try again.",
);

const isAgentBoard = (ctx: StudioDocumentExecutionContext, kind: StudioDocumentKind) =>
  ctx.caller === "agent" && kind === "whiteboard";
const isAgentDoc = (ctx: StudioDocumentExecutionContext, kind: StudioDocumentKind) =>
  ctx.caller === "agent" && kind === "doc";

/** What a doc's change means for the runs that changed it before (`studioDocRunOps.ts`). */
const docRunWriteOf = (
  { runId = null }: StudioDocumentExecutionContext,
  { isRestore = false }: StudioDocChangeRequest,
  { changes, undone }: Extract<StudioDocChanged, { readonly ok: true }>,
): DocRunWrite => {
  if (isRestore) return { kind: "restored", runId };
  if (undone !== undefined) return { kind: "undone", ...undone };
  return changes === undefined || runId === null
    ? { kind: "kept" }
    : { kind: "changed", runId, changes, trace: docTraceOf(changes) };
};

/**
 * Lets Main answer the window between two steps on a doc. Each step still
 * holds it, near the size limit for a tenth of a second or more; without this
 * they would add up.
 */
const letMainAnswer = Effect.promise(() => setImmediate());

/** For `beforeCommit`: saves nothing once `isActive` says no. */
const refuseUnless = (isActive: () => boolean) => () =>
  isActive()
    ? Effect.void
    : Effect.fail(
        new StudioPromotionError({
          code: "io_error",
          message: "Studio session or scope is no longer active.",
        }),
      );

export const makeStudioDocumentOps = (deps: StudioDocumentOpsDeps): StudioDocumentOpsService => {
  const { store, directories, projection, isScopeActive, onStoreError, onVersionCommitted } = deps;
  const fileLock = deps.fileLock ?? makeLibraryFileLock();
  const registry = deps.registry ?? makeStudioDocumentHandlerRegistry();
  const boardAgents = makeStudioBoardAgents();
  const docAgents = makeStudioDocAgents();

  const isContextActive = (ctx: StudioDocumentExecutionContext): boolean => {
    if (ctx.isActive !== undefined && !ctx.isActive()) {
      return false;
    }
    if (isScopeActive !== undefined && !isScopeActive(ctx.scope)) {
      return false;
    }
    return true;
  };

  /**
   * The document as it will be saved: without the gone, unshown pictures its
   * base already declared, valid, and with every asset authorized.
   */
  const validateAndAuthorize = (
    scope: StudioScope,
    doc: StudioDocumentEnvelope,
    baseAssets: StudioDocumentEnvelope["assets"],
  ): Effect.Effect<
    | {
        readonly ok: true;
        readonly document: StudioDocumentEnvelope;
        readonly canonicalJson: string;
      }
    | StudioDocumentOpFailureWire
  > =>
    Effect.gen(function* () {
      const shownAssetIds = registry.get(doc.kind)?.shownAssetIds?.(doc);
      const document = yield* dropGoneUnshownAssets({
        store,
        directories,
        scope,
        doc,
        baseAssets,
        shownAssetIds,
      });
      const validated = validateDocumentStructureAndSerialize(document, registry);
      if (!validated.ok) {
        return validated;
      }
      const authorized = yield* authorizeDocumentAssets({
        store,
        directories,
        scope,
        doc: document,
        extraLibraryFileIds: validated.extraLibraryFileIds,
        shownAssetIds: shownAssetIds ?? new Set(),
        ...(onStoreError !== undefined ? { onStoreError } : {}),
      });
      if (!authorized.ok) {
        return authorized;
      }
      return { ok: true as const, document, canonicalJson: validated.canonicalJson };
    });

  /** The doc's live copy in `current/`, `null` when it is missing or does not read. */
  const liveCopyOf = (scope: StudioScope, fileId: string) =>
    Effect.gen(function* () {
      const resolved = yield* resolveContainedLibraryFile({
        store,
        directories,
        scope,
        fileId,
        ...(onStoreError !== undefined ? { onStoreError: (err) => onStoreError(scope, err) } : {}),
      });
      if (!resolved.ok) {
        return null;
      }
      const { absolutePath } = resolved.data;
      const hash = yield* Effect.tryPromise({
        try: () =>
          sha256FileNoFollowAsync(absolutePath, studioMaxFileBytes, {
            containmentRoot: directories.studioRoot,
          }),
        catch: () => null,
      }).pipe(Effect.orElseSucceed(() => null));
      return hash === null ? null : { absolutePath, hash };
    });

  const reconcileLiveExternalEditUnlocked = (
    ctx: StudioDocumentExecutionContext,
    fileId: string,
  ): Effect.Effect<
    | {
        readonly ok: true;
        readonly file: StudioLibraryFile;
        readonly version: StudioLibraryFileVersion;
      }
    | StudioDocumentOpFailureWire
  > =>
    Effect.gen(function* () {
      const { scope } = ctx;
      if (!isContextActive(ctx)) {
        return inactiveCtxError();
      }
      const fileLookup = yield* store.getLibraryFile(scope, fileId).pipe(
        Effect.map((file) => ({ ok: true as const, file })),
        Effect.catch((err) => {
          onStoreError?.(scope, err);
          return Effect.succeed({ ok: false as const });
        }),
      );
      if (!fileLookup.ok) {
        return failDocOp("storage_error", "Could not read Studio document metadata.");
      }
      const existingFile = fileLookup.file;
      if (existingFile === undefined || existingFile.deletedAt !== null) {
        return failDocOp("not_found", "Studio document was not found.");
      }

      const versionsLookup = yield* store.listLibraryFileVersions(scope, fileId).pipe(
        Effect.map((versions) => ({ ok: true as const, versions })),
        Effect.catch((err) => {
          onStoreError?.(scope, err);
          return Effect.succeed({ ok: false as const });
        }),
      );
      if (!versionsLookup.ok) {
        return failDocOp("storage_error", "Could not inspect document version history.");
      }
      const latest =
        (existingFile.latestVersionId !== null
          ? versionsLookup.versions.find((v) => v.versionId === existingFile.latestVersionId)
          : undefined) ?? versionsLookup.versions[0];
      if (latest === undefined) {
        return failDocOp("not_found", "Studio document has no committed version.");
      }

      const live = yield* liveCopyOf(scope, fileId);
      if (live === null || live.hash.sha256 === latest.sha256) {
        return { ok: true as const, file: existingFile, version: latest };
      }
      const liveHash = live.hash;
      if (!isContextActive(ctx)) {
        return inactiveCtxError();
      }

      // Live `current/` holds an unrecorded external edit (e.g., saved before the
      // filesystem watcher's debounce elapsed). Archive it immediately as the new
      // latest committed version so optimistic locking and export provenance stay exact.
      const promoted = yield* promoteFileVersionToLibrary({
        store,
        directories,
        scope,
        fileId,
        sourceAbsPath: live.absolutePath,
        sourceContainmentRoot: directories.studioRoot,
        sourceExpectedIdentity: { dev: liveHash.dev, ino: liveHash.ino },
        expectedSha256: liveHash.sha256,
        expectedSizeBytes: liveHash.sizeBytes,
        displayName: existingFile.displayName,
        relativePath: existingFile.relativePath,
        origin: existingFile.origin,
        mimeType: existingFile.mimeType,
        sourceChatId: existingFile.sourceChatId,
        runId: null,
        skipIfLatestMatches: false,
        publishCurrent: false,
        pruneMaxVersions: studioMaxLibraryVersions,
        checkpointSummary: "Edited in another app",
      }).pipe(
        Effect.tap((res) =>
          Effect.gen(function* () {
            yield* projection.emitScopePatches(scope, [
              { kind: "library_file_upserted", file: res.file },
            ]);
            onVersionCommitted?.(scope, res.file, res.version);
          }),
        ),
        Effect.map((res) => ({ ok: true as const, file: res.file, version: res.version })),
        Effect.catch((err) => {
          if (err["_tag"] !== "StudioPromotionError") {
            onStoreError?.(scope, err);
          }
          return Effect.succeed(
            failDocOp("storage_error", "Could not reconcile external Studio document edit."),
          );
        }),
      );
      return promoted;
    });

  const readDocumentUnlocked = (
    ctx: StudioDocumentExecutionContext,
    fileId: string,
    versionNumber?: number,
  ): Effect.Effect<StudioDocumentOpResult<StudioDocumentReadResult>> =>
    Effect.gen(function* () {
      const { scope } = ctx;
      if (!isContextActive(ctx)) {
        return inactiveCtxError();
      }
      let targetVersionNumber = versionNumber;
      if (targetVersionNumber === undefined) {
        const reconciled = yield* reconcileLiveExternalEditUnlocked(ctx, fileId);
        if (!reconciled.ok) {
          return reconciled;
        }
        // Read the reconciled immutable snapshot so decoded content and returned
        // `(versionId, versionNumber, sha256)` provenance are cryptographically bound.
        targetVersionNumber = reconciled.version.versionNumber;
      }

      const resolved = yield* resolveContainedLibraryFile({
        store,
        directories,
        scope,
        fileId,
        versionNumber: targetVersionNumber,
        ...(onStoreError !== undefined ? { onStoreError: (err) => onStoreError(scope, err) } : {}),
      });
      if (!resolved.ok) {
        return failDocOp(
          resolved.error === "not_found"
            ? "not_found"
            : resolved.error === "invalid_request"
              ? "invalid_payload"
              : "storage_error",
          resolved.message,
        );
      }

      let version = resolved.data.version;
      if (version === null) {
        const versions = yield* store.listLibraryFileVersions(scope, fileId).pipe(
          Effect.catch((err) => {
            onStoreError?.(scope, err);
            return Effect.succeed(null);
          }),
        );
        if (versions === null) {
          return failDocOp("storage_error", "Could not read Studio document versions.");
        }
        version = versions[0] ?? null;
      }
      if (version === null) {
        return failDocOp("not_found", "Studio document has no committed version.");
      }

      const rawRead = yield* Effect.promise(() =>
        readContainedUtf8Async(
          resolved.data.absolutePath,
          directories.studioRoot,
          studioMaxDocumentBytes,
        ),
      );
      if (!rawRead.ok) {
        return failDocOp(
          rawRead.error,
          rawRead.error === "limit_exceeded"
            ? "Studio document exceeds maximum allowed size."
            : "Could not read Studio document bytes from library.",
        );
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawRead.text);
      } catch {
        return failDocOp("invalid_payload", "Stored Studio file is not valid JSON.");
      }

      const decoded = decodeEnvelope(parsedJson);
      if (Option.isNone(decoded)) {
        return failDocOp("invalid_payload", "Stored Studio file is not a valid Studio document.");
      }

      return {
        ok: true as const,
        data: { file: resolved.data.file, version, document: decoded.value },
      };
    });

  interface CommitDocumentArgs {
    readonly scope: StudioScope;
    readonly fileId: string;
    readonly document: StudioDocumentEnvelope;
    readonly canonicalJson: string;
    readonly displayName: string;
    readonly relativePath: string;
    readonly sourceChatId: string | null;
    readonly sourceChatTitle?: string | null;
    readonly projectId?: string | null;
    readonly runId: string | null;
    /** The chat whose run made this version: its page hears of the file too. */
    readonly chatId?: string | null;
    /** The name to show from this version on, when the document's title changed. */
    readonly nextDisplayName?: string;
    readonly expectedLiveSha256?: string;
    readonly checkpointSummary: string;
    readonly boardRuns?: ReadonlyArray<BoardRunWrite>;
    readonly docRun?: DocRunWrite;
    /** Of an agent's change: asked last, just before it is saved, as its run may have died since. */
    readonly isStillWanted?: () => boolean;
    /** In the file's history this takes the place of the newest point, if the same run left that alike. */
    readonly onePointPerRun?: boolean;
    /** Called once SQLite holds the version, before its file is in place. */
    readonly onCommitted?: () => void;
  }
  type CommittedDocument = StudioDocumentOpResult<{
    readonly file: StudioLibraryFile;
    readonly version: StudioLibraryFileVersion;
  }>;

  const commitDocumentUnlocked = (args: CommitDocumentArgs): Effect.Effect<CommittedDocument> =>
    Effect.gen(function* () {
      const stagingDir = yield* directories
        .ensurePreviewsDir(args.scope)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (stagingDir === null) {
        return failDocOp(
          "storage_error",
          "Could not prepare staging directory for Studio document.",
        );
      }

      const staged = yield* Effect.tryPromise({
        try: () =>
          stageCanonicalDocumentAsync({
            stagingDir,
            studioRoot: directories.studioRoot,
            canonicalJson: args.canonicalJson,
          }),
        catch: () => null,
      }).pipe(Effect.orElseSucceed(() => null));
      if (staged === null) {
        return failDocOp("storage_error", "Could not stage Studio document for atomic commit.");
      }

      return yield* promoteFileVersionToLibrary({
        store,
        directories,
        scope: args.scope,
        fileId: args.fileId,
        sourceAbsPath: staged.tmpAbs,
        sourceContainmentRoot: directories.studioRoot,
        expectedSha256: staged.sha256,
        expectedSizeBytes: staged.sizeBytes,
        displayName: args.displayName,
        ...(args.nextDisplayName !== undefined ? { nextDisplayName: args.nextDisplayName } : {}),
        relativePath: args.relativePath,
        origin: "generated",
        mimeType: defaultMimeTypeForDocumentKind(args.document.kind),
        sourceChatId: args.sourceChatId,
        ...(args.sourceChatTitle !== undefined ? { sourceChatTitle: args.sourceChatTitle } : {}),
        ...(args.projectId !== undefined ? { projectId: args.projectId } : {}),
        runId: args.runId,
        skipIfLatestMatches: false,
        pruneMaxVersions: studioMaxLibraryVersions,
        checkpointSummary: args.checkpointSummary,
        ...(args.onePointPerRun === true ? { onePointPerRun: true } : {}),
        ...(args.onCommitted !== undefined ? { onCommitted: args.onCommitted } : {}),
        rejectDeleted: true,
        ...(args.boardRuns !== undefined ? { boardRuns: args.boardRuns } : {}),
        ...(args.docRun !== undefined ? { docRun: args.docRun } : {}),
        ...(args.isStillWanted !== undefined
          ? { beforeCommit: refuseUnless(args.isStillWanted) }
          : {}),
        ...(args.expectedLiveSha256 !== undefined
          ? { expectedLiveSha256: args.expectedLiveSha256 }
          : {}),
      }).pipe(
        Effect.tap((promoted) =>
          Effect.gen(function* () {
            const patches = [
              { kind: "library_file_upserted" as const, file: promoted.file, runId: args.runId },
            ];
            yield* projection.emitScopePatches(args.scope, patches);
            if (args.chatId !== undefined && args.chatId !== null) {
              yield* projection.emitChatPatchesOrInvalidate(args.scope, args.chatId, patches);
            }
            onVersionCommitted?.(args.scope, promoted.file, promoted.version);
          }),
        ),
        Effect.map((promoted) => ({
          ok: true as const,
          data: { file: promoted.file, version: promoted.version },
        })),
        Effect.catch((err) =>
          Effect.gen(function* () {
            if (err["_tag"] === "StudioPromotionError" && err.code === "version_conflict") {
              const latestVersions = yield* store
                .listLibraryFileVersions(args.scope, args.fileId)
                .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<StudioLibraryFileVersion>));
              const latestAfter = latestVersions[0];
              if (latestAfter !== undefined) {
                const latestFile = yield* store
                  .getLibraryFile(args.scope, args.fileId)
                  .pipe(Effect.orElseSucceed(() => undefined));
                if (latestFile !== undefined) {
                  yield* projection.emitScopePatches(args.scope, [
                    { kind: "library_file_upserted", file: latestFile },
                  ]);
                  onVersionCommitted?.(args.scope, latestFile, latestAfter);
                }
                return failDocOp(
                  "version_conflict",
                  `Document changed externally to version v${latestAfter.versionNumber}; reload before patching.`,
                  { versionId: latestAfter.versionId, versionNumber: latestAfter.versionNumber },
                );
              }
              return failDocOp(
                "version_conflict",
                "Document changed externally before commit; reload before patching.",
              );
            }
            if (err["_tag"] === "StudioNotFoundError") {
              return failDocOp("not_found", "Document was deleted before it could be saved.");
            }
            if (err["_tag"] !== "StudioPromotionError") {
              onStoreError?.(args.scope, err);
            }
            return failDocOp(
              "storage_error",
              "Could not commit Studio document version to library.",
            );
          }),
        ),
        Effect.ensuring(
          Effect.promise(() => rm(staged.tmpAbs, { force: true }).catch(() => undefined)),
        ),
      );
    });

  /** What each run that is not settled changed on a whiteboard; `null` when that does not read. */
  const boardRunRecords = (scope: StudioScope, fileId: string) =>
    store.listBoardRunRecords(scope, fileId).pipe(
      Effect.catch((error) => {
        onStoreError?.(scope, error);
        return Effect.succeed(null);
      }),
    );

  /**
   * Commits a change of the whiteboard `base` with what the runs at work on
   * it have to know of it: the run whose change it is, and all others whose
   * changes it makes someone else's. `by` is that run, `null` for the person,
   * or the run it takes back.
   */
  const commitBoard = (
    args: CommitDocumentArgs,
    base: StudioDocumentEnvelope,
    by: string | null | { readonly takenBack: string },
  ): Effect.Effect<CommittedDocument> =>
    Effect.gen(function* () {
      const { scope, fileId, document } = args;
      const ownId = typeof by === "string" ? by : null;
      const takenBackId = typeof by === "object" ? (by?.takenBack ?? null) : null;
      const records = yield* boardRunRecords(scope, fileId);
      if (records === null && by !== null) {
        return failDocOp(
          "storage_error",
          "Could not note what changes on the whiteboard, so nothing was changed. Try again.",
        );
      }
      if (ownId === null && (records ?? []).length === 0) {
        return yield* commitDocumentUnlocked(args);
      }
      const known = new Map((records ?? []).map((record) => [record.runId, record]));
      const changes = studioBoardRunChangesBetween(boardStateOf(base), boardStateOf(document));
      const all =
        ownId === null
          ? emptyStudioBoardRunChanges
          : mergeStudioBoardRunChanges(
              known.get(ownId)?.changes ?? emptyStudioBoardRunChanges,
              changes,
            );
      const boardRuns = [...known.values()].flatMap((record): ReadonlyArray<BoardRunWrite> => {
        const { runId } = record;
        if (runId === takenBackId) return [{ kind: "settled", runId }];
        if (runId === ownId || record.changes === null) return [];
        const theirs = by === null ? null : all;
        const beside = studioBoardRunChangesBeside(record.changes, changes, theirs);
        return [{ kind: "beside", runId, changes: beside }];
      });
      if (ownId !== null) {
        const shownIds = outlinedBoardItems(document, changes);
        boardRuns.push({ kind: "own", runId: ownId, changes: all, shownIds });
      }
      return yield* commitDocumentUnlocked({ ...args, boardRuns });
    });

  const createDocument: StudioDocumentOpsService["createDocument"] = (ctx, rawRequest, newFile) =>
    Effect.gen(function* () {
      const parsed = decodeCreateRequest(rawRequest);
      if (Option.isNone(parsed)) {
        return classifyRawDocumentValidationFailure(rawRequest);
      }
      const req = parsed.value;
      const isBoardByAgent = isAgentBoard(ctx, req.kind);
      const isDocByAgent = isAgentDoc(ctx, req.kind);
      if ((isBoardByAgent || isDocByAgent) && carriesDocumentFile(req)) {
        return failDocOp(
          "invalid_payload",
          `Create a ${req.kind} with initialBody: ${isDocByAgent ? '{ markdown: "..." }' : "{ boardOps: [...] }"}, or leave it out for an empty one.`,
        );
      }
      // The same call sent again finds the doc the first one made.
      const fileId =
        isDocByAgent && typeof ctx.runId === "string"
          ? uuidOfCall(callKeyOf(ctx.runId, "create", req))
          : (newFile?.fileId ?? randomUUID());

      let sourceChatId = ctx.chatId ?? null;
      let sourceChatTitle: string | null = null;
      if (sourceChatId === null && req.chatId !== undefined) {
        if (!isSafeIdSegment(req.chatId)) {
          return failDocOp("invalid_payload", "Invalid chat identifier.");
        }
        const chatLookup = yield* store.getChat(ctx.scope, req.chatId).pipe(
          Effect.map((chat) => ({ ok: true as const, chat })),
          Effect.catch((err) => {
            onStoreError?.(ctx.scope, err);
            return Effect.succeed({ ok: false as const });
          }),
        );
        if (!chatLookup.ok) {
          return failDocOp("storage_error", "Could not verify chat ownership.");
        }
        if (chatLookup.chat === undefined || chatLookup.chat.deletedAt !== null) {
          return failDocOp("not_found", "The thread this names was not found.");
        }
        sourceChatId = chatLookup.chat.chatId;
        sourceChatTitle = chatLookup.chat.title;
      } else if (sourceChatId !== null) {
        const chatLookup = yield* store
          .getChat(ctx.scope, sourceChatId)
          .pipe(Effect.orElseSucceed(() => undefined));
        sourceChatTitle = chatLookup?.title ?? null;
      }

      const relPath = req.relativePath ?? defaultRelativePathForDocument(req.kind, req.title);
      if (!isSafeDocumentRelativePath(relPath)) {
        return failDocOp("invalid_payload", "Invalid relative document path.");
      }
      // A file is read as the kind its extension names (`.doc.json`), so a
      // document never takes another kind's.
      const lowerRelPath = relPath.toLowerCase();
      if (
        studioDocumentKinds.some(
          (kind) =>
            kind !== req.kind && lowerRelPath.endsWith(defaultExtensionForDocumentKind(kind)),
        )
      ) {
        return failDocOp("invalid_payload", "The path names another kind of Studio document.");
      }
      // Found again by this suffix alone, to open as what it is and to note what an agent changes.
      if (
        (req.kind === "whiteboard" && !isStudioBoardPath(relPath)) ||
        (isDocByAgent && !isStudioDocPath(relPath))
      ) {
        return failDocOp(
          "invalid_payload",
          `A ${req.kind}'s path ends in ${defaultExtensionForDocumentKind(req.kind)}.`,
        );
      }

      const initialDoc = req.initialDocument;
      if (initialDoc !== undefined && initialDoc.kind !== req.kind) {
        return failDocOp(
          "invalid_payload",
          `initialDocument kind "${initialDoc.kind}" does not match requested kind "${req.kind}".`,
        );
      }

      let document: StudioDocumentEnvelope = {
        schemaVersion: studioDocumentSchemaVersion,
        kind: req.kind,
        docId: initialDoc?.docId ?? fileId,
        title: req.title,
        elements: initialDoc?.elements ?? [],
        assets: req.initialAssets ?? initialDoc?.assets ?? [],
        charts: initialDoc?.charts ?? [],
        metadata: initialDoc?.metadata ?? {},
        ...(req.initialBody !== undefined
          ? { body: req.initialBody }
          : initialDoc?.body !== undefined
            ? { body: initialDoc.body }
            : {}),
      };

      let boardIds: Readonly<Record<string, string>> = {};
      if (isBoardByAgent) {
        const made = boardAgents.create(document);
        if (!made.ok) {
          return made;
        }
        document = made.document;
        boardIds = made.ids;
      }
      const madeDoc = isDocByAgent ? docAgents.create(document) : null;
      if (madeDoc !== null) {
        if (!madeDoc.ok) {
          return madeDoc;
        }
        ({ document } = madeDoc);
        yield* letMainAnswer;
      }

      const kindHandler = registry.get(document.kind);
      if (kindHandler?.prepareEnvelope !== undefined) {
        const prepared = yield* kindHandler.prepareEnvelope({
          scope: ctx.scope,
          document,
          store,
          directories,
        });
        if (!prepared.ok) {
          return prepared;
        }
        document = prepared.document;
      }

      if (madeDoc !== null) {
        yield* letMainAnswer;
      }
      // A new document has no base, so it drops no declaration.
      const checked = yield* validateAndAuthorize(ctx.scope, document, []);
      if (!checked.ok) {
        return checked;
      }
      document = checked.document;

      const displayName = sanitizeAttachmentName(path.posix.basename(relPath));
      // A doc goes by its title from the start, as it does once the title is edited.
      const titledName =
        req.kind === "doc" ? studioDocumentDisplayNameFor(document.title, "doc") : undefined;
      return yield* fileLock(
        ctx.scope,
        fileId,
        Effect.gen(function* () {
          if (!isContextActive(ctx)) {
            return failDocOp("storage_error", "Studio session or scope is no longer active.");
          }
          if (isDocByAgent) {
            const before = yield* readLibraryFile(ctx.scope, fileId);
            if (!before.ok) {
              return before;
            }
            if (before.file?.deletedAt === null) {
              return yield* docMadeBefore(ctx, fileId);
            }
            if (before.file !== undefined) {
              return failDocOp(
                "not_found",
                "This same call made a doc before, and it was deleted since, so nothing was made. If a new one is wanted, change the title or the text and call again.",
              );
            }
          }
          const commitArgs = {
            scope: ctx.scope,
            fileId,
            document,
            canonicalJson: checked.canonicalJson,
            displayName,
            ...(titledName !== undefined ? { nextDisplayName: titledName } : {}),
            relativePath: relPath,
            sourceChatId,
            sourceChatTitle,
            ...(newFile?.projectId !== undefined ? { projectId: newFile.projectId } : {}),
            runId: ctx.runId ?? null,
            chatId: ctx.chatId ?? null,
            checkpointSummary: ctx.caller === "agent" ? "Created by the agent" : "Created",
            ...(ctx.caller === "agent" ? { isStillWanted: () => isContextActive(ctx) } : {}),
          };
          const empty = { ...document, body: emptyStudioBoardBody };
          const committed = yield* isBoardByAgent
            ? commitBoard(commitArgs, empty, ctx.runId ?? null)
            : commitDocumentUnlocked(commitArgs);
          if (committed.ok && isBoardByAgent) {
            const changes = studioBoardRunChangesBetween(
              boardStateOf(empty),
              boardStateOf(document),
            );
            const { file, version } = committed.data;
            return {
              ok: true as const,
              data: {
                file,
                version,
                document: boardAgents.saved(ctx, fileId, document, changes, boardIds, null),
              },
            };
          }
          if (committed.ok && madeDoc !== null) {
            const { file, version } = committed.data;
            if (isContextActive(ctx)) {
              docAgents.wrote(ctx, fileId, madeDoc.work, document.title);
            }
            const told = docAgents.tell(document, madeDoc.work);
            return { ok: true as const, data: { file, version, document: told } };
          }
          const diagnostics = kindHandler?.computeDiagnostics?.(document);
          return committed.ok
            ? {
                ok: true as const,
                data: {
                  file: committed.data.file,
                  version: committed.data.version,
                  document,
                  ...(diagnostics !== undefined ? { diagnostics } : {}),
                },
              }
            : committed;
        }),
      );
    });

  const resolveTargetFileId = (ctx: StudioDocumentExecutionContext, rawRef: string) =>
    resolveScopedDocumentFileId({
      store,
      scope: ctx.scope,
      ...(ctx.chatId !== undefined ? { chatId: ctx.chatId } : {}),
      rawRef,
      ...(onStoreError !== undefined ? { onStoreError } : {}),
    });

  /** The row of a library file, a deleted one too, told apart from a library that could not be read. */
  const readLibraryFile = (scope: StudioScope, fileId: string) =>
    store.getLibraryFile(scope, fileId, { includeDeleted: true }).pipe(
      Effect.map((file) => ({ ok: true as const, file })),
      Effect.catch((err) => {
        onStoreError?.(scope, err);
        return Effect.succeed(
          failDocOp(
            "storage_error",
            "Could not read the library, so nothing was changed. Try again.",
          ),
        );
      }),
    );

  const readDocument: StudioDocumentOpsService["readDocument"] = (ctx, rawRequest) =>
    Effect.gen(function* () {
      const parsed = decodeReadRequest(rawRequest);
      if (Option.isNone(parsed)) {
        return failDocOp("invalid_payload", "Invalid document read request.");
      }
      const req = parsed.value;
      if (!isContextActive(ctx)) {
        return failDocOp("storage_error", "Studio session or scope is no longer active.");
      }
      const resolvedRef = yield* resolveTargetFileId(ctx, req.fileId);
      if (!resolvedRef.ok) {
        return resolvedRef;
      }
      return yield* fileLock(
        ctx.scope,
        resolvedRef.fileId,
        readDocumentUnlocked(ctx, resolvedRef.fileId, req.versionNumber).pipe(
          Effect.map((loaded) => {
            if (!loaded.ok) {
              return loaded;
            }
            const { file, version, document } = loaded.data;
            const isDoc = isAgentDoc(ctx, document.kind);
            if (!isDoc && !isAgentBoard(ctx, document.kind)) {
              return loaded;
            }
            // The next run of this chat never saw an answer that came too late for this one.
            if (!isContextActive(ctx)) {
              return inactiveCtxError();
            }
            const isLatest = file.latestVersionId === version.versionId;
            const read = isDoc
              ? docAgents.read(ctx, file.fileId, document, req, isLatest)
              : boardAgents.read(ctx, file.fileId, document, {
                  isLatest,
                  ...(req.page !== undefined ? { page: req.page } : {}),
                  ...(req.itemIds !== undefined ? { itemIds: req.itemIds } : {}),
                });
            return read.ok
              ? { ok: true as const, data: { ...loaded.data, document: read.document } }
              : read;
          }),
        ),
      );
    });

  /** What an agent hears when the doc its create makes is there already, as an answer that never arrived made it. */
  const docMadeBefore = (
    ctx: StudioDocumentExecutionContext,
    fileId: string,
  ): Effect.Effect<StudioDocumentOpResult<StudioDocumentCreateResult>> =>
    readDocumentUnlocked(ctx, fileId).pipe(
      Effect.map((loaded) => {
        if (!loaded.ok) {
          return loaded;
        }
        const { file, version, document } = loaded.data;
        // Shown, not read: a call decided before this answer could rewrite what is in it.
        const read = docAgents.read(ctx, fileId, document, {}, false);
        if (!read.ok) {
          return read;
        }
        const notes = [
          "This same call made this doc before, so no other was made. For another one, change its title or text.",
        ];
        const body = { ...read.document.body, notes };
        return {
          ok: true as const,
          data: { file, version, document: { ...read.document, body } },
        };
      }),
    );

  /**
   * Changes the doc as it was just read, under the file's lock; `null` when
   * another app wrote its file since. (`version_conflict` is `change`'s own refusal.)
   */
  const changeReadDoc = (
    ctx: StudioDocumentExecutionContext,
    { document: base, file, version: latest }: StudioDocumentReadResult,
    request: StudioDocChangeRequest,
  ): Effect.Effect<StudioDocumentOpResult<StudioDocumentPatchResult> | null> =>
    Effect.gen(function* () {
      const { scope } = ctx;
      const { fileId } = file;
      const body = extractStudioDocBodyFromEnvelope(base);
      if (body === null) {
        return failDocOp("invalid_payload", "Only a Zeke doc's edits can be merged in.");
      }
      const update = new Uint8Array(Buffer.from(body.snapshot, "base64"));
      const changed = request.change({ document: base, update });
      if (!changed.ok) {
        return changed;
      }
      yield* letMainAnswer;
      const merged = mergePrivateDocUpdate(update, changed.update);
      if (merged === null) {
        return failDocOp("invalid_payload", "The doc's state could not be read.");
      }
      const { title = base.title, assets = base.assets } = changed;
      if (
        merged === update &&
        title === base.title &&
        canonicalJsonStringify(assets) === canonicalJsonStringify(base.assets) &&
        // What was read is the saved version: a live copy that is gone is written again.
        (yield* liveCopyOf(scope, fileId))?.hash.sha256 === latest.sha256
      ) {
        // A save that arrives twice, or after one that held it all, makes no version.
        return {
          ok: true as const,
          data: {
            file,
            version: latest,
            document: base,
            previousVersionNumber: latest.versionNumber,
          },
        };
      }
      const next: StudioDocumentEnvelope = {
        ...base,
        title,
        assets,
        body: {
          snapshot: Buffer.from(merged).toString("base64"),
          formatVersion: newestDocFormatVersionOf("doc"),
        },
      };
      yield* letMainAnswer;
      const prepared = yield* (
        registry.get("doc")?.prepareEnvelope?.({ scope, document: next, store, directories }) ??
        Effect.succeed({ ok: true as const, document: next })
      );
      if (!prepared.ok) {
        return prepared;
      }
      yield* letMainAnswer;
      const checked = yield* validateAndAuthorize(scope, prepared.document, base.assets);
      if (!checked.ok) {
        return checked;
      }
      if (!isContextActive(ctx)) {
        return inactiveCtxError();
      }
      const nextDisplayName =
        title === base.title ? undefined : studioDocumentDisplayNameFor(title, base.kind);
      const committed = yield* commitDocumentUnlocked({
        scope,
        fileId,
        document: checked.document,
        canonicalJson: checked.canonicalJson,
        displayName: file.displayName,
        ...(nextDisplayName !== undefined ? { nextDisplayName } : {}),
        relativePath: file.relativePath,
        sourceChatId: file.sourceChatId,
        runId: ctx.runId ?? null,
        chatId: ctx.chatId ?? null,
        expectedLiveSha256: latest.sha256,
        checkpointSummary: request.checkpointSummary,
        docRun: docRunWriteOf(ctx, request, changed),
        ...(ctx.caller === "agent"
          ? {
              isStillWanted: () => isContextActive(ctx),
              // A restore, and what it gave way to, is there to go back to.
              onePointPerRun: request.isRestore !== true,
            }
          : {}),
        ...(request.onSaved !== undefined ? { onCommitted: request.onSaved } : {}),
      });
      if (!committed.ok) {
        return committed.error === "version_conflict" ? null : committed;
      }
      return {
        ok: true as const,
        data: {
          ...committed.data,
          document: checked.document,
          previousVersionNumber: latest.versionNumber,
        },
      };
    });

  /** `changeDoc` under the file's lock. */
  const changeDocUnlocked = (
    ctx: StudioDocumentExecutionContext,
    fileId: string,
    request: StudioDocChangeRequest,
    attemptsLeft = docChangeAttempts,
  ): Effect.Effect<StudioDocumentOpResult<StudioDocumentPatchResult>> =>
    Effect.gen(function* () {
      const loaded = yield* readDocumentUnlocked(ctx, fileId);
      if (!loaded.ok) {
        return loaded;
      }
      const saved = yield* changeReadDoc(ctx, loaded.data, request);
      if (saved !== null) {
        return saved;
      }
      // Another app wrote the file meanwhile: the change goes on top of that.
      return attemptsLeft > 1
        ? yield* changeDocUnlocked(ctx, fileId, request, attemptsLeft - 1)
        : docFileChanged;
    });

  const changeDoc: StudioDocumentOpsService["changeDoc"] = (ctx, request) =>
    Effect.gen(function* () {
      if (!isContextActive(ctx)) {
        return inactiveCtxError();
      }
      const resolved = yield* resolveTargetFileId(ctx, request.fileId);
      if (!resolved.ok) {
        return resolved;
      }
      const { fileId } = resolved;
      return yield* fileLock(ctx.scope, fileId, changeDocUnlocked(ctx, fileId, request));
    });

  /**
   * The private doc an agent's patch names, whose operations the doc's own code
   * checks (`studioDocAgents.ts`), or why it names no file; `null` for a file of
   * any other kind.
   */
  const docNamedByAgent = (ctx: StudioDocumentExecutionContext, rawRequest: unknown) =>
    Effect.gen(function* () {
      if (
        ctx.caller !== "agent" ||
        !isPlainRecord(rawRequest) ||
        typeof rawRequest.fileId !== "string"
      ) {
        return null;
      }
      const resolved = yield* resolveTargetFileId(ctx, rawRequest.fileId);
      if (!resolved.ok) {
        return resolved;
      }
      const found = yield* readLibraryFile(ctx.scope, resolved.fileId);
      if (!found.ok) {
        return found;
      }
      const { file } = found;
      return file !== undefined && isStudioDocPath(file.relativePath)
        ? { ok: true as const, fileId: file.fileId, ops: rawRequest.ops ?? null }
        : null;
    });

  /** An agent's block operations on a doc, saved like any other change of it. */
  const patchDocForAgent = (
    ctx: StudioDocumentExecutionContext,
    call: { readonly fileId: string; readonly ops: unknown },
  ): Effect.Effect<StudioDocumentOpResult<StudioDocumentPatchResult>> =>
    fileLock(
      ctx.scope,
      call.fileId,
      Effect.gen(function* () {
        const { fileId, ops } = call;
        const isRunActive = () => isContextActive(ctx);
        const sent =
          typeof ctx.runId === "string"
            ? { runId: ctx.runId, key: callKeyOf(ctx.runId, "patch", call), isRunActive }
            : null;
        const seen = ctx.seenDocs ?? docAgents.seenNow();
        // The last is the one that was saved: it is made again when the file changed meanwhile.
        const edits: Array<StudioDocAgentEdit> = [];
        const request: StudioDocChangeRequest = {
          fileId,
          checkpointSummary: "Changed by the agent",
          change: (now) => {
            const edit = docAgents.edit(ctx, fileId, now, { call: sent, ops, seen });
            edits.push(edit);
            return edit;
          },
          // Not after the answer: saving may still fail once a version holds the change.
          onSaved: () => {
            const edit = edits.at(-1);
            if (sent !== null && edit?.ok === true && !("again" in edit)) {
              docAgents.remember(sent, edit.work, edit.changes);
            }
          },
        };
        const saved = yield* changeDocUnlocked(ctx, fileId, request);
        const edit = edits.at(-1);
        if (!saved.ok || edit?.ok !== true) {
          return saved;
        }
        const answer = (work: Pick<StudioDocAgentWork, "written" | "notes">) => ({
          ok: true as const,
          data: { ...saved.data, document: docAgents.tell(saved.data.document, work) },
        });
        if ("again" in edit) {
          return answer(edit.again);
        }
        const { work, changes } = edit;
        if (saved.data.version.versionNumber === saved.data.previousVersionNumber) {
          return answer(docAgents.unchanged(work));
        }
        if (isRunActive()) {
          docAgents.wrote(ctx, fileId, work, changes.title?.after ?? null);
        }
        return answer(work);
      }),
    );

  const patchDocument: StudioDocumentOpsService["patchDocument"] = (ctx, rawRequest) =>
    Effect.gen(function* () {
      const agentsDoc = yield* docNamedByAgent(ctx, rawRequest);
      if (agentsDoc !== null) {
        if (!agentsDoc.ok) {
          return agentsDoc;
        }
        const { fileId, ops } = agentsDoc;
        return yield* patchDocForAgent(ctx, { fileId, ops });
      }
      const parsed = decodePatchRequest(rawRequest);
      if (Option.isNone(parsed)) {
        return classifyRawDocumentValidationFailure(rawRequest);
      }
      const req = parsed.value;
      if (req.ops.some((op) => op.op === "merge_body")) {
        return ctx.caller === "agent"
          ? failDocOp("invalid_payload", "Only a doc's own editor sends merge_body.")
          : yield* changeDoc(ctx, {
              fileId: req.fileId,
              checkpointSummary: `Edited in ${documentAppName.doc}`,
              change: docEditsSaved(req.ops),
            });
      }
      if (req.expectedBaseVersionId === undefined && req.expectedBaseVersionNumber === undefined) {
        return failDocOp(
          "invalid_payload",
          "Patch requires expectedBaseVersionId or expectedBaseVersionNumber.",
        );
      }
      if (req.ops.length === 0) {
        return failDocOp("invalid_payload", "Patch requires at least one operation.");
      }
      if (req.ops.length > studioMaxDocumentPatchOps) {
        return failDocOp(
          "limit_exceeded",
          `Patch exceeds maximum of ${studioMaxDocumentPatchOps} operations.`,
        );
      }
      if (!isContextActive(ctx)) {
        return failDocOp("storage_error", "Studio session or scope is no longer active.");
      }
      const resolvedRef = yield* resolveTargetFileId(ctx, req.fileId);
      if (!resolvedRef.ok) {
        return resolvedRef;
      }
      const targetFileId = resolvedRef.fileId;

      return yield* fileLock(
        ctx.scope,
        targetFileId,
        Effect.gen(function* () {
          const reconciled = yield* reconcileLiveExternalEditUnlocked(ctx, targetFileId);
          if (!reconciled.ok) {
            return reconciled;
          }
          const existingFile = reconciled.file;
          const latest = reconciled.version;

          const idMismatch =
            req.expectedBaseVersionId !== undefined &&
            req.expectedBaseVersionId !== latest.versionId;
          const numberMismatch =
            req.expectedBaseVersionNumber !== undefined &&
            req.expectedBaseVersionNumber !== latest.versionNumber;
          const isCurrent = !idMismatch && !numberMismatch;
          const moved = failDocOp(
            "version_conflict",
            `Document has moved to version v${latest.versionNumber}; reload before patching.`,
            { versionId: latest.versionId, versionNumber: latest.versionNumber },
          );
          if (!isCurrent && ctx.caller !== "agent") {
            return moved;
          }

          const currentRead = yield* readDocumentUnlocked(ctx, targetFileId, latest.versionNumber);
          if (!currentRead.ok) {
            return currentRead;
          }
          // An agent's operations on a whiteboard go by its items, not by its revision.
          if (!isCurrent && !isAgentBoard(ctx, currentRead.data.document.kind)) {
            return moved;
          }
          if (isAgentDoc(ctx, currentRead.data.document.kind)) {
            return failDocOp(
              "unsupported_format",
              "This file holds a doc but is not kept as one (.doc.json), so it can only be read.",
            );
          }

          const base = currentRead.data.document;
          const editedBoard = isAgentBoard(ctx, base.kind)
            ? boardAgents.edit(ctx, targetFileId, base, req.ops, {
                isCurrent,
                versionId: latest.versionId,
                versionNumber: latest.versionNumber,
              })
            : null;
          const applied = editedBoard ?? applyDocumentPatchOps(base, req.ops);
          if (!applied.ok) {
            return applied;
          }

          let nextDocument = applied.document;
          const kindHandler = registry.get(nextDocument.kind);
          if (kindHandler?.applyKindPatch !== undefined) {
            const transformed = yield* kindHandler.applyKindPatch({
              scope: ctx.scope,
              base: currentRead.data.document,
              next: nextDocument,
              ops: req.ops,
              store,
              directories,
            });
            if (!transformed.ok) {
              return transformed;
            }
            nextDocument = transformed.document;
          }

          const checked = yield* validateAndAuthorize(
            ctx.scope,
            nextDocument,
            currentRead.data.document.assets,
          );
          if (!checked.ok) {
            return checked;
          }
          nextDocument = checked.document;

          if (!isContextActive(ctx)) {
            return failDocOp("storage_error", "Studio session or scope is no longer active.");
          }

          // A new title is the name the library shows from now on (All files,
          // previews, search); the file keeps its path and kind suffix.
          const nextDisplayName =
            nextDocument.title !== currentRead.data.document.title
              ? studioDocumentDisplayNameFor(nextDocument.title, nextDocument.kind)
              : undefined;

          const document = nextDocument;
          const commitArgs = {
            scope: ctx.scope,
            fileId: targetFileId,
            document,
            canonicalJson: checked.canonicalJson,
            displayName: existingFile.displayName,
            ...(nextDisplayName !== undefined ? { nextDisplayName } : {}),
            relativePath: existingFile.relativePath,
            sourceChatId: existingFile.sourceChatId,
            runId: ctx.runId ?? null,
            chatId: ctx.chatId ?? null,
            expectedLiveSha256: latest.sha256,
            checkpointSummary:
              ctx.caller === "agent"
                ? "Changed by the agent"
                : `Edited in ${documentAppName[nextDocument.kind]}`,
            ...(ctx.caller === "agent" ? { isStillWanted: () => isContextActive(ctx) } : {}),
          };
          const isAgents = isAgentBoard(ctx, document.kind);
          const committed = yield* document.kind === "whiteboard"
            ? commitBoard(commitArgs, base, isAgents ? (ctx.runId ?? null) : null)
            : commitDocumentUnlocked(commitArgs);
          if (!committed.ok) {
            return committed;
          }
          if (isAgents) {
            return {
              ok: true as const,
              data: {
                file: committed.data.file,
                version: committed.data.version,
                document: boardAgents.saved(
                  ctx,
                  targetFileId,
                  nextDocument,
                  studioBoardRunChangesBetween(boardStateOf(base), boardStateOf(nextDocument)),
                  editedBoard?.ok === true ? editedBoard.ids : {},
                  base,
                ),
                previousVersionNumber: latest.versionNumber,
              },
            };
          }
          const diagnostics = kindHandler?.computeDiagnostics?.(nextDocument);
          return {
            ok: true as const,
            data: {
              file: committed.data.file,
              version: committed.data.version,
              document: nextDocument,
              previousVersionNumber: latest.versionNumber,
              ...(diagnostics !== undefined ? { diagnostics } : {}),
            },
          };
        }),
      );
    });

  const previewDocument: StudioDocumentOpsService["previewDocument"] = (ctx, rawRequest) =>
    Effect.gen(function* () {
      const parsed = decodePreviewRequest(rawRequest);
      if (Option.isNone(parsed)) {
        return failDocOp("invalid_payload", "Invalid document preview request.");
      }
      const req = parsed.value;
      if (!isContextActive(ctx)) {
        return failDocOp("storage_error", "Studio session or scope is no longer active.");
      }
      const resolvedRef = yield* resolveTargetFileId(ctx, req.fileId);
      if (!resolvedRef.ok) {
        return resolvedRef;
      }
      const targetFileId = resolvedRef.fileId;

      const prepared = yield* fileLock(
        ctx.scope,
        targetFileId,
        Effect.gen(function* () {
          const loaded = yield* readDocumentUnlocked(ctx, targetFileId, req.versionNumber);
          if (!loaded.ok) {
            return loaded;
          }
          const { file, version, document } = loaded.data;
          const handler = registry.get(document.kind);
          if (handler?.preparePreview === undefined) {
            return failDocOp(
              "unsupported_format",
              `Preview is not supported for "${document.kind}" documents. Read it with studio_document_read.`,
            );
          }
          const renderThunk = yield* handler.preparePreview({
            scope: ctx.scope,
            document,
            file,
            version,
            request: req,
            store,
            directories,
          });
          if (renderThunk === undefined) {
            return failDocOp(
              "unsupported_format",
              `Preview is not supported for "${document.kind}" documents. Read it with studio_document_read.`,
            );
          }
          return { ok: true as const, render: renderThunk };
        }),
      );
      if (!prepared.ok) {
        return prepared;
      }
      if (!isContextActive(ctx)) {
        return failDocOp("storage_error", "Studio session or scope is no longer active.");
      }
      // Run visual slide rendering or workbook evaluation outside `fileLock`.
      const rendered = yield* prepared.render();
      if (!isContextActive(ctx)) {
        return failDocOp("storage_error", "Studio session or scope is no longer active.");
      }
      return rendered;
    });

  const prepareExport: StudioDocumentOpsService["prepareExport"] = (ctx, rawRequest) =>
    Effect.gen(function* () {
      const parsed = decodeExportRequest(rawRequest);
      if (Option.isNone(parsed)) {
        return failDocOp("invalid_payload", "Invalid document export request.");
      }
      const req = parsed.value;
      if (!isContextActive(ctx)) {
        return failDocOp("storage_error", "Studio session or scope is no longer active.");
      }
      const resolvedRef = yield* resolveTargetFileId(ctx, req.fileId);
      if (!resolvedRef.ok) {
        return resolvedRef;
      }
      const targetFileId = resolvedRef.fileId;

      return yield* fileLock(
        ctx.scope,
        targetFileId,
        Effect.gen(function* () {
          const loaded = yield* readDocumentUnlocked(ctx, targetFileId, req.versionNumber);
          if (!loaded.ok) {
            return loaded;
          }
          const { file, version, document } = loaded.data;
          if (isAgentBoard(ctx, document.kind)) {
            return failDocOp(
              "unsupported_format",
              "Agents read a whiteboard with studio_document_read and see it with studio_document_preview. The person can export it from its menu.",
            );
          }
          if (isAgentDoc(ctx, document.kind) && (req.format === "json" || req.format === "svg")) {
            return failDocOp(
              "unsupported_format",
              "Agents read a doc with studio_document_read, and can export it as pdf.",
            );
          }
          // Read under the lock, and reported with the export.
          const isLatestVersion = file.latestVersionId === version.versionId;
          const reporting =
            (render: () => Effect.Effect<StudioDocumentOpResult<StudioDocumentExportResult>>) =>
            () =>
              render().pipe(
                Effect.map((rendered) =>
                  rendered.ok
                    ? { ...rendered, data: { ...rendered.data, isLatestVersion } }
                    : rendered,
                ),
              );

          const handler = registry.get(document.kind);
          if (handler?.prepareExport !== undefined) {
            const renderThunk = yield* handler.prepareExport({
              scope: ctx.scope,
              document,
              file,
              version,
              format: req.format,
              ...(req.chartId !== undefined ? { chartId: req.chartId } : {}),
              ...(req.sheetId !== undefined ? { sheetId: req.sheetId } : {}),
              store,
              directories,
            });
            if (renderThunk !== undefined) {
              return { ok: true as const, render: reporting(renderThunk) };
            }
          }

          if (handler?.exportDocument !== undefined) {
            const custom = yield* handler.exportDocument({
              scope: ctx.scope,
              document,
              file,
              version,
              format: req.format,
              ...(req.chartId !== undefined ? { chartId: req.chartId } : {}),
              ...(req.sheetId !== undefined ? { sheetId: req.sheetId } : {}),
              store,
              directories,
            });
            if (custom !== undefined) {
              return { ok: true as const, render: reporting(() => Effect.succeed(custom)) };
            }
          }

          const stem = sanitizeDocumentFileStem(document.title);
          if (req.format === "json") {
            const contentUtf8 = handler?.serialize?.(document) ?? canonicalJsonStringify(document);
            const result: StudioDocumentOpResult<StudioDocumentExportResult> = {
              ok: true as const,
              data: {
                fileId: file.fileId,
                versionId: version.versionId,
                versionNumber: version.versionNumber,
                format: "json" as const,
                mimeType: "application/json",
                fileName: `${stem}.json`,
                encoding: "utf8" as const,
                contentUtf8,
                byteLength: Buffer.byteLength(contentUtf8, "utf8"),
              },
            };
            return { ok: true as const, render: reporting(() => Effect.succeed(result)) };
          }

          if (req.format === "svg") {
            const chart = findChartInDocument(document, req.chartId);
            if (chart === undefined) {
              return failDocOp(
                "not_found",
                req.chartId !== undefined
                  ? `Chart "${req.chartId}" was not found in document.`
                  : "Document contains no charts to export as SVG.",
              );
            }
            const svg = renderStudioChartSvg(chart);
            const safeChartStem = sanitizeDocumentFileStem(chart.id);
            const result: StudioDocumentOpResult<StudioDocumentExportResult> = {
              ok: true as const,
              data: {
                fileId: file.fileId,
                versionId: version.versionId,
                versionNumber: version.versionNumber,
                format: "svg" as const,
                mimeType: "image/svg+xml",
                fileName: `${stem}-${safeChartStem}.svg`,
                encoding: "utf8" as const,
                contentUtf8: svg,
                byteLength: Buffer.byteLength(svg, "utf8"),
              },
            };
            return { ok: true as const, render: reporting(() => Effect.succeed(result)) };
          }

          return failDocOp(
            "unsupported_format",
            `Export format "${req.format}" is not yet supported for "${document.kind}" documents.`,
          );
        }),
      );
    });

  const exportDocument: StudioDocumentOpsService["exportDocument"] = (ctx, rawRequest) =>
    Effect.gen(function* () {
      const prepared = yield* prepareExport(ctx, rawRequest);
      if (!prepared.ok) {
        return prepared;
      }
      // Execute potentially slow rendering (e.g., Chromium PDF / PPTX zip) outside `fileLock`.
      const rendered = yield* prepared.render();
      if (!isContextActive(ctx)) {
        return failDocOp("storage_error", "Studio session or scope is no longer active.");
      }
      return rendered;
    });

  /**
   * The library file a history request names: its `fileId` (or a unique
   * scoped name), else its title as the person sees it, looked for in this
   * conversation's files, then its project's, then the whole library.
   */
  const resolveHistoryFile = (
    ctx: StudioDocumentExecutionContext,
    req: { readonly fileId?: string; readonly title?: string },
  ): Effect.Effect<
    { readonly ok: true; readonly file: StudioLibraryFile } | StudioDocumentOpFailureWire
  > =>
    Effect.gen(function* () {
      const { scope } = ctx;
      let fileId: string | null = null;
      if (req.fileId !== undefined) {
        const resolved = yield* resolveTargetFileId(ctx, req.fileId);
        if (!resolved.ok) {
          return resolved;
        }
        fileId = resolved.fileId;
      } else if (req.title !== undefined) {
        const wanted = normalizedTitle(req.title);
        const matches = (file: StudioLibraryFile) =>
          file.deletedAt === null &&
          (normalizedTitle(studioDisplayTitle(file)) === wanted ||
            normalizedTitle(file.displayName) === wanted);
        const chat =
          ctx.chatId !== undefined && ctx.chatId !== null
            ? yield* store.getChat(scope, ctx.chatId).pipe(Effect.orElseSucceed(() => undefined))
            : undefined;
        const chatProjectId = chat?.projectId ?? null;
        const pageSize = 500;
        const tiers: ReadonlyArray<{
          readonly filter: {
            readonly sourceChatId?: string;
            readonly projectId?: string;
          };
          readonly allowFile: (file: StudioLibraryFile) => boolean;
        }> = [
          // Even if a file originally came from this chat, moving it to a *different*
          // project excludes it from title matching here (explicit `fileId` still works).
          ...(chat !== undefined
            ? [
                {
                  filter: { sourceChatId: chat.chatId },
                  allowFile: (file: StudioLibraryFile) =>
                    chatProjectId === null ||
                    file.projectId === chatProjectId ||
                    file.projectId === null,
                },
              ]
            : []),
          ...(chatProjectId !== null
            ? [
                {
                  filter: { projectId: chatProjectId },
                  allowFile: () => true,
                },
              ]
            : []),
          // When a chat belongs to a project, title fallback never crosses into
          // *another* project's files (callers can still pass an explicit `fileId`).
          {
            filter: {},
            allowFile: (file: StudioLibraryFile) =>
              chatProjectId === null || file.projectId === null,
          },
        ];
        for (const tier of tiers) {
          const found: Array<StudioLibraryFile> = [];
          let after: { readonly updatedAt: string; readonly fileId: string } | undefined;
          // Keyset-paginate the entire tier so older documents are never missed and
          // duplicate titles outside the first page are always detected.
          while (true) {
            const page = yield* store
              .listLibraryFiles(scope, {
                ...tier.filter,
                limit: pageSize,
                ...(after !== undefined ? { after } : {}),
              })
              .pipe(
                Effect.catch((err) => {
                  onStoreError?.(scope, err);
                  return Effect.succeed(null);
                }),
              );
            if (page === null) {
              return failDocOp("storage_error", "Could not search Studio files.");
            }
            for (const file of page) {
              if (matches(file) && tier.allowFile(file)) {
                found.push(file);
              }
            }
            if (page.length < pageSize) {
              break;
            }
            const last = page[page.length - 1]!;
            after = { updatedAt: last.updatedAt, fileId: last.fileId };
          }
          if (found.length > 1) {
            return failDocOp(
              "invalid_payload",
              `More than one file is called "${req.title}" (${found
                .slice(0, 5)
                .map((file) => file.fileId)
                .join(", ")}). Pass the fileId of the one you mean.`,
            );
          }
          if (found.length === 1) {
            fileId = found[0]!.fileId;
            break;
          }
        }
        if (fileId === null) {
          return failDocOp("not_found", `No file called "${req.title}" was found.`);
        }
      } else {
        return failDocOp("invalid_payload", "Pass the file's fileId or its title.");
      }
      const file = yield* store.getLibraryFile(scope, fileId).pipe(
        Effect.catch((err) => {
          onStoreError?.(scope, err);
          return Effect.succeed(null);
        }),
      );
      if (file === null) {
        return failDocOp("storage_error", "Could not read Studio file metadata.");
      }
      if (file === undefined || file.deletedAt !== null) {
        return failDocOp("not_found", "Studio file was not found.");
      }
      return { ok: true as const, file };
    });

  const listDocumentHistory: StudioDocumentOpsService["listDocumentHistory"] = (ctx, rawRequest) =>
    Effect.gen(function* () {
      const parsed = decodeHistoryListRequest(rawRequest);
      if (Option.isNone(parsed)) {
        return failDocOp("invalid_payload", "Invalid document history request.");
      }
      const req = parsed.value;
      if (!isContextActive(ctx)) {
        return inactiveCtxError();
      }
      const resolved = yield* resolveHistoryFile(ctx, req);
      if (!resolved.ok) {
        return resolved;
      }
      const { scope } = ctx;
      const fileId = resolved.file.fileId;
      return yield* fileLock(
        scope,
        fileId,
        Effect.gen(function* () {
          // An unsaved edit made in another app becomes the newest point first.
          if (!isContextActive(ctx)) {
            return inactiveCtxError();
          }
          const reconciled = yield* reconcileLiveExternalEditUnlocked(ctx, fileId);
          if (!reconciled.ok && (reconciled.error === "not_found" || !isContextActive(ctx))) {
            return reconciled;
          }
          const file = reconciled.ok ? reconciled.file : resolved.file;
          const versions = yield* store
            .listLibraryFileVersions(scope, fileId)
            .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<StudioLibraryFileVersion>));
          // A file saved before checkpoints existed gets its kept copies as points.
          yield* backfillCheckpointsFromVersions({ store, directories, scope, file, versions });
          const currentSha256 = reconciled.ok
            ? reconciled.version.sha256
            : (versions[0]?.sha256 ?? null);
          const checkpoints = yield* listCheckpointEntries(
            store,
            scope,
            fileId,
            currentSha256,
            req.limit ?? studioDocumentHistoryDefaultLimit,
          ).pipe(Effect.orElseSucceed(() => null));
          if (checkpoints === null) {
            return failDocOp("storage_error", "Could not read this file's history.");
          }
          return {
            ok: true as const,
            data: {
              fileId,
              title: studioDisplayTitle(file),
              kind: studioDocumentKindOfPath(file.relativePath) ?? ("file" as const),
              checkpoints,
            },
          };
        }),
      );
    });

  /** Whether restored bytes still open as the Studio document their path names. */
  const validateRestoredBytes = (
    scope: StudioScope,
    file: StudioLibraryFile,
    bytes: Buffer,
  ): Effect.Effect<
    | { readonly ok: true; readonly missingAssetCount: number; readonly displayName?: string }
    | { readonly ok: false; readonly message: string }
  > =>
    Effect.gen(function* () {
      const kind = studioDocumentKindOfPath(file.relativePath);
      if (kind === null) {
        return { ok: true as const, missingAssetCount: 0 };
      }
      const refused = {
        ok: false as const,
        message: "That earlier point no longer opens as this document, so it was not restored.",
      };
      const parsedJson = parseJsonOrUndefined(bytes.toString("utf8"));
      if (parsedJson === undefined) {
        return refused;
      }
      const decoded = decodeEnvelope(parsedJson);
      if (Option.isNone(decoded) || decoded.value.kind !== kind) {
        return refused;
      }
      if (!validateDocumentStructureAndSerialize(decoded.value, registry).ok) {
        return refused;
      }
      // Pictures stay in the library unless the person deleted them; say how many are gone.
      let missingAssetCount = 0;
      for (const asset of decoded.value.assets) {
        if (
          !isSafeLibraryAssetFileId(asset.libraryFileId) ||
          (yield* isGoneFromOwnLibrary({
            store,
            directories,
            scope,
            libraryFileId: asset.libraryFileId,
          }))
        ) {
          missingAssetCount += 1;
        }
      }
      // The library shows the restored document's own title again.
      const displayName = studioDocumentDisplayNameFor(decoded.value.title, kind);
      return {
        ok: true as const,
        missingAssetCount,
        ...(displayName !== undefined ? { displayName } : {}),
      };
    });

  /**
   * An earlier point of a whiteboard, brought back by an agent as one more
   * change of its run, so the person can take it back and gets back what
   * they had done since.
   */
  const restoreBoardForAgent = (
    ctx: StudioDocumentExecutionContext,
    { fileId }: StudioLibraryFile,
    checkpoint: StudioLibraryCheckpoint,
  ): Effect.Effect<StudioDocumentOpResult<StudioDocumentHistoryRestoreResult>> =>
    fileLock(
      ctx.scope,
      fileId,
      Effect.gen(function* () {
        const { scope } = ctx;
        const read = yield* readCheckpointBytes(store, scope, fileId, checkpoint.checkpointId);
        const earlier = read.ok
          ? decodeEnvelope(parseJsonOrUndefined(read.bytes.toString("utf8")))
          : Option.none();
        const loaded = yield* readDocumentUnlocked(ctx, fileId);
        if (!loaded.ok) {
          return loaded;
        }
        const { document: base, file, version: latest } = loaded.data;
        if (Option.isNone(earlier) || earlier.value.kind !== base.kind) {
          return failDocOp("storage_error", "That point in this file's history does not read.");
        }
        const newer = newerBoardRefusal(base) ?? newerBoardRefusal(earlier.value);
        if (newer !== null) {
          return newer;
        }
        const checked = yield* validateAndAuthorize(
          scope,
          {
            ...base,
            title: earlier.value.title,
            body: earlier.value.body ?? {},
            assets: earlier.value.assets,
          },
          [...base.assets, ...earlier.value.assets],
        );
        if (!checked.ok) {
          return checked;
        }
        const { document } = checked;
        const nextDisplayName =
          document.title === base.title
            ? undefined
            : studioDocumentDisplayNameFor(document.title, document.kind);
        const committed = yield* commitBoard(
          {
            scope,
            fileId,
            document,
            canonicalJson: checked.canonicalJson,
            displayName: file.displayName,
            ...(nextDisplayName !== undefined ? { nextDisplayName } : {}),
            relativePath: file.relativePath,
            sourceChatId: file.sourceChatId,
            runId: ctx.runId ?? null,
            chatId: ctx.chatId ?? null,
            expectedLiveSha256: latest.sha256,
            checkpointSummary: "Changed by the agent",
            isStillWanted: () => isContextActive(ctx),
          },
          base,
          ctx.runId ?? null,
        );
        if (committed.ok) {
          const changes = studioBoardRunChangesBetween(boardStateOf(base), boardStateOf(document));
          boardAgents.restored(ctx, fileId, document, changes);
        }
        return committed.ok
          ? {
              ok: true as const,
              data: {
                fileId,
                title: studioDisplayTitle(committed.data.file),
                restoredCheckpointId: checkpoint.checkpointId,
                summary: checkpoint.summary,
              },
            }
          : committed;
      }),
    );

  /**
   * An earlier point of a doc, brought back as one more edit of it: an open
   * editor merges that like any other save. `null` when its file is to be
   * replaced by the earlier bytes instead: the doc as it is does not read, or
   * both together are more than a doc may hold.
   */
  const restoreDoc = (
    ctx: StudioDocumentExecutionContext,
    file: StudioLibraryFile,
    checkpoint: StudioLibraryCheckpoint,
  ): Effect.Effect<StudioDocumentOpResult<StudioDocumentHistoryRestoreResult> | null> =>
    Effect.gen(function* () {
      const { scope } = ctx;
      const { fileId } = file;
      const read = yield* readCheckpointBytes(store, scope, fileId, checkpoint.checkpointId);
      if (!read.ok) {
        return null;
      }
      const checked = yield* validateRestoredBytes(scope, file, read.bytes);
      const earlier = decodeEnvelope(parseJsonOrUndefined(read.bytes.toString("utf8")));
      if (!checked.ok || Option.isNone(earlier)) {
        return null;
      }
      const seen = ctx.seenDocs ?? docAgents.seenNow();
      const changed = yield* changeDoc(ctx, {
        fileId,
        checkpointSummary: "Restored an earlier version",
        isRestore: true,
        change: (now) =>
          (ctx.caller === "agent"
            ? docAgents.refuseRestore(ctx, fileId, now, earlier.value, seen)
            : null) ?? docReadingAs(earlier.value)(now),
      });
      if (!changed.ok) {
        return changed.error === "invalid_payload" || changed.error === "limit_exceeded"
          ? null
          : changed;
      }
      deps.onRestored?.(scope, fileId);
      return {
        ok: true as const,
        data: {
          fileId,
          title: studioDisplayTitle(changed.data.file),
          restoredCheckpointId: checkpoint.checkpointId,
          summary: checkpoint.summary,
          ...(checked.missingAssetCount > 0
            ? { missingAssetCount: checked.missingAssetCount }
            : {}),
        },
      };
    });

  /** `restoreDoc`'s check once more, under the lock, before an agent has a doc's file replaced. */
  const refuseDocReplaced = (
    ctx: StudioDocumentExecutionContext,
    { fileId, relativePath }: StudioLibraryFile,
    bytes: Buffer,
  ): Effect.Effect<StudioDocumentOpFailureWire | null> =>
    Effect.gen(function* () {
      if (ctx.caller !== "agent" || !isStudioDocPath(relativePath)) {
        return null;
      }
      const earlier = decodeEnvelope(parseJsonOrUndefined(bytes.toString("utf8")));
      const loaded = yield* readDocumentUnlocked(ctx, fileId);
      if (!loaded.ok) {
        // A doc that does not read holds nothing an agent could have been shown.
        return loaded.error === "invalid_payload" ? null : loaded;
      }
      const body = extractStudioDocBodyFromEnvelope(loaded.data.document);
      if (body === null || Option.isNone(earlier)) {
        return null;
      }
      const update = new Uint8Array(Buffer.from(body.snapshot, "base64"));
      const seen = ctx.seenDocs ?? docAgents.seenNow();
      const now = { document: loaded.data.document, update };
      return docAgents.refuseRestore(ctx, fileId, now, earlier.value, seen);
    });

  const settleBoardRun: StudioDocumentOpsService["settleBoardRun"] = (ctx, request) =>
    fileLock(
      ctx.scope,
      request.fileId,
      Effect.gen(function* () {
        const { scope } = ctx;
        const { fileId, runId } = request;
        const notStored = failDocOp("storage_error", "Could not read what the agent changed.");
        const runs = yield* store.listBoardRuns(scope, fileId).pipe(
          Effect.catch((error) => {
            onStoreError?.(scope, error);
            return Effect.succeed(null);
          }),
        );
        if (runs === null) {
          return notStored;
        }
        const run = runs.find((each) => each.runId === runId);
        if (run?.isActive === true) {
          return failDocOp("invalid_payload", "The agent is still working on this whiteboard.");
        }
        /** Settled with nothing to change on the board. Until that is saved, the choice stays open. */
        const settled = (kept: number) =>
          store.forgetBoardRun(scope, runId, fileId).pipe(
            Effect.as({ ok: true as const, data: { kept } }),
            Effect.catch((error) => {
              onStoreError?.(scope, error);
              return Effect.succeed(
                failDocOp(
                  "storage_error",
                  "Your choice could not be saved, and nothing on the board changed. Try again.",
                ),
              );
            }),
          );
        if (run === undefined && request.action === "discard") {
          return failDocOp(
            "not_found",
            "These changes were kept already: you carried on in that thread.",
          );
        }
        if (request.action === "keep") {
          return yield* settled(0);
        }
        const records = yield* boardRunRecords(scope, fileId);
        const changes = records?.find((record) => record.runId === runId)?.changes ?? null;
        if (changes === null) {
          return notStored;
        }
        const loaded = yield* readDocumentUnlocked(ctx, fileId);
        if (!loaded.ok) {
          return loaded;
        }
        const { document: base, file, version: latest } = loaded.data;
        const before = boardStateOf(base);
        if (before.body.version > studioBoardVersion) {
          return failDocOp(
            "unsupported_format",
            "A newer version of Zeke saved this whiteboard since, so it can only be shown here.",
          );
        }
        const { state, kept } = takeBackStudioBoardRunChanges(before, changes);
        if (sameStudioBoard(state.body, before.body) && state.title === before.title) {
          return yield* settled(kept);
        }
        const handler = registry.get(base.kind);
        const next = { ...base, title: state.title, body: state.body, assets: state.assets };
        const normalized = yield* (
          handler?.prepareEnvelope?.({
            scope,
            document: next,
            store,
            directories,
          }) ?? Effect.succeed({ ok: true as const, document: next })
        );
        if (!normalized.ok) {
          return normalized;
        }
        // A picture that comes back may have left the library meanwhile, as one still on the board may.
        const checked = yield* validateAndAuthorize(scope, normalized.document, state.assets);
        if (!checked.ok) {
          return checked;
        }
        const nextDisplayName =
          state.title === before.title
            ? undefined
            : studioDocumentDisplayNameFor(state.title, base.kind);
        const committed = yield* commitBoard(
          {
            scope,
            fileId,
            document: checked.document,
            canonicalJson: checked.canonicalJson,
            displayName: file.displayName,
            ...(nextDisplayName !== undefined ? { nextDisplayName } : {}),
            relativePath: file.relativePath,
            sourceChatId: file.sourceChatId,
            runId: null,
            expectedLiveSha256: latest.sha256,
            checkpointSummary: "Took back the agent's changes",
          },
          base,
          { takenBack: runId },
        );
        return committed.ok ? { ok: true as const, data: { kept } } : committed;
      }),
    );

  const undoDocRun: StudioDocumentOpsService["undoDocRun"] = (ctx, { fileId, runId }) =>
    fileLock(
      ctx.scope,
      fileId,
      Effect.gen(function* () {
        const { scope } = ctx;
        const failedToRead = failDocOp("storage_error", "Could not read what the agent changed.");
        // First: when another app wrote the file, what the runs changed is forgotten here.
        const loaded = yield* readDocumentUnlocked(ctx, fileId);
        if (!loaded.ok) {
          return loaded;
        }
        const listed = yield* Effect.all({
          runs: store.listDocRuns(scope, fileId),
          callsOf: store.listDocRunCalls(scope, fileId),
          traces: store.listDocTraces(scope, fileId),
        }).pipe(
          Effect.catch((error) => {
            onStoreError?.(scope, error);
            return Effect.succeed(null);
          }),
        );
        if (listed === null) {
          return failedToRead;
        }
        const { runs, callsOf, traces } = listed;
        const record = runs.records.find(({ run }) => run.runId === runId);
        if (record === undefined || record.limit !== null) {
          return failDocOp("not_found", "These changes can’t be undone any more.");
        }
        if (record.isActive) {
          return failDocOp(
            "invalid_payload",
            "The agent is still working on this doc. Stop it first, or wait until it’s done.",
          );
        }
        if (record.undone !== null) {
          // A second click, or another window that has not heard of the first.
          return { ok: true as const, data: record.undone };
        }
        const calls = callsOf.get(runId);
        if (calls === undefined) {
          return failedToRead;
        }
        const others = [...callsOf].flatMap(([id, theirs]) => (id === runId ? [] : [theirs]));
        const answers: Array<DocRunUndone> = [];
        // Only once, on the doc the calls belong to: on another they would undo what is not there.
        const saved = yield* changeReadDoc(ctx, loaded.data, {
          fileId,
          checkpointSummary: "Took back the agent's changes",
          change: ({ document, update }) => {
            try {
              const doc = { title: document.title, update };
              const run = { runId, calls };
              const { change, title, ...what } = takeBackDocRun(doc, run, traces, others);
              answers.push(what);
              return { ok: true, update: change, title, undone: { runId, ...what } };
            } catch {
              return failDocOp("invalid_payload", "This doc could not be read.");
            }
          },
        });
        if (saved === null) {
          return docFileChanged;
        }
        if (!saved.ok) {
          return saved;
        }
        const [what] = answers;
        if (what === undefined) {
          return failedToRead;
        }
        if (saved.data.version.versionNumber === saved.data.previousVersionNumber) {
          // All of it stays as it is, so no version was saved to carry this.
          const isNoted = yield* store.noteDocRunUndone(scope, runId, fileId, what).pipe(
            Effect.as(true),
            Effect.catch((error) => {
              onStoreError?.(scope, error);
              return Effect.succeed(false);
            }),
          );
          if (!isNoted) {
            return failDocOp(
              "storage_error",
              "Could not save what came of this. Nothing in the doc changed. Try again.",
            );
          }
        }
        return { ok: true as const, data: what.undone };
      }),
    );

  const restoreDocumentHistory: StudioDocumentOpsService["restoreDocumentHistory"] = (
    ctx,
    rawRequest,
  ) =>
    Effect.gen(function* () {
      const parsed = decodeHistoryRestoreRequest(rawRequest);
      if (Option.isNone(parsed)) {
        return failDocOp("invalid_payload", "Invalid document history restore request.");
      }
      const req = parsed.value;
      if (!isContextActive(ctx)) {
        return inactiveCtxError();
      }
      const resolved = yield* resolveHistoryFile(ctx, req);
      if (!resolved.ok) {
        return resolved;
      }
      const { scope } = ctx;
      const fileId = resolved.file.fileId;
      const checkpoint = yield* store.getLibraryCheckpoint(scope, fileId, req.checkpointId).pipe(
        Effect.catch((err) => {
          onStoreError?.(scope, err);
          return Effect.succeed(null);
        }),
      );
      if (checkpoint === null) {
        return failDocOp("storage_error", "Could not read this file's history.");
      }
      if (checkpoint === undefined) {
        return failDocOp("not_found", "That point in this file's history was not found.");
      }
      if (ctx.caller === "agent" && isStudioBoardPath(resolved.file.relativePath)) {
        return yield* restoreBoardForAgent(ctx, resolved.file, checkpoint);
      }
      if (isStudioDocPath(resolved.file.relativePath)) {
        const restored = yield* restoreDoc(ctx, resolved.file, checkpoint);
        if (restored !== null) {
          return restored;
        }
      }
      let missingAssetCount = 0;
      const answer = yield* restoreLibraryCheckpoint(
        {
          store,
          directories,
          fileLock,
          projection,
          ...(onStoreError !== undefined ? { onStoreError } : {}),
          ...(deps.onRestored !== undefined ? { onRestored: deps.onRestored } : {}),
          ...(onVersionCommitted !== undefined ? { onVersionCommitted } : {}),
        },
        scope,
        fileId,
        checkpoint.checkpointId,
        {
          beforeCommit: refuseUnless(() => isContextActive(ctx)),
          docRun: { kind: "restored", runId: ctx.runId ?? null },
          validate: (file, bytes) =>
            refuseDocReplaced(ctx, file, bytes).pipe(
              Effect.flatMap((refused) =>
                refused === null
                  ? validateRestoredBytes(scope, file, bytes)
                  : Effect.succeed({ ok: false as const, message: refused.message }),
              ),
              Effect.tap((checked) =>
                Effect.sync(() => {
                  if (checked.ok) {
                    missingAssetCount = checked.missingAssetCount;
                  }
                }),
              ),
            ),
        },
      );
      if (!answer.ok) {
        return failDocOp(
          answer.error === "not_found"
            ? "not_found"
            : answer.error === "invalid_request"
              ? "invalid_payload"
              : answer.error === "invalid_state"
                ? "version_conflict"
                : "storage_error",
          answer.message,
        );
      }
      const restoredFile = answer.data.file;
      if (
        ctx.chatId !== undefined &&
        ctx.chatId !== null &&
        ctx.chatId !== restoredFile.sourceChatId
      ) {
        yield* projection.emitChatPatchesOrInvalidate(scope, ctx.chatId, [
          { kind: "library_file_upserted", file: restoredFile, runId: ctx.runId ?? null },
        ]);
      }
      return {
        ok: true as const,
        data: {
          fileId,
          title: studioDisplayTitle(restoredFile),
          restoredCheckpointId: checkpoint.checkpointId,
          summary: checkpoint.summary,
          ...(missingAssetCount > 0 ? { missingAssetCount } : {}),
        },
      };
    });

  const execute: StudioDocumentOpsService["execute"] = (caller, rawRequest) => {
    // Taken as the call arrives, not when its turn comes.
    const ctx = { ...caller, seenDocs: docAgents.seenNow() };
    return Effect.gen(function* () {
      if (!isPlainRecord(rawRequest) || typeof rawRequest.operation !== "string") {
        return failDocOp("invalid_payload", "Document request must specify a valid operation.");
      }
      const { operation, ...rest } = rawRequest;
      switch (operation) {
        case "guide": {
          const res = yield* guideDocument(rest);
          return res.ok ? { ok: true as const, operation: "guide" as const, data: res.data } : res;
        }
        case "create": {
          const res = yield* createDocument(ctx, rest);
          return res.ok ? { ok: true as const, operation: "create" as const, data: res.data } : res;
        }
        case "read": {
          const res = yield* readDocument(ctx, rest);
          return res.ok ? { ok: true as const, operation: "read" as const, data: res.data } : res;
        }
        case "patch": {
          const res = yield* patchDocument(ctx, rest);
          return res.ok ? { ok: true as const, operation: "patch" as const, data: res.data } : res;
        }
        case "preview": {
          const res = yield* previewDocument(ctx, rest);
          return res.ok
            ? { ok: true as const, operation: "preview" as const, data: res.data }
            : res;
        }
        case "export": {
          const res = yield* exportDocument(ctx, rest);
          return res.ok ? { ok: true as const, operation: "export" as const, data: res.data } : res;
        }
        case "history_list": {
          const res = yield* listDocumentHistory(ctx, rest);
          return res.ok
            ? { ok: true as const, operation: "history_list" as const, data: res.data }
            : res;
        }
        case "history_restore": {
          const res = yield* restoreDocumentHistory(ctx, rest);
          return res.ok
            ? { ok: true as const, operation: "history_restore" as const, data: res.data }
            : res;
        }
        default:
          return failDocOp("invalid_payload", `Unsupported document operation "${operation}".`);
      }
    });
  };

  return {
    registry,
    guideDocument,
    createDocument,
    readDocument,
    patchDocument,
    changeDoc,
    previewDocument,
    prepareExport,
    exportDocument,
    settleBoardRun,
    undoDocRun,
    listDocumentHistory,
    restoreDocumentHistory,
    execute,
  };
};
