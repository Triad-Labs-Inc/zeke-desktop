import type { WorkspaceRole } from "@zeke/shared";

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
