/**
 * Pure, Effect-free helpers for Studio file URLs (`zeke-file://studio/...`)
 * and MIME / file-kind classification shared by Electron main, preload,
 * renderer, and Hermes-compatible consumers.
 *
 * Security invariants:
 * - `readStudioFileUrl` strictly parses `zeke-file://studio/<fileId>/<version>`
 *   with no userinfo, port, query, fragment, path traversal, leading zeros,
 *   or percent-encoding.
 * - `studioSafeServeMimeType` NEVER returns active markup (`text/html`,
 *   `image/svg+xml`, `application/xhtml+xml`, `text/javascript`) so serving a
 *   Studio file over `zeke-file://studio/...` can never execute script.
 */

import { studioBoardExtension } from "./studioBoards.ts";
import { studioDocExtension } from "./studioDocs.ts";

export const studioFileScheme = "zeke-file";
export const studioFileHost = "studio";

const studioFileUrlPattern = /^zeke-file:\/\/studio\/([A-Za-z0-9_-]{1,128})\/([1-9][0-9]{0,8})$/;

export interface ParsedStudioFileUrl {
  readonly fileId: string;
  readonly versionNumber: number;
}

export const studioFileUrl = (fileId: string, versionNumber: number): string =>
  `${studioFileScheme}://${studioFileHost}/${fileId}/${versionNumber}`;

export const readStudioFileUrl = (address: string): ParsedStudioFileUrl | undefined => {
  const match = studioFileUrlPattern.exec(address);
  if (match === null) {
    return undefined;
  }
  const fileId = match[1];
  const versionSegment = match[2];
  if (fileId === undefined || versionSegment === undefined) {
    return undefined;
  }
  return { fileId, versionNumber: Number.parseInt(versionSegment, 10) };
};

export const studioFileKinds = [
  "pdf",
  "spreadsheet",
  "presentation",
  "whiteboard",
  "image",
  "markdown",
  "csv",
  "code",
  "text",
  "other",
] as const;

export type StudioFileKind = (typeof studioFileKinds)[number];

const extensionOf = (filePath: string): string => {
  const segments = filePath.split(/[\\/]/);
  const base = segments[segments.length - 1] ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
};

const extensionToMime: ReadonlyMap<string, string> = new Map([
  ["pdf", "application/pdf"],
  ["xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  ["xls", "application/vnd.ms-excel"],
  ["pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
  ["ppt", "application/vnd.ms-powerpoint"],
  ["docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["gif", "image/gif"],
  ["webp", "image/webp"],
  ["svg", "image/svg+xml"],
  ["md", "text/markdown"],
  ["markdown", "text/markdown"],
  ["csv", "text/csv"],
  ["tsv", "text/tab-separated-values"],
  ["txt", "text/plain"],
  ["json", "application/json"],
  ["yaml", "text/yaml"],
  ["yml", "text/yaml"],
  ["xml", "application/xml"],
  ["xhtml", "application/xhtml+xml"],
  ["html", "text/html"],
  ["htm", "text/html"],
  ["css", "text/css"],
  ["js", "text/javascript"],
  ["mjs", "text/javascript"],
  ["cjs", "text/javascript"],
  ["ts", "text/typescript"],
  ["tsx", "text/typescript"],
  ["py", "text/x-python"],
  ["sql", "text/x-sql"],
  ["sh", "text/x-shellscript"],
  ["zip", "application/zip"],
]);

export const studioMimeTypeForPath = (filePath: string): string =>
  extensionToMime.get(extensionOf(filePath)) ?? "application/octet-stream";

/**
 * Strict allowlist of MIME types safe to return directly on `zeke-file://studio/...`.
 * Active markup (HTML, XHTML, SVG, XML, JS) always downgrades to `application/octet-stream`.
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

export const studioSafeServeMimeType = (mimeType: string): string => {
  const normalized = mimeType.trim().toLowerCase();
  return safeServeMimeTypes.has(normalized) ? normalized : "application/octet-stream";
};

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

export const studioFileKindForPath = (filePath: string): StudioFileKind => {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".slides.json")) return "presentation";
  if (lower.endsWith(".sheets.json")) return "spreadsheet";
  if (lower.endsWith(studioBoardExtension)) return "whiteboard";
  // A Studio prose doc: text, though its file is JSON.
  if (lower.endsWith(studioDocExtension)) return "text";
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
