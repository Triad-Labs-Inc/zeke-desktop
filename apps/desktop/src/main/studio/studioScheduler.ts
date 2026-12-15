import type { RunTarget, StudioScope } from "@zeke/shared";
import { Deferred, Effect } from "effect";
import type { StudioStartRunRequest } from "../../studioIpc.ts";

/**
 * Pure in-memory concurrency scheduler for Agentic Studio runs:
 * - At most 1 active run per `(scope, chatId)` (strict FIFO queue per chat).
 * - At most `maxGlobalConcurrentRuns` (3 in M1) active runs across all chats.
 * - Tracks runs currently awaiting runner readiness + `dispatchRun` handoff so
 *   cancellations during startup/dispatch never leak an uncancelled run.
 */

export const studioMaxGlobalConcurrentRuns = 3;

export interface QueuedRunEntry {
  readonly scope: StudioScope;
  readonly scopeKey: string;
  readonly chatId: string;
  readonly runId: string;
  readonly prompt: string;
  readonly target: RunTarget;
  readonly attachments: StudioStartRunRequest["attachments"];
  readonly workDir: string;
  readonly inputsDir: string;
  readonly resumeGeneration: number;
}

export interface ActiveRunEntry {
  readonly scope: StudioScope;
  readonly scopeKey: string;
  readonly chatId: string;
  readonly runId: string;
}

const chatKeyOf = (scopeKey: string, chatId: string): string => `${scopeKey}:${chatId}`;

export class StudioRunScheduler {
  private readonly activeRunsById = new Map<string, ActiveRunEntry>();
  private readonly activeRunByChat = new Map<string, string>();
  private readonly startingRunIds = new Set<string>();
  private readonly cancelledDuringStartup = new Set<string>();
  private readonly dispatchingGates = new Map<
    string,
    { readonly entry: ActiveRunEntry; readonly gate: Deferred.Deferred<void> }
  >();
  private readonly queuedOrder: Array<QueuedRunEntry> = [];
  private readonly maxGlobal: number;

  constructor(maxGlobal: number = studioMaxGlobalConcurrentRuns) {
    this.maxGlobal = maxGlobal;
  }

  enqueue(entry: QueuedRunEntry): void {
    this.queuedOrder.push(entry);
  }

  removeQueued(runId: string): QueuedRunEntry | undefined {
    const idx = this.queuedOrder.findIndex((item) => item.runId === runId);
    if (idx === -1) {
      return undefined;
    }
    const [removed] = this.queuedOrder.splice(idx, 1);
    return removed;
  }

  /**
   * Scope-safe queued removal: only dequeues `runId` if `predicate` accepts the
   * entry, preventing cross-account/cross-workspace eviction.
   */
  removeQueuedMatching(
    runId: string,
    predicate: (entry: QueuedRunEntry) => boolean,
  ): QueuedRunEntry | undefined {
    const idx = this.queuedOrder.findIndex((item) => item.runId === runId && predicate(item));
    if (idx === -1) {
      return undefined;
    }
    const [removed] = this.queuedOrder.splice(idx, 1);
    return removed;
  }

  /** Pops the earliest FIFO queued run whose chat has no active run, if a global slot is open. */
  popNextDispatchable(): QueuedRunEntry | undefined {
    if (this.activeRunsById.size >= this.maxGlobal || this.queuedOrder.length === 0) {
      return undefined;
    }
    const nextIndex = this.queuedOrder.findIndex(
      (candidate) => !this.activeRunByChat.has(chatKeyOf(candidate.scopeKey, candidate.chatId)),
    );
    if (nextIndex === -1) {
      return undefined;
    }
    const [next] = this.queuedOrder.splice(nextIndex, 1);
    return next;
  }

  markStarting(entry: QueuedRunEntry): void {
    const cKey = chatKeyOf(entry.scopeKey, entry.chatId);
    this.activeRunsById.set(entry.runId, {
      scope: entry.scope,
      scopeKey: entry.scopeKey,
      chatId: entry.chatId,
      runId: entry.runId,
    });
    this.activeRunByChat.set(cKey, entry.runId);
    this.startingRunIds.add(entry.runId);
  }

  /** Returns true if the run is still active and has not been cancelled during startup. */
  isStillStarting(runId: string): boolean {
    return !this.cancelledDuringStartup.has(runId) && this.activeRunsById.has(runId);
  }

  /**
   * Completes the startup/dispatch window AFTER `supervisor.dispatchRun` has
   * returned. Returns `false` if the run should keep running, or `true`
   * if it was cancelled/deleted/revoked while starting/dispatching.
   */
  completeStarting(runId: string): boolean {
    this.startingRunIds.delete(runId);
    const wasCancelled = this.cancelledDuringStartup.delete(runId);
    if (wasCancelled || !this.activeRunsById.has(runId)) {
      this.releaseActive(runId);
      return true;
    }
    return false;
  }

  markDispatching(entry: ActiveRunEntry): void {
    if (!this.dispatchingGates.has(entry.runId)) {
      this.dispatchingGates.set(entry.runId, { entry, gate: Deferred.makeUnsafe<void>() });
    }
  }

  completeDispatching(runId: string): void {
    const slot = this.dispatchingGates.get(runId);
    if (slot !== undefined) {
      this.dispatchingGates.delete(runId);
      Deferred.doneUnsafe(slot.gate, Effect.succeed(undefined));
    }
  }

  waitForDispatchingToFinish(runId: string): Effect.Effect<void> {
    const slot = this.dispatchingGates.get(runId);
    return slot !== undefined ? Deferred.await(slot.gate) : Effect.void;
  }

  dispatchingMatching(
    predicate: (entry: ActiveRunEntry) => boolean,
  ): ReadonlyArray<ActiveRunEntry> {
    const matches: Array<ActiveRunEntry> = [];
    for (const slot of this.dispatchingGates.values()) {
      if (predicate(slot.entry)) {
        matches.push(slot.entry);
      }
    }
    return matches;
  }

  isStarting(runId: string): boolean {
    return this.startingRunIds.has(runId);
  }

  cancelStarting(runId: string): ActiveRunEntry | undefined {
    if (this.startingRunIds.has(runId)) {
      this.cancelledDuringStartup.add(runId);
    }
    return this.releaseActive(runId);
  }

  hasActiveRunForChat(scopeKey: string, chatId: string): boolean {
    return this.activeRunByChat.has(chatKeyOf(scopeKey, chatId));
  }

  releaseActive(runId: string): ActiveRunEntry | undefined {
    const entry = this.activeRunsById.get(runId);
    if (entry === undefined) {
      return undefined;
    }
    this.activeRunsById.delete(runId);
    const cKey = chatKeyOf(entry.scopeKey, entry.chatId);
    if (this.activeRunByChat.get(cKey) === runId) {
      this.activeRunByChat.delete(cKey);
    }
    return entry;
  }

  getActive(runId: string): ActiveRunEntry | undefined {
    return this.activeRunsById.get(runId);
  }

  activeRunIdsMatching(predicate: (entry: ActiveRunEntry) => boolean): ReadonlyArray<string> {
    const ids: Array<string> = [];
    for (const entry of this.activeRunsById.values()) {
      if (predicate(entry)) {
        ids.push(entry.runId);
      }
    }
    return ids;
  }

  queuedMatching(predicate: (entry: QueuedRunEntry) => boolean): ReadonlyArray<QueuedRunEntry> {
    return this.queuedOrder.filter(predicate);
  }

  activeMatching(predicate: (entry: ActiveRunEntry) => boolean): ReadonlyArray<ActiveRunEntry> {
    return Array.from(this.activeRunsById.values()).filter(predicate);
  }
}
