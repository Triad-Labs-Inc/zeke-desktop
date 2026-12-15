import type { StudioPlanStep, StudioProvider } from "@zeke/shared";
import { Effect } from "effect";
import { randomUUID } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import desktopPackageJson from "../../../package.json" with { type: "json" };
import type { AdapterRunInput } from "../HarnessAdapter.ts";
import { buildSanitizedChildEnv, resolveFinderSafePath } from "../pathResolver.ts";

/**
 * Shared pure utilities and stdio-child launcher used across all three Studio
 * CLI harness adapters (`claude`, `codex`, `agy`).
 */

export const studioClientVersion: string = desktopPackageJson.version;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Selects `fallbackPrompt` when an adapter fell back to a fresh native session after resume failed. */
export const resolveEffectivePrompt = (
  input: Pick<AdapterRunInput, "prompt" | "fallbackPrompt">,
  useFallback: boolean,
): string =>
  useFallback && typeof input.fallbackPrompt === "string" && input.fallbackPrompt.length > 0
    ? input.fallbackPrompt
    : input.prompt;

/** Clamps untrusted provider IDs to `StudioNonEmptyId` (1..128 chars). */
export const clampStudioId = (raw: unknown, fallback?: string): string => {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length > 0) {
      return trimmed.slice(0, 128);
    }
  }
  if (fallback !== undefined && fallback.length >= 1 && fallback.length <= 128) {
    return fallback;
  }
  return randomUUID();
};

/** Clamps untrusted provider titles/labels to `StudioTitle` (1..500 chars). */
export const clampStudioTitle = (raw: unknown, fallback: string): string => {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length > 0) {
      return trimmed.slice(0, 500);
    }
  }
  return fallback.slice(0, 500);
};

export const maxStudioActivityDetailChars = 600;
export const maxStudioActivityInlineChars = 140;

/** Clamps untrusted activity detail text to a bounded display length. */
export const clampActivityDetail = (
  raw: string,
  maxChars = maxStudioActivityDetailChars,
): string | null => {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  return maxChars <= 1
    ? trimmed.slice(0, maxChars)
    : `${trimmed.slice(0, maxChars - 1).trimEnd()}…`;
};

/**
 * Appends a status/error suffix (e.g. `\nError: ...` or `\nExit code 1`) to an
 * existing activity detail while reserving room for the suffix so long commands
 * never push failure diagnostics past the 600-char cap.
 */
export const appendActivityDetailSuffix = (
  existing: string | null,
  suffix: string,
  maxChars = maxStudioActivityDetailChars,
): string | null => {
  const cleanSuffix = suffix.trim();
  if (cleanSuffix.length === 0) {
    return existing !== null ? clampActivityDetail(existing, maxChars) : null;
  }
  if (existing === null || existing.trim().length === 0) {
    return clampActivityDetail(cleanSuffix, maxChars);
  }
  const boundedSuffix = clampActivityDetail(cleanSuffix, maxChars) ?? cleanSuffix;
  const separator = "\n";
  const prefixBudget = maxChars - separator.length - boundedSuffix.length;
  if (prefixBudget < 24) {
    return boundedSuffix;
  }
  const boundedPrefix = clampActivityDetail(existing, prefixBudget);
  return boundedPrefix !== null ? `${boundedPrefix}${separator}${boundedSuffix}` : boundedSuffix;
};

/** Extracts the first non-empty line of text, clamped for single-line activity titles. */
export const firstSingleLine = (raw: string, maxChars = maxStudioActivityInlineChars): string => {
  const firstLine =
    raw
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "";
  if (firstLine.length <= maxChars) {
    return firstLine;
  }
  return `${firstLine.slice(0, maxChars - 1).trimEnd()}…`;
};

/** Maps provider plan-step statuses onto `StudioPlanStep["status"]`. */
export const normalizePlanStepStatus = (raw: unknown): StudioPlanStep["status"] => {
  const value = typeof raw === "string" ? raw : "pending";
  if (value === "completed" || value === "done" || value === "skipped" || value === "deleted") {
    return "completed";
  }
  if (value === "in_progress" || value === "inProgress") {
    return "in_progress";
  }
  if (value === "failed") {
    return "failed";
  }
  return "pending";
};

/**
 * Builds an allowlisted child environment for a specific Studio provider.
 * Never leaks `ELECTRON_RUN_AS_NODE` or cross-provider env variables.
 */
export const buildProviderChildEnv = (options: {
  readonly provider: StudioProvider;
  readonly configDir: string | null;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly resolvedPath?: string;
  readonly extraEnv?: Readonly<Record<string, string | undefined>>;
}): Record<string, string> => {
  const baseEnv = options.baseEnv ?? process.env;
  const resolvedPath =
    options.resolvedPath ??
    resolveFinderSafePath(baseEnv.PATH !== undefined ? { currentPath: baseEnv.PATH } : undefined);
  const envAdditions: Record<string, string | undefined> = { ...options.extraEnv };

  if (options.provider === "claude-code") {
    const dir = options.configDir ?? baseEnv.CLAUDE_CONFIG_DIR;
    if (dir !== undefined) {
      envAdditions.CLAUDE_CONFIG_DIR = dir;
    }
  } else if (options.provider === "codex") {
    const dir = options.configDir ?? baseEnv.CODEX_HOME;
    if (dir !== undefined) {
      envAdditions.CODEX_HOME = dir;
    }
  } else if (options.provider === "antigravity") {
    const dir = options.configDir ?? baseEnv.ANTIGRAVITY_HOME;
    if (dir !== undefined) {
      envAdditions.ANTIGRAVITY_HOME = dir;
    }
  }

  return buildSanitizedChildEnv({
    baseEnv,
    extraEnv: envAdditions,
    resolvedPath,
  });
};

export interface SpawnedStdioTransport {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly terminate: () => Promise<void>;
}

/**
 * Spawns a tracked stdio JSON-RPC CLI child through `ProcessHost`, drains
 * `stderr` continuously to prevent 64 KiB OS pipe-buffer deadlocks, and binds
 * `terminate` to `processHost.terminateChild(pgid)` (never re-entering
 * `nativeInterrupt` hooks).
 */
export const spawnTrackedStdioChild = async (options: {
  readonly provider: StudioProvider;
  readonly runId: string;
  readonly binaryPath: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly configDir: string | null;
  readonly processHost: AdapterRunInput["processHost"];
  readonly sharedDaemon?: boolean;
  readonly killGraceMillis?: number;
}): Promise<SpawnedStdioTransport> => {
  const env = buildProviderChildEnv({
    provider: options.provider,
    configDir: options.configDir,
  });

  const spawned = await Effect.runPromise(
    options.processHost.spawnTracked({
      runId: options.runId,
      command: options.binaryPath,
      args: options.args,
      cwd: options.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      ...(options.sharedDaemon === true ? { sharedDaemon: true } : {}),
    }),
  );

  // Drain stderr continuously so verbose CLI diagnostics can never fill the
  // 64 KiB OS pipe buffer and deadlock child writes.
  if (spawned.child.stderr !== null) {
    spawned.child.stderr.on("error", () => undefined);
    spawned.child.stderr.resume();
  }

  if (spawned.child.stdin === null || spawned.child.stdout === null) {
    await Effect.runPromise(options.processHost.terminateChild(spawned.pgid, 500));
    throw new Error(`${options.provider}_stdio_unavailable`);
  }

  // Persistent no-op error listeners keep async EPIPE after transport.close()
  // from throwing an uncaught error and crashing the shared runner process.
  spawned.child.stdin.on("error", () => undefined);
  spawned.child.stdout.on("error", () => undefined);

  const graceMillis = options.killGraceMillis ?? 1_500;
  return {
    stdin: spawned.child.stdin,
    stdout: spawned.child.stdout,
    terminate: () =>
      Effect.runPromise(options.processHost.terminateChild(spawned.pgid, graceMillis)),
  };
};
