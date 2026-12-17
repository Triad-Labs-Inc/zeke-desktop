import path from "node:path";

/**
 * Pure allow/forbid rules for files inside a packaged Zeke `.app` bundle
 * (`app.asar` and `Contents/Resources`). Shared by `scripts/packaged-app-check.ts`
 * and `test/packagedApp.test.ts` so tests verify the exact rules enforced on builds.
 */

/** The one WebAssembly binary the packaged app intentionally ships (IronCalc). */
export const ironcalcWasmArchivePath = "out/main/ironcalc_wasm_bg.wasm";

/**
 * The files inside `app.asar` the packaged desktop app (including Studio's
 * runner and isolated index/sheets workers) cannot run without.
 */
export const requiredArchiveFiles: ReadonlyArray<string> = [
  "package.json",
  "out/main/index.js",
  "out/main/runner.js",
  "out/main/studioIndexWorker.js",
  "out/main/studioSheetsWorker.js",
  ironcalcWasmArchivePath,
  "out/preload/index.cjs",
  "out/renderer/index.html",
];

const duplicateCliBinaryNames: ReadonlySet<string> = new Set([
  "claude",
  "claude.exe",
  "codex",
  "codex.exe",
  "agy",
  "agy.exe",
  "rg",
  "rg.exe",
  "cli.js",
]);

const forbiddenNativeBinaryExtension = /\.(?:node|dylib|so|dll|exe)$/i;

const hasDuplicateCliSegment = (normalizedPath: string): boolean => {
  const segments = normalizedPath.toLowerCase().split("/");
  return segments.some(
    (segment) =>
      segment === "node_modules" ||
      segment === "ripgrep" ||
      segment.startsWith("claude-agent-sdk-") ||
      segment.startsWith("claude-code-"),
  );
};

/**
 * Why a file inside `app.asar` must not ship, or `undefined` if it may.
 * Ensures the archive ships only `out/` and `package.json`, with no source maps,
 * TypeScript, `.env` files, `node_modules`, or duplicate bundled CLI binaries.
 */
export const forbiddenArchiveFileReason = (file: string): string | undefined => {
  const normalized = file.replaceAll("\\", "/");
  if (normalized === "package.json") return undefined;
  if (normalized === ironcalcWasmArchivePath) return undefined;
  if (hasDuplicateCliSegment(normalized)) {
    return "contains a duplicate CLI or node_modules artifact";
  }
  const base = path.posix.basename(normalized).toLowerCase();
  if (duplicateCliBinaryNames.has(base)) {
    return `is a duplicate bundled CLI binary (${base})`;
  }
  if (forbiddenNativeBinaryExtension.test(base)) {
    return `is an unexpected native binary (${base})`;
  }
  if (!normalized.startsWith("out/")) return "is outside out/";
  if (base.endsWith(".wasm")) {
    return `is an unexpected WebAssembly binary (${base})`;
  }
  if (base.endsWith(".map")) return "is a source map";
  if (/\.(ts|tsx|mts|cts)$/i.test(base)) return "is TypeScript";
  if (
    normalized
      .toLowerCase()
      .split("/")
      .some((part) => part.startsWith(".env"))
  ) {
    return "is an environment file";
  }
  return undefined;
};

/**
 * Why a file under `Contents/Resources/` (outside `app.asar`) represents an
 * unused duplicate CLI binary, unpacked archive file, unexpected native/WASM
 * binary, or `node_modules` artifact, or `undefined` if allowed.
 */
export const forbiddenResourceFileReason = (relativeToResources: string): string | undefined => {
  const normalized = relativeToResources.replaceAll("\\", "/");
  const normalizedLower = normalized.toLowerCase();
  if (normalized === "app.asar") {
    return undefined;
  }
  if (normalizedLower === "app.asar.unpacked" || normalizedLower.startsWith("app.asar.unpacked/")) {
    return "is an unexpected unpacked app.asar artifact";
  }
  if (hasDuplicateCliSegment(normalized)) {
    return "contains a duplicate CLI or node_modules artifact";
  }
  const base = path.posix.basename(normalized).toLowerCase();
  if (duplicateCliBinaryNames.has(base)) {
    return `is a duplicate bundled CLI binary (${base})`;
  }
  if (base.endsWith(".wasm")) {
    return `is an unexpected WebAssembly binary (${base})`;
  }
  if (forbiddenNativeBinaryExtension.test(base)) {
    return `is an unexpected native binary (${base})`;
  }
  return undefined;
};
