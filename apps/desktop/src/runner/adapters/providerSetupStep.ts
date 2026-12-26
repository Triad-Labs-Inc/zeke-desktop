import type { ProviderSetupResult, RunnerProviderCapability, StudioProvider } from "@zeke/shared";
import { resolveFinderSafePathAsync } from "../pathResolver.ts";
import { buildProviderChildEnv } from "./adapterUtils.ts";
import type { CliDiscoveryDeps } from "./cliDiscovery.ts";
import type { ProbeTracker } from "./modelDiscovery.ts";

/** What the sign-in and sign-out steps of every vendor share. */

export const signInTimeoutMillis = 5 * 60 * 1_000;

export interface ProviderSignInDeps {
  readonly probe: (signal: AbortSignal) => Promise<RunnerProviderCapability>;
  readonly tracker: ProbeTracker;
  readonly configDir: string | null;
  readonly discoveryDeps?: CliDiscoveryDeps;
  readonly signInTimeoutMillis?: number;
}

export const setupDone: ProviderSetupResult = { outcome: "done", message: null };
export const setupCancelled: ProviderSetupResult = { outcome: "cancelled", message: null };
export const setupFailed = (message: string): ProviderSetupResult => ({
  outcome: "failed",
  message,
});

/** The environment the vendor's own CLI signs in with: the same one its runs and checks get. */
export const resolveSignInEnv = async (
  deps: Pick<ProviderSignInDeps, "configDir" | "discoveryDeps">,
  provider: StudioProvider,
  configDirEnvKey: string,
): Promise<Record<string, string>> => {
  const baseEnv = deps.discoveryDeps?.baseEnv ?? process.env;
  const resolvedPath =
    deps.discoveryDeps?.resolvedPath?.() ??
    (await resolveFinderSafePathAsync({
      ...(baseEnv.PATH !== undefined ? { currentPath: baseEnv.PATH } : {}),
      ...(baseEnv.HOME !== undefined ? { home: baseEnv.HOME } : {}),
      ...(baseEnv.SHELL !== undefined ? { shell: baseEnv.SHELL } : {}),
    }));
  return buildProviderChildEnv({
    provider,
    configDirEnvKey,
    configDir: deps.configDir,
    baseEnv,
    resolvedPath,
  });
};

export interface ProviderSignInNames {
  /** The tool, such as "Claude Code". */
  readonly cli: string;
  /** What the person signs in to, such as "Claude". */
  readonly product: string;
  readonly loginCommand: string;
}

export interface SignInAttempt {
  readonly binaryPath: string;
  readonly remainingMillis: () => number;
}

/** Runs a sign-in only when one is needed, and believes it only once a fresh check agrees. */
export const runSignIn = async (
  deps: ProviderSignInDeps,
  signal: AbortSignal,
  names: ProviderSignInNames,
  attempt: (attempt: SignInAttempt) => Promise<{
    readonly signedIn: boolean;
    readonly reason: string | null;
  }>,
): Promise<ProviderSetupResult> => {
  const before = await deps.probe(signal);
  if (signal.aborted) {
    return setupCancelled;
  }
  if (before.status === "ready") {
    return setupDone;
  }
  if (before.status !== "signed_out" || before.binaryPath === null) {
    return setupFailed(`Install ${names.cli} before signing in.`);
  }
  const deadline = Date.now() + (deps.signInTimeoutMillis ?? signInTimeoutMillis);
  const { signedIn, reason } = await attempt({
    binaryPath: before.binaryPath,
    remainingMillis: () => Math.max(1, deadline - Date.now()),
  });
  if (signal.aborted) {
    return setupCancelled;
  }
  if (!signedIn) {
    return setupFailed(
      reason ??
        (Date.now() >= deadline
          ? `${names.product} sign-in timed out. Try again.`
          : `${names.product} sign-in did not finish. Try again.`),
    );
  }
  const after = await deps.probe(signal);
  if (signal.aborted) {
    return setupCancelled;
  }
  return after.status === "ready"
    ? setupDone
    : setupFailed(
        `${names.product} sign-in finished, but ${names.cli} still reports signed out. Try again.`,
      );
};

export interface SignOutSteps {
  readonly signOut: (binaryPath: string) => Promise<{
    readonly signedOut: boolean;
    readonly reason: string | null;
  }>;
  /** What the CLI itself says afterwards; `null` when it gave no answer. */
  readonly isSignedIn: (binaryPath: string) => Promise<boolean | null>;
}

/**
 * Signs the CLI out on this Mac. The status Studio shows also says "signed out"
 * for a CLI that did not answer, so this never goes by it: it always asks for
 * the sign-out, and is done only once the CLI itself says nobody is signed in.
 */
export const runSignOut = async (
  deps: ProviderSignInDeps,
  signal: AbortSignal,
  names: Pick<ProviderSignInNames, "cli">,
  { signOut, isSignedIn }: SignOutSteps,
): Promise<ProviderSetupResult> => {
  const { binaryPath } = await deps.probe(signal);
  if (signal.aborted) {
    return setupCancelled;
  }
  if (binaryPath === null) {
    return setupFailed(`Studio can't find ${names.cli}.`);
  }
  const { signedOut, reason } = await signOut(binaryPath);
  if (signal.aborted) {
    return setupCancelled;
  }
  if (!signedOut) {
    return setupFailed(reason ?? `${names.cli} did not sign out. Try again.`);
  }
  const signedIn = await isSignedIn(binaryPath);
  if (signal.aborted) {
    return setupCancelled;
  }
  if (signedIn === null) {
    return setupFailed(`Studio couldn't check that ${names.cli} signed out. Try again.`);
  }
  return signedIn
    ? setupFailed(
        `${names.cli} signed out, but it still has access through its own config or an API key set on this Mac.`,
      )
    : setupDone;
};
