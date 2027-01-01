import type { LocalCommandRefusal } from "@zeke/shared/localServerCommandLine";
import type { ConnectionEncoded, ConnectionsAnswer } from "./connectionsIpc.ts";

/**
 * The part of the connections' IPC that is about programs on this computer. What the window
 * sends is only ever something to look at: main keeps what it reviewed, and starts that. A
 * variable's value goes to main once, and nothing here ever brings one back.
 */
export const LocalServersIpcChannel = {
  getConnectionProjects: "connections:get-projects",
  setConnectionProjects: "connections:set-projects",
  chooseLocalFolder: "connections:local-choose-folder",
  findLocalValues: "connections:local-find-values",
  reviewLocalServer: "connections:local-review",
  trustLocalServer: "connections:local-trust",
  readLocalServer: "connections:local-read",
  stopLocalServerStart: "connections:local-stop-start",
  showLocalScript: "connections:local-show-script",
} as const;

/** A project of the open workspace. */
export interface ConnectionProject {
  readonly projectId: string;
  readonly name: string;
}

/** What the person typed. */
export interface LocalServerDraft {
  readonly name: string;
  readonly commandLine: string;
  /** May begin with `~`. */
  readonly folder: string;
  readonly environmentNames: ReadonlyArray<string>;
}

/** What to review: a new one with the projects it is for, or another command for one there is. */
export type LocalServerToReview = LocalServerDraft &
  (
    | { readonly kind: "new"; readonly projectIds: ReadonlyArray<string> | null }
    | { readonly kind: "change"; readonly connectionId: string }
  );

/** `kept`: typed before, and saved. `found`: this computer has one. */
export interface LocalValue {
  readonly name: string;
  readonly source: "kept" | "found" | "missing";
  /** Zeke may save one that is typed. Never a sign-in of GitHub or an agent. */
  readonly mayKeep: boolean;
}

/** Exactly what will run, as text to read. */
export interface LocalServerSheet {
  readonly program: string;
  /** What the program itself is started by, if it is a script: each file, in order. */
  readonly interpreters: ReadonlyArray<string>;
  /** The files of the command that the program runs, each with where a link leads. */
  readonly scripts: ReadonlyArray<string>;
  /** Packages it downloads, with their versions. */
  readonly packages: ReadonlyArray<string>;
  /** Everything after the program, without a script that comes first. */
  readonly options: string;
  readonly folder: string;
}

export type LocalServerReviewed =
  | {
      readonly kind: "ready";
      /** Goes back with the person's yes. */
      readonly reviewId: string;
      readonly name: string;
      readonly sheet: LocalServerSheet;
      readonly values: ReadonlyArray<LocalValue>;
      /** The names of its projects, or `null` for all of them. */
      readonly projects: ReadonlyArray<string> | null;
    }
  | { readonly kind: "refused"; readonly refusal: LocalCommandRefusal };

/** Something changed between the look and the yes: here it is to look at again. */
export type LocalServerTrusted =
  | { readonly kind: "trusted"; readonly connection: ConnectionEncoded }
  | { readonly kind: "look_again"; readonly review: LocalServerReviewed };

/** One line of "You trusted" beside "Now". */
export interface LocalServerDifference {
  readonly what: "program" | "interpreter" | "script" | "options" | "folder" | "values";
  readonly before: string;
  readonly now: string;
  /**
   * When a file with other contents was last written. Then `before` and `now` are the same: its
   * path, or nothing where there is only one it could be.
   */
  readonly editedAt: string | null;
}

/** Why it isn't running, when it should be. */
export interface LocalServerTrouble {
  readonly reason: "missing_environment" | "not_started" | "keeps_failing";
  /** The variables without a value. */
  readonly names: ReadonlyArray<string>;
  /** The program's own last words. */
  readonly detail: string | null;
}

export interface LocalServerDetails {
  readonly draft: LocalServerDraft;
  readonly values: ReadonlyArray<LocalValue>;
  readonly isStarting: boolean;
  /** Whether it ever said what it offers, as far as Zeke knows. */
  readonly hasListed: boolean;
  readonly trouble: LocalServerTrouble | null;
  /** Set while it waits for the person's yes. */
  readonly untrusted: {
    /** `null` when it can't be trusted as it is; `refusal` says why. */
    readonly reviewId: string | null;
    readonly refusal: LocalCommandRefusal | null;
    readonly trustedAt: string | null;
    readonly changedAt: string | null;
    readonly differences: ReadonlyArray<LocalServerDifference>;
    readonly sheet: LocalServerSheet | null;
  } | null;
  readonly hasScript: boolean;
}

/** What `window.zeke` offers for tools on this computer, and for the projects of any app. */
export interface LocalServersZekeApi {
  getConnectionProjects(
    accountId: string,
    workspaceId: string,
  ): Promise<ConnectionsAnswer<ReadonlyArray<ConnectionProject>>>;
  /** The projects of the open workspace an app works in; `null` for all, and threads without one. */
  setConnectionProjects(
    accountId: string,
    workspaceId: string,
    connectionId: string,
    projectIds: ReadonlyArray<string> | null,
  ): Promise<ConnectionsAnswer<ConnectionEncoded>>;
  /** The system's own dialog. `null` when the person closed it. */
  chooseLocalFolder(
    accountId: string,
    workspaceId: string,
  ): Promise<ConnectionsAnswer<string | null>>;
  findLocalValues(
    accountId: string,
    workspaceId: string,
    connectionId: string | null,
    names: ReadonlyArray<string>,
  ): Promise<ConnectionsAnswer<ReadonlyArray<LocalValue>>>;
  /** Looks at the files, and starts nothing. */
  reviewLocalServer(
    accountId: string,
    workspaceId: string,
    toReview: LocalServerToReview,
  ): Promise<ConnectionsAnswer<LocalServerReviewed>>;
  /** The person's yes to a review, with the values they typed. Main starts it then. */
  trustLocalServer(
    accountId: string,
    workspaceId: string,
    reviewId: string,
    values: Readonly<Record<string, string>>,
  ): Promise<ConnectionsAnswer<LocalServerTrusted>>;
  readLocalServer(
    accountId: string,
    workspaceId: string,
    connectionId: string,
  ): Promise<ConnectionsAnswer<LocalServerDetails>>;
  stopLocalServerStart(
    accountId: string,
    workspaceId: string,
    connectionId: string,
  ): Promise<ConnectionsAnswer<null>>;
  /** Shows the script in its folder. Opening it could run it. */
  showLocalScript(
    accountId: string,
    workspaceId: string,
    connectionId: string,
  ): Promise<ConnectionsAnswer<null>>;
}
