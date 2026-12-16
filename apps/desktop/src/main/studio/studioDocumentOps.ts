import {
  canonicalJsonStringify,
  defaultMimeTypeForDocumentKind,
  defaultRelativePathForDocument,
  isSafeLibraryAssetFileId,
  renderStudioChartSvg,
  sanitizeDocumentFileStem,
  StudioDocumentCreateRequestSchema,
  type StudioDocumentCreateResult,
  type StudioDocumentEnvelope,
  StudioDocumentEnvelopeSchema,
  StudioDocumentExportRequestSchema,
  type StudioDocumentExportResult,
  type StudioDocumentOpFailureWire,
  type StudioDocumentOpResponse,
  type StudioDocumentOpResult,
  StudioDocumentPatchRequestSchema,
  type StudioDocumentPatchResult,
  StudioDocumentReadRequestSchema,
  type StudioDocumentReadResult,
  studioDocumentSchemaVersion,
  type StudioLibraryFile,
  type StudioLibraryFileVersion,
  studioMaxDocumentBytes,
  studioMaxDocumentPatchOps,
  type StudioScope,
} from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import { isSafeIdSegment, lstatIfExists } from "../../studio/fsHelpers.ts";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import { sanitizeAttachmentName, type StudioDirectoriesService } from "./StudioDirectories.ts";
import {
  applyDocumentPatchOps,
  classifyRawDocumentValidationFailure,
  failDocOp,
  findChartInDocument,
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
  type StudioLibraryFileLock,
} from "./studioLibraryPromotion.ts";
import { resolveContainedLibraryFile } from "./studioPreviewReader.ts";
import type { StudioProjection } from "./studioProjection.ts";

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
 *   base-version optimistic concurrency on `patch` (`version_conflict`).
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
}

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
}

export interface StudioDocumentOpsService {
  readonly registry: StudioDocumentHandlerRegistry;
  readonly createDocument: (
    ctx: StudioDocumentExecutionContext,
    rawRequest: unknown,
  ) => Effect.Effect<StudioDocumentOpResult<StudioDocumentCreateResult>>;
  readonly readDocument: (
    ctx: StudioDocumentExecutionContext,
    rawRequest: unknown,
  ) => Effect.Effect<StudioDocumentOpResult<StudioDocumentReadResult>>;
  readonly patchDocument: (
    ctx: StudioDocumentExecutionContext,
    rawRequest: unknown,
  ) => Effect.Effect<StudioDocumentOpResult<StudioDocumentPatchResult>>;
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
  readonly exportDocument: (
    ctx: StudioDocumentExecutionContext,
    rawRequest: unknown,
  ) => Effect.Effect<StudioDocumentOpResult<StudioDocumentExportResult>>;
  readonly execute: (
    ctx: StudioDocumentExecutionContext,
    rawRequest: unknown,
  ) => Effect.Effect<StudioDocumentOpResponse>;
}

const decodeCreateRequest = Schema.decodeUnknownOption(StudioDocumentCreateRequestSchema);
const decodeReadRequest = Schema.decodeUnknownOption(StudioDocumentReadRequestSchema);
const decodePatchRequest = Schema.decodeUnknownOption(StudioDocumentPatchRequestSchema);
const decodeExportRequest = Schema.decodeUnknownOption(StudioDocumentExportRequestSchema);
const decodeEnvelope = Schema.decodeUnknownOption(StudioDocumentEnvelopeSchema);

const authorizeDocumentAssets = (args: {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly scope: StudioScope;
  readonly doc: StudioDocumentEnvelope;
  readonly extraLibraryFileIds: ReadonlySet<string>;
  readonly onStoreError?: (scope: StudioScope, error: StudioStoreError) => void;
}): Effect.Effect<{ readonly ok: true } | StudioDocumentOpFailureWire> =>
  Effect.gen(function* () {
    const { store, directories, scope, doc, extraLibraryFileIds, onStoreError } = args;
    const assetIds = new Set<string>();
    const verifiedLibraryFileIds = new Set<string>();

    const verifyLibraryFile = (
      libraryFileId: string,
      label: string,
    ): Effect.Effect<{ readonly ok: true } | StudioDocumentOpFailureWire> =>
      Effect.gen(function* () {
        if (!isSafeLibraryAssetFileId(libraryFileId)) {
          return failDocOp(
            "unauthorized_asset",
            "Document assets must reference a verified workspace library file ID.",
          );
        }
        if (verifiedLibraryFileIds.has(libraryFileId)) {
          return { ok: true as const };
        }
        const resolved = yield* resolveContainedLibraryFile({
          store,
          directories,
          scope,
          fileId: libraryFileId,
          ...(onStoreError !== undefined
            ? { onStoreError: (err) => onStoreError(scope, err) }
            : {}),
        });
        if (!resolved.ok) {
          if (resolved.error === "not_found" || resolved.error === "invalid_request") {
            return failDocOp(
              "unauthorized_asset",
              `${label} references a missing, deleted, escaped, or out-of-scope library file.`,
            );
          }
          return failDocOp("storage_error", "Could not verify document asset authorization.");
        }
        const stat = lstatIfExists(resolved.data.absolutePath);
        if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) {
          return failDocOp(
            "unauthorized_asset",
            `${label} failed on-disk regular-file containment verification.`,
          );
        }
        verifiedLibraryFileIds.add(libraryFileId);
        return { ok: true as const };
      });

    for (const asset of doc.assets) {
      const check = yield* verifyLibraryFile(asset.libraryFileId, `Asset "${asset.assetId}"`);
      if (!check.ok) {
        return check;
      }
      assetIds.add(asset.assetId);
    }

    for (const extraId of extraLibraryFileIds) {
      const check = yield* verifyLibraryFile(extraId, `Embedded library reference "${extraId}"`);
      if (!check.ok) {
        return check;
      }
    }

    for (const element of doc.elements) {
      if (element.assetId !== undefined && !assetIds.has(element.assetId)) {
        return failDocOp(
          "unauthorized_asset",
          `Element "${element.id}" references an unauthorized or missing asset.`,
        );
      }
    }
    return { ok: true as const };
  });

export const makeStudioDocumentOps = (deps: StudioDocumentOpsDeps): StudioDocumentOpsService => {
  const { store, directories, projection, isScopeActive, onStoreError, onVersionCommitted } = deps;
  const fileLock = deps.fileLock ?? makeLibraryFileLock();
  const registry = deps.registry ?? makeStudioDocumentHandlerRegistry();

  const isContextActive = (ctx: StudioDocumentExecutionContext): boolean => {
    if (ctx.isActive !== undefined && !ctx.isActive()) {
      return false;
    }
    if (isScopeActive !== undefined && !isScopeActive(ctx.scope)) {
      return false;
    }
    return true;
  };

  const readDocumentUnlocked = (
    scope: StudioScope,
    fileId: string,
    versionNumber?: number,
  ): Effect.Effect<StudioDocumentOpResult<StudioDocumentReadResult>> =>
    Effect.gen(function* () {
      const resolved = yield* resolveContainedLibraryFile({
        store,
        directories,
        scope,
        fileId,
        ...(versionNumber !== undefined ? { versionNumber } : {}),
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

  const commitDocumentUnlocked = (args: {
    readonly scope: StudioScope;
    readonly fileId: string;
    readonly document: StudioDocumentEnvelope;
    readonly canonicalJson: string;
    readonly displayName: string;
    readonly relativePath: string;
    readonly sourceChatId: string | null;
    readonly sourceChatTitle?: string | null;
    readonly runId: string | null;
  }): Effect.Effect<
    StudioDocumentOpResult<{
      readonly file: StudioLibraryFile;
      readonly version: StudioLibraryFileVersion;
    }>
  > =>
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
        relativePath: args.relativePath,
        origin: "generated",
        mimeType: defaultMimeTypeForDocumentKind(args.document.kind),
        sourceChatId: args.sourceChatId,
        ...(args.sourceChatTitle !== undefined ? { sourceChatTitle: args.sourceChatTitle } : {}),
        runId: args.runId,
        skipIfLatestMatches: false,
        pruneMaxVersions: studioMaxLibraryVersions,
      }).pipe(
        Effect.tap((promoted) =>
          Effect.gen(function* () {
            yield* projection.emitScopePatches(args.scope, [
              { kind: "library_file_upserted", file: promoted.file },
            ]);
            onVersionCommitted?.(args.scope, promoted.file, promoted.version);
          }),
        ),
        Effect.map((promoted) => ({
          ok: true as const,
          data: { file: promoted.file, version: promoted.version },
        })),
        Effect.catch((err) => {
          if (err["_tag"] !== "StudioPromotionError") {
            onStoreError?.(args.scope, err);
          }
          return Effect.succeed(
            failDocOp("storage_error", "Could not commit Studio document version to library."),
          );
        }),
        Effect.ensuring(
          Effect.promise(() => rm(staged.tmpAbs, { force: true }).catch(() => undefined)),
        ),
      );
    });

  const createDocument: StudioDocumentOpsService["createDocument"] = (ctx, rawRequest) =>
    Effect.gen(function* () {
      const parsed = decodeCreateRequest(rawRequest);
      if (Option.isNone(parsed)) {
        return classifyRawDocumentValidationFailure(rawRequest);
      }
      const req = parsed.value;
      const fileId = randomUUID();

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
          return failDocOp("not_found", "Referenced Studio conversation was not found.");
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
        assets: initialDoc?.assets ?? [],
        charts: initialDoc?.charts ?? [],
        metadata: initialDoc?.metadata ?? {},
        ...(req.initialBody !== undefined
          ? { body: req.initialBody }
          : initialDoc?.body !== undefined
            ? { body: initialDoc.body }
            : {}),
      };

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

      const validated = validateDocumentStructureAndSerialize(document, registry);
      if (!validated.ok) {
        return validated;
      }
      const authorized = yield* authorizeDocumentAssets({
        store,
        directories,
        scope: ctx.scope,
        doc: document,
        extraLibraryFileIds: validated.extraLibraryFileIds,
        ...(onStoreError !== undefined ? { onStoreError } : {}),
      });
      if (!authorized.ok) {
        return authorized;
      }

      const displayName = sanitizeAttachmentName(path.posix.basename(relPath));
      return yield* fileLock(
        ctx.scope,
        fileId,
        Effect.gen(function* () {
          if (!isContextActive(ctx)) {
            return failDocOp("storage_error", "Studio session or scope is no longer active.");
          }
          const committed = yield* commitDocumentUnlocked({
            scope: ctx.scope,
            fileId,
            document,
            canonicalJson: validated.canonicalJson,
            displayName,
            relativePath: relPath,
            sourceChatId,
            sourceChatTitle,
            runId: ctx.runId ?? null,
          });
          return committed.ok
            ? {
                ok: true as const,
                data: {
                  file: committed.data.file,
                  version: committed.data.version,
                  document,
                },
              }
            : committed;
        }),
      );
    });

  const readDocument: StudioDocumentOpsService["readDocument"] = (ctx, rawRequest) =>
    Effect.gen(function* () {
      const parsed = decodeReadRequest(rawRequest);
      if (Option.isNone(parsed)) {
        return failDocOp("invalid_payload", "Invalid document read request.");
      }
      const req = parsed.value;
      if (!isSafeIdSegment(req.fileId)) {
        return failDocOp("invalid_payload", "Invalid Studio file identifier.");
      }
      return yield* fileLock(
        ctx.scope,
        req.fileId,
        readDocumentUnlocked(ctx.scope, req.fileId, req.versionNumber),
      );
    });

  const patchDocument: StudioDocumentOpsService["patchDocument"] = (ctx, rawRequest) =>
    Effect.gen(function* () {
      const parsed = decodePatchRequest(rawRequest);
      if (Option.isNone(parsed)) {
        return classifyRawDocumentValidationFailure(rawRequest);
      }
      const req = parsed.value;
      if (!isSafeIdSegment(req.fileId)) {
        return failDocOp("invalid_payload", "Invalid Studio file identifier.");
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

      return yield* fileLock(
        ctx.scope,
        req.fileId,
        Effect.gen(function* () {
          const versionsLookup = yield* store.listLibraryFileVersions(ctx.scope, req.fileId).pipe(
            Effect.map((versions) => ({ ok: true as const, versions })),
            Effect.catch((err) => {
              onStoreError?.(ctx.scope, err);
              return Effect.succeed({ ok: false as const });
            }),
          );
          if (!versionsLookup.ok) {
            return failDocOp("storage_error", "Could not inspect document version history.");
          }
          const latest = versionsLookup.versions[0];
          const fileLookup = yield* store.getLibraryFile(ctx.scope, req.fileId).pipe(
            Effect.map((file) => ({ ok: true as const, file })),
            Effect.catch((err) => {
              onStoreError?.(ctx.scope, err);
              return Effect.succeed({ ok: false as const });
            }),
          );
          if (!fileLookup.ok) {
            return failDocOp("storage_error", "Could not read Studio document metadata.");
          }
          const existingFile = fileLookup.file;
          if (
            existingFile === undefined ||
            existingFile.deletedAt !== null ||
            latest === undefined
          ) {
            return failDocOp("not_found", "Studio document was not found.");
          }

          const idMismatch =
            req.expectedBaseVersionId !== undefined &&
            req.expectedBaseVersionId !== latest.versionId;
          const numberMismatch =
            req.expectedBaseVersionNumber !== undefined &&
            req.expectedBaseVersionNumber !== latest.versionNumber;
          if (idMismatch || numberMismatch) {
            return failDocOp(
              "version_conflict",
              `Document has moved to version v${latest.versionNumber}; reload before patching.`,
              { versionId: latest.versionId, versionNumber: latest.versionNumber },
            );
          }

          const currentRead = yield* readDocumentUnlocked(
            ctx.scope,
            req.fileId,
            latest.versionNumber,
          );
          if (!currentRead.ok) {
            return currentRead;
          }

          const applied = applyDocumentPatchOps(currentRead.data.document, req.ops);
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

          const validated = validateDocumentStructureAndSerialize(nextDocument, registry);
          if (!validated.ok) {
            return validated;
          }

          const authorized = yield* authorizeDocumentAssets({
            store,
            directories,
            scope: ctx.scope,
            doc: nextDocument,
            extraLibraryFileIds: validated.extraLibraryFileIds,
            ...(onStoreError !== undefined ? { onStoreError } : {}),
          });
          if (!authorized.ok) {
            return authorized;
          }

          if (!isContextActive(ctx)) {
            return failDocOp("storage_error", "Studio session or scope is no longer active.");
          }

          const committed = yield* commitDocumentUnlocked({
            scope: ctx.scope,
            fileId: req.fileId,
            document: nextDocument,
            canonicalJson: validated.canonicalJson,
            displayName: existingFile.displayName,
            relativePath: existingFile.relativePath,
            sourceChatId: existingFile.sourceChatId,
            runId: ctx.runId ?? null,
          });
          if (!committed.ok) {
            return committed;
          }
          return {
            ok: true as const,
            data: {
              file: committed.data.file,
              version: committed.data.version,
              document: nextDocument,
              previousVersionNumber: latest.versionNumber,
            },
          };
        }),
      );
    });

  const prepareExport: StudioDocumentOpsService["prepareExport"] = (ctx, rawRequest) =>
    Effect.gen(function* () {
      const parsed = decodeExportRequest(rawRequest);
      if (Option.isNone(parsed)) {
        return failDocOp("invalid_payload", "Invalid document export request.");
      }
      const req = parsed.value;
      if (!isSafeIdSegment(req.fileId)) {
        return failDocOp("invalid_payload", "Invalid Studio file identifier.");
      }

      return yield* fileLock(
        ctx.scope,
        req.fileId,
        Effect.gen(function* () {
          const loaded = yield* readDocumentUnlocked(ctx.scope, req.fileId, req.versionNumber);
          if (!loaded.ok) {
            return loaded;
          }
          const { file, version, document } = loaded.data;

          const handler = registry.get(document.kind);
          if (handler?.prepareExport !== undefined) {
            const renderThunk = yield* handler.prepareExport({
              scope: ctx.scope,
              document,
              file,
              version,
              format: req.format,
              ...(req.chartId !== undefined ? { chartId: req.chartId } : {}),
              store,
              directories,
            });
            if (renderThunk !== undefined) {
              return { ok: true as const, render: renderThunk };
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
              store,
              directories,
            });
            if (custom !== undefined) {
              return { ok: true as const, render: () => Effect.succeed(custom) };
            }
          }

          const stem = sanitizeDocumentFileStem(document.title);
          if (req.format === "json") {
            const contentUtf8 = canonicalJsonStringify(document);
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
            return { ok: true as const, render: () => Effect.succeed(result) };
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
            return { ok: true as const, render: () => Effect.succeed(result) };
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

  const execute: StudioDocumentOpsService["execute"] = (ctx, rawRequest) =>
    Effect.gen(function* () {
      if (!isPlainRecord(rawRequest) || typeof rawRequest.operation !== "string") {
        return failDocOp("invalid_payload", "Document request must specify a valid operation.");
      }
      const { operation, ...rest } = rawRequest;
      switch (operation) {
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
        case "export": {
          const res = yield* exportDocument(ctx, rest);
          return res.ok ? { ok: true as const, operation: "export" as const, data: res.data } : res;
        }
        default:
          return failDocOp("invalid_payload", `Unsupported document operation "${operation}".`);
      }
    });

  return {
    registry,
    createDocument,
    readDocument,
    patchDocument,
    prepareExport,
    exportDocument,
    execute,
  };
};
