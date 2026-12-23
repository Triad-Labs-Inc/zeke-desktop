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
 * folder; `folder` and `main` work directly in an attached folder or Git
 * checkout; `worktree` works in an isolated Git worktree of an attached repo.
 */
export const studioExecutionModes = ["project_only", "folder", "main", "worktree"] as const;
export type StudioExecutionMode = (typeof studioExecutionModes)[number];

export const isStudioExecutionMode = (value: unknown): value is StudioExecutionMode =>
  typeof value === "string" && (studioExecutionModes as ReadonlyArray<string>).includes(value);

/** Where new threads bound to an attached codebase start. */
export const studioCodebaseDefaultModes = ["worktree", "main", "folder"] as const;
export type StudioCodebaseDefaultMode = (typeof studioCodebaseDefaultModes)[number];

export const isStudioCodebaseDefaultMode = (value: unknown): value is StudioCodebaseDefaultMode =>
  typeof value === "string" &&
  (studioCodebaseDefaultModes as ReadonlyArray<string>).includes(value);

/** How a codebase entered Studio: attached by the person, or cloned/created by an agent. */
export const studioCodebaseOrigins = ["attached", "cloned", "created"] as const;
export type StudioCodebaseOrigin = (typeof studioCodebaseOrigins)[number];

export const isStudioCodebaseOrigin = (value: unknown): value is StudioCodebaseOrigin =>
  value === "attached" || value === "cloned" || value === "created";

export const isManagedStudioCodebaseOrigin = (
  origin: StudioCodebaseOrigin | undefined,
): origin is "cloned" | "created" => origin === "cloned" || origin === "created";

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
