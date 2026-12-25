import type {
  RunTarget,
  StudioAttachmentRef,
  StudioBoardAsk,
  StudioPermissionMode,
  StudioProvider,
  StudioRunOrigin,
  StudioScope,
} from "@zeke/shared";
import { Deferred, Effect } from "effect";

/**
 * Pure in-memory concurrency scheduler for Agentic Studio runs:
 * - At most 1 active run per `(scope, chatId)` (strict FIFO queue per chat).
 * - At most `maxGlobalConcurrentRuns` (3 in M1) active runs across all chats.
 * - At most 1 active run per shared checkout (`checkoutKey`): another thread's
 *   run in the same attached folder waits its turn instead of racing edits.
 * - Startup state (`starting?: { cancelReason; gate }`) lives directly on the
 *   active slot inside `activeRunsById` so there is never a split-brain window
 *   between startup cancellation, `forgetRun`, and active-slot release.
 */

export const studioMaxGlobalConcurrentRuns = 3;

export interface QueuedRunEntry {
  readonly scope: StudioScope;
  readonly scopeKey: string;
  readonly chatId: string;
  readonly runId: string;
  readonly prompt: string;
  /** `delegation` when messages from other threads woke the chat, and nobody typed the prompt. */
  readonly origin: StudioRunOrigin;
  /** The private whiteboard the message asks about: its text joins the prompt when the run begins. */
  readonly board?: StudioBoardAsk;
  readonly target: RunTarget;
  readonly requestedPermissionMode?: StudioPermissionMode;
  readonly attachments: ReadonlyArray<StudioAttachmentRef>;
  /** Exact relative filenames staged in the managed chat folder for this run's attachments. */
  readonly stagedAttachmentPaths?: ReadonlyArray<string>;
  /** Where the agent works: the managed chat folder, or an attached codebase. */
  readonly workDir: string;
  /**
   * The managed chat folder, when `workDir` is an attached codebase: attachments
   * stay there and the agent may read it. `null`/missing when `workDir` is managed.
   */
  readonly inputsDir?: string | null;
  /**
   * Set when the run works in its thread's own worktree, made or verified at
   * dispatch; `workDir` is then only the managed chat folder until then.
   */
  readonly worktreeCodebaseId?: string;
  /**
   * A shared checkout (an attached folder or a Git main folder) the run works
   * in. Two runs never work in the same shared checkout at once.
   */
  readonly checkoutKey?: string;
  readonly resumeGeneration: number;
}

export interface ActiveRunEntry {
  readonly scope: StudioScope;
  readonly scopeKey: string;
  readonly chatId: string;
  readonly runId: string;
  readonly provider: StudioProvider;
  readonly checkoutKey?: string;
}

export type StartupCancelReason = "caller" | "shutdown";

interface ActiveSlot extends ActiveRunEntry {
  starting?: {
    cancelReason: StartupCancelReason | null;
    readonly gate: Deferred.Deferred<void>;
  };
}

const chatKeyOf = (scopeKey: string, chatId: string): string => `${scopeKey}:${chatId}`;

export class StudioRunScheduler {
  private readonly activeRunsById = new Map<string, ActiveSlot>();
  private readonly activeRunByChat = new Map<string, string>();
  private readonly queuedOrder: Array<QueuedRunEntry> = [];
  private readonly maxGlobal: number;

  constructor(maxGlobal: number = studioMaxGlobalConcurrentRuns) {
    this.maxGlobal = maxGlobal;
  }

  enqueue(entry: QueuedRunEntry): void {
    this.queuedOrder.push(entry);
  }

  requeueAt(entry: QueuedRunEntry, index: number): void {
    if (this.queuedOrder.some((item) => item.runId === entry.runId)) {
      return;
    }
    this.queuedOrder.splice(Math.max(0, Math.min(index, this.queuedOrder.length)), 0, entry);
  }

  removeQueued(runId: string): QueuedRunEntry | undefined {
    const idx = this.queuedOrder.findIndex((item) => item.runId === runId);
    if (idx === -1) {
      return undefined;
    }
    const [removed] = this.queuedOrder.splice(idx, 1);
    return removed;
  }

  removeQueuedMatching(
    runId: string,
    predicate: (entry: QueuedRunEntry) => boolean,
  ): { readonly entry: QueuedRunEntry; readonly index: number } | undefined {
    const index = this.queuedOrder.findIndex((item) => item.runId === runId && predicate(item));
    if (index === -1) {
      return undefined;
    }
    const [entry] = this.queuedOrder.splice(index, 1);
    return entry !== undefined ? { entry, index } : undefined;
  }

  /** Pops the earliest FIFO queued run whose chat has no active run, if a global slot is open. */
  popNextDispatchable(): QueuedRunEntry | undefined {
    if (this.activeRunsById.size >= this.maxGlobal || this.queuedOrder.length === 0) {
      return undefined;
    }
    const busyCheckouts = new Set<string>();
    for (const slot of this.activeRunsById.values()) {
      if (slot.checkoutKey !== undefined) {
        busyCheckouts.add(slot.checkoutKey);
      }
    }
    const nextIndex = this.queuedOrder.findIndex(
      (candidate) =>
        !this.activeRunByChat.has(chatKeyOf(candidate.scopeKey, candidate.chatId)) &&
        (candidate.checkoutKey === undefined || !busyCheckouts.has(candidate.checkoutKey)),
    );
    if (nextIndex === -1) {
      return undefined;
    }
    const [next] = this.queuedOrder.splice(nextIndex, 1);
    return next;
  }

  markStarting(entry: QueuedRunEntry): void {
    const cKey = chatKeyOf(entry.scopeKey, entry.chatId);
    const slot: ActiveSlot = {
      scope: entry.scope,
      scopeKey: entry.scopeKey,
      chatId: entry.chatId,
      runId: entry.runId,
      provider: entry.target.provider,
      ...(entry.checkoutKey !== undefined ? { checkoutKey: entry.checkoutKey } : {}),
      starting: {
        cancelReason: null,
        gate: Deferred.makeUnsafe<void>(),
      },
    };
    this.activeRunsById.set(entry.runId, slot);
    this.activeRunByChat.set(cKey, entry.runId);
  }

  isStarting(runId: string): boolean {
    return this.activeRunsById.get(runId)?.starting !== undefined;
  }

  startupCancelReason(runId: string): StartupCancelReason | null {
    return this.activeRunsById.get(runId)?.starting?.cancelReason ?? null;
  }

  isStillStarting(runId: string): boolean {
    const starting = this.activeRunsById.get(runId)?.starting;
    return starting !== undefined && starting.cancelReason === null;
  }

  cancelStarting(runId: string, reason: StartupCancelReason = "caller"): void {
    const starting = this.activeRunsById.get(runId)?.starting;
    if (starting !== undefined && starting.cancelReason === null) {
      starting.cancelReason = reason;
    }
  }

  cancelAllStarting(reason: StartupCancelReason): void {
    for (const slot of this.activeRunsById.values()) {
      if (slot.starting !== undefined && slot.starting.cancelReason === null) {
        slot.starting.cancelReason = reason;
      }
    }
  }

  /**
   * Transitions a starting slot to dispatched on the single happy path
   * (`didDispatch && !cancelled && canFinalizeChat`), resolving its startup gate.
   */
  markDispatched(runId: string): void {
    const slot = this.activeRunsById.get(runId);
    if (slot?.starting !== undefined) {
      const gate = slot.starting.gate;
      delete slot.starting;
      Deferred.doneUnsafe(gate, Effect.undefined);
    }
  }

  waitForDispatchingToFinish(runId: string): Effect.Effect<void> {
    const gate = this.activeRunsById.get(runId)?.starting?.gate;
    return gate !== undefined ? Deferred.await(gate) : Effect.void;
  }

  releaseActive(runId: string): ActiveRunEntry | undefined {
    const slot = this.activeRunsById.get(runId);
    if (slot === undefined) {
      return undefined;
    }
    this.activeRunsById.delete(runId);
    const cKey = chatKeyOf(slot.scopeKey, slot.chatId);
    if (this.activeRunByChat.get(cKey) === runId) {
      this.activeRunByChat.delete(cKey);
    }
    if (slot.starting !== undefined) {
      const gate = slot.starting.gate;
      delete slot.starting;
      Deferred.doneUnsafe(gate, Effect.undefined);
    }
    return slot;
  }

  /** Releases all already-dispatched active entries (leaving runs still starting intact). */
  releaseDispatchedActive(): ReadonlyArray<ActiveRunEntry> {
    const released: Array<ActiveRunEntry> = [];
    for (const slot of Array.from(this.activeRunsById.values())) {
      if (slot.starting === undefined) {
        this.releaseActive(slot.runId);
        released.push(slot);
      }
    }
    return released;
  }

  /** Drains and returns all queued entries (used when the runner shuts down). */
  releaseAllQueued(): ReadonlyArray<QueuedRunEntry> {
    if (this.queuedOrder.length === 0) {
      return [];
    }
    return this.queuedOrder.splice(0, this.queuedOrder.length);
  }

  /** Whether the chat has a run at work or waiting for its turn. */
  isChatBusy(scopeKey: string, chatId: string): boolean {
    return (
      this.activeRunByChat.has(chatKeyOf(scopeKey, chatId)) ||
      this.queuedOrder.some((item) => item.scopeKey === scopeKey && item.chatId === chatId)
    );
  }

  getActive(runId: string): ActiveRunEntry | undefined {
    return this.activeRunsById.get(runId);
  }

  activeAndQueuedCount(): number {
    return this.activeRunsById.size + this.queuedOrder.length;
  }

  queuedMatching(predicate: (entry: QueuedRunEntry) => boolean): ReadonlyArray<QueuedRunEntry> {
    return this.queuedOrder.filter(predicate);
  }

  activeMatching(predicate: (entry: ActiveRunEntry) => boolean): ReadonlyArray<ActiveRunEntry> {
    return Array.from(this.activeRunsById.values()).filter(predicate);
  }
}
