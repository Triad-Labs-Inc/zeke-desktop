import { writeCommandLine } from "@zeke/shared/localServerCommandLine";
import { isRefusedEnvironmentName, shownArguments } from "@zeke/shared/localServerRules";
import type {
  ConnectionImportBlocker,
  ConnectionImportCandidate,
  ConnectionImportProblem,
  ConnectionImportSource,
} from "../../connectionImportsIpc.ts";
import type { ConnectionProject, LocalServerDraft } from "../../localServersIpc.ts";
import { refusalOfCommand, refusalWords } from "./localServerWords.ts";
import { studioProviderLabels } from "./studioModels.ts";

/** How Settings › Connections sorts and words what the person set up in their coding agents. */

const listFormat = new Intl.ListFormat("en", { type: "conjunction" });
export const listWords = (names: ReadonlyArray<string>): string => listFormat.format(names);

const agentsOf = (sources: ReadonlyArray<ConnectionImportSource>): ReadonlyArray<string> => [
  ...new Set(sources.map(({ provider }) => studioProviderLabels[provider])),
];

/** "Codex’s", or "your agents’" for several. */
const agentsPossessive = (sources: ReadonlyArray<ConnectionImportSource>): string => {
  const [agent = "", ...others] = agentsOf(sources);
  return others.length === 0 ? `${agent}’s` : "your agents’";
};

/** "From Codex", "From 3 agents". */
export const fromWords = ({ sources }: ConnectionImportCandidate): string => {
  const agents = agentsOf(sources);
  return `From ${agents.length === 1 ? (agents[0] ?? "") : `${agents.length} agents`}`;
};

/** Each file it was found in, with the agent's name where nothing beside it says that. */
export const filesWords = (
  { sources }: ConnectionImportCandidate,
  namesAgent = agentsOf(sources).length > 1,
): string =>
  [
    ...new Set(
      sources.map(
        ({ provider, file, isOff }) =>
          `${namesAgent ? `${studioProviderLabels[provider]}: ` : ""}${file}${isOff ? " (turned off there)" : ""}`,
      ),
    ),
  ].join(" · ");

/** The only projects that something found is for. */
export interface OnlyIn {
  readonly projectIds: ReadonlyArray<string>;
  /** "only in Checkout" */
  readonly words: string;
}

export const setupChangedWords =
  "Your agents’ settings for it changed meanwhile. Nothing was saved. Look at it once more.";

/** Where an app or tool comes from that the person adds from what their agents have. */
export interface FromSetup {
  readonly candidateId: string;
  /** Set when its agent has it only there. */
  readonly onlyIn: OnlyIn | null;
}

export const onlyInOf = (
  { projectIds }: ConnectionImportCandidate,
  projects: ReadonlyArray<ConnectionProject>,
): OnlyIn | null => {
  if (projectIds === null) return null;
  const known = projects.filter(({ projectId }) => projectIds.includes(projectId));
  const names = known.map(({ name }) => name);
  return {
    projectIds,
    words: names.length === 0 ? "only in some projects" : `only in ${listWords(names)}`,
  };
};

/** "npx pg-reader@3.1.0 · needs DATABASE_URL · only in Checkout" */
export const toolLine = (
  candidate: ConnectionImportCandidate,
  projects: ReadonlyArray<ConnectionProject>,
): string => {
  const { server } = candidate;
  if (server["_tag"] === "remote") return server.url ?? "";
  const onlyIn = onlyInOf(candidate, projects);
  return [
    shownArguments([server.command ?? "", ...server.args.map(({ text }) => text)]),
    ...(server.environmentNames.length === 0
      ? []
      : [`needs ${server.environmentNames.join(", ")}`]),
    ...(onlyIn === null ? [] : [onlyIn.words]),
  ].join(" · ");
};

/** Names of what was left out, each once, and whether something has none. */
const leftOutNames = ({ leftOut }: ConnectionImportCandidate) => ({
  names: [...new Set(leftOut.flatMap(({ name }) => (name === null ? [] : [name])))],
  hasUnnamed: leftOut.some(({ name }) => name === null),
});

/** What Zeke did not take from the agent's settings, by name; `null` when it took it all. */
export const leftOutWords = (candidate: ConnectionImportCandidate): string | null => {
  const { names, hasUnnamed } = leftOutNames(candidate);
  const all = [
    ...names,
    ...(hasUnnamed ? [names.length === 0 ? "a part that may be a key" : "another part"] : []),
  ];
  return all.length === 0
    ? null
    : `Left out: ${listWords(all)}. Zeke doesn’t copy keys from ${agentsPossessive(candidate.sources)} settings.`;
};

/**
 * Whether its agent gives an app a key. One that Zeke lists has a sign-in in the browser all the
 * same; of another nobody knows before it is tried.
 */
const mayOnlyTakeKey = ({ appId, leftOut }: ConnectionImportCandidate): boolean =>
  appId === null &&
  leftOut.some(
    ({ kind, name }) =>
      kind === "header" ||
      kind === "address_sign_in" ||
      (kind === "sign_in_setting" && name !== null && /bearer|header/u.test(name)),
  );

/** The form for a tool, with all that was safe to take. */
export const draftOf = ({ name, server }: ConnectionImportCandidate): LocalServerDraft | null =>
  server["_tag"] === "remote"
    ? null
    : {
        name: name.slice(0, 100),
        commandLine: writeCommandLine(
          [server.command ?? "", ...server.args.map(({ text }) => text)].filter(
            (word) => word !== "",
          ),
        ),
        folder: server.folder ?? "",
        environmentNames: server.environmentNames,
      };

const refusalIn = ({ server }: ConnectionImportCandidate) =>
  server["_tag"] === "remote" || server.command === null
    ? null
    : refusalOfCommand(writeCommandLine([server.command, ...server.args.map(({ text }) => text)]));

const blockedWords = (
  candidate: ConnectionImportCandidate,
  blocker: ConnectionImportBlocker,
): string => {
  switch (blocker) {
    case "shell_command":
      return "Its command is put together by a script, so Zeke can’t show you what would run.";
    case "command_not_allowed": {
      const { server } = candidate;
      const refusedName =
        server["_tag"] === "remote"
          ? undefined
          : server.environmentNames.find(isRefusedEnvironmentName);
      const refusal = refusalIn(candidate);
      const words =
        refusedName !== undefined
          ? refusalWords({ reason: "environment_name", name: refusedName })
          : refusal === null
            ? null
            : refusalWords(refusal);
      return `${words?.title ?? "Zeke can’t tell for certain what it would run"}.`;
    }
    case "unpinned_package":
      return "What it runs can change by itself.";
    case "unsupported_transport":
      return "It answers in an older way that Zeke doesn’t speak.";
    case "insecure_address":
      return "Its address begins with http://, so others on the way could read along.";
    case "runs_elsewhere":
      return `${agentsOf(candidate.sources)[0] ?? "Its agent"} runs it on another computer.`;
    case "off_in_projects":
      return "It’s turned off in each of your projects, or Zeke couldn’t read whether it is.";
    case "invalid_entry":
      return "Something in its settings is missing or wrong.";
  }
  return blocker satisfies never;
};

/** Where a find belongs on the page (board b10N), and its words there. */
export type SortedFind =
  /** It can be ticked. */
  | { readonly kind: "ready" }
  | {
      readonly kind: "first";
      readonly needs: "version" | "values" | "address";
      readonly detail: string;
    }
  | { readonly kind: "app"; readonly detail: string }
  | { readonly kind: "connected"; readonly connectionId: string; readonly detail: string }
  | { readonly kind: "blocked"; readonly detail: string };

export const sortFind = (candidate: ConnectionImportCandidate): SortedFind => {
  const { server, needs, blockedBy, existing } = candidate;
  if (existing !== null) {
    return {
      kind: "connected",
      connectionId: existing.connectionId,
      detail: existing.isInWorkspace
        ? "Already in Zeke."
        : "Already in Zeke, but not used in this workspace.",
    };
  }
  const blocker = blockedBy.find((one) => one !== "unpinned_package");
  if (blocker !== undefined) {
    return { kind: "blocked", detail: blockedWords(candidate, blocker) };
  }
  const leftOut = leftOutWords(candidate);
  if (server["_tag"] === "remote") {
    return needs.includes("values")
      ? {
          kind: "first",
          needs: "address",
          detail: leftOut ?? "Its address isn’t all there.",
        }
      : {
          kind: "app",
          detail: [
            mayOnlyTakeKey(candidate)
              ? "Your agent may use a key for this app. Zeke can’t use keys, but you can try signing in instead."
              : "It’s an app you sign in to. Connect it in Zeke for one sign-in across all agents.",
            ...(leftOut === null ? [] : [leftOut]),
          ].join(" "),
        };
  }
  if (blockedBy.length > 0) {
    const refusal = refusalIn(candidate);
    const runs =
      refusal?.reason === "unpinned_package" && refusal.package !== ""
        ? `Runs ${refusal.package}, which can change by itself.`
        : blockedWords(candidate, "unpinned_package");
    return {
      kind: "first",
      needs: "version",
      detail: leftOut === null ? runs : `${runs} ${leftOut}`,
    };
  }
  if (!candidate.canImport || needs.includes("environment")) {
    return {
      kind: "first",
      needs: "values",
      detail: leftOut ?? "Nothing says which folder it runs in.",
    };
  }
  return { kind: "ready" };
};

/** Why a settings file could not be read (board b10Q). Never with a word of what is in it. */
export const problemWords = ({
  provider,
  file,
  problem,
}: ConnectionImportProblem): { readonly title: string; readonly detail: string } => {
  const whose = provider === null ? "these" : `${studioProviderLabels[provider]}’s`;
  const unread = `Couldn’t read ${whose} settings`;
  switch (problem) {
    case "broken":
      return { title: unread, detail: `There is a mistake in ${file}.` };
    case "unreadable":
      return { title: unread, detail: `Zeke may not open ${file}.` };
    case "too_large":
      return { title: unread, detail: `${file} is too large.` };
    case "outside_project":
      return { title: unread, detail: `${file} leads out of the project’s folder.` };
    case "too_many_servers":
      return {
        title: `Read only the first of ${whose} tools`,
        detail: `There are too many in ${file}.`,
      };
    case "folder_moved":
      return {
        title: "Couldn’t look in a project’s folder",
        detail: `${file} was moved or deleted.`,
      };
  }
  return problem satisfies never;
};
