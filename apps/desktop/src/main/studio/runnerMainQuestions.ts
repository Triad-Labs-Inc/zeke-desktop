import type { StudioApproval, StudioScope } from "@zeke/shared";
import { Deferred, Effect } from "effect";
import { commitRunPayload } from "./runnerEventCommitter.ts";
import type {
  ActiveRunTrack,
  MainQuestion,
  MainQuestionAnswer,
  SupervisedStudioEvent,
} from "./runnerSupervisorTypes.ts";
import {
  StudioInvalidTransitionError,
  StudioStoreIOError,
  type StudioStoreService,
} from "./store/StudioStore.ts";

/** Before each new try to save what a question changed. After the last, the end of the run does it. */
const tryAgainAfterMillis = [50, 500, 5_000, 30_000];

/**
 * Questions that main asks the person for a run, about calls it holds back itself. They are
 * approvals like the ones a harness asks for, so the run gives up its slot, and Stop, a crash and
 * quitting treat them alike; but the answer goes to main, and the runner never hears of them.
 *
 * Every change to a row goes through the supervisor's commit chain. When a run ends, its
 * questions are only let go of, as the end of the run closes the rows (`finalizeRunInStore`).
 */
export const makeRunnerMainQuestions = (deps: {
  readonly store: StudioStoreService;
  readonly runPromise: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
  readonly enqueueCommit: (work: () => Promise<void>) => Promise<void>;
  readonly notify: (event: SupervisedStudioEvent) => void;
  /** Asked at that very moment: later it could name something that changed since. */
  readonly whyClosed: (
    scope: StudioScope,
    approval: StudioApproval,
  ) => Effect.Effect<string | null>;
}) => {
  const { store, runPromise, enqueueCommit, notify } = deps;
  /** Until its row is closed: one that is answered, or that nobody waits for, may still be here. */
  const open = new Map<
    string,
    {
      readonly track: ActiveRunTrack;
      readonly answer: Deferred.Deferred<MainQuestionAnswer>;
      /** Kept for when closing it has to be tried again. */
      why?: string | null;
    }
  >();
  /** Questions of runs that are ending, by the run, until it is saved that it is over. */
  const letGo = new Map<string, string>();

  const isOpen = (approvalId: string): boolean => {
    const question = open.get(approvalId);
    return question !== undefined && !Deferred.isDoneUnsafe(question.answer);
  };

  const save = async (track: ActiveRunTrack, isActive: () => boolean, question: MainQuestion) => {
    const { scope, chatId, runId } = track;
    if (!isOpen(question.approvalId) || !isActive()) return false;
    const run = await runPromise(store.getRun(scope, runId));
    if (run === undefined || run.status === "cancelling") return false;
    const { outcome, detail } = await runPromise(
      commitRunPayload(store, track, {
        _tag: "ApprovalRequested",
        runId,
        kind: "tool",
        targetPath: null,
        requestedAt: new Date().toISOString(),
        ...question,
      }),
    );
    if (outcome !== "committed" || detail === undefined) return false;
    notify({ kind: "committed", scope, chatId, runId, detail });
    return true;
  };

  const whyClosed = (scope: StudioScope, asked: StudioApproval) =>
    Effect.gen(function* () {
      const question = open.get(asked.approvalId);
      const why = question?.why === undefined ? yield* deps.whyClosed(scope, asked) : question.why;
      if (question !== undefined) question.why = why;
      return why;
    });

  /** The run works on, unless it waits for another answer. */
  const close = (approvalId: string, { scope, chatId, runId }: ActiveRunTrack) =>
    Effect.gen(function* () {
      const asked = yield* store.getApproval(scope, approvalId);
      if (asked === undefined) return;
      const approval =
        asked.status === "decided"
          ? yield* store.settleApproval(scope, approvalId)
          : asked.status === "pending"
            ? yield* store.expireApproval(scope, approvalId, yield* whyClosed(scope, asked))
            : asked;
      const working = yield* Effect.gen(function* () {
        const others = yield* store.listApprovals(scope, { runId, pendingOnly: true });
        const run = yield* store.getRun(scope, runId);
        // One that only failed to close holds nothing back.
        const isWaiting = others.some((one) => !open.has(one.approvalId) || isOpen(one.approvalId));
        return !isWaiting && run?.status === "waiting_approval"
          ? yield* store.transitionRun(scope, { runId, to: "running" })
          : undefined;
      }).pipe(
        Effect.catchIf(
          // A Stop may come first, and the card must leave the screen all the same.
          (error) => error instanceof StudioInvalidTransitionError,
          () => Effect.succeed(undefined),
        ),
      );
      notify({
        kind: "committed",
        scope,
        chatId,
        runId,
        detail: {
          kind: "approval_updated",
          approval,
          ...(working === undefined ? {} : { run: working }),
        },
      });
    });

  /** Once in the commit chain, and if that fails again later, for which nobody waits. */
  const closeInTurn = async (
    approvalId: string,
    track: ActiveRunTrack,
    waits: ReadonlyArray<number> = tryAgainAfterMillis,
  ): Promise<void> => {
    await enqueueCommit(async () => {
      // Gone when its run ended first.
      if (!open.has(approvalId)) return;
      try {
        await runPromise(close(approvalId, track));
        open.delete(approvalId);
      } catch (error) {
        const [wait, ...later] = waits;
        if (wait !== undefined) {
          setTimeout(() => void closeInTurn(approvalId, track, later), wait).unref();
        }
        throw error;
      }
    });
  };

  /** An approval of the harness that settles sets the run to work, though main may still ask. */
  const afterSettled = (
    track: ActiveRunTrack,
    waits: ReadonlyArray<number> = tryAgainAfterMillis,
  ): Promise<void> =>
    enqueueCommit(async () => {
      const { scope, chatId, runId } = track;
      const isAsking = Array.from(open).some(
        ([approvalId, question]) => question.track.runId === runId && isOpen(approvalId),
      );
      if (!isAsking) return;
      try {
        const run = await runPromise(
          store.listApprovals(scope, { runId, pendingOnly: true }).pipe(
            Effect.flatMap((approvals) =>
              approvals.some(({ approvalId }) => isOpen(approvalId))
                ? store.transitionRun(scope, { runId, to: "waiting_approval" })
                : Effect.succeed(undefined),
            ),
            Effect.catchIf(
              (error) => error instanceof StudioInvalidTransitionError,
              () => Effect.succeed(undefined),
            ),
          ),
        );
        if (run !== undefined) {
          notify({ kind: "committed", scope, chatId, runId, detail: { kind: "run_updated", run } });
        }
      } catch (error) {
        const [wait, ...later] = waits;
        if (wait !== undefined) {
          setTimeout(() => void afterSettled(track, later), wait).unref();
        }
        throw error;
      }
    });

  return {
    ask: (
      track: ActiveRunTrack,
      isActive: () => boolean,
      question: MainQuestion,
    ): Effect.Effect<MainQuestionAnswer> =>
      Effect.suspend(() => {
        if (!isActive()) return Effect.succeed("ended" as const);
        const { approvalId } = question;
        const answer = Deferred.makeUnsafe<MainQuestionAnswer>();
        open.set(approvalId, { track, answer });
        return Effect.promise(async () => {
          let isSaved = false;
          await enqueueCommit(async () => {
            isSaved = await save(track, isActive, question);
          });
          return isSaved;
        }).pipe(
          Effect.flatMap((isSaved) =>
            isSaved ? Deferred.await(answer) : Effect.succeed("ended" as const),
          ),
          Effect.onExit(() => {
            // At once, so that a yes from now on is refused rather than saved for nothing.
            Deferred.doneUnsafe(answer, Effect.succeed("ended"));
            return Effect.promise(() => closeInTurn(approvalId, track));
          }),
        );
      }),

    isOpen,

    /** Whether the question was still open to take it. */
    answer: (approvalId: string, answer: MainQuestionAnswer): boolean => {
      const question = open.get(approvalId);
      return question !== undefined && Deferred.doneUnsafe(question.answer, Effect.succeed(answer));
    },

    /** Lets go of a run's questions, or of all. */
    end: (runId?: string): void => {
      for (const [approvalId, { track, answer }] of Array.from(open)) {
        if (runId !== undefined && track.runId !== runId) continue;
        open.delete(approvalId);
        letGo.set(approvalId, track.runId);
        Deferred.doneUnsafe(answer, Effect.succeed("ended"));
      }
    },

    /**
     * A run that waits for the person can't complete. When it waited only for questions that
     * `end` let go of, its agent has moved on; an approval of the harness still holds it back.
     * Part of saving that it completed: `false` when the store failed and both must be tried again.
     */
    beforeCompletion: ({ scope, runId }: ActiveRunTrack): Effect.Effect<boolean> =>
      Effect.suspend(() => {
        if (!Array.from(letGo.values()).includes(runId)) return Effect.succeed(true);
        return store.listApprovals(scope, { runId, pendingOnly: true }).pipe(
          Effect.flatMap((approvals) =>
            approvals.every(({ approvalId }) => letGo.has(approvalId))
              ? store.transitionRun(scope, { runId, to: "running" })
              : Effect.void,
          ),
          Effect.as(true),
          Effect.catch((error) => Effect.succeed(!(error instanceof StudioStoreIOError))),
        );
      }),

    /** The run is over, and that is saved; or all are. */
    forget: (runId?: string): void => {
      for (const [approvalId, of] of Array.from(letGo)) {
        if (runId === undefined || of === runId) letGo.delete(approvalId);
      }
    },

    afterSettled,
  };
};
