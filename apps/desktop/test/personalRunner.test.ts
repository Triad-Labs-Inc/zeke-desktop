import { PersonalUpdate } from "@zeke/shared";
import { Effect, Schema } from "effect";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { personalRunnerClient } from "../src/main/personalRunnerClient.ts";
import { agentEnvironment } from "../src/runner/providers.ts";
import { makeRunner } from "../src/runner/runner.ts";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

// Real executable fixtures exercise stdin, split JSON lines, process
// exit and signals without using an installed login or contacting a model.
function setup(script: string, timeout = 5000) {
  const bin = mkdtempSync(join(tmpdir(), "zeke-cli-test-"));
  folders.push(bin);
  symlinkSync(process.execPath, join(bin, "node"));
  const capture = join(bin, "input");
  const source = `#!/usr/bin/env node
const fs = require("node:fs");
const prompt = fs.readFileSync(0, "utf8");
fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify({
  prompt, cwd: process.cwd(), args: process.argv.slice(2),
  secret: process.env.ZEKE_SECRET, key: process.env.OPENAI_API_KEY
}));
${script}
`;
  for (const name of ["codex", "claude"]) writeFileSync(join(bin, name), source, { mode: 0o755 });
  const events: PersonalUpdate[] = [];
  const receive = makeRunner(
    (event) => {
      events.push(Schema.decodeUnknownSync(PersonalUpdate)(event));
    },
    { ...agentEnvironment({ ZEKE_SECRET: "private", OPENAI_API_KEY: "private" }), PATH: bin },
    timeout,
  );
  const send = (command: unknown) => Effect.runSync(receive(command));
  return {
    events,
    send,
    capture,
    wait: (count: number) =>
      vi.waitFor(() => expect(events).toHaveLength(count), { timeout: 4000 }),
  };
}

const start = {
  kind: "Start",
  taskId: "a",
  provider: "codex",
  prompt: "-flag\n$(exit 1) 🐈",
} as const;
const working = { kind: "Working", taskId: "a" };
const responding = { kind: "Responding", taskId: "a" };
const completed = { kind: "Completed", taskId: "a", answer: "Hello 🐈" };
const failed = { kind: "Failed", taskId: "a", reason: "provider" };

it("passes only the prompt on stdin and returns the last completed Codex answer", async () => {
  const { send, events, wait, capture } = setup(`
console.error("private");
console.log('{"type":"item.completed","item":{"type":"reasoning","text":"private"}}');
console.log('{"type":"item.completed","item":{"type":"agent_message","text":"draft"}}');
process.stdout.write('{"type":"item.completed","item":{"type":"agent_message","text":"Hello ');
setTimeout(() => process.stdout.write('🐈"}}\\n{"type":"turn.completed"}'), 10);`);
  send(start);
  await wait(3);
  expect(events).toEqual([working, responding, completed]);
  const input = Schema.decodeUnknownSync(
    Schema.Struct({
      cwd: Schema.String,
      args: Schema.Array(Schema.String),
      prompt: Schema.String,
    }),
  )(JSON.parse(readFileSync(capture, "utf8")));
  expect(input.prompt).toBe(start.prompt);
  expect(input.args).toContain("read-only");
  for (const feature of [
    "shell_tool",
    "unified_exec",
    "plugins",
    "apps",
    "view_image",
    "image_generation",
  ]) {
    expect(input.args[input.args.indexOf(feature) - 1]).toBe("--disable");
  }
  expect(input.args).not.toContain(start.prompt);
  expect(JSON.parse(readFileSync(capture, "utf8"))).toEqual(input);
  expect(existsSync(input.cwd)).toBe(false);
});

it("keeps Claude assistant details private and waits for the successful result", async () => {
  const { send, events, wait } = setup(`
console.log('{"type":"assistant","message":"private"}');
console.log('{"type":"result","subtype":"success","is_error":false,"result":"Hello 🐈"}');`);
  send({ ...start, provider: "claude" });
  await wait(3);
  expect(events).toEqual([working, responding, completed]);
});

it.each([
  ["codex", 'console.log("private")'],
  ["codex", `console.log('{"type":"turn.failed","error":"private"}')`],
  [
    "codex",
    `console.log('{"type":"item.completed","item":{"type":"agent_message","text":"partial"}}')`,
  ],
  [
    "claude",
    `console.log('{"type":"result","subtype":"success","is_error":true,"result":"private"}')`,
  ],
  [
    "claude",
    `console.log('{"type":"result","subtype":"success","is_error":false,"result":"private"}'); process.exitCode=1`,
  ],
  ["claude", 'process.stdout.write("x".repeat(4200000))'],
])("fails closed on invalid %s output (%s)", async (provider, script) => {
  const { send, events } = setup(script);
  send({ ...start, provider });
  await vi.waitFor(() => expect(events.at(-1)).toEqual(failed), { timeout: 4000 });
  expect(JSON.stringify(events)).not.toContain("private");
});

it("rejects invalid starts, ignores duplicates and stale stops, then accepts a new task after cancellation", async () => {
  const { send, events, wait } = setup("setInterval(() => {}, 1000)");
  send({ ...start, provider: "/bin/sh" });
  send({ ...start, prompt: " " });
  send(start);
  await wait(1);
  send(start);
  send({ ...start, taskId: "b" });
  send({ kind: "Stop", taskId: "b" });
  send({ kind: "Stop", taskId: "a" });
  await wait(3);
  expect(events).toEqual([
    working,
    { ...failed, taskId: "b", reason: "busy" },
    { kind: "Stopped", taskId: "a" },
  ]);
  send({ ...start, taskId: "b" });
  await wait(4);
  send({ kind: "Shutdown" });
  send(start);
  await wait(6);
  expect(events.slice(3)).toEqual([
    { ...working, taskId: "b" },
    { kind: "Stopped", taskId: "b" },
    { kind: "IdleForShutdown" },
  ]);
});

it("times out a stalled process", async () => {
  const { send, events, wait } = setup("setInterval(() => {}, 1000)", 100);
  send(start);
  await wait(2);
  expect(events).toEqual([working, { ...failed, reason: "timeout" }]);
});

it("reports a missing executable without waiting for the timeout", async () => {
  const { send, events, wait, capture } = setup("");
  rmSync(join(capture, "../codex"));
  send(start);
  await wait(1);
  expect(events).toEqual([{ ...failed, reason: "unavailable" }]);
});

it("waits for shutdown even when quitting before the first progress update", () => {
  const post = vi.fn<(command: unknown) => void>();
  const report = vi.fn<(event: PersonalUpdate) => void>();
  const quit = vi.fn<() => void>();
  const client = personalRunnerClient(post);
  expect(client.start(start, report)).toBe(true);
  expect(client.busy()).toBe(true);
  expect(client.start(start, report)).toBe(false);
  client.stop("another");
  client.receive({ ...completed, taskId: "another" });
  client.receive({ kind: "Completed", taskId: "a" });
  expect(report).not.toHaveBeenCalled();
  client.shutdown(quit);
  expect(post.mock.calls).toEqual([[start], [{ kind: "Shutdown" }]]);
  client.receive({ kind: "Stopped", taskId: "a" });
  expect(quit).not.toHaveBeenCalled();
  client.receive({ kind: "IdleForShutdown" });
  client.disconnected();
  expect(quit).toHaveBeenCalledTimes(1);
  expect(client.busy()).toBe(false);
  expect(report).toHaveBeenCalledTimes(1);
});

it("ends an outstanding task once when the utility process exits", () => {
  const post = vi.fn<(command: unknown) => void>();
  const report = vi.fn<(event: PersonalUpdate) => void>();
  const client = personalRunnerClient(post);
  client.start(start, report);
  client.stop("a");
  expect(post).toHaveBeenLastCalledWith({ kind: "Stop", taskId: "a" });
  client.disconnected();
  client.disconnected();
  expect(report.mock.calls).toEqual([[{ ...failed, reason: "unavailable" }]]);
  expect(client.start(start, report)).toBe(false);
});

it("releases ownership and reports failure if the transport throws during dispatch", () => {
  const report = vi.fn<(event: PersonalUpdate) => void>();
  const client = personalRunnerClient(() => {
    throw new Error("port closed");
  });
  client.start(start, report);
  expect(client.busy()).toBe(false);
  expect(report.mock.calls).toEqual([[{ ...failed, reason: "unavailable" }]]);
});

it("stops a running wrapper and its child", async () => {
  const { send, events, wait, capture } = setup(`
const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 12000)"], {stdio:"ignore"});
fs.writeFileSync(process.cwd() + "/child", String(child.pid));
console.log('{"type":"assistant"}');
setInterval(() => {}, 1000);`);
  send({ ...start, provider: "claude" });
  await wait(2);
  const { cwd } = Schema.decodeUnknownSync(Schema.Struct({ cwd: Schema.String }))(
    JSON.parse(readFileSync(capture, "utf8")),
  );
  const pid = Number(readFileSync(join(cwd, "child"), "utf8"));
  send({ kind: "Stop", taskId: "a" });
  await wait(3);
  expect(events.at(-1)).toEqual({ kind: "Stopped", taskId: "a" });
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/));
});
