import { Schema } from "effect";
import { workspacePath } from "./Workspaces.ts";

/**
 * The route of a workspace's file storage (`storagePool.ts` says the
 * pool's rules): `GET workspaceStoragePath` answers {@link WorkspaceStorage}
 * to its owners and admins (`canSeeStorage`); anyone else of the
 * workspace gets 403 `WorkspaceActionNotAllowed`, and anyone not in it
 * the one 404 `WorkspaceNotFound`.
 */
export const workspaceStoragePath = (workspaceId: string) =>
  `${workspacePath(workspaceId)}/storage`;

/**
 * How much of the workspace's pool its files hold: `usedBytes` (sent
 * files, Slack copies and uploads not sent yet, at their sizes), of
 * `limitBytes` (`storagePoolLimit` of `members`), where `members` counts
 * its owners, admins and members, never guests. `usedBytes` can pass
 * `limitBytes` once members leave: nothing is removed, only new uploads
 * are refused.
 */
export const WorkspaceStorage = Schema.TaggedStruct("WorkspaceStorage", {
  usedBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  limitBytes: Schema.Int.check(Schema.isGreaterThan(0)),
  members: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

export type WorkspaceStorage = typeof WorkspaceStorage.Type;
