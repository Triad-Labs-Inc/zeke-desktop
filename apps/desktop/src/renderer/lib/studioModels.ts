import type {
  RunnerModelInfo,
  RunnerProviderCapability,
  RunTarget,
  StudioPermissionMode,
  StudioProvider,
  StudioReasoningEffort,
} from "@zeke/shared";
import { isStudioReasoningEffort, studioReasoningEfforts } from "@zeke/shared/studioState";

/**
 * Pure Effect-free model catalog, favorites, sticky reasoning effort per
 * `(provider, model)`, and permission-mode copy for the Studio renderer.
 *
 * When a provider reports live `modelInfos` discovered from the local CLI
 * harness, those live models replace the static fallback list completely so
 * the picker stays current as users upgrade `claude`, `codex`, or `agy`.
 */

export interface StudioModelChoice {
  readonly provider: StudioProvider;
  readonly model: string;
  readonly label: string;
  readonly description?: string | null;
  readonly isDefault?: boolean;
  readonly overflow?: boolean;
  readonly supportsEffort: boolean;
  readonly supportedEfforts: ReadonlyArray<StudioReasoningEffort>;
}

const allStudioEfforts: ReadonlyArray<StudioReasoningEffort> = [...studioReasoningEfforts];

export const studioProviderLabels: Readonly<Record<StudioProvider, string>> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
};

export const studioDefaultCatalog: ReadonlyArray<StudioModelChoice> = [
  {
    provider: "claude-code",
    model: "claude-sonnet-4-6",
    label: "Claude Sonnet 4.6",
    supportsEffort: true,
    supportedEfforts: allStudioEfforts,
  },
  {
    provider: "claude-code",
    model: "claude-opus-4-6",
    label: "Claude Opus 4.6",
    supportsEffort: true,
    supportedEfforts: allStudioEfforts,
  },
  {
    provider: "claude-code",
    model: "claude-haiku-4-5",
    label: "Claude Haiku 4.5",
    supportsEffort: false,
    supportedEfforts: [],
  },
  {
    provider: "codex",
    model: "gpt-5.4",
    label: "GPT-5.4",
    supportsEffort: true,
    supportedEfforts: allStudioEfforts,
  },
  {
    provider: "codex",
    model: "gpt-5.3-codex",
    label: "GPT-5.3 Codex",
    supportsEffort: true,
    supportedEfforts: allStudioEfforts,
  },
  {
    provider: "antigravity",
    model: "gemini-3.1-pro",
    label: "Gemini 3.1 Pro",
    supportsEffort: true,
    supportedEfforts: allStudioEfforts,
  },
  {
    provider: "antigravity",
    model: "gemini-3-flash",
    label: "Gemini 3 Flash",
    supportsEffort: false,
    supportedEfforts: [],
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
    summary: "Ask before editing existing files, running commands, or browsing the web.",
  },
  {
    value: "allow_edits",
    label: "Allow edits",
    summary: "Edit files inside this conversation's workspace; ask before commands.",
  },
  {
    value: "full_access",
    label: "Full access",
    summary: "Run commands and edit files without asking. Protected folders remain locked.",
  },
];

export const studioModelKey = (provider: StudioProvider, model: string): string =>
  `${provider}::${model}`;

const toModelChoice = (provider: StudioProvider, info: RunnerModelInfo): StudioModelChoice => {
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
    model: info.id,
    label: info.label,
    ...(info.description !== undefined ? { description: info.description } : {}),
    ...(info.isDefault === true ? { isDefault: true } : {}),
    ...(info.overflow === true ? { overflow: true } : {}),
    supportsEffort,
    supportedEfforts: supportsEffort ? supportedEfforts : [],
  };
};

export const modelsForProvider = (
  provider: StudioProvider,
  capabilities: ReadonlyArray<RunnerProviderCapability>,
): ReadonlyArray<StudioModelChoice> => {
  const cap = capabilities.find((c) => c.provider === provider);
  if (cap?.modelInfos !== undefined && cap.modelInfos.length > 0) {
    return cap.modelInfos.map((info) => toModelChoice(provider, info));
  }

  const fallbackCatalog = studioDefaultCatalog.filter((m) => m.provider === provider);
  if (cap === undefined || cap.models.length === 0) {
    return fallbackCatalog;
  }

  const fallbackByModel = new Map(fallbackCatalog.map((m) => [m.model, m] as const));
  const seen = new Set<string>();
  const resolved: Array<StudioModelChoice> = [];
  for (const model of cap.models) {
    if (seen.has(model)) {
      continue;
    }
    seen.add(model);
    const known = fallbackByModel.get(model);
    if (known !== undefined) {
      resolved.push(known);
    } else {
      resolved.push({
        provider,
        model,
        label: model,
        supportsEffort: true,
        supportedEfforts: allStudioEfforts,
      });
    }
  }
  return resolved;
};

export const modelLabelFor = (
  provider: StudioProvider,
  model: string,
  capabilities?: ReadonlyArray<RunnerProviderCapability>,
): string => {
  if (capabilities !== undefined && capabilities.length > 0) {
    const live = modelsForProvider(provider, capabilities).find((m) => m.model === model);
    if (live !== undefined) {
      return live.label;
    }
  }
  return (
    studioDefaultCatalog.find((m) => m.provider === provider && m.model === model)?.label ?? model
  );
};

export const resolveEffortForModel = (
  choice: StudioModelChoice | undefined,
  preferred: StudioReasoningEffort | undefined,
): StudioReasoningEffort | undefined => {
  if (choice === undefined) {
    return preferred ?? "medium";
  }
  if (!choice.supportsEffort || choice.supportedEfforts.length === 0) {
    return undefined;
  }
  if (preferred !== undefined && choice.supportedEfforts.includes(preferred)) {
    return preferred;
  }
  if (choice.supportedEfforts.includes("medium")) {
    return "medium";
  }
  return choice.supportedEfforts[0];
};

const pickDefaultModelChoice = (
  choices: ReadonlyArray<StudioModelChoice>,
): StudioModelChoice | undefined =>
  choices.find((m) => m.isDefault === true) ??
  choices.find((m) => m.overflow !== true) ??
  choices[0];

export const defaultRunTarget = (
  capabilities: ReadonlyArray<RunnerProviderCapability>,
  stickyEfforts: Readonly<Record<string, StudioReasoningEffort>>,
  permissionMode: StudioPermissionMode = "supervised",
): RunTarget => {
  const readyProvider = capabilities.find((c) => c.status === "ready")?.provider ?? "claude-code";
  const choices = modelsForProvider(readyProvider, capabilities);
  const chosen = pickDefaultModelChoice(choices);
  const firstModel = chosen?.model ?? "claude-sonnet-4-6";
  const effort = resolveEffortForModel(
    chosen,
    stickyEfforts[studioModelKey(readyProvider, firstModel)] ?? "medium",
  );
  return {
    providerInstanceId: `${readyProvider}:default`,
    provider: readyProvider,
    model: firstModel,
    options: {
      permissionMode,
      ...(effort !== undefined ? { reasoningEffort: effort } : {}),
    },
  };
};

export const isProviderLiveReady = (
  provider: StudioProvider,
  capabilities: ReadonlyArray<RunnerProviderCapability>,
): boolean => {
  const cap = capabilities.find((c) => c.provider === provider);
  return cap?.status === "ready" && cap.modelInfos !== undefined && cap.modelInfos.length > 0;
};

export const normalizeTargetEffort = (
  target: RunTarget,
  capabilities: ReadonlyArray<RunnerProviderCapability>,
): RunTarget => {
  const choice = modelsForProvider(target.provider, capabilities).find(
    (m) => m.model === target.model,
  );
  if (choice === undefined) {
    return target;
  }
  const normalizedEffort = resolveEffortForModel(choice, target.options.reasoningEffort);
  if (normalizedEffort === target.options.reasoningEffort) {
    return target;
  }
  const { reasoningEffort: _prev, ...restOptions } = target.options;
  return {
    ...target,
    options: {
      ...restOptions,
      ...(normalizedEffort !== undefined ? { reasoningEffort: normalizedEffort } : {}),
    },
  };
};

/**
 * Reconciles the unedited bootstrap `RunTarget` once the first real capability
 * probe completes: upgrades stale fallback models to the CLI's live default
 * while preserving the user's current permission mode and sticky effort.
 */
export const reconcileInitialTarget = (
  prev: RunTarget,
  capabilities: ReadonlyArray<RunnerProviderCapability>,
  stickyEfforts: Readonly<Record<string, StudioReasoningEffort>>,
): RunTarget => {
  const cap = capabilities.find((c) => c.provider === prev.provider);
  if (cap?.status === "ready") {
    const choices = modelsForProvider(prev.provider, capabilities);
    if (cap.modelInfos !== undefined && cap.modelInfos.length > 0) {
      const chosen = pickDefaultModelChoice(choices);
      if (chosen !== undefined) {
        const effort = resolveEffortForModel(
          chosen,
          stickyEfforts[studioModelKey(prev.provider, chosen.model)] ??
            prev.options.reasoningEffort ??
            "medium",
        );
        return {
          providerInstanceId: `${prev.provider}:default`,
          provider: prev.provider,
          model: chosen.model,
          options: {
            permissionMode: prev.options.permissionMode,
            ...(effort !== undefined ? { reasoningEffort: effort } : {}),
          },
        };
      }
    }
    if (choices.some((m) => m.model === prev.model)) {
      return prev;
    }
  }
  return defaultRunTarget(capabilities, stickyEfforts, prev.options.permissionMode);
};

const favoritesStorageKey = "zeke.studio.favorites.v1";
const stickyEffortStorageKey = "zeke.studio.stickyEfforts.v1";

export const readStudioFavorites = (): ReadonlyArray<string> => {
  try {
    const raw = window.localStorage.getItem(favoritesStorageKey);
    if (raw === null) {
      return [];
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
};

export const writeStudioFavorites = (keys: ReadonlyArray<string>): void => {
  try {
    window.localStorage.setItem(favoritesStorageKey, JSON.stringify(keys));
  } catch {
    // Ignore storage quota errors in restricted environments.
  }
};

export const readStickyEfforts = (): Readonly<Record<string, StudioReasoningEffort>> => {
  try {
    const raw = window.localStorage.getItem(stickyEffortStorageKey);
    if (raw === null) {
      return {};
    }
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const result: Record<string, StudioReasoningEffort> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (isStudioReasoningEffort(v)) {
        result[k] = v;
      }
    }
    return result;
  } catch {
    return {};
  }
};

export const writeStickyEfforts = (
  efforts: Readonly<Record<string, StudioReasoningEffort>>,
): void => {
  try {
    window.localStorage.setItem(stickyEffortStorageKey, JSON.stringify(efforts));
  } catch {
    // Ignore storage quota errors.
  }
};
