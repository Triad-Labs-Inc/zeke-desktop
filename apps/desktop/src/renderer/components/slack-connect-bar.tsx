import { slackAccountNeededRefusal } from "@zeke/shared/workspacePermissions";
import { useEffect } from "react";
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

/** How many locked boxes show now (the channel's and a thread's): one listener serves them all. */
let barsShown = 0;

const reloadSlackQuietly = () => {
  window.zeke.reloadSlack().catch((error: unknown) => {
    console.error("Could not reload the Slack connection", error);
  });
};

/**
 * Asks for the Slack connection again whenever the window gets focus,
 * while at least one locked box shows: one listener however many boxes,
 * so one focus asks once. Returns the effect's clean-up.
 */
const reloadOnFocusWhileShown = () => {
  barsShown += 1;
  if (barsShown === 1) {
    window.addEventListener("focus", reloadSlackQuietly);
  }
  return () => {
    barsShown -= 1;
    if (barsShown === 0) {
      window.removeEventListener("focus", reloadSlackQuietly);
    }
  };
};

/**
 * In place of the text box in a channel synced with Slack, until the
 * person connects their own Slack account (K3, "The message box, before
 * you connect your own Slack"): they can read everything, and what they
 * write is posted to Slack as them. Connect Slack starts the own-account
 * connection in the browser, as Settings › Slack does; "Connect Slack
 * again" when their account stopped working. Once it is connected the
 * Slack view says so and the text box is back. The thread panel shows it
 * too.
 *
 * While it shows, the window asks for the connection again, quietly,
 * whenever it gets focus (`reloadSlack`): the person comes back from the
 * browser, and a connection finished there (or a live notice lost while
 * the computer slept) unlocks the box with Settings closed. A connection
 * that went wrong says so here (`slack.notice`, a polite status), not only
 * in Settings.
 */
export function SlackConnectBar({ slack, view }: { slack: SlackController; view: SlackWorkspace }) {
  useEffect(reloadOnFocusWhileShown, []);
  const waiting =
    view.connectingPurpose === "own" &&
    (view.connecting === "opening" ||
      view.connecting === "waiting" ||
      view.connecting === "finishing");
  const again = view.connection?.account?.status === "revoked";
  const connect = () =>
    void slack.act(() => window.zeke.connectOwnSlack(view.accountId, view.workspaceId));
  return (
    <div className="shrink-0 px-6 pb-7" data-slack-locked="">
      {/* As tall as the empty text box (80), so nothing moves when one replaces the other. */}
      <div className="flex min-h-20 items-center gap-3.5 rounded-lg border bg-sidebar px-4 py-3.5">
        <SlackMark className="size-4 shrink-0 text-muted-foreground" />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <p className="text-sm/5 font-medium">
            {again ? "Your Slack connection stopped working" : slackLockedReason}
          </p>
          <p className="text-[13px]/[18px] text-muted-foreground">
            You can read everything here. What you write is posted to Slack as you.
          </p>
          <p role="status" className="text-[13px]/[18px] text-destructive empty:hidden">
            {slack.notice ?? ""}
          </p>
        </div>
        <Button size="lg" onClick={connect} disabled={waiting}>
          {waiting ? "Waiting for Slack…" : again ? "Connect Slack again" : "Connect Slack"}
        </Button>
      </div>
    </div>
  );
}
