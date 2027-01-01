import type {
  ConnectionActivityEntry,
  ConnectionActivityOutcome,
  ConnectionRules,
  ConnectionStatus,
  ConnectionToolGroup,
  StudioScope,
} from "@zeke/shared";
import type { Effect } from "effect";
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
  /** The workspaces it may be used in. */
  readonly workspaceIds: ReadonlyArray<string>;
  readonly rules: ConnectionRules;
  readonly isOnInNewThreads: boolean;
  readonly stillAsksInFullAccess: boolean;
  /** The fingerprint of each tool the person has seen as it is, by its name. */
  readonly acceptedTools: Readonly<Record<string, string>>;
  /** How Zeke calls and sorts the app's tools. */
  readonly catalog: ReadonlyArray<{
    readonly name: string;
    readonly title: string;
    readonly group: ConnectionToolGroup;
  }>;
}

/** Everything the person decided. Read again for each call, so it must answer from this computer. */
export interface ConnectionDirectoryPort {
  readonly list: (accountId: string) => Effect.Effect<ReadonlyArray<ConnectedApp>, PortError>;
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

export interface UpstreamTarget {
  readonly accountId: string;
  readonly connectionId: string;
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

/** The apps themselves. */
export interface UpstreamPort {
  /**
   * What the app offers now. Asked before each call, so it answers from the open session's own
   * list, and goes to the app only when there is none. Rejects when the app can't be reached.
   */
  readonly listTools: (
    target: UpstreamTarget,
    signal: AbortSignal,
  ) => Promise<ReadonlyArray<OfferedTool>>;
  /**
   * Sends the call once, never again by itself. A rejection counts as `lost`. With any other
   * sign-in than `signInId` it is `not_sent`, looked at together with the token that goes out.
   *
   * Reaching the app can take a while. So `mayLeave` is asked in the very step in which the call
   * goes out, each time it does, and after a no nothing may: the answer is `not_sent`. Until it
   * said yes the call counts as one that never left.
   */
  readonly callTool: (
    call: UpstreamTarget & {
      readonly signInId: string | null;
      readonly tool: string;
      readonly arguments: Readonly<Record<string, unknown>>;
      readonly mayLeave: () => boolean;
    },
    signal: AbortSignal,
  ) => Promise<UpstreamAnswer>;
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
    },
    answer: UpstreamAnswer | null,
  ) => Effect.Effect<unknown, PortError>;
}

export interface ConnectionPorts {
  readonly directory: ConnectionDirectoryPort;
  readonly upstream: UpstreamPort;
  readonly activity: ConnectionActivityPort;
}
