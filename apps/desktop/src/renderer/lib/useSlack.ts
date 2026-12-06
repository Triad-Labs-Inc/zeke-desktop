import type { SlackViewEncoded, WorkspaceRole } from "@zeke/shared";
import { canManageSlack } from "@zeke/shared/workspacePermissions";
import { useEffect } from "react";
import { type MainProcessActions, useMainProcessActions } from "./useMainProcessView.ts";

export type SlackWorkspace = NonNullable<SlackViewEncoded["workspace"]>;
export type SlackConnectionFields = NonNullable<SlackWorkspace["connection"]>;

export type SlackController = MainProcessActions<SlackViewEncoded>;

const getSlack = () => window.zeke.getSlack();
const onSlackChanged = (listener: (view: SlackViewEncoded) => void) =>
  window.zeke.onSlackChanged(listener);

/**
 * The selected workspace's Slack connection (see `useMainProcessActions`).
 * The main process loads it again when the live connection says it
 * changed, and after every live open and check; while Settings › Slack is
 * on screen (`shown`), the window also asks, quietly, whenever it gets
 * focus, which is also when the person comes back from the browser.
 */
export function useSlack(shown: boolean): SlackController {
  const slack = useMainProcessActions("Slack connection", getSlack, onSlackChanged);
  useEffect(() => {
    // Quiet: the person did nothing, so a failure shows nothing (there is
    // nothing to try again), and the answer arrives as the main process's
    // push of the view, never through `act`.
    const reload = () => {
      if (shown) {
        window.zeke.reloadSlack().catch((error: unknown) => {
          console.error("Could not reload the Slack connection", error);
        });
      }
    };
    window.addEventListener("focus", reload);
    return () => window.removeEventListener("focus", reload);
  }, [shown]);
  return slack;
}

/** The view, only when it is about this workspace through this account. */
export function slackOf(
  view: SlackViewEncoded | undefined,
  accountId: string,
  workspaceId: string,
): SlackWorkspace | undefined {
  const workspace = view?.workspace ?? undefined;
  return workspace !== undefined &&
    workspace.accountId === accountId &&
    workspace.workspaceId === workspaceId
    ? workspace
    : undefined;
}

/** Whether the selected workspace is connected to Slack, as the view says. */
export const isSlackConnected = (view: SlackViewEncoded | undefined) =>
  view?.workspace?.connection?.workspace?.status === "connected";

/** The workspace's Slack view, only when connected to Slack. */
export function connectedSlackOf(
  view: SlackViewEncoded | undefined,
  accountId: string,
  workspaceId: string,
): SlackWorkspace | undefined {
  const workspace = slackOf(view, accountId, workspaceId);
  return workspace?.connection?.workspace?.status === "connected" ? workspace : undefined;
}

/**
 * Whether Create channel may offer a Slack Connect shared channel: the
 * workspace is connected, shared channels are on with their scopes, and
 * the person may manage Slack.
 */
export const canCreateSharedChannelIn = (
  role: WorkspaceRole,
  connection: SlackConnectionFields["workspace"] | undefined,
) =>
  connection?.status === "connected" &&
  canManageSlack(role) &&
  connection.sharedChannels?.enabled === true &&
  connection.sharedChannels.hasScopes;
