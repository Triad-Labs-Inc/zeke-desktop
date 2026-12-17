import type { RunTarget, StudioActivityItem, StudioPlan } from "@zeke/shared";
import { chmodSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { isRecord } from "../src/runner/adapters/adapterUtils.ts";
import type { CliExecResult } from "../src/runner/adapters/cliDiscovery.ts";
import type {
  AdapterApprovalOutcome,
  AdapterApprovalRequest,
  AdapterRunInput,
} from "../src/runner/HarnessAdapter.ts";
import { makeProcessHost } from "../src/runner/ProcessHost.ts";

/**
 * Shared test fixtures for `StudioCodexAdapter.test.ts`,
 * `StudioCodexSession.test.ts`, and `StudioCodexRaces.test.ts`.
 */

export const codexExecOk = (stdout: string): CliExecResult => ({
  exitCode: 0,
  stdout,
  stderr: "",
  timedOut: false,
});

export const createDeferred = <T = void>() => {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

export const writeExecutableNodeScript = (dir: string, name: string, source: string): string => {
  const filePath = path.join(dir, name);
  writeFileSync(filePath, `#!/usr/bin/env node\n${source}\n`, "utf8");
  chmodSync(filePath, 0o755);
  return filePath;
};

export const makeReadyCodexDeps = (overrides?: {
  readonly binaryPath?: string;
  readonly version?: string;
  readonly models?: ReadonlyArray<{
    readonly id: string;
    readonly label?: string;
    readonly supportsEffort?: boolean;
    readonly supportedEfforts?: ReadonlyArray<"low" | "medium" | "high" | "max">;
  }>;
  readonly authResult?: () => Promise<CliExecResult> | CliExecResult;
}) => ({
  resolvedPath: () =>
    overrides?.binaryPath !== undefined ? path.dirname(overrides.binaryPath) : "/opt/homebrew/bin",
  findBinary: () => overrides?.binaryPath ?? "/opt/homebrew/bin/codex",
  execProbe: async (_bin: string, args: ReadonlyArray<string>): Promise<CliExecResult> => {
    if (args[0] === "--version") {
      return codexExecOk(`codex-cli ${overrides?.version ?? "0.177.4"}`);
    }
    if (overrides?.authResult !== undefined) {
      return await overrides.authResult();
    }
    return codexExecOk("Logged in using ChatGPT");
  },
  discoverModels: async () =>
    (
      overrides?.models ?? [
        {
          id: "gpt-6.3-astra",
          label: "GPT-6.3-Astra",
          supportsEffort: true,
          supportedEfforts: ["low", "medium", "high", "max"] as const,
        },
      ]
    ).map((m, idx) => ({
      id: m.id,
      label: m.label ?? m.id,
      description: "Test Codex model",
      ...(idx === 0 ? { isDefault: true } : {}),
      supportsEffort: m.supportsEffort ?? true,
      ...(m.supportedEfforts !== undefined ? { supportedEfforts: [...m.supportedEfforts] } : {}),
    })),
});

export interface MockCodexRpcServer {
  readonly stdin: PassThrough;
  readonly stdout: PassThrough;
  readonly send: (payload: Record<string, unknown>) => void;
  readonly terminate: (graceMillis?: number) => Promise<void>;
  readonly getTerminated: () => boolean;
  readonly getLastGraceMillis: () => number | undefined;
}

export const makeMockCodexRpcServer = (
  onMessage: (
    msg: Record<string, unknown>,
    send: (payload: Record<string, unknown>) => void,
  ) => void,
): MockCodexRpcServer => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let terminated = false;
  let lastGraceMillis: number | undefined;
  let buffer = "";
  const send = (payload: Record<string, unknown>) => {
    if (!stdout.destroyed && !stdout.writableEnded) {
      stdout.write(`${JSON.stringify(payload)}\n`);
    }
  };
  stdin.on("data", (chunk: Buffer | string) => {
    buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let nl = buffer.indexOf("\n");
    while (nl !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line.length > 0) {
        const parsed: unknown = JSON.parse(line);
        if (isRecord(parsed)) {
          onMessage(parsed, send);
        }
      }
      nl = buffer.indexOf("\n");
    }
  });
  return {
    stdin,
    stdout,
    send,
    terminate: async (graceMillis?: number) => {
      terminated = true;
      lastGraceMillis = graceMillis;
      stdin.end();
      stdout.end();
    },
    getTerminated: () => terminated,
    getLastGraceMillis: () => lastGraceMillis,
  };
};

export const makeCodexRunInput = (overrides: {
  readonly runId?: string;
  readonly chatId?: string;
  readonly workDir: string;
  readonly protectedRoots?: ReadonlyArray<string>;
  readonly inputsDir?: string | null;
  readonly prompt?: string;
  readonly fallbackPrompt?: string | null;
  readonly target?: RunTarget;
  readonly providerSessionId?: string | null;
  readonly nativeSessionRef?: string | null;
  readonly abortSignal?: AbortSignal;
  readonly processHost?: AdapterRunInput["processHost"];
  readonly onApproval?: (req: AdapterApprovalRequest) => Promise<AdapterApprovalOutcome>;
  readonly onApprovalSettled?: (approvalId: string) => void;
  readonly onDelta?: (delta: string) => void;
  readonly onActivity?: (item: StudioActivityItem) => void;
  readonly onPlan?: (plan: StudioPlan) => void;
  readonly onBound?: (info: {
    readonly providerSessionId: string;
    readonly nativeSessionRef: string;
    readonly configDir: string | null;
    readonly credentialGeneration: number;
  }) => void;
  readonly onTerminal?: (info: {
    readonly status: string;
    readonly errorCode?: string | null;
    readonly errorMessage?: string | null;
  }) => void;
}): AdapterRunInput => ({
  runId: overrides.runId ?? "run-codex-1",
  chatId: overrides.chatId ?? "chat-1",
  prompt: overrides.prompt ?? "Hello Codex",
  fallbackPrompt: overrides.fallbackPrompt ?? null,
  workDir: overrides.workDir,
  protectedRoots: overrides.protectedRoots ?? [],
  inputsDir: overrides.inputsDir ?? null,
  attachments: [],
  target: overrides.target ?? {
    providerInstanceId: "codex:default",
    provider: "codex",
    model: "gpt-6.3-astra",
    options: { permissionMode: "supervised", reasoningEffort: "medium" },
  },
  providerSessionId: overrides.providerSessionId ?? null,
  nativeSessionRef: overrides.nativeSessionRef ?? null,
  resumeGeneration: 0,
  processHost:
    overrides.processHost ??
    makeProcessHost({
      registerAndAwaitAck: async () => {},
      notifyExited: () => {},
    }),
  abortSignal: overrides.abortSignal ?? new AbortController().signal,
  emitter: {
    emitStarted: () => {},
    emitTextDelta: (d) => overrides.onDelta?.(d),
    emitActivity: (item) => overrides.onActivity?.(item),
    emitPlan: (plan) => overrides.onPlan?.(plan),
    requestApproval: (req) =>
      overrides.onApproval?.(req) ?? Promise.resolve({ decision: "denied", decisionNote: null }),
    emitApprovalSettled: (approvalId) => overrides.onApprovalSettled?.(approvalId),
    emitProviderSessionBound: (info) => overrides.onBound?.(info),
    emitTerminal: (info) => overrides.onTerminal?.(info),
  },
});
