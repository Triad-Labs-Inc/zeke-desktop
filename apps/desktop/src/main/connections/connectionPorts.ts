import type {
  ConnectionActivityEntry,
  ConnectionActivityOutcome,
  ConnectionRules,
  ConnectionStatus,
  ConnectionToolGroup,
  StudioScope,
} from "@zeke/shared";
import { Context, type Effect } from "effect";
import type { OfferedTool } from "./connectionTools.ts";

/**
 * What the check of a call (`connectionCalls.ts`) needs from the rest of main: what the person
 * connected and chose, the apps themselves, and where the activity is kept.
 */

/** Whatever fails, the call is refused, so all that matters of an error is that it has a name. */
export interface PortError {
  readonly _tag: string;
}

/** A connection of an account, as it is saved, with whether it works now. */
export interface ConnectedApp {
  readonly connectionId: string;
  readonly appId: string | null;
  readonly name: string;
  readonly accountLabel: string | null;
  /**
   * Which sign-in it has, `null` for none. Stays as it is while that one is renewed, and is another
   * once the person signs in again, as that may be to another account.
   */
  readonly signInId: string | null;
  readonly status: ConnectionStatus;
  /**
   * As the person sees it, which also says that it did not answer last time. No call goes by it. A
   * tool on this computer runs once for each project, so that needs the place it is asked for.
   */
  readonly seenStatus: ConnectionStatus;
  /** The workspaces it may be used in. */
  readonly workspaceIds: ReadonlyArray<string>;
  readonly rules: ConnectionRules;
  readonly isOnInNewThreads: boolean;
  readonly stillAsksInFullAccess: boolean;
  /**
   * The fingerprint of each tool the person has seen as it is, by its name. Of a tool on this
   * computer, the version that the place it is asked for offers, if they have seen that one.
   */
  readonly acceptedTools: Readonly<Record<string, string>>;
  /** How Zeke calls and classifies the app's tools. */
  readonly catalog: ReadonlyArray<{
    readonly name: string;
    readonly title: string;
    readonly group: ConnectionToolGroup;
    readonly fingerprint: string;
  }>;
}

/** Everything the person decided. Read again for each call, so it must answer from this computer. */
export interface ConnectionDirectoryPort {
  readonly list: (
    accountId: string,
    /** Where `seenStatus` and `acceptedTools` are about. */
    place?: Pick<UpstreamCaller, "workspaceId" | "projectId">,
  ) => Effect.Effect<ReadonlyArray<ConnectedApp>, PortError>;
  /**
   * Runs `follower` once a change to an account's connections is saved. It never waits for the
   * network. What a workspace keeps (projects, choices, consent) is told through `changed`.
   */
  readonly changes: (
    follower: (change: { readonly accountId: string }) => Effect.Effect<void>,
  ) => Effect.Effect<void>;
  /** `null` is every project of the workspace, and threads without one. */
  readonly getConnectionProjects: (
    scope: StudioScope,
    connectionId: string,
  ) => Effect.Effect<ReadonlyArray<string> | null, PortError>;
  /** Only what the person chose in this very thread. */
  readonly listConnectionChoices: (
    scope: StudioScope,
    chatId: string,
  ) => Effect.Effect<
    ReadonlyArray<{ readonly connectionId: string; readonly isOn: boolean }>,
    PortError
  >;
  readonly listConnectionAllowances: (
    scope: StudioScope,
    chatId: string,
  ) => Effect.Effect<
    ReadonlyArray<{
      readonly connectionId: string;
      readonly toolName: string;
      readonly fingerprint: string;
    }>,
    PortError
  >;
  readonly allowConnectionTool: (
    scope: StudioScope,
    input: {
      readonly chatId: string;
      readonly connectionId: string;
      readonly toolName: string;
      readonly fingerprint: string;
    },
  ) => Effect.Effect<void, PortError>;
  /** The person agreed, in this workspace, that Full access covers their apps. */
  readonly fullAccessMayUseApps: (scope: StudioScope) => Effect.Effect<boolean, PortError>;
}

/**
 * The run that asks, by main's own record of it. Remote apps don't care; a server on this
 * computer runs once for each project, and only for a run at work that may use apps.
 */
export interface UpstreamCaller {
  readonly workspaceId: string;
  readonly projectId: string | null;
  readonly runId: string;
  readonly isReadOnly: boolean;
  readonly isActive: () => boolean;
}

export interface UpstreamTarget {
  readonly accountId: string;
  readonly connectionId: string;
  readonly from: UpstreamCaller;
}

export type UpstreamAnswer =
  /** The app's own error is an answer too (`isError`). */
  | {
      readonly kind: "answered";
      readonly content: ReadonlyArray<Readonly<Record<string, unknown>>>;
      readonly structuredContent?: Readonly<Record<string, unknown>>;
      readonly isError: boolean;
    }
  /** Certain that the app never got the call. */
  | { readonly kind: "not_sent"; readonly error: "signed_out" | "unavailable" }
  /** The app may have done it. */
  | { readonly kind: "lost" };

/**
 * To `show` them, a list may be a few minutes old. A call is let through by it, so then it has to be
 * how things are now: unless the app would have told of a change, it is asked again once the call
 * began, which is at `since` (`nextMoment`).
 */
export type ToolListUse = "show" | { readonly since: number };

/** The apps themselves. */
export interface UpstreamPort {
  /**
   * What the app offers. Rejects when the app can't be reached. `null` when the answer is no longer
   * how things are, or from before the call: then it has to be asked again.
   */
  readonly listTools: (
    target: UpstreamTarget,
    signal: AbortSignal,
    use: ToolListUse,
  ) => Promise<ReadonlyArray<OfferedTool> | null>;
  /**
   * Sends the call once. Only a tool that Zeke's directory sorts as read may go out again after its
   * answer was lost. A rejection counts as `lost`. With any other sign-in than `signInId` it is
   * `not_sent`, looked at together with the token that goes out.
   *
   * Reaching the app can take a while. So `mayLeave` is asked in the very step in which the call
   * goes out, each time it does, and after a no nothing may: the answer is `not_sent`. Until it
   * said yes the call counts as one that never left. It is told what the app offers by the last list
   * that came, which may be newer than the one the call was checked by and not saved yet; `null`
   * when the app has said since that its tools changed, or nobody would have heard it say so.
   */
  readonly callTool: (
    call: UpstreamTarget & {
      readonly signInId: string | null;
      readonly tool: string;
      readonly arguments: Readonly<Record<string, unknown>>;
      readonly mayLeave: (offered?: ReadonlyArray<OfferedTool> | null) => boolean;
    },
    signal: AbortSignal,
  ) => Promise<UpstreamAnswer>;
  /** The run is over, and no longer counts as active. */
  readonly runEnded?: (runId: string) => void;
}

/** Where the last 30 days are kept. A failure here never holds up a call. */
export interface ConnectionActivityPort {
  /**
   * Without `finishedAt` the call is about to leave for the app; the next start takes such a line
   * for one nobody knows the outcome of. The arguments are for whoever words the details, and
   * must not be kept as they are.
   */
  readonly recordConnectionActivity: (
    scope: StudioScope,
    entry: ConnectionActivityEntry,
    args: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<unknown, PortError>;
  readonly finishConnectionActivity: (
    scope: StudioScope,
    end: {
      readonly activityId: string;
      readonly outcome: ConnectionActivityOutcome;
      readonly finishedAt: string;
      /** For a failure without an answer. */
      readonly details: ConnectionActivityEntry["details"];
    },
    answer: UpstreamAnswer | null,
  ) => Effect.Effect<unknown, PortError>;
}

/**
 * Which workspaces have their database open. Only Studio opens one, and `StudioStore` would open a
 * closed one for whoever asks, so Studio tells.
 */
export interface OpenWorkspacesPort {
  /** Also drops what the workspace kept about connections that went while it was closed. */
  readonly opened: (scope: StudioScope) => Effect.Effect<void>;
  readonly closing: (scope: StudioScope) => Effect.Effect<void>;
  /** Does `work` on the workspace's database, or fails when that is closed. One call at a time. */
  readonly inOpen: <A, E>(
    scope: StudioScope,
    work: Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | PortError>;
  /** The store has already taken it off every connection's list of projects. */
  readonly projectGone?: (scope: StudioScope, projectId: string) => Effect.Effect<void>;
}

export interface ConnectionPorts {
  readonly directory: ConnectionDirectoryPort;
  readonly upstream: UpstreamPort;
  readonly activity: ConnectionActivityPort;
  readonly workspaces: OpenWorkspacesPort;
}

/** What Studio gets of the person's connected apps: nothing while connections are off. */
export class StudioConnections extends Context.Service<
  StudioConnections,
  { readonly ports: ConnectionPorts | undefined }
>()("@zeke/desktop/StudioConnections") {}
