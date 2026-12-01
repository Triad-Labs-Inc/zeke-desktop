import { slackAccountNeededRefusal } from "@zeke/shared/workspacePermissions";
import type { SlackController, SlackWorkspace } from "../lib/useSlack.ts";
import { SlackMark } from "./slack-mark.tsx";
import { Button } from "./ui/button.tsx";

/**
 * Why Edit, Delete and reacting are off in a channel synced with Slack
 * while the person's own Slack account is not connected: what they write
 * there goes to Slack as them (the server's `slackAccountNeededRefusal`).
 */
export const slackLockedReason = slackAccountNeededRefusal;

/**
 * Whether writes in `channel` go to Slack now: it is linked and its Slack
 * side is active (`Channel.slack.synced`; a server before it says nothing,
 * which reads as synced). A conversation never is.
 */
export const isSyncedWithSlack = (
  channel: { readonly slack?: { readonly synced?: boolean } | null } | undefined,
): boolean =>
  channel?.slack !== undefined && channel.slack !== null && channel.slack.synced !== false;

/**
 * Whether the channel on screen is synced with Slack and the person's own
 * Slack account is not connected there, from the Slack view of its
 * workspace (`slackOf`): only once that view has answered, so a view still
 * loading never locks the text box (the server decides in any case).
 */
export const isSlackLocked = (
  syncedWithSlack: boolean,
  slack: SlackWorkspace | undefined,
): boolean => {
  const connection = slack?.connection ?? null;
  return (
    syncedWithSlack &&
    connection !== null &&
    connection.workspace?.status === "connected" &&
    connection.account?.status !== "connected"
  );
};

/**
 * In place of the text box in a channel synced with Slack, until the
 * person connects their own Slack account (K3, "The message box, before
 * you connect your own Slack"): they can read everything, and what they
 * write is posted to Slack as them. Connect Slack starts the own-account
 * connection in the browser, as Settings › Slack does; once it is
 * connected the Slack view says so and the text box is back. The thread
 * panel shows it too.
 */
export function SlackConnectBar({ slack, view }: { slack: SlackController; view: SlackWorkspace }) {
  const waiting =
    view.connectingPurpose === "own" &&
    (view.connecting === "opening" ||
      view.connecting === "waiting" ||
      view.connecting === "finishing");
  const connect = () =>
    void slack.act(() => window.zeke.connectOwnSlack(view.accountId, view.workspaceId));
  return (
    <div className="shrink-0 px-6 pb-7" data-slack-locked="">
      {/* As tall as the empty text box (80), so nothing moves when one replaces the other. */}
      <div className="flex min-h-[80px] items-center gap-3.5 rounded-[10px] border bg-sidebar px-4 py-3.5">
        <SlackMark className="size-4 shrink-0 text-muted-foreground" />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <p className="text-sm/5 font-medium">{slackLockedReason}</p>
          <p className="text-[13px]/[18px] text-muted-foreground">
            You can read everything here. What you write is posted to Slack as you.
          </p>
        </div>
        <Button size="lg" onClick={connect} disabled={waiting}>
          {waiting ? "Waiting for Slack…" : "Connect Slack"}
        </Button>
      </div>
    </div>
  );
}
