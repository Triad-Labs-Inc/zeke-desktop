import { canonicalJsonStringify, type StudioPermissionMode } from "./studioState.ts";

/**
 * Pure, Effect-free rules for Connections: the outside apps a person's Studio
 * agents may use. Main decides every call with them, and the window says the
 * same thing in words, so the two never disagree.
 */

export const connectionAccessRules = ["allow", "ask", "block"] as const;
export type ConnectionAccessRule = (typeof connectionAccessRules)[number];

/** What a tool does, as Zeke sorts it. An app's own hints never decide this. */
export const connectionToolGroups = ["read", "write", "delete"] as const;
export type ConnectionToolGroup = (typeof connectionToolGroups)[number];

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
}

/** For an app in Zeke's directory, whose tools Zeke has sorted. */
export const listedAppRules: ConnectionRules = {
  groups: { read: "allow", write: "ask", delete: "block" },
  tools: {},
};

/** For an app or a local tool that isn't listed: nobody has checked what its tools do. */
export const unlistedAppRules: ConnectionRules = {
  groups: { read: "ask", write: "ask", delete: "ask" },
  tools: {},
};

export const connectionRuleOf = (
  rules: ConnectionRules,
  tool: { readonly name: string; readonly group: ConnectionToolGroup },
): ConnectionAccessRule =>
  Object.hasOwn(rules.tools, tool.name)
    ? (rules.tools[tool.name] ?? "block")
    : rules.groups[tool.group];

/** From the loosest to the strictest. */
const byStrictness = ["allow", "ask", "block"] as const;

/**
 * A group's new rule goes for all its tools, whatever was set for one before. Of a tool that the
 * app doesn't offer at the moment nobody knows the group, and it can come back just as it was: what
 * was set for it stays where it is stricter, and is never looser than what the person chose now.
 */
export const withGroupRule = (
  { groups, tools }: ConnectionRules,
  offered: ReadonlyArray<{ readonly name: string; readonly group: ConnectionToolGroup }>,
  { group, rule }: { readonly group: ConnectionToolGroup; readonly rule: ConnectionAccessRule },
): ConnectionRules => {
  const groupOf = new Map(offered.map((tool) => [tool.name, tool.group]));
  return {
    groups: { ...groups, [group]: rule },
    tools: Object.fromEntries(
      Object.entries(tools).flatMap(([name, own]) => {
        const its = groupOf.get(name);
        if (its === group) return [];
        const isLooser = byStrictness.indexOf(own) < byStrictness.indexOf(rule);
        return [[name, its === undefined && isLooser ? rule : own]];
      }),
    ),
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
 * What a tool is, for telling a changed one: its name, what it says it does and
 * what it takes. An app that rewords a tool can turn an agreed one into another.
 */
export const connectionToolIdentity = (tool: {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}): string => canonicalJsonStringify([tool.name, tool.description, tool.inputSchema]);
