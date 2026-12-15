import { readStudioFileUrl, studioFileUrl, type RunTarget, type StudioScope } from "@zeke/shared";
import { Deferred, Effect, Exit, Layer } from "effect";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Accounts, SystemBrowser } from "../src/main/accounts/Accounts.ts";
import { CustomEmoji } from "../src/main/customEmoji/CustomEmoji.ts";
import { DocMediaPictures } from "../src/main/docMediaPictures/DocMediaPictures.ts";
import { LinkPreviewPictures } from "../src/main/linkPreviewPictures/LinkPreviewPictures.ts";
import { Clipboard } from "../src/main/members/Members.ts";
import { answerFileRequest } from "../src/main/messageFiles/fileProtocol.ts";
import { MessageFiles } from "../src/main/messageFiles/MessageFiles.ts";
import { SlackPictures } from "../src/main/slackPictures/SlackPictures.ts";
import { RunnerSupervisor } from "../src/main/studio/RunnerSupervisor.ts";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio, StudioConfig, StudioListener } from "../src/main/studio/Studio.ts";
import {
  restoreStudioArtifactVersion,
  snapshotChatWorkArtifacts,
} from "../src/main/studio/StudioArtifacts.ts";
import { makeDeferredSnapshotDrainer } from "../src/main/studio/studioSnapshotDrain.ts";
import { makeChatFileLock } from "../src/main/studio/studioFileActions.ts";
import {
  StudioDirectories,
  StudioDirectoriesConfig,
  StudioDirectoryError,
  StudioFileShell,
  studioRootForBuild,
} from "../src/main/studio/StudioDirectories.ts";
import {
  assertAgentWritableWorkPath,
  assertContainedPath,
  StudioPathContainmentError,
} from "../src/main/studio/studioPathContainment.ts";
import { WorkspaceIconPictures } from "../src/main/workspaceIcons/WorkspaceIconPictures.ts";
import { Workspaces } from "../src/main/workspaces/Workspaces.ts";

const scopeA: StudioScope = { accountId: "acct-a", workspaceId: "ws-a" };
const scopeB: StudioScope = { accountId: "acct-b", workspaceId: "ws-b" };

const defaultTarget: RunTarget = {
  provider: "claude-code",
  providerInstanceId: "claude-code:default",
  model: "claude-sonnet-4-6",
  options: { permissionMode: "supervised", reasoningEffort: "medium" },
};

const tempDirs: Array<string> = [];
const makeDir = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "zeke-studio-files-"));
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

describe("StudioDirectories, path containment, APFS versions & zeke-file://studio/", () => {
  it("enforces realpathSync.native containment against ../, symlink escapes to ~/.ssh, and writes to .zeke-versions/ or inputs/", async () => {
    const root = makeDir();
    const fakeSshDir = path.join(root, "fake-ssh");
    mkdirSync(fakeSshDir, { recursive: true });
    const fakePrivateKey = path.join(fakeSshDir, "id_rsa");
    writeFileSync(fakePrivateKey, "SECRET_SSH_KEY");

    const fileShellLayer = Layer.succeed(StudioFileShell, {
      trashItem: () => Effect.void,
      showItemInFolder: () => Effect.void,
      openPath: () => Effect.succeed(""),
      pickFiles: () => Effect.succeed([]),
      pickSavePath: () => Effect.succeed(null),
    });
    const dirsLayer = StudioDirectories.layer.pipe(
      Layer.provide([
        fileShellLayer,
        Layer.succeed(StudioDirectoriesConfig, {
          studioRoot: path.join(root, "studio"),
          buildServerKey: "so.zeke.desktop:prod",
        }),
      ]),
    );

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const directories = yield* StudioDirectories;
          // Lazy allocation: chatPaths does not create directories on disk yet.
          const lazyPaths = directories.chatPaths(scopeA, "chat-1");
          expect(existsSync(lazyPaths.chatDir)).toBe(false);

          const paths = yield* directories.ensureChatDirectories(scopeA, "chat-1");
          expect(existsSync(paths.inputsDir)).toBe(true);
          expect(existsSync(paths.workDir)).toBe(true);
          expect(existsSync(paths.versionsDir)).toBe(true);
          expect(process.platform === "win32" ? 0o700 : lstatSync(paths.chatDir).mode & 0o777).toBe(
            0o700,
          );

          // Blocks `../` traversal escaping work/.
          expect(() =>
            assertAgentWritableWorkPath(paths, "../outside.txt", { allowNonExistent: true }),
          ).toThrowError(StudioPathContainmentError);
          expect(() =>
            assertContainedPath(paths.workDir, "../../../../etc/passwd", {
              allowNonExistent: true,
            }),
          ).toThrowError(StudioPathContainmentError);

          // Blocks writes targeting `.zeke-versions/` and `inputs/`.
          expect(() =>
            assertAgentWritableWorkPath(paths, "../.zeke-versions/art-1/v1.txt", {
              allowNonExistent: true,
            }),
          ).toThrowError(StudioPathContainmentError);
          expect(() =>
            assertAgentWritableWorkPath(paths, path.join(paths.versionsDir, "art-1", "v1.txt"), {
              allowNonExistent: true,
            }),
          ).toThrowError(StudioPathContainmentError);
          expect(() =>
            assertAgentWritableWorkPath(paths, "../inputs/secret.csv", {
              allowNonExistent: true,
            }),
          ).toThrowError(StudioPathContainmentError);
          expect(() =>
            assertAgentWritableWorkPath(paths, path.join(paths.inputsDir, "secret.csv"), {
              allowNonExistent: true,
            }),
          ).toThrowError(StudioPathContainmentError);

          // Blocks symlink escape inside work/ pointing to ~/.ssh (fake-ssh).
          const escapeLink = path.join(paths.workDir, "ssh-link");
          symlinkSync(fakeSshDir, escapeLink);
          expect(() =>
            assertAgentWritableWorkPath(paths, path.join(escapeLink, "id_rsa")),
          ).toThrowError(StudioPathContainmentError);

          // Blocks dangling symlink pointing outside work/.
          const danglingLink = path.join(paths.workDir, "dangling");
          symlinkSync(path.join(fakeSshDir, "does-not-exist"), danglingLink);
          expect(() =>
            assertAgentWritableWorkPath(paths, danglingLink, { allowNonExistent: true }),
          ).toThrowError(StudioPathContainmentError);

          // Valid nested write inside work/ passes cleanly.
          const allowed = assertAgentWritableWorkPath(paths, "reports/q4.md", {
            allowNonExistent: true,
          });
          expect(allowed).toBe(path.join(paths.workDir, "reports", "q4.md"));

          // Missing root returns StudioPathContainmentError("root_unavailable"), not raw ENOENT.
          const missingPaths = directories.chatPaths(scopeA, "chat-missing");
          let caughtMissing: unknown;
          try {
            assertAgentWritableWorkPath(missingPaths, "report.md", { allowNonExistent: true });
          } catch (error) {
            caughtMissing = error;
          }
          expect(caughtMissing).toBeInstanceOf(StudioPathContainmentError);
          expect(
            caughtMissing instanceof StudioPathContainmentError ? caughtMissing.reason : null,
          ).toBe("root_unavailable");

          // Dangling symlink at a chat directory slot is rejected by ensureChatDirectories and trashChatDirectory.
          const poisonedPaths = directories.chatPaths(scopeA, "chat-dangling");
          mkdirSync(path.dirname(poisonedPaths.chatDir), { recursive: true });
          symlinkSync(path.join(root, "does-not-exist"), poisonedPaths.chatDir);
          const ensurePoisoned = yield* Effect.exit(
            directories.ensureChatDirectories(scopeA, "chat-dangling"),
          );
          expect(Exit.isFailure(ensurePoisoned)).toBe(true);
          const trashPoisoned = yield* Effect.exit(
            directories.trashChatDirectory(scopeA, "chat-dangling"),
          );
          expect(Exit.isFailure(trashPoisoned)).toBe(true);
        }).pipe(Effect.provide(dirsLayer)),
      ),
    );
  });

  it("copies user attachments into inputs/ without mutating originals and snapshots APFS versions with dedup, 20-version retention preserving v1 + latest, and non-destructive Restore", async () => {
    const root = makeDir();
    const externalOriginal = path.join(root, "original-budget.csv");
    writeFileSync(externalOriginal, "month,revenue\nJan,100\n");

    const fileShellLayer = Layer.succeed(StudioFileShell, {
      trashItem: () => Effect.void,
      showItemInFolder: () => Effect.void,
      openPath: () => Effect.succeed(""),
      pickFiles: () => Effect.succeed([]),
      pickSavePath: () => Effect.succeed(null),
    });
    const dirsLayer = StudioDirectories.layer.pipe(
      Layer.provide([
        fileShellLayer,
        Layer.succeed(StudioDirectoriesConfig, {
          studioRoot: path.join(root, "studio"),
          buildServerKey: "so.zeke.desktop:prod",
        }),
      ]),
    );
    const storeLayer = StudioStore.layer({ storageRoot: path.join(root, "store") });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const directories = yield* StudioDirectories;
          const store = yield* StudioStore;
          const chat = yield* store.createChat(scopeA, { title: "Q4 Model" });

          // Attach external file -> copied into inputs/, original untouched even if inputs copy is read.
          const attachment = yield* directories.copyAttachmentToInputs(
            scopeA,
            chat.chatId,
            externalOriginal,
          );
          expect(attachment.relativePath).toBe("inputs/original-budget.csv");
          const chatPaths = directories.chatPaths(scopeA, chat.chatId);
          expect(readFileSync(path.join(chatPaths.inputsDir, "original-budget.csv"), "utf8")).toBe(
            "month,revenue\nJan,100\n",
          );
          expect(readFileSync(externalOriginal, "utf8")).toBe("month,revenue\nJan,100\n");

          // Attaching the same filename again deduplicates cleanly (`-2.csv`), and directories / internal studioRoot paths are refused.
          const attachment2 = yield* directories.copyAttachmentToInputs(
            scopeA,
            chat.chatId,
            externalOriginal,
          );
          expect(attachment2.relativePath).toBe("inputs/original-budget-2.csv");
          const dirReject = yield* Effect.exit(
            directories.copyAttachmentToInputs(scopeA, chat.chatId, root),
          );
          expect(Exit.isFailure(dirReject)).toBe(true);
          const internalReject = yield* Effect.exit(
            directories.copyAttachmentToInputs(
              scopeA,
              chat.chatId,
              path.join(chatPaths.inputsDir, "original-budget.csv"),
            ),
          );
          expect(Exit.isFailure(internalReject)).toBe(true);

          // Create an artifact inside work/ and a symlink pointing outside work/ (symlink MUST be ignored!).
          const workFile = path.join(chatPaths.workDir, "deck.md");
          writeFileSync(workFile, "# Slide 1 — v1");
          symlinkSync(externalOriginal, path.join(chatPaths.workDir, "escaped-link.csv"));

          // Snapshot 1 -> creates v1 (pinned) and ignores symlink.
          const scan1 = yield* snapshotChatWorkArtifacts(
            store,
            directories,
            scopeA,
            chat.chatId,
            null,
          );
          expect(scan1.createdVersions).toHaveLength(1);
          const artifactId = scan1.createdVersions[0]!.artifact.artifactId;
          expect(scan1.createdVersions[0]!.version.versionNumber).toBe(1);
          expect(scan1.createdVersions[0]!.version.pinned).toBe(true);
          expect(existsSync(scan1.createdVersions[0]!.version.snapshotPath)).toBe(true);
          expect(
            process.platform === "win32"
              ? 0o400
              : lstatSync(scan1.createdVersions[0]!.version.snapshotPath).mode & 0o777,
          ).toBe(0o400);

          // Unchanged file MUST NOT create duplicate v2.
          const scanNoop = yield* snapshotChatWorkArtifacts(
            store,
            directories,
            scopeA,
            chat.chatId,
            null,
          );
          expect(scanNoop.createdVersions).toHaveLength(0);

          // Edit 24 more times (v2..v25) -> retention keeps 20 versions while ALWAYS keeping v1 and latest (v25)!
          for (let n = 2; n <= 25; n += 1) {
            writeFileSync(workFile, `# Slide 1 — v${n}`);
            const scan = yield* snapshotChatWorkArtifacts(
              store,
              directories,
              scopeA,
              chat.chatId,
              null,
            );
            expect(scan.createdVersions).toHaveLength(1);
            expect(scan.createdVersions[0]!.version.versionNumber).toBe(n);
          }

          const versionsAfter25 = yield* store.listArtifactVersions(scopeA, artifactId);
          expect(versionsAfter25).toHaveLength(20);
          const versionNumbers = versionsAfter25.map((v) => v.versionNumber);
          expect(versionNumbers[0]).toBe(25); // latest preserved
          expect(versionNumbers.at(-1)).toBe(1); // v1 preserved
          expect(versionNumbers).not.toContain(2); // middle versions pruned
          expect(versionNumbers).not.toContain(6);

          // Unsaved external edit made right before Restore (e.g. inside the 750ms watcher window)
          // MUST be snapshotted first as v26 so Restore to v1 (v27) is 100% non-destructive!
          writeFileSync(workFile, "# Slide 1 — unsaved external edit");
          const restored = yield* restoreStudioArtifactVersion(
            store,
            directories,
            scopeA,
            artifactId,
            1,
          );
          expect(restored.version.versionNumber).toBe(27);
          expect(readFileSync(workFile, "utf8")).toBe("# Slide 1 — v1");
          expect(readFileSync(restored.version.snapshotPath, "utf8")).toBe("# Slide 1 — v1");

          const v1StillIntact = yield* store.getArtifactVersion(scopeA, artifactId, 1);
          const v25StillIntact = yield* store.getArtifactVersion(scopeA, artifactId, 25);
          const v26UnsavedPreserved = yield* store.getArtifactVersion(scopeA, artifactId, 26);
          expect(v1StillIntact).toBeDefined();
          expect(v25StillIntact).toBeDefined();
          expect(v26UnsavedPreserved).toBeDefined();
          expect(readFileSync(v25StillIntact!.snapshotPath, "utf8")).toBe("# Slide 1 — v25");
          expect(readFileSync(v26UnsavedPreserved!.snapshotPath, "utf8")).toBe(
            "# Slide 1 — unsaved external edit",
          );

          // Budget exhaustion defers remaining files and automatically drains across >= 18
          // continuation passes without stopping short or oscillating (proving large output sets
          // up to `studioMaxScanFiles` all complete).
          const budgetChat = yield* store.createChat(scopeA, { title: "Budget Resume" });
          const budgetPaths = yield* directories.ensureChatDirectories(scopeA, budgetChat.chatId);
          const fixedTime = new Date("2026-01-01T00:00:00.000Z");
          for (let i = 0; i < 19; i += 1) {
            const p = path.join(budgetPaths.workDir, `file-${String(i).padStart(2, "0")}.bin`);
            writeFileSync(p, String.fromCharCode(65 + i).repeat(20));
            utimesSync(p, fixedTime, fixedTime);
          }
          const reportMd = path.join(budgetPaths.workDir, "report.md");
          writeFileSync(reportMd, "R".repeat(15));
          utimesSync(reportMd, fixedTime, fixedTime);

          // Initial full scan tracks all 20 files at v1.
          const initScan = yield* snapshotChatWorkArtifacts(
            store,
            directories,
            scopeA,
            budgetChat.chatId,
            null,
          );
          expect(initScan.createdVersions.length).toBe(20);

          // Overwrite report.md in-place with same size & equal mtime so all 19 filler files sort ahead of it.
          writeFileSync(reportMd, "X".repeat(15));
          utimesSync(reportMd, fixedTime, fixedTime);

          // Scan 1 (20-byte budget): hashes file-00.bin (20B) and defers the remaining 19 files.
          const bScan1 = yield* snapshotChatWorkArtifacts(
            store,
            directories,
            scopeA,
            budgetChat.chatId,
            null,
            { maxVersions: 20, maxScanTotalBytes: 20 },
          );
          expect(bScan1.createdVersions.length).toBe(0);
          expect(bScan1.hasDeferredFiles).toBe(true);

          // Automatic yielded continuation drain completes all 19 deferred files across 19 passes
          // without stopping short at 16 passes, oscillating, or needing another run/rescan.
          const drainScope = yield* Effect.scope;
          const drainCtx = yield* Effect.context();
          const drainLock = makeChatFileLock();
          const drainFinished = yield* Deferred.make<void>();
          let drainNotifiedCount = 0;
          const testDrainer = makeDeferredSnapshotDrainer({
            store,
            directories,
            serviceScope: drainScope,
            runFork: Effect.runForkWith(drainCtx),
            withChatFileLock: drainLock,
            isScopeOpen: () => true,
            hasActiveRunForChat: () => false,
            emitVisibleOrBackground: () =>
              Effect.sync(() => {
                drainNotifiedCount += 1;
              }),
            maxVersions: 20,
            maxScanTotalBytes: 20,
            yieldDelayMs: 1,
            onDrainComplete: () => Deferred.succeed(drainFinished, undefined).pipe(Effect.asVoid),
          });
          testDrainer.schedule(
            scopeA,
            `${scopeA.accountId}:${scopeA.workspaceId}`,
            budgetChat.chatId,
            null,
            bScan1,
          );
          yield* Deferred.await(drainFinished);
          expect(drainNotifiedCount).toBe(1);
          const budgetArtifacts = yield* store.listArtifacts(scopeA, budgetChat.chatId);
          const reportArtifact = budgetArtifacts.find((a) => a.relativePath === "report.md");
          expect(reportArtifact).toBeDefined();
          const reportVersions = yield* store.listArtifactVersions(
            scopeA,
            reportArtifact!.artifactId,
          );
          expect(reportVersions[0]?.versionNumber).toBe(2);

          // Large settled unchanged files (>= 1 MB) verified once cost 0 bytes against the scan
          // budget on subsequent scans, AND modifying a cached file invalidates it to produce v2.
          const largeChat = yield* store.createChat(scopeA, { title: "Large Unchanged Fast Path" });
          const largePaths = yield* directories.ensureChatDirectories(scopeA, largeChat.chatId);
          const bigA = path.join(largePaths.workDir, "a.bin");
          const bigB = path.join(largePaths.workDir, "b.bin");
          const bigReport = path.join(largePaths.workDir, "report.pdf");
          const oldTime = new Date(Date.now() - 10_000);
          writeFileSync(bigA, Buffer.alloc(1_100 * 1024, 0x41));
          writeFileSync(bigB, Buffer.alloc(1_100 * 1024, 0x42));
          writeFileSync(bigReport, "%PDF-1.4 v1");
          utimesSync(bigA, oldTime, oldTime);
          utimesSync(bigB, oldTime, oldTime);
          utimesSync(bigReport, oldTime, oldTime);

          // Initial full scan records v1 and populates the verified clean stat cache for bigA & bigB.
          // (Pass racyMtimeSafetyMs: 0 here because utimesSync cannot backdate ctime in fast tests.)
          const largeInit = yield* snapshotChatWorkArtifacts(
            store,
            directories,
            scopeA,
            largeChat.chatId,
            null,
            { racyMtimeSafetyMs: 0 },
          );
          expect(largeInit.createdVersions.length).toBe(3);

          // Same-size edit to report.pdf with identical old mtime (worst-case sort order behind bigA & bigB).
          writeFileSync(bigReport, "%PDF-1.4 v2");
          utimesSync(bigReport, oldTime, oldTime);

          // Tight 1.5 MB budget (< 2.2 MB total of bigA + bigB): bigA & bigB hit clean cache (0 bytes),
          // so report.pdf v2 is captured immediately in Pass 1 with zero deferred files!
          const largeScan = yield* snapshotChatWorkArtifacts(
            store,
            directories,
            scopeA,
            largeChat.chatId,
            null,
            { maxVersions: 20, maxScanTotalBytes: 1_500 * 1024, racyMtimeSafetyMs: 0 },
          );
          expect(largeScan.hasDeferredFiles).toBe(false);
          expect(largeScan.createdVersions.map((c) => c.artifact.relativePath)).toEqual([
            "report.pdf",
          ]);
          expect(largeScan.createdVersions[0]?.version.versionNumber).toBe(2);

          // Modifying a previously cached >= 1 MB file in-place (same size) invalidates the cache
          // and records v2 cleanly.
          writeFileSync(bigA, Buffer.alloc(1_100 * 1024, 0x43));
          const largeModifiedScan = yield* snapshotChatWorkArtifacts(
            store,
            directories,
            scopeA,
            largeChat.chatId,
            null,
            { maxVersions: 20, maxScanTotalBytes: 1_500 * 1024, racyMtimeSafetyMs: 0 },
          );
          expect(largeModifiedScan.createdVersions.map((c) => c.artifact.relativePath)).toEqual([
            "a.bin",
          ]);
          expect(largeModifiedScan.createdVersions[0]?.version.versionNumber).toBe(2);
        }).pipe(Effect.provide(Layer.merge(dirsLayer, storeLayer))),
      ),
    );
  });

  it("serves zeke-file://studio/<artifactId>/<version> strictly for the active scope, refuses cross-account/workspace reads, downgrades active HTML/SVG MIME, and trashes ONLY deleted chat folders", async () => {
    const root = makeDir();
    let selectedScope: StudioScope | null = scopeA;
    let failTrashOnce = true;
    const trashedPaths: Array<string> = [];
    const workspaceListeners: Array<Effect.Effect<void>> = [];

    let accountStatus: "signed-in" | "signed-out" = "signed-in";

    const accountsLayer = Layer.mock(Accounts)({
      view: Effect.sync(() => ({
        _tag: "AccountsView" as const,
        server: "configured" as const,
        remembersAccounts: true,
        accounts: [
          {
            id: scopeA.accountId,
            name: "Account A",
            email: "a@test.invalid",
            status: accountStatus,
          },
        ],
        signIn: "idle" as const,
        notice: null,
      })),
      noServerNotice: "",
      follow: () => Effect.void,
      beforeSignOut: () => Effect.void,
    });
    const workspacesLayer = Layer.mock(Workspaces)({
      view: Effect.sync(() => ({
        _tag: "WorkspacesView" as const,
        selected: selectedScope,
        accounts: [],
        notice: null,
      })),
      membershipOf: () => Effect.succeed("confirmed" as const),
      follow: (cb) =>
        Effect.sync(() => {
          workspaceListeners.push(cb);
        }),
    });
    const supervisorLayer = Layer.mock(RunnerSupervisor)({
      state: () => ({
        phase: "ready" as const,
        epoch: 1,
        consecutiveCrashes: 0,
        suspended: false,
        activeRunCount: 0,
        trackedPgidCount: 0,
      }),
      subscribe: () => () => undefined,
      start: Effect.void,
      waitUntilReady: () => Effect.succeed(true),
      probeCapabilities: () => Effect.succeed([]),
      dispatchRun: () => Effect.succeed(true),
      cancelRun: () => Effect.void,
      forgetRun: () => Effect.void,
      activeRunCount: () => 0,
    });
    const fileShellLayer = Layer.succeed(StudioFileShell, {
      trashItem: (filePath) =>
        Effect.suspend(() => {
          if (failTrashOnce) {
            failTrashOnce = false;
            return Effect.fail(
              new StudioDirectoryError({
                code: "io_error",
                message: "Finder could not move file to Trash.",
              }),
            );
          }
          trashedPaths.push(filePath);
          rmSync(filePath, { recursive: true, force: true });
          return Effect.void;
        }),
      showItemInFolder: () => Effect.void,
      openPath: () => Effect.succeed(""),
      pickFiles: () => Effect.succeed([]),
      pickSavePath: () => Effect.succeed(null),
    });
    const dirsLayer = StudioDirectories.layer.pipe(
      Layer.provide([
        fileShellLayer,
        Layer.succeed(StudioDirectoriesConfig, {
          studioRoot: path.join(root, "studio"),
          buildServerKey: "so.zeke.desktop:prod",
        }),
      ]),
    );
    const storeLayer = StudioStore.layer({ storageRoot: path.join(root, "store") });
    const studioDeps = Layer.mergeAll(
      accountsLayer,
      workspacesLayer,
      storeLayer,
      dirsLayer,
      fileShellLayer,
      supervisorLayer,
      Layer.succeed(StudioListener, { changed: () => Effect.void, invalidated: () => Effect.void }),
      Layer.succeed(SystemBrowser, { open: () => Effect.void }),
      Layer.succeed(Clipboard, { writeText: () => Effect.void }),
      Layer.succeed(StudioConfig, { enabled: true }),
    );
    const protocolDeps = Layer.mergeAll(
      studioDeps,
      Studio.layer.pipe(Layer.provide(studioDeps)),
      Layer.mock(MessageFiles)({}),
      Layer.mock(SlackPictures)({}),
      Layer.mock(LinkPreviewPictures)({}),
      Layer.mock(CustomEmoji)({}),
      Layer.mock(WorkspaceIconPictures)({}),
      Layer.mock(DocMediaPictures)({}),
    );

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const studio = yield* Studio;
          const directories = yield* StudioDirectories;

          const chat1 = yield* studio.createChat({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
            title: "Chat 1",
            lastTarget: defaultTarget,
          });
          const chat2 = yield* studio.createChat({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
            title: "Chat 2",
            lastTarget: defaultTarget,
          });
          expect(chat1.ok && chat2.ok).toBe(true);
          if (!chat1.ok || !chat2.ok) return;

          const p1 = yield* directories.ensureChatDirectories(scopeA, chat1.data.chatId);
          const p2 = yield* directories.ensureChatDirectories(scopeA, chat2.data.chatId);
          writeFileSync(path.join(p1.workDir, "summary.md"), "Private markdown content");
          writeFileSync(path.join(p1.workDir, "malicious.html"), "<script>alert(1)</script>");
          writeFileSync(path.join(p2.workDir, "keep.txt"), "Sibling chat file");

          const rescan = yield* studio.rescanChatArtifacts(scopeA, chat1.data.chatId);
          expect(rescan).toEqual({ ok: true, data: { createdCount: 2 } });

          const page = yield* studio.getChatPage(scopeA, chat1.data.chatId);
          expect(page.ok).toBe(true);
          if (!page.ok) return;

          const mdItem = page.data.artifacts.find((a) => a.artifact.displayName === "summary.md");
          const htmlItem = page.data.artifacts.find(
            (a) => a.artifact.displayName === "malicious.html",
          );
          expect(mdItem).toBeDefined();
          expect(htmlItem).toBeDefined();

          // URL parser strictness check.
          const mdUrl = studioFileUrl(mdItem!.artifact.artifactId, 1);
          expect(readStudioFileUrl(mdUrl)).toEqual({
            artifactId: mdItem!.artifact.artifactId,
            versionNumber: 1,
          });
          expect(readStudioFileUrl("zeke-file://studio/../etc/1")).toBeUndefined();
          expect(readStudioFileUrl("zeke-file://studio/art-1/0")).toBeUndefined();
          expect(readStudioFileUrl("zeke-file://studio/art-1/1?foo=bar")).toBeUndefined();

          // Active scopeA receives bytes with strict sandbox headers.
          const okRes = yield* answerFileRequest({ method: "GET", url: mdUrl });
          expect(okRes.status).toBe(200);
          expect(okRes.headers.get("content-type")).toBe("text/markdown");
          expect(okRes.headers.get("x-content-type-options")).toBe("nosniff");
          expect(okRes.headers.get("cache-control")).toBe("no-store");
          expect(okRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
          expect(yield* Effect.promise(() => okRes.text())).toBe("Private markdown content");

          // Active HTML/SVG NEVER served as text/html inline.
          const htmlRes = yield* answerFileRequest({
            method: "GET",
            url: studioFileUrl(htmlItem!.artifact.artifactId, 1),
          });
          expect(htmlRes.status).toBe(200);
          expect(htmlRes.headers.get("content-type")).toBe("application/octet-stream");

          // Switching active account/workspace to scopeB immediately refuses scopeA's artifact URL!
          selectedScope = scopeB;
          for (const cb of workspaceListeners) {
            yield* cb;
          }
          const crossScopeRes = yield* answerFileRequest({ method: "GET", url: mdUrl });
          expect(crossScopeRes.status).toBe(404);

          // Switch back to scopeA and delete chat1 -> moves ONLY chat1 folder to Trash; chat2 stays intact!
          selectedScope = scopeA;
          for (const cb of workspaceListeners) {
            yield* cb;
          }
          // Failed OS Trash move reports an error, keeps chat1 visible, and allows clean retry!
          const failedDel = yield* studio.deleteChat(scopeA, chat1.data.chatId);
          expect(failedDel).toMatchObject({ ok: false, error: "internal_error" });
          const stillVisible = yield* studio.getChatPage(scopeA, chat1.data.chatId);
          expect(stillVisible.ok).toBe(true);
          expect(existsSync(p1.chatDir)).toBe(true);

          // Retrying deleteChat once Trash succeeds moves ONLY chat1 folder to Trash; chat2 stays intact!
          const del = yield* studio.deleteChat(scopeA, chat1.data.chatId);
          expect(del).toEqual({ ok: true, data: { deleted: true, trashedFolder: true } });
          expect(trashedPaths).toEqual([p1.chatDir]);
          expect(existsSync(p1.chatDir)).toBe(false);
          expect(existsSync(path.join(p2.workDir, "keep.txt"))).toBe(true);

          // Deleted chat's artifact URL is now refused.
          const afterDeleteRes = yield* answerFileRequest({ method: "GET", url: mdUrl });
          expect(afterDeleteRes.status).toBe(404);
        }).pipe(Effect.provide(protocolDeps)),
      ),
    );
  });

  it("validates chatId/attachments, stages read-only preview for historical external opens, lazily creates chats on pick, and trashes signed-out account Studio folders", async () => {
    const root = makeDir();
    const externalCsv = path.join(root, "q4.csv");
    writeFileSync(externalCsv, "k,v\na,1\n");
    const openedPaths: Array<string> = [];
    const trashedPaths: Array<string> = [];
    const dispatchedPrompts: Array<string> = [];
    let pickedFiles: ReadonlyArray<string> = [];

    let accountStatus: "signed-in" | "signed-out" = "signed-in";

    const accountsLayer = Layer.mock(Accounts)({
      view: Effect.sync(() => ({
        _tag: "AccountsView" as const,
        server: "configured" as const,
        remembersAccounts: true,
        accounts: [
          {
            id: scopeA.accountId,
            name: "Account A",
            email: "a@test.invalid",
            status: accountStatus,
          },
        ],
        signIn: "idle" as const,
        notice: null,
      })),
      noServerNotice: "",
      follow: () => Effect.void,
      beforeSignOut: () => Effect.void,
    });
    const workspacesLayer = Layer.mock(Workspaces)({
      view: Effect.succeed({
        _tag: "WorkspacesView" as const,
        selected: scopeA,
        accounts: [],
        notice: null,
      }),
      membershipOf: () => Effect.succeed("confirmed" as const),
      follow: () => Effect.void,
    });
    const supervisorLayer = Layer.mock(RunnerSupervisor)({
      state: () => ({
        phase: "ready" as const,
        epoch: 1,
        consecutiveCrashes: 0,
        suspended: false,
        activeRunCount: 0,
        trackedPgidCount: 0,
      }),
      subscribe: () => () => undefined,
      start: Effect.void,
      waitUntilReady: () => Effect.succeed(true),
      probeCapabilities: () => Effect.succeed([]),
      dispatchRun: (_scope, input) =>
        Effect.sync(() => {
          dispatchedPrompts.push(input.prompt);
          return true;
        }),
      cancelRun: () => Effect.void,
      forgetRun: () => Effect.void,
      activeRunCount: () => 0,
    });
    const fileShellLayer = Layer.succeed(StudioFileShell, {
      trashItem: (filePath) =>
        Effect.sync(() => {
          trashedPaths.push(filePath);
          rmSync(filePath, { recursive: true, force: true });
        }),
      showItemInFolder: () => Effect.void,
      openPath: (filePath) =>
        Effect.sync(() => {
          openedPaths.push(filePath);
          return "";
        }),
      pickFiles: () => Effect.sync(() => pickedFiles),
      pickSavePath: () => Effect.succeed(null),
    });
    const dirsLayer = StudioDirectories.layer.pipe(
      Layer.provide([
        fileShellLayer,
        Layer.succeed(StudioDirectoriesConfig, {
          studioRoot: path.join(root, "studio"),
          buildServerKey: "so.zeke.desktop:prod",
        }),
      ]),
    );
    const storeLayer = StudioStore.layer({ storageRoot: path.join(root, "store") });
    const studioDeps = Layer.mergeAll(
      accountsLayer,
      workspacesLayer,
      storeLayer,
      dirsLayer,
      fileShellLayer,
      supervisorLayer,
      Layer.succeed(StudioListener, { changed: () => Effect.void, invalidated: () => Effect.void }),
      Layer.succeed(SystemBrowser, { open: () => Effect.void }),
      Layer.succeed(Clipboard, { writeText: () => Effect.void }),
      Layer.succeed(StudioConfig, { enabled: true }),
    );
    const fullLayer = Layer.mergeAll(studioDeps, Studio.layer.pipe(Layer.provide(studioDeps)));

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const studio = yield* Studio;
          const directories = yield* StudioDirectories;

          // Cancelling pickAttachments with chatId: null creates ZERO stray chats.
          pickedFiles = [];
          const cancelledPick = yield* studio.pickAttachments(scopeA, null, defaultTarget);
          expect(cancelledPick).toEqual({ ok: true, data: { chatId: null, attachments: [] } });
          expect((yield* studio.getSnapshot).chats).toHaveLength(0);

          // Picking a real file with chatId: null lazily creates one chat and copies into inputs/.
          pickedFiles = [externalCsv];
          const realPick = yield* studio.pickAttachments(scopeA, null, defaultTarget);
          expect(realPick.ok).toBe(true);
          if (!realPick.ok || realPick.data.chatId === null) return;
          const chatId = realPick.data.chatId;
          expect(realPick.data.attachments).toHaveLength(1);
          expect(realPick.data.attachments[0]?.relativePath).toBe("inputs/q4.csv");

          // Invalid chatId returns typed error instead of crashing.
          const badRescan = yield* studio.rescanChatArtifacts(scopeA, "../evil");
          expect(badRescan).toMatchObject({ ok: false, error: "not_found" });

          // startRun rejects uncontained or nonexistent attachment refs.
          const badAttRun = yield* studio.startRun({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
            chatId,
            clientRequestId: "bad-att-1",
            prompt: "Read outside file",
            target: defaultTarget,
            attachments: [
              {
                name: "passwd",
                relativePath: "inputs/../../etc/passwd",
                mimeType: "text/plain",
                sizeBytes: 10,
              },
            ],
          });
          expect(badAttRun).toMatchObject({ ok: false, error: "invalid_request" });

          // Create v1 and v2, then open historical v1 externally -> stages a read-only temp copy (NEVER passes .zeke-versions/).
          const paths = yield* directories.ensureChatDirectories(scopeA, chatId);
          writeFileSync(path.join(paths.workDir, "memo.md"), "Version 1");
          yield* studio.rescanChatArtifacts(scopeA, chatId);
          writeFileSync(path.join(paths.workDir, "memo.md"), "Version 2");
          yield* studio.rescanChatArtifacts(scopeA, chatId);

          const page = yield* studio.getChatPage(scopeA, chatId);
          expect(page.ok).toBe(true);
          if (!page.ok) return;
          const memo = page.data.artifacts.find((a) => a.artifact.displayName === "memo.md");
          expect(memo).toBeDefined();

          const openV1 = yield* studio.openArtifactExternal({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
            artifactId: memo!.artifact.artifactId,
            versionNumber: 1,
          });
          expect(openV1).toEqual({ ok: true, data: { opened: true } });
          const openedHistorical = openedPaths.at(-1)!;
          expect(openedHistorical).not.toContain(".zeke-versions");
          expect(openedHistorical).toContain(path.join(paths.chatDir, ".previews"));
          expect(readFileSync(openedHistorical, "utf8")).toBe("Version 1");
          expect(
            process.platform === "win32" ? 0o400 : lstatSync(openedHistorical).mode & 0o777,
          ).toBe(0o400);

          // Starting a run with an attached file delivers its verified inputs/ path in the dispatched prompt
          // while keeping messages.content clean in SQLite.
          const attRun = yield* studio.startRun({
            accountId: scopeA.accountId,
            workspaceId: scopeA.workspaceId,
            chatId,
            clientRequestId: "good-att-1",
            prompt: "Summarize the attached CSV",
            target: defaultTarget,
            attachments: realPick.data.attachments,
          });
          expect(attRun.ok).toBe(true);
          yield* Effect.sleep("25 millis");
          expect(dispatchedPrompts.at(-1)).toContain("q4.csv");
          expect(dispatchedPrompts.at(-1)).toContain(path.join(paths.inputsDir, "q4.csv"));
          expect(dispatchedPrompts.at(-1)).toContain("Summarize the attached CSV");
          const pageWithMsg = yield* studio.getChatPage(scopeA, chatId);
          expect(pageWithMsg.ok).toBe(true);
          if (!pageWithMsg.ok) return;
          const userMsg = pageWithMsg.data.messages.find((m) => m.role === "user");
          expect(userMsg?.content).toBe("Summarize the attached CSV");

          // Signed-in account CANNOT have its local Studio files probed or trashed via account-removal IPC.
          expect(yield* studio.hasAccountData(scopeA.accountId)).toBe(false);
          const blockedSignedIn = yield* studio.deleteAccountData(scopeA.accountId);
          expect(blockedSignedIn).toMatchObject({ ok: false, error: "scope_mismatch" });

          // Once signed out, account-partitioned data check & Trash works even when `workspaces.view.accounts` is empty.
          accountStatus = "signed-out";
          expect(yield* studio.hasAccountData(scopeA.accountId)).toBe(true);
          const delAcct = yield* studio.deleteAccountData(scopeA.accountId);
          expect(delAcct).toEqual({ ok: true, data: { trashedAccount: true } });
          expect(yield* studio.hasAccountData(scopeA.accountId)).toBe(false);
          expect(existsSync(openedHistorical)).toBe(false);
          expect(trashedPaths.length).toBeGreaterThan(0);
        }).pipe(Effect.provide(fullLayer)),
      ),
    );
  });

  it("isolates development Studio data under ~/.zeke-dev/studio and keeps installed builds in ~/.zeke/studio", () => {
    expect(studioRootForBuild("/Users/test", "development")).toBe(
      path.join("/Users/test", ".zeke-dev", "studio"),
    );
    expect(studioRootForBuild("/Users/test", "installed")).toBe(
      path.join("/Users/test", ".zeke", "studio"),
    );
  });
});
