import type { ConnectionAccessRule, ConnectionToolGroup } from "@zeke/shared/connectionRules";
import type { ConnectionSummary } from "../../connectionsIpc.ts";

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

/** "Connected" beside a listed app, or that its connection waits for the person. */
export const connectedWord = (
  connection: Pick<ConnectionSummary, "status" | "waitingTools">,
): string =>
  connection.status === "ready" && connection.waitingTools === 0 ? "Connected" : "Needs you";
