/**
 * Pure, Effect-free Studio domain constants, state machines, and canonical
 * hashing helpers. Lowercase filename so the desktop renderer and mobile app
 * can import it without pulling Effect into their bundles.
 */

export const studioProviders = ["claude-code", "codex", "antigravity", "opencode", "pi"] as const;
export type StudioProvider = (typeof studioProviders)[number];

/** Harnesses for one vendor's account, shown as primary onboarding cards. */
export const studioPrimaryConsumerProviders = ["claude-code", "codex", "antigravity"] as const;

/**
 * Open-source harnesses that bring no account of their own: people add their own
 * API keys or local models. Tucked under onboarding's developer disclosure.
 */
export const studioDeveloperCliProviders = ["opencode", "pi"] as const;

export const isStudioByokProvider = (provider: StudioProvider): boolean =>
  studioDeveloperCliProviders.some((entry) => entry === provider);

/**
 * The harness instance a provider resolves to when its capability names no
 * other. Main, the runner, and the renderer must agree on it so a chat's saved
 * provider session stays compatible with the next run's target.
 */
export const defaultProviderInstanceId = (provider: StudioProvider): string =>
  `${provider}:default`;

/** Caps on harness-declared per-model options (`RunnerModelOptionDescriptor`). */
export const runnerModelOptionLimits = {
  maxOptionsPerModel: 8,
  maxValuesPerOption: 16,
  maxIdLength: 64,
  maxLabelLength: 80,
} as const;

export interface StudioModelOptionValue {
  readonly id: string;
  readonly label: string;
}

/** Effect-free structural mirror of `RunnerModelOptionDescriptor`. */
export interface StudioModelOptionDescriptor {
  readonly id: string;
  readonly label: string;
  readonly values: ReadonlyArray<StudioModelOptionValue>;
  readonly default: string | null;
}

/** Primary thinking/reasoning option IDs emitted by Studio harnesses (plus legacy fallback). */
export const studioPrimaryThinkingOptionIds = [
  "reasoning_effort",
  "effort",
  "thought_level",
  "variant",
  "thinking_level",
  "reasoningEffort",
] as const;

/** Conditional fast-mode / speed option IDs emitted only for eligible models. */
export const studioFastModeOptionIds = ["service_tier", "fast_mode"] as const;

export interface ClassifiedStudioModelOptions {
  readonly thinking: StudioModelOptionDescriptor | null;
  readonly fastMode: StudioModelOptionDescriptor | null;
  readonly secondary: ReadonlyArray<StudioModelOptionDescriptor>;
}

const safeModelOptionTokenPattern = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const forbiddenOptionObjectKeys: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

/** Validates an option ID or option value ID against Studio's wire bounds and safe token charset. */
export const isSafeModelOptionToken = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length >= 1 &&
  value.length <= runnerModelOptionLimits.maxIdLength &&
  !forbiddenOptionObjectKeys.has(value) &&
  safeModelOptionTokenPattern.test(value);

/**
 * Sanitizes a caller-supplied `RunTarget.options.extra` map into bounded,
 * safe `optionId -> valueId` string pairs. Returns `undefined` when empty.
 */
export const sanitizeRunTargetExtraOptions = (
  extra: unknown,
): Readonly<Record<string, string>> | undefined => {
  if (typeof extra !== "object" || extra === null || Array.isArray(extra)) {
    return undefined;
  }
  const out: Record<string, string> = {};
  let count = 0;
  for (const [key, value] of Object.entries(extra)) {
    if (count >= runnerModelOptionLimits.maxOptionsPerModel) {
      break;
    }
    if (!isSafeModelOptionToken(key) || !isSafeModelOptionToken(value)) {
      continue;
    }
    out[key] = value;
    count += 1;
  }
  return count > 0 ? out : undefined;
};

const knownOptionValueLabels: Readonly<Record<string, string>> = {
  off: "Off",
  none: "None",
  minimal: "Minimal",
  low: "Low",
  med: "Medium",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  extra_high: "Extra High",
  "extra-high": "Extra High",
  extrahigh: "Extra High",
  extra: "Extra",
  max: "Max",
  ultra: "Ultra",
  ultrathink: "Ultrathink",
  persistent: "Persistent",
  standard: "Standard",
  default: "Default",
  fast: "Fast",
  priority: "Fast",
  flex: "Flex",
  auto: "Auto",
};

/** Formats a raw wire option value ID (`xhigh`, `ultra`, `persistent`, etc.) for human display. */
export const formatStudioModelOptionValueLabel = (rawId: string): string => {
  const trimmed = rawId.trim();
  const known = knownOptionValueLabels[trimmed.toLowerCase()];
  if (known !== undefined) {
    return known;
  }
  const formatted = trimmed
    .split(/[_-]+/)
    .filter((part) => part.length > 0)
    .map((part) => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
    .join(" ")
    .slice(0, runnerModelOptionLimits.maxLabelLength)
    .trim();
  return formatted.length > 0
    ? formatted
    : trimmed.slice(0, runnerModelOptionLimits.maxLabelLength);
};

const primaryThinkingOptionIdSet: ReadonlySet<string> = new Set(studioPrimaryThinkingOptionIds);
const fastModeOptionIdSet: ReadonlySet<string> = new Set(studioFastModeOptionIds);

/**
 * Classifies a model's option descriptors into primary thinking/reasoning,
 * conditional fast-mode/speed, and any secondary harness options.
 */
export const classifyStudioModelOptions = (
  options: ReadonlyArray<StudioModelOptionDescriptor> | undefined,
): ClassifiedStudioModelOptions => {
  if (options === undefined || options.length === 0) {
    return { thinking: null, fastMode: null, secondary: [] };
  }
  let thinking: StudioModelOptionDescriptor | null = null;
  let fastMode: StudioModelOptionDescriptor | null = null;
  const secondary: Array<StudioModelOptionDescriptor> = [];
  for (const option of options) {
    if (thinking === null && primaryThinkingOptionIdSet.has(option.id)) {
      thinking = option;
    } else if (fastMode === null && fastModeOptionIdSet.has(option.id)) {
      fastMode = option;
    } else {
      secondary.push(option);
    }
  }
  return { thinking, fastMode, secondary };
};

/**
 * Codex's open-ended mode, which keeps a turn open and sleeps between checks.
 * Not offered until Studio can show and steer such a turn (issue #585).
 */
export const codexPersistentEffort = "persistent";

/**
 * Wire effort aliases that project onto legacy `StudioReasoningEffort: "max"`
 * (shared in both discovery and turn-execution resolution so legacy `max`
 * never emits an unadvertised wire string).
 */
export const studioMaxEffortWireAliases: ReadonlyArray<string> = [
  "xhigh",
  "extra_high",
  "extra-high",
  "extrahigh",
  "extra",
  "ultra",
  "ultrathink",
  "persistent",
];

const maxEffortOptionAliases: ReadonlySet<string> = new Set(["max", ...studioMaxEffortWireAliases]);

/** Projects a native thinking option value back onto Studio's legacy 4-level effort scale. */
export const studioReasoningEffortFromOptionValue = (
  valueId: string,
): StudioReasoningEffort | undefined => {
  const lower = valueId.trim().toLowerCase();
  if (isStudioReasoningEffort(lower)) {
    return lower;
  }
  if (maxEffortOptionAliases.has(lower)) {
    return "max";
  }
  return undefined;
};

const effortRankOfOptionValue = (valueId: string): number | null => {
  const lower = valueId.trim().toLowerCase();
  switch (lower) {
    case "off":
    case "none":
      return 0;
    case "minimal":
      return 1;
    case "low":
      return 2;
    case "med":
    case "medium":
      return 3;
    case "high":
      return 4;
    case "xhigh":
    case "extra_high":
    case "extra-high":
    case "extrahigh":
    case "extra":
      return 5;
    case "max":
      return 6;
    case "ultra":
    case "ultrathink":
      return 7;
    case "persistent":
      return 8;
    default:
      return null;
  }
};

const maxLegacyAliasesOrdered: ReadonlyArray<string> = ["max", ...studioMaxEffortWireAliases];

/**
 * Resolves a legacy 4-level `StudioReasoningEffort` against a native thinking
 * option descriptor, matching exact IDs, then `max` aliases, then clamping down.
 */
export const findOptionValueForLegacyEffort = (
  option: StudioModelOptionDescriptor,
  effort: StudioReasoningEffort,
): string | undefined => {
  if (option.values.length === 0) {
    return undefined;
  }
  const byLower = new Map(option.values.map((v) => [v.id.toLowerCase(), v.id] as const));
  const exact = byLower.get(effort);
  if (exact !== undefined) {
    return exact;
  }
  if (effort === "max") {
    for (const alias of maxLegacyAliasesOrdered) {
      const matched = byLower.get(alias);
      if (matched !== undefined) {
        return matched;
      }
    }
  }
  const targetRank = effortRankOfOptionValue(effort);
  if (targetRank === null) {
    return undefined;
  }
  let bestLower: { readonly id: string; readonly rank: number } | null = null;
  let lowest: { readonly id: string; readonly rank: number } | null = null;
  for (const val of option.values) {
    const rank = effortRankOfOptionValue(val.id);
    if (rank === null) {
      continue;
    }
    if (rank <= targetRank && (bestLower === null || rank > bestLower.rank)) {
      bestLower = { id: val.id, rank };
    }
    if (lowest === null || rank < lowest.rank) {
      lowest = { id: val.id, rank };
    }
  }
  return bestLower?.id ?? lowest?.id;
};

export const studioPermissionModes = ["supervised", "allow_edits", "auto", "full_access"] as const;
export type StudioPermissionMode = (typeof studioPermissionModes)[number];

/** Numeric strictness rank for Studio permission modes (higher = wider access). */
export const permissionModeRank: Readonly<Record<StudioPermissionMode, number>> = {
  supervised: 0,
  allow_edits: 1,
  auto: 2,
  full_access: 3,
};

export const isStudioPermissionMode = (value: unknown): value is StudioPermissionMode =>
  value === "supervised" || value === "allow_edits" || value === "auto" || value === "full_access";

/**
 * Permission modes each harness can enforce honestly. `auto` needs an OS sandbox
 * that confines commands to the chat's folder: Codex has one (its own `on-request`
 * + `workspace-write` preset). Claude Code's SDK `auto` classifier would approve
 * file edits without Studio's protected-folder check, and `agy acp` has no
 * filesystem sandbox at all, so both stay without it.
 */
export const studioProviderPermissionModes: Readonly<
  Record<StudioProvider, ReadonlyArray<StudioPermissionMode>>
> = {
  "claude-code": ["supervised", "allow_edits", "full_access"],
  codex: ["supervised", "allow_edits", "auto", "full_access"],
  antigravity: ["supervised", "allow_edits", "full_access"],
  opencode: ["supervised", "allow_edits", "full_access"],
  pi: ["supervised", "allow_edits", "full_access"],
};

/**
 * Narrows `requested` to a mode the harness supports. An omitted or empty
 * `supported` list means "no restriction declared" and keeps `requested`.
 * Otherwise an unsupported mode falls to the widest supported mode that is
 * still narrower than `requested`, then to the narrowest supported mode. It
 * never widens unless `supported` offers nothing at or below `requested`.
 */
export const clampPermissionModeToSupported = (
  requested: StudioPermissionMode,
  supported?: ReadonlyArray<StudioPermissionMode>,
): StudioPermissionMode => {
  if (supported === undefined || supported.length === 0 || supported.includes(requested)) {
    return requested;
  }
  const requestedRank = permissionModeRank[requested];
  let below: StudioPermissionMode | null = null;
  let lowest: StudioPermissionMode | null = null;
  for (const mode of supported) {
    const rank = permissionModeRank[mode];
    if (rank <= requestedRank && (below === null || rank > permissionModeRank[below])) {
      below = mode;
    }
    if (lowest === null || rank < permissionModeRank[lowest]) {
      lowest = mode;
    }
  }
  return below ?? lowest ?? "supervised";
};

/**
 * Returns the narrower (or equal) permission mode so cross-provider handoffs
 * and resume fallbacks can never widen permissions beyond a prior run's ceiling.
 */
export const capPermissionMode = (
  requested: StudioPermissionMode,
  ceiling: StudioPermissionMode,
): StudioPermissionMode =>
  permissionModeRank[requested] <= permissionModeRank[ceiling] ? requested : ceiling;

export const doesPermissionWiden = (
  previous: StudioPermissionMode,
  next: StudioPermissionMode,
): boolean => permissionModeRank[next] > permissionModeRank[previous];

export const studioHandoffReceiptKinds = ["cross_provider_handoff", "resume_fallback"] as const;
export type StudioHandoffReceiptKind = (typeof studioHandoffReceiptKinds)[number];

export const studioReasoningEfforts = ["low", "medium", "high", "max"] as const;
export type StudioReasoningEffort = (typeof studioReasoningEfforts)[number];

export const isStudioReasoningEffort = (value: unknown): value is StudioReasoningEffort =>
  value === "low" || value === "medium" || value === "high" || value === "max";

export const studioRunOrigins = ["studio", "delegation", "channel"] as const;
export type StudioRunOrigin = (typeof studioRunOrigins)[number];

export const studioNonTerminalRunStatuses = [
  "queued",
  "starting",
  "running",
  "waiting_approval",
  "cancelling",
] as const;
export type StudioNonTerminalRunStatus = (typeof studioNonTerminalRunStatuses)[number];

export const studioTerminalRunStatuses = [
  "completed",
  "failed",
  "cancelled",
  "interrupted",
] as const;
export type StudioTerminalRunStatus = (typeof studioTerminalRunStatuses)[number];

export const studioRunStatuses = [
  ...studioNonTerminalRunStatuses,
  ...studioTerminalRunStatuses,
] as const;
export type StudioRunStatus = (typeof studioRunStatuses)[number];

export const studioApprovalKinds = [
  "command",
  "file_write",
  "file_delete",
  "network",
  "tool",
  "other",
] as const;
export type StudioApprovalKind = (typeof studioApprovalKinds)[number];

export const studioNonTerminalApprovalStatuses = ["pending", "decided"] as const;
export type StudioNonTerminalApprovalStatus = (typeof studioNonTerminalApprovalStatuses)[number];

export const studioTerminalApprovalStatuses = [
  "settled",
  "orphaned",
  "cancelled",
  "expired",
] as const;
export type StudioTerminalApprovalStatus = (typeof studioTerminalApprovalStatuses)[number];

export const studioApprovalStatuses = [
  ...studioNonTerminalApprovalStatuses,
  ...studioTerminalApprovalStatuses,
] as const;
export type StudioApprovalStatus = (typeof studioApprovalStatuses)[number];

export const studioApprovalDecisions = ["approved", "denied"] as const;
export type StudioApprovalDecision = (typeof studioApprovalDecisions)[number];

export const studioProviderSessionStatuses = ["idle", "warm", "busy", "retired"] as const;
export type StudioProviderSessionStatus = (typeof studioProviderSessionStatuses)[number];

export const studioProviderHealthStatuses = [
  "not_installed",
  "unsupported_version",
  "disconnected",
  "signed_out",
  "ready",
] as const;
export type StudioProviderHealthStatus = (typeof studioProviderHealthStatuses)[number];

export const studioMessageRoles = ["user", "assistant", "system"] as const;
export type StudioMessageRole = (typeof studioMessageRoles)[number];

export const studioActivityKinds = [
  "thinking",
  "tool",
  "command",
  "file",
  "search",
  "web",
  "note",
] as const;
export type StudioActivityKind = (typeof studioActivityKinds)[number];

export const studioActivityStatuses = ["running", "completed", "failed"] as const;
export type StudioActivityStatus = (typeof studioActivityStatuses)[number];

export const studioPlanStepStatuses = ["pending", "in_progress", "completed", "failed"] as const;
export type StudioPlanStepStatus = (typeof studioPlanStepStatuses)[number];

export const studioChatStatuses = ["active", "archived"] as const;
export type StudioChatStatus = (typeof studioChatStatuses)[number];

/** Who started a thread: the person, or an agent working in another thread. */
export const studioChatCreators = ["user", "agent"] as const;
export type StudioChatCreator = (typeof studioChatCreators)[number];

/** Whether a thread may change files, or only read them (a reviewer). */
export const studioChatAccessModes = ["write", "read_only"] as const;
export type StudioChatAccess = (typeof studioChatAccessModes)[number];

/** Where a thread sits among the others, and what it may do there. */
export interface StudioChatPlace {
  /** The thread it works for; `null` for a top-level thread. */
  readonly parentChatId: string | null;
  /** The top-level thread above it; `null` when it is that thread itself. */
  readonly rootChatId: string | null;
  readonly createdBy: StudioChatCreator;
  /** The run that started it. */
  readonly spawnedByRunId: string | null;
  readonly access: StudioChatAccess;
  /** The thread whose worktree a reviewer reads. */
  readonly readsChatId: string | null;
}

/** The place of a thread the person started themselves, and of every one saved before threads nested. */
export const topLevelStudioChatPlace: StudioChatPlace = {
  parentChatId: null,
  rootChatId: null,
  createdBy: "user",
  spawnedByRunId: null,
  access: "write",
  readsChatId: null,
};

/** The top-level thread of the tree `chat` is in: itself when nothing is above it. */
export const studioChatRootId = (chat: {
  readonly chatId: string;
  readonly rootChatId: string | null;
}): string => chat.rootChatId ?? chat.chatId;

/** What one thread sends another. */
export const studioThreadMessageKinds = [
  "brief",
  "report",
  "message",
  "question",
  "answer",
] as const;
export type StudioThreadMessageKind = (typeof studioThreadMessageKinds)[number];

/**
 * Whether the person wrote it. A missing sender alone does not say so: an
 * agent's message loses it when its thread is deleted, but keeps its label,
 * and only the person's is saved without one.
 */
export const isThreadMessageFromPerson = (message: {
  readonly fromChatId: string | null;
  readonly fromLabel: string;
}): boolean => message.fromChatId === null && message.fromLabel === "";

/** `delivered` once a run took the message, or once a question was answered. */
export const studioThreadMessageStates = ["pending", "delivered", "cancelled"] as const;
export type StudioThreadMessageState = (typeof studioThreadMessageStates)[number];

/** Why a message between threads is not on its way as usual. */
export const studioThreadMessageStateReasons = [
  /** `pending`: the threads went back and forth, and the person is asked whether to go on. */
  "paused",
  /** `cancelled`: the person said they should not go on. */
  "talk_stopped",
  /** `pending`: a report its reader was stopped before it read. It wakes nobody; the thread's next run reads it. */
  "reader_stopped",
  /** `cancelled`: the thread it was for came to have more access than its sender had. */
  "more_access",
  /** `cancelled`: the thread it was for was settled while the person was asked whether to go on. */
  "thread_settled",
  /** The thread it was for was deleted; `delivered` when it had read it before that. */
  "thread_deleted",
] as const;
export type StudioThreadMessageStateReason = (typeof studioThreadMessageStateReasons)[number];

/**
 * The `errorCode` of a run the person, or the thread above, stopped on purpose.
 * Other cancelled runs (a settled thread, a disconnected tool) have their own.
 */
export const studioUserStopErrorCode = "user_stop";

/**
 * The `errorCode` of a run an agent started that its account's usage or rate
 * limit cut off. Studio goes on with it by itself once the limit is over.
 */
export const studioProviderLimitErrorCode = "provider_limit";

/**
 * The provider behind a run, for the agents that can use several: their models
 * are named `provider/model`. `null` for the others, and when the name does not say.
 */
export const studioUpstreamOf = (target: {
  readonly provider: StudioProvider;
  readonly model: string;
}): string | null => {
  if (target.provider !== "opencode" && target.provider !== "pi") {
    return null;
  }
  const slash = target.model.indexOf("/");
  return slash > 0 ? target.model.slice(0, slash).trim().toLowerCase() || null : null;
};

/** The longest message one thread may send another; a longer report is shortened. */
export const studioThreadMessageBodyMaxLength = 50_000;
/**
 * The longest brief an agent may start a thread with. A run is given at most 16,000
 * characters of any one message, and a brief cut short would be a task cut short.
 */
export const studioThreadBriefMaxLength = 15_000;
/** The most a message's payload may take, as JSON text. */
export const studioThreadMessagePayloadMaxLength = 256 * 1024;

const shortenedReportNote = (left: number): string =>
  `\n\n[Shortened by Zeke: ${left} more characters were left out.]`;

/** A report within `studioThreadMessageBodyMaxLength`, saying so when some of it was left out. */
export const shortenStudioThreadReport = (body: string): string => {
  if (body.length <= studioThreadMessageBodyMaxLength) {
    return body;
  }
  const room = studioThreadMessageBodyMaxLength - shortenedReportNote(body.length).length;
  // `toWellFormed` would leave a replacement mark, so half a character goes instead.
  const kept = body.slice(0, room).replace(/[\uD800-\uDBFF]$/, "");
  return `${kept}${shortenedReportNote(body.length - kept.length)}`;
};

/**
 * How one thread is doing, in the words agents get (`zeke_list_threads`). A
 * thread that finished its own part is `waiting_for_threads` until everything
 * inside it is finished too.
 */
export const studioThreadStatuses = [
  /** An agent is at work, or about to be. */
  "working",
  /** An approval, or a question for the person. */
  "waiting_for_person",
  /** A question for the thread above it. */
  "waiting_for_parent",
  "waiting_for_threads",
  /** Its AI account is out of usage; it goes on by itself once that is over. */
  "waiting_for_usage_limit",
  "done",
  /** The app or its agent went away part-way; the person has to go on with it. */
  "interrupted",
  "failed",
  /** Someone stopped it. */
  "stopped",
  "not_started",
  /** The person put it away. */
  "settled",
] as const;
export type StudioThreadStatus = (typeof studioThreadStatuses)[number];

/** One thread's own state beside how the threads inside it are doing. */
export interface StudioThreadSituation {
  readonly status: StudioThreadStatus;
  readonly inside: StudioThreadCounts;
}

/**
 * How the threads inside one thread are doing, at every depth, without the
 * thread itself or any settled ones. Each thread is in at most one of
 * `running` to `finished`: one that has no run yet, or finished its own part
 * while others inside it are still open, is only in `total`.
 */
export interface StudioThreadCounts {
  readonly total: number;
  /**
   * `running`, `queued`, `waiting` and `interrupted` together. A thread whose
   * own last run completed is done when this is 0.
   */
  readonly open: number;
  /** An agent is at work. */
  readonly running: number;
  /** A run waits for its turn, or a message waits to wake the thread. */
  readonly queued: number;
  /** It asked for an approval, or asked its parent or the person something still unanswered. */
  readonly waiting: number;
  /** Its last run was interrupted, and waits for the person to go on. */
  readonly interrupted: number;
  /** Its last run failed or was cancelled. Its parent was told, so it is not open. */
  readonly stopped: number;
  /** Its last run completed, and nothing inside it is open. */
  readonly finished: number;
}

/**
 * Where a chat's title came from: `auto` from the first message, `generated`
 * by a model after the first reply, `user` when the person renamed it. A
 * `user` title is never replaced by either of the others.
 */
export const studioTitleSources = ["auto", "generated", "user"] as const;
export type StudioTitleSource = (typeof studioTitleSources)[number];

export const isStudioTitleSource = (value: unknown): value is StudioTitleSource =>
  value === "auto" || value === "generated" || value === "user";

/**
 * Where a thread's agent works. `project_only` keeps it in Studio's own managed
 * folder; `folder` works directly in an attached plain folder; `worktree` works
 * in an isolated Git worktree of an attached repo. `main` works directly in a
 * Git checkout: only threads from before worktrees were always used have it,
 * and no thread can be given it now.
 */
export const studioExecutionModes = ["project_only", "folder", "main", "worktree"] as const;
export type StudioExecutionMode = (typeof studioExecutionModes)[number];

export const isStudioExecutionMode = (value: unknown): value is StudioExecutionMode =>
  typeof value === "string" && (studioExecutionModes as ReadonlyArray<string>).includes(value);

/** Where new threads bound to an attached codebase start: a Git checkout's worktree, or the plain folder. */
export const studioCodebaseDefaultModes = ["worktree", "folder"] as const;
export type StudioCodebaseDefaultMode = (typeof studioCodebaseDefaultModes)[number];

/** Why a thread with its own worktree can't change its codebase or project. */
export const studioWorktreeBoundMessage =
  "This thread already has its own copy, so its folder can't change. Start a new thread to work somewhere else.";

/** Why a thread inside another can't move to a project by itself. */
export const studioThreadInsideStaysMessage =
  "This thread belongs to the one that started it, so it can't move by itself.";

/** How a codebase entered Studio: attached by the person, or cloned/created by an agent. */
export const studioCodebaseOrigins = ["attached", "cloned", "created"] as const;
export type StudioCodebaseOrigin = (typeof studioCodebaseOrigins)[number];

export const isStudioCodebaseOrigin = (value: unknown): value is StudioCodebaseOrigin =>
  value === "attached" || value === "cloned" || value === "created";

export const isManagedStudioCodebaseOrigin = (
  origin: StudioCodebaseOrigin | undefined,
): origin is "cloned" | "created" => origin === "cloned" || origin === "created";

/** A name both a folder and a GitHub repository can have, and that never reads as a flag. */
export const isNewStudioRepositoryName = (name: string): boolean =>
  /^[a-z0-9_][a-z0-9._-]{0,99}$/iu.test(name) && !/\.(?:git)?$/iu.test(name);

/** Longest worktree setup command a codebase may keep. */
export const studioCodebaseSetupCommandMaxLength = 1_000;

/** How many warm tints a project's monogram can take (`--avatar-1` to `--avatar-6`). */
export const studioProjectTintCount = 6;

export const studioLibraryFileOrigins = [
  "attachment",
  "generated",
  "imported",
  "native_document",
] as const;
export type StudioLibraryFileOrigin = (typeof studioLibraryFileOrigins)[number];

export const studioLibraryFileFilters = [
  "all",
  "pdf",
  "spreadsheet",
  "presentation",
  "whiteboard",
  "markdown",
  "image",
  "code",
  "other",
] as const;
export type StudioLibraryFileFilter = (typeof studioLibraryFileFilters)[number];

/**
 * Private Use Area delimiters wrapping matched FTS5 terms inside Studio search
 * snippets. Stripped from indexed content so literal brackets in Markdown,
 * JSON, or code never falsely highlight in search results.
 */
export const studioSnippetOpenSentinel = "\uE000";
export const studioSnippetCloseSentinel = "\uE001";

const terminalRunStatusSet: ReadonlySet<StudioRunStatus> = new Set(studioTerminalRunStatuses);

const allowedRunTransitions: Readonly<Record<StudioRunStatus, ReadonlySet<StudioRunStatus>>> = {
  queued: new Set(["starting", "running", "cancelling", "cancelled", "interrupted", "failed"]),
  starting: new Set([
    "running",
    "waiting_approval",
    "cancelling",
    "completed",
    "failed",
    "cancelled",
    "interrupted",
  ]),
  running: new Set([
    "waiting_approval",
    "cancelling",
    "completed",
    "failed",
    "cancelled",
    "interrupted",
  ]),
  waiting_approval: new Set(["running", "cancelling", "failed", "cancelled", "interrupted"]),
  cancelling: new Set(["cancelled", "completed", "failed", "interrupted"]),
  // Terminal run statuses are strictly immutable.
  completed: new Set(),
  failed: new Set(),
  cancelled: new Set(),
  interrupted: new Set(),
};

export const isTerminalRunStatus = (status: StudioRunStatus): status is StudioTerminalRunStatus =>
  terminalRunStatusSet.has(status);

export const canTransitionRunStatus = (from: StudioRunStatus, to: StudioRunStatus): boolean =>
  allowedRunTransitions[from].has(to);

export type RunTransitionResult =
  | { readonly ok: true; readonly status: StudioRunStatus }
  | {
      readonly ok: false;
      readonly reason: "terminal_immutable" | "invalid_transition";
      readonly from: StudioRunStatus;
      readonly to: StudioRunStatus;
    };

export const transitionRunStatus = (
  from: StudioRunStatus,
  to: StudioRunStatus,
): RunTransitionResult => {
  if (isTerminalRunStatus(from)) {
    return { ok: false, reason: "terminal_immutable", from, to };
  }
  if (!canTransitionRunStatus(from, to)) {
    return { ok: false, reason: "invalid_transition", from, to };
  }
  return { ok: true, status: to };
};

/**
 * Dual-lifetime approval state:
 * 1. Decision lifetime (`decision`, `decidedAt`, `decisionNote`) records the
 *    user's choice durably in Main SQLite and becomes immutable once written.
 * 2. Delivery/settlement lifetime (`status`, `settledAt`) tracks runner
 *    settlement. Orphaning or cancelling an unsettled approval preserves any
 *    recorded decision so the UI and audit history never lose what the user
 *    chose before a crash or restart.
 */
export interface ApprovalLifecycleState {
  readonly status: StudioApprovalStatus;
  readonly decision: StudioApprovalDecision | null;
  readonly decidedAt: string | null;
  readonly settledAt: string | null;
  readonly decisionNote: string | null;
}

export type ApprovalTransitionFailureReason =
  "terminal_immutable" | "already_decided" | "not_pending" | "not_decided";

export type ApprovalTransitionResult =
  | { readonly ok: true; readonly state: ApprovalLifecycleState }
  | {
      readonly ok: false;
      readonly reason: ApprovalTransitionFailureReason;
      readonly from: StudioApprovalStatus;
      readonly to: StudioApprovalStatus;
    };

const terminalApprovalStatusSet: ReadonlySet<StudioApprovalStatus> = new Set(
  studioTerminalApprovalStatuses,
);

const allowedApprovalTransitions: Readonly<
  Record<StudioApprovalStatus, ReadonlySet<StudioApprovalStatus>>
> = {
  pending: new Set(["decided", "orphaned", "cancelled", "expired"]),
  decided: new Set(["settled", "orphaned", "cancelled"]),
  // Terminal approval statuses are strictly immutable.
  settled: new Set(),
  orphaned: new Set(),
  cancelled: new Set(),
  expired: new Set(),
};

export const isTerminalApprovalStatus = (
  status: StudioApprovalStatus,
): status is StudioTerminalApprovalStatus => terminalApprovalStatusSet.has(status);

export const canTransitionApprovalStatus = (
  from: StudioApprovalStatus,
  to: StudioApprovalStatus,
): boolean => allowedApprovalTransitions[from].has(to);

const terminateUnsettledApprovalState = (
  current: ApprovalLifecycleState,
  to: "orphaned" | "cancelled",
  at: string,
): ApprovalTransitionResult => {
  if (!canTransitionApprovalStatus(current.status, to)) {
    return { ok: false, reason: "terminal_immutable", from: current.status, to };
  }
  return {
    ok: true,
    state: {
      // Preserves any already-recorded `decision`, `decidedAt`, and `decisionNote`.
      ...current,
      status: to,
      settledAt: current.settledAt ?? at,
    },
  };
};

export const decideApprovalState = (
  current: ApprovalLifecycleState,
  decision: StudioApprovalDecision,
  decidedAt: string,
  decisionNote?: string | null,
): ApprovalTransitionResult => {
  if (isTerminalApprovalStatus(current.status)) {
    return { ok: false, reason: "terminal_immutable", from: current.status, to: "decided" };
  }
  if (!canTransitionApprovalStatus(current.status, "decided") || current.decision !== null) {
    return { ok: false, reason: "already_decided", from: current.status, to: "decided" };
  }
  return {
    ok: true,
    state: {
      status: "decided",
      decision,
      decidedAt,
      settledAt: current.settledAt,
      decisionNote: decisionNote ?? null,
    },
  };
};

export const settleApprovalState = (
  current: ApprovalLifecycleState,
  settledAt: string,
): ApprovalTransitionResult => {
  if (isTerminalApprovalStatus(current.status)) {
    return { ok: false, reason: "terminal_immutable", from: current.status, to: "settled" };
  }
  if (!canTransitionApprovalStatus(current.status, "settled") || current.decision === null) {
    return { ok: false, reason: "not_decided", from: current.status, to: "settled" };
  }
  return {
    ok: true,
    state: {
      ...current,
      status: "settled",
      settledAt,
    },
  };
};

export const orphanApprovalState = (
  current: ApprovalLifecycleState,
  orphanedAt: string,
): ApprovalTransitionResult => terminateUnsettledApprovalState(current, "orphaned", orphanedAt);

export const cancelApprovalState = (
  current: ApprovalLifecycleState,
  cancelledAt: string,
): ApprovalTransitionResult => terminateUnsettledApprovalState(current, "cancelled", cancelledAt);

export const expireApprovalState = (
  current: ApprovalLifecycleState,
  expiredAt: string,
): ApprovalTransitionResult => {
  if (isTerminalApprovalStatus(current.status)) {
    return { ok: false, reason: "terminal_immutable", from: current.status, to: "expired" };
  }
  if (!canTransitionApprovalStatus(current.status, "expired") || current.decision !== null) {
    return { ok: false, reason: "not_pending", from: current.status, to: "expired" };
  }
  return {
    ok: true,
    state: {
      ...current,
      status: "expired",
      settledAt: expiredAt,
    },
  };
};

/**
 * Deterministic JSON serialization with lexicographically sorted object keys
 * for idempotency `request_hash` calculation. Omits `undefined` object values
 * just like `JSON.stringify` and normalizes sparse holes / `undefined` array
 * entries to `null`.
 */
const hasToJson = (value: object): value is { readonly toJSON: () => unknown } =>
  "toJSON" in value && typeof value.toJSON === "function";

export const canonicalJsonStringify = (value: unknown): string => {
  if (value !== null && typeof value === "object" && hasToJson(value)) {
    return canonicalJsonStringify(value.toJSON());
  }
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${Array.from(value, (entry) => (entry === undefined ? "null" : canonicalJsonStringify(entry))).join(",")}]`;
  }
  const entries = Object.entries(value)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJsonStringify(entryValue)}`).join(",")}}`;
};

const activityHeartbeatSuffixPattern = /^(.+)-heartbeat-\d+$/;

/** Lifecycle phase of the supervised local Studio runner utility process. */
export type RunnerSupervisorPhase =
  "idle" | "starting" | "ready" | "restarting" | "circuit_open" | "shutting_down" | "stopped";

export interface StudioScopeRef {
  readonly accountId: string;
  readonly workspaceId: string;
}

export const sameStudioScope = (a: StudioScopeRef | null, b: StudioScopeRef | null): boolean =>
  a === b ||
  (a !== null && b !== null && a.accountId === b.accountId && a.workspaceId === b.workspaceId);

export interface StudioActivityEntry {
  readonly id: string;
  readonly kind: StudioActivityKind;
  readonly title: string;
  readonly detail: string | null;
  readonly status: StudioActivityStatus;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly contentOffset?: number;
}

/**
 * Maps periodic CLI heartbeat activity IDs (e.g. `toolu_abc-heartbeat-0`) back
 * to their parent tool-call ID (`toolu_abc`) so long-running commands do not
 * multiply into dozens of fake steps.
 */
export const canonicalStudioActivityId = (id: string): string => {
  const match = activityHeartbeatSuffixPattern.exec(id);
  const parent = match?.[1]?.trim();
  return parent !== undefined && parent.length > 0 ? parent : id;
};

/**
 * Pure immutable activity upsert shared by Main (`studioProjection.ts`) and
 * Renderer (`studioPatches.ts`) so periodic CLI heartbeats coalesce identically
 * and real parent events always take precedence over heartbeats.
 */
export const upsertStudioActivity = <T extends StudioActivityEntry>(
  list: ReadonlyArray<T>,
  incoming: T,
  realParentIds?: Set<string>,
): ReadonlyArray<T> => {
  const canonicalId = canonicalStudioActivityId(incoming.id);
  const isHeartbeat = canonicalId !== incoming.id;
  const idx = list.findIndex((item) => item.id === canonicalId);
  const existing = idx === -1 ? undefined : list[idx];

  if (
    isHeartbeat &&
    existing !== undefined &&
    ((realParentIds?.has(canonicalId) ?? false) ||
      incoming.status === "running" ||
      existing.status !== "running")
  ) {
    return list;
  }

  if (!isHeartbeat) {
    realParentIds?.add(canonicalId);
  }

  if (existing === undefined) {
    const item = isHeartbeat ? ({ ...incoming, id: canonicalId } as T) : incoming;
    return [...list, item];
  }

  const mergedDetail =
    incoming.detail !== null && incoming.detail.trim().length > 0
      ? incoming.detail
      : existing.detail;
  const mergedFinishedAt =
    incoming.status === "running" ? null : (incoming.finishedAt ?? existing.finishedAt);
  const nextList = list.slice();
  nextList[idx] = {
    ...incoming,
    id: canonicalId,
    startedAt: existing.startedAt,
    detail: mergedDetail,
    finishedAt: mergedFinishedAt,
    // A step stays where it first appeared in the prose, however late it settles.
    ...(existing.contentOffset !== undefined ? { contentOffset: existing.contentOffset } : {}),
  };
  return nextList;
};
