import type { ConnectionToolView, ConnectionView } from "@zeke/shared";
import type {
  ConnectionAccessRule,
  ConnectionStatus,
  ConnectionToolGroup,
} from "@zeke/shared/connectionRules";
import type { DirectoryApp } from "./connectionDirectory.ts";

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
} as const;

/** The channels the window invokes for connections. */
export const connectionsChannels = Object.values(ConnectionsIpcChannel);
export type ConnectionsChannel = (typeof connectionsChannels)[number];

/** Main to window: a {@link ConnectionsNotice}. */
export const connectionsNoticeChannel = "connections:notice";

export type ConnectionEncoded = typeof ConnectionView.Encoded;
export type ConnectionToolEncoded = typeof ConnectionToolView.Encoded;

/** `mixed`: its tools were set one by one, to different rules. `none`: it has no such tools. */
export type GroupAccess = ConnectionAccessRule | "mixed" | "none";

/** A connection in the list: without its tools, of which there can be hundreds. */
export interface ConnectionSummary {
  readonly connectionId: string;
  readonly appId: string | null;
  readonly name: string;
  /** Where an unlisted app is: any app can claim any name. `null` for a listed one. */
  readonly host: string | null;
  readonly status: ConnectionStatus;
  readonly accountLabel: string | null;
  readonly lastUsedAt: string | null;
  readonly endsWithApp: boolean;
  readonly access: Readonly<Record<ConnectionToolGroup, GroupAccess>>;
  /** New or changed tools the person has not looked at. */
  readonly waitingTools: number;
  /** Those of them that changed, rather than being new. */
  readonly changedTools: number;
}

export interface ConnectionsOverview {
  readonly connections: ReadonlyArray<ConnectionSummary>;
  /** The listed apps that are ready. */
  readonly apps: ReadonlyArray<DirectoryApp>;
}

/** What to sign in to. */
export type ConnectingTarget =
  | {
      readonly kind: "app";
      readonly appId: string;
      /** `read`: ask the app itself to refuse changes. */
      readonly access: "all" | "read";
    }
  /** An app that isn't listed: it is found first, and added by `addLinkedApp`. */
  | { readonly kind: "link"; readonly url: string }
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
  | (NoticeScope & { readonly kind: "changed" });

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
export interface ConnectionsZekeApi {
  /** The person's connections and the apps they can add. */
  getConnections(
    accountId: string,
    workspaceId: string,
  ): Promise<ConnectionsAnswer<ConnectionsOverview>>;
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
  onConnectionsNotice(listener: (notice: ConnectionsNotice) => void): () => void;
}
