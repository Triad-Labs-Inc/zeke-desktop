import type { ProviderSetupResult } from "@zeke/shared";
import type { SignInBrowser } from "../HarnessAdapter.ts";
import { isRecord, studioClientVersion } from "./adapterUtils.ts";
import { parseCodexAccount } from "./codexAccount.ts";
import {
  isJsonRpcRequestTimeout,
  type JsonRpcNotification,
  type JsonRpcTransport,
  JsonRpcTransportError,
} from "./jsonRpcTransport.ts";
import { runJsonRpcProbe, sanitizeModelText } from "./modelDiscovery.ts";
import {
  type ProviderSignInDeps,
  resolveSignInEnv,
  runSignIn,
  runSignOut,
  signInTimedOut,
} from "./providerSetupStep.ts";

/**
 * Signs in to and out of Codex through `codex app-server`, the protocol OpenAI
 * documents for other apps. Codex waits for the browser on its own local
 * address and keeps the login itself, so Studio never sees a token.
 */

const requestTimeoutMillis = 30_000;

const names = { cli: "Codex", product: "ChatGPT", loginCommand: "codex login" };

/** Codex's own reason for a refusal; a transport that broke has none worth showing. */
const refusalReason = (error: unknown): string | null =>
  error instanceof JsonRpcTransportError && !error.isTransportFailure
    ? sanitizeModelText(error.message, 300)
    : null;

const initialize = async (
  transport: JsonRpcTransport,
  remainingMillis: () => number,
): Promise<void> => {
  await transport.request(
    "initialize",
    { clientInfo: { name: "zeke-desktop", version: studioClientVersion }, capabilities: null },
    Math.min(remainingMillis(), requestTimeoutMillis),
  );
  transport.notify("initialized", {});
};

interface LoginEnd {
  readonly loginId: string | null;
  readonly success: boolean;
  readonly reason: string | null;
}

const parseLoginEnd = ({ method, params }: JsonRpcNotification): LoginEnd | null =>
  method === "account/login/completed" && isRecord(params)
    ? {
        loginId: typeof params.loginId === "string" ? params.loginId : null,
        success: params.success === true,
        reason: sanitizeModelText(params.error, 300),
      }
    : null;

/** Asks Codex for a ChatGPT sign-in page, hands it over, and waits for the browser step. */
export const signInToCodex = (
  deps: ProviderSignInDeps,
  signal: AbortSignal,
  browser: SignInBrowser,
): Promise<ProviderSetupResult> =>
  runSignIn(deps, signal, names, async ({ binaryPath, signal: stop, limitMillis }) => {
    let reason: string | null = null;
    // Codex can report the end before Studio has read which sign-in it started.
    const ends: Array<LoginEnd> = [];
    let closed = false;
    let wake: (() => void) | undefined;

    const env = await resolveSignInEnv(deps, "codex", "CODEX_HOME");
    const signedIn = await runJsonRpcProbe<true>({
      binaryPath,
      args: ["app-server", "--stdio"],
      env,
      timeoutMillis: limitMillis,
      tracker: deps.tracker,
      signal: stop,
      onNotification: (notification) => {
        const end = parseLoginEnd(notification);
        if (end !== null) {
          ends.push(end);
          wake?.();
        }
      },
      onClose: () => {
        closed = true;
        wake?.();
      },
      run: async (transport) => {
        try {
          // `stop` ends these too: a limit reckoned from the clock could come a moment before it.
          await initialize(transport, () => limitMillis);
          const started = await transport.request(
            "account/login/start",
            { type: "chatgpt" },
            requestTimeoutMillis,
          );
          if (
            !isRecord(started) ||
            typeof started.authUrl !== "string" ||
            typeof started.loginId !== "string"
          ) {
            reason = `This Codex CLI can't sign in from Studio. Run \`${names.loginCommand}\` in Terminal instead.`;
            return null;
          }
          const { authUrl, loginId } = started;
          browser.openPage({ url: authUrl });
          for (;;) {
            const end = ends.find((entry) => entry.loginId === loginId);
            if (end !== undefined) {
              reason = end.reason;
              return end.success ? true : null;
            }
            if (closed) {
              return null;
            }
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
          }
        } catch (error) {
          reason = isJsonRpcRequestTimeout(error)
            ? signInTimedOut(names.product)
            : refusalReason(error);
          return null;
        }
      },
    });
    return { signedIn: signedIn === true, reason };
  });

/** One request to a fresh `codex app-server`; `null` when it broke, with its reason if it gave one. */
const askCodex = async <T>(
  deps: ProviderSignInDeps,
  signal: AbortSignal,
  binaryPath: string,
  ask: (transport: JsonRpcTransport, remainingMillis: number) => Promise<T>,
): Promise<{ readonly answer: T | null; readonly reason: string | null }> => {
  let reason: string | null = null;
  const answer = await runJsonRpcProbe<T>({
    binaryPath,
    args: ["app-server", "--stdio"],
    env: await resolveSignInEnv(deps, "codex", "CODEX_HOME"),
    timeoutMillis: requestTimeoutMillis,
    tracker: deps.tracker,
    signal,
    run: async (transport, remainingMillis) => {
      try {
        await initialize(transport, remainingMillis);
        return await ask(transport, remainingMillis());
      } catch (error) {
        reason = refusalReason(error);
        return null;
      }
    },
  });
  return { answer, reason };
};

export const signOutOfCodex = (
  deps: ProviderSignInDeps,
  signal: AbortSignal,
): Promise<ProviderSetupResult> =>
  runSignOut(deps, signal, names, {
    signOut: async (binaryPath) => {
      const { answer, reason } = await askCodex(
        deps,
        signal,
        binaryPath,
        async (transport, timeoutMillis) => {
          await transport.request("account/logout", undefined, timeoutMillis);
          return true;
        },
      );
      return { signedOut: answer === true, reason };
    },
    isSignedIn: async (binaryPath) => {
      const { answer } = await askCodex(deps, signal, binaryPath, (transport, timeoutMillis) =>
        transport.request("account/read", { refreshToken: false }, timeoutMillis),
      );
      return isRecord(answer) && answer.account !== undefined
        ? parseCodexAccount(answer).signedIn
        : null;
    },
  });
