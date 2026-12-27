import type {
  StudioActivityItem,
  StudioChat,
  StudioPermissionMode,
  StudioProjectCodebase,
  StudioScope,
} from "@zeke/shared";
import { defaultStudioSettings, resolveStudioSettings } from "@zeke/shared/studioTitles";
import { Effect } from "effect";
import { filterVerifiedExtraWritableRoots } from "../../studio/fileWritePolicy.ts";
import {
  isWithinDirectoryCaseInsensitive,
  resolveExistingDirectory,
} from "../../studio/pathContainment.ts";
import type { StudioPatch } from "../../studioIpc.ts";
import type { StudioStoreService } from "./store/StudioStore.ts";
import type { StudioDirectoriesService } from "./StudioDirectories.ts";
import type { StudioAutoCodebases } from "./studioAutoCodebases.ts";
import {
  requireTrustedRepository,
  resolveGitBinary,
  type StudioCodebaseError,
} from "./studioCodebases.ts";
import { firstOutputLine, runStudioGitCommand } from "./studioGitCommand.ts";
import { copyPrivateFiles, describePrivateFilesCopy } from "./studioPrivateFiles.ts";
import { buildSingleChatSummary, type StudioProjection } from "./studioProjection.ts";
import { findReviewFolder } from "./studioReviewFolder.ts";
import type { QueuedRunEntry } from "./studioScheduler.ts";
import {
  isFromAskingAgent,
  leftSetupToAgent,
  readWorktreeStart,
  setupLeftNote,
} from "./studioThreadStart.ts";
import { makeStudioWorktreeBases } from "./studioWorktreeBase.ts";
import {
  checkoutLeaseKey,
  type OwnedWorktree,
  provisionChatWorktree,
  runWorktreeSetupCommand,
  type StudioCheckoutLeases,
  verifyOwnedWorktree,
  StudioWorktreeError,
} from "./studioWorktrees.ts";

/**
 * Where a run works, decided right before it dispatches: the folder, the
 * extra folders it may write (a worktree's Git common dir), the project's
 * other codebases it may read (and edit in Full access), and a note telling the agent about them.
 *
 * A thread in `worktree` mode gets its worktree here on its first run: made on
 * a new `feat/<slug>` branch from the remote's latest default branch, or from
 * the commit an agent started it for (`studioThreadStart.ts`), given
 * the private files the person chose, set up with the codebase's approved
 * command (if any), then saved on the thread. A
 * saved worktree that went missing fails the run with a plain message; the run
 * never falls back to the main checkout.
 */

type LinkedCodebase = Pick<StudioProjectCodebase, "name" | "rootPath">;

export type PreparedRunCheckout =
  | {
      readonly ok: true;
      /** The run may change nothing: it reviews another thread's folder. */
      readonly readOnly?: boolean;
      readonly workDir: string;
      readonly extraWritableRoots: ReadonlyArray<string>;
      readonly readOnlyRoots: ReadonlyArray<string>;
      /** The project's other codebases; `withLinkedCodebases` decides what the run may do there. */
      readonly linkedCodebases: ReadonlyArray<LinkedCodebase>;
      readonly contextNote: string | null;
    }
  | {
      readonly ok: false;
      /** `true` when the run was stopped while its checkout was being prepared. */
      readonly aborted: boolean;
      readonly errorCode: string;
      readonly errorMessage: string;
    };

export interface StudioRunCheckoutDeps {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly projection: StudioProjection;
  readonly leases: StudioCheckoutLeases;
  /** Auto-managed codebases helper for upfront storage guidance and Turn-2 continuity. */
  readonly autoCodebases?: StudioAutoCodebases;
  /** The folder a thread works in now, for one that reviews it (`findReviewFolder`). */
  readonly workingFolderOf?: (scope: StudioScope, chatId: string) => Effect.Effect<string | null>;
  /** Tests pass a fixed `git` (or `null` for none); the app looks one up. */
  readonly gitBinary?: string | null;
}

const pathsOverlap = (a: string, b: string): boolean =>
  isWithinDirectoryCaseInsensitive(a, b) || isWithinDirectoryCaseInsensitive(b, a);

type CheckoutFailure = Extract<PreparedRunCheckout, { readonly ok: false }>;

const failed = (errorCode: string, errorMessage: string): CheckoutFailure => ({
  ok: false,
  aborted: false,
  errorCode,
  errorMessage,
});

const maxNoteNameChars = 80;
const maxNoteCodebases = 12;

/** A codebase name or path inside our own delimiter: no control characters or angle brackets. */
const sanitizeNoteText = (raw: string): string =>
  raw
    .replace(/[\p{Cc}\u2028\u2029<>]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();

const listCodebases = (codebases: ReadonlyArray<LinkedCodebase>): ReadonlyArray<string> =>
  codebases
    .slice(0, maxNoteCodebases)
    .map(
      (codebase) =>
        `- ${sanitizeNoteText(codebase.name).slice(0, maxNoteNameChars)}: ${sanitizeNoteText(codebase.rootPath)}`,
    );

/**
 * One short block naming the project's other codebases, and whether the run may
 * edit them. `null` when there are none.
 */
export const projectCodebasesNote = (
  readable: ReadonlyArray<LinkedCodebase>,
  editable: ReadonlyArray<LinkedCodebase> = [],
): string | null =>
  readable.length + editable.length === 0
    ? null
    : [
        "<project_codebases>",
        ...(readable.length === 0
          ? []
          : [
              "Other folders in this project. Read them for context; never edit them:",
              ...listCodebases(readable),
            ]),
        ...(editable.length === 0
          ? []
          : [
              "Other folders in this project that you may edit when the task needs it. They are the person's own copies, not worktrees: keep work already there, and say which of these you changed:",
              ...listCodebases(editable),
            ]),
        "</project_codebases>",
      ].join("\n");

/**
 * What a run may do in the project's other codebases: edit them in Full access,
 * otherwise only read them. One that can't be opened without also opening the main
 * checkout or Zeke's own folders stays read-only. Takes the mode the run really starts
 * with, which can be narrower than the one asked for.
 */
export const withLinkedCodebases = (
  checkout: Extract<PreparedRunCheckout, { readonly ok: true }>,
  permissionMode: StudioPermissionMode,
  protectedRoots: ReadonlyArray<string>,
): {
  readonly extraWritableRoots: ReadonlyArray<string>;
  readonly readOnlyRoots: ReadonlyArray<string>;
  readonly contextNote: string | null;
} => {
  const canonicalWorkDir = resolveExistingDirectory(checkout.workDir);
  const canEdit = ({ rootPath }: LinkedCodebase): boolean =>
    permissionMode === "full_access" &&
    checkout.readOnly !== true &&
    canonicalWorkDir !== null &&
    filterVerifiedExtraWritableRoots(canonicalWorkDir, {
      protectedRoots,
      readOnlyRoots: checkout.readOnlyRoots,
      extraWritableRoots: [rootPath],
    }).length > 0;
  const editable = checkout.linkedCodebases.filter(canEdit);
  const readable = checkout.linkedCodebases.filter((codebase) => !editable.includes(codebase));
  const notes = [projectCodebasesNote(readable, editable), checkout.contextNote].filter(
    (note) => note !== null,
  );
  return {
    extraWritableRoots: [
      ...checkout.extraWritableRoots,
      ...editable.map((codebase) => codebase.rootPath),
    ],
    readOnlyRoots: [...checkout.readOnlyRoots, ...readable.map((codebase) => codebase.rootPath)],
    contextNote: notes.length === 0 ? null : notes.join("\n\n"),
  };
};

const shownCommand = (command: string): string =>
  command.length > 120 ? `${command.slice(0, 117)}…` : command;

/** Read from the new worktree, as the branch it came from may have moved since. */
const readHead = (git: string, worktreePath: string): Effect.Effect<string | undefined> =>
  runStudioGitCommand(git, ["rev-parse", "--verify", "HEAD^{commit}"], {
    cwd: worktreePath,
    readOnly: true,
  }).pipe(
    Effect.map(firstOutputLine),
    Effect.orElseSucceed(() => undefined),
  );

/** One step of preparing a run's checkout, shown with the run's other steps. */
const activity = (
  entry: QueuedRunEntry,
  step: string,
  fields: Pick<StudioActivityItem, "kind" | "title" | "detail" | "status"> & {
    readonly startedAt?: string;
  },
): StudioActivityItem => {
  const at = new Date().toISOString();
  return {
    id: `${entry.runId}:checkout:${step}`,
    kind: fields.kind,
    title: fields.title.slice(0, 500),
    detail: fields.detail,
    status: fields.status,
    startedAt: fields.startedAt ?? at,
    finishedAt: fields.status === "running" ? null : at,
    contentOffset: 0,
  };
};

const waitForCancel = (isCancelled: () => boolean): Effect.Effect<"cancelled"> =>
  Effect.gen(function* () {
    while (!isCancelled()) {
      yield* Effect.sleep(200);
    }
    return "cancelled" as const;
  });

export const makeStudioRunCheckout = (deps: StudioRunCheckoutDeps) => {
  const { store, directories, projection, leases } = deps;
  const worktreeBases = makeStudioWorktreeBases();
  let cachedGit: string | null | undefined = deps.gitBinary;

  const gitBinary: Effect.Effect<string | null> = Effect.suspend(() =>
    cachedGit !== undefined && cachedGit !== null
      ? Effect.succeed(cachedGit)
      : deps.gitBinary === null
        ? Effect.succeed(null)
        : resolveGitBinary().pipe(
            Effect.tap((found) =>
              Effect.sync(() => {
                if (found !== null) {
                  cachedGit = found;
                }
              }),
            ),
          ),
  );

  const emitActivity = (entry: QueuedRunEntry, item: StudioActivityItem): Effect.Effect<void> =>
    store.appendRunEvent(entry.scope, { runId: entry.runId, kind: "activity", payload: item }).pipe(
      Effect.andThen(
        projection.emitCommittedDetail(entry.scope, entry.chatId, entry.runId, {
          kind: "activity_appended",
          item,
        }),
      ),
      Effect.orElseSucceed(() => undefined),
    );

  const emitChatUpserted = (scope: StudioScope, chatId: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      const summary = yield* buildSingleChatSummary(store, scope, chatId).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (summary === null) {
        return;
      }
      const patch: StudioPatch = { kind: "chat_upserted", summary };
      yield* projection.emitChatPatchesOrInvalidate(scope, chatId, [patch]);
      yield* projection.emitScopePatches(scope, [patch]);
    });

  /**
   * Codebases of the chat's (active) project, in attach order; `[]` when the
   * chat is Personal (`projectId === null`) or unreadable so unrelated Personal
   * threads never receive every Personal repo as context.
   */
  const projectCodebases = (
    scope: StudioScope,
    chat: StudioChat,
  ): Effect.Effect<ReadonlyArray<StudioProjectCodebase>> =>
    chat.projectId === null
      ? Effect.succeed([])
      : Effect.gen(function* () {
          const project = yield* store.getProject(scope, chat.projectId!);
          if (project === undefined || project.archivedAt !== null) {
            return [];
          }
          return yield* store.listCodebases(scope, { projectId: chat.projectId! });
        }).pipe(Effect.orElseSucceed(() => []));

  /**
   * Runs the approved setup command, stopping it when `isCancelled` turns true.
   * `"cancelled"` when stopped, else whether it succeeded.
   */
  const runSetup = (
    entry: QueuedRunEntry,
    codebase: StudioProjectCodebase,
    cwd: string,
    isCancelled: () => boolean,
  ): Effect.Effect<"ok" | "cancelled" | { readonly failure: string }> =>
    Effect.gen(function* () {
      const command = codebase.setupCommand!;
      const shown = shownCommand(command);
      const startedAt = new Date().toISOString();
      yield* emitActivity(
        entry,
        activity(entry, "setup", {
          kind: "command",
          title: `Running setup · ${shown}`,
          detail: null,
          status: "running",
          startedAt,
        }),
      );
      const outcome = yield* Effect.raceFirst(
        runWorktreeSetupCommand({ command, cwd }),
        waitForCancel(isCancelled),
      );
      if (outcome === "cancelled") {
        yield* emitActivity(
          entry,
          activity(entry, "setup", {
            kind: "command",
            title: `Setup stopped · ${shown}`,
            detail: null,
            status: "failed",
            startedAt,
          }),
        );
        return "cancelled" as const;
      }
      const tail = outcome.outputTail.trim();
      yield* emitActivity(
        entry,
        activity(entry, "setup", {
          kind: "command",
          title: outcome.ok ? `Ran setup · ${shown}` : `Setup failed · ${shown}`,
          detail: outcome.ok || tail.length === 0 ? null : tail.slice(-2_000),
          status: outcome.ok ? "completed" : "failed",
          startedAt,
        }),
      );
      if (outcome.ok) {
        return "ok" as const;
      }
      return {
        failure: outcome.timedOut
          ? `Setup took too long and was stopped (${shown}). Fix the setup command in the project's folder settings, then try again.`
          : `Setup failed (${shown}). Fix it in the project's folder settings, then try again.`,
      };
    });

  /**
   * Gives a new worktree the repo's private files and says what it did. `false` when
   * stopped; anything else that goes wrong is only noted, since the thread can work without.
   */
  const addPrivateFiles = (
    entry: QueuedRunEntry,
    codebase: StudioProjectCodebase,
    git: string,
    worktreePath: string,
    isCancelled: () => boolean,
  ): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const settings = yield* store
        .getSettings(entry.scope)
        .pipe(Effect.orElseSucceed(() => defaultStudioSettings));
      const outcome = yield* Effect.raceFirst(
        copyPrivateFiles({
          git,
          root: codebase.rootPath,
          worktreePath,
          choice: codebase.privateFiles ?? null,
          always: resolveStudioSettings(settings).copyPrivateFiles,
          record: (note) =>
            store
              .recordChatPrivateFiles(entry.scope, {
                chatId: entry.chatId,
                codebaseId: codebase.codebaseId,
                ...note,
              })
              .pipe(
                Effect.as(true),
                Effect.orElseSucceed(() => false),
              ),
        }),
        waitForCancel(isCancelled),
      );
      if (outcome === "cancelled") {
        return false;
      }
      const told = describePrivateFilesCopy(outcome);
      if (told !== null) {
        yield* emitActivity(entry, activity(entry, "private-files", { kind: "note", ...told }));
      }
      return true;
    });

  const recordCleanStart = (
    entry: QueuedRunEntry,
    codebase: StudioProjectCodebase,
    commit: string,
  ): Effect.Effect<void> =>
    store
      .recordCleanStart(entry.scope, {
        chatId: entry.chatId,
        codebaseId: codebase.codebaseId,
        commit,
      })
      // Not noted means not known, and then no thread started from here has its setup run for it.
      .pipe(Effect.ignore);

  /** Until the thread has answered once, so a run that takes up its brief again hears it too. */
  const setupNoteFor = (
    entry: QueuedRunEntry,
    chat: StudioChat,
    codebase: StudioProjectCodebase,
  ): Effect.Effect<string | null> =>
    Effect.gen(function* () {
      if (!(yield* leftSetupToAgent(store, entry.scope, chat, codebase))) return null;
      const runs = yield* store.listRuns(entry.scope, entry.chatId);
      const isNewCopy = chat.worktreePath === null;
      return isNewCopy || runs.every(({ status }) => status !== "completed")
        ? setupLeftNote(codebase.setupCommand!)
        : null;
    }).pipe(Effect.orElseSucceed(() => null));

  const prepareWorktree = (
    entry: QueuedRunEntry,
    chat: StudioChat,
    codebase: StudioProjectCodebase,
    isCancelled: () => boolean,
  ): Effect.Effect<{ readonly ok: true; readonly owned: OwnedWorktree } | CheckoutFailure> =>
    Effect.gen(function* () {
      const git = yield* gitBinary;
      if (git === null) {
        return failed(
          "git_unavailable",
          "Git isn't installed, so this thread can't get its own copy. Install Git or the Xcode Command Line Tools, then try again.",
        );
      }
      const scopeDir = directories.scopeDir(entry.scope);
      if (chat.worktreePath !== null) {
        // A saved worktree is used only where it was made, never re-made silently.
        return yield* verifyOwnedWorktree({
          git,
          codebase,
          scopeDir,
          chatId: entry.chatId,
          worktreePath: chat.worktreePath,
        }).pipe(
          Effect.map((owned) => ({ ok: true as const, owned })),
          Effect.catch((error) => Effect.succeed(failed(`worktree_${error.code}`, error.message))),
        );
      }

      if (isCancelled()) {
        return { ok: false, aborted: true, errorCode: "user_stop", errorMessage: "Cancelled." };
      }

      const provision = Effect.gen(function* () {
        // A queued run may start long after its folder was last checked.
        yield* requireTrustedRepository({ git, codebase, guard: directories, scope: entry.scope });
        // Before the lease, so a remote that hangs never holds up a commit or undo.
        const start = yield* readWorktreeStart(store, entry.scope, chat, codebase).pipe(
          Effect.mapError(
            () =>
              new StudioWorktreeError({
                code: "io_error",
                message: "Could not read which commit this thread starts from. Try again.",
              }),
          ),
        );
        const base =
          start.base ??
          (yield* worktreeBases.resolve({
            git,
            repoRoot: codebase.rootPath,
            repoKey: checkoutLeaseKey(codebase),
            defaultBranch: codebase.defaultBranch,
          }));
        const worktree = yield* leases.withCheckoutLease(
          checkoutLeaseKey(codebase),
          provisionChatWorktree({
            git,
            codebase,
            scopeDir,
            chatId: entry.chatId,
            title: chat.title,
            baseRef: base.ref,
            withoutHooks: start.withoutHooks,
          }),
        );
        return { ok: true as const, worktree, base };
      });
      const provisioned = yield* Effect.raceFirst(
        provision.pipe(
          Effect.catch((error: StudioWorktreeError | StudioCodebaseError) =>
            Effect.succeed(
              failed(
                error instanceof StudioWorktreeError
                  ? `worktree_${error.code}`
                  : "codebase_changed",
                error.message,
              ),
            ),
          ),
        ),
        waitForCancel(isCancelled),
      );
      if (provisioned === "cancelled") {
        return { ok: false, aborted: true, errorCode: "user_stop", errorMessage: "Cancelled." };
      }
      if (!provisioned.ok) {
        return provisioned;
      }
      const { worktree, base } = provisioned;
      if (worktree.created && worktree.branch !== null) {
        yield* emitActivity(
          entry,
          activity(entry, "branch", {
            kind: "note",
            title: `Created branch ${worktree.branch}`,
            detail: `From ${base.label}`,
            status: "completed",
          }),
        );
      }

      const cleanCommit =
        worktree.created && base.isClean ? yield* readHead(git, worktree.path) : undefined;
      const isAsking = yield* isFromAskingAgent(store, entry.scope, chat);
      if (cleanCommit !== undefined && !isAsking) {
        yield* recordCleanStart(entry, codebase, cleanCommit);
      }

      // Before setup, which may need them. One left by a setup that failed is given only
      // what it lacks: a file already there is never written over.
      if (!(yield* addPrivateFiles(entry, codebase, git, worktree.path, isCancelled))) {
        return {
          ok: false as const,
          aborted: true,
          errorCode: "cancelled_during_startup",
          errorMessage: "Stopped while preparing the workspace.",
        };
      }

      // Setup never runs unless the person approved this exact command. A
      // worktree is saved on the thread only once its setup finished, so a
      // failed or stopped setup runs again on the next message.
      const hasSetup = codebase.setupCommand !== null && codebase.setupApprovedAt !== null;
      if (hasSetup && isAsking && cleanCommit === undefined) {
        yield* emitActivity(
          entry,
          activity(entry, "setup", {
            kind: "note",
            title: `Setup not run · ${shownCommand(codebase.setupCommand)}`,
            detail:
              "An agent may have changed what setup runs. This thread's agent can run it if it needs to, and asks you first if this thread's access says so.",
            status: "completed",
          }),
        );
      } else if (hasSetup) {
        const setup = yield* runSetup(entry, codebase, worktree.path, isCancelled);
        if (setup === "cancelled") {
          return {
            ok: false as const,
            aborted: true,
            errorCode: "cancelled_during_startup",
            errorMessage: "Stopped while preparing the workspace.",
          };
        }
        if (setup !== "ok") {
          return failed("worktree_setup_failed", setup.failure);
        }
      }
      if (cleanCommit !== undefined && isAsking) {
        // Only now: with a setup that failed, what is there is its agent's to look at.
        yield* recordCleanStart(entry, codebase, cleanCommit);
      }

      const saved = yield* store
        .setChatWorktree(entry.scope, {
          chatId: entry.chatId,
          codebaseId: codebase.codebaseId,
          worktreePath: worktree.path,
          worktreeBranch: worktree.branch,
        })
        .pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
      if (!saved) {
        return failed(
          "codebase_changed",
          "This thread's folder changed while its workspace was being prepared. Send your message again.",
        );
      }
      yield* emitChatUpserted(entry.scope, entry.chatId);
      yield* emitActivity(
        entry,
        activity(entry, "ready", {
          kind: "note",
          title: "Workspace ready",
          detail: `${codebase.name} · ${worktree.branch ?? "detached"}`,
          status: "completed",
        }),
      );
      return { ok: true as const, owned: worktree };
    });

  /**
   * Decides where `entry` works. `isCancelled` is polled while a setup command
   * runs, so Stop ends it promptly.
   */
  const prepare = (
    entry: QueuedRunEntry,
    isCancelled: () => boolean,
  ): Effect.Effect<PreparedRunCheckout> =>
    Effect.gen(function* () {
      const chat = yield* store
        .getChat(entry.scope, entry.chatId)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (chat === undefined || chat.deletedAt !== null) {
        return failed("chat_missing", "This thread was not found.");
      }
      const codebases = yield* projectCodebases(entry.scope, chat);
      if (chat.access === "read_only") {
        const review = yield* findReviewFolder({
          store,
          workingFolderOf: deps.workingFolderOf ?? (() => Effect.succeed(null)),
          scope: entry.scope,
          reviewer: chat,
        });
        return review.ok
          ? {
              ok: true as const,
              readOnly: true,
              workDir: review.folder,
              extraWritableRoots: [],
              readOnlyRoots: codebases.map((codebase) => codebase.rootPath),
              linkedCodebases: [],
              contextNote: review.note,
            }
          : failed("review_unavailable", review.message);
      }
      const worksInCodebase = entry.inputsDir !== undefined && entry.inputsDir !== null;
      const activeId = entry.worktreeCodebaseId ?? (worksInCodebase ? chat.codebaseId : null);
      const readable = codebases.filter((codebase) => codebase.codebaseId !== activeId);

      if (entry.worktreeCodebaseId === undefined) {
        if (!worksInCodebase && deps.autoCodebases !== undefined) {
          const autoPrep = yield* deps.autoCodebases.prepareBeforeRun(entry.scope, chat);
          const threadOwnedIds = new Set(autoPrep.threadCodebases.map((cb) => cb.codebaseId));
          const remainingReadable = readable.filter((cb) => !threadOwnedIds.has(cb.codebaseId));
          const extraWritableRoots = autoPrep.threadCodebases
            .map((cb) => cb.rootPath)
            .filter(
              (rootPath) => !remainingReadable.some((cb) => pathsOverlap(rootPath, cb.rootPath)),
            );
          return {
            ok: true as const,
            workDir: entry.workDir,
            extraWritableRoots,
            readOnlyRoots: [],
            linkedCodebases: remainingReadable,
            contextNote:
              autoPrep.contextNotes.length === 0 ? null : autoPrep.contextNotes.join("\n\n"),
          };
        }
        return {
          ok: true as const,
          workDir: entry.workDir,
          extraWritableRoots: [],
          readOnlyRoots: [],
          linkedCodebases: readable,
          contextNote: null,
        };
      }

      const codebase =
        codebases.find((candidate) => candidate.codebaseId === entry.worktreeCodebaseId) ??
        (chat.projectId === null
          ? yield* store
              .getCodebase(entry.scope, entry.worktreeCodebaseId)
              .pipe(Effect.orElseSucceed(() => undefined))
          : undefined);
      if (
        codebase === undefined ||
        codebase.projectId !== chat.projectId ||
        chat.codebaseId !== codebase.codebaseId ||
        chat.executionMode !== "worktree" ||
        !codebase.isGitRepo
      ) {
        return failed(
          "codebase_changed",
          "This thread's folder changed since this message was sent. Send it again.",
        );
      }
      const worktree = yield* prepareWorktree(entry, chat, codebase, isCancelled);
      if (!worktree.ok) {
        return worktree;
      }
      return {
        ok: true as const,
        workDir: worktree.owned.path,
        extraWritableRoots: [worktree.owned.gitCommonDir],
        // The main checkout is read-only from a worktree thread; its `.git` stays
        // writable through `extraWritableRoots` so commits land on the branch.
        readOnlyRoots: [codebase.rootPath],
        linkedCodebases: readable,
        contextNote: yield* setupNoteFor(entry, chat, codebase),
      };
    });

  return { prepare, gitBinary };
};

export type StudioRunCheckout = ReturnType<typeof makeStudioRunCheckout>;
