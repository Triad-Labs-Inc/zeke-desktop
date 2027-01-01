import type { StudioProvider, StudioScope } from "@zeke/shared";
import { connectionLimits } from "@zeke/shared/connectionRules";
import { createContext } from "react";
import type { ConnectionsOverview, ConnectionSummary } from "../../connectionsIpc.ts";
import type { StudioThreadConnections, ThreadConnection } from "../../studioIpc.ts";
import { accessLine, connectionLine } from "./connectionWords.ts";

/** What Studio shows of the person's connected apps. Main decides all of it, and is asked again. */

/** Those that read their tools once, as they start, so an app turned on meanwhile waits. */
export const agentsThatReadAppsOnce: ReadonlySet<StudioProvider> = new Set<StudioProvider>([
  "codex",
]);

export interface StudioApps {
  readonly scope: StudioScope;
  readonly overview: ConnectionsOverview | undefined;
  /** The open thread's, or those a new one would have; `undefined` until first read. */
  readonly thread: StudioThreadConnections | undefined;
  readonly error: string | null;
  /** The thread's project, or a new one's; `null` without one. */
  readonly project: { readonly projectId: string; readonly name: string } | null;
  /** The agent at work when it was turned on, if that one reads its tools once; else `null`. */
  readonly waitsForNextMessage: (connectionId: string) => StudioProvider | null;
  readonly reload: () => Promise<void>;
  readonly choose: (connectionId: string, isOn: boolean) => Promise<void>;
  /** "Add here", for the project or the workspace the app isn't used in. */
  readonly addHere: (connection: ThreadConnection) => Promise<void>;
  readonly tryAgain: (connectionId: string) => Promise<void>;
  /** One of these two is under way for the app, and another press does nothing. */
  readonly isBusy: (connectionId: string) => boolean;
  readonly signIn: (connection: ThreadConnection, opener: HTMLElement) => void;
  /** Settings › Connections, at one connection's page or where new ones are found. */
  readonly openSettings: (connectionId: string | null, returnTo: HTMLElement | null) => void;
  /** The person said to keep asking about apps in Full access. */
  readonly keepsAsking: boolean;
  readonly setKeepsAsking: (keepsAsking: boolean) => void;
  /** By question: whether "Allow this for the thread" was saved, too. */
  readonly allowedForThread: ReadonlyMap<string, boolean>;
  readonly noteAllowedForThread: (approvalId: string, isSaved: boolean) => void;
}

/** `null` while connections are off: then nothing of them shows anywhere in Studio. */
export const StudioAppsContext = createContext<StudioApps | null>(null);

export const summaryIn = (
  overview: ConnectionsOverview | undefined,
  connectionId: string,
): ConnectionSummary | undefined =>
  overview?.connections.find((each) => each.connectionId === connectionId);

/** Whether an agent in the thread can use it now. */
export const isAppUsable = (app: ThreadConnection): boolean =>
  app.isOn && app.status === "ready" && !app.isOutsideWorkspace && !app.isOutsideProject;

/** How many tools the thread's apps have, when that is more than a thread can hold; else `null`. */
export const tooManyToolsIn = (apps: ReadonlyArray<ThreadConnection>): number | null => {
  const count = apps.filter(isAppUsable).reduce((sum, { toolCount }) => sum + toolCount, 0);
  return count > connectionLimits.maxToolsPerThread ? count : null;
};

export interface AppRow {
  readonly line: string;
  /** `null` where the app can't be used at all, so there is nothing to turn off. */
  readonly toggle: "free" | "locked" | null;
  readonly action: "add" | "settings" | "sign_in" | "try_again" | null;
}

/**
 * One app in the picker: its second line, and what can be done there. An app that only waits for
 * the person keeps its switch: helped from anywhere else, it would be on in this thread again.
 */
export const appRowOf = (
  app: ThreadConnection,
  about: {
    readonly summary: ConnectionSummary | undefined;
    readonly projectName: string | null;
    /** Another one has the same name, so the account tells them apart. */
    readonly isNameTaken: boolean;
    /** The agent that has it only from the next message on, by name. */
    readonly laterFor: string | null;
  },
): AppRow => {
  if (app.isOutsideWorkspace) {
    return { line: "Not used in this workspace", toggle: null, action: "add" };
  }
  if (app.isOutsideProject) {
    return about.projectName === null
      ? { line: "Only used in some projects", toggle: null, action: "settings" }
      : { line: `Not used in ${about.projectName}`, toggle: null, action: "add" };
  }
  if (app.isOffAbove) {
    return { line: "Off in the thread that started this one", toggle: "locked", action: null };
  }
  const withSwitch = (line: string, action: AppRow["action"] = null): AppRow => ({
    line,
    toggle: "free",
    action,
  });
  if (!app.isOn) return withSwitch("Off in this thread");
  if (app.status === "signed_out") return withSwitch("Signed out", "sign_in");
  if (app.status === "needs_trust") return withSwitch("The command changed", "settings");
  if (app.status === "unreachable") return withSwitch("Didn’t answer", "try_again");
  if (about.laterFor !== null) {
    return withSwitch(`${about.laterFor} can use it from your next message`);
  }
  const { summary } = about;
  if (summary === undefined) return withSwitch("On in this thread");
  const access = about.isNameTaken ? connectionLine(summary) : accessLine(summary);
  const waiting =
    summary.waitingTools === 0
      ? ""
      : ` · ${summary.waitingTools} ${summary.changedTools === summary.waitingTools ? "changed" : "new"} to look at`;
  return withSwitch(`${access}${waiting}`);
};

/** "Linear, Notion and Sentry", with the rest counted from the fourth on. */
export const namesInWords = (names: ReadonlyArray<string>): string => {
  const shown = names.length > 3 ? [...names.slice(0, 2), `${names.length - 2} more`] : names;
  return shown.length < 2
    ? (shown[0] ?? "")
    : `${shown.slice(0, -1).join(", ")} and ${shown.at(-1) ?? ""}`;
};

const keepsAskingKey = ({ accountId, workspaceId }: StudioScope) =>
  `zeke.studio.keepAskingAboutApps:${accountId}:${workspaceId}`;

/** Only that the question need not come back; whether an agent may go ahead is main's to know. */
export const readKeepsAsking = (scope: StudioScope): boolean => {
  try {
    return localStorage.getItem(keepsAskingKey(scope)) === "true";
  } catch {
    return false;
  }
};

export const writeKeepsAsking = (scope: StudioScope, keepsAsking: boolean): void => {
  try {
    localStorage.setItem(keepsAskingKey(scope), String(keepsAsking));
  } catch {
    // The question then comes back with the next window.
  }
};
