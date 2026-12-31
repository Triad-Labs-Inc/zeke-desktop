import type {
  CliUpdateOffer,
  ConnectionCatalog,
  ConnectionToolResponse,
  ProviderSetupResult,
  RunProviderLimit,
  ProviderSetupStep,
  RunnerModelInfo,
  RunnerModelOptionDescriptor,
  RunnerProviderCapability,
  RunTarget,
  StudioActivityItem,
  StudioApprovalDecision,
  StudioApprovalKind,
  StudioAttachmentRef,
  StudioDocumentCreateRequest,
  StudioDocumentCreateResult,
  StudioDocumentExportRequest,
  StudioDocumentExportResult,
  StudioDocumentHistoryListRequest,
  StudioDocumentHistoryListResult,
  StudioDocumentHistoryRestoreRequest,
  StudioDocumentHistoryRestoreResult,
  StudioDocumentOpResponse,
  StudioDocumentOpResult,
  StudioDocumentPatchRequest,
  StudioDocumentPatchResult,
  StudioDocumentReadRequest,
  StudioDocumentReadResult,
  StudioDocumentToolSchema,
  StudioPermissionMode,
  StudioPlan,
  StudioProvider,
  StudioReasoningEffort,
  ZekeToolDefinition,
  ZekeToolResponse,
} from "@zeke/shared";
import {
  clampPermissionModeToSupported,
  defaultProviderInstanceId,
  runnerModelOptionLimits,
  studioProviderPermissionModes,
  type StudioTerminalRunStatus,
} from "@zeke/shared/studioState";
import type { ProcessHostService } from "./ProcessHost.ts";

/**
 * Self-describing execution backend, provider harness, and registry contracts
 * inside `runner.js`.
 *
 * Every adapter owns its `HarnessAdapterDescriptor`, capability discovery,
 * session retirement, and run execution so the runner runtime, supervisor, and
 * event committer never switch on provider names.
 */

export interface HarnessAdapterDescriptor {
  readonly provider: StudioProvider;
  /**
   * Harness family that drives `provider` (`claude-code`, `codex`,
   * `antigravity`, `fake`). Omitted means the provider id itself.
   */
  readonly driverKind?: string;
  /**
   * Instance id stamped on probed capabilities and used by run targets.
   * Omitted means `defaultProviderInstanceId(provider)`.
   */
  readonly defaultProviderInstanceId?: string;
  readonly displayName: string;
  readonly supportsResume: boolean;
  readonly supportsReasoningEffort: boolean;
  readonly canEnforceNewFileOnly: boolean;
  readonly supportsAllowOnce: boolean;
  readonly supportsModelDiscovery: boolean;
  readonly installHint: string | null;
  readonly authHint: string | null;
  /**
   * Permission modes this harness enforces. Omitted means the provider's entry
   * in `studioProviderPermissionModes`.
   */
  readonly supportedPermissionModes?: ReadonlyArray<StudioPermissionMode>;
}

export const descriptorDriverKind = (descriptor: HarnessAdapterDescriptor): string =>
  descriptor.driverKind ?? descriptor.provider;

export const descriptorProviderInstanceId = (descriptor: HarnessAdapterDescriptor): string =>
  descriptor.defaultProviderInstanceId ?? defaultProviderInstanceId(descriptor.provider);

const effortLabels: Readonly<Record<StudioReasoningEffort, string>> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  max: "Max",
};

/**
 * Describes a model's reasoning effort as a generic option descriptor, keeping
 * `supportsEffort` / `supportedEfforts` for older readers. A model that
 * already declares options, or has no effort, is returned unchanged.
 */
export const withEffortOptionDescriptor = (info: RunnerModelInfo): RunnerModelInfo => {
  if (info.options !== undefined) {
    return info;
  }
  const efforts = info.supportsEffort === false ? [] : (info.supportedEfforts ?? []);
  if (efforts.length === 0) {
    return info;
  }
  const descriptor: RunnerModelOptionDescriptor = {
    id: "reasoningEffort",
    label: "Reasoning effort",
    values: efforts
      .slice(0, runnerModelOptionLimits.maxValuesPerOption)
      .map((effort) => ({ id: effort, label: effortLabels[effort] })),
    default: efforts.includes("medium") ? "medium" : (efforts[0] ?? null),
  };
  return { ...info, options: [descriptor] };
};

export const descriptorPermissionModes = (
  descriptor: HarnessAdapterDescriptor,
): ReadonlyArray<StudioPermissionMode> =>
  descriptor.supportedPermissionModes ?? studioProviderPermissionModes[descriptor.provider];

/**
 * Narrows a run's permission mode to one the adapter can enforce, so a mode the
 * harness lacks (such as `auto` on Pi) never reaches it unchanged.
 */
export const clampRunTargetToDescriptor = (
  target: RunTarget,
  descriptor: HarnessAdapterDescriptor,
): RunTarget => {
  const mode = clampPermissionModeToSupported(
    target.options.permissionMode,
    descriptorPermissionModes(descriptor),
  );
  return mode === target.options.permissionMode
    ? target
    : { ...target, options: { ...target.options, permissionMode: mode } };
};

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

/**
 * Provider-agnostic document operations bridge supplied identically to every
 * harness adapter (`claude-code`, `codex`, `antigravity`, `fake`). Every call
 * crosses the epoch-fenced runner <-> Main protocol so Main binds the active
 * run's verified `StudioScope` and `chatId`.
 */
export interface AdapterDocumentOpsBridge {
  readonly create: (
    request: StudioDocumentCreateRequest,
  ) => Promise<StudioDocumentOpResult<StudioDocumentCreateResult>>;
  readonly read: (
    request: StudioDocumentReadRequest,
  ) => Promise<StudioDocumentOpResult<StudioDocumentReadResult>>;
  readonly patch: (
    request: StudioDocumentPatchRequest,
  ) => Promise<StudioDocumentOpResult<StudioDocumentPatchResult>>;
  readonly export: (
    request: StudioDocumentExportRequest,
  ) => Promise<StudioDocumentOpResult<StudioDocumentExportResult>>;
  /** A file's silent checkpoints, newest first (`document_history_list`). */
  readonly historyList: (
    request: StudioDocumentHistoryListRequest,
  ) => Promise<StudioDocumentOpResult<StudioDocumentHistoryListResult>>;
  /** Brings a file back to one checkpoint, saving its current state first (`document_history_restore`). */
  readonly historyRestore: (
    request: StudioDocumentHistoryRestoreRequest,
  ) => Promise<StudioDocumentOpResult<StudioDocumentHistoryRestoreResult>>;
  readonly execute: (request: Record<string, unknown>) => Promise<StudioDocumentOpResponse>;
}

/**
 * Zeke's own tools for any harness. A call crosses to Main like a document
 * operation, and Main answers it for the run it came from.
 */
export interface AdapterZekeToolsBridge {
  readonly definitions: ReadonlyArray<ZekeToolDefinition>;
  readonly execute: (tool: string, args: Record<string, unknown>) => Promise<ZekeToolResponse>;
}

/**
 * The tools of the person's connected apps, which an adapter offers through a gateway of
 * their own (`connections/connectionGateway.ts`), never beside Zeke's. Main has every
 * rule and asks the person itself, so a call may take as long as they do.
 */
export interface AdapterConnectionToolsBridge {
  /** What this run may see now; empty when it may use no app. Never rejects. */
  readonly catalog: () => Promise<ConnectionCatalog>;
  /** Hears that `catalog` may answer something else. Ends with what it returns, or the run. */
  readonly onChanged: (listener: () => void) => () => void;
  /**
   * Aborting `signal` says that the agent waits no longer. Rejects then, and when the run
   * ends first.
   */
  readonly call: (
    tool: string,
    args: unknown,
    signal: AbortSignal,
  ) => Promise<ConnectionToolResponse>;
}

/** A tool call as the harness reports it, by the harness's own name for the tool. */
export interface AdapterToolCall {
  readonly name: string;
  readonly input?: unknown;
  /** What the run registered Studio's own server as, where that is not its usual name. */
  readonly serverName?: string;
}

export interface AdapterRunEmitter {
  /** The run is being set up: its process, sign-in and session may still fail. */
  readonly emitStarted: () => void;
  /**
   * Call it right before the prompt leaves for the agent. A run that ends
   * without it is taken as never read, and messages it carried are sent again.
   */
  readonly emitPromptHandedOver: () => void;
  readonly emitTextDelta: (delta: string) => void;
  /** `call` is the tool call a step stands for, so a call to one of Zeke's own tools reads plainly. */
  readonly emitActivity: (item: StudioActivityItem, call?: AdapterToolCall) => void;
  readonly emitPlan: (plan: StudioPlan) => void;
  readonly requestApproval: (request: AdapterApprovalRequest) => Promise<AdapterApprovalOutcome>;
  readonly emitApprovalSettled: (approvalId: string) => void;
  readonly emitProviderSessionBound: (info: {
    readonly providerSessionId: string;
    readonly nativeSessionRef: string;
    readonly configDir: string | null;
    readonly accountFingerprint?: string | null;
    readonly credentialGeneration: number;
  }) => void;
  readonly emitTerminal: (info: {
    readonly status: StudioTerminalRunStatus;
    readonly errorCode?: string | null;
    readonly errorMessage?: string | null;
    /** Set when the run failed because its account hit a limit that ends by itself. */
    readonly limit?: RunProviderLimit | null;
  }) => void;
}

export interface AdapterRunInput {
  readonly runId: string;
  readonly chatId: string;
  readonly prompt: string;
  /**
   * Full conversation-handoff prompt delivered instead of `prompt` if a same-provider
   * native session resume fails and the adapter falls back to starting a fresh session.
   */
  readonly fallbackPrompt?: string | null;
  readonly workDir: string;
  /**
   * Folders outside `workDir` this run may also write: a linked worktree's
   * Git common dir, verified by Main, so Git commands work in the worktree, and in
   * `full_access` the project's other codebases.
   */
  readonly extraWritableRoots?: ReadonlyArray<string>;
  /**
   * Folders this run may read but not directly edit (a worktree thread's main checkout,
   * and below `full_access` a project's other attached codebases). Enforced whenever the
   * harness asks Studio or triggers Claude's read-only hook; shell commands, Codex Auto's
   * own reviewer, and `agy`'s unprompted file edits decide without asking Studio.
   */
  readonly readOnlyRoots?: ReadonlyArray<string>;
  /**
   * Zeke's own app data, which this run may not open in any mode. `privateFolders.ts` says how
   * far each harness lets Studio hold it to that.
   */
  readonly privateRoots?: ReadonlyArray<string>;
  /**
   * The run may change nothing. The runner denies every approval it asks for, so an
   * adapter only has to see that its harness asks before anything that isn't a read.
   */
  readonly readOnly?: boolean;
  /**
   * An agent on another harness, or in another repository, started this thread, and it may
   * only do unasked what that one may. So nothing loads that the folder OR the person set up
   * for this harness and that acts unasked, be it only by starting: rules, hooks, plugins,
   * extensions, tools, MCP servers, programs to notify. Sign-ins, models and providers stay. The same goes for `readOnly`.
   */
  readonly withoutOwnSetup?: boolean;
  readonly inputsDir: string | null;
  readonly attachments: ReadonlyArray<StudioAttachmentRef>;
  readonly target: RunTarget;
  readonly providerSessionId: string | null;
  readonly nativeSessionRef: string | null;
  readonly sessionCredentialGeneration?: number | null;
  readonly expectedAccountFingerprint?: string | null;
  readonly resumeGeneration: number;
  readonly processHost: ProcessHostService;
  readonly emitter: AdapterRunEmitter;
  readonly documentOps?: AdapterDocumentOpsBridge;
  readonly documentToolSchemas?: ReadonlyArray<StudioDocumentToolSchema>;
  readonly zekeTools?: AdapterZekeToolsBridge;
  /** Missing for a run that may only read. */
  readonly connectionTools?: AdapterConnectionToolsBridge;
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

/** The browser side of a CLI's sign-in, which Main and the window stand in for. */
export interface SignInBrowser {
  /** Opens the vendor's page. `codeUrl` is one that ends in a code to paste, if there is one. */
  readonly openPage: (page: { readonly url: string; readonly codeUrl?: string }) => void;
  /** Hears a pasted code; answers why it can't be used, or `null` once the CLI has it. */
  readonly onCode: (handler: (code: string) => Promise<string | null>) => void;
}

export interface HarnessAdapter extends ExecutionBackend {
  readonly descriptor: HarnessAdapterDescriptor;
  readonly provider: StudioProvider;
  readonly probeCapability: () => Promise<RunnerProviderCapability>;
  readonly retireSessions: (filter: {
    readonly configDir: string | null;
    readonly credentialGeneration: number;
  }) => Promise<void>;
  /** Synchronously tears down adapter-owned resources (e.g., probes & pooled daemons) on shutdown. */
  readonly dispose?: (graceMillis?: number) => void;
  /**
   * Answers `prompt` in one turn with no tools, no MCP servers, no file or
   * command access, and no saved session, for a chat title. Optional: a
   * harness without it leaves titles as Phase 1 made them. Resolves `null`
   * on any failure; never throws for a provider error.
   */
  readonly generateTitle?: (input: AdapterTitleInput) => Promise<string | null>;
  /**
   * Installs, signs in to or signs out of the CLI after a click. Optional: others copy a
   * command instead. A `sign_in` uses `browser` when the CLI leaves the page to its client;
   * an `update` is for the install in `update` only.
   */
  readonly runSetupStep?: (
    step: ProviderSetupStep,
    abortSignal: AbortSignal,
    browser: SignInBrowser,
    update?: CliUpdateOffer,
  ) => Promise<ProviderSetupResult>;
}

export interface AdapterTitleInput {
  readonly model: string;
  readonly prompt: string;
  readonly abortSignal: AbortSignal;
}

export interface HarnessRegistryService {
  readonly register: (adapter: HarnessAdapter) => void;
  readonly get: (provider: StudioProvider) => HarnessAdapter | undefined;
  readonly list: () => ReadonlyArray<HarnessAdapter>;
  readonly descriptors: () => ReadonlyArray<HarnessAdapterDescriptor>;
  /** Runs capability discovery in parallel across registered (or filtered) adapters. */
  readonly probeAll: (
    providers?: ReadonlyArray<StudioProvider>,
  ) => Promise<ReadonlyArray<RunnerProviderCapability>>;
  /** Synchronously disposes all registered adapters on runner teardown. */
  readonly disposeAll: (graceMillis?: number) => void;
}

export const makeHarnessRegistry = (
  initial: ReadonlyArray<HarnessAdapter> = [],
): HarnessRegistryService => {
  const adapters = new Map<StudioProvider, HarnessAdapter>();

  const register = (adapter: HarnessAdapter) => {
    if (adapter.descriptor.provider !== adapter.provider) {
      throw new Error(
        `Adapter descriptor provider "${adapter.descriptor.provider}" does not match adapter provider "${adapter.provider}".`,
      );
    }
    adapters.set(adapter.provider, adapter);
  };

  for (const adapter of initial) {
    register(adapter);
  }

  return {
    register,
    get: (provider) => adapters.get(provider),
    list: () => Array.from(adapters.values()),
    descriptors: () => Array.from(adapters.values(), (adapter) => adapter.descriptor),
    probeAll: async (providers) => {
      const selected = Array.from(adapters.values()).filter(
        (adapter) => providers === undefined || providers.includes(adapter.provider),
      );
      const results = await Promise.allSettled(
        selected.map((adapter) => adapter.probeCapability()),
      );
      const capabilities: Array<RunnerProviderCapability> = [];
      results.forEach((result, index) => {
        const adapter = selected[index];
        if (result.status === "fulfilled" && adapter !== undefined) {
          const modelInfos = result.value.modelInfos;
          capabilities.push({
            ...result.value,
            driverKind: descriptorDriverKind(adapter.descriptor),
            providerInstanceId: descriptorProviderInstanceId(adapter.descriptor),
            ...(modelInfos !== undefined
              ? { modelInfos: modelInfos.map(withEffortOptionDescriptor) }
              : {}),
            supportedPermissionModes: descriptorPermissionModes(adapter.descriptor),
          });
        }
      });
      return capabilities;
    },
    disposeAll: (graceMillis) => {
      for (const adapter of adapters.values()) {
        try {
          adapter.dispose?.(graceMillis);
        } catch {
          // Best-effort adapter cleanup during runner teardown.
        }
      }
    },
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
