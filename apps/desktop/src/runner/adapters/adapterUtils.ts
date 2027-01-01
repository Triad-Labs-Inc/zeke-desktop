import type { StudioApprovalKind, StudioPlanStep, StudioProvider } from "@zeke/shared";
import { Effect } from "effect";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import desktopPackageJson from "../../../package.json" with { type: "json" };
import { canonicalizePathWithMissingTail } from "../../studio/pathContainment.ts";
import type { AdapterRunInput } from "../HarnessAdapter.ts";
import { buildSanitizedChildEnv } from "../pathResolver.ts";
import { pickProviderEnv, resolveConfigDir } from "../providerEnv.ts";

/**
 * Shared pure utilities and stdio-child launcher used across Studio's
 * user-installed CLI harness adapters.
 */

export const studioClientVersion: string = desktopPackageJson.version;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** One-way account identity, so an account switch is noticed without keeping who it was. */
export const hashAccountFingerprint = (provider: StudioProvider, material: string): string =>
  `${provider}:${createHash("sha256").update(`${provider}\0${material}`).digest("hex").slice(0, 16)}`;

/** Canonicalizes a filesystem path, resolving symlinked ancestors even for missing tails. */
export const canonicalizeFsPath = (rawPath: string): string => {
  const resolved = path.resolve(rawPath);
  return canonicalizePathWithMissingTail(resolved) ?? resolved;
};

/**
 * Races `promise` against `signal` while attaching a no-op rejection handler
 * so an abort winning over a subsequent rejection never crashes Node with
 * `UnhandledPromiseRejection`.
 */
export const raceWithAbort = async <T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<{ readonly aborted: true } | { readonly aborted: false; readonly value: T }> => {
  void promise.catch(() => undefined);
  if (signal.aborted) {
    return { aborted: true };
  }
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      promise.then((value) => ({ aborted: false as const, value })),
      new Promise<{ readonly aborted: true }>((resolve) => {
        onAbort = () => resolve({ aborted: true });
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }
  }
};

export const raceWithTimeout = <T>(
  promise: Promise<T>,
  timeoutMillis: number,
): Promise<{ readonly timedOut: true } | { readonly timedOut: false; readonly value: T }> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      resolve({ timedOut: true });
    }, timeoutMillis);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve({ timedOut: false, value });
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });

/**
 * What to do in Full access with a request that would otherwise ask the person, who chose it
 * to come back to finished work: do it (`allow`), or `ask` when it is a question only the
 * person can answer, not a permission.
 */
export type InFullAccess = "allow" | "ask";

/** Whether Full access can't tell if an edit is in a read-only folder, as it names no file. */
export const mayEditReadOnlyFolder = (
  input: AdapterRunInput,
  targetPaths: ReadonlyArray<string>,
): boolean =>
  targetPaths.length === 0 &&
  input.target.options.permissionMode === "full_access" &&
  (input.readOnlyRoots ?? []).length > 0;

/** For the agent, which must not take this for the person's own "no". */
export const readOnlyFolderNote =
  "This thread may read that folder but not edit it. Work in this thread's own folder instead.";

export type MediatedApprovalOutcome =
  | { readonly outcome: "approved"; readonly decisionNote: string | null }
  | { readonly outcome: "denied"; readonly decisionNote: string | null }
  | { readonly outcome: "cancelled" };

/**
 * Mediates an interactive approval request through `input.emitter.requestApproval`, or
 * answers it at once in Full access as `inFullAccess` says,
 * emitting `ApprovalSettled` ONLY after receiving a non-aborted decision from Main
 * (never on cancel, abort, or delivery error).
 */
export const requestMediatedApproval = async (options: {
  readonly input: AdapterRunInput;
  readonly signal: AbortSignal;
  readonly kind: StudioApprovalKind;
  readonly title: string;
  readonly plainSummary: string;
  readonly technicalDetails: Readonly<Record<string, unknown>>;
  readonly targetPath: string | null;
  readonly inFullAccess: InFullAccess;
}): Promise<MediatedApprovalOutcome> => {
  const { input, signal } = options;
  if (signal.aborted || input.abortSignal.aborted) {
    return { outcome: "cancelled" };
  }
  if (input.target.options.permissionMode === "full_access" && options.inFullAccess === "allow") {
    return { outcome: "approved", decisionNote: null };
  }
  const approvalId = randomUUID();
  try {
    const raced = await raceWithAbort(
      input.emitter.requestApproval({
        approvalId,
        kind: options.kind,
        title: options.title,
        plainSummary: options.plainSummary,
        technicalDetails: options.technicalDetails,
        targetPath: options.targetPath,
      }),
      signal,
    );
    if (raced.aborted || signal.aborted || input.abortSignal.aborted) {
      // Never emit `ApprovalSettled` on cancel/abort: the approval stays `pending` in Main.
      return { outcome: "cancelled" };
    }
    input.emitter.emitApprovalSettled(approvalId);
    return {
      outcome: raced.value.decision === "approved" ? "approved" : "denied",
      decisionNote: raced.value.decisionNote,
    };
  } catch {
    // Delivery/cancel rejection: never emit `ApprovalSettled` for an undecided approval.
    return { outcome: "cancelled" };
  }
};

/**
 * A path an agent sent, in each way its CLI may read it: some trim it and some don't, and a
 * name may end in a space. Every one must pass, so none can stand in for another.
 */
export const pathReadings = (value: unknown): ReadonlyArray<string> =>
  typeof value === "string" && value.trim().length > 0
    ? Array.from(new Set([value.trim(), value]))
    : [];

const dedupePaths = (paths: ReadonlyArray<string>, exclude?: string): ReadonlyArray<string> =>
  Array.from(
    new Set(
      paths
        .map((candidate) => candidate.trim())
        .filter((candidate) => candidate.length > 0 && candidate !== exclude),
    ),
  );

const formatPathList = (paths: ReadonlyArray<string>): string => {
  const shown = paths.slice(0, 3).join(", ");
  const more = paths.length > 3 ? `, and ${paths.length - 3} more` : "";
  return `${shown}${more}`;
};

/** Clips long inline command or reason text with an ellipsis so a truncated tail is obvious. */
export const clipInlineText = (value: string, max = 140): string =>
  value.length > max ? `${value.slice(0, max)}…` : value;

/**
 * What to ask before an edit changes `gitPath`, in a repository's Git folder. Never in the
 * agent's own words, which may come from a file it read. When the same approval also edits
 * paths outside the thread's folder (`extraOutsidePaths`), keep the Git warning and surface
 * those paths visibly so accepting the batch never hides them in technical details.
 */
export const gitFolderQuestion = (
  agentName: string,
  gitPath: string,
  extraOutsidePaths: ReadonlyArray<string> = [],
) => {
  const outside = dedupePaths(extraOutsidePaths, gitPath);
  if (outside.length === 0) {
    return {
      title: "Change Git's own files",
      plainSummary: `${agentName} wants to change files Git keeps for itself in a repository. They can hold settings and scripts that Git uses without asking, for example when you commit. Allow this only if you expected it.`,
      targetPath: gitPath,
    };
  }
  return {
    title: "Change Git's own files and files outside this folder",
    plainSummary: `${agentName} wants to change files Git keeps for itself (${gitPath}) and files outside this folder (${formatPathList(outside)}). Git files can hold settings and scripts that Git uses without asking, for example when you commit. Allow this only if you expected all of these edits.`,
    targetPath: gitPath,
  };
};

/**
 * What to ask when an edit targets one or more paths outside the thread's folder (including
 * symlinks inside the folder that resolve outside). Uses canonical targets so an inside file
 * or link never hides an outside write in collapsed technical details.
 */
export const outsideFolderQuestion = (agentName: string, outsidePaths: ReadonlyArray<string>) => {
  const outside = dedupePaths(outsidePaths);
  const first = outside[0] ?? null;
  return {
    title: outside.length > 1 ? "Edit files outside this folder" : "Edit file outside this folder",
    plainSummary:
      outside.length > 0
        ? `${agentName} wants to change files outside this folder (${formatPathList(outside)}). Allow this only if you expected all of these edits.`
        : `${agentName} wants to change files outside this folder.`,
    targetPath: first,
  };
};

/** Selects `fallbackPrompt` when an adapter fell back to a fresh native session after resume failed. */
export const resolveEffectivePrompt = (
  input: Pick<AdapterRunInput, "prompt" | "fallbackPrompt">,
  useFallback: boolean,
): string =>
  useFallback && typeof input.fallbackPrompt === "string" && input.fallbackPrompt.length > 0
    ? input.fallbackPrompt
    : input.prompt;

/** Clamps untrusted provider IDs to `StudioNonEmptyId` (1..128 well-formed UTF-16 chars). */
export const clampStudioId = (raw: unknown, fallback?: string): string => {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length > 0) {
      const sliced = trimmed.slice(0, 128);
      if (sliced.isWellFormed()) {
        return sliced;
      }
      const repaired = sliced.toWellFormed().slice(0, 128);
      if (repaired.length > 0 && repaired.isWellFormed()) {
        return repaired;
      }
    }
  }
  if (fallback !== undefined && fallback.length >= 1 && fallback.length <= 128) {
    return fallback;
  }
  return randomUUID();
};

/**
 * How a step names a connected app's tool: without the mark that tells accounts apart, which every
 * name ends in (`connectionTools.ts`) and only agents need.
 */
export const appToolTitle = (toolName: string): string =>
  clampStudioTitle(toolName.replace(/_[0-9a-f]{8}$/u, ""), "Use tool");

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
 * Builds an allowlisted child environment for a specific Studio provider: the
 * common shell variables plus only that provider's own auth variables.
 */
export const buildProviderChildEnv = (options: {
  readonly provider: StudioProvider;
  readonly configDirEnvKey: string;
  readonly configDir: string | null;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly resolvedPath?: string;
  readonly extraEnv?: Readonly<Record<string, string | undefined>>;
}): Record<string, string> => {
  const baseEnv = options.baseEnv ?? process.env;
  const envAdditions: Record<string, string | undefined> = {
    ...pickProviderEnv(options.provider, baseEnv),
    ...options.extraEnv,
  };
  const dir = resolveConfigDir(options.configDir, baseEnv[options.configDirEnvKey]);
  if (dir !== null) {
    envAdditions[options.configDirEnvKey] = dir;
  }

  return buildSanitizedChildEnv({
    baseEnv,
    extraEnv: envAdditions,
    ...(options.resolvedPath !== undefined ? { resolvedPath: options.resolvedPath } : {}),
  });
};

export interface SpawnedStdioTransport {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly terminate: (graceMillis?: number) => Promise<void>;
}

/**
 * Spawns a tracked stdio JSON-RPC CLI child through `ProcessHost`, drains
 * `stderr` continuously from `onSpawned` (before `ChildRegisteredAck`) to
 * prevent 64 KiB OS pipe-buffer deadlocks, attaches `EPIPE`-safe stream error
 * listeners, and binds `terminate` to `processHost.terminateChild(pgid)`.
 */
export const spawnTrackedStdioChild = async (options: {
  readonly provider: StudioProvider;
  readonly configDirEnvKey: string;
  readonly runId: string;
  readonly binaryPath: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly configDir: string | null;
  readonly processHost: AdapterRunInput["processHost"];
  readonly extraEnv?: Readonly<Record<string, string | undefined>>;
  readonly sharedDaemon?: boolean;
  readonly killGraceMillis?: number;
}): Promise<SpawnedStdioTransport> => {
  const extraEnv: Record<string, string | undefined> = {
    ...pickProviderEnv(options.provider),
    ...options.extraEnv,
  };
  const dir = resolveConfigDir(options.configDir, process.env[options.configDirEnvKey]);
  if (dir !== null) {
    extraEnv[options.configDirEnvKey] = dir;
  }

  let exited = false;
  const spawned = await Effect.runPromise(
    options.processHost.spawnTracked({
      runId: options.runId,
      command: options.binaryPath,
      args: options.args,
      cwd: options.cwd,
      env: extraEnv,
      stdio: ["pipe", "pipe", "pipe"],
      ...(options.sharedDaemon === true ? { sharedDaemon: true } : {}),
      onSpawned: (child) => {
        // Attach stream error handlers and drain stderr immediately on spawn so
        // fast-exiting children or verbose diagnostics never deadlock or throw EPIPE.
        if (child.stderr !== null) {
          child.stderr.on("error", () => undefined);
          child.stderr.resume();
        }
        child.stdin?.on("error", () => undefined);
        child.stdout?.on("error", () => undefined);
      },
      onExit: () => {
        exited = true;
      },
    }),
  );

  if (spawned.child.stdin === null || spawned.child.stdout === null) {
    await Effect.runPromise(options.processHost.terminateChild(spawned.pgid, 500));
    throw new Error("stdio_transport_unavailable");
  }

  const defaultGraceMillis = options.killGraceMillis ?? 1_500;
  return {
    stdin: spawned.child.stdin,
    stdout: spawned.child.stdout,
    terminate: async (graceMillis = defaultGraceMillis) => {
      if (exited) {
        return;
      }
      try {
        spawned.child.stdin?.destroy();
      } catch {
        // Ignore already-destroyed stdin.
      }
      await Effect.runPromise(options.processHost.terminateChild(spawned.pgid, graceMillis));
    },
  };
};
