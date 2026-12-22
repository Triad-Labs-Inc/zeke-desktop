import type { ProviderSetupResult, RunnerProviderCapability } from "@zeke/shared";
import { antigravityInstallCommand } from "../../studio/providerSetup.ts";
import { resolveFinderSafePathAsync } from "../pathResolver.ts";
import { buildProviderChildEnv, isRecord, studioClientVersion } from "./adapterUtils.ts";
import { antigravityColdStartGraceMillis } from "./antigravityProtocol.ts";
import { type CliDiscoveryDeps, type CliExecResult, defaultExecProbe } from "./cliDiscovery.ts";
import { JsonRpcTransportError } from "./jsonRpcTransport.ts";
import { type ProbeTracker, runJsonRpcProbe, sanitizeModelText } from "./modelDiscovery.ts";

/**
 * The two steps behind Studio's "Set up Antigravity" button. Both run only
 * after a click.
 *
 * Sign-in goes through ACP's own `authenticate`, the route Google documents for
 * third-party clients: the unmodified `agy` opens the browser, receives the
 * answer, and keeps the login. Studio never sees a token.
 */

const googleSignInMethodId = "oauth-personal";
export const antigravityInstallTimeoutMillis = 10 * 60 * 1_000;
export const antigravitySignInTimeoutMillis = 5 * 60 * 1_000;

export interface AntigravitySetupDeps {
  readonly probe: (signal: AbortSignal) => Promise<RunnerProviderCapability>;
  readonly tracker: ProbeTracker;
  readonly configDir: string | null;
  readonly discoveryDeps?: CliDiscoveryDeps;
  readonly installTimeoutMillis?: number;
  readonly signInTimeoutMillis?: number;
}

const done: ProviderSetupResult = { outcome: "done", message: null };
const cancelled: ProviderSetupResult = { outcome: "cancelled", message: null };
const failed = (message: string): ProviderSetupResult => ({ outcome: "failed", message });

const setupEnv = async (deps: AntigravitySetupDeps): Promise<Record<string, string>> => {
  const baseEnv = deps.discoveryDeps?.baseEnv ?? process.env;
  const resolvedPath =
    deps.discoveryDeps?.resolvedPath?.() ??
    (await resolveFinderSafePathAsync({
      ...(baseEnv.PATH !== undefined ? { currentPath: baseEnv.PATH } : {}),
      ...(baseEnv.HOME !== undefined ? { home: baseEnv.HOME } : {}),
      ...(baseEnv.SHELL !== undefined ? { shell: baseEnv.SHELL } : {}),
    }));
  return buildProviderChildEnv({
    provider: "antigravity",
    configDirEnvKey: "ANTIGRAVITY_HOME",
    configDir: deps.configDir,
    baseEnv,
    resolvedPath,
  });
};

/** The last line a failed command printed, which is where installers put the reason. */
const failureReason = (result: CliExecResult): string | null => {
  const lines = (result.stderr.trim().length > 0 ? result.stderr : result.stdout)
    .split("\n")
    .filter((line) => line.trim().length > 0);
  return sanitizeModelText(lines.at(-1), 300);
};

/** Installs `agy` with Google's installer, or updates one that is too old. */
export const installAntigravityCli = async (
  deps: AntigravitySetupDeps,
  signal: AbortSignal,
): Promise<ProviderSetupResult> => {
  const before = await deps.probe(signal);
  if (signal.aborted) {
    return cancelled;
  }
  if (before.status !== "not_installed" && before.status !== "unsupported_version") {
    return done;
  }
  // Google's installer stops when `agy` already exists, so an old one updates itself.
  const outdatedBinary = before.status === "unsupported_version" ? before.binaryPath : null;
  const [binary, args]: readonly [string, ReadonlyArray<string>] =
    outdatedBinary !== null
      ? [outdatedBinary, ["update"]]
      : ["/bin/bash", ["-c", `set -o pipefail; ${antigravityInstallCommand}`]];
  const execProbe = deps.discoveryDeps?.execProbe ?? defaultExecProbe;
  const result = await execProbe(binary, args, {
    env: await setupEnv(deps),
    timeoutMillis: deps.installTimeoutMillis ?? antigravityInstallTimeoutMillis,
    signal,
    tracker: deps.tracker,
  });
  if (signal.aborted) {
    return cancelled;
  }
  if (result.timedOut) {
    return failed(
      `The ${outdatedBinary !== null ? "update" : "install"} took too long. Check your connection, then try again.`,
    );
  }
  if (result.exitCode !== 0) {
    const reason = failureReason(result);
    const what = outdatedBinary !== null ? "The Antigravity CLI's update" : "Google's installer";
    return failed(
      reason === null ? `${what} did not finish. Try again.` : `${what} did not finish: ${reason}`,
    );
  }
  const after = await deps.probe(signal);
  if (signal.aborted) {
    return cancelled;
  }
  if (after.status === "not_installed") {
    return failed("The installer finished, but Studio still can't find the Antigravity CLI.");
  }
  if (after.status === "unsupported_version" && after.version === null) {
    // The first launch after an install can be too slow for the version check.
    return failed("The CLI is installed, but Studio couldn't check its version yet. Try again.");
  }
  if (after.status === "unsupported_version") {
    return failed(
      `Antigravity CLI is still older than ${after.minimumVersion ?? "the version Studio needs"}. Update it the way you installed it, then check again.`,
    );
  }
  return done;
};

const offersGoogleSignIn = (initResult: unknown): boolean =>
  isRecord(initResult) &&
  Array.isArray(initResult.authMethods) &&
  initResult.authMethods.some((method) => isRecord(method) && method.id === googleSignInMethodId);

/** Asks `agy acp` to sign in with Google and waits for the browser step to finish. */
export const signInToAntigravity = async (
  deps: AntigravitySetupDeps,
  signal: AbortSignal,
): Promise<ProviderSetupResult> => {
  const before = await deps.probe(signal);
  if (signal.aborted) {
    return cancelled;
  }
  if (before.status === "ready") {
    return done;
  }
  if (before.status !== "signed_out" || before.binaryPath === null) {
    return failed("Install the Antigravity CLI before signing in.");
  }

  const timeoutMillis = deps.signInTimeoutMillis ?? antigravitySignInTimeoutMillis;
  const deadline = Date.now() + timeoutMillis;
  let reason: string | null = null;
  const signedIn = await runJsonRpcProbe<true>({
    binaryPath: before.binaryPath,
    args: ["acp"],
    env: await setupEnv(deps),
    timeoutMillis,
    tracker: deps.tracker,
    signal,
    run: async (transport, remainingMillis) => {
      const initResult = await transport.request(
        "initialize",
        {
          protocolVersion: 1,
          clientInfo: { name: "zeke-desktop", version: studioClientVersion },
          clientCapabilities: {},
        },
        Math.min(remainingMillis(), antigravityColdStartGraceMillis),
      );
      if (!offersGoogleSignIn(initResult)) {
        reason =
          "This Antigravity CLI can't sign in from Studio. Run `agy login` in Terminal instead.";
        return null;
      }
      try {
        await transport.request(
          "authenticate",
          { methodId: googleSignInMethodId },
          remainingMillis(),
        );
        return true;
      } catch (error) {
        if (error instanceof JsonRpcTransportError && !error.isTransportFailure) {
          reason = sanitizeModelText(error.message, 300);
        }
        return null;
      }
    },
  });
  if (signal.aborted) {
    return cancelled;
  }
  if (signedIn === null) {
    if (reason !== null) {
      return failed(reason);
    }
    return failed(
      Date.now() >= deadline
        ? "Google sign-in timed out. Try again."
        : "Google sign-in did not finish. Try again.",
    );
  }
  const after = await deps.probe(signal);
  if (signal.aborted) {
    return cancelled;
  }
  return after.status === "ready"
    ? done
    : failed("Google sign-in finished, but Antigravity still reports signed out. Try again.");
};
