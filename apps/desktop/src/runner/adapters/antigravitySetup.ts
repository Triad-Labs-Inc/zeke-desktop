import type { CliUpdateOffer, ProviderSetupResult } from "@zeke/shared";
import { isRecord, studioClientVersion } from "./adapterUtils.ts";
import { antigravityColdStartGraceMillis } from "./antigravityProtocol.ts";
import { isJsonRpcRequestTimeout, JsonRpcTransportError } from "./jsonRpcTransport.ts";
import { runJsonRpcProbe, sanitizeModelText } from "./modelDiscovery.ts";
import {
  type ProviderSignInDeps,
  resolveSignInEnv,
  setupCancelled as cancelled,
  setupDone as done,
  setupFailed as failed,
  signInTimedOut,
  signInTimeoutMillis,
  withTimeLimit,
} from "./providerSetupStep.ts";
import {
  installVendorCli,
  updateVendorCli,
  vendorCliInstallTimeoutMillis,
} from "./vendorCliInstall.ts";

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

export interface AntigravitySetupDeps extends ProviderSignInDeps {
  readonly installTimeoutMillis?: number;
}

const installDepsFor = (deps: AntigravitySetupDeps) => ({
  provider: "antigravity" as const,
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
});

/** Installs `agy` with Google's installer, or updates one that is too old. */
export const installAntigravityCli = (
  deps: AntigravitySetupDeps,
  signal: AbortSignal,
): Promise<ProviderSetupResult> => installVendorCli(installDepsFor(deps), signal);

export const updateAntigravityCli = (
  deps: AntigravitySetupDeps,
  offer: CliUpdateOffer | undefined,
  signal: AbortSignal,
): Promise<ProviderSetupResult> => updateVendorCli(installDepsFor(deps), offer, signal);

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

  const { binaryPath } = before;
  const timeoutMillis = deps.signInTimeoutMillis ?? signInTimeoutMillis;
  let reason: string | null = null;
  const { result: signedIn, isTimeUp } = await withTimeLimit(signal, timeoutMillis, async (stop) =>
    runJsonRpcProbe<true>({
      binaryPath,
      args: ["acp"],
      env: await resolveSignInEnv(deps, "antigravity", "ANTIGRAVITY_HOME"),
      timeoutMillis,
      tracker: deps.tracker,
      signal: stop,
      run: async (transport) => {
        try {
          // `stop` ends these requests too: a limit reckoned from the clock could come a moment before it.
          const initResult = await transport.request(
            "initialize",
            {
              protocolVersion: 1,
              clientInfo: { name: "zeke-desktop", version: studioClientVersion },
              clientCapabilities: {},
            },
            antigravityColdStartGraceMillis,
          );
          if (!offersGoogleSignIn(initResult)) {
            reason =
              "This Antigravity CLI can't sign in from Studio. Run `agy login` in Terminal instead.";
            return null;
          }
          await transport.request(
            "authenticate",
            { methodId: googleSignInMethodId },
            timeoutMillis,
          );
          return true;
        } catch (error) {
          if (isJsonRpcRequestTimeout(error)) {
            reason = signInTimedOut("Google");
          } else if (error instanceof JsonRpcTransportError && !error.isTransportFailure) {
            reason = sanitizeModelText(error.message, 300);
          }
          return null;
        }
      },
    }),
  );
  if (signal.aborted) {
    return cancelled;
  }
  if (signedIn === null) {
    if (reason !== null) {
      return failed(reason);
    }
    return failed(
      isTimeUp ? signInTimedOut("Google") : "Google sign-in did not finish. Try again.",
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
