import { Schema } from "effect";
import { ConversationPerson, ConversationSlackPerson } from "./Channels.ts";
import { currentUserPath } from "./CurrentUser.ts";
import { workspacePath } from "./Workspaces.ts";

/**
 * Connected agents in Settings: the apps outside Zeke, such as Claude Code,
 * that act as the signed-in person. Every route here is the person's own,
 * by their session; one of another person's connections is
 * {@link ConnectedAgentNotFound}. A server without the feature, or with it
 * off, answers its ordinary 404 for all of them.
 */

/** `GET`: the person's {@link ConnectedAgents}. */
export const connectedAgentsPath = `${currentUserPath}/connected-agents`;

/**
 * `GET`: {@link ConnectedAgentDetails}. `PATCH`
 * ({@link SetConnectedAgentAccessRequest}): sending and editing, answered with
 * {@link ConnectedAgentSaved}. `DELETE`: disconnects it
 * ({@link ConnectedAgentEnded}).
 */
export const connectedAgentPath = (agentId: string) =>
  `${connectedAgentsPath}/${encodeURIComponent(agentId)}`;

/** `PUT` ({@link SetConnectedAgentWorkspacesRequest}): where it works, answered with {@link ConnectedAgentSaved}. */
export const connectedAgentWorkspacesPath = (agentId: string) =>
  `${connectedAgentPath(agentId)}/workspaces`;

/** `PUT` opens one DM to it, `DELETE` closes it: {@link ConnectedAgentDmSaved}. */
export const connectedAgentDmPath = (
  agentId: string,
  workspaceId: string,
  conversationId: string,
) =>
  `${connectedAgentWorkspacesPath(agentId)}/${encodeURIComponent(workspaceId)}/dms/${encodeURIComponent(conversationId)}`;

/**
 * The workspace's own switch, for its owners and admins: `GET` reads it and
 * `PATCH` ({@link SetWorkspaceConnectedAgentsRequest}) sets it, both
 * answered with {@link WorkspaceConnectedAgents}.
 */
export const workspaceConnectedAgentsPath = (workspaceId: string) =>
  `${workspacePath(workspaceId)}/connected-agents`;

/** One of the person's workspaces, as a connected agent reaches it. */
export const ConnectedAgentWorkspace = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  /** An owner or admin turned connected agents off there: it does not work, whatever is saved. */
  turnedOff: Schema.Boolean,
  allowed: Schema.Boolean,
  /** It worked there until connected agents were turned off: only the person may allow it again. */
  mustAllowAgain: Schema.Boolean,
});

export type ConnectedAgentWorkspace = typeof ConnectedAgentWorkspace.Type;

export const ConnectedAgent = Schema.Struct({
  id: Schema.String,
  /** A name fit to show; an app that may not use its own is "Unverified app". */
  name: Schema.String,
  /**
   * `known`: Zeke knows this app. `published`: the owner of `host` says it is
   * theirs, which says nothing about its name. `self-registered`: nothing is
   * known.
   */
  verified: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("known") }),
    Schema.Struct({ kind: Schema.Literal("published"), host: Schema.String }),
    Schema.Struct({ kind: Schema.Literal("self-registered") }),
  ]),
  canSend: Schema.Boolean,
  canEdit: Schema.Boolean,
  /** All the person's workspaces, those they join later too. */
  allWorkspaces: Schema.Boolean,
  connectedAt: Schema.DateTimeUtcFromString,
  lastUsedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  /** What this says of where it works and what it may do, to send back with a choice of workspaces. */
  seen: Schema.String,
  /** What this says of where it works, to send back when turning on sending or editing. */
  placesSeen: Schema.String,
  /** Every workspace the person is in, oldest first. */
  workspaces: Schema.Array(ConnectedAgentWorkspace),
});

export type ConnectedAgent = typeof ConnectedAgent.Type;

export const ConnectedAgents = Schema.TaggedStruct("ConnectedAgents", {
  /**
   * The address an app is given to connect to this server. People paste it
   * into a terminal, so nothing a shell could read as more than an address.
   */
  address: Schema.String.check(Schema.isPattern(/^https?:\/\/[a-zA-Z0-9.:[\]-]+\/mcp$/)),
  /** Last used first. */
  agents: Schema.Array(ConnectedAgent),
});

export type ConnectedAgents = typeof ConnectedAgents.Type;

/** One DM the person could open to an agent. */
export const ConnectedAgentDm = Schema.Struct({
  id: Schema.String,
  people: Schema.Array(ConversationPerson),
  slackPeople: Schema.Array(ConversationSlackPerson),
  isOpen: Schema.Boolean,
});

export type ConnectedAgentDm = typeof ConnectedAgentDm.Type;

export const ConnectedAgentDetails = Schema.TaggedStruct("ConnectedAgentDetails", {
  agent: ConnectedAgent,
  /** The person's DMs in each workspace where it works now. */
  dms: Schema.Array(
    Schema.Struct({ workspaceId: Schema.String, conversations: Schema.Array(ConnectedAgentDm) }),
  ),
});

export type ConnectedAgentDetails = typeof ConnectedAgentDetails.Type;

export const ConnectedAgentSaved = Schema.TaggedStruct("ConnectedAgentSaved", {
  agent: ConnectedAgent,
});

export type ConnectedAgentSaved = typeof ConnectedAgentSaved.Type;

export const ConnectedAgentDmSaved = Schema.TaggedStruct("ConnectedAgentDmSaved", {
  isOpen: Schema.Boolean,
});

export type ConnectedAgentDmSaved = typeof ConnectedAgentDmSaved.Type;

export const ConnectedAgentEnded = Schema.TaggedStruct("ConnectedAgentEnded", {});

export type ConnectedAgentEnded = typeof ConnectedAgentEnded.Type;

/** What is left out stays. */
export const SetConnectedAgentAccessRequest = Schema.Struct({
  canSend: Schema.optionalKey(Schema.Boolean),
  canEdit: Schema.optionalKey(Schema.Boolean),
  /**
   * The `placesSeen` of the {@link ConnectedAgent} on screen. Turning one on
   * is refused once it works somewhere the person was not shown.
   */
  placesSeen: Schema.String,
});

export type SetConnectedAgentAccessRequest = typeof SetConnectedAgentAccessRequest.Type;

const workspaceIds = Schema.Array(Schema.String).check(Schema.isMaxLength(1_000));

export const SetConnectedAgentWorkspacesRequest = Schema.Struct({
  /** `all`, or the ids of the ones picked; left out, the choice stays. */
  workspaces: Schema.optionalKey(Schema.Union([Schema.Literal("all"), workspaceIds])),
  /**
   * The ids the person allowed again themselves. Picking one that must be
   * allowed again without naming it here is refused, so a page that is out
   * of date never allows it for them.
   */
  allowAgain: workspaceIds,
  /**
   * The `seen` of the {@link ConnectedAgent} on screen when they chose. The
   * choice is refused once that is out of date.
   */
  seen: Schema.String,
});

export type SetConnectedAgentWorkspacesRequest = typeof SetConnectedAgentWorkspacesRequest.Type;

export const SetWorkspaceConnectedAgentsRequest = Schema.Union([
  Schema.Struct({ enabled: Schema.Literal(true) }),
  Schema.Struct({
    enabled: Schema.Literal(false),
    /**
     * How many people the admin was told use one. Turning off is refused once
     * there are more, so it stops nobody the admin was not told of.
     */
    people: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
]);

export type SetWorkspaceConnectedAgentsRequest = typeof SetWorkspaceConnectedAgentsRequest.Type;

export const WorkspaceConnectedAgents = Schema.TaggedStruct("WorkspaceConnectedAgents", {
  enabled: Schema.Boolean,
  /** How many people have an agent that works there. Never who, which, or what it reads. */
  people: Schema.Int,
});

export type WorkspaceConnectedAgents = typeof WorkspaceConnectedAgents.Type;

/** The connection has ended, or was never this person's: the server answers 404 for both. */
export class ConnectedAgentNotFound extends Schema.TaggedError<
  ConnectedAgentNotFound,
  { readonly brand: unique symbol }
>()("ConnectedAgentNotFound", { message: Schema.String }) {}

/**
 * The choice was made from what is no longer so: connected agents were turned
 * off or on again in a workspace, or the person changed the agent elsewhere.
 * The server answers 409, and changed nothing.
 */
export class ConnectedAgentWorkspaceChanged extends Schema.TaggedError<
  ConnectedAgentWorkspaceChanged,
  { readonly brand: unique symbol }
>()("ConnectedAgentWorkspaceChanged", { message: Schema.String }) {}
