import type { SlackViewEncoded } from "@zeke/shared";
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
  const { act } = slack;
  useEffect(() => {
    const reload = () => {
      if (shown) {
        void act(() => window.zeke.reloadSlack());
      }
    };
    window.addEventListener("focus", reload);
    return () => window.removeEventListener("focus", reload);
  }, [act, shown]);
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
