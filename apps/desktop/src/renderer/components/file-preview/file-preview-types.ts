/**
 * Shared, Studio-agnostic types and Viewer Registry for the read-only
 * File Preview Shell (`apps/desktop/src/renderer/components/file-preview/`).
 * Designed to serve Studio, Chat attachments, and Docs without requiring
 * version history or Studio-specific types.
 */

export interface FilePreviewVersionOption {
  readonly versionNumber: number;
  readonly sizeBytes: number;
  readonly isLatest: boolean;
  readonly isInitial: boolean;
}

export type FilePreviewBytesResult =
  | {
      readonly ok: true;
      readonly bytes: Uint8Array;
      readonly companionPdfBytes?: Uint8Array;
    }
  | {
      readonly ok: false;
      readonly message: string;
    };

export interface FilePreviewSource {
  readonly id: string;
  readonly displayName: string;
  /** Optional subtitle path (e.g. relative path inside a Studio chat folder). */
  readonly subtitlePath?: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  /** Optional version number for versioned files (omitted for unversioned Chat/Docs files). */
  readonly activeVersionNumber?: number;
  readonly versions?: ReadonlyArray<FilePreviewVersionOption>;
  /** Direct image URL (e.g. `zeke-file://...`); if omitted, images load via `readBytes`. */
  readonly imageUrl?: string;
  readonly readBytes?: (id: string, versionNumber?: number) => Promise<FilePreviewBytesResult>;
}

export interface FilePreviewActions {
  readonly onSelectVersion?: (versionNumber: number) => void;
  readonly onRestoreVersion?: (versionNumber: number) => Promise<boolean>;
  readonly onReveal?: () => Promise<void>;
  readonly onOpenExternal?: () => Promise<void>;
  readonly onSaveCopy?: () => Promise<void>;
  readonly onOpenConversation?: () => void;
  readonly onClose: () => void;
}

export type RegisteredViewerKind =
  "pdf" | "xlsx" | "pptx" | "image" | "markdown" | "csv" | "code" | "text" | "unsupported";

const extensionOf = (filePath: string): string => {
  const base = filePath.split(/[\\/]/).at(-1) ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
};

const safeImageExtensions = new Set(["png", "jpg", "jpeg", "gif", "webp"]);
const safeImageMimes = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

const codeExtensions = new Set([
  "ts",
  "tsx",
  "js",
  "mjs",
  "cjs",
  "jsx",
  "py",
  "rs",
  "go",
  "rb",
  "java",
  "c",
  "cc",
  "cpp",
  "h",
  "hpp",
  "cs",
  "swift",
  "kt",
  "sql",
  "sh",
  "bash",
  "zsh",
  "json",
  "yaml",
  "yml",
  "toml",
  "xml",
  "html",
  "css",
]);

/**
 * Viewer Registry mapping file name/path + MIME type to a concrete read-only viewer.
 * Only `.xlsx` and `.pptx` OOXML archives enter the sandboxed Office worker;
 * legacy binary `.xls` / `.ppt` gracefully fall back to the external-open card.
 */
export const resolveRegisteredViewer = (
  mimeType: string,
  fileNameOrPath: string,
): RegisteredViewerKind => {
  const ext = extensionOf(fileNameOrPath);
  const normalizedMime = mimeType.toLowerCase().split(";")[0]?.trim() ?? "";

  if (ext === "pdf" || normalizedMime === "application/pdf") {
    return "pdf";
  }
  if (
    ext === "xlsx" ||
    normalizedMime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  ) {
    return "xlsx";
  }
  if (
    ext === "pptx" ||
    normalizedMime === "application/vnd.openxmlformats-officedocument.presentationml.presentation"
  ) {
    return "pptx";
  }
  if (safeImageExtensions.has(ext) || safeImageMimes.has(normalizedMime)) {
    return "image";
  }
  if (ext === "md" || ext === "markdown" || normalizedMime === "text/markdown") {
    return "markdown";
  }
  if (
    ext === "csv" ||
    ext === "tsv" ||
    normalizedMime === "text/csv" ||
    normalizedMime === "text/tab-separated-values"
  ) {
    return "csv";
  }
  if (codeExtensions.has(ext) || normalizedMime === "application/json") {
    return "code";
  }
  if (ext === "txt" || ext === "log" || normalizedMime === "text/plain") {
    return "text";
  }
  return "unsupported";
};

export const viewerSupportsZoom = (viewer: RegisteredViewerKind): boolean =>
  viewer === "pdf" || viewer === "image" || viewer === "pptx" || viewer === "xlsx";
