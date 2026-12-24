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
  defaultProviderInstanceId,
  isStudioPermissionMode,
  isStudioReasoningEffort,
  studioProviderPermissionModes,
  studioProviders,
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
    summary: "Edit freely, ask on commands",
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

export interface StudioModelSelection {
  readonly provider: StudioProvider;
  readonly model: string;
  readonly reasoningEffort: StudioReasoningEffort | undefined;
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
}): StudioModelSelection => {
  const { current, userPickedModel, capabilities, stickyEfforts } = args;
  if (capabilities.length === 0) {
    return current;
  }

  const currentCap = capabilities.find((c) => c.provider === current.provider);
  const currentChoices = modelsForProvider(current.provider, capabilities);
  const currentChoice = currentChoices.find((m) => m.model === current.model);

  if (userPickedModel) {
    if (currentChoice !== undefined) {
      return {
        provider: current.provider,
        model: currentChoice.model,
        reasoningEffort: resolveEffortForModel(currentChoice, current.reasoningEffort),
      };
    }
    if (currentCap?.status === "ready") {
      const chosen = pickDefaultModelChoice(currentChoices);
      if (chosen !== undefined) {
        const preferred =
          stickyEfforts?.[studioModelKey(current.provider, chosen.model)] ??
          current.reasoningEffort ??
          "medium";
        return {
          provider: current.provider,
          model: chosen.model,
          reasoningEffort: resolveEffortForModel(chosen, preferred),
        };
      }
    }
    return current;
  }

  // Unpicked bootstrap default: upgrade current ready provider to its live default.
  if (currentCap?.status === "ready") {
    const chosen = pickDefaultModelChoice(currentChoices) ?? currentChoice;
    if (chosen !== undefined) {
      const preferred =
        stickyEfforts?.[studioModelKey(current.provider, chosen.model)] ??
        current.reasoningEffort ??
        "medium";
      return {
        provider: current.provider,
        model: chosen.model,
        reasoningEffort: resolveEffortForModel(chosen, preferred),
      };
    }
  }

  // Otherwise fall back to the first ready provider's default valid model.
  const readyCap = capabilities.find((c) => c.status === "ready");
  if (readyCap !== undefined) {
    const readyChoices = modelsForProvider(readyCap.provider, capabilities);
    const chosen = pickDefaultModelChoice(readyChoices);
    if (chosen !== undefined) {
      const preferred =
        stickyEfforts?.[studioModelKey(readyCap.provider, chosen.model)] ??
        current.reasoningEffort ??
        "medium";
      return {
        provider: readyCap.provider,
        model: chosen.model,
        reasoningEffort: resolveEffortForModel(chosen, preferred),
      };
    }
  }

  return current;
};

export const buildRunTarget = (
  selection: StudioModelSelection,
  permissionMode: StudioPermissionMode,
  capabilities: ReadonlyArray<RunnerProviderCapability> = [],
): RunTarget => ({
  providerInstanceId: providerInstanceIdFor(selection.provider, capabilities),
  provider: selection.provider,
  model: selection.model,
  options: {
    permissionMode,
    ...(selection.reasoningEffort !== undefined
      ? { reasoningEffort: selection.reasoningEffort }
      : {}),
  },
});

const favoritesStoragePrefix = "zeke.studio.favorites.v1";
const stickyEffortStoragePrefix = "zeke.studio.stickyEfforts.v1";
// Versioned separately from `.v1` so legacy composer `full_access` defaults
// cannot be resurrected by a thread-only confirmation after upgrade.
const legacyDefaultPermissionModeStoragePrefix = "zeke.studio.defaultPermissionMode.v1";
const defaultPermissionModeStoragePrefix = "zeke.studio.defaultPermissionMode.v2";
// Versioned separately from `.v1` so workspaces that acknowledged Full access
// before Claude Code and Codex ran unsandboxed must re-confirm once.
const fullAccessAcknowledgedStoragePrefix = "zeke.studio.fullAccessAcknowledged.v2";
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

export const readDefaultPermissionMode = (
  scope: StudioScope | null = null,
): StudioPermissionMode => {
  const storage = getSafeStorage();
  if (storage === null) {
    return "supervised";
  }
  try {
    const rawV2 = storage.getItem(scopedStorageKey(defaultPermissionModeStoragePrefix, scope));
    if (rawV2 !== null) {
      const parsedV2: unknown = JSON.parse(rawV2);
      return isStudioPermissionMode(parsedV2) ? parsedV2 : "supervised";
    }
    const rawV1 = storage.getItem(
      scopedStorageKey(legacyDefaultPermissionModeStoragePrefix, scope),
    );
    if (rawV1 === null) {
      return "supervised";
    }
    const parsedV1: unknown = JSON.parse(rawV1);
    if (!isStudioPermissionMode(parsedV1)) {
      return "supervised";
    }
    // Never restore a legacy `.v1` Full access default (written by the old
    // composer when Claude Code and Codex were still sandboxed). Only an
    // explicit Settings › Studio selection writes `"full_access"` to `.v2`.
    return parsedV1 === "full_access" ? "supervised" : parsedV1;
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
