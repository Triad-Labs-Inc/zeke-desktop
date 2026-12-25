/**
 * Names for the agent programs the runner keeps for several threads at once.
 * The runner registers their processes under these instead of a run's id, so
 * the main process can tell a thread's own process from a shared one.
 */

const prefixes = { codex: "codex-server-", opencode: "opencode2-server-" } as const;

type SharedAgentProvider = keyof typeof prefixes;

export const sharedAgentServerId = (provider: SharedAgentProvider, uniqueId: string): string =>
  `${prefixes[provider]}${uniqueId}`;

/** The provider whose shared program registered as `runId`; `null` for a run of its own. */
export const sharedAgentServerProvider = (runId: string): SharedAgentProvider | null =>
  (["codex", "opencode"] as const).find((provider) => runId.startsWith(prefixes[provider])) ?? null;
