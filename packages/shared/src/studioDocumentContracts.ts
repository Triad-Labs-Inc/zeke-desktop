import type { StudioChartSpec } from "./studioCharts.ts";

/**
 * Pure, Effect-free shared document operation contracts, bounded limits,
 * asset-reference guards, and canonical tool schemas for Agentic Studio.
 *
 * Lowercase filename so Electron renderer, preload, runner, and Main can all
 * share exact constants and types without pulling Effect into the renderer.
 */

export const studioDocumentSchemaVersion = 1 as const;

export const studioDocumentKinds = ["slides", "sheets"] as const;
export type StudioDocumentKind = (typeof studioDocumentKinds)[number];

export const studioDocumentElementKinds = [
  "text",
  "shape",
  "image",
  "table",
  "chart",
  "cell_range",
] as const;
export type StudioDocumentElementKind = (typeof studioDocumentElementKinds)[number];

export const studioDocumentExportFormats = ["json", "svg", "pdf", "pptx", "xlsx", "csv"] as const;
export type StudioDocumentExportFormat = (typeof studioDocumentExportFormats)[number];

export const studioDocumentFailureCodes = [
  "invalid_payload",
  "version_conflict",
  "unauthorized_asset",
  "not_found",
  "unsupported_format",
  "limit_exceeded",
  "storage_error",
] as const;
export type StudioDocumentFailureCode = (typeof studioDocumentFailureCodes)[number];

export const studioMaxDocumentBytes = 10 * 1024 * 1024;
export const studioMaxDocumentPatchOps = 200;
export const studioMaxDocumentElements = 2_000;
export const studioMaxDocumentCharts = 64;
export const studioMaxDocumentAssets = 256;
export const studioMaxDocumentTitleLength = 200;
export const studioMaxDocumentIdLength = 128;

const safeDocumentIdPattern = /^[A-Za-z0-9_.:-]{1,128}$/;
const safeLibraryFileIdPattern = /^[A-Za-z0-9_-]{1,128}$/;
const disallowedUriSchemePattern = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

export const isSafeDocumentId = (value: unknown): boolean =>
  typeof value === "string" && safeDocumentIdPattern.test(value) && value.isWellFormed();

/**
 * Rejects any string that looks like a host filesystem path, relative traversal,
 * or URI scheme (`file:`, `http:`, `https:`, `data:`, `javascript:`, etc.) so
 * document assets can ONLY reference a scoped Studio `libraryFileId`.
 */
export const isSafeLibraryAssetFileId = (value: unknown): value is string => {
  if (typeof value !== "string" || !value.isWellFormed()) {
    return false;
  }
  if (
    value.includes("/") ||
    value.includes("\\") ||
    value.includes("..") ||
    value.includes("\0") ||
    disallowedUriSchemePattern.test(value)
  ) {
    return false;
  }
  return safeLibraryFileIdPattern.test(value);
};

export const defaultExtensionForDocumentKind = (kind: StudioDocumentKind): string =>
  kind === "slides" ? ".slides.json" : ".sheets.json";

export const defaultMimeTypeForDocumentKind = (_kind: StudioDocumentKind): string =>
  "application/json";

export const sanitizeDocumentFileStem = (title: string): string => {
  const withoutControls = Array.from(title.trim(), (ch) =>
    ch.charCodeAt(0) < 0x20 ? "-" : ch,
  ).join("");
  const cleaned = withoutControls
    .replaceAll(/[<>:"/\\|?*]+/g, "-")
    .replaceAll(/\s+/g, "-")
    .replaceAll(/-+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, 80);
  return cleaned.length > 0 ? cleaned : "untitled";
};

export const defaultRelativePathForDocument = (kind: StudioDocumentKind, title: string): string =>
  `${sanitizeDocumentFileStem(title)}${defaultExtensionForDocumentKind(kind)}`;

export interface StudioDocumentAssetRef {
  readonly assetId: string;
  readonly libraryFileId: string;
  readonly mimeType?: string;
  readonly alt?: string;
}

export interface StudioDocumentElement {
  readonly id: string;
  readonly kind: StudioDocumentElementKind;
  readonly assetId?: string;
  readonly chartId?: string;
  readonly chart?: StudioChartSpec;
  readonly content?: string;
  readonly props?: Readonly<Record<string, unknown>>;
}

export interface StudioDocumentEnvelope {
  readonly schemaVersion: typeof studioDocumentSchemaVersion;
  readonly kind: StudioDocumentKind;
  readonly docId: string;
  readonly title: string;
  readonly elements: ReadonlyArray<StudioDocumentElement>;
  readonly assets: ReadonlyArray<StudioDocumentAssetRef>;
  readonly charts: ReadonlyArray<StudioChartSpec>;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly body?: Readonly<Record<string, unknown>>;
}

export type StudioDocumentPatchOp =
  | { readonly op: "set_title"; readonly title: string }
  | {
      readonly op: "upsert_element";
      readonly element: StudioDocumentElement;
      readonly index?: number;
    }
  | { readonly op: "remove_element"; readonly elementId: string }
  | { readonly op: "reorder_elements"; readonly elementIds: ReadonlyArray<string> }
  | { readonly op: "upsert_chart"; readonly chart: StudioChartSpec }
  | { readonly op: "remove_chart"; readonly chartId: string }
  | { readonly op: "upsert_asset"; readonly asset: StudioDocumentAssetRef }
  | { readonly op: "remove_asset"; readonly assetId: string }
  | { readonly op: "replace_body"; readonly body: Readonly<Record<string, unknown>> };

export interface StudioDocumentVersionMeta {
  readonly versionId: string;
  readonly versionNumber: number;
}

export interface StudioDocumentCreateRequest {
  readonly kind: StudioDocumentKind;
  readonly title: string;
  readonly relativePath?: string;
  readonly initialDocument?: StudioDocumentEnvelope;
  readonly initialBody?: Readonly<Record<string, unknown>>;
  readonly chatId?: string;
}

export interface StudioDocumentReadRequest {
  readonly fileId: string;
  readonly versionNumber?: number;
}

export interface StudioDocumentPatchRequest {
  readonly fileId: string;
  readonly expectedBaseVersionId?: string;
  readonly expectedBaseVersionNumber?: number;
  readonly ops: ReadonlyArray<StudioDocumentPatchOp>;
}

export interface StudioDocumentExportRequest {
  readonly fileId: string;
  readonly format: StudioDocumentExportFormat;
  readonly versionNumber?: number;
  readonly chartId?: string;
}

export type StudioDocumentOpRequest =
  | ({ readonly operation: "create" } & StudioDocumentCreateRequest)
  | ({ readonly operation: "read" } & StudioDocumentReadRequest)
  | ({ readonly operation: "patch" } & StudioDocumentPatchRequest)
  | ({ readonly operation: "export" } & StudioDocumentExportRequest);

export interface StudioDocumentExportResult {
  readonly fileId: string;
  readonly versionId: string;
  readonly versionNumber: number;
  readonly format: StudioDocumentExportFormat;
  readonly mimeType: string;
  readonly fileName: string;
  readonly encoding?: "utf8" | "base64";
  readonly contentUtf8?: string;
  readonly contentBase64?: string;
  readonly byteLength: number;
}

export interface StudioDocumentOpFailure {
  readonly ok: false;
  readonly error: StudioDocumentFailureCode;
  readonly message: string;
  readonly latestVersion?: StudioDocumentVersionMeta;
}

export const studioDocumentToolNames = {
  create: "studio_document_create",
  read: "studio_document_read",
  patch: "studio_document_patch",
  export: "studio_document_export",
} as const;

export type StudioDocumentToolName =
  (typeof studioDocumentToolNames)[keyof typeof studioDocumentToolNames];

export interface StudioDocumentToolSchema {
  readonly name: StudioDocumentToolName;
  readonly operation: StudioDocumentOpRequest["operation"];
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

/**
 * Provider-agnostic JSON-Schema tool definitions exposed identically to every
 * Studio harness (`claude-code`, `codex`, `antigravity`, `fake`).
 */
export const studioDocumentToolSchemas: ReadonlyArray<StudioDocumentToolSchema> = [
  {
    name: studioDocumentToolNames.create,
    operation: "create",
    description: "Create a new scoped Studio document (slides or sheets) in the workspace library.",
    inputSchema: {
      type: "object",
      required: ["kind", "title"],
      additionalProperties: false,
      properties: {
        kind: { type: "string", enum: [...studioDocumentKinds] },
        title: { type: "string", minLength: 1, maxLength: studioMaxDocumentTitleLength },
        relativePath: { type: "string", minLength: 1, maxLength: 512 },
        initialDocument: { type: "object" },
        initialBody: { type: "object" },
        chatId: { type: "string", minLength: 1, maxLength: studioMaxDocumentIdLength },
      },
    },
  },
  {
    name: studioDocumentToolNames.read,
    operation: "read",
    description:
      "Read a scoped Studio document and its version metadata from the workspace library.",
    inputSchema: {
      type: "object",
      required: ["fileId"],
      additionalProperties: false,
      properties: {
        fileId: { type: "string", minLength: 1, maxLength: studioMaxDocumentIdLength },
        versionNumber: { type: "integer", minimum: 1 },
      },
    },
  },
  {
    name: studioDocumentToolNames.patch,
    operation: "patch",
    description:
      "Atomically patch a scoped Studio document using base-version optimistic concurrency.",
    inputSchema: {
      type: "object",
      required: ["fileId", "ops"],
      additionalProperties: false,
      properties: {
        fileId: { type: "string", minLength: 1, maxLength: studioMaxDocumentIdLength },
        expectedBaseVersionId: {
          type: "string",
          minLength: 1,
          maxLength: studioMaxDocumentIdLength,
        },
        expectedBaseVersionNumber: { type: "integer", minimum: 1 },
        ops: {
          type: "array",
          minLength: 1,
          maxLength: studioMaxDocumentPatchOps,
          items: { type: "object" },
        },
      },
    },
  },
  {
    name: studioDocumentToolNames.export,
    operation: "export",
    description: "Export a scoped Studio document or embedded chart in a supported format.",
    inputSchema: {
      type: "object",
      required: ["fileId", "format"],
      additionalProperties: false,
      properties: {
        fileId: { type: "string", minLength: 1, maxLength: studioMaxDocumentIdLength },
        format: { type: "string", enum: [...studioDocumentExportFormats] },
        versionNumber: { type: "integer", minimum: 1 },
        chartId: { type: "string", minLength: 1, maxLength: studioMaxDocumentIdLength },
      },
    },
  },
];
