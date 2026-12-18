/**
 * Shared, Studio-agnostic types and Viewer Registry for the read-only
 * File Preview Shell (`apps/desktop/src/renderer/components/file-preview/`).
 * Plain TypeScript — ZERO Effect imports, ZERO pdfjs-dist imports.
 */

export interface FilePreviewVersionOption {
  readonly versionNumber: number;
  readonly sizeBytes: number;
  readonly isLatest: boolean;
  readonly isInitial: boolean;
}

export type FilePreviewLoadedState =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | {
      readonly status: "ready";
      readonly versionId?: string | null;
      readonly bytes: Uint8Array;
      readonly companionPdfBytes?: Uint8Array;
      readonly sizeBytes: number;
      readonly mimeType: string;
    }
  | {
      readonly status: "error";
      readonly message: string;
    };

export interface FilePreviewSource {
  readonly id: string;
  readonly displayName: string;
  readonly subtitlePath?: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly activeVersionNumber?: number | null;
  readonly isHistorical?: boolean;
  readonly versions?: ReadonlyArray<FilePreviewVersionOption>;
  /** Source conversation status: non-null links to the chat; `deleted` shows a calm detached note. */
  readonly sourceChat?:
    | { readonly status: "active"; readonly chatId: string; readonly title: string | null }
    | { readonly status: "deleted"; readonly title: string | null }
    | null;
  readonly loaded: FilePreviewLoadedState;
}

const latestVersionNumber = (source: FilePreviewSource): number | null =>
  (source.versions ?? []).find((v) => v.isLatest)?.versionNumber ?? null;

/** The version the preview shows, or the latest when none was picked. */
export const previewActiveVersionNumber = (source: FilePreviewSource): number | null =>
  source.activeVersionNumber ?? latestVersionNumber(source);

/** Whether the preview shows an older version than the latest. */
export const isHistoricalPreview = (source: FilePreviewSource): boolean => {
  const latest = latestVersionNumber(source);
  return (
    source.isHistorical === true ||
    (latest !== null && previewActiveVersionNumber(source) !== latest)
  );
};

export interface FilePreviewActions {
  readonly onSelectVersion?: (versionNumber: number) => void;
  readonly onRestoreVersion?: (versionNumber: number) => Promise<boolean>;
  readonly onReveal?: () => Promise<void>;
  readonly onOpenExternal?: () => Promise<void>;
  readonly onSaveCopy?: () => Promise<void>;
  readonly onEditAsSheet?: () => Promise<void>;
  readonly onStartNewChat?: () => Promise<void>;
  readonly onOpenSourceChat?: (chatId: string) => void;
  readonly onClose: () => void;
}

export type RegisteredViewerKind =
  "pdf" | "pptx" | "xlsx" | "image" | "markdown" | "csv" | "code" | "text" | "unsupported";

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
  // SVG renders safely as source text rather than active markup.
  "svg",
]);

/**
 * Viewer Registry mapping file name/path + MIME type to a concrete read-only
 * viewer. Unsafe/binary formats fall back to the calm external-open card.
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
    ext === "pptx" ||
    normalizedMime === "application/vnd.openxmlformats-officedocument.presentationml.presentation"
  ) {
    return "pptx";
  }
  if (
    ext === "xlsx" ||
    normalizedMime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  ) {
    return "xlsx";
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
  viewer === "pdf" || viewer === "pptx" || viewer === "xlsx" || viewer === "image";
