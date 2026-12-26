import type { RunnerProviderCapability } from "@zeke/shared";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, assert, describe, it, vi } from "vitest";
import { signInToCodex, signOutOfCodex } from "../src/runner/adapters/codexSignIn.ts";
import { createProbeTracker } from "../src/runner/adapters/modelDiscovery.ts";
import { validateSignInUrl } from "../src/studio/providerSetup.ts";
import { writeExecutableNodeScript } from "./studioAntigravityTestHelpers.ts";
import { passTimeOnce, timersToPass } from "./studioRunnerTestHelpers.ts";

const dirs: Array<string> = [];
const makeDir = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "zeke-codex-sign-in-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

type Status = RunnerProviderCapability["status"];

const authUrl = "https://auth.openai.com/oauth/authorize?state=one-time";

/** Runs a step against a fake `codex app-server` that acts as `onMessage` says. */
const run = async (
  step: "sign_in" | "sign_out",
  onMessage: string,
  options: {
    readonly statuses: ReadonlyArray<Status>;
    readonly signal?: AbortSignal;
    readonly timeout?: number;
    /** Lets time pass, on faked timers, once the sign-in has come `there`. */
    readonly passes?: {
      readonly there: (seen: {
        readonly urls: ReadonlyArray<string>;
        readonly methods: ReadonlyArray<string>;
      }) => boolean;
      readonly millis: number;
    };
  },
) => {
  const dir = makeDir();
  const log = path.join(dir, "methods.log");
  const binaryPath = writeExecutableNodeScript(
    dir,
    "codex",
    `const fs = require("node:fs");
     const rl = require("node:readline").createInterface({ input: process.stdin });
     const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
     const ended = (loginId, success, error = null) =>
       send({ method: "account/login/completed", params: { loginId, success, error } });
     const started = (id) =>
       send({ id, result: { type: "chatgpt", loginId: "mine", authUrl: "${authUrl}" } });
     rl.on("line", (line) => {
       const msg = JSON.parse(line);
       fs.appendFileSync(${JSON.stringify(log)}, msg.method + "\\n");
       if (msg.method === "initialize") send({ id: msg.id, result: {} });
       const login = msg.method === "account/login/start" && msg.params.type === "chatgpt";
       const logout = msg.method === "account/logout";
       ${onMessage}
     });`,
  );
  let index = 0;
  const deps = {
    probe: async (): Promise<RunnerProviderCapability> => {
      const status = options.statuses[Math.min(index++, options.statuses.length - 1)] ?? "ready";
      return {
        provider: "codex",
        status,
        binaryPath: status === "not_installed" ? null : binaryPath,
        version: "0.120.0",
        minimumVersion: "0.100.0",
        configDir: null,
        models: [],
        authCommand: null,
        installCommand: null,
        detail: null,
      };
    },
    tracker: createProbeTracker(),
    configDir: null,
    discoveryDeps: { resolvedPath: () => process.env.PATH ?? "/usr/bin" },
    ...(options.timeout !== undefined ? { signInTimeoutMillis: options.timeout } : {}),
  };
  const signal = options.signal ?? new AbortController().signal;
  const urls: Array<string> = [];
  const methods = () => {
    try {
      return readFileSync(log, "utf8").trim().split("\n");
    } catch {
      return [];
    }
  };
  const pending =
    step === "sign_in"
      ? signInToCodex(deps, signal, {
          openPage: ({ url }) => urls.push(url),
          onCode: () => {},
        })
      : signOutOfCodex(deps, signal);
  if (options.passes !== undefined) {
    const { there, millis } = options.passes;
    await passTimeOnce(() => there({ urls, methods: methods() }), millis);
  }
  return { result: await pending, urls, methods: methods() };
};

describe("Codex sign-in", () => {
  it("hands over Codex's page, waits for its own login, and trusts only a fresh check", async () => {
    // Another login's end, and an end that comes before the answer to the start, change nothing.
    const [late, early, unconfirmed] = await Promise.all([
      run(
        "sign_in",
        'if (login) { started(msg.id); ended("other", false, "not this one"); setTimeout(() => ended("mine", true), 50); }',
        { statuses: ["signed_out", "ready"] },
      ),
      run("sign_in", 'if (login) { ended("mine", true); started(msg.id); }', {
        statuses: ["signed_out", "ready"],
      }),
      run("sign_in", 'if (login) { started(msg.id); ended("mine", true); }', {
        statuses: ["signed_out", "signed_out"],
      }),
    ]);
    assert.deepStrictEqual(late.result, { outcome: "done", message: null });
    assert.deepStrictEqual(late.urls, [authUrl]);
    assert.deepStrictEqual(early.result, { outcome: "done", message: null });
    assert.strictEqual(unconfirmed.result.outcome, "failed");
  });

  it("starts nothing when Codex is already signed in or not installed", async () => {
    const [ready, missing] = await Promise.all([
      run("sign_in", "", { statuses: ["ready"] }),
      run("sign_in", "", { statuses: ["not_installed"] }),
    ]);
    assert.strictEqual(ready.result.outcome, "done");
    assert.strictEqual(missing.result.outcome, "failed");
    assert.deepStrictEqual([...ready.methods, ...missing.methods], []);
  });

  it("says why a sign-in failed, timed out, was cancelled, or ended with Codex", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 400);
    const statuses = ["signed_out"] as const;
    const [refused, declined, timeout, cancelled, crashed, unknown] = await Promise.all([
      run(
        "sign_in",
        'if (login) send({ id: msg.id, error: { code: -32600, message: "Managed by your company." } });',
        { statuses },
      ),
      run("sign_in", 'if (login) { started(msg.id); ended("mine", false, "Access denied"); }', {
        statuses,
      }),
      run("sign_in", "if (login) started(msg.id);", { statuses, timeout: 1_500 }),
      run("sign_in", "if (login) started(msg.id);", { statuses, signal: controller.signal }),
      run("sign_in", "if (login) { started(msg.id); setTimeout(() => process.exit(1), 50); }", {
        statuses,
      }),
      run("sign_in", 'if (login) send({ id: msg.id, result: { type: "other" } });', { statuses }),
    ]);
    assert.deepStrictEqual(refused.result, {
      outcome: "failed",
      message: "Managed by your company.",
    });
    assert.deepStrictEqual(declined.result, { outcome: "failed", message: "Access denied" });
    assert.include(timeout.result.message ?? "", "timed out");
    assert.deepStrictEqual(cancelled.result, { outcome: "cancelled", message: null });
    assert.include(crashed.result.message ?? "", "did not finish");
    assert.include(unknown.result.message ?? "", "codex login");
  });
});

const askedForPage = ({ methods }: { readonly methods: ReadonlyArray<string> }) =>
  methods.includes("account/login/start");

describe("a Codex sign-in nobody finishes", () => {
  it("says it timed out because its time is over, whatever the clock says", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    vi.useFakeTimers(timersToPass);
    try {
      const waiting = await run("sign_in", "if (login) started(msg.id);", {
        statuses: ["signed_out"],
        timeout: 300_000,
        passes: { there: ({ urls }) => urls.length === 1, millis: 300_000 },
      });
      const silent = await run("sign_in", "", {
        statuses: ["signed_out"],
        timeout: 20_000,
        passes: { there: askedForPage, millis: 20_000 },
      });
      // Codex may take less time over one answer than a person over all of it.
      const unanswered = await run("sign_in", "", {
        statuses: ["signed_out"],
        timeout: 300_000,
        passes: { there: askedForPage, millis: 30_000 },
      });
      for (const { result } of [waiting, silent, unanswered]) {
        assert.strictEqual(result.message, "ChatGPT sign-in timed out. Try again.");
      }
    } finally {
      vi.useRealTimers();
      clock.mockRestore();
    }
  });
});

/** What the fake Codex says when asked who is signed in. */
const account = (value: string) =>
  `if (msg.method === "account/read") send({ id: msg.id, ${value} });`;

describe("Codex sign-out", () => {
  const nobody = account("result: { account: null, requiresOpenaiAuth: true }");
  const logsOut = "if (logout) send({ id: msg.id, result: {} });";

  it("is done only once Codex itself says nobody is signed in", async () => {
    const [out, unanswered, otherAccess, unchecked, refused, missing] = await Promise.all([
      run("sign_out", logsOut + nobody, { statuses: ["ready"] }),
      // Studio's status says "signed out" for a Codex that didn't answer: it still signs out.
      run("sign_out", logsOut + nobody, { statuses: ["signed_out"] }),
      run("sign_out", logsOut + account('result: { account: { type: "apiKey" } }'), {
        statuses: ["ready"],
      }),
      run("sign_out", logsOut + account('error: { code: 1, message: "busy" }'), {
        statuses: ["ready"],
      }),
      run(
        "sign_out",
        'if (logout) send({ id: msg.id, error: { code: 1, message: "Could not delete the login." } });',
        { statuses: ["ready"] },
      ),
      run("sign_out", logsOut, { statuses: ["not_installed"] }),
    ]);
    assert.deepStrictEqual(out.result, { outcome: "done", message: null });
    assert.deepStrictEqual(unanswered.result, { outcome: "done", message: null });
    assert.include(unanswered.methods, "account/logout");
    assert.include(otherAccess.result.message ?? "", "still has access");
    assert.include(unchecked.result.message ?? "", "couldn't check");
    assert.deepStrictEqual(refused.result, {
      outcome: "failed",
      message: "Could not delete the login.",
    });
    assert.strictEqual(missing.result.outcome, "failed");
  });
});

describe("validateSignInUrl", () => {
  it("knows only the vendor's own https page", () => {
    assert.strictEqual(validateSignInUrl("codex", authUrl), authUrl);
    for (const url of [
      "http://auth.openai.com/oauth",
      "https://auth.openai.com.evil.example/oauth",
      "https://evil.example/?u=https://auth.openai.com",
      "https://auth.openai.com@evil.example/",
      "https://user:pass@auth.openai.com/",
      "https://auth.openai.com:8443/",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "not a url",
    ]) {
      assert.isNull(validateSignInUrl("codex", url), url);
    }
    assert.isNull(validateSignInUrl("antigravity", "https://accounts.google.com/"));
  });
});
