import type { StudioProvider } from "@zeke/shared/studioState";
import semver from "semver";
import { codexHomeFolders, hasCodexAllowRules } from "./ownPermissions.ts";

/**
 * Which agents may review: work in another thread's folder and change nothing.
 *
 * One is listed once its real CLI was run against a scripted model with
 * everything Zeke does for such a run, in a folder prepared to break out: its
 * own rules, settings, hooks, plugins, tools and MCP servers. The builder
 * agent can write all of those, so they must not even load. The version is the
 * one that was checked; an older one is refused, since it may ignore a switch
 * without a word. Run it again before listing another agent or major version.
 *
 * `agy` is not here: what the person allowed in its own settings runs without
 * asking anyone, and it has no switch to only read.
 */
const checkedVersions: Partial<Record<StudioProvider, string>> = {
  "claude-code": ">=2.1.358",
  codex: ">=0.180.0",
  opencode: ">=1.16.2 <2.0.0-0",
  pi: ">=0.87.1",
};

export interface ReadOnlyCandidate {
  readonly provider: StudioProvider;
  readonly version: string | null;
  readonly configDir: string | null;
}

/** Why this agent can't be kept to reading here, for its parent and the person; `null` when it can. */
export const whyCantOnlyRead = (agent: ReadOnlyCandidate): string | null => {
  const range = checkedVersions[agent.provider];
  if (range === undefined) {
    return `Zeke can't keep ${agent.provider} to only reading, so it can't review.`;
  }
  if (agent.version === null || !semver.satisfies(agent.version, range)) {
    return `Zeke can keep ${agent.provider} to only reading in versions ${range}, and this computer has ${agent.version ?? "an unknown one"}.`;
  }
  if (agent.provider === "codex" && codexHomeFolders(agent.configDir).some(hasCodexAllowRules)) {
    return "Codex can't be kept to only reading here: its own rules let some commands run outside its sandbox without asking.";
  }
  return null;
};
