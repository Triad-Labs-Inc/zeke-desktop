import type { StudioChat, StudioProjectCodebase, StudioScope } from "@zeke/shared";
import { isManagedStudioCodebaseOrigin } from "@zeke/shared/studioState";
import { Effect } from "effect";
import { lstatSync, readdirSync, realpathSync, rmdirSync } from "node:fs";
import type { StudioAnswer, StudioChatWorktreeInfo } from "../../studioIpc.ts";
import type { ChatPrivateFile } from "./store/studioCodebaseOps.ts";
import type { StudioStoreService } from "./store/StudioStore.ts";
import type { StudioDirectoriesService } from "./StudioDirectories.ts";
import { canonicalizeCodebaseFolder, resolveGitBinary } from "./studioCodebases.ts";
import { noPrivateCopies, type PrivateCopies } from "./studioPrivatePaths.ts";
import {
  chatWorktreeContainerDir,
  chatWorktreeDir,
  checkoutLeaseKey,
  inspectWorktreeChanges,
  type OwnedWorktree,
  removeOwnedWorktree,
  type StudioCheckoutLeases,
  verifyOwnedWorktree,
} from "./studioWorktrees.ts";
import { hasClonedRepositoryInWorkDir } from "./studioWorkScan.ts";

/**
 * A thread's worktree as the delete dialog and the thread header see it:
 * what is uncommitted or unpushed there, removing it on an explicit delete,
 * and opening the folder the thread works in. Settling a thread never comes
 * here; only an explicit delete with `removeWorktree` removes a folder, and
 * only one Git lists as this thread's worktree inside Studio's storage.
 */

const noWorktree: StudioChatWorktreeInfo = {
  hasWorktree: false,
  worktreeCount: 0,
  codebaseName: null,
  branch: null,
  worktreePath: null,
  modifiedCount: 0,
  unpushedCount: 0,
  hasBranchlessCommits: false,
  couldNotCheck: false,
  hasClonedRepository: false,
};

const notFound = {
  ok: false as const,
  error: "not_found" as const,
  message: "Studio conversation was not found.",
};

const isDirectory = (candidate: string): boolean => {
  try {
    return lstatSync(candidate).isDirectory();
  } catch {
    return false;
  }
};

export interface ChatWorktreeContext {
  readonly scope: StudioScope;
  readonly chat: StudioChat;
  readonly codebase: StudioProjectCodebase | undefined;
  /** Every codebase in the scope (including moved/archived ones) so existing worktrees stay discoverable. */
  readonly scopeCodebases: ReadonlyArray<StudioProjectCodebase>;
  /** Private files (`.env`) copied into the thread's worktrees (`studioPrivatePaths.ts`). */
  readonly privateFiles: ReadonlyArray<ChatPrivateFile>;
}

/** A coding thread's verified Git checkout, for diff and PR reads. */
export interface ChatGitFolder {
  readonly git: string;
  readonly folder: string;
  readonly codebase: StudioProjectCodebase;
  readonly mode: "worktree" | "main";
  /** Private files Zeke copied in: never part of the thread's changes. */
  readonly privateCopies: PrivateCopies;
}

const privateCopiesIn = (ctx: ChatWorktreeContext, codebaseId: string): PrivateCopies => {
  const files = ctx.privateFiles.filter((file) => file.codebaseId === codebaseId);
  return { files, startCommit: files[0]?.startCommit ?? null };
};

interface VerifiedChatWorktree {
  readonly git: string;
  readonly codebase: StudioProjectCodebase;
  readonly owned: OwnedWorktree;
}

const verifyForCodebase = (
  git: string,
  scopeDir: string,
  chatId: string,
  codebase: StudioProjectCodebase,
  explicitPath: string | null,
): Effect.Effect<VerifiedChatWorktree | null> =>
  Effect.gen(function* () {
    if (!codebase.isGitRepo) {
      return null;
    }
    const candidates = [
      ...(explicitPath !== null ? [explicitPath] : []),
      chatWorktreeDir(scopeDir, chatId, codebase.codebaseId),
      chatWorktreeDir(scopeDir, chatId),
    ];
    const seen = new Set<string>();
    for (const candidate of candidates) {
      if (seen.has(candidate) || !isDirectory(candidate)) {
        continue;
      }
      seen.add(candidate);
      const owned = yield* verifyOwnedWorktree({
        git,
        codebase,
        scopeDir,
        chatId,
        worktreePath: candidate,
      }).pipe(Effect.orElseSucceed(() => null));
      if (owned !== null) {
        return { git, codebase, owned };
      }
    }
    return null;
  });

export const makeStudioChatWorktree = (deps: {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly leases: StudioCheckoutLeases;
  /** Tests pass a fixed `git` (or `null` for none); the app looks one up. */
  readonly gitBinary?: string | null;
}) => {
  const { store, directories, leases } = deps;
  const gitBinary: Effect.Effect<string | null> =
    deps.gitBinary !== undefined ? Effect.succeed(deps.gitBinary) : resolveGitBinary();

  const readChat = (scope: StudioScope, chatId: string): Effect.Effect<StudioChat | undefined> =>
    store.getChat(scope, chatId).pipe(
      Effect.map((chat) => (chat === undefined || chat.deletedAt !== null ? undefined : chat)),
      Effect.orElseSucceed(() => undefined),
    );

  const readCodebase = (
    scope: StudioScope,
    chat: StudioChat,
  ): Effect.Effect<StudioProjectCodebase | undefined> =>
    chat.codebaseId === null
      ? Effect.undefined
      : store.getCodebase(scope, chat.codebaseId).pipe(Effect.orElseSucceed(() => undefined));

  /** Fast SQLite-only read meant to run inside `withActiveScope` before releasing `scopeSyncMutex`. */
  const readContext = (
    scope: StudioScope,
    chatId: string,
  ): Effect.Effect<ChatWorktreeContext | null> =>
    Effect.gen(function* () {
      const chat = yield* readChat(scope, chatId);
      if (chat === undefined) {
        return null;
      }
      const codebase = yield* readCodebase(scope, chat);
      const scopeCodebases = yield* store
        .listCodebases(scope, { includeArchived: true })
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<StudioProjectCodebase>));
      // Without this list a copied `.env` would count as the thread's work, so failing to read
      // it must not pass for "none".
      const privateFiles = yield* store
        .listChatPrivateFiles(scope, chatId)
        .pipe(Effect.orElseSucceed(() => null));
      return privateFiles === null ? null : { scope, chat, codebase, scopeCodebases, privateFiles };
    });

  /**
   * The thread's active verified worktree: its saved one, or one made for its
   * current codebase whose setup never finished. Runs purely outside SQLite.
   */
  const ownedWorktreeOfContext = (
    ctx: ChatWorktreeContext,
  ): Effect.Effect<VerifiedChatWorktree | null> =>
    Effect.gen(function* () {
      if (ctx.codebase === undefined || !ctx.codebase.isGitRepo) {
        return null;
      }
      const git = yield* gitBinary;
      if (git === null) {
        return null;
      }
      return yield* verifyForCodebase(
        git,
        directories.scopeDir(ctx.scope),
        ctx.chat.chatId,
        ctx.codebase,
        ctx.chat.worktreePath,
      );
    });

  /**
   * Finds all verified worktrees under `<scopeDir>/worktrees/<chatId>` (including
   * any left behind from an earlier codebase before the thread switched repos).
   */
  const allOwnedWorktreesOfContext = (
    ctx: ChatWorktreeContext,
  ): Effect.Effect<ReadonlyArray<VerifiedChatWorktree>> =>
    Effect.gen(function* () {
      const git = yield* gitBinary;
      if (git === null) {
        return [];
      }
      const scopeDir = directories.scopeDir(ctx.scope);
      const codebasesById = new Map<string, StudioProjectCodebase>();
      if (ctx.codebase !== undefined) {
        codebasesById.set(ctx.codebase.codebaseId, ctx.codebase);
      }
      for (const cb of ctx.scopeCodebases) {
        codebasesById.set(cb.codebaseId, cb);
      }
      const results: Array<VerifiedChatWorktree> = [];
      const seenPaths = new Set<string>();
      for (const cb of codebasesById.values()) {
        const explicitPath = ctx.chat.codebaseId === cb.codebaseId ? ctx.chat.worktreePath : null;
        const found = yield* verifyForCodebase(git, scopeDir, ctx.chat.chatId, cb, explicitPath);
        if (found !== null && !seenPaths.has(found.owned.path)) {
          seenPaths.add(found.owned.path);
          results.push(found);
        }
      }
      return results;
    });

  const inspectWithContext = (
    ctx: ChatWorktreeContext | null,
  ): Effect.Effect<StudioAnswer<StudioChatWorktreeInfo>> =>
    Effect.gen(function* () {
      if (ctx === null) {
        return notFound;
      }
      const hasClonedRepository = yield* Effect.tryPromise(() =>
        hasClonedRepositoryInWorkDir(directories.chatPaths(ctx.scope, ctx.chat.chatId).workDir),
      ).pipe(Effect.orElseSucceed(() => false));
      const foundList = yield* allOwnedWorktreesOfContext(ctx);
      if (foundList.length === 0) {
        return { ok: true as const, data: { ...noWorktree, hasClonedRepository } };
      }
      // Inspect every worktree that `removeForDeleteWithContext` would delete so
      // switching codebases never hides uncommitted or unpushed work in an older repo.
      let modifiedCount = 0;
      let unpushedCount = 0;
      let hasBranchlessCommits = false;
      let couldNotCheck = false;
      let primary = foundList[0]!;
      let primaryHasChanges = false;
      for (const found of foundList) {
        const changes = yield* inspectWorktreeChanges({
          git: found.git,
          worktreePath: found.owned.path,
          defaultBranch: found.codebase.defaultBranch,
          branch: found.owned.branch,
          privateCopies: privateCopiesIn(ctx, found.codebase.codebaseId),
        });
        modifiedCount += changes.modifiedCount;
        unpushedCount += changes.unpushedCount;
        hasBranchlessCommits ||= changes.hasBranchlessCommits;
        couldNotCheck ||= changes.couldNotCheck;
        if (!primaryHasChanges && (changes.modifiedCount > 0 || changes.unpushedCount > 0)) {
          primary = found;
          primaryHasChanges = true;
        }
      }
      const scopeDir = directories.scopeDir(ctx.scope);
      const container = chatWorktreeContainerDir(scopeDir, ctx.chat.chatId);
      const canonicalContainer = (() => {
        try {
          return realpathSync.native(container);
        } catch {
          return container;
        }
      })();
      const inspectPath = foundList.length > 1 ? canonicalContainer : primary.owned.path;
      return {
        ok: true as const,
        data: {
          hasWorktree: true,
          worktreeCount: foundList.length,
          codebaseName: primary.codebase.name,
          branch:
            primary.owned.branch ??
            (primary.codebase.codebaseId === ctx.chat.codebaseId ? ctx.chat.worktreeBranch : null),
          worktreePath: inspectPath,
          modifiedCount,
          unpushedCount,
          hasBranchlessCommits,
          couldNotCheck,
          hasClonedRepository,
        },
      };
    });

  const inspect = (
    scope: StudioScope,
    chatId: string,
  ): Effect.Effect<StudioAnswer<StudioChatWorktreeInfo>> =>
    readContext(scope, chatId).pipe(Effect.flatMap(inspectWithContext));

  /**
   * Removes all verified worktree folders belonging to this thread before it is
   * deleted. `true` when there was none to remove or all were removed.
   */
  const removeForDeleteWithContext = (ctx: ChatWorktreeContext | null): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      if (ctx === null) {
        return true;
      }
      const foundList = yield* allOwnedWorktreesOfContext(ctx);
      if (foundList.length === 0) {
        return true;
      }
      const scopeDir = directories.scopeDir(ctx.scope);
      for (const found of foundList) {
        const ok = yield* leases
          .withCheckoutLease(
            checkoutLeaseKey(found.codebase),
            removeOwnedWorktree({
              git: found.git,
              codebase: found.codebase,
              scopeDir,
              chatId: ctx.chat.chatId,
              worktreePath: found.owned.path,
            }),
          )
          .pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
        if (!ok) {
          return false;
        }
      }
      // Remove now-empty `<scopeDir>/worktrees/<chatId>` container directory if empty.
      const container = chatWorktreeContainerDir(scopeDir, ctx.chat.chatId);
      try {
        if (isDirectory(container) && readdirSync(container).length === 0) {
          rmdirSync(container);
        }
      } catch {
        // Best-effort cleanup of empty parent container.
      }
      return true;
    });

  const removeForDelete = (scope: StudioScope, chatId: string): Effect.Effect<boolean> =>
    readContext(scope, chatId).pipe(Effect.flatMap(removeForDeleteWithContext));

  /** The folder the thread works in now, checked to exist; `null` when it has none yet. */
  const workingFolderOfContext = (ctx: ChatWorktreeContext): Effect.Effect<string | null> =>
    Effect.gen(function* () {
      const { chat, codebase } = ctx;
      if (chat.executionMode === "worktree") {
        const found = yield* ownedWorktreeOfContext(ctx);
        return found?.owned.path ?? null;
      }
      if (chat.executionMode === "main" || chat.executionMode === "folder") {
        if (codebase === undefined) {
          return null;
        }
        const canonicalizeOptions = isManagedStudioCodebaseOrigin(codebase.origin)
          ? { allowManagedScope: ctx.scope }
          : undefined;
        return yield* Effect.try(() =>
          canonicalizeCodebaseFolder(codebase.rootPath, directories, canonicalizeOptions) ===
          codebase.rootPath
            ? codebase.rootPath
            : null,
        ).pipe(Effect.orElseSucceed(() => null));
      }
      return chat.workDir !== null && isDirectory(chat.workDir) ? chat.workDir : null;
    });

  /**
   * The Git checkout a coding thread works in, verified: its own worktree, or
   * the attached repository's canonical root for Main folder. `null` for a
   * project-only thread, a plain folder, or no usable `git`.
   */
  const gitFolderOfContext = (ctx: ChatWorktreeContext): Effect.Effect<ChatGitFolder | null> =>
    Effect.gen(function* () {
      const { chat, codebase } = ctx;
      if (codebase === undefined || !codebase.isGitRepo) {
        return null;
      }
      if (chat.executionMode === "worktree") {
        const found = yield* ownedWorktreeOfContext(ctx);
        return found === null
          ? null
          : {
              git: found.git,
              folder: found.owned.path,
              codebase,
              mode: "worktree" as const,
              privateCopies: privateCopiesIn(ctx, codebase.codebaseId),
            };
      }
      if (chat.executionMode !== "main") {
        return null;
      }
      const git = yield* gitBinary;
      if (git === null) {
        return null;
      }
      const canonicalizeOptions = isManagedStudioCodebaseOrigin(codebase.origin)
        ? { allowManagedScope: ctx.scope }
        : undefined;
      const folder = yield* Effect.try(() =>
        canonicalizeCodebaseFolder(codebase.rootPath, directories, canonicalizeOptions) ===
        codebase.rootPath
          ? codebase.rootPath
          : null,
      ).pipe(Effect.orElseSucceed(() => null));
      return folder === null
        ? null
        : { git, folder, codebase, mode: "main" as const, privateCopies: noPrivateCopies };
    });

  const noFolder = {
    ok: false as const,
    error: "invalid_state" as const,
    message: "This thread has no folder to open yet. Send a message first.",
  };

  const openInTerminalWithContext = (
    ctx: ChatWorktreeContext | null,
  ): Effect.Effect<StudioAnswer<{ readonly opened: boolean }>> =>
    Effect.gen(function* () {
      if (ctx === null) {
        return notFound;
      }
      const folder = yield* workingFolderOfContext(ctx);
      if (folder === null) {
        return noFolder;
      }
      return yield* directories.openFolderInTerminal(folder).pipe(
        Effect.as({ ok: true as const, data: { opened: true } }),
        Effect.catch((error) =>
          Effect.succeed({
            ok: false as const,
            error: "internal_error" as const,
            message: error.message,
          }),
        ),
      );
    });

  const openInTerminal = (
    scope: StudioScope,
    chatId: string,
  ): Effect.Effect<StudioAnswer<{ readonly opened: boolean }>> =>
    readContext(scope, chatId).pipe(Effect.flatMap(openInTerminalWithContext));

  const openInEditorWithContext = (
    ctx: ChatWorktreeContext | null,
  ): Effect.Effect<StudioAnswer<{ readonly openedIn: "editor" | "file_manager" }>> =>
    Effect.gen(function* () {
      if (ctx === null) {
        return notFound;
      }
      const folder = yield* workingFolderOfContext(ctx);
      if (folder === null) {
        return noFolder;
      }
      return yield* directories.openFolderInEditor(folder).pipe(
        Effect.map((openedIn) => ({ ok: true as const, data: { openedIn } })),
        Effect.catch((error) =>
          Effect.succeed({
            ok: false as const,
            error: "internal_error" as const,
            message: error.message,
          }),
        ),
      );
    });

  const openInEditor = (
    scope: StudioScope,
    chatId: string,
  ): Effect.Effect<StudioAnswer<{ readonly openedIn: "editor" | "file_manager" }>> =>
    readContext(scope, chatId).pipe(Effect.flatMap(openInEditorWithContext));

  const revealWithContext = (
    ctx: ChatWorktreeContext | null,
  ): Effect.Effect<StudioAnswer<{ readonly revealed: boolean }>> =>
    Effect.gen(function* () {
      if (ctx === null) {
        return notFound;
      }
      const ownedList = yield* allOwnedWorktreesOfContext(ctx);
      let folder: string | null = null;
      if (ownedList.length > 1) {
        const container = chatWorktreeContainerDir(
          directories.scopeDir(ctx.scope),
          ctx.chat.chatId,
        );
        folder = isDirectory(container) ? container : ownedList[0]!.owned.path;
      } else if (ownedList.length === 1) {
        folder = ownedList[0]!.owned.path;
      } else {
        folder = yield* workingFolderOfContext(ctx);
      }
      if (folder === null) {
        return noFolder;
      }
      yield* directories.revealPath(folder);
      return { ok: true as const, data: { revealed: true } };
    });

  const reveal = (
    scope: StudioScope,
    chatId: string,
  ): Effect.Effect<StudioAnswer<{ readonly revealed: boolean }>> =>
    readContext(scope, chatId).pipe(Effect.flatMap(revealWithContext));

  return {
    readContext,
    gitFolderOfContext,
    workingFolderOfContext,
    inspect,
    inspectWithContext,
    removeForDelete,
    removeForDeleteWithContext,
    openInTerminal,
    openInTerminalWithContext,
    openInEditor,
    openInEditorWithContext,
    reveal,
    revealWithContext,
  };
};
