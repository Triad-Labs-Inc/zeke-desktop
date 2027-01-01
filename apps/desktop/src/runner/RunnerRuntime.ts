import {
  ApprovalRequestedEvent,
  type ConnectionCatalog,
  connectionLimits,
  type ConnectionToolResponse,
  MainToRunnerEnvelope,
  type RunnerToMainMessage,
  type StudioDocumentOpResponse,
  type StudioProvider,
  studioDocumentToolSchemas,
  studioMaxDocumentBytes,
  type ZekeToolResponse,
  zekeMaxToolArgumentsBytes,
  zekeToolDefinitions,
  zekeToolTimeoutMillis,
} from "@zeke/shared";
import { sanitizeGeneratedTitle } from "@zeke/shared/studioTitles";
import { Effect, Option, Schema } from "effect";
import { randomUUID } from "node:crypto";
import {
  type AdapterApprovalOutcome,
  type AdapterConnectionToolsBridge,
  type AdapterDocumentOpsBridge,
  type AdapterRunEmitter,
  type AdapterZekeToolsBridge,
  clampRunTargetToDescriptor,
  type HarnessAdapter,
  type HarnessRegistryService,
  type ProviderSessionsService,
  type SignInBrowser,
} from "./HarnessAdapter.ts";
import { makeLocalServerHost } from "./connections/local/localServerHost.ts";
import { makeProcessHost, type ProcessHostService } from "./ProcessHost.ts";
import { readOnlyDenial, readOnlyDocumentTools, readOnlyTarget } from "./readOnlyRun.ts";
import { makeRunnerOutboundQueue, type RunnerOutboundQueue } from "./runnerQueue.ts";
import { makeZekeToolActivities } from "./zekeToolActivity.ts";
import { createTextCoalescer, type TextCoalescer } from "./textCoalescer.ts";

/** A title turn the harness has not finished by now is abandoned; Main keeps Phase 1's title. */
const runnerTitleTimeoutMillis = 18_000;

/**
 * Core bidirectional runner process runtime (`runner.js`).
 *
 * Invariants:
 * - Handshake: emits `Hello(pid)` -> receives `Initialize(epoch, limits)` -> emits `Ready`.
 * - Dispatches runs and probes purely through `HarnessRegistry` (zero provider switches).
 * - Coalesces `TextDelta` chunks (`32 ms` / `16 KiB`) and flushes synchronously
 *   before every ordering boundary (`ApprovalRequested`, `ActivityEvent`, `PlanUpdated`, `RunTerminal`).
 * - Mediates approvals with strict deduplication per `(runId, approvalId)`.
 * - Enforces epoch fencing on all incoming commands while still answering early
 *   `Shutdown` before `Initialize` and reaping tracked child PGIDs on port close.
 */

export interface RunnerPort {
  readonly send: (message: unknown) => void;
  readonly onMessage: (handler: (message: unknown) => void) => () => void;
  readonly onClose: (handler: () => void) => () => void;
}

export interface RunnerRuntimeOptions {
  readonly port: RunnerPort;
  readonly registry: HarnessRegistryService;
  readonly sessions: ProviderSessionsService;
  readonly coalesceMillis?: number;
  readonly coalesceMaxBytes?: number;
  readonly childAckTimeoutMillis?: number;
  readonly cancelTerminateGraceMillis?: number;
  readonly cancelSettleTimeoutMillis?: number;
  /** How long a run waits for Main to answer a document operation or tool call. */
  readonly mainCallTimeoutMillis?: number;
  readonly maxQueuedBytesPerRun?: number;
  readonly maxQueuedBytesGlobal?: number;
  readonly onPortClosed?: () => void;
}

export interface RunnerRuntimeHandle {
  readonly processHost: ProcessHostService;
  readonly stop: () => Promise<void>;
}

type StartRunEnvelopePayload = Extract<
  MainToRunnerEnvelope["payload"],
  { readonly _tag: "StartRun" }
>;

const decodeMainEnvelope = Schema.decodeUnknownSync(MainToRunnerEnvelope);

const nowIso = () => new Date().toISOString();

const childAckKey = (runId: string, pgid: number) => `${runId}:${pgid}`;

const defaultCancelSettleTimeoutMillis = 500;

const waitForPromiseOrTimeout = (promise: Promise<void>, timeoutMillis: number): Promise<void> =>
  new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, Math.max(0, timeoutMillis));
    void promise.then(done, done);
  });

/** Calls to Main a run still waits on, by request ID. */
type PendingMainCalls<Response> = Map<
  string,
  {
    readonly resolve: (response: Response) => void;
    readonly reject: (reason: Error) => void;
    /** Missing while it waits for as long as it takes. */
    readonly timer: ReturnType<typeof setTimeout> | undefined;
  }
>;

interface ActiveRunEntry {
  readonly runId: string;
  readonly abortController: AbortController;
  readonly pendingApprovals: Map<
    string,
    {
      readonly resolve: (outcome: AdapterApprovalOutcome) => void;
      readonly reject: (reason: Error) => void;
    }
  >;
  readonly pendingDocumentOps: PendingMainCalls<StudioDocumentOpResponse>;
  readonly pendingZekeTools: PendingMainCalls<ZekeToolResponse>;
  readonly pendingConnectionCatalogs: PendingMainCalls<ConnectionCatalog>;
  readonly pendingConnectionTools: PendingMainCalls<ConnectionToolResponse>;
  readonly connectionListeners: Set<() => void>;
  readonly emittedApprovalIds: Set<string>;
  readonly emitTerminalOnce: AdapterRunEmitter["emitTerminal"];
  readonly settledPromise: Promise<void>;
  boundSessionId: string | undefined;
  abortedByShutdown: boolean;
  promptHandedOver: boolean;
  terminalReserved: boolean;
  terminalEmitted: boolean;
}

const rejectPendingMainCalls = <Response>(pending: PendingMainCalls<Response>, reason: string) => {
  for (const call of pending.values()) {
    clearTimeout(call.timer);
    call.reject(new Error(reason));
  }
  pending.clear();
};

const settlePendingMainCall = <Response>(
  pending: PendingMainCalls<Response> | undefined,
  requestId: string,
  response: Response,
) => {
  const call = pending?.get(requestId);
  if (call !== undefined) {
    clearTimeout(call.timer);
    pending?.delete(requestId);
    call.resolve(response);
  }
};

const rejectPendingWork = (entry: ActiveRunEntry, reason: string) => {
  for (const pending of entry.pendingApprovals.values()) {
    pending.reject(new Error(reason));
  }
  entry.pendingApprovals.clear();
  rejectPendingMainCalls(entry.pendingDocumentOps, reason);
  rejectPendingMainCalls(entry.pendingZekeTools, reason);
  rejectPendingMainCalls(entry.pendingConnectionCatalogs, reason);
  rejectPendingMainCalls(entry.pendingConnectionTools, reason);
  entry.connectionListeners.clear();
};

const mainCallLimits = { perRun: 8, global: 16 };
/** More, as each may wait for the person, and one thread's must not hold up another's. */
const connectionCallLimits = { perRun: 32, global: 512 };
const noConnectionTools: ConnectionCatalog = { tools: [], notice: null };
const studioMaxDocumentOpWireBytes = studioMaxDocumentBytes + 64 * 1024;

const unexpectedDocOpResponse = (operation: string) => ({
  ok: false as const,
  error: "storage_error" as const,
  message: `Unexpected document operation response "${operation}".`,
});

const startAdapterRun = (args: {
  readonly command: StartRunEnvelopePayload;
  readonly adapter: HarnessAdapter;
  readonly activeRuns: Map<string, ActiveRunEntry>;
  readonly coalescer: TextCoalescer;
  readonly queue: RunnerOutboundQueue;
  readonly sessions: ProviderSessionsService;
  readonly processHost: ProcessHostService;
  readonly cancelTerminateGraceMillis: number | undefined;
  readonly mainCallTimeoutMillis: number;
  readonly isClosed: () => boolean;
}) => {
  const {
    command,
    adapter,
    activeRuns,
    coalescer,
    queue,
    sessions,
    processHost,
    cancelTerminateGraceMillis,
    mainCallTimeoutMillis,
    isClosed,
  } = args;
  const abortController = new AbortController();
  let resolveSettled: (() => void) | undefined;
  const settledPromise = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });

  const zekeToolActivities = makeZekeToolActivities(command.chatId);
  /** Of the text so far, as Main counts it (`contentOffset`). */
  let textLength = 0;

  const emitTerminalInternal = (
    info: Parameters<AdapterRunEmitter["emitTerminal"]>[0],
    allowReserved = false,
  ) => {
    if (runEntry.terminalEmitted || (!allowReserved && runEntry.terminalReserved)) {
      return;
    }
    runEntry.terminalReserved = false;
    runEntry.terminalEmitted = true;
    coalescer.flush(command.runId);
    rejectPendingWork(runEntry, `run_${info.status}`);
    if (runEntry.boundSessionId !== undefined) {
      sessions.setState(runEntry.boundSessionId, "idle");
    }
    activeRuns.delete(command.runId);
    processHost.unregisterNativeInterrupt(command.runId);
    processHost.forgetRun(command.runId);
    resolveSettled?.();
    // Runs aborted by app shutdown are deterministically finalized by Main as
    // `interrupted (app_shutdown)` rather than racing a synthetic `cancelled`.
    if (runEntry.abortedByShutdown && info.status !== "completed") {
      return;
    }
    for (const item of zekeToolActivities.unreported()) {
      queue.emit({ _tag: "ActivityEvent", runId: command.runId, item });
    }
    queue.emit({
      _tag: "RunTerminal",
      runId: command.runId,
      status: info.status,
      errorCode: info.errorCode ?? null,
      errorMessage: info.errorMessage ?? null,
      finishedAt: nowIso(),
      ...(runEntry.promptHandedOver || info.status === "completed"
        ? {}
        : { neverReachedAgent: true }),
      ...(info.status === "failed" && info.limit ? { limit: info.limit } : {}),
    });
  };

  const emitTerminalOnce: AdapterRunEmitter["emitTerminal"] = (info) => {
    emitTerminalInternal(info, false);
  };

  const runEntry: ActiveRunEntry = {
    runId: command.runId,
    abortController,
    pendingApprovals: new Map(),
    pendingDocumentOps: new Map(),
    pendingZekeTools: new Map(),
    pendingConnectionCatalogs: new Map(),
    pendingConnectionTools: new Map(),
    connectionListeners: new Set(),
    emittedApprovalIds: new Set(),
    emitTerminalOnce,
    settledPromise,
    boundSessionId: command.providerSessionId ?? undefined,
    abortedByShutdown: false,
    promptHandedOver: false,
    terminalReserved: false,
    terminalEmitted: false,
  };
  activeRuns.set(command.runId, runEntry);

  /** Asks Main one thing for this run, within the limits, and waits for its answer. */
  const callMain = <Response>(call: {
    /** What this is, for the messages an agent reads. */
    readonly noun: string;
    readonly pendingOf: (entry: ActiveRunEntry) => PendingMainCalls<Response>;
    readonly body: unknown;
    readonly maxBytes: number;
    readonly frame: (requestId: string, deadlineAt: number) => RunnerToMainMessage;
    /**
     * The answer when Main has not replied in time, and may still be at work; `null` to
     * wait for as long as the caller does.
     */
    readonly timedOut: Response | null;
    readonly limits?: { readonly perRun: number; readonly global: number };
    /** The adapter asks for itself, maybe before its agent has the prompt. */
    readonly isAdapters?: boolean;
    /** The caller's own end: Main is sent `frame`, and its answer is no longer waited for. */
    readonly cancel?: {
      readonly signal: AbortSignal;
      readonly frame: (requestId: string) => RunnerToMainMessage;
    };
    readonly refusal: (
      error: "invalid_payload" | "limit_exceeded" | "storage_error",
      message: string,
    ) => Response;
  }): Promise<Response> => {
    const settled = new AbortController();
    return new Promise<Response>((resolve, reject) => {
      const { noun, pendingOf, refusal, timedOut, cancel, limits = mainCallLimits } = call;
      const pending = pendingOf(runEntry);
      const sentenceNoun = `${noun.charAt(0).toUpperCase()}${noun.slice(1)}`;
      if (runEntry.terminalEmitted || abortController.signal.aborted || isClosed()) {
        reject(new Error("run_already_ended"));
        return;
      }
      if (cancel?.signal.aborted === true) {
        reject(new Error("call_cancelled"));
        return;
      }
      let totalPendingGlobal = 0;
      for (const entry of activeRuns.values()) {
        totalPendingGlobal += pendingOf(entry).size;
      }
      if (pending.size >= limits.perRun || totalPendingGlobal >= limits.global) {
        resolve(refusal("limit_exceeded", `Too many concurrent ${noun}s are already in flight.`));
        return;
      }
      let serializedBytes: number;
      try {
        serializedBytes = Buffer.byteLength(JSON.stringify(call.body), "utf8");
      } catch {
        resolve(
          refusal("invalid_payload", `${sentenceNoun} request could not be serialized as JSON.`),
        );
        return;
      }
      if (serializedBytes > call.maxBytes) {
        resolve(refusal("limit_exceeded", `${sentenceNoun} request exceeds maximum wire size.`));
        return;
      }
      if (call.isAdapters !== true) runEntry.promptHandedOver = true;
      const requestId = randomUUID();
      const deadlineAt = Date.now() + mainCallTimeoutMillis;
      const timer =
        timedOut === null
          ? undefined
          : setTimeout(() => {
              pending.delete(requestId);
              resolve(timedOut);
            }, mainCallTimeoutMillis);
      coalescer.flush(command.runId);
      pending.set(requestId, { resolve, reject, timer });
      cancel?.signal.addEventListener(
        "abort",
        () => {
          // Settled a moment ago, by an answer or its run's end, which Main knows.
          if (!pending.delete(requestId)) return;
          clearTimeout(timer);
          queue.emit(cancel.frame(requestId));
          reject(new Error("call_cancelled"));
        },
        { once: true, signal: settled.signal },
      );
      let accepted = false;
      try {
        accepted = queue.emit(call.frame(requestId, deadlineAt));
      } catch {
        accepted = false;
      }
      if (!accepted) {
        clearTimeout(timer);
        pending.delete(requestId);
        resolve(refusal("storage_error", `Could not deliver ${noun} request to Main.`));
      }
    }).finally(() => settled.abort());
  };

  const executeDocumentOp = (request: Record<string, unknown>) =>
    callMain<StudioDocumentOpResponse>({
      noun: "document operation",
      pendingOf: (entry) => entry.pendingDocumentOps,
      body: request,
      maxBytes: studioMaxDocumentOpWireBytes,
      frame: (requestId) => ({
        _tag: "document_op_request",
        requestId,
        runId: command.runId,
        request,
      }),
      timedOut: {
        ok: false,
        error: "storage_error",
        message: "Timed out waiting for Main document operation response.",
      },
      refusal: (error, message) => ({ ok: false, error, message }),
    });

  const zekeTools: AdapterZekeToolsBridge = {
    definitions: zekeToolDefinitions,
    execute: (tool, toolArgs) =>
      callMain<ZekeToolResponse>({
        noun: "tool call",
        pendingOf: (entry) => entry.pendingZekeTools,
        body: toolArgs,
        maxBytes: zekeMaxToolArgumentsBytes,
        frame: (requestId, deadlineAt) => ({
          _tag: "zeke_tool_request",
          requestId,
          runId: command.runId,
          tool,
          arguments: toolArgs,
          deadlineAt,
        }),
        timedOut: {
          ok: false,
          error: "outcome_unknown",
          message: `Zeke did not answer "${tool}" in time, and it may still have gone through. Check whether it did before you call it again.`,
        },
        refusal: (error, message) => ({ ok: false, error, message }),
      }).then((response) => {
        zekeToolActivities.answered(tool, toolArgs, response, textLength);
        return response;
      }),
  };

  const connectionTools: AdapterConnectionToolsBridge = {
    catalog: () =>
      callMain<ConnectionCatalog>({
        noun: "list of tools",
        pendingOf: (entry) => entry.pendingConnectionCatalogs,
        body: {},
        maxBytes: connectionLimits.maxArgumentsBytes,
        frame: (requestId) => ({
          _tag: "connection_catalog_request",
          requestId,
          runId: command.runId,
        }),
        timedOut: noConnectionTools,
        limits: connectionCallLimits,
        isAdapters: true,
        refusal: () => noConnectionTools,
      }).catch(() => noConnectionTools),
    onChanged: (listener) => {
      runEntry.connectionListeners.add(listener);
      return () => runEntry.connectionListeners.delete(listener);
    },
    call: (tool, toolArgs, signal) =>
      callMain<ConnectionToolResponse>({
        noun: "app tool call",
        pendingOf: (entry) => entry.pendingConnectionTools,
        body: toolArgs,
        maxBytes: connectionLimits.maxArgumentsBytes,
        frame: (requestId) => ({
          _tag: "connection_tool_request",
          requestId,
          runId: command.runId,
          tool,
          arguments: toolArgs,
        }),
        timedOut: null,
        limits: connectionCallLimits,
        cancel: {
          signal,
          frame: (requestId) => ({
            _tag: "connection_tool_cancelled",
            requestId,
            runId: command.runId,
          }),
        },
        refusal: (error, message) => ({
          ok: false,
          error: error === "storage_error" ? "unavailable" : error,
          message,
        }),
      }),
  };

  const documentOps: AdapterDocumentOpsBridge = {
    create: async (req) => {
      const res = await executeDocumentOp({ ...req, operation: "create" });
      if (!res.ok) return res;
      return res.operation === "create"
        ? { ok: true, data: res.data }
        : unexpectedDocOpResponse(res.operation);
    },
    read: async (req) => {
      const res = await executeDocumentOp({ ...req, operation: "read" });
      if (!res.ok) return res;
      return res.operation === "read"
        ? { ok: true, data: res.data }
        : unexpectedDocOpResponse(res.operation);
    },
    patch: async (req) => {
      const res = await executeDocumentOp({ ...req, operation: "patch" });
      if (!res.ok) return res;
      return res.operation === "patch"
        ? { ok: true, data: res.data }
        : unexpectedDocOpResponse(res.operation);
    },
    export: async (req) => {
      const res = await executeDocumentOp({ ...req, operation: "export" });
      if (!res.ok) return res;
      return res.operation === "export"
        ? { ok: true, data: res.data }
        : unexpectedDocOpResponse(res.operation);
    },
    historyList: async (req) => {
      const res = await executeDocumentOp({ ...req, operation: "history_list" });
      if (!res.ok) return res;
      return res.operation === "history_list"
        ? { ok: true, data: res.data }
        : unexpectedDocOpResponse(res.operation);
    },
    historyRestore: async (req) => {
      const res = await executeDocumentOp({ ...req, operation: "history_restore" });
      if (!res.ok) return res;
      return res.operation === "history_restore"
        ? { ok: true, data: res.data }
        : unexpectedDocOpResponse(res.operation);
    },
    execute: executeDocumentOp,
  };

  /** Also said by anything only a working agent does, should an adapter miss its moment. */
  const markPromptHandedOver = () => {
    runEntry.promptHandedOver = true;
  };

  const emitter: AdapterRunEmitter = {
    emitPromptHandedOver: markPromptHandedOver,
    emitStarted: () => {
      if (runEntry.terminalEmitted) {
        return;
      }
      queue.emit({
        _tag: "RunStarted",
        runId: command.runId,
        startedAt: nowIso(),
      });
    },
    emitTextDelta: (delta) => {
      if (runEntry.terminalEmitted) {
        return;
      }
      markPromptHandedOver();
      textLength += delta.length;
      coalescer.push(command.runId, delta);
    },
    emitActivity: (item, call) => {
      if (runEntry.terminalEmitted) {
        return;
      }
      coalescer.flush(command.runId);
      // Notes are the adapter's own, about options it changed before the prompt.
      if (item.kind !== "note") markPromptHandedOver();
      queue.emit({
        _tag: "ActivityEvent",
        runId: command.runId,
        item: zekeToolActivities.describe(item, call),
      });
    },
    emitPlan: (plan) => {
      if (runEntry.terminalEmitted) {
        return;
      }
      markPromptHandedOver();
      coalescer.flush(command.runId);
      queue.emit({ _tag: "PlanUpdated", runId: command.runId, plan });
    },
    requestApproval: (request) => {
      if (command.readOnly === true) {
        markPromptHandedOver();
        return Promise.resolve(readOnlyDenial);
      }
      return new Promise<AdapterApprovalOutcome>((resolve, reject) => {
        if (runEntry.terminalEmitted || abortController.signal.aborted) {
          reject(new Error("run_already_ended"));
          return;
        }
        if (runEntry.emittedApprovalIds.has(request.approvalId)) {
          reject(new Error("duplicate_approval_id"));
          return;
        }
        markPromptHandedOver();
        const failApprovalDelivery = (errorCode: string, errorMessage: string) => {
          // Reserve terminal ownership BEFORE invoking abort listeners or native interrupts
          // so synchronous callbacks cannot race ahead and emit `cancelled`.
          runEntry.terminalReserved = true;
          reject(new Error(errorCode));
          abortController.abort(errorCode);
          void Effect.runPromise(
            processHost.terminateRun(command.runId, cancelTerminateGraceMillis, errorCode),
          ).catch(() => undefined);
          emitTerminalInternal(
            {
              status: "failed",
              errorCode,
              errorMessage,
            },
            true,
          );
        };
        const candidatePayload = {
          _tag: "ApprovalRequested" as const,
          runId: command.runId,
          approvalId: request.approvalId,
          kind: request.kind,
          title: request.title,
          plainSummary: request.plainSummary,
          technicalDetails: request.technicalDetails ?? null,
          targetPath: request.targetPath ?? null,
          requestedAt: nowIso(),
        };
        const validated = Schema.decodeUnknownOption(ApprovalRequestedEvent)(candidatePayload);
        if (Option.isNone(validated)) {
          // Reject malformed approval requests before registering a waiter so Main
          // never silently drops the envelope and leaves the task hanging forever.
          failApprovalDelivery(
            "invalid_approval_request",
            "This task requested an invalid approval and was stopped.",
          );
          return;
        }
        runEntry.emittedApprovalIds.add(request.approvalId);
        coalescer.flush(command.runId);
        runEntry.pendingApprovals.set(request.approvalId, { resolve, reject });
        const accepted = queue.emit(validated.value);
        if (!accepted) {
          // Never leave the task awaiting an approval that Main will never receive:
          // reject immediately, terminate children, and fail the run with overflow.
          runEntry.pendingApprovals.delete(request.approvalId);
          runEntry.emittedApprovalIds.delete(request.approvalId);
          failApprovalDelivery(
            "runner_queue_overflow",
            "Task output exceeded limits; approval request could not be delivered.",
          );
        }
      });
    },
    emitApprovalSettled: (approvalId) => {
      // Main was never told of an approval that was denied here.
      if (runEntry.terminalEmitted || command.readOnly === true) {
        return;
      }
      queue.emit({
        _tag: "ApprovalSettled",
        runId: command.runId,
        approvalId,
        settledAt: nowIso(),
      });
    },
    emitProviderSessionBound: (info) => {
      if (runEntry.terminalEmitted) {
        return;
      }
      runEntry.boundSessionId = info.providerSessionId;
      sessions.bind({
        providerSessionId: info.providerSessionId,
        chatId: command.chatId,
        provider: command.target.provider,
        providerInstanceId: command.target.providerInstanceId,
        nativeSessionRef: info.nativeSessionRef,
        configDir: info.configDir,
        credentialGeneration: info.credentialGeneration,
        state: "busy",
      });
      queue.emit({
        _tag: "ProviderSessionBound",
        runId: command.runId,
        providerSessionId: info.providerSessionId,
        provider: command.target.provider,
        providerInstanceId: command.target.providerInstanceId,
        nativeSessionRef: info.nativeSessionRef,
        configDir: info.configDir,
        accountFingerprint: info.accountFingerprint ?? null,
        credentialGeneration: info.credentialGeneration,
        workDir: command.workDir,
      });
    },
    emitTerminal: emitTerminalOnce,
  };

  void Promise.resolve()
    .then(() => {
      const isReadOnly = command.readOnly === true;
      const target = isReadOnly ? readOnlyTarget(command.target) : command.target;
      return adapter.startRun({
        runId: command.runId,
        chatId: command.chatId,
        prompt: command.prompt,
        fallbackPrompt: command.fallbackPrompt ?? null,
        workDir: command.workDir,
        extraWritableRoots: command.extraWritableRoots ?? [],
        readOnlyRoots: command.readOnlyRoots ?? [],
        privateRoots: command.privateRoots ?? [],
        readOnly: isReadOnly,
        withoutOwnSetup: command.withoutOwnSetup === true,
        inputsDir: command.inputsDir ?? null,
        attachments: command.attachments,
        target: clampRunTargetToDescriptor(target, adapter.descriptor),
        providerSessionId: command.providerSessionId,
        nativeSessionRef: command.nativeSessionRef,
        sessionCredentialGeneration: command.sessionCredentialGeneration ?? null,
        expectedAccountFingerprint: command.expectedAccountFingerprint ?? null,
        resumeGeneration: command.resumeGeneration,
        processHost,
        emitter,
        documentOps,
        documentToolSchemas: isReadOnly
          ? readOnlyDocumentTools(studioDocumentToolSchemas)
          : studioDocumentToolSchemas,
        zekeTools,
        ...(isReadOnly ? {} : { connectionTools }),
        abortSignal: abortController.signal,
      });
    })
    .then((handle) => {
      if (abortController.signal.aborted) {
        void handle.cancel("cancelled").catch(() => undefined);
      }
      if (!runEntry.terminalEmitted) {
        processHost.registerNativeInterrupt(command.runId, (reason) => handle.cancel(reason));
      }
      return handle.done;
    })
    .then(() => {
      if (!runEntry.terminalEmitted && !isClosed()) {
        emitTerminalOnce({
          status: abortController.signal.aborted ? "cancelled" : "completed",
        });
      }
    })
    .catch((error) => {
      if (!runEntry.terminalEmitted && !isClosed()) {
        emitTerminalOnce({
          status: abortController.signal.aborted ? "cancelled" : "failed",
          errorCode: "adapter_error",
          errorMessage: error instanceof Error ? error.message : "This task stopped unexpectedly.",
        });
      }
    })
    .finally(() => {
      processHost.unregisterNativeInterrupt(command.runId);
      resolveSettled?.();
    });
};

export const startRunnerRuntime = (options: RunnerRuntimeOptions): RunnerRuntimeHandle => {
  const { port, registry, sessions } = options;
  const childAckTimeoutMillis = options.childAckTimeoutMillis ?? 5_000;
  const cancelTerminateGraceMillis = options.cancelTerminateGraceMillis;
  const cancelSettleTimeoutMillis =
    options.cancelSettleTimeoutMillis ?? defaultCancelSettleTimeoutMillis;

  let epoch = 0;
  let initialized = false;
  let shuttingDown = false;
  let closed = false;

  const activeRuns = new Map<string, ActiveRunEntry>();
  const activeSetups = new Map<
    StudioProvider,
    { readonly abort: AbortController; submitCode?: (code: string) => Promise<string | null> }
  >();
  const activeTitleGenerations = new Set<{
    readonly abort: AbortController;
    readonly timer: ReturnType<typeof setTimeout>;
  }>();
  const pendingChildAcks = new Map<
    string,
    {
      readonly runId: string;
      readonly resolve: () => void;
      readonly reject: (err: Error) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();

  const queue = makeRunnerOutboundQueue({
    sendEnvelope: (envelope) => {
      port.send(envelope);
    },
    getEpoch: () => epoch,
    ...(options.maxQueuedBytesPerRun !== undefined
      ? { maxQueuedBytesPerRun: options.maxQueuedBytesPerRun }
      : {}),
    ...(options.maxQueuedBytesGlobal !== undefined
      ? { maxQueuedBytesGlobal: options.maxQueuedBytesGlobal }
      : {}),
  });

  const coalescer = createTextCoalescer({
    ...(options.coalesceMillis !== undefined ? { maxMillis: options.coalesceMillis } : {}),
    ...(options.coalesceMaxBytes !== undefined ? { maxBytes: options.coalesceMaxBytes } : {}),
    onFlush: (runId, combinedDelta) => {
      queue.emit({
        _tag: "TextDelta",
        runId,
        delta: combinedDelta,
        createdAt: nowIso(),
      });
    },
  });

  const processHost = makeProcessHost({
    registerAndAwaitAck: (info) =>
      new Promise<void>((resolve, reject) => {
        if (closed || shuttingDown) {
          reject(new Error("run_cancelled_during_spawn"));
          return;
        }
        if (info.sharedDaemon !== true) {
          const runEntry = activeRuns.get(info.runId);
          if (runEntry === undefined || runEntry.abortController.signal.aborted) {
            reject(new Error("run_cancelled_during_spawn"));
            return;
          }
        }
        const key = childAckKey(info.runId, info.pgid);
        const timer = setTimeout(() => {
          pendingChildAcks.delete(key);
          reject(new Error("child_registered_ack_timeout"));
        }, childAckTimeoutMillis);
        pendingChildAcks.set(key, { runId: info.runId, resolve, reject, timer });
        queue.emit({
          _tag: "ChildRegistered",
          runId: info.runId,
          pid: info.pid,
          pgid: info.pgid,
          binary: info.binary,
        });
      }),
    notifyExited: (info) => {
      queue.emit({
        _tag: "ChildExited",
        runId: info.runId,
        pid: info.pid,
        pgid: info.pgid,
        exitCode: info.exitCode,
        signal: info.signal,
      });
    },
  });

  const localServers = makeLocalServerHost({
    processHost,
    emit: (event) => queue.emit(event),
  });

  const failPendingChildAcks = (reason: string, runId?: string) => {
    for (const [key, pending] of Array.from(pendingChildAcks.entries())) {
      if (runId !== undefined && pending.runId !== runId) {
        continue;
      }
      clearTimeout(pending.timer);
      pendingChildAcks.delete(key);
      pending.reject(new Error(reason));
    }
  };

  const abortAllActiveRuns = (reason: string) => {
    for (const entry of activeRuns.values()) {
      entry.abortController.abort(reason);
      rejectPendingWork(entry, reason);
    }
  };

  const handleStartRun = (command: StartRunEnvelopePayload) => {
    if (shuttingDown) {
      queue.emit({
        _tag: "RunTerminal",
        runId: command.runId,
        status: "interrupted",
        errorCode: "runner_shutting_down",
        errorMessage: "Runner is shutting down.",
        finishedAt: nowIso(),
        neverReachedAgent: true,
      });
      return;
    }
    if (activeRuns.has(command.runId)) {
      queue.emit({
        _tag: "RunnerError",
        runId: command.runId,
        code: "duplicate_active_run",
        message: "Run is already active in runner.",
      });
      return;
    }
    const adapter = registry.get(command.target.provider);
    if (adapter === undefined) {
      queue.emit({
        _tag: "RunTerminal",
        runId: command.runId,
        status: "failed",
        errorCode: "adapter_not_registered",
        errorMessage: "This AI tool is not available yet.",
        finishedAt: nowIso(),
        neverReachedAgent: true,
      });
      return;
    }
    startAdapterRun({
      command,
      adapter,
      activeRuns,
      coalescer,
      queue,
      sessions,
      processHost,
      cancelTerminateGraceMillis,
      mainCallTimeoutMillis: options.mainCallTimeoutMillis ?? zekeToolTimeoutMillis,
      isClosed: () => closed,
    });
  };

  const handleCancelRun = async (runId: string, reason: string) => {
    failPendingChildAcks(`run_cancelled:${reason}`, runId);
    const entry = activeRuns.get(runId);
    if (entry !== undefined) {
      entry.abortController.abort(reason);
      rejectPendingWork(entry, "run_cancelled");
    }
    await Effect.runPromise(processHost.terminateRun(runId, cancelTerminateGraceMillis, reason));
    if (entry !== undefined && !entry.terminalEmitted && !closed) {
      await waitForPromiseOrTimeout(entry.settledPromise, cancelSettleTimeoutMillis);
      if (!entry.terminalEmitted && !closed) {
        entry.emitTerminalOnce({
          status: "cancelled",
          errorCode: null,
          errorMessage: null,
        });
      }
    }
  };

  const teardownAll = async (
    reason: string,
    graceMillis: number,
    emitComplete: boolean,
    replyEpoch = epoch,
  ) => {
    const deadline = Date.now() + Math.max(0, graceMillis);
    shuttingDown = true;
    localServers.close();
    coalescer.flushAll();
    failPendingChildAcks(reason);
    for (const entry of activeRuns.values()) {
      if (!entry.abortController.signal.aborted) {
        entry.abortedByShutdown = true;
      }
    }
    abortAllActiveRuns(reason);
    for (const setup of activeSetups.values()) {
      setup.abort.abort("runner_teardown");
    }
    activeSetups.clear();
    for (const title of activeTitleGenerations) {
      clearTimeout(title.timer);
      title.abort.abort(reason);
    }
    activeTitleGenerations.clear();
    // Reserve part of graceMillis so queued TextDelta / completed RunTerminal frames
    // can drain and be Acked by Main before ShutdownComplete kills the runner.
    const killBudget = Math.floor(Math.max(0, graceMillis) * 0.6);
    options.registry.disposeAll(killBudget);
    await Effect.runPromise(processHost.terminateAll(killBudget));
    coalescer.flushAll();
    if (emitComplete && !closed) {
      await queue.waitForRunDrain(deadline);
      if (!closed) {
        queue.emit({ _tag: "ShutdownComplete" }, replyEpoch);
      }
    }
  };

  const onMessage = (raw: unknown) => {
    let envelope: MainToRunnerEnvelope;
    try {
      envelope = decodeMainEnvelope(raw);
    } catch {
      queue.emit({
        _tag: "RunnerError",
        runId: null,
        code: "invalid_envelope",
        message: "Malformed MainToRunnerEnvelope.",
      });
      return;
    }

    const { payload } = envelope;

    // Handle early Shutdown even if Initialize hasn't completed yet (avoids SIGTERM stall).
    if (payload["_tag"] === "Shutdown") {
      if (initialized && envelope.epoch !== epoch) {
        return;
      }
      if (!shuttingDown) {
        const replyEpoch = initialized ? epoch : envelope.epoch;
        void teardownAll("runner_shutting_down", payload.graceMillis, true, replyEpoch).catch(
          () => undefined,
        );
      }
      return;
    }

    if (payload["_tag"] === "Initialize") {
      if (initialized || shuttingDown) {
        return;
      }
      epoch = envelope.epoch;
      queue.setLimits(payload.limits);
      initialized = true;
      queue.emit({ _tag: "Ready" }, epoch);
      return;
    }

    if (!initialized || envelope.epoch !== epoch) {
      return;
    }

    switch (payload["_tag"]) {
      case "Ack":
        queue.handleAck(payload.ackedSeq);
        return;
      case "ChildRegisteredAck": {
        const key = childAckKey(payload.runId, payload.pgid);
        const pending = pendingChildAcks.get(key);
        if (pending !== undefined) {
          clearTimeout(pending.timer);
          pendingChildAcks.delete(key);
          pending.resolve();
        }
        return;
      }
      case "StartRun":
        handleStartRun(payload);
        return;
      case "CancelRun":
        void handleCancelRun(payload.runId, payload.reason).catch(() => undefined);
        return;
      case "DecideApproval": {
        const entry = activeRuns.get(payload.runId);
        const pending = entry?.pendingApprovals.get(payload.approvalId);
        if (pending !== undefined) {
          entry?.pendingApprovals.delete(payload.approvalId);
          pending.resolve({
            decision: payload.decision,
            decisionNote: payload.decisionNote,
          });
        }
        return;
      }
      case "document_op_response":
        settlePendingMainCall(
          activeRuns.get(payload.runId)?.pendingDocumentOps,
          payload.requestId,
          payload.response,
        );
        return;
      case "zeke_tool_response":
        settlePendingMainCall(
          activeRuns.get(payload.runId)?.pendingZekeTools,
          payload.requestId,
          payload.response,
        );
        return;
      case "connection_catalog_response":
        settlePendingMainCall(
          activeRuns.get(payload.runId)?.pendingConnectionCatalogs,
          payload.requestId,
          payload.catalog,
        );
        return;
      case "connection_tool_response":
        settlePendingMainCall(
          activeRuns.get(payload.runId)?.pendingConnectionTools,
          payload.requestId,
          payload.response,
        );
        return;
      case "connection_catalog_changed":
        for (const listener of activeRuns.get(payload.runId)?.connectionListeners ?? []) {
          listener();
        }
        return;
      case "local_server_start":
      case "local_server_send":
      case "local_server_stop":
        localServers.handle(payload);
        return;
      case "ProbeLiveness": {
        const aliveRunIds: Array<string> = [];
        const deadRunIds: Array<string> = [];
        for (const runId of payload.runIds) {
          const entry = activeRuns.get(runId);
          const inMemoryAlive = entry !== undefined && !entry.terminalEmitted;
          const osAlive = processHost.hasTrackedChildren(runId)
            ? processHost.isRunAlive(runId)
            : !processHost.hadAbnormalChildExit(runId);
          // Treat a run with a queued or unacked RunTerminal as alive so LivenessReport
          // (which bypasses queues) cannot overwrite a completed run as sleep_stalled.
          if (queue.hasTerminalForRun(runId) || (inMemoryAlive && osAlive)) {
            aliveRunIds.push(runId);
          } else {
            deadRunIds.push(runId);
          }
        }
        queue.emit({
          _tag: "LivenessReport",
          probeId: payload.probeId,
          aliveRunIds,
          deadRunIds,
        });
        return;
      }
      case "ProbeCapabilities": {
        void registry
          .probeAll(payload.providers)
          .then((capabilities) => {
            queue.emit({
              _tag: "CapabilitiesReport",
              probeId: payload.probeId,
              capabilities,
            });
          })
          .catch(() => {
            queue.emit({
              _tag: "CapabilitiesReport",
              probeId: payload.probeId,
              capabilities: [],
            });
          });
        return;
      }
      case "GenerateTitle": {
        if (shuttingDown) {
          queue.emit({ _tag: "TitleGenerated", probeId: payload.probeId, title: null });
          return;
        }
        const adapter = registry.get(payload.provider);
        const abort = new AbortController();
        const timer = setTimeout(() => abort.abort("title_timeout"), runnerTitleTimeoutMillis);
        const tracked = { abort, timer };
        activeTitleGenerations.add(tracked);
        const generate =
          adapter?.generateTitle === undefined
            ? Promise.resolve(null)
            : adapter.generateTitle({
                model: payload.model,
                prompt: payload.prompt,
                abortSignal: abort.signal,
              });
        void generate
          .then((reply) => (reply === null ? null : sanitizeGeneratedTitle(reply)))
          .catch(() => null)
          .then((title) => {
            queue.emit({ _tag: "TitleGenerated", probeId: payload.probeId, title });
          })
          .finally(() => {
            clearTimeout(timer);
            activeTitleGenerations.delete(tracked);
          });
        return;
      }
      case "RunProviderSetup": {
        const { probeId, provider, step, update } = payload;
        const run = registry.get(provider)?.runSetupStep;
        if (shuttingDown || run === undefined) {
          queue.emit({
            _tag: "ProviderSetupFinished",
            probeId,
            outcome: "failed",
            message: "Studio can't set this up for you. Use its own app or Terminal.",
          });
          return;
        }
        // The newest click wins, so a step whose window went away cannot block a retry.
        activeSetups.get(provider)?.abort.abort("superseded");
        const abort = new AbortController();
        const setup: NonNullable<ReturnType<typeof activeSetups.get>> = { abort };
        activeSetups.set(provider, setup);
        const browser: SignInBrowser = {
          openPage: (page) => {
            if (!abort.signal.aborted) {
              queue.emit({ _tag: "ProviderSignInReady", probeId, ...page });
            }
          },
          onCode: (handler) => {
            setup.submitCode = handler;
          },
        };
        void run(step, abort.signal, browser, update)
          .catch(() => ({
            outcome: "failed" as const,
            message: "That setup step stopped unexpectedly. Try again.",
          }))
          .then((result) => {
            if (activeSetups.get(provider) === setup) {
              activeSetups.delete(provider);
            }
            queue.emit({
              _tag: "ProviderSetupFinished",
              probeId,
              outcome: result.outcome,
              message: result.message?.slice(0, 500) ?? null,
            });
          });
        return;
      }
      case "CancelProviderSetup":
        activeSetups.get(payload.provider)?.abort.abort("cancelled");
        return;
      case "SubmitSignInCode": {
        const { probeId, provider, code } = payload;
        const submitCode = activeSetups.get(provider)?.submitCode;
        void (submitCode?.(code) ?? Promise.resolve("That sign-in has ended. Start it again."))
          .catch(() => "That code could not be used. Try again.")
          .then((refusal) => {
            queue.emit({ _tag: "SignInCodeAnswered", probeId, refusal });
          });
        return;
      }
      case "RetireSessions": {
        sessions.retire({
          provider: payload.provider,
          configDir: payload.configDir,
          credentialGeneration: payload.credentialGeneration,
        });
        const adapter = registry.get(payload.provider);
        if (adapter !== undefined) {
          void adapter
            .retireSessions({
              configDir: payload.configDir,
              credentialGeneration: payload.credentialGeneration,
            })
            .catch(() => undefined);
        }
        return;
      }
      default: {
        const exhaustive: never = payload;
        void exhaustive;
        return;
      }
    }
  };

  const unsubscribeMessage = port.onMessage(onMessage);
  const unsubscribeClose = port.onClose(() => {
    if (closed) {
      return;
    }
    closed = true;
    coalescer.clearAll();
    queue.close();
    void teardownAll("parent_port_closed", 500, false)
      .catch(() => undefined)
      .finally(() => {
        options.onPortClosed?.();
      });
  });

  // Initiate protocol handshake immediately.
  queue.emit({ _tag: "Hello", runnerPid: process.pid }, 0);

  return {
    processHost,
    stop: async () => {
      unsubscribeMessage();
      unsubscribeClose();
      if (!closed) {
        closed = true;
        coalescer.clearAll();
        queue.close();
        await teardownAll("runner_stopped", 500, false);
      }
    },
  };
};
