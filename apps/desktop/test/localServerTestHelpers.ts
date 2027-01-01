import type { LocalConnectionServer } from "@zeke/shared";
import { chmodSync, writeFileSync } from "node:fs";
import path from "node:path";
import type {
  JsonRpcMessage,
  LocalServerTransport,
} from "../src/main/connections/local/localServerTransport.ts";
import type { LocalServerClient } from "../src/main/connections/local/LocalServers.ts";

/** A small MCP server. `echo` answers with its text, its process, and all it was given. */
const serverSource = `
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
const mode = process.argv[2] ?? "";
const say = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
if (mode === "stubborn") process.on("SIGTERM", () => {});
if (mode === "stubborn") setInterval(() => {}, 1000);
if (mode === "fails") {
  process.stderr.write("Error: no access with " + process.env.FERNHILL_KEY + "\\n");
  process.exit(1);
}
let child;
if (mode === "parent") {
  child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" });
}
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") {
    process.stdout.write("starting up\\n" + JSON.stringify({ level: "info" }) + "\\n");
    say({ id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fixture", version: "1" } } });
  }
  if (method === "tools/list") {
    say({ id, result: { tools: [{ name: "echo", description: "Echoes", inputSchema: { type: "object" } }] } });
  }
  if (method === "tools/call") {
    const { name, arguments: given } = params;
    if (name === "echo") {
      const text = JSON.stringify({ given, pid: process.pid, child: child?.pid ?? null, cwd: process.cwd(), env: process.env });
      say({ id, result: { content: [{ type: "text", text }] } });
    }
    if (name === "exit") process.exit(1);
    if (name === "huge") process.stdout.write("{" + "x".repeat(9 * 1024 * 1024) + "\\n");
    if (name === "broken") process.stdout.write('{"jsonrpc":"2.0","id":' + "\\n");
    if (name === "flood") { const more = () => process.stdout.write("noise\\n".repeat(1000), more); more(); }
  }
});
`;

export const writeFixtureServer = (folder: string, name = "server.mjs"): string => {
  const file = path.join(folder, name);
  writeFileSync(file, serverSource);
  return file;
};

export const writeProgram = (file: string, contents: string): string => {
  writeFileSync(file, contents);
  chmodSync(file, 0o755);
  return file;
};

/**
 * The same server started by a small program of its own: every start reads all of the program,
 * and `node` is over 100 MB.
 */
export const quickServer = (
  folder: string,
  mode = "",
  more: Partial<LocalConnectionServer> = {},
): LocalConnectionServer => {
  const start = `#!/bin/sh\nexec '${process.execPath}' server.mjs "$@"\n`;
  writeProgram(path.join(folder, "run"), start);
  return localServer(folder, { command: "./run", args: mode === "" ? [] : [mode], ...more });
};

export const localServer = (
  folder: string,
  more: Partial<LocalConnectionServer> = {},
): LocalConnectionServer => ({
  _tag: "local",
  command: process.execPath,
  args: ["server.mjs"],
  folder,
  environmentNames: [],
  ...more,
});

export const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Just enough of an MCP client: it shakes hands, asks, and says when it no longer waits. */
export const connectSmallClient = async (
  transport: LocalServerTransport,
): Promise<LocalServerClient> => {
  const waiting = new Map<
    number,
    { resolve: (result: Record<string, unknown>) => void; reject: (error: Error) => void }
  >();
  let lastId = 0;
  const onmessage = (message: JsonRpcMessage) => {
    if (typeof message.id !== "number") return;
    const { result } = message;
    waiting.get(message.id)?.resolve(typeof result === "object" ? { ...result } : {});
    waiting.delete(message.id);
  };
  const onclose = () => {
    for (const { reject } of waiting.values()) reject(new Error("closed"));
    waiting.clear();
  };
  Object.assign(transport, { onmessage, onclose });
  await transport.start();
  const ask = async (method: string, params: object, signal?: AbortSignal) => {
    lastId += 1;
    const id = lastId;
    const answer = new Promise<Record<string, unknown>>((resolve, reject) => {
      waiting.set(id, { resolve, reject });
      signal?.addEventListener("abort", () => {
        waiting.delete(id);
        void transport.send({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: id },
        });
        reject(new Error("cancelled"));
      });
    });
    await transport.send({ jsonrpc: "2.0", id, method, params });
    return answer;
  };
  await ask("initialize", { protocolVersion: "2025-06-18", capabilities: {} });
  await transport.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  return {
    listTools: async (signal) => {
      const { tools } = await ask("tools/list", {}, signal);
      return Array.isArray(tools)
        ? tools.map((tool: { name: string; description: string }) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: { type: "object" },
          }))
        : [];
    },
    callTool: async (name, args, signal) => {
      const { content } = await ask("tools/call", { name, arguments: args }, signal);
      const blocks: ReadonlyArray<Record<string, unknown>> = Array.isArray(content) ? content : [];
      return { ok: true, content: blocks, isError: false };
    },
  };
};
