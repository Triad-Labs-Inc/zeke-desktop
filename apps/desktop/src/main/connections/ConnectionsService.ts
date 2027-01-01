import type { DesktopConnectionView } from "./connectionCatalog.ts";
import { Context, Data, Effect, Layer, type Redacted, Stream } from "effect";
import type {
  ConnectionImportResult,
  ConnectionImportReview,
  NativeConnectionDuplicate,
  OwnCopiesPlace,
} from "../../connectionImportsIpc.ts";
import type { DirectoryApp } from "../../connectionDirectory/directoryApp.ts";
import type {
  ActivityCursor,
  ConnectingTarget,
  ConnectingUpdate,
  ConnectionActivityEnd,
  ConnectionActivityPage,
  ConnectionRuleChange,
  ConnectionsStorage,
  LinkedAppChoice,
} from "../../connectionsIpc.ts";
import type {
  ConnectionProject,
  LocalServerDetails,
  LocalServerReviewed,
  LocalServerToReview,
  LocalValue,
} from "../../localServersIpc.ts";

/** The account and workspace main has selected, never what a window named. */
export interface ConnectionsScope {
  readonly accountId: string;
  readonly workspaceId: string;
}

/**
 * Why nothing was done. `gone`: no such connection, or attempt. `changed`: a
 * tool is not the one that was on the screen any more.
 */
export class ConnectionsFailure extends Data.TaggedError("ConnectionsFailure")<{
  readonly reason:
    | "gone"
    | "changed"
    | "setup_changed"
    | "unreachable"
    | "signed_out"
    | "limit"
    | "not_kept"
    | "not_saved";
}> {}

export type ConnectionsEvent = ConnectionsScope &
  (
    | {
        readonly kind: "connecting";
        readonly attemptId: string;
        readonly update: ConnectingUpdate;
      }
    | { readonly kind: "changed" }
    | { readonly kind: "activity_ended"; readonly end: ConnectionActivityEnd }
  );

type Doing<Value> = Effect.Effect<Value, ConnectionsFailure>;

/** Tools on this computer. Until the person said yes to a review, nothing of them starts. */
export interface LocalServerSettings {
  /** As it is shown, or `null` when the person closed the dialog. */
  chooseFolder(): Doing<string | null>;
  findValues(
    scope: ConnectionsScope,
    connectionId: string | null,
    names: ReadonlyArray<string>,
  ): Doing<ReadonlyArray<LocalValue>>;
  review(scope: ConnectionsScope, toReview: LocalServerToReview): Doing<LocalServerReviewed>;
  /** Answers once it is saved; it starts after that. `gone`: nobody has looked at this. */
  trust(
    scope: ConnectionsScope,
    reviewId: string,
    values: Redacted.Redacted<Readonly<Record<string, string>>>,
  ): Doing<
    | { readonly kind: "trusted"; readonly connection: DesktopConnectionView }
    | { readonly kind: "look_again"; readonly review: LocalServerReviewed }
  >;
  read(scope: ConnectionsScope, connectionId: string): Doing<LocalServerDetails>;
  stopStart(scope: ConnectionsScope, connectionId: string): Doing<void>;
  showScript(scope: ConnectionsScope, connectionId: string): Doing<void>;
}

/** What the person set up in their coding agents: read, and never changed. */
export interface AgentSetupImports {
  review(scope: ConnectionsScope): Doing<ConnectionImportReview>;
  /** Adds them without a sign-in and without trust, so nothing of them can run yet. */
  bringIn(
    scope: ConnectionsScope,
    candidateIds: ReadonlyArray<string>,
  ): Doing<ReadonlyArray<ConnectionImportResult>>;
  ownCopies(
    scope: ConnectionsScope,
    place: OwnCopiesPlace,
  ): Doing<ReadonlyArray<NativeConnectionDuplicate>>;
  /** `gone`: no answer of these named that file. */
  showFile(scope: ConnectionsScope, file: string): Doing<void>;
}

/** What Settings asks of the connections. It never answers with a sign-in. */
export class ConnectionsService extends Context.Service<
  ConnectionsService,
  {
    readonly isEnabled: Effect.Effect<boolean>;
    /** All of the account's, also those that don't work in the open workspace. */
    list(scope: ConnectionsScope): Doing<ReadonlyArray<DesktopConnectionView>>;
    read(scope: ConnectionsScope, connectionId: string): Doing<DesktopConnectionView>;
    storage(scope: ConnectionsScope): Doing<ConnectionsStorage>;
    /** The listed apps the person may connect. */
    readonly directory: Effect.Effect<ReadonlyArray<DirectoryApp>>;
    /** Returns once the attempt has begun; `events` says how it goes. */
    startConnecting(
      scope: ConnectionsScope,
      attemptId: string,
      target: ConnectingTarget,
    ): Doing<void>;
    openConnectingPage(scope: ConnectionsScope, attemptId: string): Doing<void>;
    /** Ends the attempt and forgets all it got; nothing happens when it is over. */
    cancelConnecting(scope: ConnectionsScope, attemptId: string): Effect.Effect<void>;
    /** Saves the app an attempt found. Fails with `changed` if a tool is another one by now. */
    addLinkedApp(
      scope: ConnectionsScope,
      attemptId: string,
      choice: LinkedAppChoice,
    ): Doing<DesktopConnectionView>;
    /**
     * A rule for one tool, which also counts as having looked at it, or for a
     * group, which ends the one-by-one rules in it. New and changed tools stay
     * blocked by a group's rule.
     */
    setRule(
      scope: ConnectionsScope,
      connectionId: string,
      change: ConnectionRuleChange,
    ): Doing<DesktopConnectionView>;
    /** `workspaceIds` are at least one, all of them the account's. */
    setWorkspaces(
      scope: ConnectionsScope,
      connectionId: string,
      workspaceIds: ReadonlyArray<string>,
    ): Doing<DesktopConnectionView>;
    setOnInNewThreads(
      scope: ConnectionsScope,
      connectionId: string,
      isOn: boolean,
    ): Doing<DesktopConnectionView>;
    setStillAsksInFullAccess(
      scope: ConnectionsScope,
      connectionId: string,
      isOn: boolean,
    ): Doing<DesktopConnectionView>;
    /** Tries to reach the app again, and answers how it is now. */
    tryAgain(scope: ConnectionsScope, connectionId: string): Doing<DesktopConnectionView>;
    disconnect(scope: ConnectionsScope, connectionId: string): Doing<void>;
    /** What agents did with it in the open workspace, newest first; `null` for the first page. */
    readActivity(
      scope: ConnectionsScope,
      connectionId: string,
      before: ActivityCursor | null,
    ): Doing<ConnectionActivityPage>;
    clearActivity(scope: ConnectionsScope, connectionId: string): Doing<void>;
    /** The open workspace's. */
    projects(scope: ConnectionsScope): Doing<ReadonlyArray<ConnectionProject>>;
    /**
     * Where in the open workspace it is used; `null` is everywhere. For a tool on this computer
     * it also grants the workspace, once the projects are saved.
     */
    setProjects(
      scope: ConnectionsScope,
      connectionId: string,
      projectIds: ReadonlyArray<string> | null,
    ): Doing<DesktopConnectionView>;
    readonly local: LocalServerSettings;
    readonly imports: AgentSetupImports;
    readonly events: Stream.Stream<ConnectionsEvent>;
  }
>()("@zeke/desktop/ConnectionsService") {
  /** Connections switched off: Settings shows nothing of them, and nothing else is asked. */
  static readonly off = Layer.sync(ConnectionsService, () => {
    const gone = Effect.fail(new ConnectionsFailure({ reason: "gone" }));
    return ConnectionsService.of({
      isEnabled: Effect.succeed(false),
      list: () => Effect.succeed([]),
      read: () => gone,
      storage: () => Effect.succeed("kept"),
      directory: Effect.succeed([]),
      startConnecting: () => gone,
      openConnectingPage: () => gone,
      cancelConnecting: () => Effect.void,
      addLinkedApp: () => gone,
      setRule: () => gone,
      setWorkspaces: () => gone,
      setOnInNewThreads: () => gone,
      setStillAsksInFullAccess: () => gone,
      tryAgain: () => gone,
      disconnect: () => gone,
      readActivity: () => gone,
      clearActivity: () => gone,
      projects: () => Effect.succeed([]),
      setProjects: () => gone,
      local: {
        chooseFolder: () => gone,
        findValues: () => gone,
        review: () => gone,
        trust: () => gone,
        read: () => gone,
        stopStart: () => gone,
        showScript: () => gone,
      },
      imports: {
        review: () => gone,
        bringIn: () => gone,
        ownCopies: () => gone,
        showFile: () => gone,
      },
      events: Stream.empty,
    });
  });
}

/** Tells the window. */
export class ConnectionsListener extends Context.Service<
  ConnectionsListener,
  { notify(event: ConnectionsEvent): Effect.Effect<void> }
>()("@zeke/desktop/ConnectionsListener") {}
