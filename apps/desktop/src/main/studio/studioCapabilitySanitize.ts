import type {
  RunnerModelInfo,
  RunnerModelOptionDescriptor,
  RunnerModelOptionValue,
  RunnerProviderCapability,
  RunTarget,
  StudioProvider,
} from "@zeke/shared";
import {
  defaultProviderInstanceId,
  isSafeModelOptionToken,
  runnerModelOptionLimits,
  studioPrimaryThinkingOptionIds,
} from "@zeke/shared/studioState";

/**
 * Main-side normalization of the multi-harness fields a runner or disk cache
 * reports (`driverKind`, `providerInstanceId`, per-model `options`). Every
 * value is re-derived or bounded here, so a misbehaving runner or a tampered
 * cache file cannot push unbounded or control-character text to the renderer,
 * and a missing value falls back to the provider's default instance.
 */

const slugPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const instanceSuffixPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const controlCharacters =
  // oxlint-disable-next-line no-control-regex -- stripping controls is the point
  /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/gu;

const cleanText = (value: unknown, maxLength: number): string | null => {
  if (typeof value !== "string") {
    return null;
  }
  const cleaned = value.replace(controlCharacters, "").trim().slice(0, maxLength).trim();
  return cleaned.length > 0 ? cleaned : null;
};

const cleanId = (value: unknown): string | null => {
  const text = cleanText(value, runnerModelOptionLimits.maxIdLength);
  return text !== null && isSafeModelOptionToken(text) ? text : null;
};

export const fakeAdapterTestExtraKeys: ReadonlySet<string> = new Set([
  "fakeScenario",
  "fakeApprovalId",
  "documentOpsSteps",
]);

export const isFakeAdapterTestExtraKey = (key: string): boolean =>
  fakeAdapterTestExtraKeys.has(key);

/** True only in non-packaged test / explicit fake-adapter dev runtimes. */
export const canAllowFakeAdapterInProcess = (
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean =>
  env.ZEKE_APP_IS_PACKAGED !== "1" &&
  env.NODE_ENV !== "production" &&
  (env.NODE_ENV === "test" || env.ZEKE_STUDIO_ENABLE_FAKE_ADAPTER === "1");

export const sanitizeDriverKind = (value: unknown, provider: StudioProvider): string => {
  if (typeof value !== "string" || !slugPattern.test(value)) {
    return provider;
  }
  if (value === "fake" && !canAllowFakeAdapterInProcess()) {
    return provider;
  }
  return value;
};

/** Accepts only `<provider>:<suffix>` so an instance can never claim another provider. */
export const sanitizeProviderInstanceId = (value: unknown, provider: StudioProvider): string => {
  if (typeof value !== "string" || value.length > 128) {
    return defaultProviderInstanceId(provider);
  }
  const prefix = `${provider}:`;
  if (!value.startsWith(prefix) || !instanceSuffixPattern.test(value.slice(prefix.length))) {
    return defaultProviderInstanceId(provider);
  }
  return value;
};

const sanitizeOptionValues = (values: unknown): ReadonlyArray<RunnerModelOptionValue> => {
  if (!Array.isArray(values)) {
    return [];
  }
  const out: Array<RunnerModelOptionValue> = [];
  const seen = new Set<string>();
  for (const raw of values) {
    if (out.length >= runnerModelOptionLimits.maxValuesPerOption) {
      break;
    }
    if (typeof raw !== "object" || raw === null) {
      continue;
    }
    const id = cleanId(Reflect.get(raw, "id"));
    if (id === null || seen.has(id)) {
      continue;
    }
    seen.add(id);
    out.push({
      id,
      label: cleanText(Reflect.get(raw, "label"), runnerModelOptionLimits.maxLabelLength) ?? id,
    });
  }
  return out;
};

/** Bounds a model's option descriptors; `undefined` when none survive. */
export const sanitizeModelOptions = (
  options: unknown,
): ReadonlyArray<RunnerModelOptionDescriptor> | undefined => {
  if (!Array.isArray(options)) {
    return undefined;
  }
  const out: Array<RunnerModelOptionDescriptor> = [];
  const seen = new Set<string>();
  for (const raw of options) {
    if (out.length >= runnerModelOptionLimits.maxOptionsPerModel) {
      break;
    }
    if (typeof raw !== "object" || raw === null) {
      continue;
    }
    const id = cleanId(Reflect.get(raw, "id"));
    if (id === null || seen.has(id)) {
      continue;
    }
    const values = sanitizeOptionValues(Reflect.get(raw, "values"));
    if (values.length === 0) {
      continue;
    }
    seen.add(id);
    const rawDefault = cleanId(Reflect.get(raw, "default"));
    out.push({
      id,
      label: cleanText(Reflect.get(raw, "label"), runnerModelOptionLimits.maxLabelLength) ?? id,
      values,
      default: rawDefault !== null && values.some((v) => v.id === rawDefault) ? rawDefault : null,
    });
  }
  return out.length > 0 ? out : undefined;
};

export const sanitizeModelInfoOptions = (info: RunnerModelInfo): RunnerModelInfo => {
  if (!("options" in info)) {
    return info;
  }
  const { options, ...rest } = info;
  const safe = sanitizeModelOptions(options);
  return safe !== undefined ? { ...rest, options: safe } : rest;
};

/**
 * Stamps a capability with a safe `driverKind` and `providerInstanceId`
 * (defaults when missing or invalid) and bounds every model's `options`.
 */
export const normalizeCapabilityIdentity = (
  cap: RunnerProviderCapability,
): RunnerProviderCapability => ({
  ...cap,
  driverKind: sanitizeDriverKind(cap.driverKind, cap.provider),
  providerInstanceId: sanitizeProviderInstanceId(cap.providerInstanceId, cap.provider),
  ...(cap.modelInfos !== undefined
    ? { modelInfos: cap.modelInfos.map(sanitizeModelInfoOptions) }
    : {}),
});

const primaryThinkingOptionIdSet: ReadonlySet<string> = new Set(studioPrimaryThinkingOptionIds);

/**
 * Sanitizes `RunTarget.options.extra` in Main before storage or runner dispatch:
 * - Enforces `runnerModelOptionLimits.maxOptionsPerModel` and safe token IDs/values.
 * - Rejects prototype-polluting keys and arbitrary/oversized values.
 * - When `modelInfo` declares `options` (or `supportsEffort === false` with no
 *   options), strips undeclared option IDs (e.g. fast mode on an ineligible model)
 *   and invalid non-thinking values; validly shaped values on a declared primary
 *   thinking option are preserved so the harness adapter can clamp them downward
 *   and emit its visible adjustment note instead of silently reverting to default.
 * - Preserves internal test-only `FakeAdapter` scenario keys ONLY when the caller
 *   explicitly opts in for a non-IPC fake-driver test harness.
 */
export const sanitizeRunTargetExtra = (
  extra: unknown,
  options?: {
    readonly modelInfo?: RunnerModelInfo | undefined;
    readonly preserveFakeAdapterTestKeys?: boolean | undefined;
  },
): Readonly<Record<string, unknown>> | undefined => {
  if (typeof extra !== "object" || extra === null || Array.isArray(extra)) {
    return undefined;
  }
  const preserveFake = options?.preserveFakeAdapterTestKeys === true;
  const modelInfo = options?.modelInfo;
  const declaredOptions = modelInfo?.options;
  const enforceModelAllowlist =
    !preserveFake &&
    modelInfo !== undefined &&
    (declaredOptions !== undefined || modelInfo.supportsEffort === false);
  const declaredById =
    declaredOptions !== undefined
      ? new Map(declaredOptions.map((opt) => [opt.id, opt] as const))
      : undefined;

  const out: Record<string, unknown> = {};
  let optionCount = 0;
  let totalCount = 0;

  for (const [key, value] of Object.entries(extra)) {
    if (preserveFake && fakeAdapterTestExtraKeys.has(key)) {
      out[key] = value;
      totalCount += 1;
      continue;
    }
    if (optionCount >= runnerModelOptionLimits.maxOptionsPerModel) {
      continue;
    }
    if (!isSafeModelOptionToken(key) || !isSafeModelOptionToken(value)) {
      continue;
    }
    if (enforceModelAllowlist) {
      const descriptor = declaredById?.get(key);
      if (descriptor === undefined) {
        continue;
      }
      const matched = descriptor.values.find(
        (candidate) => candidate.id === value || candidate.id.toLowerCase() === value.toLowerCase(),
      );
      if (matched !== undefined) {
        out[key] = matched.id;
      } else if (primaryThinkingOptionIdSet.has(key)) {
        // Let the runner's effort resolver clamp and emit a visible adjustment note.
        out[key] = value;
      } else {
        continue;
      }
    } else {
      out[key] = value;
    }
    optionCount += 1;
    totalCount += 1;
  }

  return totalCount > 0 ? out : undefined;
};

export const sanitizeRunTarget = (
  target: RunTarget,
  options?: {
    readonly modelInfo?: RunnerModelInfo | undefined;
    readonly preserveFakeAdapterTestKeys?: boolean | undefined;
  },
): RunTarget => {
  if (!("extra" in target.options)) {
    return target;
  }
  const { extra, ...restOptions } = target.options;
  const safeExtra = sanitizeRunTargetExtra(extra, options);
  return {
    ...target,
    options: safeExtra !== undefined ? { ...restOptions, extra: safeExtra } : restOptions,
  };
};
