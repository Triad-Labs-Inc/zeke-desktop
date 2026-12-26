import type { StudioScope } from "@zeke/shared";
import { createHash } from "node:crypto";
import path from "node:path";
import { assertSafeIdSegment } from "../../studio/fsHelpers.ts";
import { StudioPathContainmentError } from "../../studio/pathContainment.ts";
import { studioScopeHash } from "./store/studioStoreFiles.ts";

/**
 * Pure path-layout, hashing, and filename sanitization helpers for Agentic Studio's
 * scope-partitioned directory tree. Never touches the filesystem.
 */

export interface StudioScopeBase {
  readonly accountDir: string;
  readonly scopeDir: string;
}

export interface StudioScopeRoots {
  readonly accountDir: string;
  readonly scopeDir: string;
  readonly chatsRootDir: string;
  readonly importsRootDir: string;
  readonly libraryRootDir: string;
  readonly codebasesRootDir: string;
}

export interface StudioChatPaths {
  readonly accountDir: string;
  readonly scopeDir: string;
  readonly chatsRootDir: string;
  readonly chatDir: string;
  readonly workDir: string;
}

export interface StudioImportPaths {
  readonly accountDir: string;
  readonly scopeDir: string;
  readonly importsRootDir: string;
  readonly importDir: string;
}

export interface StudioLibraryFilePaths {
  readonly accountDir: string;
  readonly scopeDir: string;
  readonly libraryRootDir: string;
  readonly fileDir: string;
  readonly currentDir: string;
  readonly originalDir: string;
  readonly versionsDir: string;
}

/**
 * Resolves the Studio workspace root for a build: development runs stay under
 * `~/.zeke-dev/studio` so local dev data never mixes with installed `~/.zeke/studio`.
 */
export const studioRootForBuild = (homeDir: string, build: "development" | "installed"): string =>
  path.join(homeDir, build === "development" ? ".zeke-dev" : ".zeke", "studio");

export const computeBuildServerHash = (buildServerKey: string): string =>
  createHash("sha256").update(buildServerKey).digest("hex").slice(0, 16);

export const computeAccountHash = (accountId: string): string =>
  createHash("sha256").update(`account\0${accountId}`).digest("hex").slice(0, 16);

export const assertNonEmptyId = (value: string, label: string): string => {
  if (value.trim().length === 0 || value.includes("\0")) {
    throw new StudioPathContainmentError({
      reason: "invalid_id",
      message: `Invalid Studio ${label} identifier.`,
    });
  }
  return value;
};

export const buildAccountDir = (buildRoot: string, accountId: string): string => {
  assertNonEmptyId(accountId, "account");
  return path.join(buildRoot, computeAccountHash(accountId));
};

export const buildScopeBase = (buildRoot: string, scope: StudioScope): StudioScopeBase => {
  const accountDir = buildAccountDir(buildRoot, scope.accountId);
  assertNonEmptyId(scope.workspaceId, "workspace");
  return {
    accountDir,
    scopeDir: path.join(accountDir, studioScopeHash(scope.accountId, scope.workspaceId)),
  };
};

export const buildScopeRoots = (buildRoot: string, scope: StudioScope): StudioScopeRoots => {
  const { accountDir, scopeDir } = buildScopeBase(buildRoot, scope);
  return {
    accountDir,
    scopeDir,
    chatsRootDir: path.join(scopeDir, "chats"),
    importsRootDir: path.join(scopeDir, "imports"),
    libraryRootDir: path.join(scopeDir, "library"),
    codebasesRootDir: path.join(scopeDir, "codebases"),
  };
};

export const buildChatPaths = (
  buildRoot: string,
  scope: StudioScope,
  chatId: string,
): StudioChatPaths => {
  const safeChatId = assertSafeIdSegment(chatId, "chat");
  const { accountDir, scopeDir } = buildScopeBase(buildRoot, scope);
  const chatsRootDir = path.join(scopeDir, "chats");
  const chatDir = path.join(chatsRootDir, safeChatId);
  return {
    accountDir,
    scopeDir,
    chatsRootDir,
    chatDir,
    workDir: path.join(chatDir, "work"),
  };
};

export const buildImportPaths = (
  buildRoot: string,
  scope: StudioScope,
  importId: string,
): StudioImportPaths => {
  const safeImportId = assertSafeIdSegment(importId, "import");
  const { accountDir, scopeDir } = buildScopeBase(buildRoot, scope);
  const importsRootDir = path.join(scopeDir, "imports");
  return {
    accountDir,
    scopeDir,
    importsRootDir,
    importDir: path.join(importsRootDir, safeImportId),
  };
};

export const buildLibraryFilePaths = (
  buildRoot: string,
  scope: StudioScope,
  fileId: string,
): StudioLibraryFilePaths => {
  const safeFileId = assertSafeIdSegment(fileId, "file");
  const { accountDir, scopeDir } = buildScopeBase(buildRoot, scope);
  const libraryRootDir = path.join(scopeDir, "library");
  const fileDir = path.join(libraryRootDir, safeFileId);
  return {
    accountDir,
    scopeDir,
    libraryRootDir,
    fileDir,
    currentDir: path.join(fileDir, "current"),
    originalDir: path.join(fileDir, "original"),
    versionsDir: path.join(fileDir, "versions"),
  };
};

const maxAttachmentNameBytes = 180;
const maxAttachmentExtBytes = 24;

export const stripControlAndBidiChars = (value: string): string => {
  let out = "";
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      continue;
    }
    out += char;
  }
  return out;
};

/** Truncates a string to at most `maxBytes` UTF-8 bytes without splitting surrogate pairs. */
const truncateUtf8ByCodePoints = (value: string, maxBytes: number): string => {
  if (maxBytes <= 0) {
    return "";
  }
  if (Buffer.byteLength(value, "utf8") <= maxBytes) {
    return value;
  }
  let out = "";
  let usedBytes = 0;
  for (const char of value) {
    const charBytes = Buffer.byteLength(char, "utf8");
    if (usedBytes + charBytes > maxBytes) {
      break;
    }
    out += char;
    usedBytes += charBytes;
  }
  return out;
};

export const sanitizeAttachmentName = (rawName: string): string => {
  const cleaned = stripControlAndBidiChars(path.basename(rawName))
    .replace(/[/\\:*?"<>|]/g, "_")
    .trim()
    .replace(/^[.\s]+/, "")
    .trim();
  const fallback = cleaned.length === 0 ? "attachment" : cleaned;
  if (Buffer.byteLength(fallback, "utf8") <= maxAttachmentNameBytes) {
    return fallback;
  }
  const rawExt = path.extname(fallback);
  const ext = truncateUtf8ByCodePoints(rawExt, maxAttachmentExtBytes);
  const extBytes = Buffer.byteLength(ext, "utf8");
  const rawStem = rawExt.length > 0 ? fallback.slice(0, -rawExt.length) : fallback;
  const stemBudget = Math.max(1, maxAttachmentNameBytes - extBytes);
  const stem = truncateUtf8ByCodePoints(rawStem, stemBudget).replace(/[\s.]+$/, "");
  const safeStem = stem.length > 0 ? stem : "attachment";
  const combined = `${safeStem}${ext}`;
  return Buffer.byteLength(combined, "utf8") <= maxAttachmentNameBytes
    ? combined
    : truncateUtf8ByCodePoints(combined, maxAttachmentNameBytes);
};
