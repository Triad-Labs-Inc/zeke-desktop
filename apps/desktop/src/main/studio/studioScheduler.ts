import type {
  RunTarget,
  StudioAttachmentRef,
  StudioBoardAsk,
  StudioPermissionMode,
  StudioProvider,
  StudioRunOrigin,
  StudioScope,
} from "@zeke/shared";
import { defaultStudioSettings } from "@zeke/shared/studioTitles";
import { Deferred, Effect } from "effect";
import type { StudioRunWait, StudioRunWaits } from "../../studioIpc.ts";
import type { StudioProviderLimits } from "./studioProviderLimits.ts";
import { chatKeyOf, chooseNextRun, firstOfEachChat, type QueuedRun } from "./studioRunOrder.ts";

/**
 * Pure in-memory concurrency scheduler for Agentic Studio runs:
 * - At most 1 active run per `(scope, chatId)` (strict FIFO queue per chat).
 * - A run starts only while fewer than `maxRunning` are working. There is one
 *   limit and one count for all open workspaces, because they share this
 *   computer: measuring each run against its own workspace's number would let
 *   the workspace with the highest one keep the others out for good.
 * - A run waiting for the person's approval is not counted: it keeps its chat
 *   and its checkout, and goes on when answered even if that takes the count
 *   over the limit for a while.
 * - A run an agent started waits while its AI account is out of usage
 *   (`studioProviderLimits.ts`), and takes no slot meanwhile.
 * - Who goes first among those that can start: `studioRunOrder.ts`.
 * - At most 1 active run per shared checkout (`checkoutKey`): another thread's
 *   run in the same attached folder waits its turn instead of racing edits.
 * - Startup state (`starting?: { cancelReason; gate }`) lives directly on the
 *   active slot inside `activeRunsById` so there is never a split-brain window
 *   between startup cancellation, `forgetRun`, and active-slot release.
 */

export interface QueuedRunEntry {
  readonly scope: StudioScope;
  readonly scopeKey: string;
  readonly chatId: string;
  readonly runId: string;
  readonly prompt: string;
  /** `delegation` for a run an agent or another thread's message started, not the person. */
  readonly origin: StudioRunOrigin;
  /** The person sent it or asked for it again, even when `origin` is `delegation`. */
  readonly isFromPerson: boolean;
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
  /** The run reads another thread's folder; `workDir` is only the managed chat folder until then. */
  readonly isReview?: boolean;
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
  /** {@link QueuedRunEntry.isFromPerson} */
  readonly isFromPerson: boolean;
  /** Approvals the person has not answered. An agent can ask for several at once. */
  readonly openApprovalIds: Set<string>;
}

export class StudioRunScheduler {
  private readonly activeRunsById = new Map<string, ActiveSlot>();
  private readonly activeRunByChat = new Map<string, string>();
  private readonly queuedOrder: Array<QueuedRun> = [];
  private maxRunning = defaultStudioSettings.maxRunningThreads;
  private readonly limits: StudioProviderLimits | undefined;
  /** Tools none of whose runs may start now, once for each action that asked. */
  private readonly keptBack: Array<StudioProvider> = [];

  constructor(limits?: StudioProviderLimits) {
    this.limits = limits;
  }

  /** Applies to the next runs to start: a lower limit never stops one at work. */
  setMaxRunning(maxRunning: number): void {
    this.maxRunning = maxRunning;
  }

  /** The same, but only if it is lower than the limit now. */
  lowerMaxRunning(maxRunning: number): void {
    this.maxRunning = Math.min(this.maxRunning, maxRunning);
  }

  /** Keeps a tool's queued runs in the queue until as many `letGo`. Those at work go on. */
  keepBack(provider: StudioProvider): void {
    this.keptBack.push(provider);
  }

  letGo(provider: StudioProvider): void {
    const index = this.keptBack.indexOf(provider);
    if (index !== -1) this.keptBack.splice(index, 1);
  }

  enqueue(entry: QueuedRunEntry): void {
    this.queuedOrder.push({ entry, timesPassed: 0 });
  }

  /** For work taken up again, which had its turn before the others came. */
  enqueueFirst(entry: QueuedRunEntry): void {
    this.queuedOrder.unshift({ entry, timesPassed: 0 });
  }

  requeueAt(entry: QueuedRunEntry, index: number): void {
    if (this.queuedOrder.some((item) => item.entry.runId === entry.runId)) {
      return;
    }
    this.queuedOrder.splice(Math.max(0, Math.min(index, this.queuedOrder.length)), 0, {
      entry,
      timesPassed: 0,
    });
  }

  removeQueued(runId: string): QueuedRunEntry | undefined {
    return this.removeQueuedMatching(runId, () => true)?.entry;
  }

  removeQueuedMatching(
    runId: string,
    predicate: (entry: QueuedRunEntry) => boolean,
  ): { readonly entry: QueuedRunEntry; readonly index: number } | undefined {
    const index = this.queuedOrder.findIndex(
      ({ entry }) => entry.runId === runId && predicate(entry),
    );
    if (index === -1) {
      return undefined;
    }
    const [removed] = this.queuedOrder.splice(index, 1);
    return removed !== undefined ? { entry: removed.entry, index } : undefined;
  }

  /** What keeps a queued run from starting, or `null` when it can start now. */
  private waitReasonOf(): (entry: QueuedRunEntry) => StudioRunWait | null {
    const busyCheckouts = new Set<string>();
    let working = 0;
    for (const slot of this.activeRunsById.values()) {
      if (slot.checkoutKey !== undefined) {
        busyCheckouts.add(slot.checkoutKey);
      }
      if (slot.openApprovalIds.size === 0) {
        working += 1;
      }
    }
    const isFull = working >= this.maxRunning;
    return (entry) => {
      const limit = this.limits?.heldBy(entry) ?? null;
      if (limit !== null) {
        return { kind: "limit", ...limit };
      }
      return entry.checkoutKey !== undefined && busyCheckouts.has(entry.checkoutKey)
        ? "folder"
        : isFull
          ? "slot"
          : null;
    };
  }

  /** The next run of every chat with none at work, in the order they were queued. */
  private nextOfIdleChats(): ReadonlyArray<QueuedRun> {
    return firstOfEachChat(this.queuedOrder).filter(
      ({ entry }) => !this.activeRunByChat.has(chatKeyOf(entry)),
    );
  }

  /** Takes the run that starts next out of the queue, if any can start now. */
  popNextDispatchable(): QueuedRunEntry | undefined {
    const waitReason = this.waitReasonOf();
    const next = chooseNextRun(
      this.nextOfIdleChats().filter(
        ({ entry }) => !this.keptBack.includes(entry.target.provider) && waitReason(entry) === null,
      ),
      this.queuedOrder,
    );
    return next === undefined ? undefined : this.removeQueued(next.entry.runId);
  }

  /** Why each idle chat's next run in this workspace has not started, by run. */
  runWaits(scopeKey: string): StudioRunWaits {
    const waitReason = this.waitReasonOf();
    const waits: Record<string, StudioRunWait> = {};
    for (const { entry } of this.nextOfIdleChats()) {
      const reason = entry.scopeKey === scopeKey ? waitReason(entry) : null;
      if (reason !== null) {
        waits[entry.runId] = reason;
      }
    }
    return waits;
  }

  markStarting(entry: QueuedRunEntry): void {
    const cKey = chatKeyOf(entry);
    this.limits?.began(entry);
    const slot: ActiveSlot = {
      scope: entry.scope,
      scopeKey: entry.scopeKey,
      chatId: entry.chatId,
      runId: entry.runId,
      provider: entry.target.provider,
      isFromPerson: entry.isFromPerson,
      openApprovalIds: new Set(),
      ...(entry.checkoutKey !== undefined ? { checkoutKey: entry.checkoutKey } : {}),
      starting: {
        cancelReason: null,
        gate: Deferred.makeUnsafe<void>(),
      },
    };
    this.activeRunsById.set(entry.runId, slot);
    this.activeRunByChat.set(cKey, entry.runId);
  }

  /** The run waits for the person now, so another one may work meanwhile. */
  approvalAsked(runId: string, approvalId: string): void {
    this.activeRunsById.get(runId)?.openApprovalIds.add(approvalId);
  }

  /** The approval was answered or withdrawn; with none left open the run counts as working again. */
  approvalClosed(runId: string, approvalId: string): void {
    this.activeRunsById.get(runId)?.openApprovalIds.delete(approvalId);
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
    this.limits?.released(runId);
    const cKey = chatKeyOf(slot);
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

  /**
   * Drains and returns the queued entries when the runner shuts down, but for
   * those `stays` keeps: they wait here if the app goes on after all.
   */
  releaseQueued(stays: (entry: QueuedRunEntry) => boolean): ReadonlyArray<QueuedRunEntry> {
    const all = this.queuedOrder.splice(0, this.queuedOrder.length);
    this.queuedOrder.push(...all.filter(({ entry }) => stays(entry)));
    return all.map(({ entry }) => entry).filter((entry) => !stays(entry));
  }

  /** Whether the chat has a run at work or waiting for its turn. */
  isChatBusy(scopeKey: string, chatId: string): boolean {
    return (
      this.activeRunByChat.has(chatKeyOf({ scopeKey, chatId })) ||
      this.queuedOrder.some(({ entry }) => entry.scopeKey === scopeKey && entry.chatId === chatId)
    );
  }

  /** Who asked for a run at work; `undefined` when it is not at work here. */
  isFromPerson(runId: string): boolean | undefined {
    return this.activeRunsById.get(runId)?.isFromPerson;
  }

  getActive(runId: string): ActiveRunEntry | undefined {
    return this.activeRunsById.get(runId);
  }

  /** How many runs end if the app closes now; those `stays` keeps wait on. */
  countEndedByQuit(stays: (entry: QueuedRunEntry) => boolean): number {
    return this.activeRunsById.size + this.queuedMatching((entry) => !stays(entry)).length;
  }

  queuedMatching(predicate: (entry: QueuedRunEntry) => boolean): ReadonlyArray<QueuedRunEntry> {
    return this.queuedOrder.map(({ entry }) => entry).filter(predicate);
  }

  activeMatching(predicate: (entry: ActiveRunEntry) => boolean): ReadonlyArray<ActiveRunEntry> {
    return Array.from(this.activeRunsById.values()).filter(predicate);
  }
}
