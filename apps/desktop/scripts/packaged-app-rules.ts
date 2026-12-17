import path from "node:path";

/**
 * Pure allow/forbid rules for files inside a packaged Zeke `.app` bundle
 * (`app.asar` and `Contents/Resources`). Shared by `scripts/packaged-app-check.ts`
 * and `test/packagedApp.test.ts` so tests verify the exact rules enforced on builds.
 */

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
  if (normalized.endsWith(".map")) return "is a source map";
  if (/\.(ts|tsx|mts|cts)$/.test(normalized)) return "is TypeScript";
  if (normalized.split("/").some((part) => part.startsWith(".env")))
    return "is an environment file";
  return undefined;
};

/**
 * Why a file under `Contents/Resources/` (outside `app.asar`) represents an
 * unused duplicate CLI binary or `node_modules` artifact, or `undefined` if allowed.
 */
export const forbiddenResourceFileReason = (relativeToResources: string): string | undefined => {
  const normalized = relativeToResources.replaceAll("\\", "/");
  if (
    normalized === "app.asar" ||
    normalized.endsWith(".lproj") ||
    normalized.includes(".lproj/")
  ) {
    return undefined;
  }
  if (hasDuplicateCliSegment(normalized)) {
    return "contains a duplicate CLI or node_modules artifact";
  }
  const base = path.posix.basename(normalized).toLowerCase();
  if (duplicateCliBinaryNames.has(base)) {
    return `is a duplicate bundled CLI binary (${base})`;
  }
  if (normalized.startsWith("app.asar.unpacked/") && forbiddenNativeBinaryExtension.test(base)) {
    return `is an unexpected unpacked native binary (${base})`;
  }
  return undefined;
};
