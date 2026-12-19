import type {
  RunnerModelInfo,
  RunnerModelOptionDescriptor,
  RunnerModelOptionValue,
  RunnerProviderCapability,
  StudioProvider,
} from "@zeke/shared";
import { defaultProviderInstanceId, runnerModelOptionLimits } from "@zeke/shared/studioState";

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
  return text !== null && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(text) ? text : null;
};

export const sanitizeDriverKind = (value: unknown, provider: StudioProvider): string =>
  typeof value === "string" && slugPattern.test(value) ? value : provider;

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
