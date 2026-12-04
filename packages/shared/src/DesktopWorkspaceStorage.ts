import { Schema } from "effect";
import { WorkspaceStorage } from "./WorkspaceStorage.ts";

/**
 * What the desktop window may know about the selected workspace's file
 * storage, for Settings › Messages' "Storage" row: read only while that
 * section is shown, and only for owners and admins (the server decides).
 *
 * `status` is `loading` before its first answer for this workspace,
 * `loaded`, or `unreachable` (the last read failed, or the account is not
 * confirmed now; `storage` is the one read before, if any).
 */
export const WorkspaceStorageStatus = Schema.Literals(["loading", "loaded", "unreachable"]);

export type WorkspaceStorageStatus = typeof WorkspaceStorageStatus.Type;

/** The selected workspace's storage. */
export const SelectedWorkspaceStorageView = Schema.Struct({
  accountId: Schema.String,
  workspaceId: Schema.String,
  status: WorkspaceStorageStatus,
  /** `null` before the first answer. */
  storage: Schema.NullOr(WorkspaceStorage),
});

export type SelectedWorkspaceStorageView = typeof SelectedWorkspaceStorageView.Type;

/** Everything the window needs about storage; a fresh one after every change. */
export const WorkspaceStorageView = Schema.TaggedStruct("WorkspaceStorageView", {
  /** `null` when no workspace is selected. */
  workspace: Schema.NullOr(SelectedWorkspaceStorageView),
});

export type WorkspaceStorageView = typeof WorkspaceStorageView.Type;
export type WorkspaceStorageViewEncoded = typeof WorkspaceStorageView.Encoded;
