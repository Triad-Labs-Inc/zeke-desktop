import {
  type CliUpdateOffer,
  type ConnectionCatalog,
  type ConnectionToolResponse,
  defaultRunnerLimits,
  type LocalServerCommand,
  type LocalServerEvent,
  type MainToRunnerMessage,
  type ProviderSetupResult,
  type ProviderSetupStep,
  type RunnerLimits,
  type RunnerProviderCapability,
  type RunnerSupervisorPhase,
  type StudioApproval,
  type StudioApprovalDecision,
  type StudioDocumentOpResponse,
  type StudioProvider,
  type StudioScope,
  type ZekeToolResponse,
} from "@zeke/shared";
import type { Effect } from "effect";
import type {
  CommittedRunEventDetail,
  IsPausedByLimit,
  LimitToSave,
  ProviderSessionBindingPolicy,
} from "./runnerEventCommitter.ts";
import type { StudioStoreError } from "./store/StudioStore.ts";

/**
 * Public lifecycle and supervision types for `RunnerSupervisor`.
 */

export { defaultRunnerLimits };
export type { CommittedRunEventDetail, RunnerSupervisorPhase };

export interface ActiveRunTrack {
  readonly scope: StudioScope;
  readonly runId: string;
  readonly chatId: string;
  readonly epoch: number;
  readonly isReadOnly: boolean;
}

/** The run a call came from, as Main's own active-run record has it. */
export interface VerifiedRunCaller {
  readonly scope: StudioScope;
  readonly chatId: string;
  readonly runId: string;
  /** Whether the run is still at work; ask again right before changing anything. */
  readonly isActive: () => boolean;
}

export interface ZekeToolCaller extends VerifiedRunCaller {
  /** When the agent stops waiting and is told the outcome is unknown, in epoch milliseconds. */
  readonly deadlineAt: number;
}

export type ZekeToolCallHandler = (
  caller: ZekeToolCaller,
  tool: string,
  args: Readonly<Record<string, unknown>>,
) => Effect.Effect<ZekeToolResponse>;

/** What the person is asked about a call that main itself holds back, not the agent's harness. */
export interface MainQuestion {
  readonly approvalId: string;
  readonly title: string;
  readonly plainSummary: string;
  readonly technicalDetails: Readonly<Record<string, unknown>>;
}

/**
 * `ended` when the question closed without an answer, as when the run stopped. `let_go` when it was
 * approved for another reason than the person's yes to this very question.
 */
export type MainQuestionAnswer = StudioApprovalDecision | "let_go" | "ended";

export interface ConnectionCaller extends VerifiedRunCaller {
  /** The run was started to read only. */
  readonly isReadOnly: boolean;
  /**
   * Asks the person, as one more approval of this run, and waits for as long as it takes.
   * Interrupting it takes the question back; a yes that comes later does nothing.
   */
  readonly ask: (question: MainQuestion) => Effect.Effect<MainQuestionAnswer>;
  /** Ends a question as `ended`, at once. One that has its answer keeps it. */
  readonly takeBack: (approvalId: string) => void;
}

/** Answers for the person's connected apps (`connectionCalls.ts`). */
export interface ConnectionCallHandler {
  readonly catalog: (caller: ConnectionCaller) => Effect.Effect<ConnectionCatalog>;
  /** Interrupted when the agent stops waiting. `args` are as the agent wrote them. */
  readonly call: (
    caller: ConnectionCaller,
    tool: string,
    args: unknown,
  ) => Effect.Effect<ConnectionToolResponse>;
  readonly runEnded: (runId: string) => void;
  /** Why a question that closes without an answer could no longer be answered, to keep with it. */
  readonly whyClosed?: (
    scope: StudioScope,
    approval: StudioApproval,
  ) => Effect.Effect<string | null>;
}

export interface RunnerProcessHandle {
  readonly send: (message: unknown) => void;
  readonly onMessage: (handler: (message: unknown) => void) => () => void;
  readonly onExit: (handler: (code: number | null) => void) => () => void;
  readonly kill: () => void;
}

export type RunnerProcessFactory = () => RunnerProcessHandle;

export interface RunnerSupervisorState {
  readonly phase: RunnerSupervisorPhase;
  readonly epoch: number;
  readonly suspended: boolean;
  readonly activeRunCount: number;
  readonly trackedPgidCount: number;
}

export type SupervisedStudioEvent =
  | {
      readonly kind: "committed";
      readonly scope: StudioScope;
      readonly chatId: string;
      readonly runId: string;
      readonly detail?: CommittedRunEventDetail;
    }
  | {
      readonly kind: "run_dropped";
      readonly scope: StudioScope;
      readonly chatId: string;
      readonly runId: string;
    }
  | {
      readonly kind: "runner_error";
      readonly scope: StudioScope | null;
      readonly chatId: string | null;
      readonly runId: string | null;
      readonly code: string;
      readonly message: string;
    }
  | {
      readonly kind: "runner_crashed";
      readonly epoch: number;
      readonly interruptedRunIds: ReadonlyArray<string>;
    }
  | { readonly kind: "state_changed"; readonly state: RunnerSupervisorState };

export type StartRunPayload = Omit<
  Extract<MainToRunnerMessage, { readonly _tag: "StartRun" }>,
  "_tag"
>;

export interface RunnerSupervisorOptions {
  readonly spawnRunner: RunnerProcessFactory;
  readonly limits?: RunnerLimits;
  readonly baseBackoffMillis?: number;
  readonly maxBackoffMillis?: number;
  readonly circuitBreakerMaxCrashes?: number;
  readonly circuitBreakerWindowMillis?: number;
  readonly livenessTimeoutMillis?: number;
  readonly pgidKillGraceMillis?: number;
  readonly forgetStopTimeoutMillis?: number;
  readonly ackRetryBaseMillis?: number;
  readonly ackRetryMaxMillis?: number;
}

/** A vendor's sign-in page, and one that ends in a code to paste if there is one. */
export interface SignInPage {
  readonly url: string;
  readonly codeUrl: string | null;
}

export interface RunnerSupervisorService {
  readonly start: Effect.Effect<void>;
  readonly waitUntilReady: (timeoutMillis?: number) => Effect.Effect<boolean>;
  readonly state: () => RunnerSupervisorState;
  readonly activeRunCount: () => number;
  /** Process groups by the run, or the shared agent program (`sharedAgentServers.ts`), they serve. */
  readonly processGroups: () => ReadonlyMap<string, ReadonlyArray<number>>;
  readonly dispatchRun: (scope: StudioScope, payload: StartRunPayload) => Effect.Effect<boolean>;
  readonly cancelRun: (runId: string, reason: string) => Effect.Effect<void>;
  /**
   * Cancels a run on the runner process and drops it from `activeRuns` without
   * touching SQLite (used when a scope is being signed out or revoked and its
   * SQLite database is about to be closed).
   */
  readonly forgetRun: (runId: string, reason: string) => Effect.Effect<void>;
  readonly decideApproval: (
    scope: StudioScope,
    input: {
      readonly runId: string;
      readonly approvalId: string;
      readonly decision: StudioApprovalDecision;
      readonly decisionNote?: string | null;
      /** Of an approval of main's own question: nobody said yes to it, and its call hears that. */
      readonly isLetGo?: boolean;
    },
  ) => Effect.Effect<StudioApproval, StudioStoreError>;
  readonly probeCapabilities: (
    providers?: ReadonlyArray<StudioProvider>,
    timeoutMillis?: number,
  ) => Effect.Effect<ReadonlyArray<RunnerProviderCapability>>;
  /**
   * Asks the runner for a chat title in one tool-free turn that keeps no
   * provider session (`GenerateTitle`). Best effort: `null` on timeout, an
   * unsupported harness, a stopped runner, or any failure.
   */
  readonly generateTitle: (
    input: {
      readonly provider: StudioProvider;
      readonly model: string;
      readonly prompt: string;
    },
    timeoutMillis?: number,
  ) => Effect.Effect<string | null>;
  /** Runs one setup step the person clicked. Never fails: a stopped runner answers `failed`. */
  readonly runProviderSetup: (
    provider: StudioProvider,
    step: ProviderSetupStep,
    options?: {
      readonly onSignInPage?: (page: SignInPage) => void;
      readonly update?: CliUpdateOffer;
    },
  ) => Effect.Effect<ProviderSetupResult>;
  /** Passes a pasted code to the provider's running sign-in: why it can't be used, or `null`. */
  readonly submitSignInCode: (
    provider: StudioProvider,
    code: string,
  ) => Effect.Effect<string | null>;
  readonly cancelProviderSetup: (provider: StudioProvider) => Effect.Effect<void>;
  readonly retireSessions: (input: {
    readonly provider: StudioProvider;
    readonly configDir: string | null;
    readonly credentialGeneration: number;
  }) => Effect.Effect<void>;
  readonly setIsPausedByLimit?: (isPaused: IsPausedByLimit, limitToSave: LimitToSave) => void;
  readonly setSessionPolicyProvider?: (
    provider: ((provider: StudioProvider) => ProviderSessionBindingPolicy) | undefined,
  ) => void;
  readonly setDocumentOpHandler?: (
    handler:
      | ((args: {
          readonly scope: StudioScope;
          readonly chatId: string;
          readonly runId: string;
          readonly request: unknown;
          readonly isActive?: () => boolean;
        }) => Effect.Effect<StudioDocumentOpResponse>)
      | undefined,
  ) => void;
  /** Answers the Zeke tools a run calls; without it every call is refused. */
  readonly setZekeToolHandler?: (handler: ZekeToolCallHandler | undefined) => void;
  /** Answers for connected apps; without it a run has none, and every call is refused. */
  readonly setConnectionHandler?: (handler: ConnectionCallHandler | undefined) => void;
  /** Has every agent at work for this account ask for its apps' tools again. */
  readonly tellConnectionCatalogChanged?: (accountId: string) => void;
  /** Tells the runner's local MCP servers something: `false` when no runner is there to hear it. */
  readonly sendToLocalServers?: (command: LocalServerCommand) => boolean;
  /**
   * Hears what local MCP servers do, and `runner_gone` when the runner ended and all of them with
   * it. Only `main/connections/local` uses this.
   */
  readonly setLocalServerHandler?: (
    handler: ((event: LocalServerEvent | { readonly _tag: "runner_gone" }) => void) | undefined,
  ) => void;
  readonly onSuspend: Effect.Effect<void>;
  readonly onResume: Effect.Effect<void>;
  readonly resetCircuitBreaker: Effect.Effect<void>;
  readonly shutdown: (graceMillis?: number) => Effect.Effect<void>;
  readonly subscribe: (listener: (event: SupervisedStudioEvent) => void) => () => void;
}

/** Calls from runs that Main is still answering, bounded per run and in all. */
export interface InFlightRunCallTracker {
  readonly tryTrack: (runId: string, work: () => Promise<void>) => boolean;
  readonly drainRun: (runId: string) => Promise<void>;
  readonly drainAll: () => Promise<void>;
}

export const makeInFlightRunCallTracker = (
  maxPerRun = 8,
  maxGlobal = 16,
): InFlightRunCallTracker => {
  const byRun = new Map<string, Set<Promise<void>>>();
  let total = 0;
  return {
    tryTrack: (runId, work) => {
      const runSet = byRun.get(runId) ?? new Set<Promise<void>>();
      if (runSet.size >= maxPerRun || total >= maxGlobal) {
        return false;
      }
      byRun.set(runId, runSet);
      total += 1;
      const task = work().finally(() => {
        total = Math.max(0, total - 1);
        runSet.delete(task);
        if (runSet.size === 0 && byRun.get(runId) === runSet) {
          byRun.delete(runId);
        }
      });
      runSet.add(task);
      return true;
    },
    drainRun: async (runId) => {
      while (true) {
        const pending = byRun.get(runId);
        if (pending === undefined || pending.size === 0) return;
        await Promise.allSettled(Array.from(pending));
      }
    },
    drainAll: async () => {
      while (byRun.size > 0) {
        const batch = Array.from(byRun.values()).flatMap((s) => Array.from(s));
        if (batch.length === 0) break;
        await Promise.allSettled(batch);
      }
    },
  };
};

/** How long Main waits for a generated title before keeping the first message's. */
export const studioTitleProbeTimeoutMillis = 20_000;
