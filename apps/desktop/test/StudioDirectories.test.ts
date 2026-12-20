import type { StudioScope } from "@zeke/shared";
import { Effect, Exit, Layer } from "effect";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { studioDbPath } from "../src/main/studio/store/studioStoreFiles.ts";
import {
  sanitizeAttachmentName,
  StudioDirectories,
  StudioDirectoriesConfig,
  StudioDirectoryError,
  StudioFileShell,
  studioRootForBuild,
} from "../src/main/studio/StudioDirectories.ts";
import { evaluateStudioFileWritePolicy } from "../src/studio/fileWritePolicy.ts";
import {
  areRunAttachmentsContainedInImports,
  resolveContainedImportFile,
  studioMaxFileBytes,
} from "../src/studio/fsHelpers.ts";
import { isWithinDirectory } from "../src/studio/pathContainment.ts";

const scopeA1: StudioScope = { accountId: "acct-a", workspaceId: "ws-1" };
const scopeA2: StudioScope = { accountId: "acct-a", workspaceId: "ws-2" };
const scopeB1: StudioScope = { accountId: "acct-b", workspaceId: "ws-1" };

const tempDirs: Array<string> = [];

const makeTempDir = (): string => {
  const dir = mkdtempSync(path.join(tmpdir(), "zeke-studio-dirs-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

const makeDirsLayer = (
  studioRoot: string,
  options?: {
    readonly buildServerKey?: string;
    readonly storeDir?: string;
    readonly trashedPaths?: Array<string>;
  },
) => {
  const trashed = options?.trashedPaths ?? [];
  const fileShellLayer = Layer.succeed(
    StudioFileShell,
    StudioFileShell.of({
      trashItem: (filePath) =>
        Effect.sync(() => {
          trashed.push(filePath);
          rmSync(filePath, { recursive: true, force: true });
        }),
      showItemInFolder: () => Effect.void,
      openPath: () => Effect.succeed(""),
      pickFiles: Effect.succeed([]),
      pickFolder: Effect.succeed(null),
      pickSavePath: () => Effect.succeed(null),
      downloadsFolder: Effect.succeed(undefined),
      openInTerminal: () => Effect.void,
      openInEditor: () => Effect.succeed("file_manager" as const),
    }),
  );
  return StudioDirectories.layer.pipe(
    Layer.provide([
      fileShellLayer,
      Layer.succeed(StudioDirectoriesConfig, {
        studioRoot,
        buildServerKey: options?.buildServerKey ?? "so.zeke.desktop:prod",
        ...(options?.storeDir !== undefined ? { storeDir: options.storeDir } : {}),
      }),
    ]),
  );
};

describe("StudioDirectories scope-partitioned layout & lifecycle", () => {
  it("separates development (~/.zeke-dev/studio) and installed (~/.zeke/studio) roots", () => {
    expect(studioRootForBuild("/Users/alice", "development")).toBe(
      path.join("/Users/alice", ".zeke-dev", "studio"),
    );
    expect(studioRootForBuild("/Users/alice", "installed")).toBe(
      path.join("/Users/alice", ".zeke", "studio"),
    );
  });

  it("lazily allocates chats/<chatId>/work/ strictly separated from imports/, library/, and SQLite store", async () => {
    const root = makeTempDir();
    const studioRoot = path.join(root, "studio");
    const userDataRoot = path.join(root, "user-data");
    const storeDir = path.join(userDataRoot, "studio");

    await Effect.runPromise(
      Effect.gen(function* () {
        const dirs = yield* StudioDirectories;

        // Pure path computation never touches disk.
        const lazyChat = dirs.chatPaths(scopeA1, "chat-1");
        const lazyLib = dirs.libraryFilePaths(scopeA1, "file-1");
        expect(existsSync(lazyChat.workDir)).toBe(false);
        expect(existsSync(lazyLib.fileDir)).toBe(false);

        // Lazy working directory creation creates ONLY chats/<chatId>/work/ (0700).
        const chatPaths = yield* dirs.ensureChatWorkDir(scopeA1, "chat-1");
        expect(existsSync(chatPaths.workDir)).toBe(true);
        expect(existsSync(path.join(chatPaths.workDir, "imports"))).toBe(false);
        expect(existsSync(path.join(chatPaths.workDir, "library"))).toBe(false);
        expect(existsSync(dirs.importsRootDir(scopeA1))).toBe(false);
        expect(existsSync(dirs.libraryRootDir(scopeA1))).toBe(false);
        expect(
          process.platform === "win32" ? 0o700 : lstatSync(chatPaths.workDir).mode & 0o777,
        ).toBe(0o700);
        expect(
          process.platform === "win32" ? 0o700 : lstatSync(chatPaths.chatDir).mode & 0o777,
        ).toBe(0o700);

        // Scope roots and library directories sit strictly outside chats/<chatId>/work/.
        const scopeRoots = yield* dirs.ensureScopeRoots(scopeA1);
        const libPaths = yield* dirs.ensureLibraryFileDirectories(scopeA1, "file-1");
        expect(existsSync(scopeRoots.chatsRootDir)).toBe(true);
        expect(existsSync(scopeRoots.importsRootDir)).toBe(true);
        expect(existsSync(scopeRoots.libraryRootDir)).toBe(true);
        expect(existsSync(libPaths.currentDir)).toBe(true);
        expect(existsSync(libPaths.originalDir)).toBe(true);
        expect(existsSync(libPaths.versionsDir)).toBe(true);

        expect(isWithinDirectory(chatPaths.workDir, scopeRoots.importsRootDir)).toBe(false);
        expect(isWithinDirectory(chatPaths.workDir, scopeRoots.libraryRootDir)).toBe(false);
        expect(isWithinDirectory(chatPaths.workDir, libPaths.fileDir)).toBe(false);

        const dbFile = studioDbPath(userDataRoot, scopeA1);
        expect(isWithinDirectory(chatPaths.workDir, dbFile)).toBe(false);

        // Protected roots deny writes to own imports/library, SQLite store, AND other accounts'/workspaces'/chats' managed dirs even in full_access.
        const otherChatPaths = yield* dirs.ensureChatWorkDir(scopeA1, "chat-2");
        const otherAccountLib = yield* dirs.ensureLibraryFileDirectories(scopeB1, "secret-file");
        const otherAccountRoots = yield* dirs.ensureScopeRoots(scopeB1);
        const protectedRoots = dirs.protectedRootsForScope(scopeA1);
        for (const target of [
          path.join(scopeRoots.importsRootDir, "imp-1", "a.txt"),
          path.join(libPaths.currentDir, "report.md"),
          path.join(otherChatPaths.workDir, "other-chat.txt"),
          path.join(otherAccountLib.currentDir, "private.md"),
          path.join(otherAccountRoots.importsRootDir, "imp-b", "secret.pdf"),
          dbFile,
        ]) {
          const decision = evaluateStudioFileWritePolicy({
            workDir: chatPaths.workDir,
            targetPath: target,
            mode: "full_access",
            protectedRoots,
            allowCreateInSupervised: true,
          });
          expect(decision.decision).toBe("deny");
        }
        // The active chat's own workDir remains writable in full_access and allow_edits.
        const ownWrite = evaluateStudioFileWritePolicy({
          workDir: chatPaths.workDir,
          targetPath: path.join(chatPaths.workDir, "notes.md"),
          mode: "full_access",
          protectedRoots,
          allowCreateInSupervised: true,
        });
        expect(ownWrite.decision).toBe("allow");
      }).pipe(Effect.provide(makeDirsLayer(studioRoot, { storeDir }))),
    );
  });

  it("copies attachments into imports/<importId>/ with 0600, preserves originals, and rejects symlinks, oversized files, relative paths, storeDir, and managed-storage re-attaches", async () => {
    const root = makeTempDir();
    const studioRoot = path.join(root, "studio");
    const storeDir = path.join(root, "user-data", "studio");
    const externalDir = path.join(root, "external");
    mkdirSync(externalDir, { recursive: true });
    mkdirSync(storeDir, { recursive: true });

    const originalFile = path.join(externalDir, "Q4 Report.pdf");
    writeFileSync(originalFile, "PDF-BYTES-V1");

    const storeDbFile = path.join(storeDir, "scope-other.sqlite");
    writeFileSync(storeDbFile, "SQLITE-SECRET");

    const symlinkFile = path.join(externalDir, "linked.pdf");
    symlinkSync(originalFile, symlinkFile);

    const oversizedFile = path.join(externalDir, "huge.bin");
    writeFileSync(oversizedFile, "");
    truncateSync(oversizedFile, studioMaxFileBytes + 1);

    await Effect.runPromise(
      Effect.gen(function* () {
        const dirs = yield* StudioDirectories;

        const ref1 = yield* dirs.copyAttachmentToImports(scopeA1, "imp-1", originalFile);
        expect(ref1.name).toBe("Q4 Report.pdf");
        expect(ref1.relativePath).toBe("imports/imp-1/Q4 Report.pdf");
        expect(ref1.mimeType).toBe("application/pdf");
        expect(ref1.sizeBytes).toBe(12);

        // Collision in same importId gets a unique suffix without mutating the first copy.
        const ref2 = yield* dirs.copyAttachmentToImports(scopeA1, "imp-1", originalFile);
        expect(ref2.name).toBe("Q4 Report-2.pdf");
        expect(ref2.relativePath).toBe("imports/imp-1/Q4 Report-2.pdf");

        const importsRoot = dirs.importsRootDir(scopeA1);
        const copiedPath = resolveContainedImportFile(importsRoot, ref1.relativePath);
        expect(copiedPath).not.toBeNull();
        expect(areRunAttachmentsContainedInImports(importsRoot, [ref1, ref2])).toBe(true);
        expect(
          areRunAttachmentsContainedInImports(importsRoot, [
            { relativePath: "imports/../etc/passwd" },
          ]),
        ).toBe(false);
        const verifiedCopyPath = copiedPath ?? "";
        expect(readFileSync(verifiedCopyPath, "utf8")).toBe("PDF-BYTES-V1");
        expect(
          process.platform === "win32" ? 0o400 : lstatSync(verifiedCopyPath).mode & 0o777,
        ).toBe(0o400);
        // Mutating the user's external source never mutates the immutable imported copy.
        writeFileSync(originalFile, "MUTATED-EXTERNAL");
        expect(readFileSync(verifiedCopyPath, "utf8")).toBe("PDF-BYTES-V1");
        writeFileSync(originalFile, "PDF-BYTES-V1");

        // Re-attaching a file from inside managed studioRoot is rejected (cross-account defense).
        const reattachErr = yield* Effect.flip(
          dirs.copyAttachmentToImports(scopeB1, "imp-steal", verifiedCopyPath),
        );
        expect(reattachErr).toBeInstanceOf(StudioDirectoryError);
        expect(reattachErr.code).toBe("containment");

        // Attaching a file from inside config.storeDir (e.g. another account's SQLite DB) is rejected.
        const storeErr = yield* Effect.flip(
          dirs.copyAttachmentToImports(scopeB1, "imp-db", storeDbFile),
        );
        expect(storeErr).toBeInstanceOf(StudioDirectoryError);
        expect(storeErr.code).toBe("containment");

        // Relative source paths are rejected with invalid_attachment.
        const relativeErr = yield* Effect.flip(
          dirs.copyAttachmentToImports(scopeA1, "imp-rel", "relative/report.pdf"),
        );
        expect(relativeErr).toBeInstanceOf(StudioDirectoryError);
        expect(relativeErr.code).toBe("invalid_attachment");

        // Symlink attachments are rejected with containment error.
        const symlinkErr = yield* Effect.flip(
          dirs.copyAttachmentToImports(scopeA1, "imp-sym", symlinkFile),
        );
        expect(symlinkErr).toBeInstanceOf(StudioDirectoryError);
        expect(symlinkErr.code).toBe("containment");

        // Oversized (>256MB) attachments are rejected with too_large.
        const tooLargeErr = yield* Effect.flip(
          dirs.copyAttachmentToImports(scopeA1, "imp-big", oversizedFile),
        );
        expect(tooLargeErr).toBeInstanceOf(StudioDirectoryError);
        expect(tooLargeErr.code).toBe("too_large");

        // Directory attachments are rejected with invalid_attachment.
        const dirErr = yield* Effect.flip(
          dirs.copyAttachmentToImports(scopeA1, "imp-dir", externalDir),
        );
        expect(dirErr).toBeInstanceOf(StudioDirectoryError);
        expect(dirErr.code).toBe("invalid_attachment");
      }).pipe(Effect.provide(makeDirsLayer(studioRoot, { storeDir }))),
    );
  });

  it("sanitizes dot/whitespace, control, BiDi, and multi-byte UTF-8 attachment filenames without splitting surrogates", () => {
    expect(sanitizeAttachmentName(".   ..")).toBe("attachment");
    expect(sanitizeAttachmentName(".  .report.pdf  ")).toBe("report.pdf");
    expect(sanitizeAttachmentName("bad\x00\x07\x1f\x7fname.txt")).toBe("badname.txt");
    expect(sanitizeAttachmentName("invoice\u202efdp.exe")).toBe("invoicefdp.exe");
    expect(sanitizeAttachmentName("dir/file:name?.pdf")).toBe("file_name_.pdf");

    // Multi-byte emoji filename stays <= 180 UTF-8 bytes with no split surrogate pairs.
    const emojiName = `${"🚀".repeat(60)}.pdf`;
    const sanitizedEmoji = sanitizeAttachmentName(emojiName);
    expect(Buffer.byteLength(sanitizedEmoji, "utf8")).toBeLessThanOrEqual(180);
    expect(sanitizedEmoji.endsWith(".pdf")).toBe(true);
    expect(sanitizedEmoji.isWellFormed()).toBe(true);
  });

  it("handles concurrent identical-basename imports without clobbering and ignores blank storeDir", async () => {
    const root = makeTempDir();
    const studioRoot = path.join(root, "studio");
    const dirA = path.join(root, "src-a");
    const dirB = path.join(root, "src-b");
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });

    const payloadA = "PAYLOAD-ALPHA-BYTES";
    const payloadB = "PAYLOAD-BETA-LONGER-CONTENT-12345";
    const fileA = path.join(dirA, "report.pdf");
    const fileB = path.join(dirB, "report.pdf");
    writeFileSync(fileA, payloadA);
    writeFileSync(fileB, payloadB);

    await Effect.runPromise(
      Effect.gen(function* () {
        const dirs = yield* StudioDirectories;

        // Blank/whitespace storeDir must normalize away instead of failing closed.
        expect(dirs.protectedRootsForScope(scopeA1)).toEqual([
          studioRoot,
          dirs.importsRootDir(scopeA1),
          dirs.libraryRootDir(scopeA1),
        ]);

        const [refA, refB] = yield* Effect.all(
          [
            dirs.copyAttachmentToImports(scopeA1, "imp-race", fileA),
            dirs.copyAttachmentToImports(scopeA1, "imp-race", fileB),
          ],
          { concurrency: "unbounded" },
        );

        expect(refA.name).not.toBe(refB.name);
        expect([refA.name, refB.name].toSorted()).toEqual(["report-2.pdf", "report.pdf"]);
        expect(refA.sizeBytes).toBe(Buffer.byteLength(payloadA));
        expect(refB.sizeBytes).toBe(Buffer.byteLength(payloadB));

        const importsRoot = dirs.importsRootDir(scopeA1);
        const pathA = resolveContainedImportFile(importsRoot, refA.relativePath);
        const pathB = resolveContainedImportFile(importsRoot, refB.relativePath);
        expect(pathA).not.toBeNull();
        expect(pathB).not.toBeNull();
        expect(readFileSync(pathA ?? "", "utf8")).toBe(payloadA);
        expect(readFileSync(pathB ?? "", "utf8")).toBe(payloadB);
      }).pipe(Effect.provide(makeDirsLayer(studioRoot, { storeDir: "   " }))),
    );
  });

  it("trashes ONLY chats/<chatId>/ on trashChatWorkDir while preserving imports/, library/, and sibling chats", async () => {
    const root = makeTempDir();
    const studioRoot = path.join(root, "studio");
    const externalFile = path.join(root, "brief.md");
    writeFileSync(externalFile, "# Brief");
    const trashed: Array<string> = [];

    await Effect.runPromise(
      Effect.gen(function* () {
        const dirs = yield* StudioDirectories;
        const chat1 = yield* dirs.ensureChatWorkDir(scopeA1, "chat-1");
        const chat2 = yield* dirs.ensureChatWorkDir(scopeA1, "chat-2");
        const libFile = yield* dirs.ensureLibraryFileDirectories(scopeA1, "file-1");
        const imported = yield* dirs.copyAttachmentToImports(scopeA1, "imp-1", externalFile);

        writeFileSync(path.join(chat1.workDir, "scratch.txt"), "disposable");
        writeFileSync(path.join(chat2.workDir, "keep.txt"), "keep");
        writeFileSync(path.join(libFile.currentDir, "report.md"), "# Saved");

        // Non-existent chat returns false.
        expect(yield* dirs.trashChatWorkDir(scopeA1, "chat-missing")).toBe(false);

        // Trashing chat-1 deletes ONLY chats/chat-1/.
        expect(yield* dirs.trashChatWorkDir(scopeA1, "chat-1")).toBe(true);
        expect(trashed).toEqual([chat1.chatDir]);
        expect(existsSync(chat1.chatDir)).toBe(false);
        expect(existsSync(chat2.workDir)).toBe(true);
        expect(existsSync(path.join(libFile.currentDir, "report.md"))).toBe(true);
        expect(
          resolveContainedImportFile(dirs.importsRootDir(scopeA1), imported.relativePath),
        ).not.toBeNull();
      }).pipe(Effect.provide(makeDirsLayer(studioRoot, { trashedPaths: trashed }))),
    );
  });

  it("isolates scopes across accounts/workspaces, refuses symlinked ancestors, and scopes trashAccountDirectories per account", async () => {
    const root = makeTempDir();
    const studioRoot = path.join(root, "studio");
    const trashed: Array<string> = [];

    await Effect.runPromise(
      Effect.gen(function* () {
        const dirs = yield* StudioDirectories;

        const a1 = yield* dirs.ensureChatWorkDir(scopeA1, "chat-shared");
        const a2 = yield* dirs.ensureChatWorkDir(scopeA2, "chat-shared");
        const b1 = yield* dirs.ensureChatWorkDir(scopeB1, "chat-shared");

        expect(a1.accountDir).toBe(a2.accountDir);
        expect(a1.scopeDir).not.toBe(a2.scopeDir);
        expect(a1.accountDir).not.toBe(b1.accountDir);

        expect(yield* dirs.hasAccountDirectories("acct-a")).toBe(true);
        expect(yield* dirs.hasAccountDirectories("acct-b")).toBe(true);
        expect(yield* dirs.hasAccountDirectories("acct-missing")).toBe(false);

        // Trashing account A removes both of A's workspaces while keeping account B intact.
        expect(yield* dirs.trashAccountDirectories("acct-a")).toBe(true);
        expect(trashed).toEqual([a1.accountDir]);
        expect(yield* dirs.hasAccountDirectories("acct-a")).toBe(false);
        expect(existsSync(a1.workDir)).toBe(false);
        expect(existsSync(a2.workDir)).toBe(false);
        expect(yield* dirs.hasAccountDirectories("acct-b")).toBe(true);
        expect(existsSync(b1.workDir)).toBe(true);

        // Symlinked chats/ segment under scope refuses directory creation and trashing.
        const evilTarget = path.join(root, "outside-victim");
        mkdirSync(evilTarget, { recursive: true });
        const b1Chats = dirs.chatsRootDir(scopeB1);
        rmSync(b1Chats, { recursive: true, force: true });
        symlinkSync(evilTarget, b1Chats);

        const ensureSymExit = yield* Effect.exit(dirs.ensureChatWorkDir(scopeB1, "chat-evil"));
        expect(Exit.isFailure(ensureSymExit)).toBe(true);

        mkdirSync(path.join(evilTarget, "chat-victim"), { recursive: true });
        const trashSymExit = yield* Effect.exit(dirs.trashChatWorkDir(scopeB1, "chat-victim"));
        expect(Exit.isFailure(trashSymExit)).toBe(true);
        expect(existsSync(path.join(evilTarget, "chat-victim"))).toBe(true);

        // Dangling symlink at library/ refuses directory creation.
        const b1Library = dirs.libraryRootDir(scopeB1);
        symlinkSync(path.join(root, "nonexistent-target"), b1Library);
        const danglingLibExit = yield* Effect.exit(
          dirs.ensureLibraryFileDirectories(scopeB1, "file-evil"),
        );
        expect(Exit.isFailure(danglingLibExit)).toBe(true);
      }).pipe(Effect.provide(makeDirsLayer(studioRoot, { trashedPaths: trashed }))),
    );
  });

  it("refuses trashing when config.studioRoot itself is a symlink, leaving external targets untouched", async () => {
    const root = makeTempDir();
    const externalStudio = path.join(root, "external-victim-studio");
    const symlinkedStudioRoot = path.join(root, "studio-link");
    const trashed: Array<string> = [];

    // Populate a real directory layout at the external target first.
    let chatDirInExternal = "";
    let accountDirInExternal = "";
    await Effect.runPromise(
      Effect.gen(function* () {
        const realDirs = yield* StudioDirectories;
        const created = yield* realDirs.ensureChatWorkDir(scopeA1, "chat-victim");
        chatDirInExternal = created.chatDir;
        accountDirInExternal = created.accountDir;
      }).pipe(Effect.provide(makeDirsLayer(externalStudio))),
    );

    // Point config.studioRoot to the external target via a symlink.
    symlinkSync(externalStudio, symlinkedStudioRoot);

    await Effect.runPromise(
      Effect.gen(function* () {
        const dirs = yield* StudioDirectories;

        const chatTrashErr = yield* Effect.flip(dirs.trashChatWorkDir(scopeA1, "chat-victim"));
        expect(chatTrashErr).toBeInstanceOf(StudioDirectoryError);
        expect(chatTrashErr.code).toBe("containment");

        const acctTrashErr = yield* Effect.flip(dirs.trashAccountDirectories("acct-a"));
        expect(acctTrashErr).toBeInstanceOf(StudioDirectoryError);
        expect(acctTrashErr.code).toBe("containment");
      }).pipe(Effect.provide(makeDirsLayer(symlinkedStudioRoot, { trashedPaths: trashed }))),
    );

    expect(trashed).toEqual([]);
    expect(existsSync(chatDirInExternal)).toBe(true);
    expect(existsSync(accountDirInExternal)).toBe(true);
  });
});
