import type { StudioChat, StudioProjectCodebase, StudioScope } from "@zeke/shared";
import { Effect } from "effect";
import { lstatSync } from "node:fs";
import type { StudioAnswer, StudioChatWorktreeInfo } from "../../studioIpc.ts";
import type { StudioStoreService } from "./store/StudioStore.ts";
import type { StudioDirectoriesService } from "./StudioDirectories.ts";
import { canonicalizeCodebaseFolder, resolveGitBinary } from "./studioCodebases.ts";
import {
  chatWorktreeDir,
  checkoutLeaseKey,
  inspectWorktreeChanges,
  type OwnedWorktree,
  removeOwnedWorktree,
  type StudioCheckoutLeases,
  verifyOwnedWorktree,
} from "./studioWorktrees.ts";

/**
 * A thread's worktree as the delete dialog and the thread header see it:
 * what is uncommitted or unpushed there, removing it on an explicit delete,
 * and opening the folder the thread works in. Settling a thread never comes
 * here; only an explicit delete with `removeWorktree` removes a folder, and
 * only one Git lists as this thread's worktree inside Studio's storage.
 */

const noWorktree: StudioChatWorktreeInfo = {
  hasWorktree: false,
  codebaseName: null,
  branch: null,
  worktreePath: null,
  modifiedCount: 0,
  unpushedCount: 0,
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

  /**
   * The thread's verified worktree: its saved one, or one made for it whose
   * setup never finished (so it was never saved). `null` when there is none
   * Zeke can prove it made, or no `git`.
   */
  const ownedWorktreeOf = (
    scope: StudioScope,
    chat: StudioChat,
  ): Effect.Effect<{
    readonly git: string;
    readonly codebase: StudioProjectCodebase;
    readonly owned: OwnedWorktree;
  } | null> =>
    Effect.gen(function* () {
      const codebase = yield* readCodebase(scope, chat);
      if (codebase === undefined || !codebase.isGitRepo) {
        return null;
      }
      const scopeDir = directories.scopeDir(scope);
      const worktreePath = chat.worktreePath ?? chatWorktreeDir(scopeDir, chat.chatId);
      if (!isDirectory(worktreePath)) {
        return null;
      }
      const git = yield* gitBinary;
      if (git === null) {
        return null;
      }
      return yield* verifyOwnedWorktree({
        git,
        codebase,
        scopeDir,
        chatId: chat.chatId,
        worktreePath,
      }).pipe(
        Effect.map((owned) => ({ git, codebase, owned })),
        Effect.orElseSucceed(() => null),
      );
    });

  const inspect = (
    scope: StudioScope,
    chatId: string,
  ): Effect.Effect<StudioAnswer<StudioChatWorktreeInfo>> =>
    Effect.gen(function* () {
      const chat = yield* readChat(scope, chatId);
      if (chat === undefined) {
        return notFound;
      }
      const found = yield* ownedWorktreeOf(scope, chat);
      if (found === null) {
        return { ok: true as const, data: noWorktree };
      }
      const changes = yield* inspectWorktreeChanges({
        git: found.git,
        worktreePath: found.owned.path,
        defaultBranch: found.codebase.defaultBranch,
      });
      return {
        ok: true as const,
        data: {
          hasWorktree: true,
          codebaseName: found.codebase.name,
          branch: found.owned.branch ?? chat.worktreeBranch,
          worktreePath: found.owned.path,
          ...changes,
        },
      };
    });

  /**
   * Removes the thread's worktree folder before the thread is deleted. `true`
   * when there was none to remove or it was removed; `false` when removing failed.
   */
  const removeForDelete = (scope: StudioScope, chatId: string): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const chat = yield* readChat(scope, chatId);
      if (chat === undefined) {
        return true;
      }
      const found = yield* ownedWorktreeOf(scope, chat);
      if (found === null) {
        return true;
      }
      return yield* leases
        .withCheckoutLease(
          checkoutLeaseKey(found.codebase),
          removeOwnedWorktree({
            git: found.git,
            codebase: found.codebase,
            scopeDir: directories.scopeDir(scope),
            chatId,
            worktreePath: found.owned.path,
          }),
        )
        .pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
    });

  /** The folder the thread works in now, checked to exist; `null` when it has none yet. */
  const workingFolder = (scope: StudioScope, chat: StudioChat): Effect.Effect<string | null> =>
    Effect.gen(function* () {
      if (chat.executionMode === "worktree") {
        const found = yield* ownedWorktreeOf(scope, chat);
        return found?.owned.path ?? null;
      }
      if (chat.executionMode === "main" || chat.executionMode === "folder") {
        const codebase = yield* readCodebase(scope, chat);
        if (codebase === undefined) {
          return null;
        }
        return yield* Effect.try(() =>
          canonicalizeCodebaseFolder(codebase.rootPath, directories) === codebase.rootPath
            ? codebase.rootPath
            : null,
        ).pipe(Effect.orElseSucceed(() => null));
      }
      return chat.workDir !== null && isDirectory(chat.workDir) ? chat.workDir : null;
    });

  const noFolder = {
    ok: false as const,
    error: "invalid_state" as const,
    message: "This thread has no folder to open yet. Send a message first.",
  };

  const openInTerminal = (
    scope: StudioScope,
    chatId: string,
  ): Effect.Effect<StudioAnswer<{ readonly opened: boolean }>> =>
    Effect.gen(function* () {
      const chat = yield* readChat(scope, chatId);
      if (chat === undefined) {
        return notFound;
      }
      const folder = yield* workingFolder(scope, chat);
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

  const openInEditor = (
    scope: StudioScope,
    chatId: string,
  ): Effect.Effect<StudioAnswer<{ readonly openedIn: "editor" | "file_manager" }>> =>
    Effect.gen(function* () {
      const chat = yield* readChat(scope, chatId);
      if (chat === undefined) {
        return notFound;
      }
      const folder = yield* workingFolder(scope, chat);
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

  const reveal = (
    scope: StudioScope,
    chatId: string,
  ): Effect.Effect<StudioAnswer<{ readonly revealed: boolean }>> =>
    Effect.gen(function* () {
      const chat = yield* readChat(scope, chatId);
      if (chat === undefined) {
        return notFound;
      }
      const folder = yield* workingFolder(scope, chat);
      if (folder === null) {
        return noFolder;
      }
      yield* directories.revealPath(folder);
      return { ok: true as const, data: { revealed: true } };
    });

  return { inspect, removeForDelete, openInTerminal, openInEditor, reveal };
};
