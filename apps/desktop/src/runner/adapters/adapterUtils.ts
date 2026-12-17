import type { StudioPlanStep } from "@zeke/shared";
import { randomUUID } from "node:crypto";
import type { AdapterRunInput } from "../HarnessAdapter.ts";
import { buildSanitizedChildEnv } from "../pathResolver.ts";

/**
 * Shared pure utilities used across Studio's user-installed CLI harness adapters.
 */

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
  readonly configDirEnvKey: string;
  readonly configDir: string | null;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly resolvedPath?: string;
  readonly extraEnv?: Readonly<Record<string, string | undefined>>;
}): Record<string, string> => {
  const baseEnv = options.baseEnv ?? process.env;
  const envAdditions: Record<string, string | undefined> = { ...options.extraEnv };
  const dir = options.configDir ?? baseEnv[options.configDirEnvKey];
  if (dir !== undefined) {
    envAdditions[options.configDirEnvKey] = dir;
  }

  return buildSanitizedChildEnv({
    baseEnv,
    extraEnv: envAdditions,
    ...(options.resolvedPath !== undefined ? { resolvedPath: options.resolvedPath } : {}),
  });
};
