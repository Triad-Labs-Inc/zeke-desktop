import type {
  RunTarget,
  StudioActivityItem,
  StudioDocumentOpResponse,
  StudioPermissionMode,
} from "@zeke/shared";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AdapterApprovalRequest,
  AdapterDocumentOpsBridge,
  AdapterRunEmitter,
  AdapterRunInput,
} from "../src/runner/HarnessAdapter.ts";
import { makeProcessHost } from "../src/runner/ProcessHost.ts";
import { isRecord } from "../src/runner/adapters/adapterUtils.ts";
import { makePiAdapter } from "../src/runner/adapters/piAdapter.ts";
import {
  materializeZekePiExtension,
  zekePiGateNonceEnv,
  zekeStudioMcpTokenEnv,
  zekeStudioMcpUrlEnv,
} from "../src/runner/adapters/piExtension.ts";
import {
  createPiEventHandlerState,
  createPiRpcTransport,
  evaluatePiToolGate,
  handlePiRpcStreamEvent,
  parsePiDiscoveredInventory,
  parsePiToolGateRequest,
  piGateTitlePrefix,
  resolvePiModelSlug,
  resolvePiThinkingLevel,
} from "../src/runner/adapters/piProtocol.ts";
import { startStudioDocumentMcpHttpServer } from "../src/runner/adapters/studioDocumentMcpHttp.ts";

const tempDirs: Array<string> = [];

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

const makeRunTarget = (
  overrides?: Partial<{
    readonly model: string;
    readonly permissionMode: StudioPermissionMode;
    readonly reasoningEffort?: "low" | "medium" | "high" | "max";
  }>,
): RunTarget => ({
  provider: "pi",
  providerInstanceId: "pi:default",
  model: overrides?.model ?? "anthropic/claude-sonnet-4-6",
  options: {
    permissionMode: overrides?.permissionMode ?? "allow_edits",
    ...(overrides?.reasoningEffort !== undefined
      ? { reasoningEffort: overrides.reasoningEffort }
      : {}),
  },
});

const makeStubEmitter = (
  approvalDecision: "approved" | "denied" = "approved",
): {
  readonly emitter: AdapterRunEmitter;
  readonly texts: Array<string>;
  readonly handOvers: Array<number>;
  readonly activities: Array<StudioActivityItem>;
  readonly approvals: Array<AdapterApprovalRequest>;
  readonly boundSessions: Array<{
    readonly providerSessionId: string;
    readonly nativeSessionRef: string;
  }>;
  readonly terminals: Array<{
    readonly status: string;
    readonly errorCode?: string | null;
    readonly errorMessage?: string | null;
  }>;
} => {
  const texts: Array<string> = [];
  /** How much the agent had said each time its prompt was handed over. */
  const handOvers: Array<number> = [];
  const activities: Array<StudioActivityItem> = [];
  const approvals: Array<AdapterApprovalRequest> = [];
  const boundSessions: Array<{
    readonly providerSessionId: string;
    readonly nativeSessionRef: string;
  }> = [];
  const terminals: Array<{
    readonly status: string;
    readonly errorCode?: string | null;
    readonly errorMessage?: string | null;
  }> = [];

  const emitter: AdapterRunEmitter = {
    emitStarted: () => undefined,
    emitPromptHandedOver: () => {
      handOvers.push(texts.length);
    },
    emitTextDelta: (delta) => {
      texts.push(delta);
    },
    emitActivity: (item) => {
      activities.push(item);
    },
    emitPlan: () => undefined,
    requestApproval: async (req) => {
      approvals.push(req);
      return { decision: approvalDecision, decisionNote: null };
    },
    emitApprovalSettled: () => undefined,
    emitProviderSessionBound: (info) => {
      boundSessions.push({
        providerSessionId: info.providerSessionId,
        nativeSessionRef: info.nativeSessionRef,
      });
    },
    emitTerminal: (info) => {
      terminals.push(info);
    },
  };

  return { emitter, texts, handOvers, activities, approvals, boundSessions, terminals };
};

const makeRunInput = (
  overrides?: Partial<AdapterRunInput> & {
    readonly approvalDecision?: "approved" | "denied";
  },
): {
  readonly input: AdapterRunInput;
  readonly stub: ReturnType<typeof makeStubEmitter>;
} => {
  const workDir = overrides?.workDir ?? makeTempDir("zeke-pi-work-");
  const stub = makeStubEmitter(overrides?.approvalDecision ?? "approved");
  const processHost = makeProcessHost({
    registerAndAwaitAck: async () => undefined,
    notifyExited: () => undefined,
  });
  const abortController = new AbortController();
  const input: AdapterRunInput = {
    runId: "run-pi-1",
    chatId: "chat-pi-1",
    prompt: "Summarize the project",
    fallbackPrompt: "Fallback context: Summarize the project",
    workDir,
    protectedRoots: overrides?.protectedRoots ?? [],
    extraWritableRoots: overrides?.extraWritableRoots ?? [],
    readOnlyRoots: overrides?.readOnlyRoots ?? [],
    inputsDir: overrides?.inputsDir ?? null,
    attachments: [],
    target: overrides?.target ?? makeRunTarget(),
    providerSessionId: overrides?.providerSessionId ?? null,
    nativeSessionRef: overrides?.nativeSessionRef ?? null,
    resumeGeneration: 1,
    processHost,
    emitter: overrides?.emitter ?? stub.emitter,
    ...(overrides?.documentOps !== undefined ? { documentOps: overrides.documentOps } : {}),
    abortSignal: overrides?.abortSignal ?? abortController.signal,
  };
  return { input, stub };
};

const parseRecordLine = (line: string): Record<string, unknown> => {
  const parsed: unknown = JSON.parse(line);
  return isRecord(parsed) ? parsed : {};
};

const makeStubDocumentOps = (): AdapterDocumentOpsBridge => {
  const okResponse: StudioDocumentOpResponse = {
    ok: false,
    error: "not_found",
    message: "unused",
  };
  return {
    create: async () => ({ ok: false, error: "not_found", message: "unused" }),
    read: async () => ({ ok: false, error: "not_found", message: "unused" }),
    patch: async () => ({ ok: false, error: "not_found", message: "unused" }),
    export: async () => ({ ok: false, error: "not_found", message: "unused" }),
    historyList: async () => ({ ok: false, error: "not_found", message: "unused" }),
    historyRestore: async () => ({ ok: false, error: "not_found", message: "unused" }),
    execute: async () => okResponse,
  };
};

describe("Pi RPC protocol & model helpers", () => {
  it("parses get_available_models + get_state, promoting active model and mapping efforts", () => {
    const inventory = parsePiDiscoveredInventory(
      {
        models: [
          {
            provider: "openai",
            id: "gpt-5.4",
            name: "GPT-5.4",
            reasoning: true,
            thinkingLevelMap: { xhigh: "xhigh" },
          },
          {
            provider: "anthropic",
            id: "claude-opus-4-6",
            name: "Claude Opus 4.6",
            reasoning: true,
            thinkingLevelMap: { max: "max" },
          },
          {
            provider: "cursor",
            id: "grok-fast",
            name: "Grok Fast",
            reasoning: false,
          },
        ],
      },
      {
        model: { provider: "anthropic", id: "claude-opus-4-6" },
        thinkingLevel: "high",
      },
    );

    expect(inventory.authenticated).toBe(true);
    expect(inventory.activeModelSlug).toBe("anthropic/claude-opus-4-6");
    expect(inventory.models[0]).toMatchObject({
      id: "anthropic/claude-opus-4-6",
      label: "Claude Opus 4.6",
      description: "anthropic",
      isDefault: true,
      supportsEffort: true,
      supportedEfforts: ["low", "medium", "high", "max"],
    });
    expect(inventory.models[1]).toMatchObject({
      id: "openai/gpt-5.4",
      supportedEfforts: ["low", "medium", "high", "max"],
    });
    expect(inventory.models[2]).toMatchObject({
      id: "cursor/grok-fast",
      supportsEffort: false,
    });
  });

  it("resolves slugs containing slashes against reported inventory and maps thinking levels", () => {
    const rawModels = [
      {
        provider: "openrouter",
        id: "anthropic/claude-sonnet-4-6",
        name: "Claude Sonnet 4.6",
        reasoning: true,
        thinkingLevelMap: { xhigh: "xhigh", low: null },
      },
    ];
    const resolved = resolvePiModelSlug("openrouter/anthropic/claude-sonnet-4-6", rawModels);
    expect(resolved).toMatchObject({
      provider: "openrouter",
      modelId: "anthropic/claude-sonnet-4-6",
    });
    expect(resolvePiThinkingLevel("max", resolved?.model ?? null)).toBe("xhigh");
    expect(resolvePiThinkingLevel("low", resolved?.model ?? null)).toBeNull();
    expect(resolvePiThinkingLevel("high", resolved?.model ?? null)).toBe("high");
    expect(resolvePiModelSlug("default", rawModels)).toBeNull();
  });

  it("preserves U+2028/U+2029 inside JSONL frames and drops oversized lines cleanly", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const events: Array<Record<string, unknown>> = [];
    const transport = createPiRpcTransport({
      stdin,
      stdout,
      maxLineBytes: 256,
      onEvent: (rec) => events.push(rec),
    });

    const huge = JSON.stringify({ type: "noise", blob: "x".repeat(400) });
    const valid = JSON.stringify({ type: "ping", text: "line\u2028sep\u2029ok" });
    stdout.write(`${huge}\n${valid}\r\n`);
    await new Promise((r) => setTimeout(r, 10));

    expect(events).toEqual([{ type: "ping", text: "line\u2028sep\u2029ok" }]);
    transport.close("done");
  });

  it("skips provider/model IDs exceeding 200 characters so capability validation stays valid", () => {
    const longProvider = "p".repeat(110);
    const longModel = "m".repeat(110);
    const inventory = parsePiDiscoveredInventory({
      models: [
        { provider: longProvider, id: longModel, name: "Too Long", reasoning: false },
        {
          provider: "anthropic",
          id: "claude-sonnet-4-6",
          name: "Claude Sonnet 4.6",
          reasoning: true,
        },
      ],
    });
    expect(inventory.models.map((m) => m.id)).toEqual(["anthropic/claude-sonnet-4-6"]);
  });

  it("clears failed attempt error when Pi retries and later succeeds", () => {
    const stub = makeStubEmitter();
    const state = createPiEventHandlerState();
    handlePiRpcStreamEvent(
      stub.emitter,
      { type: "message_start", message: { role: "assistant" } },
      state,
    );
    handlePiRpcStreamEvent(
      stub.emitter,
      {
        type: "message_end",
        message: { role: "assistant", stopReason: "error", errorMessage: "rate limited" },
      },
      state,
    );
    expect(state.turnErrorMessage).toBe("rate limited");
    expect(
      handlePiRpcStreamEvent(stub.emitter, { type: "agent_end", willRetry: true }, state),
    ).toEqual({ turnEnded: false });
    expect(state.turnErrorMessage).toBeNull();

    handlePiRpcStreamEvent(stub.emitter, { type: "auto_retry_start" }, state);
    handlePiRpcStreamEvent(
      stub.emitter,
      { type: "message_start", message: { role: "assistant" } },
      state,
    );
    handlePiRpcStreamEvent(
      stub.emitter,
      {
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Recovered!" },
      },
      state,
    );
    handlePiRpcStreamEvent(
      stub.emitter,
      { type: "message_end", message: { role: "assistant", stopReason: "stop" } },
      state,
    );
    expect(
      handlePiRpcStreamEvent(stub.emitter, { type: "agent_end", willRetry: false }, state),
    ).toEqual({ turnEnded: true });
    expect(state.turnErrorMessage).toBeNull();
    expect(stub.texts.join("")).toBe("Recovered!");
  });

  it("loads the generated Pi extension, clears env secrets, bridges Studio MCP tools, and gates tool_call", async () => {
    const executeSpy = vi.fn<(req: Record<string, unknown>) => Promise<StudioDocumentOpResponse>>(
      async () => ({ ok: false, error: "not_found", message: "test-doc-response" }),
    );
    const docOps: AdapterDocumentOpsBridge = {
      ...makeStubDocumentOps(),
      execute: executeSpy,
    };
    const mcpServer = await startStudioDocumentMcpHttpServer({ documentOps: docOps });
    const ext = await materializeZekePiExtension();
    try {
      process.env[zekePiGateNonceEnv] = ext.gateNonce;
      process.env[zekeStudioMcpUrlEnv] = mcpServer.url;
      process.env[zekeStudioMcpTokenEnv] = mcpServer.token;

      const mod: unknown = await import(`${pathToFileURL(ext.extensionPath).href}?t=${Date.now()}`);
      expect(process.env[zekePiGateNonceEnv]).toBeUndefined();
      expect(process.env[zekeStudioMcpUrlEnv]).toBeUndefined();
      expect(process.env[zekeStudioMcpTokenEnv]).toBeUndefined();

      const registeredTools = new Map<
        string,
        {
          readonly name: string;
          readonly execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<unknown>;
        }
      >();
      const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
      const fakePiApi = {
        registerTool: (tool: {
          readonly name: string;
          readonly execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<unknown>;
        }) => {
          registeredTools.set(tool.name, tool);
        },
        getAllTools: () =>
          Array.from(registeredTools.values(), (tool) => ({
            name: tool.name,
            sourceInfo: { path: ext.extensionPath },
          })),
        on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) => {
          handlers.set(event, handler);
        },
      };

      expect(isRecord(mod) && typeof mod.default === "function").toBe(true);
      if (isRecord(mod) && typeof mod.default === "function") {
        await Promise.resolve(Reflect.apply(mod.default, undefined, [fakePiApi]));
      }

      // Studio document tools were discovered and registered from the loopback MCP server.
      const readTool = registeredTools.get("studio_document_read");
      expect(readTool).toBeDefined();
      await readTool?.execute("call-1", { documentId: "doc-1" });
      expect(executeSpy).toHaveBeenCalledWith({ documentId: "doc-1", operation: "read" });

      // Own registered doc tool bypasses tool_call confirmation gate.
      const toolCallHandler = handlers.get("tool_call");
      expect(toolCallHandler).toBeDefined();
      const confirmSpy = vi.fn<(title: string, message: string) => Promise<boolean>>(
        async () => false,
      );
      const docGateRes = await toolCallHandler?.(
        { toolName: "studio_document_read", input: { documentId: "doc-1" } },
        { cwd: "/tmp", ui: { confirm: confirmSpy } },
      );
      expect(docGateRes).toBeUndefined();
      expect(confirmSpy).not.toHaveBeenCalled();

      // Non-doc tool routes through nonce-authenticated ZEKE_TOOL_GATE confirm and blocks when denied.
      const bashGateRes = await toolCallHandler?.(
        { toolName: "bash", input: { command: "echo hi" } },
        { cwd: "/tmp", ui: { confirm: confirmSpy } },
      );
      expect(confirmSpy).toHaveBeenCalledWith(
        `${piGateTitlePrefix}${ext.gateNonce}`,
        expect.stringContaining('"toolName":"bash"'),
        expect.anything(),
      );
      expect(bashGateRes).toMatchObject({ block: true });
    } finally {
      delete process.env[zekePiGateNonceEnv];
      delete process.env[zekeStudioMcpUrlEnv];
      delete process.env[zekeStudioMcpTokenEnv];
      await mcpServer.close();
      await ext.cleanup();
    }
  });
});

describe("Pi permission gate & root containment", () => {
  it("hard-denies protectedRoots and readOnlyRoots across all modes including full_access", async () => {
    const rootDir = makeTempDir("zeke-pi-policy-");
    const workDir = path.join(rootDir, "work");
    const protectedDir = path.join(rootDir, "library");
    const readOnlyDir = path.join(rootDir, "other-repo");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(protectedDir, { recursive: true });
    mkdirSync(readOnlyDir, { recursive: true });

    const { input, stub } = makeRunInput({
      workDir,
      protectedRoots: [protectedDir],
      readOnlyRoots: [readOnlyDir],
      target: makeRunTarget({ permissionMode: "full_access" }),
    });
    const signal = new AbortController().signal;

    // Write to protected root is hard-denied with zero approval prompt.
    expect(
      await evaluatePiToolGate({
        input,
        signal,
        gate: {
          toolName: "write",
          input: { path: path.join(protectedDir, "secret.md") },
          cwd: workDir,
        },
      }),
    ).toBe(false);

    // Edit in readOnlyRoots is hard-denied in full_access.
    expect(
      await evaluatePiToolGate({
        input,
        signal,
        gate: {
          toolName: "edit",
          input: { path: path.join(readOnlyDir, "index.ts") },
          cwd: workDir,
        },
      }),
    ).toBe(false);

    // Reading inside readOnlyRoots is allowed without prompting.
    expect(
      await evaluatePiToolGate({
        input,
        signal,
        gate: {
          toolName: "read",
          input: { path: path.join(readOnlyDir, "index.ts") },
          cwd: workDir,
        },
      }),
    ).toBe(true);

    // Shell command referencing protected root is hard-denied with zero prompts.
    expect(
      await evaluatePiToolGate({
        input,
        signal,
        gate: {
          toolName: "bash",
          input: { command: `rm -rf "${protectedDir}/deck.json"` },
          cwd: workDir,
        },
      }),
    ).toBe(false);
    expect(stub.approvals).toHaveLength(0);

    // Normal inspectable shell commands auto-approve in full_access even when guarded roots exist.
    for (const command of ["pnpm test", "git clone https://github.com/org/repo.git"]) {
      expect(
        await evaluatePiToolGate({
          input,
          signal,
          gate: { toolName: "bash", input: { command }, cwd: workDir },
        }),
      ).toBe(true);
    }
    expect(stub.approvals).toHaveLength(0);

    // Shell commands touching readOnlyRoots or wildcard evasions prompt the user in full_access.
    const deniedPrompt = makeRunInput({
      workDir,
      protectedRoots: [protectedDir],
      readOnlyRoots: [readOnlyDir],
      target: makeRunTarget({ permissionMode: "full_access" }),
      approvalDecision: "denied",
    });
    expect(
      await evaluatePiToolGate({
        input: deniedPrompt.input,
        signal,
        gate: {
          toolName: "bash",
          input: { command: `touch "${readOnlyDir}/hacked"` },
          cwd: workDir,
        },
      }),
    ).toBe(false);
    expect(
      await evaluatePiToolGate({
        input: deniedPrompt.input,
        signal,
        gate: {
          toolName: "bash",
          input: { command: `rm -rf "${rootDir}/libr*"` },
          cwd: workDir,
        },
      }),
    ).toBe(false);
    expect(deniedPrompt.stub.approvals).toHaveLength(2);
    expect(deniedPrompt.stub.approvals[0]?.plainSummary).toContain("unsandboxed");

    // Relative file paths resolve against `gate.cwd` (cannot escape into protected/read-only cwd),
    // and `find` with traversal patterns prompts instead of auto-allowing in full_access.
    expect(
      await evaluatePiToolGate({
        input: deniedPrompt.input,
        signal,
        gate: {
          toolName: "write",
          input: { path: "pwn.md" },
          cwd: protectedDir,
        },
      }),
    ).toBe(false);
    expect(
      await evaluatePiToolGate({
        input: deniedPrompt.input,
        signal,
        gate: {
          toolName: "edit",
          input: { path: "index.ts" },
          cwd: readOnlyDir,
        },
      }),
    ).toBe(false);
    expect(
      await evaluatePiToolGate({
        input: deniedPrompt.input,
        signal,
        gate: {
          toolName: "read",
          input: { path: "secret.md" },
          cwd: protectedDir,
        },
      }),
    ).toBe(false);
    expect(deniedPrompt.stub.approvals).toHaveLength(2);

    expect(
      await evaluatePiToolGate({
        input: deniedPrompt.input,
        signal,
        gate: {
          toolName: "find",
          input: { pattern: "../../library/*" },
          cwd: workDir,
        },
      }),
    ).toBe(false);
    expect(deniedPrompt.stub.approvals).toHaveLength(3);
  });

  it("auto-allows edits in workDir for allow_edits and prompts in supervised", async () => {
    const workDir = makeTempDir("zeke-pi-edits-");
    const targetFile = path.join(workDir, "app.ts");
    writeFileSync(targetFile, "export const x = 1;\n");

    const allowEdits = makeRunInput({
      workDir,
      target: makeRunTarget({ permissionMode: "allow_edits" }),
    });
    expect(
      await evaluatePiToolGate({
        input: allowEdits.input,
        signal: new AbortController().signal,
        gate: { toolName: "edit", input: { path: targetFile }, cwd: workDir },
      }),
    ).toBe(true);
    expect(allowEdits.stub.approvals).toHaveLength(0);

    const supervised = makeRunInput({
      workDir,
      target: makeRunTarget({ permissionMode: "supervised" }),
      approvalDecision: "denied",
    });
    expect(
      await evaluatePiToolGate({
        input: supervised.input,
        signal: new AbortController().signal,
        gate: { toolName: "edit", input: { path: targetFile }, cwd: workDir },
      }),
    ).toBe(false);
    expect(supervised.stub.approvals).toHaveLength(1);
  });

  it("rejects spoofed ZEKE_TOOL_GATE titles with mismatched nonces", () => {
    const parsed = parsePiToolGateRequest(
      {
        type: "extension_ui_request",
        id: "ui-1",
        method: "confirm",
        title: `${piGateTitlePrefix}wrong-nonce`,
        message: JSON.stringify({ toolName: "bash", input: { command: "echo hi" }, cwd: "/tmp" }),
      },
      "expected-nonce",
    );
    expect(parsed).toBeNull();
  });
});

describe("makePiAdapter end-to-end lifecycle", () => {
  it("reports 4-state capability discovery (not_installed, unsupported_version, signed_out, ready)", async () => {
    const notInstalled = makePiAdapter({
      discoveryDeps: { findBinary: () => null, resolvedPath: () => "/usr/bin" },
    });
    expect((await notInstalled.probeCapability()).status).toBe("not_installed");

    const tooOld = makePiAdapter({
      discoveryDeps: {
        findBinary: () => "/usr/local/bin/pi",
        resolvedPath: () => "/usr/local/bin",
        execProbe: async () => ({ exitCode: 0, stdout: "0.42.0\n", stderr: "", timedOut: false }),
      },
    });
    expect((await tooOld.probeCapability()).status).toBe("unsupported_version");

    const signedOut = makePiAdapter({
      discoveryDeps: {
        findBinary: () => "/usr/local/bin/pi",
        resolvedPath: () => "/usr/local/bin",
        execProbe: async () => ({ exitCode: 0, stdout: "0.87.1\n", stderr: "", timedOut: false }),
      },
      probeInventory: async () => ({
        models: [],
        rawModels: [],
        activeModelSlug: null,
        authenticated: false,
      }),
    });
    expect((await signedOut.probeCapability()).status).toBe("signed_out");

    const ready = makePiAdapter({
      discoveryDeps: {
        findBinary: () => "/usr/local/bin/pi",
        resolvedPath: () => "/usr/local/bin",
        execProbe: async () => ({ exitCode: 0, stdout: "0.87.1\n", stderr: "", timedOut: false }),
      },
      probeInventory: async () =>
        parsePiDiscoveredInventory(
          {
            models: [
              {
                provider: "anthropic",
                id: "claude-sonnet-4-6",
                name: "Claude Sonnet 4.6",
                reasoning: true,
              },
            ],
          },
          { model: { provider: "anthropic", id: "claude-sonnet-4-6" } },
        ),
    });
    const cap = await ready.probeCapability();
    expect(cap.status).toBe("ready");
    expect(cap.models).toEqual(["anthropic/claude-sonnet-4-6"]);
  });

  it("streams text, tool activities, verifies gate & MCP env, and cleans up extension dir", async () => {
    const workDir = makeTempDir("zeke-pi-run-");
    const observedRequests: Array<Record<string, unknown>> = [];
    let capturedExtensionPath: string | null = null;
    let capturedMcpUrl: string | undefined;
    let capturedMcpToken: string | undefined;
    let observedGateConfirmed: unknown;
    const terminated = vi.fn<(graceMillis?: number) => Promise<void>>(async () => undefined);

    const adapter = makePiAdapter({
      discoveryDeps: {
        findBinary: () => "/usr/local/bin/pi",
        resolvedPath: () => "/usr/local/bin",
        execProbe: async () => ({ exitCode: 0, stdout: "0.87.1\n", stderr: "", timedOut: false }),
      },
      probeInventory: async () => ({
        models: [
          {
            id: "anthropic/claude-sonnet-4-6",
            label: "Claude Sonnet 4.6",
            description: "anthropic",
            isDefault: true,
            supportsEffort: true,
            supportedEfforts: ["low", "medium", "high"],
          },
        ],
        rawModels: [
          {
            provider: "anthropic",
            id: "claude-sonnet-4-6",
            name: "Claude Sonnet 4.6",
            reasoning: true,
            thinkingLevelMap: null,
          },
        ],
        activeModelSlug: "anthropic/claude-sonnet-4-6",
        authenticated: true,
      }),
      spawnPi: async ({ args, extraEnv }) => {
        const extIdx = args.indexOf("--extension");
        capturedExtensionPath = extIdx >= 0 ? (args[extIdx + 1] ?? null) : null;
        capturedMcpUrl = extraEnv[zekeStudioMcpUrlEnv];
        capturedMcpToken = extraEnv[zekeStudioMcpTokenEnv];
        const gateNonce = extraEnv[zekePiGateNonceEnv] ?? "";

        const stdin = new PassThrough();
        const stdout = new PassThrough();
        let inBuf = "";

        stdin.on("data", (chunk: Buffer) => {
          inBuf += chunk.toString("utf8");
          let nl = inBuf.indexOf("\n");
          while (nl !== -1) {
            const line = inBuf.slice(0, nl);
            inBuf = inBuf.slice(nl + 1);
            nl = inBuf.indexOf("\n");
            if (line.trim().length === 0) continue;
            const req = parseRecordLine(line);
            observedRequests.push(req);

            if (req.type === "get_state") {
              stdout.write(
                `${JSON.stringify({
                  id: req.id,
                  type: "response",
                  command: "get_state",
                  success: true,
                  data: { sessionFile: "/tmp/fake-pi-session.jsonl", sessionId: "sess-1" },
                })}\n`,
              );
            } else if (req.type === "get_available_models") {
              stdout.write(
                `${JSON.stringify({
                  id: req.id,
                  type: "response",
                  command: "get_available_models",
                  success: true,
                  data: {
                    models: [
                      {
                        provider: "anthropic",
                        id: "claude-sonnet-4-6",
                        name: "Claude Sonnet 4.6",
                        reasoning: true,
                      },
                    ],
                  },
                })}\n`,
              );
            } else if (req.type === "set_model" || req.type === "set_thinking_level") {
              stdout.write(
                `${JSON.stringify({
                  id: req.id,
                  type: "response",
                  command: req.type,
                  success: true,
                })}\n`,
              );
            } else if (req.type === "prompt") {
              stdout.write(
                `${JSON.stringify({
                  id: req.id,
                  type: "response",
                  command: "prompt",
                  success: true,
                })}\n`,
              );
              // Trigger a verified tool gate for `read` inside workDir.
              stdout.write(
                `${JSON.stringify({
                  type: "extension_ui_request",
                  id: "gate-1",
                  method: "confirm",
                  title: `${piGateTitlePrefix}${gateNonce}`,
                  message: JSON.stringify({
                    toolName: "read",
                    input: { path: path.join(workDir, "README.md") },
                    cwd: workDir,
                  }),
                })}\n`,
              );
            } else if (req.type === "extension_ui_response" && req.id === "gate-1") {
              observedGateConfirmed = req.confirmed;
              stdout.write(
                `${JSON.stringify({
                  type: "tool_execution_start",
                  toolCallId: "tc-1",
                  toolName: "read",
                  args: { path: "README.md" },
                })}\n`,
              );
              stdout.write(
                `${JSON.stringify({
                  type: "tool_execution_end",
                  toolCallId: "tc-1",
                  toolName: "read",
                  isError: false,
                })}\n`,
              );
              stdout.write(
                `${JSON.stringify({
                  type: "message_start",
                  message: { role: "assistant" },
                })}\n`,
              );
              stdout.write(
                `${JSON.stringify({
                  type: "message_update",
                  assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "All set." },
                })}\n`,
              );
              stdout.write(
                `${JSON.stringify({
                  type: "message_end",
                  message: { role: "assistant", stopReason: "stop" },
                })}\n`,
              );
              stdout.write(`${JSON.stringify({ type: "agent_end", willRetry: false })}\n`);
            }
          }
        });

        return { stdin, stdout, terminate: terminated };
      },
    });

    const { input, stub } = makeRunInput({
      workDir,
      target: makeRunTarget({ model: "anthropic/claude-sonnet-4-6", reasoningEffort: "high" }),
      documentOps: makeStubDocumentOps(),
    });
    const handle = await adapter.startRun(input);
    await handle.done;

    expect(stub.terminals).toEqual([{ status: "completed" }]);
    expect(observedGateConfirmed).toBe(true);
    expect(stub.texts.join("")).toBe("All set.");
    expect(stub.handOvers).toEqual([0]);
    expect(stub.activities).toHaveLength(2);
    expect(stub.activities[0]).toMatchObject({ kind: "file", status: "running" });
    expect(stub.activities[1]).toMatchObject({ kind: "file", status: "completed" });
    expect(stub.boundSessions).toHaveLength(1);
    expect(stub.boundSessions[0]?.nativeSessionRef).toBe("/tmp/fake-pi-session.jsonl");
    expect(observedRequests.some((r) => r.type === "set_model")).toBe(true);
    expect(
      observedRequests.some((r) => r.type === "set_thinking_level" && r.level === "high"),
    ).toBe(true);
    expect(capturedMcpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(capturedMcpToken?.length).toBeGreaterThanOrEqual(32);
    // Ephemeral extension directory must be cleaned up after completion.
    expect(capturedExtensionPath).not.toBeNull();
    expect(existsSync(capturedExtensionPath!)).toBe(false);
    expect(terminated).toHaveBeenCalled();
  });

  it("sends clear_queue and abort on cancel and fails fast on unexpected stdout close", async () => {
    const observedCancel: Array<string> = [];
    const adapter = makePiAdapter({
      discoveryDeps: {
        findBinary: () => "/usr/local/bin/pi",
        resolvedPath: () => "/usr/local/bin",
        execProbe: async () => ({ exitCode: 0, stdout: "0.87.1\n", stderr: "", timedOut: false }),
      },
      probeInventory: async () => ({
        models: [{ id: "default", label: "Pi default", description: null, supportsEffort: false }],
        rawModels: [],
        activeModelSlug: null,
        authenticated: true,
      }),
      spawnPi: async () => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        let buf = "";
        stdin.on("data", (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          let nl = buf.indexOf("\n");
          while (nl !== -1) {
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            nl = buf.indexOf("\n");
            if (!line.trim()) continue;
            const req = parseRecordLine(line);
            if (req.type === "get_state") {
              stdout.write(
                `${JSON.stringify({
                  id: req.id,
                  type: "response",
                  command: "get_state",
                  success: true,
                  data: { sessionId: "s-cancel" },
                })}\n`,
              );
            } else if (req.type === "prompt") {
              stdout.write(
                `${JSON.stringify({
                  id: req.id,
                  type: "response",
                  command: "prompt",
                  success: true,
                })}\n`,
              );
            } else if (req.type === "clear_queue" || req.type === "abort") {
              observedCancel.push(req.type);
              stdout.write(
                `${JSON.stringify({
                  id: req.id,
                  type: "response",
                  command: req.type,
                  success: true,
                })}\n`,
              );
            }
          }
        });
        return { stdin, stdout, terminate: async () => undefined };
      },
    });

    const { input, stub } = makeRunInput({ target: makeRunTarget({ model: "default" }) });
    const handle = await adapter.startRun(input);
    await new Promise((r) => setTimeout(r, 30));
    await handle.cancel("user_stop");
    await handle.done;

    expect(stub.terminals).toEqual([{ status: "cancelled" }]);
    expect(observedCancel).toContain("clear_queue");
    expect(observedCancel).toContain("abort");
  });

  it("emits pi_unexpected_exit immediately when stdout closes mid-turn", async () => {
    const adapter = makePiAdapter({
      discoveryDeps: {
        findBinary: () => "/usr/local/bin/pi",
        resolvedPath: () => "/usr/local/bin",
        execProbe: async () => ({ exitCode: 0, stdout: "0.87.1\n", stderr: "", timedOut: false }),
      },
      probeInventory: async () => ({
        models: [{ id: "default", label: "Pi default", description: null, supportsEffort: false }],
        rawModels: [],
        activeModelSlug: null,
        authenticated: true,
      }),
      spawnPi: async () => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        let buf = "";
        stdin.on("data", (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          let nl = buf.indexOf("\n");
          while (nl !== -1) {
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            nl = buf.indexOf("\n");
            if (!line.trim()) continue;
            const req = parseRecordLine(line);
            if (req.type === "get_state") {
              stdout.write(
                `${JSON.stringify({
                  id: req.id,
                  type: "response",
                  command: "get_state",
                  success: true,
                  data: { sessionId: "s-crash" },
                })}\n`,
              );
            } else if (req.type === "prompt") {
              stdout.write(
                `${JSON.stringify({
                  id: req.id,
                  type: "response",
                  command: "prompt",
                  success: true,
                })}\n`,
              );
              setTimeout(() => stdout.end(), 10);
            }
          }
        });
        return { stdin, stdout, terminate: async () => undefined };
      },
    });

    const { input, stub } = makeRunInput({ target: makeRunTarget({ model: "default" }) });
    const handle = await adapter.startRun(input);
    await handle.done;
    expect(stub.terminals[0]).toMatchObject({ status: "failed", errorCode: "pi_unexpected_exit" });
  });
});
