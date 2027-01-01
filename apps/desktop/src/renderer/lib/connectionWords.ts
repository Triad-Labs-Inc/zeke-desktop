import type { ConnectionAccessRule, ConnectionToolGroup } from "@zeke/shared/connectionRules";
import type { DirectoryApp } from "../../connectionDirectory/directoryApp.ts";
import type { ConnectionSuggestionReason, ConnectionSummary } from "../../connectionsIpc.ts";

/** The words of Settings › Connections. */

export const groupTitles: Readonly<Record<ConnectionToolGroup, string>> = {
  read: "Look things up",
  write: "Create and update",
  delete: "Delete",
};

export const ruleWords: Readonly<Record<ConnectionAccessRule, string>> = {
  allow: "Allow",
  ask: "Ask",
  block: "Block",
};

/** What a rule means before the app is connected. */
export const startingRuleWords: Readonly<Record<ConnectionAccessRule, string>> = {
  allow: "Allowed",
  ask: "Asks you first",
  block: "Blocked",
};

export const toolCountWords = (count: number): string =>
  count === 1 ? "1 tool" : `${count} tools`;

const countWords: Readonly<Record<number, string>> = {
  1: "One",
  2: "Two",
  3: "Three",
  4: "Four",
  5: "Five",
  6: "Six",
  7: "Seven",
  8: "Eight",
  9: "Nine",
  10: "Ten",
};

/** "Two new tools. They stay blocked until you look at them." */
export const waitingWords = ({
  waitingTools,
  changedTools,
}: Pick<ConnectionSummary, "waitingTools" | "changedTools">): string => {
  const kind =
    changedTools === 0 ? "new" : changedTools === waitingTools ? "changed" : "new or changed";
  const count = countWords[waitingTools] ?? String(waitingTools);
  return waitingTools === 1
    ? `${count} ${kind} tool. It stays blocked until you look at it.`
    : `${count} ${kind} tools. They stay blocked until you look at them.`;
};

/** What agents may do there, in a few words: "looks up, asks before changes". */
const accessWords = ({
  appId,
  access: { read, write, delete: remove },
}: Pick<ConnectionSummary, "appId" | "access">): string => {
  if (appId === null) {
    // Zeke has not sorted these tools, so it can't say what they do.
    const [first, ...others] = [read, write, remove].filter((access) => access !== "none");
    return first === undefined || first === "mixed" || others.some((access) => access !== first)
      ? "set one by one"
      : first === "ask"
        ? "asks before everything"
        : first === "allow"
          ? "everything is allowed"
          : "everything is blocked";
  }
  const reads = read !== "none" && read !== "block";
  const changes = [write, remove].filter((access) => access !== "none" && access !== "block");
  if (changes.length === 0) {
    return !reads ? "everything is blocked" : read === "ask" ? "asks to look up" : "looks up only";
  }
  const changing = changes.every((access) => access === "ask")
    ? "asks before changes"
    : changes.every((access) => access === "allow")
      ? "changes without asking"
      : "asks before some changes";
  return reads ? `${read === "ask" ? "asks to look up" : "looks up"}, ${changing}` : changing;
};

/** The same as a line of its own: "Looks up, asks before changes". */
export const accessLine = (connection: Pick<ConnectionSummary, "appId" | "access">): string => {
  const access = accessWords(connection);
  return `${access.charAt(0).toUpperCase()}${access.slice(1)}`;
};

/** Where one is that the directory doesn't list; `null` for a listed app. */
export const placeOf = ({
  host,
  isLocal,
}: Pick<ConnectionSummary, "host" | "isLocal">): string | null =>
  isLocal ? "On this computer" : host;

/** Where an unlisted one is, who is signed in and what agents may do, under a connection's name. */
export const connectionLine = (
  connection: Pick<ConnectionSummary, "accountLabel" | "appId" | "access" | "host" | "isLocal">,
): string => {
  const known = [placeOf(connection), connection.accountLabel].filter((words) => words !== null);
  return known.length === 0
    ? accessLine(connection)
    : [...known, accessWords(connection)].join(" · ");
};

/** It never ran, or nothing came of it: then there is nothing it changed from. */
const hasNoTools = ({ access, waitingTools }: Pick<ConnectionSummary, "access" | "waitingTools">) =>
  waitingTools === 0 && Object.values(access).every((one) => one === "none");

/** Why a connection waits for the person; `null` while it works. */
export const needsYouWords = (
  connection: Pick<
    ConnectionSummary,
    "status" | "waitingTools" | "changedTools" | "isLocal" | "access"
  >,
): string | null => {
  switch (connection.status) {
    case "signed_out":
      return "Signed out. Agents can’t use it until you sign in.";
    case "unreachable":
      return connection.isLocal
        ? "It didn’t start on this computer. Open it to see why."
        : "Didn’t answer. You may need your company network.";
    case "needs_trust":
      return hasNoTools(connection)
        ? "Check its command before agents can use it."
        : "Its command changed. Agents can’t use it until you check it again.";
    case "ready":
      return connection.waitingTools === 0 ? null : waitingWords(connection);
  }
  return connection.status satisfies never;
};

/** "Connected" beside a listed app, or that its connection waits for the person. */
export const connectedWord = (
  connection: Pick<ConnectionSummary, "status" | "waitingTools">,
): string =>
  connection.status === "ready" && connection.waitingTools === 0 ? "Connected" : "Needs you";

/** Why an app is suggested, or `null` without a project to say it of. */
export const suggestionWords = (
  { name, packages }: Pick<DirectoryApp, "name" | "packages">,
  reason: ConnectionSuggestionReason,
  projectName: string | null,
): string | null => {
  if (projectName === null) {
    return null;
  }
  if (reason.kind === "pasted_links") {
    const count = countWords[reason.count]?.toLowerCase() ?? String(reason.count);
    return `You pasted ${count} ${name} links in this project this week`;
  }
  return packages === undefined ? null : `${projectName} ${packages.says}`;
};
