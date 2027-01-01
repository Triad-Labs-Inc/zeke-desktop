import type { RunTarget, StudioActivityItem, StudioPlan } from "@zeke/shared";
import { chmodSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { isRecord } from "../src/runner/adapters/adapterUtils.ts";
import type { CliExecResult } from "../src/runner/adapters/cliDiscovery.ts";
import type { AcpHttpMcpServerConfig } from "../src/runner/adapters/studioDocumentMcpHttp.ts";
import type {
  AdapterApprovalOutcome,
  AdapterApprovalRequest,
  AdapterRunInput,
} from "../src/runner/HarnessAdapter.ts";
import { makeProcessHost } from "../src/runner/ProcessHost.ts";

/**
 * Shared test fixtures for `StudioAntigravityAdapter.test.ts` and
 * `StudioAntigravitySession.test.ts`.
 */

export const agyExecOk = (stdout: string): CliExecResult => ({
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

export const makeReadyAntigravityDeps = (overrides?: {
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
    overrides?.binaryPath !== undefined ? path.dirname(overrides.binaryPath) : "/usr/local/bin",
  findBinary: () => overrides?.binaryPath ?? "/usr/local/bin/agy",
  execProbe: async (_bin: string, args: ReadonlyArray<string>): Promise<CliExecResult> => {
    if (args[0] === "--version") {
      return agyExecOk(`agy ${overrides?.version ?? "1.5.30"}`);
    }
    if (overrides?.authResult !== undefined) {
      return await overrides.authResult();
    }
    return agyExecOk("Signed in to Antigravity.");
  },
  discoverModels: async () =>
    (
      overrides?.models ?? [
        {
          id: "gemini-3.1-pro",
          label: "Gemini 3.1 Pro",
          supportsEffort: true,
          supportedEfforts: ["low", "medium", "high", "max"] as const,
        },
      ]
    ).map((m, idx) => ({
      id: m.id,
      label: m.label ?? m.id,
      description: "Test Antigravity model",
      ...(idx === 0 ? { isDefault: true } : {}),
      supportsEffort: m.supportsEffort ?? true,
      ...(m.supportedEfforts !== undefined ? { supportedEfforts: [...m.supportedEfforts] } : {}),
    })),
});

export interface MockAcpServer {
  readonly stdin: PassThrough;
  readonly stdout: PassThrough;
  readonly send: (payload: Record<string, unknown>) => void;
  readonly terminate: (graceMillis?: number) => Promise<void>;
  readonly getTerminated: () => boolean;
  readonly getLastGraceMillis: () => number | undefined;
}

export const makeMockAcpServer = (
  onMessage: (
    msg: Record<string, unknown>,
    send: (payload: Record<string, unknown>) => void,
  ) => void,
): MockAcpServer => {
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

export interface StandardMockAcpOptions {
  readonly sessionId?: string;
  readonly sessionNewResult?: Record<string, unknown>;
  readonly onResponse?: (id: number, msg: Record<string, unknown>) => void;
  readonly onPrompt?: (
    msg: Record<string, unknown>,
    send: (payload: Record<string, unknown>) => void,
  ) => void;
  readonly onMethod?: (
    msg: Record<string, unknown>,
    send: (payload: Record<string, unknown>) => void,
  ) => boolean;
}

/**
 * Reusable mock ACP server that handles standard `initialize`, `session/new`,
 * `session/set_mode`, and `session/set_config_option` handshakes, letting tests
 * focus on their specific approval, replay, or cancellation scenarios.
 */
export const makeStandardMockAcpServer = (options: StandardMockAcpOptions = {}): MockAcpServer => {
  const sessionId = options.sessionId ?? "acp-test-1";
  return makeMockAcpServer((msg, send) => {
    if (typeof msg.id === "number" && msg.method === undefined) {
      options.onResponse?.(msg.id, msg);
      return;
    }
    if (options.onMethod?.(msg, send) === true) {
      return;
    }
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
    } else if (msg.method === "session/new") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: options.sessionNewResult ?? { sessionId },
      });
    } else if (msg.method === "session/set_mode" || msg.method === "session/set_config_option") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    } else if (msg.method === "session/prompt") {
      if (options.onPrompt !== undefined) {
        options.onPrompt(msg, send);
      } else {
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }
    }
  });
};

const isServerConfig = (value: unknown): value is AcpHttpMcpServerConfig =>
  isRecord(value) &&
  typeof value.name === "string" &&
  typeof value.url === "string" &&
  Array.isArray(value.headers);

/** The tool servers a `session/new`, `session/resume` or `session/load` names. */
export const registeredServersIn = (
  msg: Record<string, unknown>,
): ReadonlyArray<AcpHttpMcpServerConfig> => {
  const servers: unknown = isRecord(msg.params) ? msg.params.mcpServers : undefined;
  return Array.isArray(servers) ? servers.filter(isServerConfig) : [];
};

export const makeAntigravityRunInput = (overrides: {
  readonly runId?: string;
  readonly chatId?: string;
  readonly prompt?: string;
  readonly fallbackPrompt?: string | null;
  readonly workDir: string;
  readonly readOnlyRoots?: ReadonlyArray<string>;
  readonly target?: RunTarget;
  readonly providerSessionId?: string | null;
  readonly nativeSessionRef?: string | null;
  readonly abortSignal?: AbortSignal;
  readonly processHost?: AdapterRunInput["processHost"];
  readonly onDelta?: (delta: string) => void;
  readonly onActivity?: (item: StudioActivityItem) => void;
  readonly onPlan?: (plan: StudioPlan) => void;
  readonly onBound?: (info: {
    readonly providerSessionId: string;
    readonly nativeSessionRef: string;
    readonly configDir: string | null;
    readonly credentialGeneration: number;
  }) => void;
  readonly onApproval?: (req: AdapterApprovalRequest) => Promise<AdapterApprovalOutcome>;
  readonly onApprovalSettled?: (approvalId: string) => void;
  readonly onTerminal?: (info: {
    readonly status: string;
    readonly errorCode?: string | null;
    readonly errorMessage?: string | null;
  }) => void;
}): AdapterRunInput => {
  const host =
    overrides.processHost ??
    makeProcessHost({
      registerAndAwaitAck: async () => {},
      notifyExited: () => {},
    });
  return {
    runId: overrides.runId ?? "run-agy-1",
    chatId: overrides.chatId ?? "chat-agy-1",
    prompt: overrides.prompt ?? "Say hello",
    fallbackPrompt: overrides.fallbackPrompt ?? null,
    workDir: overrides.workDir,
    readOnlyRoots: overrides.readOnlyRoots ?? [],
    inputsDir: null,
    attachments: [],
    target: overrides.target ?? {
      providerInstanceId: "antigravity:default",
      provider: "antigravity",
      model: "gemini-3.1-pro",
      options: { permissionMode: "supervised", reasoningEffort: "medium" },
    },
    providerSessionId: overrides.providerSessionId ?? null,
    nativeSessionRef: overrides.nativeSessionRef ?? null,
    resumeGeneration: 0,
    processHost: host,
    abortSignal: overrides.abortSignal ?? new AbortController().signal,
    emitter: {
      emitStarted: () => {},
      emitPromptHandedOver: () => {},
      emitTextDelta: (d) => overrides.onDelta?.(d),
      emitActivity: (item) => overrides.onActivity?.(item),
      emitPlan: (plan) => overrides.onPlan?.(plan),
      requestApproval: async (req) =>
        overrides.onApproval !== undefined
          ? await overrides.onApproval(req)
          : { decision: "denied", decisionNote: null },
      emitApprovalSettled: (id) => overrides.onApprovalSettled?.(id),
      emitProviderSessionBound: (info) => overrides.onBound?.(info),
      emitTerminal: (info) => overrides.onTerminal?.(info),
    },
  };
};
