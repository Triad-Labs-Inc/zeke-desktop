import {
  canonicalJsonStringify,
  isSafeDocumentId,
  isSafeLibraryAssetFileId,
  type StudioChartSpec,
  type StudioDocumentDiagnostics,
  type StudioDocumentElement,
  type StudioDocumentEnvelope,
  type StudioDocumentExportFormat,
  type StudioDocumentExportResult,
  type StudioDocumentFailureCode,
  type StudioDocumentKind,
  type StudioDocumentOpFailureWire,
  type StudioDocumentOpResult,
  type StudioDocumentPatchOp,
  type StudioDocumentPreviewRequest,
  type StudioDocumentPreviewResult,
  type StudioDocumentValidationIssue,
  type StudioLibraryFile,
  type StudioLibraryFileVersion,
  studioDocumentKinds,
  studioMaxDocumentAssets,
  studioMaxDocumentBytes,
  studioMaxDocumentCharts,
  studioMaxDocumentElements,
  studioMaxDocumentPatchOps,
  studioMaxDocumentValidationIssues,
  type StudioScope,
  validateStudioChartSpec,
} from "@zeke/shared";
import { Effect } from "effect";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, rm } from "node:fs/promises";
import { lstatIfExists, readContainedBytesAsync } from "../../studio/fsHelpers.ts";
import { assertContainedPath } from "../../studio/pathContainment.ts";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import type { StudioDirectoriesService } from "./StudioDirectories.ts";
import { makeStudioBoardHandler } from "./studioBoardHandler.ts";
import { makeStudioDocHandler } from "./studioDocHandler.ts";
import { resolveContainedLibraryFile } from "./studioPreviewReader.ts";

/**
 * Pure structural validation, patch application, handler registry, and
 * contained staging/reading helpers for `studioDocumentOps.ts`.
 */

export interface StudioDocumentKindHandler {
  readonly kind: StudioDocumentKind;
  /**
   * The declared assets the document still shows. A save keeps these even
   * when their library file is gone and drops any other whose file is gone,
   * so it never fails over a deleted picture.
   */
  readonly shownAssetIds?: (document: StudioDocumentEnvelope) => ReadonlySet<string>;
  readonly validateEnvelope?: (
    document: StudioDocumentEnvelope,
  ) => { readonly ok: true } | StudioDocumentOpFailureWire;
  /** The file's text; canonical JSON on one line without it. */
  readonly serialize?: (document: StudioDocumentEnvelope) => string;
  readonly computeDiagnostics?: (
    document: StudioDocumentEnvelope,
  ) => StudioDocumentDiagnostics | undefined;
  readonly prepareEnvelope?: (args: {
    readonly scope: StudioScope;
    readonly document: StudioDocumentEnvelope;
    readonly store: StudioStoreService;
    readonly directories: StudioDirectoriesService;
  }) => Effect.Effect<
    { readonly ok: true; readonly document: StudioDocumentEnvelope } | StudioDocumentOpFailureWire
  >;
  readonly applyKindPatch?: (args: {
    readonly scope: StudioScope;
    readonly base: StudioDocumentEnvelope;
    readonly next: StudioDocumentEnvelope;
    readonly ops: ReadonlyArray<StudioDocumentPatchOp>;
    readonly store: StudioStoreService;
    readonly directories: StudioDirectoriesService;
  }) => Effect.Effect<
    { readonly ok: true; readonly document: StudioDocumentEnvelope } | StudioDocumentOpFailureWire
  >;
  readonly preparePreview?: (args: {
    readonly scope: StudioScope;
    readonly document: StudioDocumentEnvelope;
    readonly file: StudioLibraryFile;
    readonly version: StudioLibraryFileVersion;
    readonly request: StudioDocumentPreviewRequest;
    readonly store: StudioStoreService;
    readonly directories: StudioDirectoriesService;
  }) => Effect.Effect<
    (() => Effect.Effect<StudioDocumentOpResult<StudioDocumentPreviewResult>>) | undefined
  >;
  readonly prepareExport?: (args: {
    readonly scope: StudioScope;
    readonly document: StudioDocumentEnvelope;
    readonly file: StudioLibraryFile;
    readonly version: StudioLibraryFileVersion;
    readonly format: StudioDocumentExportFormat;
    readonly chartId?: string;
    readonly sheetId?: string;
    readonly store: StudioStoreService;
    readonly directories: StudioDirectoriesService;
  }) => Effect.Effect<
    (() => Effect.Effect<StudioDocumentOpResult<StudioDocumentExportResult>>) | undefined
  >;
  readonly exportDocument?: (args: {
    readonly scope: StudioScope;
    readonly document: StudioDocumentEnvelope;
    readonly file: StudioLibraryFile;
    readonly version: StudioLibraryFileVersion;
    readonly format: StudioDocumentExportFormat;
    readonly chartId?: string;
    readonly sheetId?: string;
    readonly store: StudioStoreService;
    readonly directories: StudioDirectoriesService;
  }) => Effect.Effect<StudioDocumentOpResult<StudioDocumentExportResult> | undefined>;
}

export interface StudioDocumentHandlerRegistry {
  readonly register: (handler: StudioDocumentKindHandler) => void;
  readonly get: (kind: StudioDocumentKind) => StudioDocumentKindHandler | undefined;
}

export const makeStudioDocumentHandlerRegistry = (
  initial: ReadonlyArray<StudioDocumentKindHandler> = [],
): StudioDocumentHandlerRegistry => {
  const handlers = new Map<StudioDocumentKind, StudioDocumentKindHandler>([
    ["slides", { kind: "slides" }],
    ["sheets", { kind: "sheets" }],
    ["doc", makeStudioDocHandler()],
    ["whiteboard", makeStudioBoardHandler()],
  ]);
  for (const handler of initial) {
    handlers.set(handler.kind, handler);
  }
  return {
    register: (handler) => {
      handlers.set(handler.kind, handler);
    },
    get: (kind) => handlers.get(kind),
  };
};

export const failDocOp = (
  error: StudioDocumentFailureCode,
  message: string,
  latestVersion?: { readonly versionId: string; readonly versionNumber: number },
  validationIssues?: ReadonlyArray<StudioDocumentValidationIssue>,
): StudioDocumentOpFailureWire => ({
  ok: false,
  error,
  message,
  ...(latestVersion !== undefined ? { latestVersion } : {}),
  ...(validationIssues !== undefined && validationIssues.length > 0
    ? { validationIssues: validationIssues.slice(0, studioMaxDocumentValidationIssues) }
    : {}),
});

const formatSingleValidationIssue = (issue: StudioDocumentValidationIssue): string =>
  issue.path.length > 0 ? `${issue.path}: ${issue.message}` : issue.message;

/**
 * Formats all collected structural validation issues into one failure response
 * (bounded to `studioMaxDocumentValidationIssues`) so callers can fix every
 * schema error in a single round-trip instead of probing one issue at a time.
 */
export const formatValidationFailure = (
  issues: ReadonlyArray<StudioDocumentValidationIssue>,
  fallback: string,
  guideHint?: string,
): StudioDocumentOpFailureWire => {
  if (issues.length === 0) {
    return failDocOp(
      "invalid_payload",
      guideHint !== undefined ? `${fallback} ${guideHint}` : fallback,
    );
  }
  const error: StudioDocumentFailureCode = issues.some((i) => i.code === "unauthorized_asset")
    ? "unauthorized_asset"
    : issues.some((i) => i.code === "limit_exceeded")
      ? "limit_exceeded"
      : (issues[0]?.code ?? "invalid_payload");

  // Surface issues matching the highest-severity top-level code first so they
  // are never truncated away when a payload also has >20 lower-severity issues.
  const prioritized =
    error === "invalid_payload"
      ? issues
      : [...issues.filter((i) => i.code === error), ...issues.filter((i) => i.code !== error)];
  const bounded = prioritized.slice(0, studioMaxDocumentValidationIssues);

  let summary: string;
  if (issues.length === 1) {
    summary = formatSingleValidationIssue(bounded[0]!);
  } else {
    const shown = bounded.slice(0, 6).map(formatSingleValidationIssue).join("; ");
    const remaining = issues.length - Math.min(issues.length, 6);
    summary =
      remaining > 0
        ? `Found ${issues.length} validation issues: ${shown} (+${remaining} more in validationIssues).`
        : `Found ${issues.length} validation issues: ${shown}.`;
  }
  const message = guideHint !== undefined ? `${summary} ${guideHint}` : summary;
  return failDocOp(error, message, undefined, bounded);
};

export const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const isSafeDocumentRelativePath = (relativePath: string): boolean => {
  if (
    relativePath.length === 0 ||
    relativePath.length > 512 ||
    relativePath.includes("\0") ||
    relativePath.includes("\\") ||
    relativePath.startsWith("/") ||
    /^[A-Za-z]:/.test(relativePath)
  ) {
    return false;
  }
  const segments = relativePath.split("/");
  return segments.every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
};

export const readContainedUtf8Async = async (
  filePath: string,
  containmentRoot: string,
  maxBytes: number,
): Promise<
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly error: "limit_exceeded" | "storage_error" }
> => {
  const read = await readContainedBytesAsync(filePath, containmentRoot, maxBytes);
  return read.ok ? { ok: true, text: read.bytes.toString("utf8") } : read;
};

export const stageCanonicalDocumentAsync = (args: {
  readonly stagingDir: string;
  readonly studioRoot: string;
  readonly canonicalJson: string;
}): Promise<{
  readonly tmpAbs: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}> =>
  stageVerifiedBytesAsync({
    stagingDir: args.stagingDir,
    studioRoot: args.studioRoot,
    bytes: Buffer.from(args.canonicalJson, "utf8"),
    tmpPrefix: ".doc-stage-",
    tmpExtension: ".json",
  });

/** Writes `bytes` to a new owner-only file in `stagingDir` (`O_EXCL | O_NOFOLLOW`) and fsyncs it. */
export const stageVerifiedBytesAsync = async (args: {
  readonly stagingDir: string;
  readonly studioRoot: string;
  readonly bytes: Uint8Array;
  readonly tmpPrefix: string;
  readonly tmpExtension: string;
}): Promise<{
  readonly tmpAbs: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}> => {
  const buf = args.bytes;
  const sha256 = createHash("sha256").update(buf).digest("hex");
  const tmpName = `${args.tmpPrefix}${randomUUID()}${args.tmpExtension}`;
  const tmpAbs = assertContainedPath(args.stagingDir, tmpName, {
    allowNonExistent: true,
    rejectSymlinks: true,
  });
  assertContainedPath(args.studioRoot, tmpAbs, {
    allowNonExistent: true,
    rejectSymlinks: true,
  });
  const flags =
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  const handle = await open(tmpAbs, flags, 0o600);
  let closed = false;
  try {
    let offset = 0;
    while (offset < buf.byteLength) {
      const { bytesWritten } = await handle.write(buf, offset, buf.byteLength - offset);
      if (bytesWritten <= 0) {
        throw new Error("Short write while staging Studio file.");
      }
      offset += bytesWritten;
    }
    await handle.sync();
    await handle.close();
    closed = true;
    assertContainedPath(args.studioRoot, tmpAbs, { rejectSymlinks: true });
    return { tmpAbs, sha256, sizeBytes: buf.byteLength };
  } catch (err) {
    if (!closed) {
      await handle.close().catch(() => undefined);
    }
    await rm(tmpAbs, { force: true }).catch(() => undefined);
    throw err;
  }
};

const studioMaxJsonDepth = 16;
const studioMaxJsonNodes = 20_000;
const strictlyValidatedBodyKeys: Readonly<Record<StudioDocumentKind, string>> = {
  sheets: "workbook",
  slides: "deck",
  doc: "snapshot",
  whiteboard: "items",
};
const forbiddenUriSchemeRegex = /^\s*(?:file|https?|data|javascript|vbscript|blob|ftp):/i;
const forbiddenHostOrTraversalPathRegex =
  /(?:^\s*(?:\/[^\s]|~\/|\\\\|[A-Za-z]:[\\/])|(?:^|[\\/])\.\.(?:[\\/]|$)|\0)/;
const delimitedReferenceKeyPattern =
  /(?:^|[_-])(?:src|href|url|uri|path|filepath|image|img|media|backgroundimage|icon|logo)s?$/i;
const camelReferenceKeyPattern =
  /(?:Src|SRC|Href|HREF|Url|URL|Uri|URI|Path|PATH|FilePath|Image|Img|IMG|Media|BackgroundImage|Icon|Logo)s?$/;
const isReferenceKey = (key: string): boolean =>
  delimitedReferenceKeyPattern.test(key) || camelReferenceKeyPattern.test(key);
const assetIdKeyPattern = /(?:^|[_-]|[a-z0-9])asset[_-]?ids?$/i;
const libraryFileIdKeyPattern = /(?:^|[_-]|[a-z0-9])library[_-]?file[_-]?ids?$/i;
const hexColorPattern = /^#[0-9a-fA-F]{6}$/;

const scanUntrustedJsonTree = (
  root: unknown,
  seenAssetIds: ReadonlySet<string>,
  extraLibraryFileIds: Set<string>,
  state: { nodes: number },
): { readonly ok: true } | StudioDocumentOpFailureWire => {
  const walk = (
    value: unknown,
    depth: number,
    parentKey: string | null,
  ): { readonly ok: true } | StudioDocumentOpFailureWire => {
    if (depth > studioMaxJsonDepth) {
      return failDocOp(
        "limit_exceeded",
        `Document JSON nesting exceeds maximum depth of ${studioMaxJsonDepth}.`,
      );
    }
    state.nodes += 1;
    if (state.nodes > studioMaxJsonNodes) {
      return failDocOp(
        "limit_exceeded",
        `Document JSON structure exceeds maximum of ${studioMaxJsonNodes} nodes.`,
      );
    }
    if (typeof value === "string") {
      if (forbiddenUriSchemeRegex.test(value) || forbiddenHostOrTraversalPathRegex.test(value)) {
        return failDocOp(
          "unauthorized_asset",
          "Document fields cannot contain external URLs, data URIs, or host filesystem paths.",
        );
      }
      if (parentKey !== null) {
        if (libraryFileIdKeyPattern.test(parentKey)) {
          if (!isSafeLibraryAssetFileId(value)) {
            return failDocOp(
              "unauthorized_asset",
              `Invalid library file reference in field "${parentKey}".`,
            );
          }
          extraLibraryFileIds.add(value);
        } else if (assetIdKeyPattern.test(parentKey)) {
          if (!seenAssetIds.has(value)) {
            return failDocOp(
              "unauthorized_asset",
              `Field "${parentKey}" references undeclared asset "${value}".`,
            );
          }
        } else if (
          isReferenceKey(parentKey) &&
          value.length > 0 &&
          !hexColorPattern.test(value) &&
          !seenAssetIds.has(value)
        ) {
          return failDocOp(
            "unauthorized_asset",
            `Field "${parentKey}" must reference a declared workspace asset ID.`,
          );
        }
      }
      return { ok: true };
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        const res = walk(item, depth + 1, parentKey);
        if (!res.ok) {
          return res;
        }
      }
      return { ok: true };
    }
    if (isPlainRecord(value)) {
      for (const [k, v] of Object.entries(value)) {
        const res = walk(v, depth + 1, k);
        if (!res.ok) {
          return res;
        }
      }
      return { ok: true };
    }
    return { ok: true };
  };
  return walk(root, 0, null);
};

export const validateDocumentStructureAndSerialize = (
  doc: StudioDocumentEnvelope,
  registry: StudioDocumentHandlerRegistry,
):
  | {
      readonly ok: true;
      readonly canonicalJson: string;
      readonly byteLength: number;
      readonly extraLibraryFileIds: ReadonlySet<string>;
    }
  | StudioDocumentOpFailureWire => {
  if (!isSafeDocumentId(doc.docId)) {
    return failDocOp("invalid_payload", "Document identifier is invalid.");
  }
  if (doc.title.trim().length === 0) {
    return failDocOp("invalid_payload", "Document title cannot be empty.");
  }
  if (doc.elements.length > studioMaxDocumentElements) {
    return failDocOp(
      "limit_exceeded",
      `Document exceeds maximum of ${studioMaxDocumentElements} elements.`,
    );
  }
  if (doc.charts.length > studioMaxDocumentCharts) {
    return failDocOp(
      "limit_exceeded",
      `Document exceeds maximum of ${studioMaxDocumentCharts} charts.`,
    );
  }
  if (doc.assets.length > studioMaxDocumentAssets) {
    return failDocOp(
      "limit_exceeded",
      `Document exceeds maximum of ${studioMaxDocumentAssets} assets.`,
    );
  }

  const seenAssetIds = new Set<string>();
  for (const asset of doc.assets) {
    if (!isSafeDocumentId(asset.assetId)) {
      return failDocOp("invalid_payload", `Invalid asset identifier "${asset.assetId}".`);
    }
    if (seenAssetIds.has(asset.assetId)) {
      return failDocOp("invalid_payload", `Duplicate asset identifier "${asset.assetId}".`);
    }
    seenAssetIds.add(asset.assetId);
  }

  const seenChartIds = new Set<string>();
  for (const chart of doc.charts) {
    const chartCheck = validateStudioChartSpec(chart);
    if (!chartCheck.ok) {
      const issue = chartCheck.issues[0];
      return failDocOp(
        "invalid_payload",
        `Invalid chart specification${issue !== undefined ? ` (${issue.path}: ${issue.message})` : ""}.`,
      );
    }
    if (seenChartIds.has(chart.id)) {
      return failDocOp("invalid_payload", `Duplicate chart identifier "${chart.id}".`);
    }
    seenChartIds.add(chart.id);
  }

  // Pass 1: validate every element's ID and register all inline charts so element
  // ordering (including `reorder_elements`) never breaks valid `chartId` references.
  const seenElementIds = new Set<string>();
  let totalChartCount = doc.charts.length;
  for (const element of doc.elements) {
    if (!isSafeDocumentId(element.id)) {
      return failDocOp("invalid_payload", `Invalid element identifier "${element.id}".`);
    }
    if (seenElementIds.has(element.id)) {
      return failDocOp("invalid_payload", `Duplicate element identifier "${element.id}".`);
    }
    seenElementIds.add(element.id);
    if (element.chart !== undefined) {
      totalChartCount += 1;
      if (totalChartCount > studioMaxDocumentCharts) {
        return failDocOp(
          "limit_exceeded",
          `Document exceeds maximum of ${studioMaxDocumentCharts} charts.`,
        );
      }
      const chartCheck = validateStudioChartSpec(element.chart);
      if (!chartCheck.ok) {
        return failDocOp("invalid_payload", `Invalid inline chart on element "${element.id}".`);
      }
      if (seenChartIds.has(element.chart.id)) {
        return failDocOp("invalid_payload", `Duplicate chart identifier "${element.chart.id}".`);
      }
      seenChartIds.add(element.chart.id);
    }
  }

  // Pass 2: validate element chart/asset references and deep-scan props.
  const extraLibraryFileIds = new Set<string>();
  const scanState = { nodes: 0 };
  for (const element of doc.elements) {
    if (element.chartId !== undefined && !seenChartIds.has(element.chartId)) {
      return failDocOp(
        "invalid_payload",
        `Element "${element.id}" references unknown chart "${element.chartId}".`,
      );
    }
    if (element.assetId !== undefined && !seenAssetIds.has(element.assetId)) {
      return failDocOp(
        "unauthorized_asset",
        `Element "${element.id}" references undeclared asset "${element.assetId}".`,
      );
    }
    if (element.kind === "image" && element.assetId === undefined) {
      return failDocOp(
        "unauthorized_asset",
        `Image element "${element.id}" must reference an authorized workspace asset.`,
      );
    }
    if (element.props !== undefined) {
      const scanRes = scanUntrustedJsonTree(
        element.props,
        seenAssetIds,
        extraLibraryFileIds,
        scanState,
      );
      if (!scanRes.ok) {
        return scanRes;
      }
    }
  }

  const metaScan = scanUntrustedJsonTree(
    doc.metadata,
    seenAssetIds,
    extraLibraryFileIds,
    scanState,
  );
  if (!metaScan.ok) {
    return metaScan;
  }
  if (doc.body !== undefined) {
    // A workbook (`validateStudioSheetsWorkbook`) and a deck (`validateStudioSlidesDeck`)
    // are each validated by their kind's handler against a strict key allowlist,
    // with their own size limits and declared-asset checks, and rebuilt from the
    // keys they know. Scan only the other keys of `body` here, so a large workbook
    // or a richly formatted deck does not trip the 20k arbitrary-JSON-node cap.
    let bodyToScan: unknown = doc.body;
    const strictBodyKey = strictlyValidatedBodyKeys[doc.kind];
    if (isPlainRecord(doc.body) && strictBodyKey in doc.body) {
      const rest: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(doc.body)) {
        if (k === "__proto__" || k === "constructor" || k === "prototype") {
          return failDocOp("invalid_payload", "Document body contains a forbidden property name.");
        }
        if (k !== strictBodyKey) {
          rest[k] = v;
        }
      }
      bodyToScan = rest;
    }
    const bodyScan = scanUntrustedJsonTree(
      bodyToScan,
      seenAssetIds,
      extraLibraryFileIds,
      scanState,
    );
    if (!bodyScan.ok) {
      return bodyScan;
    }
  }

  const handler = registry.get(doc.kind);
  if (handler?.validateEnvelope !== undefined) {
    const handlerResult = handler.validateEnvelope(doc);
    if (!handlerResult.ok) {
      return handlerResult;
    }
  }

  let canonicalJson: string;
  try {
    canonicalJson = handler?.serialize?.(doc) ?? canonicalJsonStringify(doc);
  } catch {
    return failDocOp("invalid_payload", "Document payload cannot be serialized as JSON.");
  }
  const byteLength = Buffer.byteLength(canonicalJson, "utf8");
  if (byteLength > studioMaxDocumentBytes) {
    return failDocOp(
      "limit_exceeded",
      `Document exceeds the ${studioMaxDocumentBytes}-byte maximum size.`,
    );
  }
  return { ok: true, canonicalJson, byteLength, extraLibraryFileIds };
};

export const applyDocumentPatchOps = (
  base: StudioDocumentEnvelope,
  ops: ReadonlyArray<StudioDocumentPatchOp>,
):
  | { readonly ok: true; readonly document: StudioDocumentEnvelope }
  | StudioDocumentOpFailureWire => {
  if (ops.length === 0) {
    return failDocOp("invalid_payload", "Patch requires at least one operation.");
  }
  if (ops.length > studioMaxDocumentPatchOps) {
    return failDocOp(
      "limit_exceeded",
      `Patch exceeds maximum of ${studioMaxDocumentPatchOps} operations.`,
    );
  }

  let title = base.title;
  let elements: Array<StudioDocumentElement> = [...base.elements];
  let charts: Array<StudioChartSpec> = [...base.charts];
  let assets = [...base.assets];
  let body = base.body;

  for (const op of ops) {
    switch (op.op) {
      case "set_title": {
        if (op.title.trim().length === 0) {
          return failDocOp("invalid_payload", "Document title cannot be empty.");
        }
        title = op.title;
        break;
      }
      case "upsert_element": {
        if (!isSafeDocumentId(op.element.id)) {
          return failDocOp("invalid_payload", `Invalid element identifier "${op.element.id}".`);
        }
        const existingIdx = elements.findIndex((el) => el.id === op.element.id);
        if (existingIdx >= 0) {
          if (op.index !== undefined) {
            elements.splice(existingIdx, 1);
            elements.splice(Math.min(op.index, elements.length), 0, op.element);
          } else {
            elements[existingIdx] = op.element;
          }
        } else {
          if (elements.length + 1 > studioMaxDocumentElements) {
            return failDocOp(
              "limit_exceeded",
              `Document exceeds maximum of ${studioMaxDocumentElements} elements.`,
            );
          }
          const targetIdx =
            op.index !== undefined ? Math.min(op.index, elements.length) : elements.length;
          elements.splice(targetIdx, 0, op.element);
        }
        break;
      }
      case "remove_element": {
        const idx = elements.findIndex((el) => el.id === op.elementId);
        if (idx < 0) {
          return failDocOp("not_found", `Element "${op.elementId}" was not found.`);
        }
        elements.splice(idx, 1);
        break;
      }
      case "reorder_elements": {
        if (op.elementIds.length !== elements.length) {
          return failDocOp(
            "invalid_payload",
            "reorder_elements must list every existing element ID exactly once.",
          );
        }
        const byId = new Map<string, StudioDocumentElement>();
        for (const el of elements) {
          byId.set(el.id, el);
        }
        const reordered: Array<StudioDocumentElement> = [];
        const seen = new Set<string>();
        for (const id of op.elementIds) {
          if (seen.has(id)) {
            return failDocOp(
              "invalid_payload",
              `Duplicate element ID "${id}" in reorder_elements.`,
            );
          }
          const found = byId.get(id);
          if (found === undefined) {
            return failDocOp("invalid_payload", `Unknown element ID "${id}" in reorder_elements.`);
          }
          seen.add(id);
          reordered.push(found);
        }
        elements = reordered;
        break;
      }
      case "upsert_chart": {
        const chartCheck = validateStudioChartSpec(op.chart);
        if (!chartCheck.ok) {
          return failDocOp("invalid_payload", "Invalid chart specification in upsert_chart.");
        }
        const existingIdx = charts.findIndex((c) => c.id === op.chart.id);
        if (existingIdx >= 0) {
          charts[existingIdx] = chartCheck.value;
        } else {
          if (charts.length + 1 > studioMaxDocumentCharts) {
            return failDocOp(
              "limit_exceeded",
              `Document exceeds maximum of ${studioMaxDocumentCharts} charts.`,
            );
          }
          charts.push(chartCheck.value);
        }
        break;
      }
      case "remove_chart": {
        const idx = charts.findIndex((c) => c.id === op.chartId);
        if (idx < 0) {
          return failDocOp("not_found", `Chart "${op.chartId}" was not found.`);
        }
        charts.splice(idx, 1);
        break;
      }
      case "upsert_asset": {
        if (!isSafeDocumentId(op.asset.assetId)) {
          return failDocOp("invalid_payload", `Invalid asset identifier "${op.asset.assetId}".`);
        }
        const existingIdx = assets.findIndex((a) => a.assetId === op.asset.assetId);
        if (existingIdx >= 0) {
          assets[existingIdx] = op.asset;
        } else {
          if (assets.length + 1 > studioMaxDocumentAssets) {
            return failDocOp(
              "limit_exceeded",
              `Document exceeds maximum of ${studioMaxDocumentAssets} assets.`,
            );
          }
          assets.push(op.asset);
        }
        break;
      }
      case "remove_asset": {
        const idx = assets.findIndex((a) => a.assetId === op.assetId);
        if (idx < 0) {
          return failDocOp("not_found", `Asset "${op.assetId}" was not found.`);
        }
        assets.splice(idx, 1);
        break;
      }
      case "replace_body": {
        body = op.body;
        break;
      }
      case "merge_body": {
        // A doc's go through `changeDoc` (`studioDocumentOps.ts`).
        return failDocOp("invalid_payload", "Only a Zeke doc's edits can be merged in.");
      }
      default: {
        const exhaustive: never = op;
        void exhaustive;
        return failDocOp("invalid_payload", "Unsupported document patch operation.");
      }
    }
  }

  return {
    ok: true,
    document: {
      schemaVersion: base.schemaVersion,
      kind: base.kind,
      docId: base.docId,
      title,
      elements,
      assets,
      charts,
      metadata: base.metadata,
      ...(body !== undefined ? { body } : {}),
    },
  };
};

export const findChartInDocument = (
  doc: StudioDocumentEnvelope,
  chartId?: string,
): StudioChartSpec | undefined => {
  if (chartId !== undefined) {
    const top = doc.charts.find((c) => c.id === chartId);
    if (top !== undefined) {
      return top;
    }
    for (const el of doc.elements) {
      if (el.chart?.id === chartId) {
        return el.chart;
      }
    }
    return undefined;
  }
  if (doc.charts.length > 0) {
    return doc.charts[0];
  }
  for (const el of doc.elements) {
    if (el.chart !== undefined) {
      return el.chart;
    }
  }
  return undefined;
};

/** What an agent's patch of a doc is made of, for `applyStudioDocOps` alone to read. */
const docOpNames = ["replace_blocks", "insert_blocks", "delete_blocks"] as const;

export const classifyRawDocumentValidationFailure = (raw: unknown): StudioDocumentOpFailureWire => {
  if (isPlainRecord(raw)) {
    if (Array.isArray(raw.ops) && raw.ops.length > studioMaxDocumentPatchOps) {
      return failDocOp(
        "limit_exceeded",
        `Patch exceeds maximum of ${studioMaxDocumentPatchOps} operations.`,
      );
    }
    const initDoc = isPlainRecord(raw.initialDocument) ? raw.initialDocument : undefined;
    if (initDoc !== undefined) {
      if (Array.isArray(initDoc.elements) && initDoc.elements.length > studioMaxDocumentElements) {
        return failDocOp(
          "limit_exceeded",
          `Document exceeds maximum of ${studioMaxDocumentElements} elements.`,
        );
      }
      if (Array.isArray(initDoc.charts) && initDoc.charts.length > studioMaxDocumentCharts) {
        return failDocOp(
          "limit_exceeded",
          `Document exceeds maximum of ${studioMaxDocumentCharts} charts.`,
        );
      }
      if (Array.isArray(initDoc.assets) && initDoc.assets.length > studioMaxDocumentAssets) {
        return failDocOp(
          "limit_exceeded",
          `Document exceeds maximum of ${studioMaxDocumentAssets} assets.`,
        );
      }
    }
  }
  if (isPlainRecord(raw)) {
    if (
      Array.isArray(raw.ops) &&
      raw.ops.some((op) => isPlainRecord(op) && docOpNames.some((name) => name === op.op))
    ) {
      return failDocOp(
        "invalid_payload",
        `${docOpNames.join(", ")} change a doc only, and this file is not one.`,
      );
    }
    const kind = studioDocumentKinds.find((each) => each === raw.kind);
    if (kind !== undefined) {
      return failDocOp(
        "invalid_payload",
        `Invalid ${kind} document request payload. Call studio_document_guide({ kind: "${kind}" }) for the exact schema and examples.`,
      );
    }
  }
  return failDocOp("invalid_payload", "Invalid document operation payload.");
};

/**
 * Whether a library file is gone from this scope's own library: its record is
 * deleted, or its contained file is missing. Only a file this scope's own
 * library holds a record of can count as gone; one with no record here may be
 * another scope's and stays refused.
 */
export const isGoneFromOwnLibrary = (args: {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly scope: StudioScope;
  readonly libraryFileId: string;
}): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const { store, directories, scope, libraryFileId } = args;
    const record = yield* store
      .getLibraryFile(scope, libraryFileId, { includeDeleted: true })
      .pipe(Effect.orElseSucceed(() => undefined));
    if (record === undefined) {
      return false;
    }
    if (record.deletedAt !== null) {
      return true;
    }
    // `validateAttachmentRelativePath` refuses a missing leaf, so the gone
    // check walks the same containment with a missing tail allowed.
    const contained = yield* Effect.try(() =>
      assertContainedPath(directories.scopeDir(scope), record.storagePath, {
        allowNonExistent: true,
      }),
    ).pipe(Effect.orElseSucceed(() => undefined));
    return contained !== undefined && lstatIfExists(contained) === undefined;
  });

/**
 * The document without the declared assets nothing shows whose file is gone
 * from this scope's own library, so a save never fails over a deleted picture
 * and spends no patch operation on dropping it. Only a kind that says which
 * assets it shows drops any; an envelope element's asset counts as shown.
 * Only a declaration the base version already held is dropped: one the
 * request itself adds is still refused, so its sender learns the file is gone.
 */
export const dropGoneUnshownAssets = (args: {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly scope: StudioScope;
  readonly doc: StudioDocumentEnvelope;
  readonly baseAssets: StudioDocumentEnvelope["assets"];
  readonly shownAssetIds: ReadonlySet<string> | undefined;
}): Effect.Effect<StudioDocumentEnvelope> =>
  Effect.gen(function* () {
    const { store, directories, scope, doc, baseAssets, shownAssetIds } = args;
    if (shownAssetIds === undefined || baseAssets.length === 0) {
      return doc;
    }
    const baseLibraryFileIds = new Map(
      baseAssets.map((asset) => [asset.assetId, asset.libraryFileId]),
    );
    const elementAssetIds = new Set(doc.elements.flatMap((element) => element.assetId ?? []));
    const dropped = new Set<string>();
    for (const asset of doc.assets) {
      if (
        baseLibraryFileIds.get(asset.assetId) === asset.libraryFileId &&
        !shownAssetIds.has(asset.assetId) &&
        !elementAssetIds.has(asset.assetId) &&
        isSafeLibraryAssetFileId(asset.libraryFileId) &&
        (yield* isGoneFromOwnLibrary({
          store,
          directories,
          scope,
          libraryFileId: asset.libraryFileId,
        }))
      ) {
        dropped.add(asset.assetId);
      }
    }
    return dropped.size === 0
      ? doc
      : { ...doc, assets: doc.assets.filter((asset) => !dropped.has(asset.assetId)) };
  });

export const authorizeDocumentAssets = (args: {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly scope: StudioScope;
  readonly doc: StudioDocumentEnvelope;
  readonly extraLibraryFileIds: ReadonlySet<string>;
  /** Declared assets whose file may be gone from this scope's own library. */
  readonly shownAssetIds?: ReadonlySet<string>;
  readonly onStoreError?: (scope: StudioScope, error: StudioStoreError) => void;
}): Effect.Effect<{ readonly ok: true } | StudioDocumentOpFailureWire> =>
  Effect.gen(function* () {
    const { store, directories, scope, doc, extraLibraryFileIds, shownAssetIds, onStoreError } =
      args;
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
        const tolerated =
          check.error === "unauthorized_asset" &&
          isSafeLibraryAssetFileId(asset.libraryFileId) &&
          shownAssetIds?.has(asset.assetId) === true &&
          (yield* isGoneFromOwnLibrary({
            store,
            directories,
            scope,
            libraryFileId: asset.libraryFileId,
          }));
        if (!tolerated) {
          return check;
        }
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
