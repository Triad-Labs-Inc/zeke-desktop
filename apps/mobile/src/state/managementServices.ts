import type { ApiClient, ApiFailure } from "../lib/apiClient.ts";
import type { WorkspaceRole } from "../lib/wire.ts";
import type { WorkspaceBinding, WorkspaceController } from "./workspaceController.ts";

/**
 * What Browse channels, a channel's details, Invite people, Members and
 * Workspace settings are made with. Each is bound with the workspace
 * (`attach`), and checks every answer against the binding it started in,
 * so nothing of one workspace or account ever lands in another.
 */
export interface ManagementServices {
  readonly api: ApiClient;
  readonly workspace: Pick<
    WorkspaceController,
    | "attach"
    | "getSnapshot"
    | "subscribe"
    | "favoriteVersion"
    | "applyChannelList"
    | "putChannel"
    | "putMember"
    | "putMembers"
    | "refresh"
  >;
  /** The person's role in the bound workspace, or `null` while unknown. */
  readonly workspaceRole: () => WorkspaceRole | null;
  readonly now: () => number;
  readonly onSessionEnded: (accountId: string) => void;
}

export const busyProblem = "Wait a moment and try again.";

export const notAllowedProblem = "Your role in this workspace can't do that.";

/** Whether `next` is the same account and workspace as `place`, whatever the token. */
export const sameWorkspace = (place: WorkspaceBinding | null, next: WorkspaceBinding | null) =>
  place !== null &&
  next !== null &&
  place.accountId === next.accountId &&
  place.workspaceId === next.workspaceId;

/** Tells the session a dead token was seen; every other failure is the screen's to say. */
export const noteFailure = (
  services: Pick<ManagementServices, "onSessionEnded">,
  bound: WorkspaceBinding,
  failure: ApiFailure,
) => {
  if (failure.kind === "unauthorized") {
    services.onSessionEnded(bound.accountId);
  }
};
