import type {
  RunnerProviderCapability,
  RunTarget,
  StudioPermissionMode,
  StudioProvider,
  StudioReasoningEffort,
} from "@zeke/shared";

/**
 * Pure Effect-free model catalog, favorites, sticky reasoning effort per
 * `(provider, model)`, and permission-mode copy for the Studio renderer.
 */

export interface StudioModelChoice {
  readonly provider: StudioProvider;
  readonly model: string;
  readonly label: string;
  readonly supportsEffort: boolean;
}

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
  },
  {
    provider: "claude-code",
    model: "claude-opus-4-6",
    label: "Claude Opus 4.6",
    supportsEffort: true,
  },
  {
    provider: "claude-code",
    model: "claude-haiku-4-5",
    label: "Claude Haiku 4.5",
    supportsEffort: false,
  },
  { provider: "codex", model: "gpt-5.3-codex", label: "GPT-5.3 Codex", supportsEffort: true },
  { provider: "codex", model: "gpt-5.4", label: "GPT-5.4", supportsEffort: true },
  { provider: "codex", model: "o4-mini", label: "o4-mini", supportsEffort: true },
  {
    provider: "antigravity",
    model: "gemini-3.1-pro",
    label: "Gemini 3.1 Pro",
    supportsEffort: true,
  },
  {
    provider: "antigravity",
    model: "gemini-3-flash",
    label: "Gemini 3 Flash",
    supportsEffort: false,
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

export const modelLabelFor = (provider: StudioProvider, model: string): string =>
  studioDefaultCatalog.find((m) => m.provider === provider && m.model === model)?.label ?? model;

export const modelsForProvider = (
  provider: StudioProvider,
  capabilities: ReadonlyArray<RunnerProviderCapability>,
): ReadonlyArray<StudioModelChoice> => {
  const cap = capabilities.find((c) => c.provider === provider);
  const catalog = studioDefaultCatalog.filter((m) => m.provider === provider);
  if (cap === undefined || cap.models.length === 0) {
    return catalog;
  }
  const seen = new Set(catalog.map((m) => m.model));
  const extra: Array<StudioModelChoice> = [];
  for (const model of cap.models) {
    if (!seen.has(model)) {
      seen.add(model);
      extra.push({ provider, model, label: model, supportsEffort: true });
    }
  }
  return [...catalog, ...extra];
};

export const defaultRunTarget = (
  capabilities: ReadonlyArray<RunnerProviderCapability>,
  stickyEfforts: Readonly<Record<string, StudioReasoningEffort>>,
): RunTarget => {
  const readyProvider = capabilities.find((c) => c.status === "ready")?.provider ?? "claude-code";
  const firstModel =
    modelsForProvider(readyProvider, capabilities)[0]?.model ?? "claude-sonnet-4-6";
  const stickyEffort = stickyEfforts[studioModelKey(readyProvider, firstModel)] ?? "medium";
  return {
    providerInstanceId: `${readyProvider}:default`,
    provider: readyProvider,
    model: firstModel,
    options: {
      permissionMode: "supervised",
      reasoningEffort: stickyEffort,
    },
  };
};

const favoritesStorageKey = "zeke.studio.favorites.v1";
const stickyEffortStorageKey = "zeke.studio.stickyEfforts.v1";

const isStudioReasoningEffort = (v: unknown): v is StudioReasoningEffort =>
  v === "low" || v === "medium" || v === "high" || v === "max";

export const readStudioFavorites = (): ReadonlyArray<string> => {
  try {
    const raw = window.localStorage.getItem(favoritesStorageKey);
    if (raw === null) {
      return [
        studioModelKey("claude-code", "claude-sonnet-4-6"),
        studioModelKey("codex", "gpt-5.3-codex"),
      ];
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
