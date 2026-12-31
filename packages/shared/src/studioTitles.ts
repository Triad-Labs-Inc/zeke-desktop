/**
 * Pure, Effect-free rules for Studio chat titles, shared by Main (which
 * titles chats) and the window (which shows the Thread titles setting).
 *
 * Titles come in two phases. Phase 1 trims the first message into a title
 * the moment it is sent (`deriveStudioChatTitle`). Phase 2 asks a light
 * model for a short title after the first reply (`studioTitlePrompt`,
 * `sanitizeGeneratedTitle`), with the model chosen by `resolveStudioChatTitleModel`.
 */
import type { StudioProvider } from "./studioState.ts";

export type StudioTitleModelSetting =
  "auto" | "off" | { readonly provider: StudioProvider; readonly model: string };

/** Where Studio places newly cloned repositories and agent-scaffolded projects. */
export type StudioCodebaseStorageSetting =
  { readonly kind: "studio" } | { readonly kind: "custom"; readonly rootPath: string };

export interface StudioSettingsValue {
  readonly titleModel: StudioTitleModelSetting;
  readonly codebaseStorage?: StudioCodebaseStorageSetting | undefined;
  readonly autoManageClonedRepos?: boolean | undefined;
  readonly autoManageCreatedProjects?: boolean | undefined;
  /** Copies a repo's env files into new worktrees unless the person chose otherwise for it. */
  readonly copyPrivateFiles?: boolean | undefined;
  /** How many threads work at the same time; the others wait for a free slot. */
  readonly maxRunningThreads?: number | undefined;
  /** The person agreed that agents with Full access send messages as them without asking. */
  readonly fullAccessMaySend?: boolean | undefined;
  /** The person agreed that agents with Full access edit their Spaces without asking. */
  readonly fullAccessMayEditSpaces?: boolean | undefined;
  /** The same of their Personal items, which they agreed to apart from Spaces. */
  readonly fullAccessMayEditPersonal?: boolean | undefined;
  /** The person agreed that agents with Full access use their connected apps without asking. */
  readonly fullAccessMayUseApps?: boolean | undefined;
}

export interface ResolvedStudioSettingsValue {
  readonly titleModel: StudioTitleModelSetting;
  readonly codebaseStorage: StudioCodebaseStorageSetting;
  readonly autoManageClonedRepos: boolean;
  readonly autoManageCreatedProjects: boolean;
  readonly copyPrivateFiles: boolean;
  readonly maxRunningThreads: number;
  readonly fullAccessMaySend: boolean;
  readonly fullAccessMayEditSpaces: boolean;
  readonly fullAccessMayEditPersonal: boolean;
  readonly fullAccessMayUseApps: boolean;
}

/** The fewest and the most `maxRunningThreads` can be. */
export const studioMaxRunningThreadsRange = { minimum: 1, maximum: 12 } as const;

export const defaultStudioSettings: ResolvedStudioSettingsValue = {
  titleModel: "auto",
  codebaseStorage: { kind: "studio" },
  autoManageClonedRepos: true,
  autoManageCreatedProjects: true,
  copyPrivateFiles: false,
  maxRunningThreads: 6,
  fullAccessMaySend: false,
  fullAccessMayEditSpaces: false,
  fullAccessMayEditPersonal: false,
  fullAccessMayUseApps: false,
};

/** Fills in defaults for any optional Studio setting field. */
export const resolveStudioSettings = (
  settings: StudioSettingsValue | undefined,
): ResolvedStudioSettingsValue => ({
  titleModel: settings?.titleModel ?? defaultStudioSettings.titleModel,
  codebaseStorage: settings?.codebaseStorage ?? defaultStudioSettings.codebaseStorage,
  autoManageClonedRepos:
    settings?.autoManageClonedRepos ?? defaultStudioSettings.autoManageClonedRepos,
  autoManageCreatedProjects:
    settings?.autoManageCreatedProjects ?? defaultStudioSettings.autoManageCreatedProjects,
  copyPrivateFiles: settings?.copyPrivateFiles ?? defaultStudioSettings.copyPrivateFiles,
  maxRunningThreads: settings?.maxRunningThreads ?? defaultStudioSettings.maxRunningThreads,
  fullAccessMaySend: settings?.fullAccessMaySend ?? defaultStudioSettings.fullAccessMaySend,
  fullAccessMayEditSpaces:
    settings?.fullAccessMayEditSpaces ?? defaultStudioSettings.fullAccessMayEditSpaces,
  fullAccessMayEditPersonal:
    settings?.fullAccessMayEditPersonal ?? defaultStudioSettings.fullAccessMayEditPersonal,
  fullAccessMayUseApps:
    settings?.fullAccessMayUseApps ?? defaultStudioSettings.fullAccessMayUseApps,
});

export const studioUntitledChatTitle = "Untitled thread";

/** Whether nobody has titled a thread yet. Older threads were saved as "New conversation". */
export const isUntitledStudioChat = (title: string): boolean =>
  ["", studioUntitledChatTitle, "New conversation"].includes(title.trim());

/**
 * Harnesses that can title a chat in one tool-free turn that keeps no
 * session. Codex and Antigravity save every thread they start, so they
 * stay out until they offer a turn that leaves nothing behind.
 */
export const studioTitleProviders: ReadonlyArray<StudioProvider> = ["claude-code"];

/** The parts of a provider's capability the title setting reads. */
export interface StudioTitleCapability {
  readonly provider: StudioProvider;
  readonly status: string;
  readonly models: ReadonlyArray<string>;
  readonly modelInfos?: ReadonlyArray<{ readonly id: string; readonly label: string }>;
}

export interface StudioTitleModelChoice {
  readonly provider: StudioProvider;
  readonly model: string;
  readonly label: string;
}

const maxPhaseOneTitleLength = 72;
const maxGeneratedTitleLength = 60;

const fillerPrefixes: ReadonlyArray<RegExp> = [
  /^(?:hey|hi|hello|yo|ok(?:ay)?|so)\b[\s,!.:-]*/i,
  /^(?:can|could|would|will) you(?: please| kindly)?(?: help me(?: to)?)?\s+/i,
  /^(?:please|pls|kindly)\s+/i,
  /^i(?:'d| would) like (?:you )?to\s+/i,
  /^i (?:want|need) (?:you )?to\s+/i,
  /^help me(?: to)?\s+/i,
  /^let'?s\s+/i,
];

const stripFiller = (text: string): string => {
  let current = text;
  for (let pass = 0; pass < 4; pass += 1) {
    const before = current;
    for (const prefix of fillerPrefixes) {
      current = current.replace(prefix, "");
    }
    if (current === before) {
      break;
    }
  }
  return current;
};

const capitalizeFirst = (text: string): string => {
  const first = text.codePointAt(0);
  if (first === undefined) {
    return text;
  }
  const char = String.fromCodePoint(first);
  return `${char.toLocaleUpperCase()}${text.slice(char.length)}`;
};

const clampTitle = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;

/**
 * Phase 1: the first non-empty line of `prompt`, without conversational
 * filler ("Can you please help me", "Hey,", "I want you to"), trailing
 * punctuation, or a lowercase first letter. Falls back to the trimmed line
 * when stripping would leave nothing.
 */
export const deriveStudioChatTitle = (prompt: string): string => {
  const firstLine = prompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstLine === undefined) {
    return studioUntitledChatTitle;
  }
  const stripped = stripFiller(firstLine)
    .replace(/[\s?!.,;:…]+$/u, "")
    .trim();
  const chosen = stripped.length > 0 ? capitalizeFirst(stripped) : firstLine;
  return clampTitle(chosen, maxPhaseOneTitleLength);
};

/**
 * Phase 2's reply, cleaned: the first line, without quotes, Markdown,
 * a "Title:" label, or end punctuation, clamped to a short title. `null`
 * when nothing usable is left.
 */
export const sanitizeGeneratedTitle = (raw: string): string | null => {
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstLine === undefined) {
    return null;
  }
  const cleaned = firstLine
    .replace(/^#+\s*/, "")
    .replace(/^(?:title)\s*:\s*/i, "")
    .replace(/[*_`~]/g, "")
    .replace(/^["'“”‘’«»\s]+|["'“”‘’«»\s]+$/gu, "")
    .replace(/[\s.!?,;:…]+$/u, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length === 0) {
    return null;
  }
  return clampTitle(capitalizeFirst(cleaned), maxGeneratedTitleLength);
};

const maxPromptPartLength = 1_200;

/** The single-shot request a title model answers; both parts are bounded. */
export const studioTitlePrompt = (firstMessage: string, firstReply: string): string =>
  [
    "Write a short title for this conversation.",
    "Answer with the title only: 3 to 6 plain words, no quotes, no punctuation at the end.",
    "",
    "First message:",
    clampTitle(firstMessage.trim(), maxPromptPartLength),
    "",
    "First reply:",
    clampTitle(firstReply.trim(), maxPromptPartLength),
  ].join("\n");

const humanizeModelId = (provider: StudioProvider, model: string): string => {
  if (model === "default") {
    if (provider === "opencode") return "OpenCode default";
    if (provider === "pi") return "Pi default";
  }
  const slashIdx = model.indexOf("/");
  const baseModel =
    (provider === "opencode" || provider === "pi") && slashIdx > 0 && slashIdx < model.length - 1
      ? model.slice(slashIdx + 1)
      : model;
  const words = baseModel
    .replace(/(\d)[-_](?=\d)/g, "$1.")
    .replace(/[-_]+/g, " ")
    .replace(/\b(\d{8})\b/g, "")
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 0)
    .map((word) => (/^\d/.test(word) ? word : capitalizeFirst(word)));
  const label = words.join(" ");
  if (provider === "claude-code" && !/^claude\b/i.test(label)) {
    return `Claude ${label}`;
  }
  return label.length > 0 ? label : model;
};

/** The name people read for `model`: its advertised label, or a readable id. */
export const studioTitleModelLabel = (
  capability: StudioTitleCapability | undefined,
  provider: StudioProvider,
  model: string,
): string => {
  const info = capability?.modelInfos?.find((entry) => entry.id === model);
  if (info !== undefined && info.label.trim().length > 0) {
    const label = info.label.trim();
    return provider === "claude-code" && !/^claude\b/i.test(label) ? `Claude ${label}` : label;
  }
  return humanizeModelId(provider, model);
};

/** Every model a ready, title-capable harness offers, in the order it lists them. */
export const studioTitleModelChoices = (
  capabilities: ReadonlyArray<StudioTitleCapability>,
): ReadonlyArray<StudioTitleModelChoice> => {
  const choices: Array<StudioTitleModelChoice> = [];
  for (const provider of studioTitleProviders) {
    const capability = capabilities.find(
      (entry) => entry.provider === provider && entry.status === "ready",
    );
    if (capability === undefined) {
      continue;
    }
    const ids =
      capability.models.length > 0
        ? capability.models
        : (capability.modelInfos ?? []).map((info) => info.id);
    for (const model of ids) {
      if (!choices.some((choice) => choice.provider === provider && choice.model === model)) {
        choices.push({
          provider,
          model,
          label: studioTitleModelLabel(capability, provider, model),
        });
      }
    }
  }
  return choices;
};

const lightnessRank = (choice: StudioTitleModelChoice): number => {
  const text = `${choice.model} ${choice.label}`.toLowerCase();
  if (text.includes("haiku")) return 0;
  if (text.includes("nano")) return 1;
  if (text.includes("mini")) return 2;
  if (text.includes("lite")) return 3;
  if (text.includes("flash")) return 4;
  if (text.includes("sonnet")) return 10;
  if (/opus|\bmax\b|\bpro\b/.test(text)) return 30;
  return 20;
};

/** The lightest of `choices` (Haiku, then nano/mini/lite/flash models, then the first listed). */
export const lightestStudioTitleModel = (
  choices: ReadonlyArray<StudioTitleModelChoice>,
): StudioTitleModelChoice | null => {
  let best: StudioTitleModelChoice | null = null;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const choice of choices) {
    const rank = lightnessRank(choice);
    if (rank < bestRank) {
      best = choice;
      bestRank = rank;
    }
  }
  return best;
};

/**
 * The model `setting` names across every ready harness, or `null` when titles stay as the
 * first message made them: `off`, or no ready title-capable harness. A
 * chosen model whose harness is not ready falls back to `auto`'s pick.
 */
export const resolveStudioTitleModel = (
  setting: StudioTitleModelSetting,
  capabilities: ReadonlyArray<StudioTitleCapability>,
): StudioTitleModelChoice | null => {
  if (setting === "off") {
    return null;
  }
  const choices = studioTitleModelChoices(capabilities);
  if (setting !== "auto") {
    const exact = choices.find(
      (choice) => choice.provider === setting.provider && choice.model === setting.model,
    );
    if (exact !== undefined) {
      return exact;
    }
    const capability = capabilities.find(
      (entry) => entry.provider === setting.provider && entry.status === "ready",
    );
    if (capability !== undefined && studioTitleProviders.includes(setting.provider)) {
      // A model the list no longer shows (renamed or hidden) is still worth one try.
      return {
        provider: setting.provider,
        model: setting.model,
        label: studioTitleModelLabel(capability, setting.provider, setting.model),
      };
    }
  }
  return lightestStudioTitleModel(choices);
};

/**
 * The model that titles one chat, only ever from the provider that ran it, so
 * Zeke itself never sends a chat's words to another. `null` keeps the title the first message made.
 */
export const resolveStudioChatTitleModel = (
  setting: StudioTitleModelSetting,
  chatProvider: StudioProvider,
  capabilities: ReadonlyArray<StudioTitleCapability>,
): StudioTitleModelChoice | null =>
  resolveStudioTitleModel(
    setting,
    capabilities.filter((entry) => entry.provider === chatProvider),
  );

/** Whether two title settings say the same thing. */
export const sameStudioTitleModelSetting = (
  a: StudioTitleModelSetting,
  b: StudioTitleModelSetting,
): boolean =>
  typeof a === "string" || typeof b === "string"
    ? a === b
    : a.provider === b.provider && a.model === b.model;
