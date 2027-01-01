import type { ConnectionActivityOutcome, ConnectionToolView, ConnectionView } from "@zeke/shared";
import type {
  ConnectionAccessRule,
  ConnectionStatus,
  ConnectionToolGroup,
} from "@zeke/shared/connectionRules";
import type { StudioProvider } from "@zeke/shared/studioState";
import type { ConnectionFailure } from "./connectionActivity.ts";
import type { DirectoryApp } from "./connectionDirectory/directoryApp.ts";
import {
  ConnectionImportsIpcChannel,
  type ConnectionImportsZekeApi,
} from "./connectionImportsIpc.ts";
import { LocalServersIpcChannel, type LocalServersZekeApi } from "./localServersIpc.ts";

/**
 * The IPC of Settings › Connections, apart from `ipc.ts` (which spreads these
 * names into `IpcChannel` and whose `ZekeApi` extends
 * {@link ConnectionsZekeApi}), so that file stays small.
 *
 * Every call names the account and the workspace on screen. Main acts only for
 * the ones it has selected itself, and the window never sees a sign-in.
 */
export const ConnectionsIpcChannel = {
  getConnections: "connections:get",
  getConnectionSuggestions: "connections:suggest",
  startConnecting: "connections:start",
  openConnectingPage: "connections:open-page",
  cancelConnecting: "connections:cancel",
  addLinkedApp: "connections:add-linked",
  setConnectionRule: "connections:set-rule",
  readConnection: "connections:read",
  setConnectionWorkspaces: "connections:set-workspaces",
  setConnectionOnInNewThreads: "connections:set-new-threads",
  setConnectionStillAsks: "connections:set-still-asks",
  tryConnectionAgain: "connections:try-again",
  disconnectConnection: "connections:disconnect",
  readConnectionActivity: "connections:read-activity",
  clearConnectionActivity: "connections:clear-activity",
  ...LocalServersIpcChannel,
  ...ConnectionImportsIpcChannel,
} as const;

/** The channels the window invokes for connections. */
export const connectionsChannels = Object.values(ConnectionsIpcChannel);
export type ConnectionsChannel = (typeof connectionsChannels)[number];

/** Main to window: a {@link ConnectionsNotice}. */
export const connectionsNoticeChannel = "connections:notice";

/** A reviewed tool variant from another project of a local server whose group isn't shown in `tools`. */
export interface OtherReviewedTool {
  readonly name: string;
  readonly group: ConnectionToolGroup;
}

export type ConnectionEncoded = typeof ConnectionView.Encoded & {
  readonly otherReviewedTools?: ReadonlyArray<OtherReviewedTool>;
};
export type ConnectionToolEncoded = typeof ConnectionToolView.Encoded;

/** `mixed`: its tools were set one by one, to different rules. `none`: it has no such tools. */
export type GroupAccess = ConnectionAccessRule | "mixed" | "none";

/** A connection in the list: without its tools, of which there can be hundreds. */
export interface ConnectionSummary {
  readonly connectionId: string;
  readonly appId: string | null;
  readonly name: string;
  /** Where an unlisted app is: any app can claim any name. `null` for a listed or a local one. */
  readonly host: string | null;
  /** A tool that runs on this computer, rather than an app on the web. */
  readonly isLocal: boolean;
  readonly status: ConnectionStatus;
  readonly accountLabel: string | null;
  readonly lastUsedAt: string | null;
  readonly endsWithApp: boolean;
  readonly access: Readonly<Record<ConnectionToolGroup, GroupAccess>>;
  /** New or changed tools the person has not looked at. */
  readonly waitingTools: number;
  /** Those of them that changed, rather than being new. */
  readonly changedTools: number;
  /** "Still ask in Full access". */
  readonly stillAsksInFullAccess: boolean;
  /** Where agents may use it. */
  readonly workspaceIds: ReadonlyArray<string>;
}

export interface ConnectionsOverview {
  readonly connections: ReadonlyArray<ConnectionSummary>;
  /** The listed apps the person may connect. */
  readonly apps: ReadonlyArray<DirectoryApp>;
  readonly storage: ConnectionsStorage;
}

/**
 * How this computer keeps sign-ins. `ends_with_app`: it has no safe place, so they last until Zeke
 * quits. `unreadable`: there are none, and what was saved before could not be read.
 */
export type ConnectionsStorage = "kept" | "ends_with_app" | "unreadable";

/** The last line of a page of activity, after which the next one goes on. */
export interface ActivityCursor {
  readonly startedAt: string;
  readonly activityId: string;
}

/** One thing an agent did, or tried to do, with an app. Never what it sent or got back. */
export interface ConnectionActivityView {
  readonly activityId: string;
  /** The app's own name for the tool, and what people read. */
  readonly toolName: string;
  readonly title: string;
  readonly group: ConnectionToolGroup;
  readonly outcome: ConnectionActivityOutcome | "under_way";
  readonly failure: ConnectionFailure | null;
  readonly provider: StudioProvider;
  /** `null` once the thread is deleted. */
  readonly thread: { readonly chatId: string; readonly title: string } | null;
  readonly startedAt: string;
}

/** How a call that was under way ended. */
export interface ConnectionActivityEnd {
  readonly connectionId: string;
  readonly activityId: string;
  readonly outcome: ConnectionActivityOutcome;
  readonly failure: ConnectionFailure | null;
}

export interface ConnectionActivityPage {
  /** Newest first. */
  readonly entries: ReadonlyArray<ConnectionActivityView>;
  /** `null` on the last page. */
  readonly next: ActivityCursor | null;
}

/**
 * Why an app would help: links to it the person pasted in the project this week, or a package of
 * it that the project has. Never which ones.
 */
export type ConnectionSuggestionReason =
  { readonly kind: "pasted_links"; readonly count: number } | { readonly kind: "package" };

/** Apps for the project the person works in, worked out on this computer. */
export interface ConnectionSuggestions {
  readonly projectId: string;
  /** One to three. */
  readonly apps: ReadonlyArray<{
    readonly appId: string;
    readonly reason: ConnectionSuggestionReason;
  }>;
}

/** What to sign in to. */
export type ConnectingTarget =
  | {
      readonly kind: "app";
      readonly appId: string;
      /** `read`: ask the app itself to refuse changes. */
      readonly access: "all" | "read";
      /** What of the agents' setups it comes from, which says for which projects it is. */
      readonly candidateId?: string;
    }
  /** An app that isn't listed: it is found first, and added by `addLinkedApp`. */
  | {
      readonly kind: "link";
      readonly url: string;
      readonly candidateId?: string;
    }
  /** The same connection again, signed out or with another account. */
  | { readonly kind: "connection"; readonly connectionId: string };

/** What a link led to. Nothing of it is saved until the person adds it. */
export interface FoundApp {
  readonly name: string;
  readonly host: string;
  readonly accountLabel: string | null;
  readonly tools: ReadonlyArray<ConnectionToolEncoded>;
}

export type ConnectingStop =
  /** The person said no, or never said yes. */
  | "declined"
  | "needs_admin"
  | "nothing_answered"
  /** Something answered at the link, but it is no app agents can use. */
  | "not_an_app"
  /** It has no sign-in in the browser. */
  | "needs_key"
  /** The agents' setups say something else of it by now. */
  | "setup_changed"
  | "failed";

/** How far one attempt got. The last two, and `found` until it is added, end it. */
export type ConnectingUpdate =
  | { readonly step: "browser" }
  | { readonly step: "found"; readonly app: FoundApp }
  | { readonly step: "connected"; readonly connection: ConnectionEncoded }
  | { readonly step: "stopped"; readonly reason: ConnectingStop };

interface NoticeScope {
  readonly accountId: string;
  readonly workspaceId: string;
}

export type ConnectionsNotice =
  | (NoticeScope & {
      readonly kind: "connecting";
      readonly attemptId: string;
      readonly update: ConnectingUpdate;
    })
  /** The connections are not what they were: the window reads them again. */
  | (NoticeScope & { readonly kind: "changed" })
  | (NoticeScope & { readonly kind: "activity_ended"; readonly end: ConnectionActivityEnd });

/** One tool as it was on the screen: a choice counts only for that one. */
export interface SeenTool {
  readonly name: string;
  readonly fingerprint: string;
}

export type ConnectionRuleChange =
  | {
      readonly kind: "group";
      readonly group: ConnectionToolGroup;
      readonly rule: ConnectionAccessRule;
      /** The group's tools as they were shown. */
      readonly seen: ReadonlyArray<SeenTool>;
    }
  | { readonly kind: "tool"; readonly tool: SeenTool; readonly rule: ConnectionAccessRule };

/** What the person settled on for a link's app. */
export interface LinkedAppChoice {
  readonly name: string;
  readonly tools: ReadonlyArray<SeenTool & { readonly rule: ConnectionAccessRule }>;
}

/**
 * What a call answers, never a thrown error across IPC. `off`: this copy of
 * Zeke has no connections, so nothing of them is shown. `ended`: this
 * connection is gone. `changed`: what was on the screen is out of date, and
 * `connection` is how it is now. `error` keeps what was there.
 */
export type ConnectionsAnswer<Value> =
  | { readonly status: "done"; readonly value: Value }
  | { readonly status: "off" }
  | { readonly status: "ended" }
  | {
      readonly status: "changed";
      readonly message: string;
      readonly connection: ConnectionEncoded;
    }
  | { readonly status: "error"; readonly message: string };

/** What `window.zeke` offers for connections. */
export interface ConnectionsZekeApi extends LocalServersZekeApi, ConnectionImportsZekeApi {
  /** The person's connections and the apps they can add. */
  getConnections(
    accountId: string,
    workspaceId: string,
  ): Promise<ConnectionsAnswer<ConnectionsOverview>>;
  /**
   * Listed apps, not connected, that would help where the person works now, or `null`. The window
   * gets what its sentence needs, and no package's name, folder, link or message.
   */
  getConnectionSuggestions(
    accountId: string,
    workspaceId: string,
  ): Promise<ConnectionsAnswer<ConnectionSuggestions | null>>;
  /**
   * Starts signing in, and answers once it has begun. The window names the
   * attempt, so no notice about it can come before its name.
   */
  startConnecting(
    accountId: string,
    workspaceId: string,
    attemptId: string,
    target: ConnectingTarget,
  ): Promise<ConnectionsAnswer<null>>;
  /** Opens the attempt's sign-in page in the browser once more. */
  openConnectingPage(
    accountId: string,
    workspaceId: string,
    attemptId: string,
  ): Promise<ConnectionsAnswer<null>>;
  cancelConnecting(
    accountId: string,
    workspaceId: string,
    attemptId: string,
  ): Promise<ConnectionsAnswer<null>>;
  addLinkedApp(
    accountId: string,
    workspaceId: string,
    attemptId: string,
    choice: LinkedAppChoice,
  ): Promise<ConnectionsAnswer<ConnectionEncoded>>;
  setConnectionRule(
    accountId: string,
    workspaceId: string,
    connectionId: string,
    change: ConnectionRuleChange,
  ): Promise<ConnectionsAnswer<ConnectionEncoded>>;
  /** One connection whole, with its tools. */
  readConnection(
    accountId: string,
    workspaceId: string,
    connectionId: string,
  ): Promise<ConnectionsAnswer<ConnectionEncoded>>;
  /** Where it works: at least one of the account's workspaces. */
  setConnectionWorkspaces(
    accountId: string,
    workspaceId: string,
    connectionId: string,
    workspaceIds: ReadonlyArray<string>,
  ): Promise<ConnectionsAnswer<ConnectionEncoded>>;
  setConnectionOnInNewThreads(
    accountId: string,
    workspaceId: string,
    connectionId: string,
    isOn: boolean,
  ): Promise<ConnectionsAnswer<ConnectionEncoded>>;
  /** "Still ask in Full access". */
  setConnectionStillAsks(
    accountId: string,
    workspaceId: string,
    connectionId: string,
    isOn: boolean,
  ): Promise<ConnectionsAnswer<ConnectionEncoded>>;
  /** Tries to reach the app once more, and answers how the connection is then. */
  tryConnectionAgain(
    accountId: string,
    workspaceId: string,
    connectionId: string,
  ): Promise<ConnectionsAnswer<ConnectionEncoded>>;
  /** Removes the sign-in from this computer and ends the agents' access at once. */
  disconnectConnection(
    accountId: string,
    workspaceId: string,
    connectionId: string,
  ): Promise<ConnectionsAnswer<null>>;
  /** What agents did with it in this workspace, a page at a time. */
  readConnectionActivity(
    accountId: string,
    workspaceId: string,
    connectionId: string,
    before: ActivityCursor | null,
  ): Promise<ConnectionsAnswer<ConnectionActivityPage>>;
  clearConnectionActivity(
    accountId: string,
    workspaceId: string,
    connectionId: string,
  ): Promise<ConnectionsAnswer<null>>;
  onConnectionsNotice(listener: (notice: ConnectionsNotice) => void): () => void;
}
