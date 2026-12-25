import type { RunnerProviderCapability, StudioRun, StudioScope } from "@zeke/shared";
import {
  resolveStudioChatTitleModel,
  sanitizeGeneratedTitle,
  studioTitlePrompt,
} from "@zeke/shared/studioTitles";
import { withPlainStudioMentions } from "@zeke/shared/studioMentions";
import { Effect, Fiber, type Scope } from "effect";
import type { RunnerSupervisorService } from "./RunnerSupervisor.ts";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import { buildSingleChatSummary, scopeKeyOf, type StudioProjection } from "./studioProjection.ts";

/**
 * Phase 2 of chat titles: once a chat's first turn completes, ask a light
 * model of the provider that ran it for a short title, through the runner's
 * `GenerateTitle` probe. A provider that cannot title keeps the Phase 1 title.
 *
 * Never a run: it skips `StudioRunScheduler` and `startRun`, uses no tools,
 * keeps no provider session, and writes no `provider_sessions` row. Best
 * effort: any failure, timeout, or a rename that lands first leaves the
 * title as it is. The commit itself re-checks `title_source` in SQLite.
 */

export interface StudioTitleGeneratorDeps {
  readonly store: StudioStoreService;
  readonly supervisor: Pick<RunnerSupervisorService, "generateTitle">;
  readonly projection: StudioProjection;
  readonly serviceScope: Scope.Scope;
  readonly cachedCapabilities: (scope: StudioScope) => ReadonlyArray<RunnerProviderCapability>;
  readonly isScopeOpen: (scopeKey: string) => boolean;
  readonly isChatDeleting: (scopeKey: string, chatId: string) => boolean;
}

interface TitleFiberEntry {
  readonly scopeKey: string;
  done: boolean;
  fiber: Fiber.Fiber<void> | undefined;
}

export const makeStudioTitleGenerator = (deps: StudioTitleGeneratorDeps) => {
  const { store, supervisor, projection, serviceScope } = deps;
  const inFlight = new Set<string>();
  // Store reads reopen a closed scope's SQLite file, so a scope close must
  // interrupt and await these fibers before `StudioStore.closeScope`.
  const activeFibers = new Set<TitleFiberEntry>();

  const canTouchChat = (sKey: string, chatId: string): boolean =>
    deps.isScopeOpen(sKey) && !deps.isChatDeleting(sKey, chatId);

  const interruptAndAwait = (matches: (entry: TitleFiberEntry) => boolean): Effect.Effect<void> =>
    Effect.suspend(() => {
      const fibers: Array<Fiber.Fiber<void>> = [];
      for (const entry of Array.from(activeFibers)) {
        if (matches(entry) && entry.fiber !== undefined) {
          fibers.push(entry.fiber);
        }
      }
      return fibers.length === 0 ? Effect.void : Fiber.interruptAll(fibers);
    });

  const titleChat = (
    scope: StudioScope,
    chatId: string,
    run: StudioRun,
  ): Effect.Effect<void, StudioStoreError> =>
    Effect.gen(function* () {
      const sKey = scopeKeyOf(scope);
      if (!canTouchChat(sKey, chatId)) {
        return;
      }
      const chat = yield* store.getChat(scope, chatId);
      if (chat === undefined || chat.deletedAt !== null || chat.titleSource !== "auto") {
        return;
      }
      const runs = yield* store.listRuns(scope, chatId);
      const completed = runs.filter((entry) => entry.status === "completed");
      if (completed.length !== 1 || completed[0]?.runId !== run.runId) {
        return;
      }
      const settings = yield* store.getSettings(scope);
      const choice = resolveStudioChatTitleModel(
        settings.titleModel,
        run.target.provider,
        deps.cachedCapabilities(scope),
      );
      if (choice === null) {
        return;
      }
      const userMessage = yield* store.getMessage(scope, run.userMessageId);
      const reply =
        run.assistantMessageId === null
          ? undefined
          : yield* store.getMessage(scope, run.assistantMessageId);
      if (userMessage === undefined || userMessage.content.trim().length === 0) {
        return;
      }
      const raw = yield* supervisor.generateTitle({
        provider: choice.provider,
        model: choice.model,
        prompt: studioTitlePrompt(
          withPlainStudioMentions(userMessage.content),
          withPlainStudioMentions(reply?.content ?? ""),
        ),
      });
      // The runner cleans titles too; Main never trusts its output as-is.
      const title = raw === null ? null : sanitizeGeneratedTitle(raw);
      if (title === null || !canTouchChat(sKey, chatId)) {
        return;
      }
      const updated = yield* store.setGeneratedTitle(scope, chatId, title);
      if (updated === undefined) {
        return;
      }
      const summary = yield* buildSingleChatSummary(store, scope, chatId);
      if (summary === null) {
        return;
      }
      yield* projection.emitChatPatchesOrInvalidate(scope, chatId, [
        { kind: "chat_upserted", summary },
      ]);
      yield* projection.emitScopePatches(scope, [{ kind: "chat_upserted", summary }]);
    });

  return {
    /** Starts Phase 2 in the background when `run` was a chat's first completed turn. */
    onRunFinished: (scope: StudioScope, chatId: string, run: StudioRun): Effect.Effect<void> => {
      if (run.status !== "completed") {
        return Effect.void;
      }
      const sKey = scopeKeyOf(scope);
      const key = `${sKey}:${chatId}`;
      if (inFlight.has(key) || !canTouchChat(sKey, chatId)) {
        return Effect.void;
      }
      inFlight.add(key);
      const entry: TitleFiberEntry = { scopeKey: sKey, done: false, fiber: undefined };
      return Effect.forkIn(
        titleChat(scope, chatId, run).pipe(
          Effect.catchCause((cause) => Effect.logWarning("Studio chat title failed", cause)),
          Effect.ensuring(
            Effect.sync(() => {
              entry.done = true;
              activeFibers.delete(entry);
              inFlight.delete(key);
            }),
          ),
        ),
        serviceScope,
      ).pipe(
        Effect.tap((fiber) =>
          Effect.sync(() => {
            if (!entry.done) {
              entry.fiber = fiber;
              activeFibers.add(entry);
            }
          }),
        ),
        Effect.asVoid,
      );
    },
    /** Interrupts and awaits this scope's title fibers; call before `StudioStore.closeScope`. */
    cancelScopeAndAwait: (scopeKey: string): Effect.Effect<void> =>
      interruptAndAwait((entry) => entry.scopeKey === scopeKey),
    cancelAllAndAwait: (): Effect.Effect<void> => interruptAndAwait(() => true),
  };
};

export type StudioTitleGenerator = ReturnType<typeof makeStudioTitleGenerator>;
