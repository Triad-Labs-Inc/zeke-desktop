import type {
  RunnerProviderCapability,
  RunTarget,
  StudioActivityItem,
  StudioApprovalDecision,
  StudioApprovalKind,
  StudioAttachmentRef,
  StudioPlan,
  StudioProvider,
} from "@zeke/shared";
import type { StudioTerminalRunStatus } from "@zeke/shared/studioState";
import type { ProcessHostService } from "./ProcessHost.ts";

/**
 * Execution backend and provider harness contracts inside `runner.js`.
 *
 * Defines `ExecutionBackend`, `HarnessAdapter`, `HarnessRegistry`, and
 * `ProviderSessions` so provider adapters and `FakeAdapter` share one
 * supervision, approval, and streaming contract.
 */

export interface AdapterApprovalRequest {
  readonly approvalId: string;
  readonly kind: StudioApprovalKind;
  readonly title: string;
  readonly plainSummary: string;
  readonly technicalDetails?: Readonly<Record<string, unknown>> | null;
  readonly targetPath?: string | null;
}

export interface AdapterApprovalOutcome {
  readonly decision: StudioApprovalDecision;
  readonly decisionNote: string | null;
}

export interface AdapterRunEmitter {
  readonly emitStarted: () => void;
  readonly emitTextDelta: (delta: string) => void;
  readonly emitActivity: (item: StudioActivityItem) => void;
  readonly emitPlan: (plan: StudioPlan) => void;
  readonly requestApproval: (request: AdapterApprovalRequest) => Promise<AdapterApprovalOutcome>;
  readonly emitApprovalSettled: (approvalId: string) => void;
  readonly emitProviderSessionBound: (info: {
    readonly providerSessionId: string;
    readonly nativeSessionRef: string;
    readonly configDir: string | null;
    readonly credentialGeneration: number;
  }) => void;
  readonly emitTerminal: (info: {
    readonly status: StudioTerminalRunStatus;
    readonly errorCode?: string | null;
    readonly errorMessage?: string | null;
  }) => void;
}

export interface AdapterRunInput {
  readonly runId: string;
  readonly chatId: string;
  readonly prompt: string;
  /**
   * Full conversation-handoff prompt delivered instead of `prompt` if a same-provider
   * native session resume (`--resume`, `thread/resume`, `session/resume`/`session/load`)
   * fails and the adapter falls back to starting a fresh native session.
   */
  readonly fallbackPrompt?: string | null;
  readonly workDir: string;
  readonly inputsDir: string | null;
  readonly attachments: ReadonlyArray<StudioAttachmentRef>;
  readonly target: RunTarget;
  readonly providerSessionId: string | null;
  readonly nativeSessionRef: string | null;
  readonly resumeGeneration: number;
  readonly processHost: ProcessHostService;
  readonly emitter: AdapterRunEmitter;
  readonly abortSignal: AbortSignal;
}

export interface AdapterRunHandle {
  /** Native interrupt hook invoked before OS process-group escalation. */
  readonly cancel: (reason: string) => Promise<void>;
  /** Resolves once the run finishes (completed, failed, cancelled, or interrupted). */
  readonly done: Promise<void>;
}

/** Provider-agnostic execution backend (`local_cli` in M1, `fake` in tests). */
export interface ExecutionBackend {
  readonly kind: "local_cli" | "fake";
  readonly startRun: (input: AdapterRunInput) => Promise<AdapterRunHandle>;
}

export interface HarnessAdapter extends ExecutionBackend {
  readonly provider: StudioProvider;
  readonly probeCapability: () => Promise<RunnerProviderCapability>;
  readonly retireSessions: (filter: {
    readonly configDir: string | null;
    readonly credentialGeneration: number;
  }) => Promise<void>;
}

export interface HarnessRegistryService {
  readonly register: (adapter: HarnessAdapter) => void;
  readonly get: (provider: StudioProvider) => HarnessAdapter | undefined;
  readonly list: () => ReadonlyArray<HarnessAdapter>;
}

export const makeHarnessRegistry = (
  initial: ReadonlyArray<HarnessAdapter> = [],
): HarnessRegistryService => {
  const adapters = new Map<StudioProvider, HarnessAdapter>();
  for (const adapter of initial) {
    adapters.set(adapter.provider, adapter);
  }
  return {
    register: (adapter) => {
      adapters.set(adapter.provider, adapter);
    },
    get: (provider) => adapters.get(provider),
    list: () => Array.from(adapters.values()),
  };
};

export interface RunnerTrackedSession {
  readonly providerSessionId: string;
  readonly chatId: string;
  readonly provider: StudioProvider;
  readonly providerInstanceId: string;
  readonly nativeSessionRef: string;
  readonly configDir: string | null;
  readonly credentialGeneration: number;
  readonly state: "idle" | "warm" | "busy" | "retired";
}

export interface ProviderSessionsService {
  readonly bind: (session: RunnerTrackedSession) => void;
  readonly get: (providerSessionId: string) => RunnerTrackedSession | undefined;
  readonly setState: (providerSessionId: string, state: RunnerTrackedSession["state"]) => void;
  /**
   * Retires matching sessions whose `credentialGeneration < filter.credentialGeneration`.
   * Matches `StudioStore.retireProviderSessions`: `configDir === null` scopes to
   * default-profile sessions (`session.configDir === null`), while `undefined`
   * matches all config directories for the provider.
   */
  readonly retire: (filter: {
    readonly provider: StudioProvider;
    readonly configDir?: string | null;
    readonly credentialGeneration: number;
  }) => ReadonlyArray<string>;
}

export const makeProviderSessions = (): ProviderSessionsService => {
  const sessions = new Map<string, RunnerTrackedSession>();
  return {
    bind: (session) => {
      sessions.set(session.providerSessionId, session);
    },
    get: (providerSessionId) => sessions.get(providerSessionId),
    setState: (providerSessionId, state) => {
      const existing = sessions.get(providerSessionId);
      if (existing !== undefined && existing.state !== "retired") {
        sessions.set(providerSessionId, { ...existing, state });
      }
    },
    retire: (filter) => {
      const retired: Array<string> = [];
      for (const [id, session] of sessions) {
        if (session.provider !== filter.provider || session.state === "retired") {
          continue;
        }
        if (filter.configDir !== undefined && session.configDir !== filter.configDir) {
          continue;
        }
        if (session.credentialGeneration < filter.credentialGeneration) {
          sessions.set(id, { ...session, state: "retired" });
          retired.push(id);
        }
      }
      return retired;
    },
  };
};
