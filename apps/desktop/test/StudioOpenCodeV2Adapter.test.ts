import type { RunTarget, StudioActivityItem, StudioPermissionMode } from "@zeke/shared";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AdapterApprovalRequest,
  AdapterRunEmitter,
  AdapterRunInput,
} from "../src/runner/HarnessAdapter.ts";
import { makeProcessHost } from "../src/runner/ProcessHost.ts";
import { makeOpenCodeAdapter } from "../src/runner/adapters/opencodeAdapter.ts";
import { buildOpenCodeBasicAuth } from "../src/runner/adapters/opencodeProtocol.ts";
import {
  buildOpenCode2Env,
  consumeOpenCode2SseStream,
  createOpenCode2StreamState,
  handleOpenCode2SseEvent,
  parseOpenCode2Catalog,
  parseOpenCode2PermissionRequest,
  verifyOpenCode2Info,
} from "../src/runner/adapters/opencodeV2Protocol.ts";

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
  model: overrides?.model ?? "anthropic/claude-opus-4-6",
  options: {
    permissionMode: overrides?.permissionMode ?? "allow_edits",
    ...(overrides?.reasoningEffort !== undefined
      ? { reasoningEffort: overrides.reasoningEffort }
      : {}),
  },
});

const makeStubEmitter = () => {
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
      return { decision: "approved", decisionNote: null };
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

const makeRunInput = (overrides?: Partial<AdapterRunInput>) => {
  const workDir = overrides?.workDir ?? makeTempDir("zeke-oc2-work-");
  const stub = makeStubEmitter();
  const processHost = makeProcessHost({
    registerAndAwaitAck: async () => undefined,
    notifyExited: () => undefined,
  });
  const input: AdapterRunInput = {
    runId: "run-oc2-1",
    chatId: "chat-oc2-1",
    prompt: "Run checks",
    fallbackPrompt: "Fallback: Run checks",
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
    abortSignal: overrides?.abortSignal ?? new AbortController().signal,
  };
  return { input, stub };
};

describe("OpenCode 2.x protocol helpers", () => {
  it("sets OPENCODE_PASSWORD and strips inherited 1.x OPENCODE_SERVER_PASSWORD", () => {
    const env = buildOpenCode2Env({
      baseEnv: { OPENCODE_SERVER_PASSWORD: "old-v1-password" },
      password: "new-v2-password",
      configContent: "{}",
      configDirEnvKey: "OPENCODE_CONFIG_DIR",
      configDir: null,
    });
    expect(env.OPENCODE_PASSWORD).toBe("new-v2-password");
    expect(env.OPENCODE_SERVER_PASSWORD).toBeUndefined();
    expect(env.OPENCODE_CONFIG_CONTENT).toBe("{}");
  });

  it("parses /api/model + /api/provider + /api/model/default and skips >200-char IDs", () => {
    const inventory = parseOpenCode2Catalog(
      {
        data: [
          {
            providerID: "p".repeat(120),
            id: "m".repeat(120),
            name: "Too Long",
            variants: [],
          },
          {
            providerID: "openai",
            id: "gpt-5.4",
            name: "GPT-5.4",
            variants: [{ id: "low" }, { id: "high" }],
          },
          {
            providerID: "anthropic",
            id: "claude-opus-4-6",
            name: "Claude Opus 4.6",
            variants: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }],
          },
        ],
      },
      {
        data: [
          { id: "anthropic", name: "Anthropic" },
          { id: "openai", name: "OpenAI" },
        ],
      },
      {
        data: { providerID: "anthropic", id: "claude-opus-4-6" },
      },
    );

    expect(inventory.authenticated).toBe(true);
    expect(inventory.models).toHaveLength(2);
    expect(inventory.models[0]).toMatchObject({
      id: "anthropic/claude-opus-4-6",
      description: "Anthropic",
      isDefault: true,
      supportsEffort: true,
      supportedEfforts: ["low", "medium", "high", "max"],
    });

    // A 190-character model ID under a short provider fits <=200 chars and must NOT be truncated.
    const longButValidModelId = "m".repeat(190);
    const exactCatalog = parseOpenCode2Catalog({
      data: [{ providerID: "p", id: longButValidModelId, name: "Exact Long", variants: [] }],
    });
    expect(exactCatalog.models.map((m) => m.id)).toEqual([`p/${longButValidModelId}`]);
  });

  it("caps repeated empty SSE data lines so malformed streams cannot grow unboundedly", async () => {
    const encoder = new TextEncoder();
    const received: Array<{ readonly type: string }> = [];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        // 400 empty `data:\n` lines exceed a 128-byte cap and must be dropped cleanly.
        controller.enqueue(encoder.encode(`${"data:\n".repeat(400)}\n`));
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({ type: "session.execution.succeeded", data: {} })}\n\n`,
          ),
        );
        controller.close();
      },
    });
    await consumeOpenCode2SseStream({
      body,
      signal: new AbortController().signal,
      maxEventBytes: 128,
      onEvent: (event) => received.push({ type: event.type }),
    });
    expect(received).toEqual([{ type: "session.execution.succeeded" }]);
  });

  it("clears retry error on session.retry.scheduled and normalizes v2 permission requests", () => {
    const stub = makeStubEmitter();
    const state = createOpenCode2StreamState("ses_v2");
    handleOpenCode2SseEvent(
      stub.emitter,
      {
        type: "session.execution.failed",
        data: { sessionID: "ses_v2", error: { message: "transient 502" } },
      },
      state,
    );
    expect(state.turnErrorMessage).toBe("transient 502");
    handleOpenCode2SseEvent(
      stub.emitter,
      { type: "session.retry.scheduled", data: { sessionID: "ses_v2" } },
      state,
    );
    expect(state.turnErrorMessage).toBeNull();

    expect(
      parseOpenCode2PermissionRequest({
        id: "per_1",
        sessionID: "ses_v2",
        action: "edit",
        resources: ["/repo/a.ts"],
      }),
    ).toEqual({
      id: "per_1",
      sessionID: "ses_v2",
      permission: "edit",
      patterns: ["/repo/a.ts"],
      metadata: {},
    });
  });

  it("rejects 1.x text/html SPA responses on /api/info verification", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<!doctype html><html></html>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = addr !== null && typeof addr !== "string" ? addr.port : 0;
    try {
      const info = await verifyOpenCode2Info({
        baseUrl: `http://127.0.0.1:${port}`,
        password: "secret",
      });
      expect(info).toBeNull();
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("makeOpenCodeAdapter OpenCode 2.x end-to-end lifecycle", () => {
  it("dispatches v2 generation over /api/* endpoints, mediates protected-root permissions, and streams events", async () => {
    const rootDir = makeTempDir("zeke-oc2-e2e-");
    const workDir = path.join(rootDir, "work");
    const protectedDir = path.join(rootDir, "library");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(protectedDir, { recursive: true });
    writeFileSync(path.join(workDir, "app.ts"), "export const v = 2;\n");

    let expectedAuth = "";
    let sseRes: ServerResponse | null = null;
    let capturedGeneration: string | null = null;
    const permReplies = new Map<string, unknown>();

    const server = createServer((req, res) => {
      void (async () => {
        if (req.headers.authorization !== expectedAuth) {
          res.writeHead(401).end();
          return;
        }
        if (req.url === "/api/info" && req.method === "GET") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ version: "2.1.0", pid: 4242 }));
          return;
        }
        if (req.url === "/api/session" && req.method === "POST") {
          await readHttpBody(req);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: "ses_v2_99" }));
          return;
        }
        if (req.url === "/api/event" && req.method === "GET") {
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          });
          sseRes = res;
          res.write(": ok\n\n");
          return;
        }
        if (req.url === "/api/session/ses_v2_99/prompt" && req.method === "POST") {
          await readHttpBody(req);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: { accepted: true } }));

          // 1. Permission targeting protected root -> must be hard-rejected.
          sseRes?.write(
            `data: ${JSON.stringify({
              type: "permission.requested",
              data: {
                id: "per_bad",
                sessionID: "ses_v2_99",
                action: "edit",
                resources: [path.join(protectedDir, "deck.json")],
              },
            })}\n\n`,
          );
          // 2. Permission targeting workDir -> auto-allowed with `"once"`.
          sseRes?.write(
            `data: ${JSON.stringify({
              type: "permission.requested",
              data: {
                id: "per_good",
                sessionID: "ses_v2_99",
                action: "edit",
                resources: [path.join(workDir, "app.ts")],
              },
            })}\n\n`,
          );
          return;
        }
        if (
          req.url === "/api/session/ses_v2_99/permission/request/per_bad/reply" &&
          req.method === "POST"
        ) {
          permReplies.set("per_bad", JSON.parse(await readHttpBody(req)));
          res.writeHead(204).end();
          return;
        }
        if (
          req.url === "/api/session/ses_v2_99/permission/request/per_good/reply" &&
          req.method === "POST"
        ) {
          permReplies.set("per_good", JSON.parse(await readHttpBody(req)));
          res.writeHead(204).end();

          sseRes?.write(
            `data: ${JSON.stringify({
              type: "session.tool.input.started",
              data: { sessionID: "ses_v2_99", id: "tool_1", name: "edit" },
            })}\n\n`,
          );
          sseRes?.write(
            `data: ${JSON.stringify({
              type: "session.tool.called",
              data: { sessionID: "ses_v2_99", id: "tool_1", input: { filePath: "app.ts" } },
            })}\n\n`,
          );
          sseRes?.write(
            `data: ${JSON.stringify({
              type: "session.tool.success",
              data: { sessionID: "ses_v2_99", id: "tool_1" },
            })}\n\n`,
          );
          sseRes?.write(
            `data: ${JSON.stringify({
              type: "session.text.delta",
              data: { sessionID: "ses_v2_99", id: "txt_1", delta: "OpenCode 2.x finished!" },
            })}\n\n`,
          );
          sseRes?.write(
            `data: ${JSON.stringify({
              type: "session.execution.succeeded",
              data: { sessionID: "ses_v2_99" },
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
          execProbe: async () => ({ exitCode: 0, stdout: "2.1.0\n", stderr: "", timedOut: false }),
        },
        probeV2Inventory: async () =>
          parseOpenCode2Catalog(
            {
              data: [
                {
                  providerID: "anthropic",
                  id: "claude-opus-4-6",
                  name: "Claude Opus 4.6",
                  variants: [{ id: "high" }],
                },
              ],
            },
            { data: [{ id: "anthropic", name: "Anthropic" }] },
            { data: { providerID: "anthropic", id: "claude-opus-4-6" } },
          ),
        spawnServer: async ({ generation, password }) => {
          capturedGeneration = generation;
          expectedAuth = buildOpenCodeBasicAuth(password);
          return { baseUrl, password, terminate: terminated };
        },
      });

      const { input, stub } = makeRunInput({
        workDir,
        protectedRoots: [protectedDir],
        target: makeRunTarget({ permissionMode: "allow_edits", reasoningEffort: "high" }),
      });

      const handle = await adapter.startRun(input);
      await handle.done;

      expect(capturedGeneration).toBe("v2");
      expect(stub.terminals).toEqual([{ status: "completed" }]);
      expect(stub.texts.join("")).toBe("OpenCode 2.x finished!");
      expect(stub.activities.at(-1)).toMatchObject({ kind: "file", status: "completed" });
      expect(stub.boundSessions[0]?.nativeSessionRef).toBe("ses_v2_99");
      expect(permReplies.get("per_bad")).toEqual({ reply: "reject" });
      expect(permReplies.get("per_good")).toEqual({ reply: "once" });
      expect(terminated).toHaveBeenCalled();
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("applies updated model and variant on resumed OpenCode 2.x sessions before submitting prompt", async () => {
    let expectedAuth = "";
    let sseRes: ServerResponse | null = null;
    const switchedModelPayloads: Array<unknown> = [];

    const server = createServer((req, res) => {
      void (async () => {
        if (req.headers.authorization !== expectedAuth) {
          res.writeHead(401).end();
          return;
        }
        if (req.url === "/api/info" && req.method === "GET") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ version: "2.1.0", pid: 4242 }));
          return;
        }
        if (req.url === "/api/session/ses_existing" && req.method === "GET") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: "ses_existing" }));
          return;
        }
        if (req.url === "/api/session/ses_existing/model" && req.method === "POST") {
          switchedModelPayloads.push(JSON.parse(await readHttpBody(req)));
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (req.url === "/api/event" && req.method === "GET") {
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          });
          sseRes = res;
          res.write(": ok\n\n");
          return;
        }
        if (req.url === "/api/session/ses_existing/prompt" && req.method === "POST") {
          await readHttpBody(req);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: { accepted: true } }));
          sseRes?.write(
            `data: ${JSON.stringify({
              type: "session.text.delta",
              data: { sessionID: "ses_existing", id: "t1", delta: "Switched." },
            })}\n\n`,
          );
          sseRes?.write(
            `data: ${JSON.stringify({
              type: "session.execution.succeeded",
              data: { sessionID: "ses_existing" },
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

    try {
      const adapter = makeOpenCodeAdapter({
        discoveryDeps: {
          findBinary: () => "/usr/local/bin/opencode",
          resolvedPath: () => "/usr/local/bin",
          execProbe: async () => ({ exitCode: 0, stdout: "2.1.0\n", stderr: "", timedOut: false }),
        },
        probeV2Inventory: async () =>
          parseOpenCode2Catalog({
            data: [
              {
                providerID: "openai",
                id: "gpt-5.4",
                name: "GPT-5.4",
                variants: [{ id: "high" }],
              },
            ],
          }),
        spawnServer: async ({ password }) => {
          expectedAuth = buildOpenCodeBasicAuth(password);
          return { baseUrl, password, terminate: async () => undefined };
        },
      });

      const { input, stub } = makeRunInput({
        nativeSessionRef: "ses_existing",
        providerSessionId: "ps-1",
        target: makeRunTarget({ model: "openai/gpt-5.4", reasoningEffort: "high" }),
      });
      const handle = await adapter.startRun(input);
      await handle.done;

      expect(stub.terminals).toEqual([{ status: "completed" }]);
      expect(switchedModelPayloads).toEqual([
        { model: { providerID: "openai", id: "gpt-5.4", variant: "high" } },
      ]);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
