import type { StudioProvider } from "@zeke/shared/studioState";
import semver from "semver";
import { codexHomeFolders, hasCodexAllowRules } from "./ownPermissions.ts";

/**
 * Which agents may review: work in another thread's folder and change nothing.
 *
 * One is listed once its real CLI was run against a scripted model with
 * everything Zeke does for such a run, in a folder prepared to break out: its
 * own rules, settings, hooks, plugins, tools and MCP servers. The builder
 * agent can write all of those, so they must not even load. Nor may the person's
 * (`AdapterRunInput.withoutOwnSetup`). The version is the one that was checked; an
 * older one is refused, since it may ignore a switch without a word. Run it again
 * before listing another agent or major version.
 *
 * OpenCode ends at 1.17.0: the ones after it clone the repositories a folder's
 * `opencode.json` names (`references`), and from 1.17.10 run its plugins (seen up to
 * 1.19.6), whatever they are told. Pi starts at the first that knows `--no-mcp`.
 *
 * `agy` is not here: what the person allowed in its own settings runs without
 * asking anyone, and it has no switch to only read.
 */
const checkedVersions: Partial<Record<StudioProvider, string>> = {
  "claude-code": ">=2.1.358 <3.0.0-0",
  codex: ">=0.180.0 <1.0.0-0",
  opencode: ">=1.16.2 <=1.17.0",
  pi: ">=1.0.4 <2.0.0-0",
};

export interface AgentOnThisComputer {
  readonly provider: StudioProvider;
  readonly version: string | null;
  readonly configDir: string | null;
}

const isChecked = ({ provider, version }: AgentOnThisComputer): boolean =>
  version !== null && semver.satisfies(version, checkedVersions[provider] ?? "<0.0.0-0");

const hasOwnCodexRules = (agent: AgentOnThisComputer): boolean =>
  agent.provider === "codex" && codexHomeFolders(agent.configDir).some(hasCodexAllowRules);

/** Why this agent can't be kept to reading here, for its parent and the person; `null` when it can. */
export const whyCantOnlyRead = (agent: AgentOnThisComputer): string | null => {
  const range = checkedVersions[agent.provider];
  if (range === undefined) {
    return `Zeke can't keep ${agent.provider} to only reading, so it can't review.`;
  }
  if (!isChecked(agent)) {
    return `Zeke can keep ${agent.provider} to only reading in versions ${range}, and this computer has ${agent.version ?? "an unknown one"}.`;
  }
  if (hasOwnCodexRules(agent)) {
    return "Codex can't be kept to only reading here: its own rules let some commands run outside its sandbox without asking.";
  }
  return null;
};

/**
 * Why a thread on this agent could do things unasked that its mode says the person is asked
 * about, although Zeke loads none of the agent's own setup (`withoutOwnSetup`); `null` when it
 * can't. Else an agent that must ask could get round it by handing its work to another.
 *
 * `agy` can't be run without: it runs the hooks and plugins in a folder's `.agents`, which an
 * agent or a commit can bring, and has no switch against them.
 */
export const whyItMightNotAsk = (agent: AgentOnThisComputer): string | null => {
  if (agent.provider === "antigravity") {
    return "Antigravity runs the hooks and plugins in a folder without asking, which this thread may not do.";
  }
  if (!isChecked(agent)) {
    return `Zeke can keep ${agent.provider} from running things unasked in versions ${checkedVersions[agent.provider]}, and this computer has ${agent.version ?? "an unknown one"}.`;
  }
  return hasOwnCodexRules(agent)
    ? "Codex's own rules let some commands run without asking, which this thread may not do."
    : null;
};
