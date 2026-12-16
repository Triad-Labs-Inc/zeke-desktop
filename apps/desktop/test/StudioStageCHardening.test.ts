import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import {
  legacyStudioDbFileName,
  studioDbPath,
  studioFolderName,
} from "../src/main/studio/store/studioStoreFiles.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import { captureChatWorkFiles } from "../src/main/studio/studioFileCapture.ts";
import {
  type ExtractionWorkerFactory,
  makeStudioLibraryIndexer,
} from "../src/main/studio/studioLibraryIndexer.ts";
import {
  promoteFileVersionToLibrary,
  repairCurrentFromCommittedSnapshot,
} from "../src/main/studio/studioLibraryPromotion.ts";
import { preserveBackupPrefix } from "../src/main/studio/studioLibraryPublish.ts";
import { extractPdfTextBounded } from "../src/main/studio/studioPdfText.ts";
import { recoverInterruptedScopeStorage } from "../src/main/studio/studioScopeRecovery.ts";
import {
  cleanupStaleTempFiles,
  sha256FileNoFollowAsync,
  studioMaxFileBytes,
} from "../src/studio/fsHelpers.ts";
import { makeTempDir } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

describe("Studio M1 Stage C Hardening · Containment, durability, PDF extraction & production account removal", () => {
  it.effect(
    "blocks ancestor symlink swaps during capture and temp cleanup, and never truncates managed files via hard-link export",
    () =>
      Effect.gen(function* () {
        const outsideDir = makeTempDir("zeke-stagec-outside-");
        const secretPath = path.join(outsideDir, "secret.txt");
        writeFileSync(secretPath, "OUTSIDE_SECRET_DO_NOT_IMPORT");
        const exportDir = makeTempDir("zeke-stagec-export-");
        const hardLinkExportPath = path.join(exportDir, "hardlink-alias.md");

        const harness = makeStudioHarness({
          pickSavePath: () => Effect.succeed(hardLinkExportPath),
        });

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;

          const chatAns = yield* studio.createChat({
            title: "Capture Race",
            expectedScope: scopeA,
          });
          assert.isTrue(chatAns.ok);
          if (!chatAns.ok) return;
          const chatId = chatAns.data.chatId;

          const chatPaths = yield* dirs.ensureChatWorkDir(scopeA, chatId);
          const subDir = path.join(chatPaths.workDir, "nested");
          mkdirSync(subDir, { recursive: true });
          writeFileSync(path.join(subDir, "secret.txt"), "legit-work-bytes");

          // 1. Ancestor symlink swap between discovery and hashing/copying MUST be rejected.
          const summary = yield* captureChatWorkFiles(store, dirs, scopeA, chatId, {
            onBeforeFile: () =>
              Effect.sync(() => {
                rmSync(subDir, { recursive: true, force: true });
                symlinkSync(outsideDir, subDir);
              }),
          });
          assert.strictEqual(summary.captured.length, 0);
          const filesAfterSwap = yield* store.listLibraryFiles(scopeA);
          assert.strictEqual(filesAfterSwap.length, 0);

          // 2. Save a copy to an external hard link of a managed library file MUST NOT truncate the library file.
          const srcMd = path.join(outsideDir, "report.md");
          const originalBody = "# Quarterly Report\nImportant durable content.\n";
          writeFileSync(srcMd, originalBody);
          const imported = yield* studio.importAttachments({
            chatId: null,
            filePaths: [srcMd],
            expectedScope: scopeA,
          });
          assert.isTrue(imported.ok);
          if (!imported.ok) return;
          const fileId = imported.data[0]?.fileId;
          assert.isDefined(fileId);
          if (!fileId) return;

          const libPaths = dirs.libraryFilePaths(scopeA, fileId);
          const currentAbs = path.join(libPaths.currentDir, "report.md");
          linkSync(currentAbs, hardLinkExportPath);

          const saved = yield* studio.saveLibraryFileCopy({ fileId, expectedScope: scopeA });
          assert.isTrue(saved.ok);
          if (saved.ok) {
            assert.isTrue(saved.data.saved);
          }
          // Managed library file AND exported copy both retain full bytes (zero truncation!).
          assert.strictEqual(readFileSync(currentAbs, "utf8"), originalBody);
          assert.strictEqual(readFileSync(hardLinkExportPath, "utf8"), originalBody);

          // 3. cleanupStaleTempFiles refuses to sweep through a swapped account-directory symlink.
          const outsideTmpDir = makeTempDir("zeke-stagec-tmp-outside-");
          const outsideTmpFile = path.join(outsideTmpDir, ".tmp-keep-me");
          writeFileSync(outsideTmpFile, "must-not-be-deleted");
          const accountDir = dirs.accountDir("acct-swapped");
          mkdirSync(path.dirname(accountDir), { recursive: true });
          symlinkSync(outsideTmpDir, accountDir);
          const removed = cleanupStaleTempFiles(accountDir, 8, dirs.studioRoot);
          assert.strictEqual(removed, 0);
          assert.isTrue(existsSync(outsideTmpFile));
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "preserves external saves during ordinary capture, reconciles .preserve-* crash backups, refuses to overwrite oversized live edits, verifies protected copies on strict pre-delete, and tolerates pre-commit crash snapshots",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;

          const chatAns = yield* studio.createChat({ title: "Durability", expectedScope: scopeA });
          assert.isTrue(chatAns.ok);
          if (!chatAns.ok) return;
          const chatId = chatAns.data.chatId;
          const chatPaths = yield* dirs.ensureChatWorkDir(scopeA, chatId);

          // 1. Ordinary capture preserves unrecorded external saves in `current/`.
          const workFile = path.join(chatPaths.workDir, "notes.md");
          writeFileSync(workFile, "v1-agent-draft");
          const firstCapture = yield* captureChatWorkFiles(store, dirs, scopeA, chatId);
          assert.strictEqual(firstCapture.captured.length, 1);
          const fileId = firstCapture.captured[0]!.file.fileId;
          const libPaths = dirs.libraryFilePaths(scopeA, fileId);
          const currentAbs = path.join(libPaths.currentDir, "notes.md");

          // External user edits `current/` while agent writes a new version to `work/`.
          writeFileSync(currentAbs, "v2-external-user-edit");
          writeFileSync(workFile, "v3-agent-revision");
          const secondCapture = yield* captureChatWorkFiles(store, dirs, scopeA, chatId);
          assert.strictEqual(secondCapture.captured.length, 1);

          const versionsAfter = yield* store.listLibraryFileVersions(scopeA, fileId);
          assert.strictEqual(versionsAfter.length, 3);
          assert.strictEqual(readFileSync(currentAbs, "utf8"), "v3-agent-revision");
          const preservedV2 = versionsAfter.find((v) => v.versionNumber === 2);
          assert.isDefined(preservedV2);
          if (preservedV2) {
            const v2Snap = path.join(dirs.scopeDir(scopeA), ...preservedV2.snapshotPath.split("/"));
            assert.strictEqual(readFileSync(v2Snap, "utf8"), "v2-external-user-edit");
          }

          // 2. Pre-commit crash artifact at deterministic `v4.md` MUST NOT block v4 promotion.
          writeFileSync(path.join(libPaths.versionsDir, "v4.md"), "stale-crashed-bytes");
          writeFileSync(workFile, "v4-agent-after-crash");
          const thirdCapture = yield* captureChatWorkFiles(store, dirs, scopeA, chatId);
          assert.strictEqual(thirdCapture.captured.length, 1);
          assert.strictEqual(thirdCapture.captured[0]!.version.versionNumber, 4);

          // 3. Interrupted restore `.preserve-prev-*` backup survives startup cleanup & is committed.
          const crashBackupPath = path.join(libPaths.currentDir, `${preserveBackupPrefix}crash-1`);
          writeFileSync(crashBackupPath, "unique-interrupted-restore-save");
          rmSync(currentAbs, { force: true });
          const recovery = yield* recoverInterruptedScopeStorage(store, dirs, scopeA);
          assert.isTrue(recovery.repairedFileIds.includes(fileId));
          assert.isFalse(existsSync(crashBackupPath));
          const versionsPostRecovery = yield* store.listLibraryFileVersions(scopeA, fileId);
          const recoveredBodies = versionsPostRecovery.map((v) =>
            readFileSync(path.join(dirs.scopeDir(scopeA), ...v.snapshotPath.split("/")), "utf8"),
          );
          assert.isTrue(recoveredBodies.includes("unique-interrupted-restore-save"));

          // 4. Oversized live external edit (> 256 MiB) is NEVER overwritten by recovery.
          const oversizedId = "file-oversized-live";
          yield* dirs.ensureLibraryFileDirectories(scopeA, oversizedId);
          const seedSrc = path.join(chatPaths.workDir, "seed.bin");
          writeFileSync(seedSrc, "small");
          const seedHash = yield* Effect.promise(() => sha256FileNoFollowAsync(seedSrc));
          const promotedOversized = yield* promoteFileVersionToLibrary({
            store,
            directories: dirs,
            scope: scopeA,
            fileId: oversizedId,
            sourceAbsPath: seedSrc,
            expectedSha256: seedHash.sha256,
            expectedSizeBytes: seedHash.sizeBytes,
            displayName: "oversized.bin",
            relativePath: "oversized.bin",
            origin: "generated",
            mimeType: "application/octet-stream",
            sourceChatId: chatId,
          });
          // Grow `current/` past `studioMaxFileBytes` using a sparse truncate (zero disk blocks!).
          truncateSync(promotedOversized.currentAbs, studioMaxFileBytes + 1);
          const repairExit = yield* Effect.exit(
            repairCurrentFromCommittedSnapshot({
              store,
              directories: dirs,
              scope: scopeA,
              file: promotedOversized.file,
              latestVersion: promotedOversized.version,
            }),
          );
          assert.isTrue(Exit.isFailure(repairExit));
          assert.strictEqual(statSync(promotedOversized.currentAbs).size, studioMaxFileBytes + 1);
          // Restore small size before strict-verify test so chat workDir stays clean.
          rmSync(seedSrc, { force: true });

          // 5. Strict pre-delete verification refuses to trust stale manifest when protected copies vanish.
          const versionsBeforeDelete = yield* store.listLibraryFileVersions(scopeA, fileId);
          rmSync(currentAbs, { force: true });
          for (const v of versionsBeforeDelete) {
            if (v.versionNumber >= 4) {
              rmSync(path.join(dirs.scopeDir(scopeA), ...v.snapshotPath.split("/")), {
                force: true,
              });
            }
          }
          const strictSummary = yield* captureChatWorkFiles(store, dirs, scopeA, chatId, {
            strictVerify: true,
          });
          // Re-captured / repaired from `work/` instead of silently skipping!
          assert.isAtLeast(strictSummary.captured.length, 1);
          assert.isTrue(existsSync(currentAbs));
          assert.strictEqual(readFileSync(currentAbs, "utf8"), "v4-agent-after-crash");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "migrates legacy unprefixed <scopeHash>.sqlite DBs seamlessly and allows complete account removal after production AccountStore.remove sign-out",
    () =>
      Effect.gen(function* () {
        const storageRoot = makeTempDir("zeke-stagec-legacy-db-");
        const studioRoot = makeTempDir("zeke-stagec-legacy-root-");

        // Create a real DB, then rename it back to legacy `<scopeHash>.sqlite` to simulate an older build.
        const seedHarness = makeStudioHarness({ storageRoot, studioRoot });
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const created = yield* studio.createChat({
            title: "Pre-Migration Chat",
            expectedScope: scopeA,
          });
          assert.isTrue(created.ok);
        }).pipe(Effect.provide(seedHarness.layer));

        const newPath = studioDbPath(storageRoot, scopeA);
        const legacyPath = path.join(storageRoot, studioFolderName, legacyStudioDbFileName(scopeA));
        assert.isTrue(existsSync(newPath));
        writeFileSync(legacyPath, readFileSync(newPath));
        rmSync(newPath, { force: true });
        rmSync(`${newPath}-wal`, { force: true });
        rmSync(`${newPath}-shm`, { force: true });

        // Boot Studio: opening Scope A automatically migrates legacy `<scopeHash>.sqlite`!
        // Also seed an UNOPENED legacy workspace (`ws-unopened-legacy`) whose directory exists
        // under `<accountDir>/<scopeHash>/` and whose legacy DB was never opened in this session
        // and is NOT in `Workspaces.view`, verifying durable cleanup across restart!
        const unopenedScope = { accountId: "acct-a", workspaceId: "ws-unopened-legacy" } as const;
        const unopenedLegacyPath = path.join(
          storageRoot,
          studioFolderName,
          legacyStudioDbFileName(unopenedScope),
        );
        writeFileSync(unopenedLegacyPath, readFileSync(legacyPath));
        const harness = makeStudioHarness({ storageRoot, studioRoot });
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const dirs = yield* StudioDirectories;
          yield* dirs.ensureScopeRoots(unopenedScope);
          const snap = yield* studio.getSnapshot;
          assert.strictEqual(snap.chats.length, 1);
          assert.strictEqual(snap.chats[0]?.chat.title, "Pre-Migration Chat");
          assert.isTrue(existsSync(newPath));
          assert.isFalse(existsSync(legacyPath));
          assert.isTrue(existsSync(unopenedLegacyPath));

          // Simulate production `Accounts.signOut` which REMOVES the account entry completely!
          yield* harness.signOutAccount("acct-a", { removeEntry: true });
          assert.isTrue(yield* studio.hasAccountData("acct-a"));

          // Unknown accounts with no local data still return false / not_found.
          assert.isFalse(yield* studio.hasAccountData("acct-never-existed"));
          const unknownDel = yield* studio.deleteAccountData("acct-never-existed");
          assert.isFalse(unknownDel.ok);
          if (!unknownDel.ok) {
            assert.strictEqual(unknownDel.error, "not_found");
          }

          // Explicit account removal deletes BOTH migrated AND unopened legacy DBs!
          const removed = yield* studio.deleteAccountData("acct-a");
          assert.isTrue(removed.ok && removed.data.trashedAccount);
          assert.isFalse(yield* studio.hasAccountData("acct-a"));
          assert.isFalse(existsSync(newPath));
          assert.isFalse(existsSync(unopenedLegacyPath));
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "decodes PDF literal strings through ToUnicode CMap, isolates per-page /Font maps, preserves Flate streams ending in 0x0a, and prevents older index jobs from cancelling newer versions",
    () =>
      Effect.gen(function* () {
        // 1. Multi-page PDF where Page 1 `/F1` maps 01->'A', 02->'B' (literal strings!) and Page 2 `/F1` maps 01->'X', 02->'Y'.
        const cmap1 = "1 beginbfchar\n<01> <0041>\n<02> <0042>\nendbfchar";
        const cmap2 = "1 beginbfrange\n<01> <02> [<0058> <0059>]\nendbfrange";
        const page1Stream = "BT /F1 12 Tf (\\001\\002) Tj [(\\001) -10 (\\002)] TJ ET";
        const page2Stream = "BT /F1 12 Tf <0102> Tj ET";
        const pdfTwoPages = new TextEncoder().encode(
          [
            "%PDF-1.4",
            `1 0 obj << /Type /Page /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >> endobj`,
            `2 0 obj << /Type /Page /Resources << /Font << /F1 4 0 R >> >> /Contents 6 0 R >> endobj`,
            `3 0 obj << /Type /Font /ToUnicode 7 0 R >> endobj`,
            `4 0 obj << /Type /Font /ToUnicode 8 0 R >> endobj`,
            `5 0 obj << /Length ${page1Stream.length} >>\nstream\n${page1Stream}\nendstream\nendobj`,
            `6 0 obj << /Length ${page2Stream.length} >>\nstream\n${page2Stream}\nendstream\nendobj`,
            `7 0 obj << /Length ${cmap1.length} >>\nstream\n${cmap1}\nendstream\nendobj`,
            `8 0 obj << /Length ${cmap2.length} >>\nstream\n${cmap2}\nendstream\nendobj`,
            "%%EOF",
          ].join("\n"),
        );
        const extractedPages = yield* Effect.promise(() => extractPdfTextBounded(pdfTwoPages));
        assert.isTrue(extractedPages.includes("AB"));
        assert.isTrue(extractedPages.includes("XY"));

        // 2. Flate stream whose compressed payload legitimately ends with byte 0x0a (`\n`)!
        let payloadEndingInLf: Buffer | null = null;
        let expectedMarker = "";
        for (let salt = 0; salt < 4096; salt += 1) {
          const pad = String.fromCharCode(65 + (salt % 26)).repeat(1 + (salt % 11));
          const candidate = `BT /F1 12 Tf (FlateLfToken_${salt}_${pad}) Tj ET`;
          const deflated = deflateSync(Buffer.from(candidate, "latin1"));
          if (deflated[deflated.length - 1] === 0x0a) {
            payloadEndingInLf = deflated;
            expectedMarker = `FlateLfToken_${salt}_${pad}`;
            break;
          }
        }
        assert.isNotNull(payloadEndingInLf);
        if (payloadEndingInLf !== null) {
          const header = Buffer.from(
            `%PDF-1.4\n1 0 obj << /Length ${payloadEndingInLf.byteLength} /Filter /FlateDecode >>\nstream\n`,
            "latin1",
          );
          const footer = Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1");
          const lfPdf = new Uint8Array(Buffer.concat([header, payloadEndingInLf, footer]));
          const extractedLf = yield* Effect.promise(() => extractPdfTextBounded(lfPdf));
          assert.isTrue(extractedLf.includes(expectedMarker));
        }

        // 3. Delayed older index job (v1) must NOT cancel or supersede an already-enqueued v2 job.
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;
          const serviceScope = yield* Effect.scope;
          const ctx = yield* Effect.context();
          const runFork = Effect.runForkWith(ctx);

          yield* store.openScope(scopeA);
          const fileId = "file-mono-idx";
          const libPaths = yield* dirs.ensureLibraryFileDirectories(scopeA, fileId);
          writeFileSync(path.join(libPaths.versionsDir, "v1.md"), "v1", { mode: 0o400 });
          writeFileSync(path.join(libPaths.versionsDir, "v2.md"), "v2", { mode: 0o400 });
          writeFileSync(path.join(libPaths.currentDir, "doc.md"), "v2", { mode: 0o600 });
          const v1 = yield* store.commitLibraryFileWithVersion(scopeA, {
            file: {
              fileId,
              origin: "generated",
              relativePath: "doc.md",
              storagePath: `library/${fileId}/current/doc.md`,
              displayName: "doc.md",
              mimeType: "text/markdown",
              sizeBytes: 2,
            },
            version: {
              versionNumber: 1,
              snapshotPath: `library/${fileId}/versions/v1.md`,
              sha256: "h1",
              sizeBytes: 2,
              pinned: true,
            },
          });
          const v2Version = yield* store.recordLibraryFileVersion(scopeA, {
            fileId,
            versionNumber: 2,
            snapshotPath: `library/${fileId}/versions/v2.md`,
            sha256: "h2",
            sizeBytes: 2,
          });
          const v2File = (yield* store.getLibraryFile(scopeA, fileId))!;

          const msgSlot: { current: ((msg: unknown) => void) | null } = { current: null };
          const sentIds: Array<number> = [];
          const factory: ExtractionWorkerFactory = () => ({
            send: (raw) => {
              const id =
                typeof raw === "object" && raw !== null && "id" in raw && typeof raw.id === "number"
                  ? raw.id
                  : 1;
              sentIds.push(id);
            },
            onMessage: (h) => {
              msgSlot.current = h;
              return () => {
                msgSlot.current = null;
              };
            },
            onExit: () => () => undefined,
            terminate: () => undefined,
          });
          const indexer = makeStudioLibraryIndexer({
            store,
            directories: dirs,
            serviceScope,
            isScopeOpen: () => true,
            runFork: (eff) => {
              runFork(eff);
            },
            workerFactory: factory,
          });

          // Enqueue v2, wait until dispatched, then enqueue stale v1 -> v2 MUST NOT be cancelled!
          indexer.enqueue(scopeA, v2File, v2Version);
          for (let i = 0; i < 20 && sentIds.length === 0; i += 1) {
            yield* Effect.promise(() => new Promise((r) => setTimeout(r, 10)));
          }
          assert.strictEqual(sentIds.length, 1);
          indexer.enqueue(scopeA, v1.file, v1.version);
          msgSlot.current?.({ id: sentIds[0]!, text: "MONOTONIC_V2_TEXT" });
          yield* Effect.promise(() => indexer.whenIdle());
          assert.strictEqual(sentIds.length, 1);
          assert.strictEqual(
            (yield* store.searchLibraryFiles(scopeA, "MONOTONIC_V2_TEXT")).length,
            1,
          );
          indexer.dispose();
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "preserves last surviving backup copy when snapshot is missing on disk, enforces strictVerify without manifest when live edit differs, and paginates listLibraryFiles",
    () =>
      Effect.gen(function* () {
        const storageRoot = makeTempDir("zeke-stagec-lastcopy-db-");
        const studioRoot = makeTempDir("zeke-stagec-lastcopy-root-");
        const harness = makeStudioHarness({ storageRoot, studioRoot });

        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const dirs = yield* StudioDirectories;

          const created = yield* studio.createChat({
            title: "Last Copy Chat",
            expectedScope: scopeA,
          });
          assert.isTrue(created.ok);
          if (!created.ok) return;
          const chatId = created.data.chatId;
          const chatPaths = yield* dirs.ensureChatWorkDir(scopeA, chatId);

          // 1. Seed a file, delete its v1 snapshot on disk, and leave a `.preserve-prev-*` backup
          //    whose bytes match the v1 hash recorded in SQLite: recovery MUST NOT unlink it as a
          //    duplicate; it must promote a fresh verified snapshot first!
          const workReport = path.join(chatPaths.workDir, "report.txt");
          writeFileSync(workReport, "last-surviving-v1-bytes");
          const cap1 = yield* captureChatWorkFiles(store, dirs, scopeA, chatId);
          assert.strictEqual(cap1.captured.length, 1);
          const fileId = cap1.captured[0]!.file.fileId;
          const v1SnapRel = cap1.captured[0]!.version.snapshotPath;
          const v1SnapAbs = path.join(dirs.scopeDir(scopeA), ...v1SnapRel.split("/"));
          const libPaths = dirs.libraryFilePaths(scopeA, fileId);
          rmSync(v1SnapAbs, { force: true });
          const lastCopyBackup = path.join(libPaths.currentDir, `${preserveBackupPrefix}onlycopy`);
          writeFileSync(lastCopyBackup, "last-surviving-v1-bytes");

          const rec = yield* recoverInterruptedScopeStorage(store, dirs, scopeA);
          assert.isTrue(rec.repairedFileIds.includes(fileId));
          assert.isFalse(existsSync(lastCopyBackup));
          const versionsAfterBackup = yield* store.listLibraryFileVersions(scopeA, fileId);
          const hasVerifiedOnDisk = versionsAfterBackup.some((v) => {
            const p = path.join(dirs.scopeDir(scopeA), ...v.snapshotPath.split("/"));
            return existsSync(p) && readFileSync(p, "utf8") === "last-surviving-v1-bytes";
          });
          assert.isTrue(hasVerifiedOnDisk);

          // 2. Strict pre-delete verification WITHOUT manifest provenance when the latest snapshot
          //    is missing on disk AND live `current/` holds a different external edit:
          //    `captureChatWorkFiles(..., { strictVerify: true })` MUST preserve `workReport` in a
          //    fresh immutable snapshot instead of skipping!
          const manifestPath = path.join(chatPaths.chatDir, "staged-manifest.json");
          rmSync(manifestPath, { force: true });
          const allVersions = yield* store.listLibraryFileVersions(scopeA, fileId);
          for (const v of allVersions) {
            rmSync(path.join(dirs.scopeDir(scopeA), ...v.snapshotPath.split("/")), { force: true });
          }
          const currentAbs = path.join(libPaths.currentDir, "report.txt");
          writeFileSync(currentAbs, "unsaved-external-edit-in-current");
          const strictRes = yield* captureChatWorkFiles(store, dirs, scopeA, chatId, {
            strictVerify: true,
          });
          assert.strictEqual(strictRes.skippedRegularFiles, 0);
          const versionsAfterStrict = yield* store.listLibraryFileVersions(scopeA, fileId);
          const hasWorkCopySnapshot = versionsAfterStrict.some((v) => {
            const p = path.join(dirs.scopeDir(scopeA), ...v.snapshotPath.split("/"));
            return existsSync(p) && readFileSync(p, "utf8") === "last-surviving-v1-bytes";
          });
          const hasExternalEditSnapshot = versionsAfterStrict.some((v) => {
            const p = path.join(dirs.scopeDir(scopeA), ...v.snapshotPath.split("/"));
            return existsSync(p) && readFileSync(p, "utf8") === "unsaved-external-edit-in-current";
          });
          assert.isTrue(hasWorkCopySnapshot);
          assert.isTrue(hasExternalEditSnapshot);
          // Live `current/` MUST remain on the active external edit (never reverted to stale work copy)!
          assert.strictEqual(readFileSync(currentAbs, "utf8"), "unsaved-external-edit-in-current");

          // 2b. Missing `current/` directory itself is recreated & restored by startup recovery,
          //     and reconciling an older `.preserve-prev-*` backup preserves it in history WITHOUT
          //     overwriting newer live `current/` bytes!
          rmSync(libPaths.currentDir, { recursive: true, force: true });
          const missingDirRecovery = yield* recoverInterruptedScopeStorage(store, dirs, scopeA);
          assert.isTrue(missingDirRecovery.repairedFileIds.includes(fileId));
          assert.strictEqual(readFileSync(currentAbs, "utf8"), "unsaved-external-edit-in-current");
          const olderBackupAbs = path.join(libPaths.currentDir, `${preserveBackupPrefix}older`);
          writeFileSync(olderBackupAbs, "older-moved-aside-backup-bytes");
          yield* recoverInterruptedScopeStorage(store, dirs, scopeA);
          assert.isFalse(existsSync(olderBackupAbs));
          // Newer live `current/` MUST remain intact (never regressed to older backup)!
          assert.strictEqual(readFileSync(currentAbs, "utf8"), "unsaved-external-edit-in-current");

          // 2c. Strict pre-delete verification with a stale pruned working draft (`work/` holds
          //     v1, library advanced to newer v_new, v1 snapshot removed) preserves v1 in history
          //     WITHOUT overwriting newer live `current/`!
          const newerSrc = path.join(chatPaths.workDir, "newer-tmp.txt");
          writeFileSync(newerSrc, "newer-library-v25-bytes");
          const newerHash = yield* Effect.promise(() => sha256FileNoFollowAsync(newerSrc));
          yield* promoteFileVersionToLibrary({
            store,
            directories: dirs,
            scope: scopeA,
            fileId,
            sourceAbsPath: newerSrc,
            expectedSha256: newerHash.sha256,
            expectedSizeBytes: newerHash.sizeBytes,
            displayName: "report.txt",
            relativePath: "report.txt",
            origin: "generated",
            mimeType: "text/plain",
            sourceChatId: chatId,
          });
          rmSync(newerSrc, { force: true });
          // Remove all v1 snapshots AND original so `workReport` ("last-surviving-v1-bytes") is unbacked.
          for (const v of yield* store.listLibraryFileVersions(scopeA, fileId)) {
            if (v.sha256 !== newerHash.sha256) {
              rmSync(path.join(dirs.scopeDir(scopeA), ...v.snapshotPath.split("/")), {
                force: true,
              });
            }
          }
          rmSync(path.join(libPaths.originalDir, "report.txt"), { force: true });
          // Re-seed manifest so `workReport` is recognized as previously captured stale draft.
          const manifestFile = path.join(chatPaths.chatDir, "staged-manifest.json");
          const workV1Hash = yield* Effect.promise(() => sha256FileNoFollowAsync(workReport));
          writeFileSync(
            manifestFile,
            JSON.stringify([
              {
                fileId,
                stagedWorkRelPath: "report.txt",
                stagedSha256: workV1Hash.sha256,
              },
            ]),
          );
          yield* captureChatWorkFiles(store, dirs, scopeA, chatId, { strictVerify: true });
          assert.strictEqual(readFileSync(currentAbs, "utf8"), "newer-library-v25-bytes");

          // 3. Keyset pagination via `listLibraryFiles({ limit, after })` visits every file cleanly.
          for (let i = 0; i < 3; i += 1) {
            const extraPath = path.join(chatPaths.workDir, `page-${i}.txt`);
            writeFileSync(extraPath, `page-body-${i}`);
          }
          yield* captureChatWorkFiles(store, dirs, scopeA, chatId);
          const allUnpaged = yield* store.listLibraryFiles(scopeA, { limit: 100 });
          assert.isTrue(allUnpaged.length >= 4);
          const pagedIds: Array<string> = [];
          let cursor: { readonly updatedAt: string; readonly fileId: string } | undefined;
          while (true) {
            const batch = yield* store.listLibraryFiles(scopeA, {
              limit: 2,
              ...(cursor !== undefined ? { after: cursor } : {}),
            });
            if (batch.length === 0) break;
            for (const f of batch) pagedIds.push(f.fileId);
            const tail = batch.at(-1)!;
            cursor = { updatedAt: tail.updatedAt, fileId: tail.fileId };
            if (batch.length < 2) break;
          }
          assert.deepStrictEqual(
            pagedIds,
            allUnpaged.map((f) => f.fileId),
          );
        }).pipe(Effect.provide(harness.layer));
      }),
  );
});
