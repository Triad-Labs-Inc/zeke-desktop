import type { ProviderSetupResult } from "@zeke/shared";
import { isRecord, studioClientVersion } from "./adapterUtils.ts";
import {
  type JsonRpcNotification,
  type JsonRpcTransport,
  JsonRpcTransportError,
} from "./jsonRpcTransport.ts";
import { runJsonRpcProbe, sanitizeModelText } from "./modelDiscovery.ts";
import {
  type ProviderSignInDeps,
  resolveSignInEnv,
  setupCancelled,
  setupDone,
  setupFailed,
  signInTimeoutMillis,
} from "./providerSetupStep.ts";

/**
 * Signs in to and out of Codex through `codex app-server`, the protocol OpenAI
 * documents for other apps. Codex waits for the browser on its own local
 * address and keeps the login itself, so Studio never sees a token.
 */

const requestTimeoutMillis = 30_000;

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
export const signInToCodex = async (
  deps: ProviderSignInDeps,
  signal: AbortSignal,
  onSignInUrl: (url: string) => void,
): Promise<ProviderSetupResult> => {
  const before = await deps.probe(signal);
  if (signal.aborted) {
    return setupCancelled;
  }
  if (before.status === "ready") {
    return setupDone;
  }
  if (before.status !== "signed_out" || before.binaryPath === null) {
    return setupFailed("Install the Codex CLI before signing in.");
  }

  const env = await resolveSignInEnv(deps, "codex", "CODEX_HOME");
  const timeoutMillis = deps.signInTimeoutMillis ?? signInTimeoutMillis;
  const deadline = Date.now() + timeoutMillis;
  let reason: string | null = null;
  // Codex can report the end before Studio has read which sign-in it started.
  const ends: Array<LoginEnd> = [];
  let closed = false;
  let wake: (() => void) | undefined;

  const signedIn = await runJsonRpcProbe<true>({
    binaryPath: before.binaryPath,
    args: ["app-server", "--stdio"],
    env,
    timeoutMillis,
    tracker: deps.tracker,
    signal,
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
    run: async (transport, remainingMillis) => {
      try {
        await initialize(transport, remainingMillis);
        const started = await transport.request(
          "account/login/start",
          { type: "chatgpt" },
          Math.min(remainingMillis(), requestTimeoutMillis),
        );
        if (
          !isRecord(started) ||
          typeof started.authUrl !== "string" ||
          typeof started.loginId !== "string"
        ) {
          reason =
            "This Codex CLI can't sign in from Studio. Run `codex login` in Terminal instead.";
          return null;
        }
        const { authUrl, loginId } = started;
        onSignInUrl(authUrl);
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
        reason = refusalReason(error);
        return null;
      }
    },
  });
  if (signal.aborted) {
    return setupCancelled;
  }
  if (signedIn === null) {
    if (reason !== null) {
      return setupFailed(reason);
    }
    return setupFailed(
      Date.now() >= deadline
        ? "ChatGPT sign-in timed out. Try again."
        : "ChatGPT sign-in did not finish. Try again.",
    );
  }
  const after = await deps.probe(signal);
  if (signal.aborted) {
    return setupCancelled;
  }
  return after.status === "ready"
    ? setupDone
    : setupFailed("ChatGPT sign-in finished, but Codex still reports signed out. Try again.");
};

/** Signs Codex out on this Mac, and says so when something else still gives it access. */
export const signOutOfCodex = async (
  deps: ProviderSignInDeps,
  signal: AbortSignal,
): Promise<ProviderSetupResult> => {
  const before = await deps.probe(signal);
  if (signal.aborted) {
    return setupCancelled;
  }
  if (before.status === "signed_out") {
    return setupDone;
  }
  if (before.binaryPath === null) {
    return setupFailed("Studio can't find the Codex CLI.");
  }
  let reason: string | null = null;
  const signedOut = await runJsonRpcProbe<true>({
    binaryPath: before.binaryPath,
    args: ["app-server", "--stdio"],
    env: await resolveSignInEnv(deps, "codex", "CODEX_HOME"),
    timeoutMillis: requestTimeoutMillis,
    tracker: deps.tracker,
    signal,
    run: async (transport, remainingMillis) => {
      try {
        await initialize(transport, remainingMillis);
        await transport.request("account/logout", undefined, remainingMillis());
        return true;
      } catch (error) {
        reason = refusalReason(error);
        return null;
      }
    },
  });
  if (signal.aborted) {
    return setupCancelled;
  }
  if (signedOut === null) {
    return setupFailed(reason ?? "Codex did not sign out. Try again.");
  }
  const after = await deps.probe(signal);
  if (signal.aborted) {
    return setupCancelled;
  }
  return after.status === "ready"
    ? setupFailed(
        "Codex signed out, but it still has access through its own config or an API key set on this Mac.",
      )
    : setupDone;
};
