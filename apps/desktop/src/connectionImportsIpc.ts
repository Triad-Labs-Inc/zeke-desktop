import type { StudioProvider } from "@zeke/shared";
import { connectionLimits } from "@zeke/shared/connectionRules";
import type { ConnectionsAnswer } from "./connectionsIpc.ts";

/**
 * The part of the connections' IPC that is about what the person set up in their coding agents.
 * Main reads those settings and never writes them. The window gets the names of what was left
 * out, never a value.
 */
export const ConnectionImportsIpcChannel = {
  reviewAgentSetups: "connections:import-review",
  bringInFromAgents: "connections:import-add",
  findOwnCopies: "connections:import-own-copies",
  showAgentSetup: "connections:import-show-file",
} as const;

/** One place in an agent's own setup. Zeke never changes it. */
export interface ConnectionImportSource {
  readonly provider: StudioProvider;
  /** `user` counts in every folder; `project` in one the person linked. */
  readonly level: "user" | "project";
  /** `null` with a `codebaseId` for a folder linked to Personal. */
  readonly projectId: string | null;
  readonly codebaseId: string | null;
  /** The settings file as it is shown, such as `~/.claude.json`. */
  readonly file: string;
  /** What it is called there. */
  readonly name: string;
  /** Turned off there. */
  readonly isOff: boolean;
}

export interface ConnectionImportLeftOut {
  readonly kind:
    /** A header's value, or a command that makes one. */
    | "header"
    /** The user name and password inside an address. */
    | "address_sign_in"
    | "address_part"
    /** A sign-in setting, such as an OAuth client of the person's own. */
    | "sign_in_setting"
    /** The value of an environment variable that is written in the agent's file. */
    | "environment_value"
    | "argument"
    | "command"
    | "folder"
    /** The agent fills this in from a variable or a file, which Zeke doesn't read. */
    | "reference";
  /** `null` when it has no name, or one that may be secret itself. */
  readonly name: string | null;
}

/** The safe parts. A missing address, command or folder is `null`. */
export type ConnectionImportServer =
  /** A part of the path that was left out reads as `…`. */
  | { readonly _tag: "remote"; readonly url: string | null }
  | {
      readonly _tag: "local";
      readonly command: string | null;
      /** `text` is what may be shown: all of it, or only `--api-key=` when the rest was left out. */
      readonly args: ReadonlyArray<{ readonly text: string; readonly isLeftOut: boolean }>;
      readonly folder: string | null;
      readonly environmentNames: ReadonlyArray<string>;
    };

export type ConnectionImportBlocker =
  /** Its version isn't fixed, so what runs can change by itself. */
  | "unpinned_package"
  /** Another rule for local commands says no. */
  | "command_not_allowed"
  /** A script in the command itself, for a shell or an interpreter. Its text is never shown. */
  | "shell_command"
  /** SSE, WebSocket, or an address without saying which. */
  | "unsupported_transport"
  /** `http` to another computer. */
  | "insecure_address"
  /** The agent runs it on another computer. */
  | "runs_elsewhere"
  /** It is set up for everywhere, and off in every project. */
  | "off_in_projects"
  | "invalid_entry";

export type ConnectionImportNeed =
  /** After it is added: a browser sign-in. */
  | "sign_in"
  /** After it is added: the person looks at the command and trusts it. */
  | "trust"
  /** After it is added: variables whose values were only in the agent's file. */
  | "environment"
  /** Before: something was left out that it can't work without, so the person fills in the form. */
  | "values"
  /** Before: it works from a folder that nothing names. */
  | "folder";

/** One app or local tool, however many agents have it. */
export interface ConnectionImportCandidate {
  /** Good only for the setup as it was read: after any change there it names nothing. */
  readonly candidateId: string;
  readonly name: string;
  readonly sources: ReadonlyArray<ConnectionImportSource>;
  /** The only projects it would come in for; `null` for everywhere. */
  readonly projectIds: ReadonlyArray<string> | null;
  readonly server: ConnectionImportServer;
  readonly leftOut: ReadonlyArray<ConnectionImportLeftOut>;
  readonly needs: ReadonlyArray<ConnectionImportNeed>;
  readonly blockedBy: ReadonlyArray<ConnectionImportBlocker>;
  /** The same one in Zeke, in this workspace or not. */
  readonly existing: { readonly connectionId: string; readonly isInWorkspace: boolean } | null;
  /** The entry in Zeke's directory with exactly this address. */
  readonly appId: string | null;
  /** That address is the one where the app itself refuses changes. */
  readonly isReadOnly: boolean;
  /** Whether `bringInFromAgents` takes it as it is. */
  readonly canImport: boolean;
}

/** Why one file could not be read. The others were. */
export interface ConnectionImportProblem {
  /** `null` when it is about the project's folder. */
  readonly provider: StudioProvider | null;
  readonly file: string;
  readonly problem:
    | "unreadable"
    | "too_large"
    /** Not the format its agent reads. */
    | "broken"
    /** A link that leads out of the project's folder. */
    | "outside_project"
    /** Only the first ones were read. */
    | "too_many_servers"
    /** The project's folder is not where it was linked. */
    | "folder_moved";
}

/** Nothing in it ever holds a secret: what looked like one was left out where it was read. */
export interface ConnectionImportReview {
  readonly candidates: ReadonlyArray<ConnectionImportCandidate>;
  readonly problems: ReadonlyArray<ConnectionImportProblem>;
}

/** What became of one pick. */
export type ConnectionImportResult =
  | {
      readonly _tag: "added";
      readonly candidateId: string;
      readonly connectionId: string;
      readonly needs: ReadonlyArray<ConnectionImportNeed>;
    }
  | {
      readonly _tag: "refused";
      readonly candidateId: string;
      readonly reason:
        /** The agent's setup is not what the person looked at any more. Look again. */
        "changed" | "already_connected" | "blocked" | "incomplete" | "limit_reached" | "failed";
    };

/** An app that an agent also has by itself, where Zeke's rules don't count. */
export interface NativeConnectionDuplicate {
  readonly connectionId: string;
  readonly source: ConnectionImportSource;
}

export const connectionImportLimits = {
  /** As many as there can be connections, so a second round could add no more. */
  maxPicks: connectionLimits.maxConnections,
  maxServersPerFile: 200,
  /** Entries that only turn a server on or off, and servers past the first ones, in all projects. */
  maxSwitchesPerFile: 5_000,
} as const;

/** Where to look for apps that an agent also has by itself. */
export type OwnCopiesPlace =
  /** What the thread's agent has in the folder it works in, which main finds. */
  | { readonly kind: "thread"; readonly provider: StudioProvider; readonly chatId: string }
  /** The same for one that isn't started yet; `codebaseId` may be one linked to Personal. */
  | {
      readonly kind: "new_thread";
      readonly provider: StudioProvider;
      readonly projectId: string | null;
      readonly codebaseId: string | null;
    }
  /** One connection, in any agent and any of the workspace's folders. */
  | { readonly kind: "connection"; readonly connectionId: string };

/** What `window.zeke` offers for apps that agents have already. */
export interface ConnectionImportsZekeApi {
  /** Reads the agents' settings now. It starts nothing, and keeps nothing of them. */
  reviewAgentSetups(
    accountId: string,
    workspaceId: string,
  ): Promise<ConnectionsAnswer<ConnectionImportReview>>;
  /** Adds these, if they are still what the review showed. None of them starts or signs in. */
  bringInFromAgents(
    accountId: string,
    workspaceId: string,
    candidateIds: ReadonlyArray<string>,
  ): Promise<ConnectionsAnswer<ReadonlyArray<ConnectionImportResult>>>;
  findOwnCopies(
    accountId: string,
    workspaceId: string,
    place: OwnCopiesPlace,
  ): Promise<ConnectionsAnswer<ReadonlyArray<NativeConnectionDuplicate>>>;
  /** Shows a settings file in its folder; only one that main named before. */
  showAgentSetup(
    accountId: string,
    workspaceId: string,
    file: string,
  ): Promise<ConnectionsAnswer<null>>;
}
