/**
 * Pure, Effect-free helpers for Studio artifact URLs (`zeke-file://studio/...`)
 * and MIME / kind classification shared by Electron main, preload, and renderer.
 *
 * Security invariants:
 * - `readStudioFileUrl` strictly parses `zeke-file://studio/<artifactId>/<version>`
 *   with no userinfo, port, query, fragment, path traversal, or percent-decoding.
 * - `studioSafeServeMimeType` NEVER returns active markup (`text/html`,
 *   `image/svg+xml`, `application/xhtml+xml`, `text/javascript`) so serving a
 *   Studio artifact over `zeke-file://studio/...` can never execute script.
 */

export const studioFileHost = "studio";

const studioArtifactIdPattern = /^[A-Za-z0-9_-]{1,128}$/;
const positiveIntPattern = /^[1-9][0-9]{0,8}$/;

export interface ParsedStudioFileUrl {
  readonly artifactId: string;
  readonly versionNumber: number;
}

export const studioFileUrl = (artifactId: string, versionNumber: number): string =>
  `zeke-file://${studioFileHost}/${artifactId}/${versionNumber}`;

export const readStudioFileUrl = (address: string): ParsedStudioFileUrl | undefined => {
  if (address.includes("?") || address.includes("#") || address.includes("%")) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return undefined;
  }
  if (
    url.protocol !== "zeke-file:" ||
    url.hostname !== studioFileHost ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== ""
  ) {
    return undefined;
  }
  const parts = url.pathname.split("/");
  if (parts.length !== 3 || parts[0] !== "") {
    return undefined;
  }
  const artifactId = parts[1] ?? "";
  const versionSegment = parts[2] ?? "";
  if (!studioArtifactIdPattern.test(artifactId) || !positiveIntPattern.test(versionSegment)) {
    return undefined;
  }
  const versionNumber = Number.parseInt(versionSegment, 10);
  if (!Number.isSafeInteger(versionNumber) || versionNumber < 1) {
    return undefined;
  }
  // Reject any URL normalization tricks (`..`, `.`, leading zeros, extra slashes, etc.).
  if (address !== studioFileUrl(artifactId, versionNumber)) {
    return undefined;
  }
  return { artifactId, versionNumber };
};

export type StudioArtifactKind =
  "pdf" | "spreadsheet" | "presentation" | "image" | "markdown" | "csv" | "code" | "text" | "other";

const extensionOf = (filePath: string): string => {
  const base = filePath.split(/[\\/]/).at(-1) ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
};

const extensionToMime: Readonly<Record<string, string>> = {
  pdf: "application/pdf",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/vnd.ms-excel",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ppt: "application/vnd.ms-powerpoint",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  md: "text/markdown",
  markdown: "text/markdown",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  txt: "text/plain",
  json: "application/json",
  yaml: "text/yaml",
  yml: "text/yaml",
  xml: "application/xml",
  html: "text/html",
  htm: "text/html",
  css: "text/css",
  js: "text/javascript",
  mjs: "text/javascript",
  ts: "text/typescript",
  tsx: "text/typescript",
  py: "text/x-python",
  sql: "text/x-sql",
  sh: "text/x-shellscript",
  zip: "application/zip",
};

export const studioMimeTypeForPath = (filePath: string): string =>
  extensionToMime[extensionOf(filePath)] ?? "application/octet-stream";

/**
 * Strict allowlist of MIME types safe to return directly on `zeke-file://studio/...`.
 * Active markup (HTML, SVG, XML, JS) always downgrades to `application/octet-stream`.
 */
const safeServeMimeTypes = new Set<string>([
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "text/markdown",
  "text/csv",
  "text/tab-separated-values",
  "text/plain",
  "application/json",
]);

export const studioSafeServeMimeType = (mimeType: string): string =>
  safeServeMimeTypes.has(mimeType) ? mimeType : "application/octet-stream";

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
  "css",
  "html",
  "xml",
]);

export const studioArtifactKindForPath = (filePath: string): StudioArtifactKind => {
  const ext = extensionOf(filePath);
  if (ext === "pdf") return "pdf";
  if (ext === "xlsx" || ext === "xls") return "spreadsheet";
  if (ext === "pptx" || ext === "ppt") return "presentation";
  if (ext === "png" || ext === "jpg" || ext === "jpeg" || ext === "gif" || ext === "webp") {
    return "image";
  }
  if (ext === "md" || ext === "markdown") return "markdown";
  if (ext === "csv" || ext === "tsv") return "csv";
  if (codeExtensions.has(ext)) return "code";
  if (ext === "txt" || ext === "log") return "text";
  return "other";
};
