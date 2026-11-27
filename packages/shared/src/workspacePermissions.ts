import type { GrantableRole } from "./WorkspaceMembers.ts";
import type { WorkspaceRole } from "./Workspaces.ts";

/**
 * Who may do what in a workspace: the one table of permissions. `@zeke/db`
 * asks these functions in every operation on members and invites (a write
 * inside its transaction), so the server's answer is the rule; the desktop
 * window asks the same functions only to decide which buttons to show.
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
 * Guests' channel rules arrive with channels.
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
 * Whether this role may add agents to the workspace. Guests may not. There
 * are no agents yet; this records the rule for when agents arrive.
 */
export const canAddAgents = (role: WorkspaceRole) => role !== "guest";
