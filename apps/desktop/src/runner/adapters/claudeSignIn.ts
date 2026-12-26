import type { ProviderSetupResult } from "@zeke/shared";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SignInBrowser } from "../HarnessAdapter.ts";
import { isRecord } from "./adapterUtils.ts";
import { defaultExecProbe } from "./cliDiscovery.ts";
import { sanitizeModelText } from "./modelDiscovery.ts";
import {
  type ProviderSignInDeps,
  resolveSignInEnv,
  runSignIn,
  runSignOut,
  type SignInAttempt,
} from "./providerSetupStep.ts";

/**
 * Signs in to and out of Claude Code by running its own `claude auth login` and
 * `claude auth logout` unchanged. Claude keeps the login itself. The one thing
 * Studio passes on is the one-time code a person pastes, when their browser
 * could not come back to this Mac by itself.
 */

const commandTimeoutMillis = 30_000;
const pagePollMillis = 100;
const pageGraceMillis = 1_500;
/** Claude turns an incomplete code down at once; after this it is at work on the code. */
const codeAnswerMillis = 1_500;
const maxOutputLength = 64 * 1024;

const names = { cli: "Claude Code", product: "Claude", loginCommand: "claude auth login" };

const quoteForShell = (value: string): string => `'${value.replaceAll("'", `'"'"'`)}'`;

const firstHttpsUrl = (text: string): string | null => /https:\/\/\S+/.exec(text)?.[0] ?? null;

/** Claude's last whole line of complaint, without what could name the sign-in itself. */
const complaint = (stderr: string): string | null => {
  const line = stderr
    .split("\n")
    .map((entry) => entry.trim())
    .findLast((entry) => entry.length > 0);
  return line === undefined || line.includes("://")
    ? null
    : sanitizeModelText(line.replace(/^Couldn't log in:\s*/, ""), 300);
};

const attemptSignIn = async (
  deps: ProviderSignInDeps,
  signal: AbortSignal,
  browser: SignInBrowser,
  attempt: SignInAttempt,
): Promise<{ readonly signedIn: boolean; readonly reason: string | null }> => {
  const folder = await mkdtemp(path.join(tmpdir(), "zeke-claude-sign-in-"));
  try {
    // Stands in for the browser and notes the page Claude asks it to open, which comes
    // back to this Mac by itself; the page Claude prints ends in a code to paste.
    const openedPath = path.join(folder, "opened");
    const helper = path.join(folder, "browser");
    await writeFile(
      helper,
      `#!/bin/sh\nprintf '%s\\n' "$1" > ${quoteForShell(`${openedPath}.part`)} && mv ${quoteForShell(`${openedPath}.part`)} ${quoteForShell(openedPath)}\n`,
      { mode: 0o700 },
    );
    const env = {
      ...(await resolveSignInEnv(deps, "claude-code", "CLAUDE_CONFIG_DIR")),
      BROWSER: helper,
    };
    if (signal.aborted) {
      return { signedIn: false, reason: null };
    }
    const handle = deps.tracker.spawnTrackedProbeChild(
      attempt.binaryPath,
      ["auth", "login", "--claudeai"],
      env,
    );
    if (handle === null) {
      return { signedIn: false, reason: "Claude Code did not start." };
    }
    const { child } = handle;

    return await new Promise((resolve) => {
      let printed = "";
      let complaints = "";
      let seenAt: number | null = null;
      let handedOver = false;
      let polling = false;
      let settled = false;
      let answerCode: ((refusal: string | null) => void) | null = null;

      const settle = (result: { readonly signedIn: boolean; readonly reason: string | null }) => {
        if (settled) {
          return;
        }
        settled = true;
        clearInterval(poll);
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
        answerCode?.(null);
        deps.tracker.terminateProbeHandle(handle);
        resolve(result);
      };
      const stop = () => settle({ signedIn: false, reason: null });
      signal.addEventListener("abort", stop, { once: true });
      const timer = setTimeout(stop, attempt.remainingMillis());

      const lookForPage = async () => {
        if (polling || handedOver || settled) {
          return;
        }
        polling = true;
        const opened = firstHttpsUrl(await readFile(openedPath, "utf8").catch(() => ""));
        polling = false;
        // A URL still being written has no line end after it yet.
        const codeUrl = firstHttpsUrl(printed.slice(0, printed.lastIndexOf("\n") + 1));
        if (settled || (opened === null && codeUrl === null)) {
          return;
        }
        // Both pages come within moments of each other; go on with one if the other doesn't.
        seenAt ??= Date.now();
        if ((opened === null || codeUrl === null) && Date.now() - seenAt < pageGraceMillis) {
          return;
        }
        handedOver = true;
        clearInterval(poll);
        const url = opened ?? codeUrl;
        if (url !== null) {
          browser.openPage({ url, ...(codeUrl !== null ? { codeUrl } : {}) });
        }
      };
      const poll = setInterval(() => {
        void lookForPage();
      }, pagePollMillis);

      child.stdout.on("data", (chunk: Buffer) => {
        if (printed.length < maxOutputLength) {
          printed += chunk.toString("utf8");
        }
      });
      child.stderr.on("data", (chunk: Buffer) => {
        complaints = (complaints + chunk.toString("utf8")).slice(-maxOutputLength);
      });

      browser.onCode((code) => {
        if (settled || answerCode !== null) {
          return Promise.resolve("Claude Code is still checking the last code.");
        }
        complaints = "";
        return new Promise<string | null>((answer) => {
          const answerTimer = setTimeout(
            () => answerCode?.(complaint(complaints)),
            codeAnswerMillis,
          );
          answerCode = (refusal) => {
            clearTimeout(answerTimer);
            answerCode = null;
            answer(refusal);
          };
          child.stdin.write(`${code}\n`);
        });
      });

      child.once("error", () => {
        settle({ signedIn: false, reason: "Claude Code did not start." });
      });
      child.once("close", (exitCode) => {
        settle({ signedIn: exitCode === 0, reason: complaint(complaints) });
      });
    });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
};

export const signInToClaude = (
  deps: ProviderSignInDeps,
  signal: AbortSignal,
  browser: SignInBrowser,
): Promise<ProviderSetupResult> =>
  runSignIn(deps, signal, names, (attempt) => attemptSignIn(deps, signal, browser, attempt));

export const signOutOfClaude = (
  deps: ProviderSignInDeps,
  signal: AbortSignal,
): Promise<ProviderSetupResult> => {
  const runClaude = async (binaryPath: string, args: ReadonlyArray<string>) =>
    (deps.discoveryDeps?.execProbe ?? defaultExecProbe)(binaryPath, args, {
      env: await resolveSignInEnv(deps, "claude-code", "CLAUDE_CONFIG_DIR"),
      timeoutMillis: commandTimeoutMillis,
      signal,
      tracker: deps.tracker,
    });
  return runSignOut(deps, signal, names, {
    signOut: async (binaryPath) => {
      const result = await runClaude(binaryPath, ["auth", "logout"]);
      return { signedOut: result.exitCode === 0, reason: complaint(result.stderr) };
    },
    isSignedIn: async (binaryPath) => {
      const { stdout } = await runClaude(binaryPath, ["auth", "status", "--json"]);
      try {
        const status: unknown = JSON.parse(stdout);
        return isRecord(status) && typeof status.loggedIn === "boolean" ? status.loggedIn : null;
      } catch {
        return null;
      }
    },
  });
};
