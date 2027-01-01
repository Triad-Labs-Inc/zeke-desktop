import type {
  RunnerModelInfo,
  RunnerModelOptionDescriptor,
  StudioActivityItem,
  StudioPlan,
  StudioPlanStep,
  StudioReasoningEffort,
} from "@zeke/shared";
import {
  formatStudioModelOptionValueLabel,
  isSafeModelOptionToken,
  runnerModelOptionLimits,
  studioReasoningEfforts,
} from "@zeke/shared/studioState";
import { tmpdir } from "node:os";
import { extractValidatedGoogleAuthUrl } from "../../studio/googleAuthUrl.ts";
import type { AdapterRunInput } from "../HarnessAdapter.ts";
import {
  clampActivityDetail,
  clampStudioId,
  clampStudioTitle,
  isRecord,
  normalizePlanStepStatus,
  pathReadings,
  studioClientVersion,
} from "./adapterUtils.ts";
import type { CliExecResult, ProviderCliAuthStatus } from "./cliDiscovery.ts";
import { withPlainServerName } from "./documentOpsTools.ts";
import type { JsonRpcNotification } from "./jsonRpcTransport.ts";
import {
  buildModelOptionDescriptor,
  finalizeModels,
  maxEffortWireAliases,
  normalizeDiscoveredEffort,
  parseSupportedEfforts,
  type ProbeTracker,
  type ProviderModelDiscoveryInput,
  runJsonRpcProbe,
  sanitizeModelText,
} from "./modelDiscovery.ts";

/**
 * Pure Antigravity ACP protocol mappers, auth URL validation, live model /
 * `configOptions` discovery, permission-option selection, and error classifiers.
 *
 * Security invariants:
 * - Strictly restricts surfaced Google OAuth login URLs to `https://accounts.google.com`.
 * - `pickAcpOptionId` NEVER selects persistent `allow_always` or `reject_always`
 *   options for one-shot approvals so every command, fetch, and file write stays
 *   single-use and containment callbacks continue firing.
 */

export const antigravityColdStartGraceMillis = 90_000;

/**
 * Antigravity's `agy acp` `session/new` handshake starts its local language
 * server (~4-6s warm on macOS, longer on cold start alongside `claude` and
 * `codex`), so it receives a larger discovery budget.
 */
export const antigravityModelProbeTimeoutMillis = 20_000;

export { validateGoogleAuthUrl } from "../../studio/googleAuthUrl.ts";

export const parseAntigravityAuthStatus = (result: CliExecResult): ProviderCliAuthStatus => {
  const combined = `${result.stdout}\n${result.stderr}`;
  const authUrl = extractValidatedGoogleAuthUrl(combined);
  const signedOutDetail =
    authUrl !== null ? `Sign in with \`agy login\` (${authUrl}).` : "Sign in with `agy login`.";

  if (result.timedOut || result.exitCode !== 0 || authUrl !== null) {
    return { signedIn: false, detail: signedOutDetail };
  }
  const lower = combined.toLowerCase();
  if (
    lower.includes("not logged in") ||
    lower.includes("not signed in") ||
    lower.includes("not authenticated") ||
    lower.includes("not ready") ||
    lower.includes("signed out") ||
    lower.includes("logged out") ||
    lower.includes("unauthenticated")
  ) {
    return { signedIn: false, detail: "Sign in with `agy login`." };
  }
  const positiveAuth =
    lower.includes("authenticated") ||
    lower.includes("signed in") ||
    lower.includes("logged in") ||
    lower.includes("ready");
  return positiveAuth
    ? { signedIn: true, detail: "Signed in to Antigravity." }
    : { signedIn: false, detail: "Sign in with `agy login`." };
};

const flattenAcpSelectOptions = (rawOptions: unknown): ReadonlyArray<Record<string, unknown>> => {
  if (!Array.isArray(rawOptions)) {
    return [];
  }
  const flat: Array<Record<string, unknown>> = [];
  for (const item of rawOptions) {
    if (!isRecord(item)) {
      continue;
    }
    if (Array.isArray(item.options)) {
      for (const nested of item.options) {
        if (isRecord(nested)) {
          flat.push(nested);
        }
      }
    } else {
      flat.push(item);
    }
  }
  return flat;
};

type AcpConfigOptionKind = "model" | "mode" | "thought_level" | "other";

const acpRestrictedPermissionOptionTokens: ReadonlySet<string> = new Set([
  "mode",
  "permission",
  "permissions",
  "permission_mode",
  "approval",
  "approval_mode",
  "approval_policy",
  "sandbox",
  "sandbox_mode",
  "sandbox_policy",
]);

/**
 * Shared ACP `configOptions` classifier used by model discovery and
 * `extractAcpConfigInfo` so discovery and runtime never drift.
 */
const classifyAcpConfigOption = (
  opt: unknown,
): { readonly kind: AcpConfigOptionKind; readonly id: string } | null => {
  if (!isRecord(opt)) {
    return null;
  }
  if (typeof opt.type === "string" && opt.type.trim().toLowerCase() !== "select") {
    return null;
  }
  const id = typeof opt.id === "string" ? opt.id.trim() : "";
  if (id.length === 0) {
    return null;
  }
  const lowerId = id.toLowerCase();
  const category = typeof opt.category === "string" ? opt.category.trim().toLowerCase() : "";
  if (category === "model" || lowerId === "model") {
    return { kind: "model", id };
  }
  if (
    acpRestrictedPermissionOptionTokens.has(category) ||
    acpRestrictedPermissionOptionTokens.has(lowerId)
  ) {
    return { kind: "mode", id };
  }
  if (
    category === "thought_level" ||
    lowerId === "thought_level" ||
    lowerId === "reasoning_effort" ||
    lowerId === "effort"
  ) {
    return { kind: "thought_level", id };
  }
  return { kind: "other", id };
};

const extractAcpSelectValues = (
  rawOptions: unknown,
): ReadonlyArray<{ readonly id: string; readonly label: string | null }> => {
  const flat = flattenAcpSelectOptions(rawOptions);
  const out: Array<{ readonly id: string; readonly label: string | null }> = [];
  for (const entry of flat) {
    const id =
      typeof entry.value === "string"
        ? entry.value.trim()
        : typeof entry.id === "string"
          ? entry.id.trim()
          : "";
    if (id.length === 0) {
      continue;
    }
    const label =
      typeof entry.name === "string"
        ? entry.name
        : typeof entry.label === "string"
          ? entry.label
          : typeof entry.displayName === "string"
            ? entry.displayName
            : null;
    out.push({ id, label });
  }
  return out;
};

const buildAcpConfigOptionDescriptor = (
  opt: Record<string, unknown>,
  descriptorId: string,
  fallbackLabel: string,
): RunnerModelOptionDescriptor | null => {
  const rawLabel =
    typeof opt.name === "string"
      ? opt.name
      : typeof opt.label === "string"
        ? opt.label
        : fallbackLabel;
  const values = extractAcpSelectValues(opt.options);
  return buildModelOptionDescriptor({
    id: descriptorId,
    label: rawLabel,
    values,
    defaultValue: typeof opt.currentValue === "string" ? opt.currentValue : null,
  });
};

const extractVariantEffortsByBaseModel = (
  availableModels: ReadonlyArray<Record<string, unknown>>,
  baseModelIds: ReadonlySet<string>,
  knownThoughtValues: ReadonlySet<string>,
): {
  readonly effortsByModel: ReadonlyMap<string, ReadonlyArray<StudioReasoningEffort>>;
  readonly rawSuffixesByModel: ReadonlyMap<string, ReadonlyArray<string>>;
} => {
  const byBase = new Map<string, Set<StudioReasoningEffort>>();
  const rawByBase = new Map<string, Array<string>>();
  for (const entry of availableModels) {
    const modelId = sanitizeModelText(entry.modelId, 200) ?? sanitizeModelText(entry.id, 200);
    if (modelId === null || baseModelIds.has(modelId)) {
      continue;
    }
    const dashIndex = modelId.lastIndexOf("-");
    if (dashIndex <= 0) {
      continue;
    }
    const base = modelId.slice(0, dashIndex);
    if (!baseModelIds.has(base)) {
      continue;
    }
    const rawSuffix = modelId.slice(dashIndex + 1).trim();
    const lowerSuffix = rawSuffix.toLowerCase();
    const normalizedEffort = normalizeDiscoveredEffort(rawSuffix);
    const isKnownThoughtValue = knownThoughtValues.has(lowerSuffix);
    if (normalizedEffort === null && !isKnownThoughtValue) {
      continue;
    }
    if (isSafeModelOptionToken(rawSuffix)) {
      let rawList = rawByBase.get(base);
      if (rawList === undefined) {
        rawList = [];
        rawByBase.set(base, rawList);
      }
      if (!rawList.some((existing) => existing.toLowerCase() === lowerSuffix)) {
        rawList.push(rawSuffix);
      }
    }
    if (normalizedEffort !== null) {
      let set = byBase.get(base);
      if (set === undefined) {
        set = new Set<StudioReasoningEffort>();
        byBase.set(base, set);
      }
      set.add(normalizedEffort);
    }
  }
  const normalized = new Map<string, ReadonlyArray<StudioReasoningEffort>>();
  for (const [base, set] of byBase) {
    normalized.set(
      base,
      studioReasoningEfforts.filter((effort) => set.has(effort)),
    );
  }
  return { effortsByModel: normalized, rawSuffixesByModel: rawByBase };
};

const extractAcpModelId = (entry: Record<string, unknown>): string | null =>
  sanitizeModelText(entry.modelId, 200) ??
  sanitizeModelText(entry.value, 200) ??
  sanitizeModelText(entry.id, 200);

const extractAcpModelEntries = (
  payload: unknown,
): {
  readonly currentModelId: string | null;
  readonly entries: ReadonlyArray<Record<string, unknown>>;
  readonly efforts: ReadonlyArray<StudioReasoningEffort> | undefined;
  readonly thoughtLevelOption: RunnerModelOptionDescriptor | null;
  readonly otherOptions: ReadonlyArray<RunnerModelOptionDescriptor>;
  readonly variantEffortsByModel: ReadonlyMap<string, ReadonlyArray<StudioReasoningEffort>> | null;
  readonly variantRawSuffixesByModel: ReadonlyMap<string, ReadonlyArray<string>> | null;
} => {
  if (!isRecord(payload)) {
    return {
      currentModelId: null,
      entries: [],
      efforts: undefined,
      thoughtLevelOption: null,
      otherOptions: [],
      variantEffortsByModel: null,
      variantRawSuffixesByModel: null,
    };
  }

  let efforts: ReadonlyArray<StudioReasoningEffort> | undefined;
  let thoughtLevelOption: RunnerModelOptionDescriptor | null = null;
  const otherOptions: Array<RunnerModelOptionDescriptor> = [];
  const seenOtherIds = new Set<string>(["thought_level"]);
  let configModelId: string | null = null;
  let configEntries: ReadonlyArray<Record<string, unknown>> = [];

  if (Array.isArray(payload.configOptions)) {
    for (const opt of payload.configOptions) {
      const classified = classifyAcpConfigOption(opt);
      if (classified === null || !isRecord(opt)) {
        continue;
      }
      if (classified.kind === "model" && configEntries.length === 0) {
        configModelId = sanitizeModelText(opt.currentValue, 200);
        configEntries = flattenAcpSelectOptions(opt.options);
      } else if (classified.kind === "thought_level" && thoughtLevelOption === null) {
        efforts = parseSupportedEfforts(flattenAcpSelectOptions(opt.options));
        thoughtLevelOption = buildAcpConfigOptionDescriptor(opt, "thought_level", "Thinking Level");
      } else if (
        classified.kind === "other" &&
        otherOptions.length < runnerModelOptionLimits.maxOptionsPerModel - 1
      ) {
        const descriptor = buildAcpConfigOptionDescriptor(
          opt,
          classified.id,
          formatStudioModelOptionValueLabel(classified.id),
        );
        if (descriptor !== null && !seenOtherIds.has(descriptor.id)) {
          seenOtherIds.add(descriptor.id);
          otherOptions.push(descriptor);
        }
      }
    }
  }

  const availableModels =
    isRecord(payload.models) && Array.isArray(payload.models.availableModels)
      ? payload.models.availableModels.filter(isRecord)
      : Array.isArray(payload.availableModels)
        ? payload.availableModels.filter(isRecord)
        : null;

  // Prefer structured ACP `configOptions[category="model"]` over flattened
  // `models.availableModels` (`<model>-low`/`-medium`/`-high` duplicates) so
  // Studio displays clean base models paired with its Reasoning Effort picker.
  if (configEntries.length > 0) {
    const baseModelIds = new Set<string>();
    for (const entry of configEntries) {
      const id = extractAcpModelId(entry);
      if (id !== null) {
        baseModelIds.add(id);
      }
    }
    const knownThoughtValues = new Set(
      (thoughtLevelOption?.values ?? []).map((v) => v.id.toLowerCase()),
    );
    const variants =
      availableModels !== null && availableModels.length > 0
        ? extractVariantEffortsByBaseModel(availableModels, baseModelIds, knownThoughtValues)
        : null;
    return {
      currentModelId: configModelId,
      entries: configEntries,
      efforts,
      thoughtLevelOption,
      otherOptions,
      variantEffortsByModel: variants?.effortsByModel ?? null,
      variantRawSuffixesByModel: variants?.rawSuffixesByModel ?? null,
    };
  }

  if (availableModels !== null && availableModels.length > 0) {
    const currentModelId =
      (isRecord(payload.models) ? sanitizeModelText(payload.models.currentModelId, 200) : null) ??
      sanitizeModelText(payload.currentModelId, 200);
    return {
      currentModelId,
      entries: availableModels,
      efforts,
      thoughtLevelOption,
      otherOptions,
      variantEffortsByModel: null,
      variantRawSuffixesByModel: null,
    };
  }
  if (Array.isArray(payload.models)) {
    return {
      currentModelId: sanitizeModelText(payload.currentModelId, 200),
      entries: payload.models.filter(isRecord),
      efforts,
      thoughtLevelOption,
      otherOptions,
      variantEffortsByModel: null,
      variantRawSuffixesByModel: null,
    };
  }
  return {
    currentModelId: configModelId,
    entries: configEntries,
    efforts,
    thoughtLevelOption,
    otherOptions,
    variantEffortsByModel: null,
    variantRawSuffixesByModel: null,
  };
};

const filterThoughtOptionForVariants = (
  option: RunnerModelOptionDescriptor,
  variantSuffixes: ReadonlyArray<string>,
): RunnerModelOptionDescriptor | null => {
  if (variantSuffixes.length === 0) {
    return null;
  }
  const suffixSet = new Set(variantSuffixes.map((s) => s.toLowerCase()));
  const matchedValues = option.values.filter((v) => suffixSet.has(v.id.toLowerCase()));
  const finalValues =
    matchedValues.length > 0
      ? matchedValues
      : variantSuffixes.slice(0, runnerModelOptionLimits.maxValuesPerOption).map((suffix) => ({
          id: suffix,
          label: formatStudioModelOptionValueLabel(suffix),
        }));
  if (finalValues.length === 0) {
    return null;
  }
  const defaultVal =
    option.default !== null && finalValues.some((v) => v.id === option.default)
      ? option.default
      : null;
  return {
    ...option,
    values: finalValues,
    default: defaultVal,
  };
};

const extractExplicitEntryRawEfforts = (raw: unknown): ReadonlyArray<string> | undefined => {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const out: Array<string> = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const token =
      typeof item === "string"
        ? item.trim()
        : isRecord(item) && typeof item.value === "string"
          ? item.value.trim()
          : isRecord(item) && typeof item.id === "string"
            ? item.id.trim()
            : "";
    if (token.length > 0 && isSafeModelOptionToken(token) && !seen.has(token.toLowerCase())) {
      seen.add(token.toLowerCase());
      out.push(token);
    }
  }
  return out;
};

/** Parses ACP `initialize` / `session/new` model advertisements from `agy acp`. */
export const parseAcpModelDiscovery = (
  initResult: unknown,
  sessionResult?: unknown,
): ReadonlyArray<RunnerModelInfo> => {
  const fromSession = extractAcpModelEntries(sessionResult);
  const fromInit = extractAcpModelEntries(initResult);
  const chosen = fromSession.entries.length > 0 ? fromSession : fromInit;
  const efforts = fromSession.efforts ?? fromInit.efforts;
  const thoughtLevelOption = fromSession.thoughtLevelOption ?? fromInit.thoughtLevelOption;
  const otherOptions =
    fromSession.otherOptions.length > 0 ? fromSession.otherOptions : fromInit.otherOptions;

  const parsed: Array<RunnerModelInfo> = [];
  for (const entry of chosen.entries) {
    const id = extractAcpModelId(entry);
    if (id === null) {
      continue;
    }
    const label =
      sanitizeModelText(entry.name, 200) ??
      sanitizeModelText(entry.displayName, 200) ??
      sanitizeModelText(entry.label, 200) ??
      id;
    const description = sanitizeModelText(entry.description, 300);
    const isDefault =
      (chosen.currentModelId !== null && id === chosen.currentModelId) || entry.isDefault === true;
    const explicitEntryRawEfforts = extractExplicitEntryRawEfforts(entry.supportedEfforts);
    const explicitEntryEfforts = parseSupportedEfforts(entry.supportedEfforts);
    const hasThoughtLevelOption =
      thoughtLevelOption !== null || (efforts !== undefined && efforts.length > 0);
    const variantEfforts = chosen.variantEffortsByModel?.get(id);
    const variantRawSuffixes = chosen.variantRawSuffixesByModel?.get(id);
    const hasAnyVariantMap =
      (chosen.variantRawSuffixesByModel !== null && chosen.variantRawSuffixesByModel.size > 0) ||
      (chosen.variantEffortsByModel !== null && chosen.variantEffortsByModel.size > 0);

    let modelThoughtOption: RunnerModelOptionDescriptor | null = null;
    if (explicitEntryRawEfforts !== undefined) {
      modelThoughtOption =
        explicitEntryRawEfforts.length > 0
          ? buildModelOptionDescriptor({
              id: "thought_level",
              label: thoughtLevelOption?.label ?? "Thinking Level",
              values: explicitEntryRawEfforts.map((level) => ({ id: level })),
              defaultValue: thoughtLevelOption?.default ?? null,
            })
          : null;
    } else if (thoughtLevelOption !== null) {
      modelThoughtOption = hasAnyVariantMap
        ? variantRawSuffixes !== undefined
          ? filterThoughtOptionForVariants(thoughtLevelOption, variantRawSuffixes)
          : null
        : thoughtLevelOption;
    }

    const entryEfforts =
      explicitEntryEfforts !== undefined
        ? explicitEntryEfforts
        : !hasThoughtLevelOption
          ? undefined
          : hasAnyVariantMap
            ? (variantEfforts ?? [])
            : efforts;
    const supportsEffort = entryEfforts !== undefined && entryEfforts.length > 0;

    const options: Array<RunnerModelOptionDescriptor> = [];
    if (modelThoughtOption !== null) {
      options.push(modelThoughtOption);
    }
    for (const extraOpt of otherOptions) {
      if (options.length >= runnerModelOptionLimits.maxOptionsPerModel) {
        break;
      }
      options.push(extraOpt);
    }

    parsed.push({
      id,
      label,
      description,
      ...(isDefault ? { isDefault: true } : {}),
      supportsEffort,
      ...(supportsEffort && entryEfforts !== undefined && entryEfforts.length > 0
        ? { supportedEfforts: entryEfforts }
        : {}),
      ...(options.length > 0 ? { options } : {}),
    });
  }

  return finalizeModels(parsed);
};

export const probeAntigravityModels = async (
  input: ProviderModelDiscoveryInput,
  tracker?: ProbeTracker,
): Promise<ReadonlyArray<RunnerModelInfo> | null> =>
  runJsonRpcProbe({
    binaryPath: input.binaryPath,
    args: ["acp"],
    env: input.env,
    timeoutMillis: input.timeoutMillis,
    ...(tracker !== undefined ? { tracker } : {}),
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
    run: async (transport, remainingMillis) => {
      const initResult = await transport.request(
        "initialize",
        {
          protocolVersion: 1,
          clientInfo: { name: "zeke-desktop", version: studioClientVersion },
          clientCapabilities: {},
        },
        remainingMillis(),
      );
      if (isRecord(initResult) && initResult.authRequired === true) {
        return null;
      }
      const fromInit = parseAcpModelDiscovery(initResult);
      if (fromInit.length > 0) {
        return fromInit;
      }
      const sessionResult = await transport.request(
        "session/new",
        { cwd: tmpdir(), mcpServers: [] },
        remainingMillis(),
      );
      const discovered = parseAcpModelDiscovery(initResult, sessionResult);
      return discovered.length > 0 ? discovered : null;
    },
  });

export const antigravityAutoModeId = "auto";

const supervisedAcpModeCandidates: ReadonlyArray<string> = ["default", "ask", "supervised"];

export interface AcpSessionModeInfo {
  readonly advertisesModes: boolean;
  readonly advertisesLegacyModes: boolean;
  readonly modeConfigId: string | null;
  readonly currentModeId: string | null;
  readonly matchedSupervisedModeId: string | null;
  /**
   * Whether `agy` offers its own Auto mode for this session: `true` / `false` when the
   * response advertised a mode list (or `auto` as current mode), and `null` when the
   * response omitted mode metadata (as ACP allows on `session/resume`).
   */
  readonly offersAuto: boolean | null;
}

const extractAcpModeConfigOption = (
  sessionMeta: unknown,
): {
  readonly id: string;
  readonly values: ReadonlyArray<string>;
  readonly currentValue: string | null;
} | null => {
  if (!isRecord(sessionMeta) || !Array.isArray(sessionMeta.configOptions)) {
    return null;
  }
  for (const opt of sessionMeta.configOptions) {
    if (!isRecord(opt)) {
      continue;
    }
    if (typeof opt.type === "string" && opt.type.trim().toLowerCase() !== "select") {
      continue;
    }
    const id = typeof opt.id === "string" ? opt.id.trim() : "";
    if (id.length === 0) {
      continue;
    }
    const category = typeof opt.category === "string" ? opt.category.trim().toLowerCase() : "";
    if (category !== "mode" && id.toLowerCase() !== "mode") {
      continue;
    }
    const values = extractAcpSelectValues(opt.options).map((entry) => entry.id);
    const currentValue =
      typeof opt.currentValue === "string" && opt.currentValue.trim().length > 0
        ? opt.currentValue.trim()
        : null;
    if (values.length > 0 || currentValue !== null) {
      return { id, values, currentValue };
    }
  }
  return null;
};

const extractAdvertisedAcpModeIds = (sessionMeta: unknown): ReadonlyArray<string> => {
  if (!isRecord(sessionMeta)) {
    return [];
  }
  const rawModes =
    isRecord(sessionMeta.modes) && Array.isArray(sessionMeta.modes.availableModes)
      ? sessionMeta.modes.availableModes
      : Array.isArray(sessionMeta.availableModes)
        ? sessionMeta.availableModes
        : null;
  if (rawModes === null) {
    return [];
  }
  const ids: Array<string> = [];
  for (const entry of rawModes) {
    if (typeof entry === "string" && entry.trim().length > 0) {
      ids.push(entry.trim());
    } else if (isRecord(entry)) {
      const rawId =
        typeof entry.id === "string"
          ? entry.id
          : typeof entry.modeId === "string"
            ? entry.modeId
            : "";
      if (rawId.trim().length > 0) {
        ids.push(rawId.trim());
      }
    }
  }
  return ids;
};

const extractCurrentAcpModeId = (sessionMeta: unknown): string | null => {
  if (!isRecord(sessionMeta)) {
    return null;
  }
  const raw =
    isRecord(sessionMeta.modes) && typeof sessionMeta.modes.currentModeId === "string"
      ? sessionMeta.modes.currentModeId
      : typeof sessionMeta.currentModeId === "string"
        ? sessionMeta.currentModeId
        : "";
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
};

export const extractAcpModeInfo = (sessionMeta: unknown): AcpSessionModeInfo => {
  const modeConfig = extractAcpModeConfigOption(sessionMeta);
  const directAdvertised = extractAdvertisedAcpModeIds(sessionMeta);
  const directCurrentModeId = extractCurrentAcpModeId(sessionMeta);
  const advertisesLegacyModes = directAdvertised.length > 0 || directCurrentModeId !== null;
  const advertised = directAdvertised.length > 0 ? directAdvertised : (modeConfig?.values ?? []);
  const currentModeId = directCurrentModeId ?? modeConfig?.currentValue ?? null;
  const advertisesModes = advertised.length > 0 || currentModeId !== null;
  let matchedSupervisedModeId: string | null = null;
  if (advertised.length > 0) {
    const byLower = new Map(advertised.map((id) => [id.toLowerCase(), id] as const));
    for (const candidate of supervisedAcpModeCandidates) {
      const matched = byLower.get(candidate.toLowerCase());
      if (matched !== undefined) {
        matchedSupervisedModeId = matched;
        break;
      }
    }
  } else if (
    currentModeId !== null &&
    supervisedAcpModeCandidates.includes(currentModeId.toLowerCase())
  ) {
    matchedSupervisedModeId = currentModeId;
  }
  const offersAuto =
    advertised.includes(antigravityAutoModeId) || currentModeId === antigravityAutoModeId
      ? true
      : advertised.length > 0
        ? false
        : null;
  return {
    advertisesModes,
    advertisesLegacyModes,
    modeConfigId: modeConfig?.id ?? null,
    currentModeId,
    matchedSupervisedModeId,
    offersAuto,
  };
};

/**
 * The ACP session's asking mode (`default` on `agy` 1.6). Every Studio mode but `auto` runs in
 * it, as `agy` has none that never asks: Studio answers by its own mode instead.
 */
export const resolveAcpSupervisedModeId = (sessionMeta: unknown): string =>
  extractAcpModeInfo(sessionMeta).matchedSupervisedModeId ?? "default";

/**
 * Translates Studio's canonical `reasoningEffort` (`low | medium | high | max`)
 * to the exact option value advertised by the ACP `thought_level` config option
 * (mapping `max` -> `xhigh` when `agy` advertises `xhigh`).
 */
export const resolveAcpEffortValue = (
  effort: StudioReasoningEffort,
  advertisedValues: ReadonlyArray<string>,
): string => {
  if (advertisedValues.length === 0) {
    return effort;
  }
  const byLower = new Map(advertisedValues.map((value) => [value.toLowerCase(), value] as const));
  const exact = byLower.get(effort);
  if (exact !== undefined) {
    return exact;
  }
  if (effort === "max") {
    for (const alias of maxEffortWireAliases) {
      const matched = byLower.get(alias);
      if (matched !== undefined) {
        return matched;
      }
    }
  }
  return effort;
};

/**
 * Resolves a requested native `thought_level` value (or legacy `reasoningEffort`)
 * against the exact values advertised by the ACP `thought_level` config option.
 */
export const resolveAcpThoughtLevelValue = (
  requestedNative: string | undefined,
  legacyEffort: StudioReasoningEffort | undefined,
  advertisedValues: ReadonlyArray<string>,
): string | null => {
  if (typeof requestedNative === "string" && requestedNative.trim().length > 0) {
    const trimmed = requestedNative.trim();
    if (advertisedValues.length === 0) {
      return isSafeModelOptionToken(trimmed) ? trimmed : null;
    }
    const byLower = new Map(advertisedValues.map((value) => [value.toLowerCase(), value] as const));
    const exact = byLower.get(trimmed.toLowerCase());
    if (exact !== undefined) {
      return exact;
    }
    const normalized = normalizeDiscoveredEffort(trimmed);
    if (normalized !== null) {
      const fallback = resolveAcpEffortValue(normalized, advertisedValues);
      if (byLower.has(fallback.toLowerCase())) {
        return byLower.get(fallback.toLowerCase()) ?? null;
      }
    }
    return null;
  }
  if (legacyEffort !== undefined) {
    const resolved = resolveAcpEffortValue(legacyEffort, advertisedValues);
    if (advertisedValues.length === 0) {
      return resolved;
    }
    const byLower = new Map(advertisedValues.map((value) => [value.toLowerCase(), value] as const));
    return byLower.get(resolved.toLowerCase()) ?? resolved;
  }
  return null;
};

export interface AcpOtherConfigOption {
  readonly id: string;
  readonly values: ReadonlyArray<string>;
}

export interface AcpSessionConfigInfo {
  readonly modelConfigId: string | null;
  readonly thoughtLevelConfigId: string | null;
  readonly thoughtLevelValues: ReadonlyArray<string>;
  readonly otherConfigOptions: ReadonlyArray<AcpOtherConfigOption>;
}

export const extractAcpConfigInfo = (payload: unknown): AcpSessionConfigInfo => {
  if (!isRecord(payload) || !Array.isArray(payload.configOptions)) {
    return {
      modelConfigId: null,
      thoughtLevelConfigId: null,
      thoughtLevelValues: [],
      otherConfigOptions: [],
    };
  }
  let modelConfigId: string | null = null;
  let thoughtLevelConfigId: string | null = null;
  let thoughtLevelValues: ReadonlyArray<string> = [];
  const otherConfigOptions: Array<AcpOtherConfigOption> = [];
  const seenOther = new Set<string>();
  for (const opt of payload.configOptions) {
    const classified = classifyAcpConfigOption(opt);
    if (classified === null || !isRecord(opt)) {
      continue;
    }
    if (classified.kind === "model" && modelConfigId === null) {
      modelConfigId = classified.id;
    } else if (classified.kind === "thought_level" && thoughtLevelConfigId === null) {
      thoughtLevelConfigId = classified.id;
      thoughtLevelValues = extractAcpSelectValues(opt.options).map((entry) => entry.id);
    } else if (
      classified.kind === "other" &&
      otherConfigOptions.length < runnerModelOptionLimits.maxOptionsPerModel - 1 &&
      isSafeModelOptionToken(classified.id) &&
      !seenOther.has(classified.id)
    ) {
      const values = extractAcpSelectValues(opt.options).map((entry) => entry.id);
      if (values.length > 0) {
        seenOther.add(classified.id);
        otherConfigOptions.push({ id: classified.id, values });
      }
    }
  }
  return { modelConfigId, thoughtLevelConfigId, thoughtLevelValues, otherConfigOptions };
};

/**
 * Selects a strictly single-use ACP permission option ID.
 *
 * Security invariant: NEVER selects persistent `allow_always` or `reject_always`
 * options. When an ACP request offers only persistent options, returns `null` so
 * the caller cancels `{ outcome: { outcome: "cancelled" } }` instead of creating
 * a persistent grant or rule.
 */
const normalizeOptionToken = (value: string): string =>
  value.trim().toLowerCase().replaceAll("-", "_");

const isPersistentOptionToken = (normalized: string): boolean =>
  /(?:^|_)always(?:$|_)/.test(normalized);

export const pickAcpOptionId = (
  options: ReadonlyArray<unknown>,
  decision: "approved" | "denied",
): string | null => {
  const priority =
    decision === "approved"
      ? ["allow_once", "approve_once", "allow"]
      : ["reject_once", "deny_once", "reject", "deny"];
  const byKind = new Map<string, string>();
  const byOptionIdFallback = new Map<string, string>();
  for (const opt of options) {
    if (!isRecord(opt)) {
      continue;
    }
    const kind = typeof opt.kind === "string" ? normalizeOptionToken(opt.kind) : "";
    const optionId = typeof opt.optionId === "string" ? opt.optionId.trim() : "";
    if (optionId.length === 0) {
      continue;
    }
    const normalizedId = normalizeOptionToken(optionId);
    if (isPersistentOptionToken(kind) || isPersistentOptionToken(normalizedId)) {
      continue;
    }
    if (kind.length > 0) {
      if (!byKind.has(kind)) {
        byKind.set(kind, optionId);
      }
    } else if (!byOptionIdFallback.has(normalizedId)) {
      byOptionIdFallback.set(normalizedId, optionId);
    }
  }
  for (const kind of priority) {
    const matched = byKind.get(kind);
    if (matched !== undefined) {
      return matched;
    }
  }
  for (const idKey of priority) {
    const matched = byOptionIdFallback.get(idKey);
    if (matched !== undefined) {
      return matched;
    }
  }
  return null;
};

const acpPathFieldKeys: ReadonlySet<string> = new Set([
  "path",
  "filepath",
  "targetpath",
  "targetfile",
  "absolutepath",
  "filename",
  "source",
  "sourcepath",
  "src",
  "destination",
  "destinationpath",
  "dest",
  "from",
  "to",
  "oldpath",
  "newpath",
  "movepath",
  "directory",
  "directorypath",
  "dir",
  "cwd",
  "workingdirectory",
  "root",
  "grantroot",
]);

const acpPathArrayKeys: ReadonlySet<string> = new Set([
  "paths",
  "files",
  "filepaths",
  "targets",
  "edits",
  "changes",
]);

const normalizePathKey = (key: string): string => key.toLowerCase().replace(/[_-]/g, "");

const collectPathsFromRecord = (record: Record<string, unknown>, out: Array<string>): void => {
  for (const [key, val] of Object.entries(record)) {
    const normalizedKey = normalizePathKey(key);
    if (acpPathFieldKeys.has(normalizedKey)) {
      out.push(...pathReadings(val));
    } else if (acpPathArrayKeys.has(normalizedKey) && Array.isArray(val)) {
      for (const entry of val) {
        out.push(...pathReadings(entry));
        if (isRecord(entry)) {
          collectPathsFromRecord(entry, out);
        }
      }
    }
  }
};

/** Extracts every target path referenced by an ACP tool call (locations, content diffs, and rawInput) so multi-file operations cannot hide an escape. */
export const extractAcpTargetPaths = (params: Record<string, unknown>): ReadonlyArray<string> => {
  const paths: Array<string> = [];
  const toolCall = isRecord(params.toolCall) ? params.toolCall : params;
  if (Array.isArray(toolCall.locations)) {
    for (const loc of toolCall.locations) {
      if (isRecord(loc)) {
        paths.push(...pathReadings(loc.path));
      }
    }
  }
  if (Array.isArray(toolCall.content)) {
    for (const item of toolCall.content) {
      if (isRecord(item)) {
        paths.push(...pathReadings(item.path));
      }
    }
  }
  if (isRecord(toolCall.rawInput)) {
    collectPathsFromRecord(toolCall.rawInput, paths);
  }
  return Array.from(new Set(paths));
};

const extractAcpPlan = (update: Record<string, unknown>): StudioPlan | null => {
  const rawEntries = Array.isArray(update.entries)
    ? update.entries
    : Array.isArray(update.steps)
      ? update.steps
      : null;
  if (rawEntries === null) {
    return null;
  }
  const steps: Array<StudioPlanStep> = [];
  for (let i = 0; i < rawEntries.length; i += 1) {
    const entry: unknown = rawEntries[i];
    if (!isRecord(entry)) {
      continue;
    }
    const rawLabel =
      typeof entry.content === "string"
        ? entry.content
        : typeof entry.title === "string"
          ? entry.title
          : typeof entry.label === "string"
            ? entry.label
            : "";
    if (rawLabel.trim().length === 0) {
      continue;
    }
    steps.push({
      id: clampStudioId(entry.id, `acp-step-${i + 1}`),
      label: clampStudioTitle(rawLabel, `Step ${i + 1}`),
      status: normalizePlanStepStatus(entry.status),
    });
  }
  return steps.length > 0 ? { updatedAt: new Date().toISOString(), steps } : null;
};

export const resolveLoadedAcpSessionId = (meta: unknown, fallback: string): string =>
  isRecord(meta) && typeof meta.sessionId === "string" && meta.sessionId.trim().length > 0
    ? meta.sessionId.trim()
    : fallback;

export interface TrackedAcpToolCall {
  readonly kind: StudioActivityItem["kind"];
  readonly title: string;
  readonly detail: string | null;
  readonly startedAt: string;
}

export const handleAcpNotification = (
  input: Pick<AdapterRunInput, "emitter">,
  notification: JsonRpcNotification,
  trackedTools: Map<string, TrackedAcpToolCall>,
  /** What this run's own tool server is registered as. */
  serverName: string,
): void => {
  if (notification.method !== "session/update" || !isRecord(notification.params)) {
    return;
  }
  const update = isRecord(notification.params.update)
    ? notification.params.update
    : notification.params;
  const sessionUpdate = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";

  if (sessionUpdate === "agent_message_chunk") {
    const content = isRecord(update.content) ? update.content : {};
    if (content.type === "text" && typeof content.text === "string" && content.text.length > 0) {
      input.emitter.emitTextDelta(content.text);
    }
    return;
  }

  if (sessionUpdate === "plan" || sessionUpdate === "plan_update") {
    const plan = extractAcpPlan(update);
    if (plan !== null) {
      input.emitter.emitPlan(plan);
    }
    return;
  }

  if (sessionUpdate === "tool_call" || sessionUpdate === "tool_call_update") {
    const id = clampStudioId(update.toolCallId);
    const existing = trackedTools.get(id);
    const rawStatus =
      typeof update.status === "string" ? update.status.trim().toLowerCase() : "in_progress";
    const status: StudioActivityItem["status"] =
      rawStatus === "completed"
        ? "completed"
        : rawStatus === "failed" || rawStatus === "error" || rawStatus === "cancelled"
          ? "failed"
          : "running";
    const explicitKind = typeof update.kind === "string" ? update.kind.trim().toLowerCase() : "";
    const hasExplicitKind = explicitKind.length > 0;
    const rawKind = hasExplicitKind ? explicitKind : "tool";
    const kind: StudioActivityItem["kind"] = hasExplicitKind
      ? rawKind === "execute"
        ? "command"
        : rawKind === "read" ||
            rawKind === "edit" ||
            rawKind === "write" ||
            rawKind === "delete" ||
            rawKind === "move"
          ? "file"
          : rawKind === "search"
            ? "search"
            : rawKind === "fetch"
              ? "web"
              : rawKind === "think"
                ? "thinking"
                : "tool"
      : (existing?.kind ?? "tool");

    let detail: string | null = null;
    if (isRecord(update.rawInput)) {
      for (const key of [
        "command",
        "CommandLine",
        "file_path",
        "TargetFile",
        "AbsolutePath",
        "path",
        "query",
        "url",
        "pattern",
      ]) {
        const value = update.rawInput[key];
        if (typeof value === "string" && value.trim().length > 0) {
          detail = clampActivityDetail(value);
          break;
        }
      }
    }
    if (detail === null && Array.isArray(update.locations)) {
      const locPaths = update.locations
        .map((loc) => (isRecord(loc) && typeof loc.path === "string" ? loc.path.trim() : ""))
        .filter((p) => p.length > 0);
      if (locPaths.length > 0) {
        detail = clampActivityDetail(locPaths.join(", "));
      }
    }
    const mergedDetail = detail ?? existing?.detail ?? null;
    const hasExplicitTitle = typeof update.title === "string" && update.title.trim().length > 0;
    const title = hasExplicitTitle
      ? clampStudioTitle(update.title, rawKind)
      : (existing?.title ?? clampStudioTitle(undefined, rawKind));
    const now = new Date().toISOString();
    const startedAt = existing?.startedAt ?? now;
    trackedTools.set(id, { kind, title, detail: mergedDetail, startedAt });
    input.emitter.emitActivity(
      {
        id,
        kind,
        title: withPlainServerName(title, serverName),
        detail: mergedDetail,
        status,
        startedAt,
        finishedAt: status !== "running" ? now : null,
      },
      { name: title, input: update.rawInput, serverName },
    );
  }
};

const authErrorPattern =
  /unauthorized|unauthenticated|not logged in|not signed in|login required|authentication[_\s-]?failed|auth(?:entication)?\s+(?:expired|invalid|required)|token\s+expired|signed\s*out|re-?authenticate|\b401\b/i;

const nonRetryableResumePattern =
  /rate[_\s-]?limit|usage[_\s-]?limit|quota|billing|server[_\s-]?overloaded|\b429\b/i;

export const isAntigravityAuthError = (message: string): boolean => authErrorPattern.test(message);

export const isAntigravityNonRetryableResumeError = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return isAntigravityAuthError(message) || nonRetryableResumePattern.test(message);
};

export const agentDisallowsHttpMcp = (initResp: unknown): boolean =>
  isRecord(initResp) &&
  isRecord(initResp.agentCapabilities) &&
  isRecord(initResp.agentCapabilities.mcpCapabilities) &&
  initResp.agentCapabilities.mcpCapabilities.http === false;
