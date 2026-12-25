import type { RunTarget, StudioActivityItem, StudioPlan } from "@zeke/shared";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { isRecord } from "../src/runner/adapters/adapterUtils.ts";
import type { CliExecResult } from "../src/runner/adapters/cliDiscovery.ts";
import { parseCodexAccount } from "../src/runner/adapters/codexAccount.ts";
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

/** An `account/read` result for a ChatGPT sign-in; `null` is one Codex gave no identity for. */
export const chatgptAccount = (email: string | null) => ({
  account: { type: "chatgpt", email, planType: "plus" },
  userId: null,
  requiresOpenaiAuth: true,
});

export const codexSignedOutAccount = { account: null, userId: null, requiresOpenaiAuth: true };

/** Discovery deps whose Codex answers `account/read` with `account()`; no process is spawned. */
export const codexAccountDeps = (account: () => unknown, version = "0.177.4") => ({
  execProbe: async (): Promise<CliExecResult> => codexExecOk(`codex-cli ${version}`),
  probeAuth: async () => parseCodexAccount(await account()),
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

/**
 * A real `codex` stand-in that runs turns. `account` is a JSON file each new process
 * reads once, as Codex itself does; `calls` logs every process start and request.
 */
export const setUpFakeCodexCli = (dir: string, initialAccount: unknown) => {
  const accountFile = path.join(dir, "account.json");
  const callsFile = path.join(dir, "calls.log");
  const setAccount = (account: unknown) => writeFileSync(accountFile, JSON.stringify(account));
  setAccount(initialAccount);
  writeFileSync(callsFile, "");
  const binary = writeExecutableNodeScript(
    dir,
    "codex",
    `
    const { appendFileSync, readFileSync } = require("node:fs");
    const log = (line) => appendFileSync(${JSON.stringify(callsFile)}, process.pid + " " + line + "\\n");
    const args = process.argv.slice(2).join(" ");
    log("start " + args);
    if (args === "--version") {
      console.log("codex-cli 0.177.4");
      process.exit(0);
    }
    const account = JSON.parse(readFileSync(${JSON.stringify(accountFile)}, "utf8"));
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    let turns = 0;
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      buf += chunk;
      const lines = buf.split("\\n");
      buf = lines.pop();
      for (const line of lines) {
        const { id, method, params } = JSON.parse(line);
        log(method);
        if (method === "account/read") {
          if (account !== "hang") send({ id, result: account });
        } else if (method === "model/list") {
          send({ id, result: { data: [{ id: "gpt-live", displayName: "GPT Live", supportedReasoningEfforts: ["low", "xhigh"] }] } });
        } else if (method === "thread/start") {
          send({ id, result: { thread: { id: "thread-" + process.pid } } });
        } else if (method === "thread/resume") {
          send({ id, result: { thread: { id: params.threadId } } });
        } else if (method === "turn/start") {
          const turnId = "turn-" + ++turns;
          send({ id, result: { turn: { id: turnId } } });
          send({ method: "turn/completed", params: { threadId: params.threadId, turn: { id: turnId, status: "completed" } } });
        } else if (id !== undefined) {
          send({ id, result: {} });
        }
      }
    });
    `,
  );
  const calls = (): ReadonlyArray<{ readonly pid: number; readonly call: string }> =>
    readFileSync(callsFile, "utf8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => {
        const space = line.indexOf(" ");
        return { pid: Number(line.slice(0, space)), call: line.slice(space + 1) };
      });
  return {
    binary,
    setAccount,
    calls,
    /** The process ids of every `codex app-server` started so far. */
    serverPids: (): ReadonlyArray<number> =>
      calls()
        .filter(({ call }) => call === "start app-server --stdio")
        .map(({ pid }) => pid),
    deps: { findBinary: () => binary, resolvedPath: () => process.env.PATH ?? "" },
  };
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
  readonly account?: () => unknown;
}) => ({
  resolvedPath: () =>
    overrides?.binaryPath !== undefined ? path.dirname(overrides.binaryPath) : "/opt/homebrew/bin",
  findBinary: () => overrides?.binaryPath ?? "/opt/homebrew/bin/codex",
  ...codexAccountDeps(overrides?.account ?? (() => chatgptAccount(null)), overrides?.version),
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
    emitPromptHandedOver: () => {},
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
