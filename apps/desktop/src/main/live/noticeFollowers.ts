import type { LiveNotice } from "@zeke/shared";

/**
 * A notice a connection heard, or `caught-up` once its catch-up after it
 * opened or passed a check answered (a notice may have been lost), with
 * the connection's account and workspace.
 */
export interface HeardNotice {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly notice: LiveNotice | "caught-up";
}
