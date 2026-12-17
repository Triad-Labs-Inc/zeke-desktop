import {
  defaultRunnerLimits,
  type MainToRunnerMessage,
  type RunnerLimits,
  type RunnerProviderCapability,
  type RunnerSupervisorPhase,
  type StudioApproval,
  type StudioApprovalDecision,
  type StudioProvider,
  type StudioScope,
} from "@zeke/shared";
import type { Effect } from "effect";
import type {
  CommittedRunEventDetail,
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

export interface RunnerSupervisorService {
  readonly start: Effect.Effect<void>;
  readonly waitUntilReady: (timeoutMillis?: number) => Effect.Effect<boolean>;
  readonly state: () => RunnerSupervisorState;
  readonly activeRunCount: () => number;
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
    },
  ) => Effect.Effect<StudioApproval, StudioStoreError>;
  readonly probeCapabilities: (
    providers?: ReadonlyArray<StudioProvider>,
    timeoutMillis?: number,
  ) => Effect.Effect<ReadonlyArray<RunnerProviderCapability>>;
  readonly retireSessions: (input: {
    readonly provider: StudioProvider;
    readonly configDir: string | null;
    readonly credentialGeneration: number;
  }) => Effect.Effect<void>;
  readonly setSessionPolicyProvider?: (
    provider: ((provider: StudioProvider) => ProviderSessionBindingPolicy) | undefined,
  ) => void;
  readonly onSuspend: Effect.Effect<void>;
  readonly onResume: Effect.Effect<void>;
  readonly resetCircuitBreaker: Effect.Effect<void>;
  readonly shutdown: (graceMillis?: number) => Effect.Effect<void>;
  readonly subscribe: (listener: (event: SupervisedStudioEvent) => void) => () => void;
}
