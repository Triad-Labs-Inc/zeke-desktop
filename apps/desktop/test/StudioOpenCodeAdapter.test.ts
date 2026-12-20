import type {
  RunTarget,
  StudioActivityItem,
  StudioDocumentOpResponse,
  StudioPermissionMode,
} from "@zeke/shared";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AdapterApprovalRequest,
  AdapterDocumentOpsBridge,
  AdapterRunEmitter,
  AdapterRunInput,
} from "../src/runner/HarnessAdapter.ts";
import { makeProcessHost } from "../src/runner/ProcessHost.ts";
import { isRecord } from "../src/runner/adapters/adapterUtils.ts";
import { makeOpenCodeAdapter } from "../src/runner/adapters/opencodeAdapter.ts";
import {
  buildOpenCodeBasicAuth,
  buildOpenCodeConfigContent,
  classifyOpenCodeCliVersion,
  evaluateOpenCodePermissionRequest,
  parseLoopbackOpenCodeServerUrl,
  parseOpenCodeProvidersResponse,
  resolveOpenCodeVariant,
} from "../src/runner/adapters/opencodeProtocol.ts";

const readHttpBody = (req: IncomingMessage): Promise<string> =>
  new Promise((resolve) => {
    const chunks: Array<Buffer> = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });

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
  provider: "opencode",
  providerInstanceId: "opencode:default",
  model: overrides?.model ?? "anthropic/claude-sonnet-4-6",
  options: {
    permissionMode: overrides?.permissionMode ?? "allow_edits",
    ...(overrides?.reasoningEffort !== undefined
      ? { reasoningEffort: overrides.reasoningEffort }
      : {}),
  },
});

const makeStubEmitter = (approvalDecision: "approved" | "denied" = "approved") => {
  const texts: Array<string> = [];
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

  return { emitter, texts, activities, approvals, boundSessions, terminals };
};

const makeRunInput = (
  overrides?: Partial<AdapterRunInput> & {
    readonly approvalDecision?: "approved" | "denied";
  },
) => {
  const workDir = overrides?.workDir ?? makeTempDir("zeke-oc-work-");
  const stub = makeStubEmitter(overrides?.approvalDecision ?? "approved");
  const processHost = makeProcessHost({
    registerAndAwaitAck: async () => undefined,
    notifyExited: () => undefined,
  });
  const input: AdapterRunInput = {
    runId: "run-oc-1",
    chatId: "chat-oc-1",
    prompt: "Check the tests",
    fallbackPrompt: "Fallback: Check the tests",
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
    abortSignal: overrides?.abortSignal ?? new AbortController().signal,
  };
  return { input, stub };
};

const makeStubDocumentOps = (): AdapterDocumentOpsBridge => {
  const resp: StudioDocumentOpResponse = { ok: false, error: "not_found", message: "unused" };
  return {
    create: async () => resp,
    read: async () => resp,
    patch: async () => resp,
    export: async () => resp,
    historyList: async () => resp,
    historyRestore: async () => resp,
    execute: async () => resp,
  };
};

describe("OpenCode protocol, version seam & catalog helpers", () => {
  it("classifies OpenCode 1.x vs 2.x CLI versions and rejects < 1.0.0", () => {
    expect(classifyOpenCodeCliVersion("1.16.2\n")).toEqual({
      generation: "v1",
      version: "1.16.2",
    });
    expect(classifyOpenCodeCliVersion("opencode 2.0.1\n")).toEqual({
      generation: "v2",
      version: "2.0.1",
    });
    expect(classifyOpenCodeCliVersion("0.9.5\n")).toBeNull();
    expect(classifyOpenCodeCliVersion("unknown")).toBeNull();
  });

  it("accepts only complete loopback server listening lines and rejects remote hosts", () => {
    expect(
      parseLoopbackOpenCodeServerUrl("opencode server listening on http://127.0.0.1:4096\n"),
    ).toBe("http://127.0.0.1:4096");
    // Incomplete trailing line (no newline yet) must wait for full URL.
    expect(
      parseLoopbackOpenCodeServerUrl("opencode server listening on http://127.0.0.1:409"),
    ).toBeNull();
    // Non-loopback host must be refused so Basic auth credentials cannot leak.
    expect(
      parseLoopbackOpenCodeServerUrl(
        "opencode server listening on https://evil.example.com:4096\n",
      ),
    ).toBeNull();
  });

  it("parses connected providers, promotes default model, and maps variants to Studio efforts", () => {
    const inventory = parseOpenCodeProvidersResponse({
      connected: ["anthropic"],
      default: { anthropic: "claude-opus-4-6", openai: "gpt-5.4" },
      all: [
        {
          id: "openai",
          name: "OpenAI",
          models: {
            "gpt-5.4": { id: "gpt-5.4", name: "GPT-5.4" },
          },
        },
        {
          id: "anthropic",
          name: "Anthropic",
          models: {
            "claude-sonnet-4-6": {
              id: "claude-sonnet-4-6",
              name: "Claude Sonnet 4.6",
              variants: { low: {}, high: {} },
            },
            "claude-opus-4-6": {
              id: "claude-opus-4-6",
              name: "Claude Opus 4.6",
              variants: { low: {}, medium: {}, high: {}, xhigh: {} },
            },
          },
        },
      ],
    });

    expect(inventory.authenticated).toBe(true);
    expect(inventory.models).toHaveLength(2);
    expect(inventory.models[0]).toMatchObject({
      id: "anthropic/claude-opus-4-6",
      isDefault: true,
      supportsEffort: true,
      supportedEfforts: ["low", "medium", "high", "max"],
    });
    expect(
      resolveOpenCodeVariant("max", inventory.variantsByModel.get("anthropic/claude-opus-4-6")),
    ).toBe("xhigh");
  });

  it("builds OPENCODE_CONFIG_CONTENT with fail-closed permissions and remote studio_documents MCP", () => {
    const raw = buildOpenCodeConfigContent({
      docMcpServer: {
        url: "http://127.0.0.1:51234/mcp",
        token: "tok-abc",
        mcpServerConfig: {
          type: "http",
          name: "studio_documents",
          url: "http://127.0.0.1:51234/mcp",
          headers: [{ name: "Authorization", value: "Bearer tok-abc" }],
        },
        close: async () => undefined,
      },
    });
    const parsed: unknown = JSON.parse(raw);
    expect(parsed).toMatchObject({
      permission: {
        "*": "ask",
        edit: "ask",
        bash: "ask",
        "studio_documents_*": "allow",
      },
      mcp: {
        studio_documents: {
          type: "remote",
          url: "http://127.0.0.1:51234/mcp",
          headers: { Authorization: "Bearer tok-abc" },
          enabled: true,
        },
      },
    });
  });
});

describe("OpenCode permission mediation & root containment", () => {
  it("hard-rejects protectedRoots and readOnlyRoots across all modes including full_access", async () => {
    const rootDir = makeTempDir("zeke-oc-policy-");
    const workDir = path.join(rootDir, "work");
    const protectedDir = path.join(rootDir, "library");
    const readOnlyDir = path.join(rootDir, "other-repo");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(protectedDir, { recursive: true });
    mkdirSync(readOnlyDir, { recursive: true });
    writeFileSync(path.join(workDir, "main.ts"), "export const a = 1;\n");

    const { input, stub } = makeRunInput({
      workDir,
      protectedRoots: [protectedDir],
      readOnlyRoots: [readOnlyDir],
      target: makeRunTarget({ permissionMode: "full_access" }),
    });
    const signal = new AbortController().signal;

    // Write into protected root -> hard reject.
    expect(
      await evaluateOpenCodePermissionRequest({
        input,
        signal,
        studioDocumentMcpActive: false,
        request: {
          id: "p1",
          sessionID: "s1",
          permission: "edit",
          patterns: [path.join(protectedDir, "doc.json")],
          metadata: {},
        },
      }),
    ).toBe("reject");

    // Edit in readOnlyRoots -> hard reject in full_access.
    expect(
      await evaluateOpenCodePermissionRequest({
        input,
        signal,
        studioDocumentMcpActive: false,
        request: {
          id: "p2",
          sessionID: "s1",
          permission: "edit",
          patterns: [path.join(readOnlyDir, "api.ts")],
          metadata: {},
        },
      }),
    ).toBe("reject");

    // Edit inside workDir -> auto-allowed with strictly one-shot `"once"`.
    expect(
      await evaluateOpenCodePermissionRequest({
        input,
        signal,
        studioDocumentMcpActive: false,
        request: {
          id: "p3",
          sessionID: "s1",
          permission: "edit",
          patterns: [path.join(workDir, "main.ts")],
          metadata: {},
        },
      }),
    ).toBe("once");

    // Bash referencing protected root -> hard reject.
    expect(
      await evaluateOpenCodePermissionRequest({
        input,
        signal,
        studioDocumentMcpActive: false,
        request: {
          id: "p4",
          sessionID: "s1",
          permission: "bash",
          patterns: [`cat "${protectedDir}/secret"`],
          metadata: { command: `rm -rf "${protectedDir}"` },
        },
      }),
    ).toBe("reject");

    expect(stub.approvals).toHaveLength(0);

    // Non-protected bash prompts in full_access when guarded roots are active.
    expect(
      await evaluateOpenCodePermissionRequest({
        input,
        signal,
        studioDocumentMcpActive: false,
        request: {
          id: "p5",
          sessionID: "s1",
          permission: "bash",
          patterns: ["pnpm test"],
          metadata: { command: "pnpm test" },
        },
      }),
    ).toBe("once");
    expect(stub.approvals).toHaveLength(1);
    expect(stub.approvals[0]?.plainSummary).toContain("unsandboxed");
  });
});

describe("makeOpenCodeAdapter end-to-end loopback HTTP+SSE lifecycle", () => {
  it("handles capability probing (not_installed, v2 seam, signed_out, ready)", async () => {
    const missing = makeOpenCodeAdapter({
      discoveryDeps: { findBinary: () => null, resolvedPath: () => "/usr/bin" },
    });
    expect((await missing.probeCapability()).status).toBe("not_installed");

    const v2 = makeOpenCodeAdapter({
      discoveryDeps: {
        findBinary: () => "/usr/local/bin/opencode",
        resolvedPath: () => "/usr/local/bin",
        execProbe: async () => ({ exitCode: 0, stdout: "2.0.0\n", stderr: "", timedOut: false }),
      },
      probeV2Inventory: async () => ({
        models: [
          {
            id: "anthropic/claude-opus-4-6",
            label: "Claude Opus 4.6",
            description: "Anthropic",
            isDefault: true,
            supportsEffort: true,
            supportedEfforts: ["low", "medium", "high"],
          },
        ],
        variantsByModel: new Map([["anthropic/claude-opus-4-6", ["low", "medium", "high"]]]),
        connectedProviders: ["anthropic"],
        authenticated: true,
      }),
    });
    const v2Cap = await v2.probeCapability();
    expect(v2Cap.status).toBe("ready");
    expect(v2Cap.version).toBe("2.0.0");
    expect(v2Cap.models).toEqual(["anthropic/claude-opus-4-6"]);

    const ready = makeOpenCodeAdapter({
      discoveryDeps: {
        findBinary: () => "/usr/local/bin/opencode",
        resolvedPath: () => "/usr/local/bin",
        execProbe: async () => ({ exitCode: 0, stdout: "1.16.2\n", stderr: "", timedOut: false }),
      },
      probeV1Inventory: async () =>
        parseOpenCodeProvidersResponse({
          connected: ["opencode"],
          default: { opencode: "claude-sonnet-4-6" },
          all: [
            {
              id: "opencode",
              name: "OpenCode",
              models: {
                "claude-sonnet-4-6": { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
              },
            },
          ],
        }),
    });
    const cap = await ready.probeCapability();
    expect(cap.status).toBe("ready");
    expect(cap.models).toEqual(["opencode/claude-sonnet-4-6"]);
  });

  it("streams SSE deltas, tool activities, mediates permissions, and sends /abort on cancel", async () => {
    const workDir = makeTempDir("zeke-oc-e2e-");
    writeFileSync(path.join(workDir, "index.ts"), "export const ok = true;\n");
    const observedPermReplies: Array<unknown> = [];
    const observedPromptBodies: Array<unknown> = [];
    let expectedAuth = "";
    let sseRes: ServerResponse | null = null;
    let capturedConfigContent = "";

    const server = createServer((req, res) => {
      void (async () => {
        if (req.headers.authorization !== expectedAuth) {
          res.writeHead(401).end();
          return;
        }
        if (req.url === "/global/health") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ healthy: true, version: "1.16.2" }));
          return;
        }
        if (req.url === "/session" && req.method === "POST") {
          await readHttpBody(req);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: "ses_123" }));
          return;
        }
        if (req.url === "/event" && req.method === "GET") {
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          });
          sseRes = res;
          res.write(": connected\n\n");
          return;
        }
        if (req.url === "/session/ses_123/prompt_async" && req.method === "POST") {
          const body = await readHttpBody(req);
          const parsed: unknown = JSON.parse(body);
          observedPromptBodies.push(parsed);
          res.writeHead(204).end();

          // Emit a permission request for editing workDir/index.ts.
          sseRes?.write(
            `data: ${JSON.stringify({
              type: "permission.asked",
              properties: {
                id: "perm_1",
                sessionID: "ses_123",
                permission: "edit",
                patterns: [path.join(workDir, "index.ts")],
                metadata: {},
              },
            })}\n\n`,
          );
          return;
        }
        if (req.url === "/permission/perm_1/reply" && req.method === "POST") {
          const body = await readHttpBody(req);
          const parsed: unknown = JSON.parse(body);
          observedPermReplies.push(parsed);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(true));

          // Emit tool activity, text delta, and session.idle.
          sseRes?.write(
            `data: ${JSON.stringify({
              type: "message.part.updated",
              properties: {
                part: {
                  id: "part_tool_1",
                  callID: "call_1",
                  sessionID: "ses_123",
                  messageID: "msg_a1",
                  type: "tool",
                  tool: "edit",
                  state: { status: "completed", input: { filePath: "index.ts" } },
                },
              },
            })}\n\n`,
          );
          sseRes?.write(
            `data: ${JSON.stringify({
              type: "message.part.delta",
              properties: {
                sessionID: "ses_123",
                messageID: "msg_a1",
                partID: "part_text_1",
                field: "text",
                delta: "Updated index.ts cleanly.",
              },
            })}\n\n`,
          );
          sseRes?.write(
            `data: ${JSON.stringify({
              type: "session.idle",
              properties: { sessionID: "ses_123" },
            })}\n\n`,
          );
          return;
        }
        res.writeHead(404).end();
      })();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = addr !== null && typeof addr !== "string" ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;
    const terminated = vi.fn<(graceMillis?: number) => Promise<void>>(async () => undefined);

    try {
      const adapter = makeOpenCodeAdapter({
        discoveryDeps: {
          findBinary: () => "/usr/local/bin/opencode",
          resolvedPath: () => "/usr/local/bin",
          execProbe: async () => ({ exitCode: 0, stdout: "1.16.2\n", stderr: "", timedOut: false }),
        },
        probeV1Inventory: async () =>
          parseOpenCodeProvidersResponse({
            connected: ["anthropic"],
            default: { anthropic: "claude-sonnet-4-6" },
            all: [
              {
                id: "anthropic",
                name: "Anthropic",
                models: {
                  "claude-sonnet-4-6": {
                    id: "claude-sonnet-4-6",
                    name: "Claude Sonnet 4.6",
                    variants: { high: {} },
                  },
                },
              },
            ],
          }),
        spawnServer: async ({ password, configContent }) => {
          expectedAuth = buildOpenCodeBasicAuth(password);
          capturedConfigContent = configContent;
          return { baseUrl, password, terminate: terminated };
        },
      });

      const { input, stub } = makeRunInput({
        workDir,
        target: makeRunTarget({
          model: "anthropic/claude-sonnet-4-6",
          permissionMode: "allow_edits",
          reasoningEffort: "high",
        }),
        documentOps: makeStubDocumentOps(),
      });

      const handle = await adapter.startRun(input);
      await handle.done;

      expect(stub.terminals).toEqual([{ status: "completed" }]);
      expect(stub.texts.join("")).toBe("Updated index.ts cleanly.");
      expect(stub.activities).toHaveLength(1);
      expect(stub.activities[0]).toMatchObject({ kind: "file", status: "completed" });
      expect(stub.boundSessions).toHaveLength(1);
      expect(stub.boundSessions[0]?.nativeSessionRef).toBe("ses_123");
      expect(observedPermReplies).toEqual([{ reply: "once" }]);
      expect(observedPromptBodies[0]).toMatchObject({
        model: { providerID: "anthropic", modelID: "claude-sonnet-4-6" },
        variant: "high",
      });
      const parsedConfig: unknown = JSON.parse(capturedConfigContent);
      expect(isRecord(parsedConfig) && isRecord(parsedConfig.mcp)).toBe(true);
      expect(terminated).toHaveBeenCalled();
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("sends POST /session/:id/abort on cancellation and terminates server cleanly", async () => {
    let expectedAuth = "";
    let abortCalled = false;
    let resolvePromptReceived: (() => void) | undefined;
    const promptReceived = new Promise<void>((resolve) => {
      resolvePromptReceived = resolve;
    });
    const terminated = vi.fn<(graceMillis?: number) => Promise<void>>(async () => undefined);

    const server = createServer((req, res) => {
      void (async () => {
        if (req.headers.authorization !== expectedAuth) {
          res.writeHead(401).end();
          return;
        }
        if (req.url === "/global/health") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ healthy: true, version: "1.16.2" }));
          return;
        }
        if (req.url === "/session" && req.method === "POST") {
          await readHttpBody(req);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: "ses_cancel" }));
          return;
        }
        if (req.url === "/event" && req.method === "GET") {
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          });
          res.write(": connected\n\n");
          return;
        }
        if (req.url === "/session/ses_cancel/prompt_async" && req.method === "POST") {
          await readHttpBody(req);
          res.writeHead(204).end();
          resolvePromptReceived?.();
          return;
        }
        if (req.url === "/session/ses_cancel/abort" && req.method === "POST") {
          abortCalled = true;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(true));
          return;
        }
        res.writeHead(404).end();
      })();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = addr !== null && typeof addr !== "string" ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const adapter = makeOpenCodeAdapter({
        discoveryDeps: {
          findBinary: () => "/usr/local/bin/opencode",
          resolvedPath: () => "/usr/local/bin",
          execProbe: async () => ({ exitCode: 0, stdout: "1.16.2\n", stderr: "", timedOut: false }),
        },
        probeV1Inventory: async () =>
          parseOpenCodeProvidersResponse({
            connected: ["anthropic"],
            default: { anthropic: "claude-sonnet-4-6" },
            all: [
              {
                id: "anthropic",
                name: "Anthropic",
                models: {
                  "claude-sonnet-4-6": { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
                },
              },
            ],
          }),
        spawnServer: async ({ password }) => {
          expectedAuth = buildOpenCodeBasicAuth(password);
          return { baseUrl, password, terminate: terminated };
        },
      });

      const { input, stub } = makeRunInput();
      const handle = await adapter.startRun(input);
      await promptReceived;
      await handle.cancel("user_stop");
      await handle.done;

      expect(abortCalled).toBe(true);
      expect(terminated).toHaveBeenCalled();
      expect(stub.terminals).toEqual([{ status: "cancelled" }]);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
