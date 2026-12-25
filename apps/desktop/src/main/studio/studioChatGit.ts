import {
  emptyStudioDiffSummary,
  type StudioChatDiffSummary,
  type StudioChatFileDiff,
} from "@zeke/shared/studioDiff";
import type { StudioChatPrStatus } from "@zeke/shared/studioPrLoop";
import { Effect } from "effect";
import type {
  StudioAnswer,
  StudioCommitChatChangesRequest,
  StudioCommitResult,
  StudioCreateChatPrRequest,
  StudioCreatePrResult,
  StudioErrorCode,
  StudioMergeChatPrRequest,
  StudioPushResult,
} from "../../studioIpc.ts";
import type { ChatGitFolder, ChatWorktreeContext } from "./studioChatWorktree.ts";
import { inspectStudioDiffSummary, readStudioFileDiff, StudioGitError } from "./studioGitDiff.ts";
import {
  commitStudioChanges,
  createStudioPr,
  inspectStudioPrStatus,
  mergeStudioPr,
  pushStudioBranch,
  resolveGhBinary,
} from "./studioPullRequests.ts";
import { checkoutLeaseKey, type StudioCheckoutLeases } from "./studioWorktrees.ts";

/**
 * A coding thread's review loop, answered for the window: its diff, and the
 * commit, push, PR, and merge steps. Each call gets a context read briefly
 * under `scopeSyncMutex` and runs every `git` and `gh` command after that
 * mutex is released; commit and push also hold the repository's checkout
 * lease so they never race a worktree being added or removed.
 */

const notFound = {
  ok: false as const,
  error: "not_found" as const,
  message: "Studio conversation was not found.",
};

const noCheckout = {
  ok: false as const,
  error: "invalid_state" as const,
  message: "This thread doesn't work in a Git checkout.",
};

const errorCodeOf = (error: StudioGitError): StudioErrorCode =>
  error.code === "invalid_path" || error.code === "not_confirmed"
    ? "invalid_request"
    : error.code === "git_failed"
      ? "internal_error"
      : "invalid_state";

const answer = <A>(effect: Effect.Effect<A, StudioGitError>): Effect.Effect<StudioAnswer<A>> =>
  effect.pipe(
    Effect.map((data) => ({ ok: true as const, data })),
    Effect.catch((error) =>
      Effect.succeed({ ok: false as const, error: errorCodeOf(error), message: error.message }),
    ),
  );

export interface StudioChatGitDeps {
  readonly gitFolderOfContext: (ctx: ChatWorktreeContext) => Effect.Effect<ChatGitFolder | null>;
  readonly leases: StudioCheckoutLeases;
  /** Tests pass a fixed `gh` (or `null` for none); the app looks one up. */
  readonly ghBinary?: string | null;
  readonly now?: () => Date;
}

export const makeStudioChatGit = (deps: StudioChatGitDeps) => {
  const ghBinary: Effect.Effect<string | null> =
    deps.ghBinary !== undefined ? Effect.succeed(deps.ghBinary) : resolveGhBinary();
  const now = deps.now ?? (() => new Date());

  const withCheckout = <A>(
    ctx: ChatWorktreeContext | null,
    run: (checkout: ChatGitFolder) => Effect.Effect<StudioAnswer<A>>,
  ): Effect.Effect<StudioAnswer<A>> =>
    Effect.gen(function* () {
      if (ctx === null) {
        return notFound;
      }
      const checkout = yield* deps.gitFolderOfContext(ctx);
      return checkout === null ? noCheckout : yield* run(checkout);
    });

  const diffSummary = (
    ctx: ChatWorktreeContext | null,
  ): Effect.Effect<StudioAnswer<StudioChatDiffSummary>> =>
    Effect.gen(function* () {
      if (ctx === null) {
        return notFound;
      }
      const checkout = yield* deps.gitFolderOfContext(ctx);
      if (checkout === null) {
        // A project-only or plain-folder thread: no Git, and no Git is run.
        return { ok: true as const, data: emptyStudioDiffSummary(now().toISOString()) };
      }
      return yield* answer(
        inspectStudioDiffSummary({
          git: checkout.git,
          folder: checkout.folder,
          baseBranch: checkout.codebase.defaultBranch,
          privateCopies: checkout.privateCopies,
          now,
        }),
      );
    });

  const fileDiff = (
    ctx: ChatWorktreeContext | null,
    filePath: string,
  ): Effect.Effect<StudioAnswer<StudioChatFileDiff>> =>
    withCheckout(ctx, (checkout) =>
      answer(
        readStudioFileDiff({
          git: checkout.git,
          folder: checkout.folder,
          filePath,
          privateCopies: checkout.privateCopies,
        }),
      ),
    );

  const prStatus = (
    ctx: ChatWorktreeContext | null,
  ): Effect.Effect<StudioAnswer<StudioChatPrStatus>> =>
    Effect.gen(function* () {
      if (ctx === null) {
        return notFound;
      }
      const checkout = yield* deps.gitFolderOfContext(ctx);
      if (checkout === null) {
        return {
          ok: true as const,
          data: {
            available: false,
            unavailableReason: "no_git" as const,
            branch: null,
            baseBranch: null,
            hasUncommittedChanges: false,
            aheadCount: 0,
            behindCount: 0,
            hasUpstream: false,
            pr: null,
          },
        };
      }
      const gh = yield* ghBinary;
      return yield* answer(
        inspectStudioPrStatus({
          git: checkout.git,
          gh,
          folder: checkout.folder,
          baseBranch: checkout.codebase.defaultBranch,
          privateCopies: checkout.privateCopies,
        }),
      );
    });

  /**
   * Acquires the repo's checkout lease BEFORE verifying the working folder so a
   * concurrent worktree delete/add cannot remove the folder between check and run.
   */
  const withLeasedCheckout = <A>(
    ctx: ChatWorktreeContext | null,
    run: (checkout: ChatGitFolder) => Effect.Effect<A, StudioGitError>,
  ): Effect.Effect<StudioAnswer<A>> => {
    if (ctx === null) {
      return Effect.succeed(notFound);
    }
    if (ctx.codebase === undefined || !ctx.codebase.isGitRepo) {
      return Effect.succeed(noCheckout);
    }
    return deps.leases.withCheckoutLease(
      checkoutLeaseKey(ctx.codebase),
      Effect.gen(function* () {
        const checkout = yield* deps.gitFolderOfContext(ctx);
        return checkout === null ? noCheckout : yield* answer(run(checkout));
      }),
    );
  };

  const commit = (
    ctx: ChatWorktreeContext | null,
    request: Pick<StudioCommitChatChangesRequest, "message" | "stageAll">,
  ): Effect.Effect<StudioAnswer<StudioCommitResult>> =>
    withLeasedCheckout(ctx, (checkout) =>
      commitStudioChanges({
        git: checkout.git,
        folder: checkout.folder,
        message: request.message,
        privateCopies: checkout.privateCopies,
        ...(request.stageAll !== undefined ? { stageAll: request.stageAll } : {}),
      }),
    );

  const pushUnderLease = (
    ctx: ChatWorktreeContext,
  ): Effect.Effect<StudioPushResult, StudioGitError> =>
    ctx.codebase === undefined || !ctx.codebase.isGitRepo
      ? Effect.fail(new StudioGitError({ code: "git_failed", message: noCheckout.message }))
      : deps.leases.withCheckoutLease(
          checkoutLeaseKey(ctx.codebase),
          Effect.gen(function* () {
            const checkout = yield* deps.gitFolderOfContext(ctx);
            if (checkout === null) {
              return yield* new StudioGitError({
                code: "git_failed",
                message: noCheckout.message,
              });
            }
            return yield* pushStudioBranch({
              git: checkout.git,
              folder: checkout.folder,
              baseBranch: checkout.codebase.defaultBranch,
              privateCopies: checkout.privateCopies,
            });
          }),
        );

  const push = (ctx: ChatWorktreeContext | null): Effect.Effect<StudioAnswer<StudioPushResult>> =>
    withLeasedCheckout(ctx, (checkout) =>
      pushStudioBranch({
        git: checkout.git,
        folder: checkout.folder,
        baseBranch: checkout.codebase.defaultBranch,
        privateCopies: checkout.privateCopies,
      }),
    );

  const createPr = (
    ctx: ChatWorktreeContext | null,
    request: Pick<StudioCreateChatPrRequest, "title" | "body" | "baseBranch" | "draft">,
  ): Effect.Effect<StudioAnswer<StudioCreatePrResult>> =>
    withCheckout(ctx, (checkout) =>
      Effect.gen(function* () {
        const gh = yield* ghBinary;
        return yield* answer(
          createStudioPr({
            git: checkout.git,
            gh,
            folder: checkout.folder,
            defaultBranch: checkout.codebase.defaultBranch,
            baseBranch: request.baseBranch ?? null,
            title: request.title,
            body: request.body,
            privateCopies: checkout.privateCopies,
            ...(request.draft !== undefined ? { draft: request.draft } : {}),
            push: pushUnderLease(ctx!),
          }),
        );
      }),
    );

  const mergePr = (
    ctx: ChatWorktreeContext | null,
    request: Pick<
      StudioMergeChatPrRequest,
      "prNumber" | "expectedHeadSha" | "method" | "confirmed"
    >,
  ): Effect.Effect<StudioAnswer<{ readonly merged: true }>> =>
    withCheckout(ctx, (checkout) =>
      Effect.gen(function* () {
        const gh = yield* ghBinary;
        return yield* answer(
          mergeStudioPr({
            git: checkout.git,
            gh,
            folder: checkout.folder,
            defaultBranch: checkout.codebase.defaultBranch,
            prNumber: request.prNumber,
            expectedHeadSha: request.expectedHeadSha,
            method: request.method ?? "squash",
            confirmed: request.confirmed,
            privateCopies: checkout.privateCopies,
          }),
        );
      }),
    );

  return { diffSummary, fileDiff, prStatus, commit, push, createPr, mergePr };
};

export type StudioChatGit = ReturnType<typeof makeStudioChatGit>;
