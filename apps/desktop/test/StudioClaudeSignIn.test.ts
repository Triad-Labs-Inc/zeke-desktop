import type { RunnerProviderCapability } from "@zeke/shared";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, assert, describe, it, vi } from "vitest";
import { signInToClaude, signOutOfClaude } from "../src/runner/adapters/claudeSignIn.ts";
import { createProbeTracker } from "../src/runner/adapters/modelDiscovery.ts";
import { validateSignInUrl } from "../src/studio/providerSetup.ts";
import { writeExecutableNodeScript } from "./studioAntigravityTestHelpers.ts";
import { passTimeOnce, timersToPass } from "./studioRunnerTestHelpers.ts";

const dirs: Array<string> = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

type Status = RunnerProviderCapability["status"];

const openedPage =
  "https://claude.com/cai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A4%2Fcallback";
const codePage = "https://claude.ai/oauth/authorize?code=true";

/** Stands in for Claude Code 2.1.358's own words and exit codes. */
const makeClaude = (login: string, logout = "process.exit(0);", status = "{}") => {
  const dir = mkdtempSync(path.join(tmpdir(), "zeke-claude-test-"));
  dirs.push(dir);
  const log = path.join(dir, "log");
  const binaryPath = writeExecutableNodeScript(
    dir,
    "claude",
    `const fs = require("node:fs");
     const { spawnSync } = require("node:child_process");
     const args = process.argv.slice(2).join(" ");
     fs.appendFileSync(${JSON.stringify(log)}, args + "\\n");
     const open = () => spawnSync(process.env.BROWSER, [${JSON.stringify(openedPage)}]);
     const print = () => console.log("Opening browser to sign in…\\nIf the browser didn't open, visit:\\n${codePage}");
     const onCode = (handle) =>
       require("node:readline").createInterface({ input: process.stdin }).on("line", handle);
     if (args === "auth login --claudeai") { ${login} }
     if (args === "auth logout") { ${logout} }
     if (args === "auth status --json") { console.log(${JSON.stringify(status)}); }`,
  );
  return {
    binaryPath,
    calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []),
  };
};

const depsFor = (binaryPath: string, statuses: ReadonlyArray<Status>, timeout?: number) => {
  let index = 0;
  return {
    probe: async (): Promise<RunnerProviderCapability> => {
      const status = statuses[Math.min(index++, statuses.length - 1)] ?? "ready";
      return {
        provider: "claude-code",
        status,
        binaryPath: status === "not_installed" ? null : binaryPath,
        version: "2.1.358",
        minimumVersion: "2.0.0",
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
    ...(timeout !== undefined ? { signInTimeoutMillis: timeout } : {}),
  };
};

const signIn = async (
  login: string,
  options?: {
    readonly statuses?: ReadonlyArray<Status>;
    readonly codes?: ReadonlyArray<string>;
    readonly signal?: AbortSignal;
    readonly timeout?: number;
    /** Lets all of `timeout` pass, on faked timers, once Claude has started. */
    readonly timePasses?: boolean;
  },
) => {
  const claude = makeClaude(login);
  const pages: Array<{ readonly url: string; readonly codeUrl?: string }> = [];
  const refusals: Array<string | null> = [];
  let submit: ((code: string) => Promise<string | null>) | undefined;
  const pending = signInToClaude(
    depsFor(claude.binaryPath, options?.statuses ?? ["signed_out", "ready"], options?.timeout),
    options?.signal ?? new AbortController().signal,
    {
      onCode: (handler) => {
        submit = handler;
      },
      openPage: (page) => {
        pages.push(page);
        void (async () => {
          for (const code of options?.codes ?? []) {
            refusals.push((await submit?.(code)) ?? null);
          }
        })();
      },
    },
  );
  if (options?.timePasses === true) {
    await passTimeOnce(() => claude.calls().length > 0, options.timeout ?? 0);
  }
  return { result: await pending, pages, refusals, calls: claude.calls() };
};

const claudeOnCode = `print(); open(); onCode((code) => {
  if (!code.includes("#")) return console.error("That doesn't look like the full code. Copy all of it, including the # in the middle.");
  if (code === "right#code") process.exit(0);
  console.error("Couldn't log in: That code wasn't accepted. Sign in again to get a new code.");
  process.exit(1);
});`;

describe("Claude sign-in", () => {
  it("hands over the page that comes back by itself, and the one that ends in a code", async () => {
    const [both, printedOnly, unconfirmed] = await Promise.all([
      signIn("print(); open(); setTimeout(() => process.exit(0), 700);"),
      signIn("print(); setTimeout(() => process.exit(0), 3000);"),
      signIn("print(); open(); setTimeout(() => process.exit(0), 700);", {
        statuses: ["signed_out", "signed_out"],
      }),
    ]);
    assert.deepStrictEqual(both.result, { outcome: "done", message: null });
    assert.deepStrictEqual(both.pages, [{ url: openedPage, codeUrl: codePage }]);
    assert.deepStrictEqual(printedOnly.pages, [{ url: codePage, codeUrl: codePage }]);
    assert.strictEqual(unconfirmed.result.outcome, "failed");
    assert.strictEqual(validateSignInUrl("claude-code", openedPage), openedPage);
    assert.strictEqual(validateSignInUrl("claude-code", codePage), codePage);
    assert.isNull(validateSignInUrl("claude-code", "https://claude.ai.evil.example/oauth"));
  });

  it("asks again for half a code, and ends with Claude's own reason for a wrong one", async () => {
    const [mended, wrong] = await Promise.all([
      signIn(claudeOnCode, { codes: ["half", "right#code"] }),
      signIn(claudeOnCode, { codes: ["wrong#code"] }),
    ]);
    assert.deepStrictEqual(mended.refusals, [
      "That doesn't look like the full code. Copy all of it, including the # in the middle.",
      null,
    ]);
    assert.strictEqual(mended.result.outcome, "done");
    assert.deepStrictEqual(wrong.result, {
      outcome: "failed",
      message: "That code wasn't accepted. Sign in again to get a new code.",
    });
  });

  it("ends on a cancel or a timeout, and starts nothing when it is signed in already", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 800);
    const [cancelled, timedOut, ready] = await Promise.all([
      signIn("print(); open(); onCode(() => {});", { signal: controller.signal }),
      signIn("print(); open(); onCode(() => {});", { timeout: 1_200 }),
      signIn("", { statuses: ["ready"] }),
    ]);
    assert.deepStrictEqual(cancelled.result, { outcome: "cancelled", message: null });
    assert.include(timedOut.result.message ?? "", "timed out");
    assert.strictEqual(ready.result.outcome, "done");
    assert.deepStrictEqual(ready.calls, []);
  });
});

describe("a sign-in nobody finishes", () => {
  it("says it timed out because its time is over, whatever the clock says", async () => {
    // Timers don't go by this clock, and may be a moment ahead of it.
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    vi.useFakeTimers(timersToPass);
    try {
      const { result } = await signIn("onCode(() => {});", { timeout: 300_000, timePasses: true });
      assert.deepStrictEqual(result, {
        outcome: "failed",
        message: "Claude sign-in timed out. Try again.",
      });
    } finally {
      vi.useRealTimers();
      clock.mockRestore();
    }
  });

  it("says it did not finish when Claude itself gave up, however late", async () => {
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => (now += 60 * 60 * 1_000));
    try {
      const { result } = await signIn("process.exit(1);");
      assert.strictEqual(result.message, "Claude sign-in did not finish. Try again.");
    } finally {
      clock.mockRestore();
    }
  });
});

const signOut = async (logout: string, status: string) => {
  const claude = makeClaude("", logout, status);
  const result = await signOutOfClaude(
    depsFor(claude.binaryPath, ["ready"]),
    new AbortController().signal,
  );
  return { result, calls: claude.calls() };
};

describe("Claude sign-out", () => {
  it("is done only once Claude itself says nobody is signed in", async () => {
    const ok = "process.exit(0);";
    const [out, stillIn, unanswered, refused] = await Promise.all([
      signOut(ok, '{"loggedIn":false}'),
      signOut(ok, '{"loggedIn":true}'),
      signOut(ok, "not json"),
      signOut('console.error("Could not reach the keychain."); process.exit(1);', "{}"),
    ]);
    assert.deepStrictEqual(out.result, { outcome: "done", message: null });
    assert.deepStrictEqual(out.calls, ["auth logout", "auth status --json"]);
    assert.include(stillIn.result.message ?? "", "still has access");
    assert.include(unanswered.result.message ?? "", "couldn't check");
    assert.deepStrictEqual(refused.result, {
      outcome: "failed",
      message: "Could not reach the keychain.",
    });
  });
});
