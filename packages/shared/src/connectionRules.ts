import { canonicalJsonStringify, type StudioPermissionMode } from "./studioState.ts";

/**
 * Pure, Effect-free rules for Connections: the outside apps a person's Studio
 * agents may use. Main decides every call with them, and the window says the
 * same thing in words, so the two never disagree.
 */

export const connectionAccessRules = ["allow", "ask", "block"] as const;
export type ConnectionAccessRule = (typeof connectionAccessRules)[number];

/** What a tool does, classified from the MCP server's standard tool annotations. */
export const connectionToolGroups = ["read", "write", "delete"] as const;
export type ConnectionToolGroup = (typeof connectionToolGroups)[number];

/** Standard MCP tool annotations used to classify a tool. */
export interface ConnectionToolHints {
  readonly readOnlyHint?: boolean | undefined;
  readonly destructiveHint?: boolean | undefined;
}

/**
 * Classifies a tool from its MCP annotations using MCP spec safe defaults:
 * `readOnlyHint` defaults to `false`, and `destructiveHint` defaults to `true`
 * (meaningful only when `readOnlyHint` is not `true`). Unannotated tools therefore
 * land in `"delete"` and are never auto-classified as `"read"`.
 */
export const connectionToolGroupOf = (
  annotations: ConnectionToolHints | undefined,
): ConnectionToolGroup =>
  annotations?.readOnlyHint === true
    ? "read"
    : annotations?.destructiveHint === false
      ? "write"
      : "delete";

/** `new` and `changed` wait for the person to look at them, and are refused until then. */
export const connectionToolStates = ["known", "new", "changed"] as const;
export type ConnectionToolState = (typeof connectionToolStates)[number];

export const connectionStatuses = [
  "ready",
  "signed_out",
  "unreachable",
  /** A local command that is not trusted, or is not what was trusted any more. */
  "needs_trust",
] as const;
export type ConnectionStatus = (typeof connectionStatuses)[number];

export const connectionLimits = {
  /** More than this in one thread and none are offered: agents get slow and pick badly. */
  maxToolsPerThread: 500,
  maxToolsPerConnection: 500,
  maxConnections: 100,
  maxToolNameLength: 128,
  maxToolDescriptionLength: 16_384,
  maxToolSchemaBytes: 256 * 1024,
  maxArgumentsBytes: 1024 * 1024,
  maxResultBytes: 8 * 1024 * 1024,
  activityDays: 30,
} as const;

export interface ConnectionRules {
  readonly groups: Readonly<Record<ConnectionToolGroup, ConnectionAccessRule>>;
  /** By the app's own tool name; it goes before the group's rule. */
  readonly tools: Readonly<Record<string, ConnectionAccessRule>>;
  /**
   * Optional per-group tool overrides (for multi-project local tools whose same name appears in
   * different groups); goes before `tools` and `groups` for that group only.
   */
  readonly byGroup?: Readonly<
    Partial<Record<ConnectionToolGroup, Readonly<Record<string, ConnectionAccessRule>>>>
  >;
}

/** For an app in Zeke's directory. Nothing starts blocked by default. */
export const listedAppRules: ConnectionRules = {
  groups: { read: "allow", write: "ask", delete: "ask" },
  tools: {},
};

/** For an unlisted remote app or a local tool: every group asks until the person changes it. */
export const unlistedAppRules: ConnectionRules = {
  groups: { read: "ask", write: "ask", delete: "ask" },
  tools: {},
};

export const connectionRuleOf = (
  rules: ConnectionRules,
  tool: { readonly name: string; readonly group: ConnectionToolGroup },
): ConnectionAccessRule => {
  const scoped = rules.byGroup?.[tool.group];
  if (scoped !== undefined && Object.hasOwn(scoped, tool.name)) {
    return scoped[tool.name] ?? "block";
  }
  return Object.hasOwn(rules.tools, tool.name)
    ? (rules.tools[tool.name] ?? "block")
    : rules.groups[tool.group];
};

/** From the loosest to the strictest. */
const byStrictness = ["allow", "ask", "block"] as const;

/**
 * A group's new rule goes for all its tools, whatever was set for one before. When a tool spans
 * multiple known groups (e.g. a local server whose projects classify the same tool differently),
 * any name-wide override is split onto the other groups so editing `group` affects only `group`.
 * When a tool isn't offered right now or has an unloaded variant of unknown group, what was set
 * for it stays where it is stricter, and is never looser than what the person chose now.
 */
export const withGroupRule = (
  { groups, tools, byGroup = {} }: ConnectionRules,
  offered: ReadonlyArray<{ readonly name: string; readonly group: ConnectionToolGroup }>,
  { group, rule }: { readonly group: ConnectionToolGroup; readonly rule: ConnectionAccessRule },
  unknownVariantNames: ReadonlySet<string> = new Set(),
): ConnectionRules => {
  const groupsOf = new Map<string, Set<ConnectionToolGroup>>();
  for (const tool of offered) {
    const set = groupsOf.get(tool.name) ?? new Set<ConnectionToolGroup>();
    set.add(tool.group);
    groupsOf.set(tool.name, set);
  }
  const nextByGroup: Partial<Record<ConnectionToolGroup, Record<string, ConnectionAccessRule>>> =
    {};
  for (const otherGroup of connectionToolGroups) {
    if (otherGroup === group) continue;
    const existing = byGroup[otherGroup];
    if (existing !== undefined && Object.keys(existing).length > 0) {
      nextByGroup[otherGroup] = { ...existing };
    }
  }
  const nextTools: Record<string, ConnectionAccessRule> = {};
  for (const [name, own] of Object.entries(tools)) {
    const its = groupsOf.get(name);
    const isUnknown = unknownVariantNames.has(name);
    const otherGroups = its === undefined ? [] : Array.from(its).filter((other) => other !== group);
    if (its !== undefined && its.has(group) && otherGroups.length === 0 && !isUnknown) {
      continue;
    }
    if (otherGroups.length > 0 && !isUnknown) {
      if (its?.has(group)) {
        for (const otherGroup of otherGroups) {
          const map = (nextByGroup[otherGroup] ??= {});
          if (!Object.hasOwn(map, name)) map[name] = own;
        }
        continue;
      }
      nextTools[name] = own;
      continue;
    }
    if (isUnknown) {
      nextTools[name] = own;
      const isLooser = byStrictness.indexOf(own) < byStrictness.indexOf(rule);
      if ((its?.has(group) === true || isLooser) && own !== rule) {
        (nextByGroup[group] ??= {})[name] = rule;
      }
      continue;
    }
    const isLooser = byStrictness.indexOf(own) < byStrictness.indexOf(rule);
    const appliesHere = its === undefined || its.has(group);
    nextTools[name] = appliesHere && isLooser ? rule : own;
  }
  const cleanedByGroup = Object.fromEntries(
    Object.entries(nextByGroup).filter(
      ([, map]) => map !== undefined && Object.keys(map).length > 0,
    ),
  );
  return {
    groups: { ...groups, [group]: rule },
    tools: nextTools,
    ...(Object.keys(cleanedByGroup).length > 0 ? { byGroup: cleanedByGroup } : {}),
  };
};

export type ConnectionRefusalReason =
  "thread_only_reads" | "tool_needs_review" | "blocked_by_person";

export type ConnectionCallDecision =
  | { readonly kind: "run" }
  | {
      readonly kind: "ask";
      /** Full access would have gone ahead, had the person agreed that it covers apps. */
      readonly needsFullAccessConsent: boolean;
    }
  | { readonly kind: "refuse"; readonly reason: ConnectionRefusalReason };

export interface ConnectionCallFacts {
  readonly rule: ConnectionAccessRule;
  readonly group: ConnectionToolGroup;
  readonly toolState: ConnectionToolState;
  readonly permissionMode: StudioPermissionMode;
  /** The thread may change nothing, such as a review. */
  readonly isReadOnlyThread: boolean;
  /** "Still ask in Full access", for this connection. */
  readonly stillAsksInFullAccess: boolean;
  /** The person agreed, in this workspace, that Full access covers their apps. */
  readonly fullAccessMayUseApps: boolean;
  /** "Allow this for the thread", given for this very tool. */
  readonly isAllowedInThread: boolean;
}

/** Deleting is asked about each time, so one yes never covers the next. */
export const canAllowForThread = (group: ConnectionToolGroup): boolean => group !== "delete";

/** Block and an unreviewed tool win over everything, Full access included. */
export const decideConnectionCall = (facts: ConnectionCallFacts): ConnectionCallDecision => {
  if (facts.isReadOnlyThread) {
    return { kind: "refuse", reason: "thread_only_reads" };
  }
  if (facts.toolState !== "known") {
    return { kind: "refuse", reason: "tool_needs_review" };
  }
  if (facts.rule === "block") {
    return { kind: "refuse", reason: "blocked_by_person" };
  }
  if (facts.rule === "allow" || (facts.isAllowedInThread && canAllowForThread(facts.group))) {
    return { kind: "run" };
  }
  const isCoveredByFullAccess =
    facts.permissionMode === "full_access" && !facts.stillAsksInFullAccess;
  return isCoveredByFullAccess && facts.fullAccessMayUseApps
    ? { kind: "run" }
    : { kind: "ask", needsFullAccessConsent: isCoveredByFullAccess };
};

/**
 * Whether a call that got no answer may be sent again by itself. Only looking
 * something up can: anything else may already have happened.
 */
export const mayRetryConnectionCall = (group: ConnectionToolGroup): boolean => group === "read";

/** `null` is every project of the workspace, and threads without one. */
export const isConnectionInProject = (
  projectIds: ReadonlyArray<string> | null,
  projectId: string | null,
): boolean => projectIds === null || (projectId !== null && projectIds.includes(projectId));

/** Whether an app is on in a thread: the person's choice there, else "On in new threads". */
export const isConnectionOnInThread = (thread: {
  readonly choice: boolean | undefined;
  readonly isOnInNewThreads: boolean;
  /** Every thread above this one has it on. A thread another one started never has more. */
  readonly isOnInThreadsAbove: boolean;
}): boolean => thread.isOnInThreadsAbove && (thread.choice ?? thread.isOnInNewThreads);

/**
 * What a tool is, for telling a changed one: its name, what it says it does,
 * what it takes, and the group its annotations put it in. An app that rewords a
 * tool or flips its annotations can turn an agreed one into another.
 */
export const connectionToolIdentity = (tool: {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly group: ConnectionToolGroup;
}): string => canonicalJsonStringify([tool.name, tool.description, tool.inputSchema, tool.group]);
