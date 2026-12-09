import type { GrantableRole, WorkspaceRole } from "./wire.ts";

/** A role as a row's subtitle. */
export const roleLabel = (role: WorkspaceRole): string =>
  ({ owner: "Owner", admin: "Admin", member: "Member", guest: "Guest" })[role];

/** A role for "as <phrase>", as the invite page words it. */
export const rolePhrase = (role: GrantableRole): string =>
  ({ admin: "an admin", member: "a member", guest: "a guest" })[role];
