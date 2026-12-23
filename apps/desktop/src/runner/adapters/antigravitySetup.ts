import type { ProviderSetupResult, RunnerProviderCapability } from "@zeke/shared";
import { resolveFinderSafePathAsync } from "../pathResolver.ts";
import { buildProviderChildEnv, isRecord, studioClientVersion } from "./adapterUtils.ts";
import { antigravityColdStartGraceMillis } from "./antigravityProtocol.ts";
import type { CliDiscoveryDeps } from "./cliDiscovery.ts";
import { JsonRpcTransportError } from "./jsonRpcTransport.ts";
import { type ProbeTracker, runJsonRpcProbe, sanitizeModelText } from "./modelDiscovery.ts";
import { installVendorCli, vendorCliInstallTimeoutMillis } from "./vendorCliInstall.ts";

/**
 * The two steps behind Studio's "Set up Antigravity" button. Both run only
 * after a click.
 *
 * Sign-in goes through ACP's own `authenticate`, the route Google documents for
 * third-party clients: the unmodified `agy` opens the browser, receives the
 * answer, and keeps the login. Studio never sees a token.
 */

const googleSignInMethodId = "oauth-personal";
export const antigravityInstallTimeoutMillis = vendorCliInstallTimeoutMillis;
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

/** Installs `agy` with Google's installer, or updates one that is too old. */
export const installAntigravityCli = (
  deps: AntigravitySetupDeps,
  signal: AbortSignal,
): Promise<ProviderSetupResult> =>
  installVendorCli(
    {
      provider: "antigravity",
      cliLabel: "Antigravity CLI",
      installerLabel: "Google's installer",
      configDirEnvKey: "ANTIGRAVITY_HOME",
      configDir: deps.configDir,
      probe: deps.probe,
      tracker: deps.tracker,
      // Google's installer stops when `agy` already exists, so an old one updates itself.
      outdatedArgs: ["update"],
      ...(deps.discoveryDeps !== undefined ? { discoveryDeps: deps.discoveryDeps } : {}),
      ...(deps.installTimeoutMillis !== undefined
        ? { installTimeoutMillis: deps.installTimeoutMillis }
        : {}),
    },
    signal,
  );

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
  const baseEnv = deps.discoveryDeps?.baseEnv ?? process.env;
  const resolvedPath =
    deps.discoveryDeps?.resolvedPath?.() ??
    (await resolveFinderSafePathAsync({
      ...(baseEnv.PATH !== undefined ? { currentPath: baseEnv.PATH } : {}),
      ...(baseEnv.HOME !== undefined ? { home: baseEnv.HOME } : {}),
      ...(baseEnv.SHELL !== undefined ? { shell: baseEnv.SHELL } : {}),
    }));
  const signedIn = await runJsonRpcProbe<true>({
    binaryPath: before.binaryPath,
    args: ["acp"],
    env: buildProviderChildEnv({
      provider: "antigravity",
      configDirEnvKey: "ANTIGRAVITY_HOME",
      configDir: deps.configDir,
      baseEnv,
      resolvedPath,
    }),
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
