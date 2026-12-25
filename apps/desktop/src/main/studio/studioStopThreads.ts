import type { StudioScope, zekeStopThreadTool, ZekeToolResponse } from "@zeke/shared";
import { readStudioReference } from "@zeke/shared/studioLinks";
import { Effect } from "effect";
import {
  type SeenTask,
  StudioNotFoundError,
  type StudioStoreError,
  type StudioStoreService,
} from "./store/StudioStore.ts";
import type { StudioDispatcher } from "./studioDispatch.ts";
import type { StudioMailboxService } from "./studioMailbox.ts";
import type { StudioProjection } from "./studioProjection.ts";
import { cleanThreadLabel } from "./studioThreadReading.ts";
import type { ZekeToolCall } from "./studioZekeTools.ts";

/**
 * Stops a thread and everything inside it, for the person and for the agent that
 * started it. The store closes the whole tree in one transaction first; ending
 * its runs may take a while and goes on by itself, also after a restart.
 */

export interface StopThreadsDeps {
  readonly store: StudioStoreService;
  readonly dispatcher: Pick<StudioDispatcher, "endStoppingRuns">;
  readonly mailbox: Pick<StudioMailboxService, "threadsStopped">;
  readonly projection: Pick<StudioProjection, "emitCommittedDetail">;
}

export interface StoppedThreads {
  /** Whether the thread itself was at work, or waiting to be. */
  readonly stopped: boolean;
  /** How many threads inside it were, at any depth. */
  readonly stoppedInside: number;
  /** The person was stopping it already when an agent did, so its report still comes. */
  readonly stillReports: boolean;
}

export type StopThreadArgs = typeof zekeStopThreadTool.args.Type;

export const makeStopThreads = (deps: StopThreadsDeps) => {
  const { store, dispatcher, mailbox, projection } = deps;

  const stop = (
    scope: StudioScope,
    chatId: string,
    by: "person" | "thread",
    seen?: SeenTask,
  ): Effect.Effect<StoppedThreads, StudioStoreError> =>
    Effect.gen(function* () {
      const stopped = yield* store.stopThreads(scope, {
        chatId,
        by,
        ...(seen === undefined ? {} : { seen }),
      });
      yield* mailbox.threadsStopped(scope, stopped);
      for (const run of [...stopped.runs, ...stopped.recorded]) {
        yield* projection.emitCommittedDetail(scope, run.chatId, run.runId, {
          kind: "run_updated",
          run,
        });
      }
      yield* dispatcher.endStoppingRuns(scope, stopped.runs);
      return {
        stopped: stopped.wasOpen,
        stoppedInside: stopped.openInside,
        stillReports: stopped.stillReports,
      };
      // The runs are being stopped for good by now, so nothing may cut this short.
    }).pipe(Effect.uninterruptible);

  /** `zeke_stop_thread`. Like any tool it may not take the scope lock (`studioStartThread.ts`). */
  const stopThread = (
    caller: ZekeToolCall,
    args: StopThreadArgs,
  ): Effect.Effect<ZekeToolResponse, StudioStoreError> =>
    Effect.gen(function* () {
      const { scope } = caller;
      const id = readStudioReference("thread", args.thread);
      const chat = id === undefined ? undefined : yield* store.getChat(scope, id);
      if (chat === undefined || chat.deletedAt !== null) {
        return {
          ok: false as const,
          error: "not_found" as const,
          message: "There is no thread with that ID in this workspace.",
        };
      }
      if (chat.parentChatId !== caller.chatId || chat.createdBy !== "agent") {
        return {
          ok: false as const,
          error: "invalid_payload" as const,
          message:
            "You can only stop a thread you started yourself, directly under this one. Nothing was stopped.",
        };
      }
      if (!caller.canStillAct()) {
        return {
          ok: false as const,
          error: "storage_error" as const,
          message: "This turn was stopped, or Zeke took too long. Nothing was stopped.",
        };
      }
      const { stopped, stoppedInside, stillReports } = yield* stop(scope, chat.chatId, "thread");
      return {
        ok: true as const,
        data: {
          threadId: chat.chatId,
          title: cleanThreadLabel(chat.title, "Untitled thread"),
          stopped,
          threadsStoppedInside: stoppedInside,
          next: stillReports
            ? "The person was stopping it already, and its report will say so. Its files, branch and commits stay."
            : stopped || stoppedInside > 0
              ? "It sends no report. Its files, branch and commits stay."
              : "It was not at work, so there was nothing to stop.",
        },
      };
    }).pipe(
      Effect.catchIf(
        (error): error is StudioNotFoundError => error instanceof StudioNotFoundError,
        () =>
          Effect.succeed({
            ok: false as const,
            error: "not_found" as const,
            message: "That thread was deleted just now.",
          }),
      ),
    );

  return { stop, stopThread };
};
