import type { CliUpdateOffer, ProviderSetupResult, RunnerProviderCapability } from "@zeke/shared";
import { realpath } from "node:fs/promises";
import semver from "semver";
import {
  type GuidedInstallProvider,
  selfUpdateArgs,
  vendorInstallCommands,
} from "../../studio/providerSetup.ts";
import { buildSanitizedChildEnv, resolveFinderSafePathAsync } from "../pathResolver.ts";
import { resolveConfigDir } from "../providerEnv.ts";
import { type CliDiscoveryDeps, type CliExecResult, defaultExecProbe } from "./cliDiscovery.ts";
import { type ProbeTracker, sanitizeModelText } from "./modelDiscovery.ts";

/**
 * Shared one-click installer/updater for curl-installable CLI tools
 * (`claude-code`, `codex`, `antigravity`, `opencode`).
 *
 * Security & privacy invariants:
 * - Runs ONLY after an explicit click, strictly executing static allowlisted
 *   vendor commands from `vendorInstallCommands` (or the vendor binary's own
 *   self-update subcommand when configured via `outdatedArgs`).
 * - Uses `buildSanitizedChildEnv` (common shell/proxy/TLS vars + optional
 *   config dir only — NEVER `ELECTRON_RUN_AS_NODE` and NEVER provider API keys
 *   or cloud credentials from `pickProviderEnv`).
 * - Tracks the installer process group via `ProbeTracker` so Cancel, workspace
 *   switch, timeout, or runner shutdown reaps it cleanly.
 */

export const vendorCliInstallTimeoutMillis = 10 * 60 * 1_000;

export interface VendorCliInstallDeps {
  readonly provider: GuidedInstallProvider;
  readonly cliLabel: string;
  readonly installerLabel: string;
  readonly configDirEnvKey: string;
  readonly configDir: string | null;
  readonly probe: (signal: AbortSignal) => Promise<RunnerProviderCapability>;
  readonly tracker: ProbeTracker;
  /**
   * When set, an outdated binary (`unsupported_version`) updates itself with
   * `[binaryPath, ...outdatedArgs]` instead of re-running the curl script
   * (needed for installers like Google's `agy` that stop when a binary exists).
   */
  readonly outdatedArgs?: ReadonlyArray<string>;
  readonly discoveryDeps?: CliDiscoveryDeps;
  readonly installTimeoutMillis?: number;
}

const done: ProviderSetupResult = { outcome: "done", message: null };
const cancelled: ProviderSetupResult = { outcome: "cancelled", message: null };
const failed = (message: string): ProviderSetupResult => ({ outcome: "failed", message });

/**
 * Builds a minimal, secret-free child environment for running vendor curl
 * installers: only standard OS/proxy/TLS variables, Finder-safe `PATH`, and
 * the provider's non-secret config-dir variable if configured.
 */
export const buildVendorInstallerEnv = async (deps: {
  readonly configDirEnvKey: string;
  readonly configDir: string | null;
  readonly discoveryDeps?: CliDiscoveryDeps;
}): Promise<Record<string, string>> => {
  const baseEnv = deps.discoveryDeps?.baseEnv ?? process.env;
  const resolvedPath =
    deps.discoveryDeps?.resolvedPath?.() ??
    (await resolveFinderSafePathAsync({
      ...(baseEnv.PATH !== undefined ? { currentPath: baseEnv.PATH } : {}),
      ...(baseEnv.HOME !== undefined ? { home: baseEnv.HOME } : {}),
      ...(baseEnv.SHELL !== undefined ? { shell: baseEnv.SHELL } : {}),
    }));
  const configDir = resolveConfigDir(deps.configDir, baseEnv[deps.configDirEnvKey]);
  return buildSanitizedChildEnv({
    baseEnv,
    resolvedPath,
    ...(configDir !== null ? { extraEnv: { [deps.configDirEnvKey]: configDir } } : {}),
  });
};

/** The last line a failed command printed, which is where installers put the reason. */
const failureReason = (result: CliExecResult): string | null => {
  const lines = (result.stderr.trim().length > 0 ? result.stderr : result.stdout)
    .split("\n")
    .filter((line) => line.trim().length > 0);
  return sanitizeModelText(lines.at(-1), 300);
};

/** Runs the vendor's official installer (or self-updater) and verifies the installed CLI. */
export const installVendorCli = async (
  deps: VendorCliInstallDeps,
  signal: AbortSignal,
): Promise<ProviderSetupResult> => {
  if (signal.aborted) {
    return cancelled;
  }
  const before = await deps.probe(signal);
  if (signal.aborted) {
    return cancelled;
  }
  if (before.status !== "not_installed" && before.status !== "unsupported_version") {
    return done;
  }
  const isUpdate = before.status === "unsupported_version";
  const outdatedBinary =
    isUpdate && deps.outdatedArgs !== undefined && before.binaryPath !== null
      ? before.binaryPath
      : null;
  const installCommand = vendorInstallCommands[deps.provider];
  const [binary, args]: readonly [string, ReadonlyArray<string>] =
    outdatedBinary !== null && deps.outdatedArgs !== undefined
      ? [outdatedBinary, deps.outdatedArgs]
      : ["/bin/bash", ["-c", `set -o pipefail; ${installCommand}`]];

  const env = await buildVendorInstallerEnv(deps);
  if (signal.aborted) {
    return cancelled;
  }

  const execProbe = deps.discoveryDeps?.execProbe ?? defaultExecProbe;
  const result = await execProbe(binary, args, {
    env,
    timeoutMillis: deps.installTimeoutMillis ?? vendorCliInstallTimeoutMillis,
    signal,
    tracker: deps.tracker,
    allowLargeOutput: true,
  });
  if (signal.aborted) {
    return cancelled;
  }
  if (result.timedOut) {
    return failed(
      `The ${isUpdate ? "update" : "install"} took too long. Check your connection, then try again.`,
    );
  }
  if (result.exitCode !== 0) {
    const reason = failureReason(result);
    const what = outdatedBinary !== null ? `The ${deps.cliLabel}'s update` : deps.installerLabel;
    return failed(
      reason === null ? `${what} did not finish. Try again.` : `${what} did not finish: ${reason}`,
    );
  }

  // Refresh the cached login-shell PATH so shell-profile edits made by the
  // installer (e.g. prepending `~/.local/bin` or `~/.opencode/bin`) take effect
  // immediately instead of letting an older shadowed binary win the post-probe.
  if (deps.discoveryDeps?.resolvedPath === undefined) {
    const baseEnv = deps.discoveryDeps?.baseEnv ?? process.env;
    await resolveFinderSafePathAsync({
      forceRefresh: true,
      ...(baseEnv.PATH !== undefined ? { currentPath: baseEnv.PATH } : {}),
      ...(baseEnv.HOME !== undefined ? { home: baseEnv.HOME } : {}),
      ...(baseEnv.SHELL !== undefined ? { shell: baseEnv.SHELL } : {}),
    });
    if (signal.aborted) {
      return cancelled;
    }
  }

  const after = await deps.probe(signal);
  if (signal.aborted) {
    return cancelled;
  }
  if (after.status === "not_installed") {
    return failed(`The installer finished, but Studio still can't find ${deps.cliLabel}.`);
  }
  if (after.status === "unsupported_version" && after.version === null) {
    // The first launch after an install can be too slow for the version check.
    return failed("The CLI is installed, but Studio couldn't check its version yet. Try again.");
  }
  if (after.status === "unsupported_version") {
    return failed(
      `${deps.cliLabel} is still older than ${after.minimumVersion ?? "the version Studio needs"}. Update it the way you installed it, then check again.`,
    );
  }
  return done;
};

/**
 * Lets a CLI its vendor's installer put in place update itself. Main offers this
 * only for such an install: over a package manager's copy it would leave two.
 */
export const updateVendorCli = async (
  deps: VendorCliInstallDeps & {
    /** Variables the updater needs to find the install it belongs to. */
    readonly envFor?: (realBinaryPath: string) => Readonly<Record<string, string>>;
  },
  offer: CliUpdateOffer | undefined,
  signal: AbortSignal,
): Promise<ProviderSetupResult> => {
  const before = await deps.probe(signal);
  if (signal.aborted) {
    return cancelled;
  }
  const realBinaryPath =
    before.binaryPath === null ? null : await realpath(before.binaryPath).catch(() => null);
  if (
    offer === undefined ||
    before.binaryPath === null ||
    realBinaryPath !== offer.realBinaryPath ||
    before.version !== offer.fromVersion
  ) {
    return failed(`${deps.cliLabel} changed since that check. Check for updates again.`);
  }
  const env = {
    ...(await buildVendorInstallerEnv(deps)),
    ...deps.envFor?.(realBinaryPath),
  };
  if (signal.aborted) {
    return cancelled;
  }
  const result = await (deps.discoveryDeps?.execProbe ?? defaultExecProbe)(
    before.binaryPath,
    selfUpdateArgs(deps.provider, offer.toVersion),
    {
      env,
      timeoutMillis: deps.installTimeoutMillis ?? vendorCliInstallTimeoutMillis,
      signal,
      tracker: deps.tracker,
      allowLargeOutput: true,
    },
  );
  if (signal.aborted) {
    return cancelled;
  }
  if (result.timedOut) {
    return failed("The update took too long. Check your connection, then try again.");
  }
  if (result.exitCode !== 0) {
    const reason = failureReason(result);
    return failed(
      reason === null
        ? "The update did not finish. Try again."
        : `The update did not finish: ${reason}`,
    );
  }
  const after = await deps.probe(signal);
  if (signal.aborted) {
    return cancelled;
  }
  const version = semver.valid(after.version);
  if (after.binaryPath === null || version === null) {
    return failed(
      `The update finished, but Studio can't read ${deps.cliLabel}'s version now. Check again.`,
    );
  }
  return semver.gt(version, offer.fromVersion)
    ? done
    : failed(`${deps.cliLabel} found no newer version to install, and is on ${version}.`);
};

/** A step this tool leaves to the person, who runs its own command. */
export const unsupportedSetupStep = (command: string): ProviderSetupResult => ({
  outcome: "failed",
  message: `Studio can't do this for you. Run \`${command}\` in Terminal instead.`,
});
