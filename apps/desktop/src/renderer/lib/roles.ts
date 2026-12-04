import type { GrantableRole, WorkspaceRole } from "@zeke/shared";

/** The order invite forms offer roles in: the everyday one first. */
export const inviteRoleOrder: ReadonlyArray<GrantableRole> = ["member", "guest", "admin"];

/** A role in plain words, as a label. */
export const roleName: Record<WorkspaceRole, string> = {
  owner: "Owner",
  admin: "Admin",
  member: "Member",
  guest: "Guest",
};

/** A role in a sentence: "Join it as a member". */
export const roleInSentence: Record<WorkspaceRole, string> = {
  owner: "the owner",
  admin: "an admin",
  member: "a member",
  guest: "a guest",
};
