import type {
  RunnerModelInfo,
  RunnerProviderCapability,
  RunTarget,
  StudioPermissionMode,
  StudioProvider,
  StudioReasoningEffort,
  StudioScope,
} from "@zeke/shared";
import {
  clampPermissionModeToSupported,
  classifyStudioModelOptions,
  type ClassifiedStudioModelOptions,
  defaultProviderInstanceId,
  findOptionValueForLegacyEffort,
  formatStudioModelOptionValueLabel,
  isSafeModelOptionToken,
  isStudioPermissionMode,
  isStudioReasoningEffort,
  sanitizeRunTargetExtraOptions,
  type StudioModelOptionDescriptor,
  studioPrimaryThinkingOptionIds,
  studioProviderPermissionModes,
  studioProviders,
  studioReasoningEffortFromOptionValue,
  studioReasoningEfforts,
} from "@zeke/shared/studioState";

/**
 * Pure Effect-free model catalog, provider labels, favorites, sticky reasoning
 * effort per `(provider, model)`, permission-mode copy, the sticky default
 * permission mode, and late capability reconciliation helpers for the Studio
 * renderer.
 *
 * Model/provider reconciliation is strictly decoupled from `permissionMode` so
 * late capability discovery never overwrites the user's chosen permission mode.
 */

export interface StudioModelChoice {
  readonly provider: StudioProvider;
  /** Present for live-discovered models; static fallbacks omit it. */
  readonly driverKind?: string;
  readonly providerInstanceId?: string;
  readonly model: string;
  readonly label: string;
  readonly description: string | null;
  readonly isDefault: boolean;
  readonly overflow: boolean;
  readonly supportsEffort: boolean;
  readonly supportedEfforts: ReadonlyArray<StudioReasoningEffort>;
  readonly options?: ReadonlyArray<StudioModelOptionDescriptor>;
}

const allStudioEfforts: ReadonlyArray<StudioReasoningEffort> = [...studioReasoningEfforts];

/** Harness (CLI) names, for the model picker and developer details. */
export const studioProviderLabels: Readonly<Record<StudioProvider, string>> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  opencode: "OpenCode",
  pi: "Pi",
};

/** The product people know each AI by, for onboarding and AI Accounts copy. */
export const studioProviderConsumerLabels: Readonly<Record<StudioProvider, string>> = {
  "claude-code": "Claude",
  codex: "ChatGPT",
  antigravity: "Antigravity",
  opencode: "OpenCode",
  pi: "Pi",
};

export const studioProviderVendors: Readonly<Record<StudioProvider, string>> = {
  "claude-code": "Anthropic",
  codex: "OpenAI",
  antigravity: "Google",
  opencode: "Multi-provider CLI",
  pi: "Multi-provider CLI",
};

/** Upstream provider prefix for multi-provider harness slugs (`anthropic/claude-sonnet-4-6` -> `anthropic`). */
export const upstreamProviderOfModel = (provider: StudioProvider, model: string): string | null => {
  if (provider !== "opencode" && provider !== "pi") {
    return null;
  }
  const slashIdx = model.indexOf("/");
  if (slashIdx <= 0 || slashIdx >= model.length - 1) {
    return null;
  }
  return model.slice(0, slashIdx);
};

/** "Claude", "Claude & ChatGPT", "Claude, ChatGPT & Antigravity". */
export const joinStudioConsumerLabels = (providers: ReadonlyArray<StudioProvider>): string => {
  const names = providers.map((provider) => studioProviderConsumerLabels[provider]);
  if (names.length <= 1) {
    return names[0] ?? "";
  }
  return `${names.slice(0, -1).join(", ")} & ${names.at(-1) ?? ""}`;
};

/** The instance a provider's runs bind to, matching Main's session compatibility check. */
export const providerInstanceIdFor = (
  provider: StudioProvider,
  capabilities: ReadonlyArray<RunnerProviderCapability> = [],
): string =>
  capabilities.find((cap) => cap.provider === provider)?.providerInstanceId ??
  defaultProviderInstanceId(provider);

export const driverKindFor = (
  provider: StudioProvider,
  capabilities: ReadonlyArray<RunnerProviderCapability> = [],
): string => capabilities.find((cap) => cap.provider === provider)?.driverKind ?? provider;

export const studioDefaultCatalog: ReadonlyArray<StudioModelChoice> = [
  {
    provider: "claude-code",
    model: "claude-sonnet-4-6",
    label: "Claude Sonnet 4.6",
    description: null,
    isDefault: true,
    overflow: false,
    supportsEffort: true,
    supportedEfforts: allStudioEfforts,
  },
  {
    provider: "claude-code",
    model: "claude-opus-4-6",
    label: "Claude Opus 4.6",
    description: null,
    isDefault: false,
    overflow: false,
    supportsEffort: true,
    supportedEfforts: allStudioEfforts,
  },
  {
    provider: "claude-code",
    model: "claude-haiku-4-5",
    label: "Claude Haiku 4.5",
    description: null,
    isDefault: false,
    overflow: false,
    supportsEffort: false,
    supportedEfforts: [],
  },
  {
    provider: "codex",
    model: "gpt-5.4",
    label: "GPT-5.4",
    description: null,
    isDefault: true,
    overflow: false,
    supportsEffort: true,
    supportedEfforts: allStudioEfforts,
  },
  {
    provider: "codex",
    model: "gpt-5.3-codex",
    label: "GPT-5.3 Codex",
    description: null,
    isDefault: false,
    overflow: false,
    supportsEffort: true,
    supportedEfforts: allStudioEfforts,
  },
  {
    provider: "antigravity",
    model: "gemini-3.1-pro",
    label: "Gemini 3.1 Pro",
    description: null,
    isDefault: true,
    overflow: false,
    supportsEffort: true,
    supportedEfforts: allStudioEfforts,
  },
  {
    provider: "antigravity",
    model: "gemini-3-flash",
    label: "Gemini 3 Flash",
    description: null,
    isDefault: false,
    overflow: false,
    supportsEffort: false,
    supportedEfforts: [],
  },
  {
    provider: "opencode",
    model: "default",
    label: "OpenCode default",
    description: "Uses the default model configured in OpenCode",
    isDefault: true,
    overflow: false,
    supportsEffort: true,
    supportedEfforts: allStudioEfforts,
  },
  {
    provider: "pi",
    model: "default",
    label: "Pi default",
    description: "Uses the active default model configured in Pi",
    isDefault: true,
    overflow: false,
    supportsEffort: true,
    supportedEfforts: allStudioEfforts,
  },
];

export const studioReasoningChoices: ReadonlyArray<{
  readonly value: StudioReasoningEffort;
  readonly label: string;
}> = [
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "max", label: "Max" },
];

export const studioPermissionChoices: ReadonlyArray<{
  readonly value: StudioPermissionMode;
  readonly label: string;
  readonly summary: string;
}> = [
  {
    value: "supervised",
    label: "Supervised",
    summary: "Ask before edits & commands",
  },
  {
    value: "allow_edits",
    label: "Allow edits",
    summary: "Edit freely, ask before riskier commands",
  },
  {
    value: "auto",
    label: "Auto",
    summary: "Auto-approve routine actions",
  },
  {
    value: "full_access",
    label: "Full access",
    summary: "Run without prompts",
  },
];

export const studioPermissionLabel = (mode: StudioPermissionMode): string =>
  studioPermissionChoices.find((choice) => choice.value === mode)?.label ?? "Supervised";

/**
 * Modes the provider's harness can enforce: the live capability's list when the
 * runner sent one, else the static table shared with the runner.
 */
export const supportedPermissionModesFor = (
  provider: StudioProvider,
  capabilities: ReadonlyArray<RunnerProviderCapability>,
): ReadonlyArray<StudioPermissionMode> => {
  const live = capabilities.find((cap) => cap.provider === provider)?.supportedPermissionModes;
  return live !== undefined && live.length > 0 ? live : studioProviderPermissionModes[provider];
};

export const clampPermissionModeForProvider = (
  mode: StudioPermissionMode,
  provider: StudioProvider,
  capabilities: ReadonlyArray<RunnerProviderCapability>,
): StudioPermissionMode =>
  clampPermissionModeToSupported(mode, supportedPermissionModesFor(provider, capabilities));

export const studioModelValue = (provider: StudioProvider, model: string): string =>
  `${provider}::${model}`;

export const studioModelKey = studioModelValue;

export const parseStudioModelValue = (
  value: string,
): { readonly provider: StudioProvider; readonly model: string } | null => {
  const sep = value.indexOf("::");
  if (sep <= 0) {
    return null;
  }
  const provider = value.slice(0, sep);
  const model = value.slice(sep + 2);
  const matchedProvider = studioProviders.find((candidate) => candidate === provider);
  if (model.length === 0 || matchedProvider === undefined) {
    return null;
  }
  return { provider: matchedProvider, model };
};

const toModelChoice = (cap: RunnerProviderCapability, info: RunnerModelInfo): StudioModelChoice => {
  const provider = cap.provider;
  const supportedEfforts =
    info.supportedEfforts !== undefined
      ? info.supportedEfforts
      : info.supportsEffort === false
        ? []
        : allStudioEfforts;
  const supportsEffort =
    (info.supportsEffort ?? supportedEfforts.length > 0) && supportedEfforts.length > 0;
  return {
    provider,
    driverKind: cap.driverKind ?? provider,
    providerInstanceId: cap.providerInstanceId ?? defaultProviderInstanceId(provider),
    model: info.id,
    label: info.label,
    description: info.description,
    isDefault: info.isDefault === true,
    overflow: info.overflow === true,
    supportsEffort,
    supportedEfforts: supportsEffort ? supportedEfforts : [],
    ...(info.options !== undefined && info.options.length > 0 ? { options: info.options } : {}),
  };
};

export const modelsForProvider = (
  provider: StudioProvider,
  capabilities: ReadonlyArray<RunnerProviderCapability>,
): ReadonlyArray<StudioModelChoice> => {
  const cap = capabilities.find((entry) => entry.provider === provider);
  if (cap?.modelInfos !== undefined && cap.modelInfos.length > 0) {
    return cap.modelInfos.map((info) => toModelChoice(cap, info));
  }
  const fallback = studioDefaultCatalog.filter((entry) => entry.provider === provider);
  if (cap === undefined || cap.models.length === 0) {
    return fallback;
  }
  const byId = new Map(fallback.map((entry) => [entry.model, entry]));
  return cap.models.map((model, index) => {
    const known = byId.get(model);
    if (known !== undefined) {
      return known;
    }
    return {
      provider,
      model,
      label: model,
      description: null,
      isDefault: index === 0,
      overflow: false,
      supportsEffort: true,
      supportedEfforts: allStudioEfforts,
    };
  });
};

export const modelLabelFor = (
  provider: StudioProvider,
  model: string,
  capabilities: ReadonlyArray<RunnerProviderCapability>,
): string => {
  const live = modelsForProvider(provider, capabilities).find((entry) => entry.model === model);
  if (live !== undefined) {
    return live.label;
  }
  const fallback = studioDefaultCatalog.find(
    (entry) => entry.provider === provider && entry.model === model,
  );
  return fallback?.label ?? model;
};

export const allStudioModelChoices = (
  capabilities: ReadonlyArray<RunnerProviderCapability>,
): ReadonlyArray<StudioModelChoice> =>
  studioProviders.flatMap((provider) => modelsForProvider(provider, capabilities));

export const pickDefaultModelChoice = (
  choices: ReadonlyArray<StudioModelChoice>,
): StudioModelChoice | undefined => choices.find((choice) => choice.isDefault) ?? choices[0];

export const resolveEffortForModel = (
  choice: StudioModelChoice | undefined,
  preferred: StudioReasoningEffort | undefined,
): StudioReasoningEffort | undefined => {
  if (choice === undefined || !choice.supportsEffort || choice.supportedEfforts.length === 0) {
    return undefined;
  }
  if (preferred !== undefined && choice.supportedEfforts.includes(preferred)) {
    return preferred;
  }
  return choice.supportedEfforts.includes("medium") ? "medium" : choice.supportedEfforts[0];
};

export const isProviderLiveReady = (
  provider: StudioProvider,
  capabilities: ReadonlyArray<RunnerProviderCapability>,
): boolean => {
  const cap = capabilities.find((entry) => entry.provider === provider);
  return cap?.status === "ready" && cap.modelInfos !== undefined && cap.modelInfos.length > 0;
};

/**
 * Returns the option descriptors for a model choice, synthesizing a legacy
 * `reasoningEffort` descriptor when only `supportedEfforts` is present (e.g.
 * static fallback catalog or older disk cache).
 */
export const modelOptionsForChoice = (
  choice: StudioModelChoice | undefined,
): ReadonlyArray<StudioModelOptionDescriptor> => {
  if (choice === undefined) {
    return [];
  }
  if (choice.options !== undefined && choice.options.length > 0) {
    return choice.options;
  }
  if (!choice.supportsEffort || choice.supportedEfforts.length === 0) {
    return [];
  }
  return [
    {
      id: "reasoningEffort",
      label: "Reasoning",
      values: choice.supportedEfforts.map((effort) => ({
        id: effort,
        label: formatStudioModelOptionValueLabel(effort),
      })),
      default: choice.supportedEfforts.includes("medium")
        ? "medium"
        : (choice.supportedEfforts[0] ?? null),
    },
  ];
};

/** Classifies a model choice's options into primary thinking, conditional fast-mode, and secondary knobs. */
export const classifyModelChoiceOptions = (
  choice: StudioModelChoice | undefined,
): ClassifiedStudioModelOptions => classifyStudioModelOptions(modelOptionsForChoice(choice));

/** Per-`(provider, model)` sticky option selections (`modelKey -> { optionId: valueId }`). */
export type StickyModelOptionsMap = Readonly<Record<string, Readonly<Record<string, string>>>>;

export interface ResolvedModelOptions {
  readonly extra: Readonly<Record<string, string>> | undefined;
  readonly reasoningEffort: StudioReasoningEffort | undefined;
}

const clampEffortDownToSupported = (
  requested: StudioReasoningEffort,
  supported: ReadonlyArray<StudioReasoningEffort>,
): StudioReasoningEffort | undefined => {
  if (supported.length === 0) {
    return undefined;
  }
  if (supported.includes(requested)) {
    return requested;
  }
  const reqIdx = studioReasoningEfforts.indexOf(requested);
  let bestLower: StudioReasoningEffort | undefined;
  for (const level of studioReasoningEfforts) {
    if (supported.includes(level) && studioReasoningEfforts.indexOf(level) <= reqIdx) {
      bestLower = level;
    }
  }
  return bestLower ?? supported[0];
};

const matchDeclaredOptionValue = (
  descriptor: StudioModelOptionDescriptor,
  candidate: unknown,
): string | undefined => {
  if (typeof candidate !== "string") {
    return undefined;
  }
  const trimmed = candidate.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  return (
    descriptor.values.find((v) => v.id === trimmed)?.id ??
    descriptor.values.find((v) => v.id.toLowerCase() === trimmed.toLowerCase())?.id
  );
};

/**
 * Resolves the effective `RunTarget.options.extra` and legacy synced
 * `reasoningEffort` for a model choice from explicit overrides, sticky
 * per-`(provider, model)` options, legacy sticky efforts, and option defaults.
 *
 * Strictly filters against the model's declared option descriptors so options
 * like `service_tier: "fast"` never bleed from one model onto another that does
 * not advertise them.
 */
export const resolveEffectiveModelOptions = (args: {
  readonly choice: StudioModelChoice | undefined;
  readonly stickyOptions?: StickyModelOptionsMap | undefined;
  readonly stickyEfforts?: Readonly<Record<string, StudioReasoningEffort>> | undefined;
  readonly explicitExtra?: Readonly<Record<string, unknown>> | undefined;
  readonly explicitReasoningEffort?: StudioReasoningEffort | undefined;
}): ResolvedModelOptions => {
  const { choice, stickyOptions, stickyEfforts, explicitExtra, explicitReasoningEffort } = args;
  if (choice === undefined) {
    return { extra: undefined, reasoningEffort: undefined };
  }
  const descriptors = modelOptionsForChoice(choice);
  if (descriptors.length === 0) {
    return { extra: undefined, reasoningEffort: undefined };
  }
  const classified = classifyStudioModelOptions(descriptors);
  const key = studioModelKey(choice.provider, choice.model);
  const saved = stickyOptions?.[key];
  const legacyStickyEffort = stickyEfforts?.[key];

  const resolvedExtra: Record<string, string> = {};
  for (const descriptor of descriptors) {
    const isThinking = classified.thinking?.id === descriptor.id;
    let picked = matchDeclaredOptionValue(descriptor, explicitExtra?.[descriptor.id]);
    if (picked === undefined && isThinking && explicitExtra !== undefined) {
      const explicitFallback = explicitExtra.reasoningEffort;
      if (isStudioReasoningEffort(explicitFallback)) {
        picked = findOptionValueForLegacyEffort(descriptor, explicitFallback);
      } else if (descriptor.id === "reasoningEffort") {
        for (const nativeId of studioPrimaryThinkingOptionIds) {
          const nativeExplicit = explicitExtra[nativeId];
          if (typeof nativeExplicit === "string") {
            const projected = studioReasoningEffortFromOptionValue(nativeExplicit);
            if (projected !== undefined) {
              picked = findOptionValueForLegacyEffort(descriptor, projected);
              break;
            }
          }
        }
      }
    }
    if (picked === undefined && isThinking && explicitReasoningEffort !== undefined) {
      picked = findOptionValueForLegacyEffort(descriptor, explicitReasoningEffort);
    }
    if (picked === undefined) {
      picked = matchDeclaredOptionValue(descriptor, saved?.[descriptor.id]);
    }
    if (picked === undefined && isThinking && saved !== undefined) {
      const savedFallback = saved.reasoningEffort;
      if (isStudioReasoningEffort(savedFallback)) {
        picked = findOptionValueForLegacyEffort(descriptor, savedFallback);
      } else if (descriptor.id === "reasoningEffort") {
        for (const nativeId of studioPrimaryThinkingOptionIds) {
          const nativeSaved = saved[nativeId];
          if (nativeSaved !== undefined) {
            const projected = studioReasoningEffortFromOptionValue(nativeSaved);
            if (projected !== undefined) {
              picked = findOptionValueForLegacyEffort(descriptor, projected);
              break;
            }
          }
        }
      }
    }
    if (picked === undefined && isThinking && legacyStickyEffort !== undefined) {
      picked = findOptionValueForLegacyEffort(descriptor, legacyStickyEffort);
    }
    if (picked === undefined) {
      picked =
        matchDeclaredOptionValue(descriptor, descriptor.default) ??
        descriptor.values[0]?.id ??
        undefined;
    }
    if (picked !== undefined) {
      resolvedExtra[descriptor.id] = picked;
    }
  }

  let reasoningEffort: StudioReasoningEffort | undefined;
  if (classified.thinking !== null) {
    const thinkingVal = resolvedExtra[classified.thinking.id];
    if (thinkingVal !== undefined) {
      const projected = studioReasoningEffortFromOptionValue(thinkingVal);
      if (projected !== undefined) {
        reasoningEffort =
          choice.supportsEffort && choice.supportedEfforts.length > 0
            ? clampEffortDownToSupported(projected, choice.supportedEfforts)
            : projected;
      }
    }
  } else {
    reasoningEffort = resolveEffortForModel(choice, explicitReasoningEffort ?? legacyStickyEffort);
  }

  return {
    extra: Object.keys(resolvedExtra).length > 0 ? resolvedExtra : undefined,
    reasoningEffort,
  };
};

/** Pure immutable update of one sticky option value for `(provider, model)`. */
export const updateStickyModelOption = (
  current: StickyModelOptionsMap,
  provider: StudioProvider,
  model: string,
  optionId: string,
  valueId: string,
): StickyModelOptionsMap => {
  if (
    model.trim().length === 0 ||
    !isSafeModelOptionToken(optionId) ||
    !isSafeModelOptionToken(valueId)
  ) {
    return current;
  }
  const key = studioModelKey(provider, model);
  const existing = current[key] ?? {};
  const nextEntry = sanitizeRunTargetExtraOptions({ ...existing, [optionId]: valueId });
  if (nextEntry === undefined) {
    return current;
  }
  return {
    ...current,
    [key]: nextEntry,
  };
};

export interface StudioModelSelection {
  readonly provider: StudioProvider;
  readonly model: string;
  readonly reasoningEffort: StudioReasoningEffort | undefined;
  readonly extra?: Readonly<Record<string, string>> | undefined;
}

/**
 * Reconciles `(provider, model, reasoningEffort)` when late capabilities arrive
 * without ever touching `selectedPermissionMode` or drafts.
 *
 * Invariant: once `userPickedModel === true`, late capability replies ALWAYS
 * preserve the user's chosen provider (and model, when still present in that
 * provider's catalog) instead of jumping to another provider.
 */
export const reconcileModelSelection = (args: {
  readonly current: StudioModelSelection;
  readonly userPickedModel: boolean;
  readonly capabilities: ReadonlyArray<RunnerProviderCapability>;
  readonly stickyEfforts?: Readonly<Record<string, StudioReasoningEffort>>;
  readonly stickyOptions?: StickyModelOptionsMap;
}): StudioModelSelection => {
  const { current, userPickedModel, capabilities, stickyEfforts, stickyOptions } = args;
  if (capabilities.length === 0) {
    return current;
  }

  const shouldResolveExtra = current.extra !== undefined || stickyOptions !== undefined;
  const finish = (
    choice: StudioModelChoice,
    preferredEffort: StudioReasoningEffort | undefined,
    explicitExtra: Readonly<Record<string, string>> | undefined,
  ): StudioModelSelection => {
    if (!shouldResolveExtra) {
      return {
        provider: choice.provider,
        model: choice.model,
        reasoningEffort: resolveEffortForModel(choice, preferredEffort),
      };
    }
    const resolved = resolveEffectiveModelOptions({
      choice,
      stickyOptions,
      stickyEfforts,
      explicitExtra,
      explicitReasoningEffort: preferredEffort,
    });
    return {
      provider: choice.provider,
      model: choice.model,
      reasoningEffort: resolved.reasoningEffort,
      ...(resolved.extra !== undefined ? { extra: resolved.extra } : {}),
    };
  };

  const currentCap = capabilities.find((c) => c.provider === current.provider);
  const currentChoices = modelsForProvider(current.provider, capabilities);
  const currentChoice = currentChoices.find((m) => m.model === current.model);

  if (userPickedModel) {
    if (currentChoice !== undefined) {
      // Static fallback catalog lacks live provider-specific option descriptors
      // (e.g. `service_tier`, `fast_mode`, native thinking IDs). Preserve
      // explicit options until live `modelInfos` arrive to validate them.
      if (currentChoice.driverKind === undefined && current.extra !== undefined) {
        const preservedExtra = sanitizeRunTargetExtraOptions(current.extra);
        const fallback = finish(currentChoice, current.reasoningEffort, preservedExtra);
        return {
          provider: fallback.provider,
          model: fallback.model,
          reasoningEffort: fallback.reasoningEffort,
          ...(preservedExtra !== undefined
            ? { extra: preservedExtra }
            : fallback.extra !== undefined
              ? { extra: fallback.extra }
              : {}),
        };
      }
      return finish(currentChoice, current.reasoningEffort, current.extra);
    }
    if (currentCap?.status === "ready") {
      const chosen = pickDefaultModelChoice(currentChoices);
      if (chosen !== undefined) {
        const preferred = shouldResolveExtra
          ? undefined
          : (stickyEfforts?.[studioModelKey(current.provider, chosen.model)] ??
            current.reasoningEffort ??
            "medium");
        return finish(chosen, preferred, undefined);
      }
    }
    return current;
  }

  // Unpicked bootstrap default: upgrade current ready provider to its live default.
  if (currentCap?.status === "ready") {
    const chosen = pickDefaultModelChoice(currentChoices) ?? currentChoice;
    if (chosen !== undefined) {
      const preferred = shouldResolveExtra
        ? undefined
        : (stickyEfforts?.[studioModelKey(current.provider, chosen.model)] ??
          current.reasoningEffort ??
          "medium");
      return finish(chosen, preferred, undefined);
    }
  }

  // Otherwise fall back to the first ready provider's default valid model.
  const readyCap = capabilities.find((c) => c.status === "ready");
  if (readyCap !== undefined) {
    const readyChoices = modelsForProvider(readyCap.provider, capabilities);
    const chosen = pickDefaultModelChoice(readyChoices);
    if (chosen !== undefined) {
      const preferred = shouldResolveExtra
        ? undefined
        : (stickyEfforts?.[studioModelKey(readyCap.provider, chosen.model)] ??
          current.reasoningEffort ??
          "medium");
      return finish(chosen, preferred, undefined);
    }
  }

  return current;
};

export const buildRunTarget = (
  selection: StudioModelSelection,
  permissionMode: StudioPermissionMode,
  capabilities: ReadonlyArray<RunnerProviderCapability> = [],
): RunTarget => {
  const safeExtra = sanitizeRunTargetExtraOptions(selection.extra);
  return {
    providerInstanceId: providerInstanceIdFor(selection.provider, capabilities),
    provider: selection.provider,
    model: selection.model,
    options: {
      permissionMode,
      ...(selection.reasoningEffort !== undefined
        ? { reasoningEffort: selection.reasoningEffort }
        : {}),
      ...(safeExtra !== undefined ? { extra: safeExtra } : {}),
    },
  };
};

const favoritesStoragePrefix = "zeke.studio.favorites.v1";
const stickyEffortStoragePrefix = "zeke.studio.stickyEfforts.v1";
const stickyModelOptionsStoragePrefix = "zeke.studio.stickyModelOptions.v1";
const lastModelsStoragePrefix = "zeke.studio.lastModels.v1";
const maxStickyModelOptionEntries = 256;
// A new version each time Full access comes to allow more, so a `full_access` default saved
// before is not carried over without a fresh choice: `.v3` when Studio removed its
// managed-folder guard, `.v4` when agents could send messages as the person, `.v5` when they
// could edit the person's Spaces, `.v6` when they could edit their Personal items.
const defaultPermissionModeStoragePrefix = "zeke.studio.defaultPermissionMode.v6";
/** The newest first. */
const olderDefaultPermissionModeStoragePrefixes = [
  "zeke.studio.defaultPermissionMode.v5",
  "zeke.studio.defaultPermissionMode.v4",
  "zeke.studio.defaultPermissionMode.v3",
  "zeke.studio.defaultPermissionMode.v2",
  "zeke.studio.defaultPermissionMode.v1",
];
// The same versions, so whoever agreed to Full access when it allowed less confirms it once more.
const fullAccessAcknowledgedStoragePrefix = "zeke.studio.fullAccessAcknowledged.v6";
const onboardingCompletedStoragePrefix = "zeke.studio.onboardingCompleted.v1";

const scopedStorageKey = (prefix: string, scope: StudioScope | null): string =>
  scope === null ? prefix : `${prefix}:${scope.accountId}:${scope.workspaceId}`;

interface MinimalStorage {
  readonly getItem: (key: string) => string | null;
  readonly setItem: (key: string, value: string) => void;
}

const getSafeStorage = (): MinimalStorage | null => {
  try {
    const candidate: unknown = Reflect.get(globalThis, "localStorage");
    if (typeof candidate !== "object" || candidate === null) {
      return null;
    }
    const getItemFn: unknown = Reflect.get(candidate, "getItem");
    const setItemFn: unknown = Reflect.get(candidate, "setItem");
    if (typeof getItemFn !== "function" || typeof setItemFn !== "function") {
      return null;
    }
    return {
      getItem: (key) => {
        const value: unknown = Reflect.apply(getItemFn, candidate, [key]);
        return typeof value === "string" ? value : null;
      },
      setItem: (key, value) => {
        Reflect.apply(setItemFn, candidate, [key, value]);
      },
    };
  } catch {
    return null;
  }
};

export const readStudioFavorites = (scope: StudioScope | null = null): ReadonlyArray<string> => {
  const storage = getSafeStorage();
  if (storage === null) {
    return [];
  }
  try {
    const raw = storage.getItem(scopedStorageKey(favoritesStoragePrefix, scope));
    if (raw === null) {
      return [];
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const valid: Array<string> = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      if (typeof item === "string" && parseStudioModelValue(item) !== null && !seen.has(item)) {
        seen.add(item);
        valid.push(item);
      }
    }
    return valid;
  } catch {
    return [];
  }
};

export const writeStudioFavorites = (
  keys: ReadonlyArray<string>,
  scope: StudioScope | null = null,
): void => {
  const storage = getSafeStorage();
  if (storage === null) {
    return;
  }
  try {
    const valid = keys.filter((item) => parseStudioModelValue(item) !== null);
    storage.setItem(scopedStorageKey(favoritesStoragePrefix, scope), JSON.stringify(valid));
  } catch {
    // Ignore storage quota errors in restricted environments.
  }
};

export const readStickyEfforts = (
  scope: StudioScope | null = null,
): Readonly<Record<string, StudioReasoningEffort>> => {
  const storage = getSafeStorage();
  if (storage === null) {
    return {};
  }
  try {
    const raw = storage.getItem(scopedStorageKey(stickyEffortStoragePrefix, scope));
    if (raw === null) {
      return {};
    }
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const result: Record<string, StudioReasoningEffort> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (parseStudioModelValue(key) !== null && isStudioReasoningEffort(value)) {
        result[key] = value;
      }
    }
    return result;
  } catch {
    return {};
  }
};

export const writeStickyEfforts = (
  efforts: Readonly<Record<string, StudioReasoningEffort>>,
  scope: StudioScope | null = null,
): void => {
  const storage = getSafeStorage();
  if (storage === null) {
    return;
  }
  try {
    const sanitized: Record<string, StudioReasoningEffort> = {};
    for (const [key, value] of Object.entries(efforts)) {
      if (parseStudioModelValue(key) !== null && isStudioReasoningEffort(value)) {
        sanitized[key] = value;
      }
    }
    storage.setItem(scopedStorageKey(stickyEffortStoragePrefix, scope), JSON.stringify(sanitized));
  } catch {
    // Ignore storage quota errors in restricted environments.
  }
};

export const readStickyModelOptions = (scope: StudioScope | null = null): StickyModelOptionsMap => {
  const storage = getSafeStorage();
  if (storage === null) {
    return {};
  }
  try {
    const raw = storage.getItem(scopedStorageKey(stickyModelOptionsStoragePrefix, scope));
    if (raw === null) {
      return {};
    }
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const result: Record<string, Readonly<Record<string, string>>> = {};
    let count = 0;
    for (const [key, value] of Object.entries(parsed)) {
      if (count >= maxStickyModelOptionEntries) {
        break;
      }
      if (parseStudioModelValue(key) === null) {
        continue;
      }
      const safe = sanitizeRunTargetExtraOptions(value);
      if (safe !== undefined) {
        result[key] = safe;
        count += 1;
      }
    }
    return result;
  } catch {
    return {};
  }
};

export const writeStickyModelOptions = (
  optionsByModel: StickyModelOptionsMap,
  scope: StudioScope | null = null,
): void => {
  const storage = getSafeStorage();
  if (storage === null) {
    return;
  }
  try {
    const sanitized: Record<string, Readonly<Record<string, string>>> = {};
    let count = 0;
    for (const [key, value] of Object.entries(optionsByModel)) {
      if (count >= maxStickyModelOptionEntries) {
        break;
      }
      if (parseStudioModelValue(key) === null) {
        continue;
      }
      const safe = sanitizeRunTargetExtraOptions(value);
      if (safe !== undefined) {
        sanitized[key] = safe;
        count += 1;
      }
    }
    storage.setItem(
      scopedStorageKey(stickyModelOptionsStoragePrefix, scope),
      JSON.stringify(sanitized),
    );
  } catch {
    // Ignore storage quota errors in restricted environments.
  }
};

/** The model last used with each provider, which the model picker shows when browsing back to it. */
export type LastModelByProvider = Readonly<Partial<Record<StudioProvider, string>>>;

export const readLastModels = (scope: StudioScope | null = null): LastModelByProvider => {
  const storage = getSafeStorage();
  if (storage === null) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(
      storage.getItem(scopedStorageKey(lastModelsStoragePrefix, scope)) ?? "{}",
    );
    if (typeof parsed !== "object" || parsed === null) {
      return {};
    }
    const result: Partial<Record<StudioProvider, string>> = {};
    for (const provider of studioProviders) {
      const model: unknown = Reflect.get(parsed, provider);
      if (typeof model === "string" && model.length > 0) {
        result[provider] = model;
      }
    }
    return result;
  } catch {
    return {};
  }
};

export const writeLastModels = (
  lastModels: LastModelByProvider,
  scope: StudioScope | null = null,
): void => {
  try {
    getSafeStorage()?.setItem(
      scopedStorageKey(lastModelsStoragePrefix, scope),
      JSON.stringify(lastModels),
    );
  } catch {
    // Ignore storage quota errors in restricted environments.
  }
};

export const readDefaultPermissionMode = (
  scope: StudioScope | null = null,
): StudioPermissionMode => {
  const storage = getSafeStorage();
  if (storage === null) {
    return "supervised";
  }
  try {
    const raw = storage.getItem(scopedStorageKey(defaultPermissionModeStoragePrefix, scope));
    if (raw !== null) {
      const parsed: unknown = JSON.parse(raw);
      return isStudioPermissionMode(parsed) ? parsed : "supervised";
    }
    const rawPrior =
      olderDefaultPermissionModeStoragePrefixes
        .map((prefix) => storage.getItem(scopedStorageKey(prefix, scope)))
        .find((older) => older !== null) ?? null;
    if (rawPrior === null) {
      return "supervised";
    }
    const parsedPrior: unknown = JSON.parse(rawPrior);
    if (!isStudioPermissionMode(parsedPrior)) {
      return "supervised";
    }
    // Every other default carries forward; Full access takes a fresh choice in Settings › Studio.
    return parsedPrior === "full_access" ? "supervised" : parsedPrior;
  } catch {
    return "supervised";
  }
};

export const writeDefaultPermissionMode = (
  mode: StudioPermissionMode,
  scope: StudioScope | null = null,
): void => {
  const storage = getSafeStorage();
  if (storage === null || !isStudioPermissionMode(mode)) {
    return;
  }
  try {
    storage.setItem(
      scopedStorageKey(defaultPermissionModeStoragePrefix, scope),
      JSON.stringify(mode),
    );
  } catch {
    // Ignore storage quota errors in restricted environments.
  }
};

export const readFullAccessAcknowledged = (scope: StudioScope | null = null): boolean => {
  const storage = getSafeStorage();
  if (storage === null) {
    return false;
  }
  try {
    const raw = storage.getItem(scopedStorageKey(fullAccessAcknowledgedStoragePrefix, scope));
    return raw !== null && JSON.parse(raw) === true;
  } catch {
    return false;
  }
};

export const writeFullAccessAcknowledged = (
  acknowledged: boolean,
  scope: StudioScope | null = null,
): void => {
  const storage = getSafeStorage();
  if (storage === null) {
    return;
  }
  try {
    storage.setItem(
      scopedStorageKey(fullAccessAcknowledgedStoragePrefix, scope),
      JSON.stringify(acknowledged),
    );
  } catch {
    // Ignore storage quota errors in restricted environments.
  }
};

/**
 * Whether this account and workspace finished Studio's first-run setup.
 * Finding a signed-in tool is not consent: only an explicit "Start using
 * Studio" (or an existing chat) completes it.
 */
export const readOnboardingCompleted = (scope: StudioScope | null = null): boolean => {
  const storage = getSafeStorage();
  if (storage === null || scope === null) {
    return false;
  }
  try {
    const raw = storage.getItem(scopedStorageKey(onboardingCompletedStoragePrefix, scope));
    return raw !== null && JSON.parse(raw) === true;
  } catch {
    return false;
  }
};

export const writeOnboardingCompleted = (
  completed: boolean,
  scope: StudioScope | null = null,
): void => {
  const storage = getSafeStorage();
  if (storage === null || scope === null) {
    return;
  }
  try {
    storage.setItem(
      scopedStorageKey(onboardingCompletedStoragePrefix, scope),
      JSON.stringify(completed),
    );
  } catch {
    // Ignore storage quota errors in restricted environments.
  }
};
