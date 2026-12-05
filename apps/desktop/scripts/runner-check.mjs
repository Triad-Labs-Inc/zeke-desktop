// Run after the desktop build. Exercise the bundled utility process and
// Electron's message port without a provider account or network request.
import { app, utilityProcess } from "electron";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

app.once("ready", () => {
  const bin = mkdtempSync(join(tmpdir(), "zeke-runner-check-"));
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh
read -r prompt || :
[ "$prompt" = "hello" ] || exit 1
echo '{"type":"assistant"}'
echo '{"type":"result","subtype":"success","is_error":false,"result":"ok"}'
`,
    { mode: 0o755 },
  );
  const runner = utilityProcess.fork(join(import.meta.dirname, "../out/main/runner.js"), [], {
    env: { ...process.env, PATH: bin },
  });
  const timeout = setTimeout(() => finish(1), 15000);
  /** @param {number} code */
  function finish(code) {
    clearTimeout(timeout);
    runner.removeAllListeners("exit");
    runner.kill();
    rmSync(bin, { recursive: true, force: true });
    app.exit(code);
  }
  const expected = [
    { kind: "Working", taskId: "check" },
    { kind: "Responding", taskId: "check" },
    { kind: "Completed", taskId: "check", answer: "ok" },
    { kind: "IdleForShutdown" },
  ];
  runner.once("exit", () => finish(1));
  runner.on("message", (event) => {
    try {
      assert.deepEqual(event, expected.shift());
      if (event.kind === "Completed") runner.postMessage({ kind: "Shutdown" }, []);
      if (expected.length === 0) finish(0);
    } catch (error) {
      console.error(error);
      finish(1);
    }
  });
  runner.once("spawn", () =>
    runner.postMessage(
      {
        kind: "Start",
        taskId: "check",
        provider: "claude",
        prompt: "hello",
      },
      [],
    ),
  );
});
