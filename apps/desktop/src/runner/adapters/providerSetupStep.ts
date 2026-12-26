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
