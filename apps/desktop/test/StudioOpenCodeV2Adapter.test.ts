import {
  type RunTarget,
  type StudioActivityItem,
  type StudioDocumentOpResponse,
  studioDocumentToolSchemas,
  type StudioPermissionMode,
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
import { makeOpenCodeAdapter } from "../src/runner/adapters/opencodeAdapter.ts";
import {
  buildOpenCodeBasicAuth,
  evaluateOpenCodePermissionRequest,
} from "../src/runner/adapters/opencodeProtocol.ts";
import {
  buildOpenCode2Env,
  buildOpenCode2PermissionRuleset,
  consumeOpenCode2SseStream,
  createOpenCode2StreamState,
  handleOpenCode2SseEvent,
  OpenCode2SilentStreamError,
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

const makeStubEmitter = (approvalDecision: "approved" | "denied" = "approved") => {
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

const makeRunInput = (
  overrides?: Partial<AdapterRunInput> & { readonly approvalDecision?: "approved" | "denied" },
) => {
  const workDir = overrides?.workDir ?? makeTempDir("zeke-oc2-work-");
  const stub = makeStubEmitter(overrides?.approvalDecision);
  const processHost = makeProcessHost({
    registerAndAwaitAck: async () => undefined,
    notifyExited: () => undefined,
  });
  const input: AdapterRunInput = {
    runId: overrides?.runId ?? "run-oc2-1",
    chatId: overrides?.chatId ?? "chat-oc2-1",
    prompt: overrides?.prompt ?? "Run checks",
    fallbackPrompt: overrides?.fallbackPrompt ?? "Fallback: Run checks",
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

const makeV2ServerInfo = (baseUrl: string) => ({
  version: "2.2.6",
  pid: 4242,
  hostname: "localhost",
  urls: [baseUrl],
  paths: { tmp: "/tmp" },
});

const makeV2SessionInfo = (
  id: string,
  directory: string,
  model?: { readonly providerID: string; readonly id: string; readonly variant?: string },
) => ({
  id,
  projectID: "proj_1",
  location: { directory },
  ...(model !== undefined ? { model } : {}),
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: Date.now(), updated: Date.now() },
});

const makeV2InboxUser = (sessionID: string, text: string) => ({
  id: "msg_user_1",
  type: "user",
  sessionID,
  payload: { text },
  delivery: "queue",
  time: { created: Date.now() },
});

const isStudioRule = (rule: unknown) => JSON.stringify(rule).includes("studio_documents_");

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

  it("builds v2 { action, resource, effect } permission ruleset with shell/edit mediation", () => {
    const rules = buildOpenCode2PermissionRuleset(["studio_documents_zeke_current_thread"]);
    expect(rules).toContainEqual({ action: "*", resource: "*", effect: "ask" });
    expect(rules).toContainEqual({ action: "shell", resource: "*", effect: "ask" });
    expect(rules).toContainEqual({ action: "edit", resource: "*", effect: "ask" });
    expect(rules).toContainEqual({ action: "external_directory", resource: "*", effect: "ask" });
    expect(rules.filter(({ action }) => action.startsWith("studio_documents"))).toEqual([
      { action: "studio_documents_zeke_current_thread", resource: "*", effect: "allow" },
    ]);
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

  it("fails with OpenCode2SilentStreamError when no heartbeats or events arrive within the timeout", async () => {
    const body = new ReadableStream<Uint8Array>({
      start() {
        // Never enqueue anything so the silent stream timeout triggers.
      },
    });
    await expect(
      consumeOpenCode2SseStream({
        body,
        signal: new AbortController().signal,
        silentTimeoutMillis: 40,
        onEvent: () => undefined,
      }),
    ).rejects.toBeInstanceOf(OpenCode2SilentStreamError);
  });

  it("deduplicates text blocks by (assistantMessageID, ordinal) without collapsing onto default", () => {
    const stub = makeStubEmitter();
    const state = createOpenCode2StreamState("ses_v2");

    // Part 0 arrives via delta + ended -> ended must not duplicate.
    handleOpenCode2SseEvent(
      stub.emitter,
      {
        type: "session.text.delta",
        data: { sessionID: "ses_v2", assistantMessageID: "msg_1", ordinal: 0, delta: "First " },
      },
      state,
    );
    handleOpenCode2SseEvent(
      stub.emitter,
      {
        type: "session.text.ended",
        data: { sessionID: "ses_v2", assistantMessageID: "msg_1", ordinal: 0, text: "First " },
      },
      state,
    );
    // Part 1 arrives only via ended (no delta) -> must still emit!
    handleOpenCode2SseEvent(
      stub.emitter,
      {
        type: "session.text.ended",
        data: { sessionID: "ses_v2", assistantMessageID: "msg_1", ordinal: 1, text: "Second." },
      },
      state,
    );

    expect(stub.texts).toEqual(["First ", "Second."]);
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

describe("makeOpenCodeAdapter OpenCode 2.x SDK & shared server lifecycle", () => {
  it("speaks real OpenCode 2.x routes/schemas, mediates permission.asked, cancels forms, and wires MCP", async () => {
    const rootDir = makeTempDir("zeke-oc2-e2e-");
    const workDir = path.join(rootDir, "work");
    const protectedDir = path.join(rootDir, "library");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(protectedDir, { recursive: true });
    writeFileSync(path.join(workDir, "app.ts"), "export const v = 2;\n");

    let expectedAuth = "";
    let sseRes: ServerResponse | null = null;
    let capturedGeneration: string | null = null;
    let capturedCreateBody: unknown = null;
    let capturedPromptBody: unknown = null;
    const permReplies = new Map<string, unknown>();
    const cancelledForms: Array<{ readonly formId: string; readonly body: unknown }> = [];
    const mcpOps: Array<string> = [];

    const server = createServer((req, res) => {
      void (async () => {
        if (req.headers.authorization !== expectedAuth) {
          res.writeHead(401).end();
          return;
        }
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const pathname = url.pathname;

        if (pathname === "/api/info" && req.method === "GET") {
          const addr = server.address();
          const port = addr !== null && typeof addr !== "string" ? addr.port : 0;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(makeV2ServerInfo(`http://127.0.0.1:${port}`)));
          return;
        }
        if (pathname === "/api/experimental/mcp/studio_documents" && req.method === "PUT") {
          const body: unknown = JSON.parse(await readHttpBody(req));
          mcpOps.push(`add:${JSON.stringify(body)}`);
          res.writeHead(204).end();
          return;
        }
        if (
          pathname === "/api/experimental/mcp/studio_documents/connect" &&
          req.method === "POST"
        ) {
          mcpOps.push("connect");
          res.writeHead(204).end();
          return;
        }
        if (pathname === "/api/experimental/mcp/studio_documents" && req.method === "DELETE") {
          mcpOps.push("remove");
          res.writeHead(204).end();
          return;
        }
        if (pathname === "/api/session" && req.method === "POST") {
          capturedCreateBody = JSON.parse(await readHttpBody(req));
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: makeV2SessionInfo("ses_v2_99", path.resolve(workDir)) }));
          return;
        }
        if (pathname === "/api/event" && req.method === "GET") {
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          });
          sseRes = res;
          res.write(": heartbeat\n\n");
          return;
        }
        if (pathname === "/api/session/ses_v2_99/prompt" && req.method === "POST") {
          capturedPromptBody = JSON.parse(await readHttpBody(req));
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: makeV2InboxUser("ses_v2_99", "Run checks") }));

          // 1. Permission targeting protected root -> hard-rejected WITH message.
          sseRes?.write(
            `data: ${JSON.stringify({
              type: "permission.asked",
              data: {
                id: "per_bad",
                sessionID: "ses_v2_99",
                action: "edit",
                resources: [path.join(protectedDir, "deck.json")],
              },
            })}\n\n`,
          );
          // 2. Interactive form -> cancelled via DELETE /api/session/:id/form/:formId.
          sseRes?.write(
            `data: ${JSON.stringify({
              type: "form.created",
              data: {
                form: {
                  id: "frm_1",
                  sessionID: "ses_v2_99",
                  title: "Question",
                  fields: [{ key: "choice", type: "text" }],
                },
              },
            })}\n\n`,
          );
          // 3. Permission targeting workDir -> auto-allowed with decision: "once".
          sseRes?.write(
            `data: ${JSON.stringify({
              type: "permission.asked",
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
        if (pathname === "/api/session/ses_v2_99/form/frm_1" && req.method === "DELETE") {
          const raw = await readHttpBody(req);
          cancelledForms.push({
            formId: "frm_1",
            body: raw.length > 0 ? JSON.parse(raw) : null,
          });
          res.writeHead(204).end();
          return;
        }
        if (
          pathname === "/api/session/ses_v2_99/permission/per_bad/reply" &&
          req.method === "POST"
        ) {
          permReplies.set("per_bad", JSON.parse(await readHttpBody(req)));
          res.writeHead(204).end();
          return;
        }
        if (
          pathname === "/api/session/ses_v2_99/permission/per_good/reply" &&
          req.method === "POST"
        ) {
          permReplies.set("per_good", JSON.parse(await readHttpBody(req)));
          res.writeHead(204).end();

          sseRes?.write(
            `data: ${JSON.stringify({
              type: "session.tool.input.started",
              data: {
                sessionID: "ses_v2_99",
                assistantMessageID: "msg_a1",
                id: "tool_1",
                name: "edit",
              },
            })}\n\n`,
          );
          sseRes?.write(
            `data: ${JSON.stringify({
              type: "session.tool.called",
              data: {
                sessionID: "ses_v2_99",
                assistantMessageID: "msg_a1",
                id: "tool_1",
                input: { filePath: "app.ts" },
                executed: true,
              },
            })}\n\n`,
          );
          sseRes?.write(
            `data: ${JSON.stringify({
              type: "session.tool.success",
              data: {
                sessionID: "ses_v2_99",
                assistantMessageID: "msg_a1",
                id: "tool_1",
                content: [{ type: "text", text: "ok" }],
              },
            })}\n\n`,
          );
          sseRes?.write(
            `data: ${JSON.stringify({
              type: "session.text.delta",
              data: {
                sessionID: "ses_v2_99",
                assistantMessageID: "msg_a1",
                ordinal: 0,
                delta: "OpenCode 2.x finished!",
              },
            })}\n\n`,
          );
          sseRes?.write(
            `data: ${JSON.stringify({
              type: "session.text.ended",
              data: {
                sessionID: "ses_v2_99",
                assistantMessageID: "msg_a1",
                ordinal: 0,
                text: "OpenCode 2.x finished!",
              },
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

    const adapter = makeOpenCodeAdapter({
      v2IdleCloseMillis: 60_000,
      discoveryDeps: {
        findBinary: () => "/usr/local/bin/opencode",
        resolvedPath: () => "/usr/local/bin",
        execProbe: async () => ({ exitCode: 0, stdout: "2.2.6\n", stderr: "", timedOut: false }),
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

    try {
      const { input, stub } = makeRunInput({
        workDir,
        protectedRoots: [protectedDir],
        documentOps: makeStubDocumentOps(),
        target: makeRunTarget({ permissionMode: "allow_edits", reasoningEffort: "high" }),
      });

      const handle = await adapter.startRun(input);
      await handle.done;

      expect(capturedGeneration).toBe("v2");
      expect(stub.terminals).toEqual([{ status: "completed" }]);
      expect(stub.texts.join("")).toBe("OpenCode 2.x finished!");
      expect(stub.handOvers).toEqual([0]);
      expect(stub.activities.at(-1)).toMatchObject({ kind: "file", status: "completed" });
      expect(stub.boundSessions[0]?.nativeSessionRef).toBe("ses_v2_99");

      // Verify exact v2 wire payloads.
      expect(capturedCreateBody).toMatchObject({
        location: { directory: path.resolve(workDir) },
        model: { providerID: "anthropic", id: "claude-opus-4-6", variant: "high" },
      });
      const createdPermissions =
        capturedCreateBody !== null &&
        typeof capturedCreateBody === "object" &&
        "permissions" in capturedCreateBody &&
        Array.isArray(capturedCreateBody.permissions)
          ? capturedCreateBody.permissions
          : [];
      expect(createdPermissions).toContainEqual({ action: "shell", resource: "*", effect: "ask" });
      expect(createdPermissions).toContainEqual({ action: "edit", resource: "*", effect: "ask" });
      expect(createdPermissions.filter(isStudioRule)).toEqual(
        studioDocumentToolSchemas.map(({ name }) => ({
          action: `studio_documents_${name}`,
          resource: "*",
          effect: "allow",
        })),
      );
      expect(capturedPromptBody).toMatchObject({ text: "Run checks" });
      const badReply = permReplies.get("per_bad");
      expect(badReply).toMatchObject({ decision: "reject" });
      expect(
        badReply !== null &&
          typeof badReply === "object" &&
          "message" in badReply &&
          typeof badReply.message === "string" &&
          badReply.message.length > 0,
      ).toBe(true);
      expect(permReplies.get("per_good")).toMatchObject({ decision: "once" });
      expect(cancelledForms).toHaveLength(1);
      expect(cancelledForms[0]?.formId).toBe("frm_1");
      expect(mcpOps[0]).toContain('"oauth":false');
      expect(mcpOps).toContain("connect");
      expect(mcpOps).toContain("remove");

      // Shared daemon stays warm until idle TTL or dispose().
      expect(terminated).not.toHaveBeenCalled();
      adapter.dispose?.();
      await vi.waitFor(() => expect(terminated).toHaveBeenCalledTimes(1));
    } finally {
      adapter.dispose?.();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("reuses one pooled v2 daemon across turns, updates permissions/model on resume, and closes after idle TTL", async () => {
    const workDir = makeTempDir("zeke-oc2-resume-");
    let expectedAuth = "";
    let sseRes: ServerResponse | null = null;
    const switchedModelPayloads: Array<unknown> = [];
    const updatedSessionPayloads: Array<unknown> = [];
    let spawnCount = 0;

    const server = createServer((req, res) => {
      void (async () => {
        if (req.headers.authorization !== expectedAuth) {
          res.writeHead(401).end();
          return;
        }
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const pathname = url.pathname;
        if (pathname === "/api/info" && req.method === "GET") {
          const addr = server.address();
          const port = addr !== null && typeof addr !== "string" ? addr.port : 0;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(makeV2ServerInfo(`http://127.0.0.1:${port}`)));
          return;
        }
        if (pathname === "/api/session/ses_existing" && req.method === "GET") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              data: makeV2SessionInfo("ses_existing", path.resolve(workDir), {
                providerID: "anthropic",
                id: "claude-opus-4-6",
              }),
            }),
          );
          return;
        }
        if (pathname === "/api/session/ses_existing" && req.method === "PATCH") {
          updatedSessionPayloads.push(JSON.parse(await readHttpBody(req)));
          res.writeHead(204).end();
          return;
        }
        if (pathname === "/api/session/ses_existing/model" && req.method === "POST") {
          switchedModelPayloads.push(JSON.parse(await readHttpBody(req)));
          res.writeHead(204).end();
          return;
        }
        if (pathname === "/api/event" && req.method === "GET") {
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          });
          sseRes = res;
          res.write(": heartbeat\n\n");
          return;
        }
        if (pathname === "/api/session/ses_existing/prompt" && req.method === "POST") {
          const parsedBody: unknown = JSON.parse(await readHttpBody(req));
          const promptText =
            parsedBody !== null &&
            typeof parsedBody === "object" &&
            "text" in parsedBody &&
            typeof parsedBody.text === "string"
              ? parsedBody.text
              : "";
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: makeV2InboxUser("ses_existing", promptText) }));
          sseRes?.write(
            `data: ${JSON.stringify({
              type: "session.text.delta",
              data: {
                sessionID: "ses_existing",
                assistantMessageID: "msg_2",
                ordinal: 0,
                delta: `Echo:${promptText}`,
              },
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
    const terminated = vi.fn<(graceMillis?: number) => Promise<void>>(async () => undefined);

    const adapter = makeOpenCodeAdapter({
      v2IdleCloseMillis: 80,
      discoveryDeps: {
        findBinary: () => "/usr/local/bin/opencode",
        resolvedPath: () => "/usr/local/bin",
        execProbe: async () => ({ exitCode: 0, stdout: "2.2.6\n", stderr: "", timedOut: false }),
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
        spawnCount += 1;
        expectedAuth = buildOpenCodeBasicAuth(password);
        return { baseUrl, password, terminate: terminated };
      },
    });

    try {
      const turn1 = makeRunInput({
        runId: "run-1",
        workDir,
        prompt: "First",
        nativeSessionRef: "ses_existing",
        providerSessionId: "ps-1",
        target: makeRunTarget({ model: "openai/gpt-5.4", reasoningEffort: "high" }),
      });
      await (
        await adapter.startRun(turn1.input)
      ).done;

      const turn2 = makeRunInput({
        runId: "run-2",
        workDir,
        prompt: "Second",
        nativeSessionRef: "ses_existing",
        providerSessionId: "ps-1",
        target: makeRunTarget({ model: "openai/gpt-5.4", reasoningEffort: "high" }),
      });
      await (
        await adapter.startRun(turn2.input)
      ).done;

      expect(spawnCount).toBe(1);
      expect(turn1.stub.terminals).toEqual([{ status: "completed" }]);
      expect(turn2.stub.terminals).toEqual([{ status: "completed" }]);
      expect(turn1.stub.texts.join("")).toBe("Echo:First");
      expect(turn2.stub.texts.join("")).toBe("Echo:Second");
      expect(updatedSessionPayloads).toHaveLength(2);
      expect(switchedModelPayloads[0]).toEqual({
        model: { providerID: "openai", id: "gpt-5.4", variant: "high" },
      });

      // Idle TTL closes the shared daemon automatically after zero borrowers.
      await vi.waitFor(() => expect(terminated).toHaveBeenCalledTimes(1), { timeout: 2_000 });
    } finally {
      adapter.dispose?.();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("sends session.interrupt on single-turn cancel without killing the shared daemon, while retireSessions reaps it", async () => {
    let expectedAuth = "";
    const interruptedSessions: Array<string> = [];

    const server = createServer((req, res) => {
      void (async () => {
        if (req.headers.authorization !== expectedAuth) {
          res.writeHead(401).end();
          return;
        }
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const pathname = url.pathname;
        if (pathname === "/api/info" && req.method === "GET") {
          const addr = server.address();
          const port = addr !== null && typeof addr !== "string" ? addr.port : 0;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(makeV2ServerInfo(`http://127.0.0.1:${port}`)));
          return;
        }
        if (pathname === "/api/session" && req.method === "POST") {
          await readHttpBody(req);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: makeV2SessionInfo("ses_cancel_1", "/tmp") }));
          return;
        }
        if (pathname === "/api/event" && req.method === "GET") {
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          });
          res.write(": heartbeat\n\n");
          return;
        }
        if (pathname === "/api/session/ses_cancel_1/prompt" && req.method === "POST") {
          await readHttpBody(req);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: makeV2InboxUser("ses_cancel_1", "Long task") }));
          return;
        }
        if (pathname === "/api/session/ses_cancel_1/interrupt" && req.method === "POST") {
          interruptedSessions.push("ses_cancel_1");
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ interrupted: true }));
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

    const adapter = makeOpenCodeAdapter({
      v2IdleCloseMillis: 60_000,
      discoveryDeps: {
        findBinary: () => "/usr/local/bin/opencode",
        resolvedPath: () => "/usr/local/bin",
        execProbe: async () => ({ exitCode: 0, stdout: "2.2.6\n", stderr: "", timedOut: false }),
      },
      probeV2Inventory: async () =>
        parseOpenCode2Catalog({
          data: [{ providerID: "anthropic", id: "claude-opus-4-6", name: "Opus", variants: [] }],
        }),
      spawnServer: async ({ password }) => {
        expectedAuth = buildOpenCodeBasicAuth(password);
        return { baseUrl, password, terminate: terminated };
      },
    });

    try {
      const { input, stub } = makeRunInput({ runId: "run-cancel", prompt: "Long task" });
      const handle = await adapter.startRun(input);
      await vi.waitFor(() => expect(stub.boundSessions).toHaveLength(1));

      await handle.cancel("user_cancelled");
      await handle.done;

      expect(interruptedSessions).toEqual(["ses_cancel_1"]);
      expect(stub.terminals).toEqual([{ status: "cancelled" }]);
      // Cancelling one turn must NOT kill the shared daemon.
      expect(terminated).not.toHaveBeenCalled();

      // Retiring sessions for the config dir MUST reap the shared daemon.
      await adapter.retireSessions({ configDir: null, credentialGeneration: 2 });
      expect(terminated).toHaveBeenCalledTimes(1);
    } finally {
      adapter.dispose?.();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.each([
    { by: "a quit", answers: true },
    { by: "retired sign-ins", answers: true },
    { by: "a quit", answers: false },
  ])(
    "lets OpenCode end its command before $by ends the shared server (it answers: $answers)",
    async ({ by, answers }) => {
      const log: Array<string> = [];
      const server = createServer((req, res) => {
        void (async () => {
          const { pathname } = new URL(req.url ?? "/", "http://127.0.0.1");
          const answer = (data: unknown) =>
            res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(data));
          await readHttpBody(req);
          if (pathname === "/api/info") return answer(makeV2ServerInfo(baseUrl));
          if (pathname === "/api/session") {
            return answer({ data: makeV2SessionInfo("ses_end_1", "/tmp") });
          }
          if (pathname === "/api/event") {
            return res
              .writeHead(200, { "Content-Type": "text/event-stream" })
              .write(": heartbeat\n\n");
          }
          if (pathname === "/api/session/ses_end_1/prompt") {
            log.push("at work");
            return answer({ data: makeV2InboxUser("ses_end_1", "Long task") });
          }
          if (pathname === "/api/session/ses_end_1/interrupt") {
            if (!answers) return undefined;
            await new Promise((resolve) => setTimeout(resolve, 60));
            log.push("command ended");
            return answer({ interrupted: true });
          }
          return res.writeHead(404).end();
        })();
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const addr = server.address();
      const baseUrl = `http://127.0.0.1:${addr !== null && typeof addr !== "string" ? addr.port : 0}`;
      const adapter = makeOpenCodeAdapter({
        v2IdleCloseMillis: 60_000,
        discoveryDeps: {
          findBinary: () => "/usr/local/bin/opencode",
          resolvedPath: () => "/usr/local/bin",
          execProbe: async () => ({ exitCode: 0, stdout: "2.2.6\n", stderr: "", timedOut: false }),
        },
        probeV2Inventory: async () =>
          parseOpenCode2Catalog({
            data: [{ providerID: "anthropic", id: "claude-opus-4-6", name: "Opus", variants: [] }],
          }),
        spawnServer: async ({ password }) => ({
          baseUrl,
          password,
          terminate: async () => {
            if (!log.includes("server ended")) log.push("server ended");
          },
        }),
      });
      try {
        const abort = new AbortController();
        const { input } = makeRunInput({ prompt: "Long task", abortSignal: abort.signal });
        await adapter.startRun(input);
        await vi.waitFor(() => expect(log).toContain("at work"));
        const startedAt = Date.now();
        if (by === "a quit") {
          // As the runner does at a quit, both at the same moment.
          abort.abort("runner_shutting_down");
          adapter.dispose?.(500);
        } else {
          await adapter.retireSessions({ configDir: null, credentialGeneration: 2 });
        }
        await vi.waitFor(() => expect(log).toContain("server ended"));
        expect(log).toEqual(["at work", ...(answers ? ["command ended"] : []), "server ended"]);
        expect(Date.now() - startedAt).toBeLessThan(500);
      } finally {
        adapter.dispose?.();
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  it("isolates concurrent same-directory runs when one uses Document MCP and interrupts on silent stream timeout", async () => {
    const workDir = makeTempDir("zeke-oc2-iso-");
    let spawnCount = 0;
    const validAuths = new Set<string>();
    const interruptedSessions: Array<string> = [];
    let nextSessionIdx = 0;

    const server = createServer((req, res) => {
      void (async () => {
        if (
          typeof req.headers.authorization !== "string" ||
          !validAuths.has(req.headers.authorization)
        ) {
          res.writeHead(401).end();
          return;
        }
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const pathname = url.pathname;
        if (pathname === "/api/info" && req.method === "GET") {
          const addr = server.address();
          const port = addr !== null && typeof addr !== "string" ? addr.port : 0;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(makeV2ServerInfo(`http://127.0.0.1:${port}`)));
          return;
        }
        if (pathname.startsWith("/api/experimental/mcp/")) {
          res.writeHead(204).end();
          return;
        }
        if (pathname === "/api/session/ses_other_dir" && req.method === "GET") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: makeV2SessionInfo("ses_other_dir", "/nonexistent-dir") }));
          return;
        }
        if (pathname === "/api/session" && req.method === "POST") {
          await readHttpBody(req);
          nextSessionIdx += 1;
          const id = `ses_iso_${nextSessionIdx}`;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: makeV2SessionInfo(id, path.resolve(workDir)) }));
          return;
        }
        if (pathname === "/api/event" && req.method === "GET") {
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          });
          // Flush response headers immediately, then send no body bytes so silent timeout triggers.
          res.flushHeaders();
          return;
        }
        const promptMatch = /^\/api\/session\/([^/]+)\/prompt$/.exec(pathname);
        if (promptMatch?.[1] !== undefined && req.method === "POST") {
          await readHttpBody(req);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: makeV2InboxUser(promptMatch[1], "work") }));
          return;
        }
        const intMatch = /^\/api\/session\/([^/]+)\/interrupt$/.exec(pathname);
        if (intMatch?.[1] !== undefined && req.method === "POST") {
          interruptedSessions.push(intMatch[1]);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ interrupted: true }));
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

    const adapter = makeOpenCodeAdapter({
      v2IdleCloseMillis: 60_000,
      v2SilentStreamTimeoutMillis: 120,
      discoveryDeps: {
        findBinary: () => "/usr/local/bin/opencode",
        resolvedPath: () => "/usr/local/bin",
        execProbe: async () => ({ exitCode: 0, stdout: "2.2.6\n", stderr: "", timedOut: false }),
      },
      probeV2Inventory: async () =>
        parseOpenCode2Catalog({
          data: [{ providerID: "anthropic", id: "claude-opus-4-6", name: "Opus", variants: [] }],
        }),
      spawnServer: async ({ password }) => {
        spawnCount += 1;
        validAuths.add(buildOpenCodeBasicAuth(password));
        return { baseUrl, password, terminate: terminated };
      },
    });

    try {
      const runA = makeRunInput({
        runId: "run-iso-a",
        workDir,
        nativeSessionRef: "ses_other_dir",
        documentOps: makeStubDocumentOps(),
      });
      const handleA = await adapter.startRun(runA.input);
      await vi.waitFor(() => expect(runA.stub.boundSessions).toHaveLength(1));
      expect(runA.stub.boundSessions[0]?.nativeSessionRef).toBe("ses_iso_1");

      const runB = makeRunInput({
        runId: "run-iso-b",
        workDir,
      });
      const handleB = await adapter.startRun(runB.input);
      await Promise.all([handleA.done, handleB.done]);

      expect(spawnCount).toBe(2);
      expect(runA.stub.terminals[0]?.status).toBe("failed");
      expect(runB.stub.terminals[0]?.status).toBe("failed");
      expect(interruptedSessions).toContain("ses_iso_1");
      expect(interruptedSessions).toContain("ses_iso_2");
    } finally {
      adapter.dispose?.();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("removes Document MCP registration and fails clearly when mcp.connect fails", async () => {
    const workDir = makeTempDir("zeke-oc2-mcp-fail-");
    let expectedAuth = "";
    let connectCalls = 0;
    let removeCalls = 0;
    let sessionCreateCalls = 0;

    const server = createServer((req, res) => {
      void (async () => {
        if (req.headers.authorization !== expectedAuth) {
          res.writeHead(401).end();
          return;
        }
        const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
        if (pathname === "/api/info" && req.method === "GET") {
          const addr = server.address();
          const port = addr !== null && typeof addr !== "string" ? addr.port : 0;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(makeV2ServerInfo(`http://127.0.0.1:${port}`)));
          return;
        }
        if (pathname === "/api/experimental/mcp/studio_documents" && req.method === "PUT") {
          await readHttpBody(req);
          res.writeHead(204).end();
          return;
        }
        if (
          pathname === "/api/experimental/mcp/studio_documents/connect" &&
          req.method === "POST"
        ) {
          connectCalls += 1;
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ message: "connection refused" }));
          return;
        }
        if (pathname === "/api/experimental/mcp/studio_documents" && req.method === "DELETE") {
          removeCalls += 1;
          res.writeHead(204).end();
          return;
        }
        if (pathname === "/api/session" && req.method === "POST") {
          sessionCreateCalls += 1;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: makeV2SessionInfo("ses_unused", path.resolve(workDir)) }));
          return;
        }
        res.writeHead(404).end();
      })();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = addr !== null && typeof addr !== "string" ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    const adapter = makeOpenCodeAdapter({
      v2IdleCloseMillis: 60_000,
      discoveryDeps: {
        findBinary: () => "/usr/local/bin/opencode",
        resolvedPath: () => "/usr/local/bin",
        execProbe: async () => ({ exitCode: 0, stdout: "2.2.6\n", stderr: "", timedOut: false }),
      },
      probeV2Inventory: async () =>
        parseOpenCode2Catalog({
          data: [{ providerID: "anthropic", id: "claude-opus-4-6", name: "Opus", variants: [] }],
        }),
      spawnServer: async ({ password }) => {
        expectedAuth = buildOpenCodeBasicAuth(password);
        return { baseUrl, password, terminate: async () => undefined };
      },
    });

    try {
      const { input, stub } = makeRunInput({
        runId: "run-mcp-fail",
        workDir,
        documentOps: makeStubDocumentOps(),
      });
      await (
        await adapter.startRun(input)
      ).done;

      expect(connectCalls).toBe(2);
      expect(removeCalls).toBe(1);
      expect(sessionCreateCalls).toBe(0);
      expect(stub.terminals).toHaveLength(1);
      expect(stub.terminals[0]?.status).toBe("failed");
      expect(stub.terminals[0]?.errorMessage).toContain("Studio Document MCP");
      // Its messages can be sent again: the prompt never left.
      expect(stub.handOvers).toEqual([]);
    } finally {
      adapter.dispose?.();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("removes Document MCP registration before releasing borrow when cancelled mid-mcp.connect", async () => {
    const workDir = makeTempDir("zeke-oc2-mcp-cancel-");
    let expectedAuth = "";
    let removeCalls = 0;
    let resolveConnectStarted!: () => void;
    const connectStarted = new Promise<void>((resolve) => {
      resolveConnectStarted = resolve;
    });
    const pendingConnectResponses: Array<ServerResponse> = [];

    const server = createServer((req, res) => {
      void (async () => {
        if (req.headers.authorization !== expectedAuth) {
          res.writeHead(401).end();
          return;
        }
        const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
        if (pathname === "/api/info" && req.method === "GET") {
          const addr = server.address();
          const port = addr !== null && typeof addr !== "string" ? addr.port : 0;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(makeV2ServerInfo(`http://127.0.0.1:${port}`)));
          return;
        }
        if (pathname === "/api/experimental/mcp/studio_documents" && req.method === "PUT") {
          await readHttpBody(req);
          res.writeHead(204).end();
          return;
        }
        if (
          pathname === "/api/experimental/mcp/studio_documents/connect" &&
          req.method === "POST"
        ) {
          pendingConnectResponses.push(res);
          resolveConnectStarted();
          return;
        }
        if (pathname === "/api/experimental/mcp/studio_documents" && req.method === "DELETE") {
          removeCalls += 1;
          res.writeHead(204).end();
          return;
        }
        res.writeHead(404).end();
      })();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = addr !== null && typeof addr !== "string" ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    const adapter = makeOpenCodeAdapter({
      v2IdleCloseMillis: 60_000,
      discoveryDeps: {
        findBinary: () => "/usr/local/bin/opencode",
        resolvedPath: () => "/usr/local/bin",
        execProbe: async () => ({ exitCode: 0, stdout: "2.2.6\n", stderr: "", timedOut: false }),
      },
      probeV2Inventory: async () =>
        parseOpenCode2Catalog({
          data: [{ providerID: "anthropic", id: "claude-opus-4-6", name: "Opus", variants: [] }],
        }),
      spawnServer: async ({ password }) => {
        expectedAuth = buildOpenCodeBasicAuth(password);
        return { baseUrl, password, terminate: async () => undefined };
      },
    });

    try {
      const { input, stub } = makeRunInput({
        runId: "run-mcp-cancel",
        workDir,
        documentOps: makeStubDocumentOps(),
      });
      const handle = await adapter.startRun(input);
      await connectStarted;

      await handle.cancel("user_cancelled");
      await handle.done;

      expect(removeCalls).toBe(1);
      expect(stub.terminals).toEqual([{ status: "cancelled" }]);
    } finally {
      for (const res of pendingConnectResponses) {
        res.end();
      }
      adapter.dispose?.();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("auto-approves normal shell commands in full_access with active protectedRoots while refusing what uses or could change protectedRoots, and never asks", async () => {
    const rootDir = makeTempDir("zeke-oc-full-access-");
    const workDir = path.join(rootDir, "chats", "c1", "work");
    const inputsDir = path.join(rootDir, "chats", "c1", "inputs");
    const protectedDir = path.join(rootDir, "library");
    const readOnlyDir = path.join(makeTempDir("zeke-oc-readonly-"), "other-repo");
    for (const dir of [workDir, inputsDir, protectedDir, readOnlyDir]) {
      mkdirSync(dir, { recursive: true });
    }
    const signal = new AbortController().signal;

    const { input, stub } = makeRunInput({
      workDir,
      inputsDir,
      protectedRoots: [rootDir, protectedDir],
      readOnlyRoots: [readOnlyDir],
      target: makeRunTarget({ permissionMode: "full_access" }),
      approvalDecision: "denied",
    });

    // Normal inspectable commands auto-approve in full_access without prompting.
    for (const command of ["git clone https://github.com/org/repo.git", "npm test"]) {
      expect(
        await evaluateOpenCodePermissionRequest({
          input,
          signal,
          studioMcpActive: false,
          request: {
            id: `req-${command}`,
            sessionID: "ses-1",
            permission: "bash",
            patterns: [command],
            metadata: { command, description: "Run local command in ~" },
          },
        }),
      ).toBe("once");
    }
    expect(stub.approvals).toHaveLength(0);

    // Commands touching protectedRoots are hard-rejected with zero prompts.
    expect(
      await evaluateOpenCodePermissionRequest({
        input,
        signal,
        studioMcpActive: false,
        request: {
          id: "req-prot",
          sessionID: "ses-1",
          permission: "bash",
          patterns: [`rm -rf "${protectedDir}/deck.json"`],
          metadata: { command: `rm -rf "${protectedDir}/deck.json"` },
        },
      }),
    ).toBe("reject");
    expect(stub.approvals).toHaveLength(0);

    // Commands may use readOnlyRoots; one that could remove a protected folder is refused.
    for (const { expected, ...req } of [
      {
        expected: "once",
        id: "req-ro",
        sessionID: "ses-1",
        permission: "bash",
        patterns: [`touch "${readOnlyDir}/x.ts"`],
        metadata: { command: `touch "${readOnlyDir}/x.ts"` },
      },
      {
        expected: "reject",
        id: "req-glob",
        sessionID: "ses-1",
        permission: "bash",
        patterns: [`rm -rf ${path.dirname(rootDir)}/*/library`],
        metadata: { command: `rm -rf ${path.dirname(rootDir)}/*/library` },
      },
      {
        expected: "once",
        id: "req-wild",
        sessionID: "ses-1",
        permission: "bash",
        patterns: ["*"],
        metadata: {},
      },
    ]) {
      expect(
        await evaluateOpenCodePermissionRequest({
          input,
          signal,
          studioMcpActive: false,
          request: req,
        }),
      ).toBe(expected);
    }
    expect(stub.approvals).toHaveLength(0);

    // Reading inputsDir (staged attachments) is allowed, while reading library/ is hard-rejected.
    expect(
      await evaluateOpenCodePermissionRequest({
        input,
        signal,
        studioMcpActive: false,
        request: {
          id: "req-read-inputs",
          sessionID: "ses-1",
          permission: "read",
          patterns: [path.join(inputsDir, "brief.pdf")],
          metadata: {},
        },
      }),
    ).toBe("once");
    expect(
      await evaluateOpenCodePermissionRequest({
        input,
        signal,
        studioMcpActive: false,
        request: {
          id: "req-read-lib",
          sessionID: "ses-1",
          permission: "read",
          patterns: [path.join(protectedDir, "secret.md")],
          metadata: {},
        },
      }),
    ).toBe("reject");

    // `glob` targeting protectedDir is hard-rejected in full_access, and `powershell` / differing `patterns`
    // go through the shared shell command policy.
    expect(
      await evaluateOpenCodePermissionRequest({
        input,
        signal,
        studioMcpActive: false,
        request: {
          id: "req-glob-lib",
          sessionID: "ses-1",
          permission: "glob",
          patterns: [`${protectedDir}/**`],
          metadata: {},
        },
      }),
    ).toBe("reject");
    expect(
      await evaluateOpenCodePermissionRequest({
        input,
        signal,
        studioMcpActive: false,
        request: {
          id: "req-ps-prot",
          sessionID: "ses-1",
          permission: "powershell",
          patterns: [`Remove-Item "${protectedDir}/secret.md"`],
          metadata: { command: `Remove-Item "${protectedDir}/secret.md"` },
        },
      }),
    ).toBe("reject");
    expect(
      await evaluateOpenCodePermissionRequest({
        input,
        signal,
        studioMcpActive: false,
        request: {
          id: "req-diff-patterns",
          sessionID: "ses-1",
          permission: "bash",
          patterns: [`cat "${protectedDir}/secret.md"`],
          metadata: { command: "echo benign" },
        },
      }),
    ).toBe("reject");

    // On codebase/worktree threads where workDir is outside rootDir, `external_directory` allows
    // reading `inputsDir` (staged attachments) while still rejecting `protectedDir` and enclosing `rootDir`.
    const externalWorkDir = makeTempDir("zeke-oc-external-repo-");
    const externalRun = makeRunInput({
      workDir: externalWorkDir,
      inputsDir,
      protectedRoots: [rootDir, protectedDir],
      readOnlyRoots: [readOnlyDir],
      target: makeRunTarget({ permissionMode: "full_access" }),
      approvalDecision: "denied",
    });
    expect(
      await evaluateOpenCodePermissionRequest({
        input: externalRun.input,
        signal,
        studioMcpActive: false,
        request: {
          id: "req-ext-inputs",
          sessionID: "ses-1",
          permission: "external_directory",
          patterns: [inputsDir],
          metadata: {},
        },
      }),
    ).toBe("once");
    expect(
      await evaluateOpenCodePermissionRequest({
        input: externalRun.input,
        signal,
        studioMcpActive: false,
        request: {
          id: "req-ext-root",
          sessionID: "ses-1",
          permission: "external_directory",
          patterns: [rootDir],
          metadata: {},
        },
      }),
    ).toBe("reject");
  });
});
