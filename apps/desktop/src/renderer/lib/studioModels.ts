import type {
  RunnerModelInfo,
  RunnerProviderCapability,
  RunTarget,
  StudioPermissionMode,
  StudioProvider,
  StudioReasoningEffort,
} from "@zeke/shared";
import { studioProviders, studioReasoningEfforts } from "@zeke/shared/studioState";

/**
 * Pure Effect-free model catalog, permission-mode labels, and late capability
 * reconciliation helpers for the Studio renderer.
 *
 * Model/provider reconciliation is strictly decoupled from `permissionMode` so
 * late capability discovery never overwrites the user's chosen permission mode.
 */

export interface StudioModelChoice {
  readonly provider: StudioProvider;
  readonly model: string;
  readonly label: string;
  readonly description: string | null;
  readonly isDefault: boolean;
  readonly supportsEffort: boolean;
  readonly supportedEfforts: ReadonlyArray<StudioReasoningEffort>;
}

const allStudioEfforts: ReadonlyArray<StudioReasoningEffort> = [...studioReasoningEfforts];

export const studioDefaultCatalog: ReadonlyArray<StudioModelChoice> = [
  {
    provider: "claude-code",
    model: "claude-sonnet-4-6",
    label: "Claude Sonnet 4.6",
    description: null,
    isDefault: true,
    supportsEffort: true,
    supportedEfforts: allStudioEfforts,
  },
  {
    provider: "claude-code",
    model: "claude-opus-4-6",
    label: "Claude Opus 4.6",
    description: null,
    isDefault: false,
    supportsEffort: true,
    supportedEfforts: allStudioEfforts,
  },
  {
    provider: "claude-code",
    model: "claude-haiku-4-5",
    label: "Claude Haiku 4.5",
    description: null,
    isDefault: false,
    supportsEffort: false,
    supportedEfforts: [],
  },
  {
    provider: "codex",
    model: "gpt-5.4",
    label: "GPT-5.4",
    description: null,
    isDefault: true,
    supportsEffort: true,
    supportedEfforts: allStudioEfforts,
  },
  {
    provider: "codex",
    model: "gpt-5.3-codex",
    label: "GPT-5.3 Codex",
    description: null,
    isDefault: false,
    supportsEffort: true,
    supportedEfforts: allStudioEfforts,
  },
  {
    provider: "antigravity",
    model: "gemini-3.1-pro",
    label: "Gemini 3.1 Pro",
    description: null,
    isDefault: true,
    supportsEffort: true,
    supportedEfforts: allStudioEfforts,
  },
  {
    provider: "antigravity",
    model: "gemini-3-flash",
    label: "Gemini 3 Flash",
    description: null,
    isDefault: false,
    supportsEffort: false,
    supportedEfforts: [],
  },
];

export const studioPermissionChoices: ReadonlyArray<{
  readonly value: StudioPermissionMode;
  readonly label: string;
  readonly summary: string;
}> = [
  {
    value: "supervised",
    label: "Supervised",
    summary: "Ask before editing existing files, running commands, or browsing.",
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

export const studioModelValue = (provider: StudioProvider, model: string): string =>
  `${provider}::${model}`;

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
    description: info.description,
    isDefault: info.isDefault === true,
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
    return cap.modelInfos.map((info) => toModelChoice(provider, info));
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
      supportsEffort: true,
      supportedEfforts: allStudioEfforts,
    };
  });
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

export interface StudioModelSelection {
  readonly provider: StudioProvider;
  readonly model: string;
  readonly reasoningEffort: StudioReasoningEffort | undefined;
}

/**
 * Reconciles `(provider, model, reasoningEffort)` when late capabilities arrive
 * without ever touching `selectedPermissionMode` or drafts.
 */
export const reconcileModelSelection = (args: {
  readonly current: StudioModelSelection;
  readonly userPickedModel: boolean;
  readonly capabilities: ReadonlyArray<RunnerProviderCapability>;
}): StudioModelSelection => {
  const { current, userPickedModel, capabilities } = args;
  if (capabilities.length === 0) {
    return current;
  }

  const currentCap = capabilities.find((c) => c.provider === current.provider);
  const currentChoices = modelsForProvider(current.provider, capabilities);
  const currentChoice = currentChoices.find((m) => m.model === current.model);

  // If the user explicitly picked a valid model on a ready (or unknown) provider, keep it.
  if (userPickedModel && currentChoice !== undefined) {
    if (currentCap === undefined || currentCap.status === "ready") {
      return {
        provider: current.provider,
        model: currentChoice.model,
        reasoningEffort: resolveEffortForModel(currentChoice, current.reasoningEffort),
      };
    }
  }

  // If the current provider is ready, restore its live default (when model is stale or unpicked).
  if (currentCap?.status === "ready") {
    const chosen = pickDefaultModelChoice(currentChoices) ?? currentChoice;
    if (chosen !== undefined) {
      return {
        provider: current.provider,
        model: chosen.model,
        reasoningEffort: resolveEffortForModel(chosen, current.reasoningEffort ?? "medium"),
      };
    }
  }

  // Otherwise fall back to the first ready provider's default valid model.
  const readyCap = capabilities.find((c) => c.status === "ready");
  if (readyCap !== undefined) {
    const readyChoices = modelsForProvider(readyCap.provider, capabilities);
    const chosen = pickDefaultModelChoice(readyChoices);
    if (chosen !== undefined) {
      return {
        provider: readyCap.provider,
        model: chosen.model,
        reasoningEffort: resolveEffortForModel(chosen, current.reasoningEffort ?? "medium"),
      };
    }
  }

  return current;
};

export const buildRunTarget = (
  selection: StudioModelSelection,
  permissionMode: StudioPermissionMode,
): RunTarget => ({
  providerInstanceId: `${selection.provider}:default`,
  provider: selection.provider,
  model: selection.model,
  options: {
    permissionMode,
    ...(selection.reasoningEffort !== undefined
      ? { reasoningEffort: selection.reasoningEffort }
      : {}),
  },
});
