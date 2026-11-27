import type { ChannelVisibility } from "./Channels.ts";
import type { GrantableRole } from "./WorkspaceMembers.ts";
import type { WorkspaceRole } from "./Workspaces.ts";

/**
 * Who may do what in a workspace: the one table of permissions. `@zeke/db`
 * asks these functions in every operation on members, invites, channels and
 * messages (a write inside its transaction), so the server's answer is the
 * rule; the desktop window asks the same functions only to decide which buttons to show.
 *
 * This file imports nothing at runtime (the imports above are types and are
 * erased), so the window can use it without bundling Effect.
 *
 * The rules, in plain words:
 *
 * - Every workspace has exactly one owner. Nobody can change or remove the
 *   owner, ownership is never transferred, and no invite makes an owner.
 * - The owner and admins run the workspace: they invite members and guests,
 *   see and revoke invite links, move people between member and guest,
 *   remove members and guests, and set or clear a guest's end date.
 * - Only the owner makes, changes or removes admins, and only the owner can
 *   create an admin invite link.
 * - Members and guests run nothing. Everyone can see the members list.
 * - Anyone but the owner can leave. Nobody changes their own role or removes
 *   themselves through the member routes; leaving is its own action.
 *
 * Channels:
 *
 * - Every workspace has a "general" channel that every owner, admin and
 *   member is in. Nobody leaves it, renames it or is removed from it, except
 *   that a guest added to it can be removed.
 * - Owners, admins and members create channels, browse the public ones and
 *   join them. A private channel is seen only by the people in it, owners
 *   and admins included.
 * - Guests see only the channels they were added to, create none, browse
 *   none, join none themselves, and add nobody. Only an owner or admin who
 *   is in a channel adds a guest to it.
 * - Anyone in a channel but a guest can add people to it. Anyone can leave a
 *   channel but "general".
 * - Whoever created a channel, and owners and admins who are in it, rename
 *   it and remove people from it.
 *
 * Messages:
 *
 * - Whoever is in a channel reads and posts in it, guests included.
 * - An owner, admin or member who sees a public channel without being in it
 *   reads it, and joins it to post.
 */

/**
 * The roles an invite link or a role change can give: every role but
 * `owner`. The `GrantableRole` Schema in `WorkspaceMembers.ts` and the
 * `workspace_invites.role` column in `packages/db/src/schema.ts` are built
 * from this list; that table's CHECK constraint spells it out again in SQL.
 * Change the two together.
 */
export const grantableRoles = ["admin", "member", "guest"] as const;

/** A person in a workspace, as the permission checks need them. */
export interface PersonInWorkspace {
  readonly userId: string;
  readonly role: WorkspaceRole;
}

const runsWorkspace = (role: WorkspaceRole) => role === "owner" || role === "admin";

/** Renaming the workspace is the owner's alone. */
export const canRenameWorkspace = (role: WorkspaceRole) => role === "owner";

/** Everyone in the workspace, guests included, can see who is in it. */
export const canSeeMembers = (_role: WorkspaceRole) => true;

/**
 * Whether this role manages people at all: changing roles, removing people
 * and setting end dates. A `true` here still depends on who the target is;
 * see {@link canChangeMemberRole} and the functions below it.
 */
export const canManageMembers = (role: WorkspaceRole) => runsWorkspace(role);

/** Seeing the live invite links and revoking any of them. */
export const canManageInvites = (role: WorkspaceRole) => runsWorkspace(role);

/**
 * Creating an invite link that gives `inviteRole`. Admin links are the
 * owner's alone; member and guest links are for the owner and admins. No
 * link gives `owner`: the type leaves it out, and so do the request Schema
 * and the database's CHECK constraint.
 */
export const canCreateInvite = (role: WorkspaceRole, inviteRole: GrantableRole) =>
  inviteRole === "admin" ? role === "owner" : runsWorkspace(role);

/**
 * Whether an invite giving `inviteRole` is spent by its first use. A member
 * link is for passing around a team and works until it expires or is
 * revoked; a guest or admin link is for one person.
 */
export const isSingleUseInvite = (inviteRole: GrantableRole) => inviteRole !== "member";

/**
 * `actor` changing `target`'s role to `newRole`.
 *
 * Nobody changes their own role or the owner's, and nobody is made owner.
 * Making, changing or unmaking an admin is the owner's alone. Moving someone
 * between member and guest is for the owner and admins.
 */
export const canChangeMemberRole = (input: {
  readonly actor: PersonInWorkspace;
  readonly target: PersonInWorkspace;
  readonly newRole: WorkspaceRole;
}) => {
  const { actor, target, newRole } = input;
  if (actor.userId === target.userId) return false;
  if (target.role === "owner" || newRole === "owner") return false;
  if (target.role === "admin" || newRole === "admin") return actor.role === "owner";
  return runsWorkspace(actor.role);
};

/**
 * `actor` removing `target` from the workspace. Nobody removes the owner or
 * themselves; only the owner removes an admin; the owner and admins remove
 * members and guests.
 */
export const canRemoveMember = (input: {
  readonly actor: PersonInWorkspace;
  readonly target: PersonInWorkspace;
}) => {
  const { actor, target } = input;
  if (actor.userId === target.userId) return false;
  if (target.role === "owner") return false;
  if (target.role === "admin") return actor.role === "owner";
  return runsWorkspace(actor.role);
};

/**
 * `actor` setting or clearing the date `target`'s access ends. Only a guest
 * has one, and the owner and admins set it.
 */
export const canSetGuestAccessEnd = (input: {
  readonly actor: PersonInWorkspace;
  readonly target: PersonInWorkspace;
}) => {
  const { actor, target } = input;
  if (actor.userId === target.userId) return false;
  return target.role === "guest" && runsWorkspace(actor.role);
};

/** Anyone but the owner can leave; a workspace always keeps its owner. */
export const canLeaveWorkspace = (role: WorkspaceRole) => role !== "owner";

/**
 * A person acting on a channel, as the channel checks need them: their
 * workspace role, whether they are in the channel, and whether they created
 * it. The window's `Channel` view carries the last two.
 */
export interface PersonInChannel {
  readonly role: WorkspaceRole;
  readonly isInChannel: boolean;
  readonly isCreator: boolean;
}

/**
 * Whether a person with this role is always in the workspace's "general"
 * channel: every role but guest. `@zeke/db` adds them to it when they join
 * the workspace or stop being a guest; a guest is in it only if someone
 * added them.
 */
export const isAlwaysInGeneral = (role: WorkspaceRole) => role !== "guest";

/** Creating a channel: anyone but a guest. */
export const canCreateChannels = (role: WorkspaceRole) => role !== "guest";

/** Listing the workspace's public channels, to browse them: anyone but a guest. */
export const canBrowseChannels = (role: WorkspaceRole) => role !== "guest";

/**
 * Seeing a channel at all: whoever is in it, and for a public channel anyone
 * but a guest. A private channel is invisible to everyone else, owners and
 * admins included.
 */
export const canSeeChannel = (input: {
  readonly role: WorkspaceRole;
  readonly visibility: ChannelVisibility;
  readonly isInChannel: boolean;
}) => input.isInChannel || (input.visibility === "public" && input.role !== "guest");

/**
 * Joining a channel by oneself: a public channel, anyone but a guest.
 * Nobody joins a private channel by themselves; someone in it adds them.
 */
export const canJoinChannel = (input: {
  readonly role: WorkspaceRole;
  readonly visibility: ChannelVisibility;
}) => input.visibility === "public" && input.role !== "guest";

/**
 * `actor` adding a person whose workspace role is `targetRole` to a channel,
 * public or private. The actor must be in the channel and not a guest, and
 * only an owner or admin adds a guest.
 */
export const canAddToChannel = (input: {
  readonly actor: Pick<PersonInChannel, "role" | "isInChannel">;
  readonly targetRole: WorkspaceRole;
}) => {
  const { actor, targetRole } = input;
  if (!actor.isInChannel || actor.role === "guest") return false;
  return targetRole === "guest" ? runsWorkspace(actor.role) : true;
};

/** Leaving a channel: anyone, but nobody leaves "general". */
export const canLeaveChannel = (input: { readonly isGeneral: boolean }) => !input.isGeneral;

/** Whether `actor` runs this channel: in it, not a guest, and its creator, an owner or an admin. */
const runsChannel = (actor: PersonInChannel) =>
  actor.isInChannel && actor.role !== "guest" && (actor.isCreator || runsWorkspace(actor.role));

/** Renaming a channel: whoever runs it ({@link runsChannel}), and never "general". */
export const canRenameChannel = (input: {
  readonly actor: PersonInChannel;
  readonly isGeneral: boolean;
}) => !input.isGeneral && runsChannel(input.actor);

/**
 * `actor` removing `target` from a channel. Whoever runs the channel
 * ({@link runsChannel}) removes anyone else; leaving is its own action. In
 * "general" only a guest can be removed, because every owner, admin and
 * member is always in it.
 */
export const canRemoveFromChannel = (input: {
  readonly actor: PersonInChannel & { readonly userId: string };
  readonly target: PersonInWorkspace;
  readonly isGeneral: boolean;
}) => {
  const { actor, target, isGeneral } = input;
  if (actor.userId === target.userId) return false;
  if (isGeneral && isAlwaysInGeneral(target.role)) return false;
  return runsChannel(actor);
};

/**
 * Reading a channel's messages. Today it is the same answer as
 * {@link canSeeChannel}: whoever is in the channel, and for a public channel
 * anyone but a guest. It is its own rule so the two can differ later.
 */
export const canReadChannel = (input: {
  readonly role: WorkspaceRole;
  readonly visibility: ChannelVisibility;
  readonly isInChannel: boolean;
}) => input.isInChannel || (input.visibility === "public" && input.role !== "guest");

/**
 * Posting a message in a channel: whoever is in it, whatever their role.
 * Someone who only sees a public channel joins it first.
 */
export const canPostInChannel = (input: { readonly isInChannel: boolean }) => input.isInChannel;

/**
 * Whether this role may add agents to the workspace: guests may not. It is
 * recorded ahead of use on purpose, before agents exist.
 */
export const canAddAgents = (role: WorkspaceRole) => role !== "guest";
