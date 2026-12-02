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
const isSlackAccountMissing = (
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
 * Whether what the person writes in the channel on screen goes to Slack
 * through Zeke Sync, under their Zeke name: their own Slack account is
 * missing (as {@link isSlackAccountMissing}), the workspace's bot is
 * ready (`connection.workspace.bot`), and the channel list says the bot
 * may post there (`botPosts`, the server's own rule). A server with
 * `SLACK_BOT=off`, or one before the bot, sends neither key, so this is
 * never true there and the box stays locked as before.
 */
export const postsThroughSlackBot = (
  syncedWithSlack: boolean,
  slack: SlackWorkspace | undefined,
  botPosts: boolean | undefined,
): boolean =>
  isSlackAccountMissing(syncedWithSlack, slack) && slackBotReady(slack) && botPosts === true;

/**
 * Whether the workspace's Zeke Sync bot is approved and ready
 * (`connection.workspace.bot`), which only a server with `SLACK_BOT=on`
 * says: with it off, or a server before the bot, nothing promises it.
 */
export const slackBotReady = (slack: SlackWorkspace | undefined): boolean =>
  slack?.connection?.workspace?.bot?.state === "ready";

/**
 * Whether the text box of the channel on screen is the locked one: the
 * person's own Slack account is missing (as {@link isSlackAccountMissing})
 * and Zeke Sync does not post for them there ({@link postsThroughSlackBot}).
 */
export const isSlackLocked = (
  syncedWithSlack: boolean,
  slack: SlackWorkspace | undefined,
  botPosts?: boolean,
): boolean =>
  isSlackAccountMissing(syncedWithSlack, slack) &&
  !postsThroughSlackBot(syncedWithSlack, slack, botPosts);

/**
 * What the reactions say where the person writes through Zeke Sync: their
 * reactions are not sent to Slack (the server keeps them in Zeke).
 */
export const slackBotReactionNote = "Your reactions stay in Zeke until you connect your Slack";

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

/** Whether the person's own Slack connection started here waits for the browser. */
const waitsForOwnConnection = (view: SlackWorkspace) =>
  view.connectingPurpose === "own" &&
  (view.connecting === "opening" ||
    view.connecting === "waiting" ||
    view.connecting === "finishing");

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
  const waiting = waitsForOwnConnection(view);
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

/**
 * Under the text box of a channel where the person writes through Zeke
 * Sync ({@link postsThroughSlackBot}): "You post as Zeke Sync until you
 * connect your Slack · Connect", where Connect starts the own-account
 * connection in the browser, as the locked box's Connect Slack does. While
 * it shows, the window asks for the connection again on focus, as the
 * locked box does, so a connection finished in the browser takes it away;
 * a connection that went wrong says so here.
 */
export function SlackBotHint({ slack, view }: { slack: SlackController; view: SlackWorkspace }) {
  useEffect(reloadOnFocusWhileShown, []);
  const waiting = waitsForOwnConnection(view);
  const connect = () =>
    void slack.act(() => window.zeke.connectOwnSlack(view.accountId, view.workspaceId));
  return (
    <div className="flex min-w-0 flex-col" data-slack-bot-hint="">
      <p className="flex min-w-0 items-center gap-1 text-xs/[18px] text-muted-foreground">
        <span className="min-w-0 truncate">You post as Zeke Sync until you connect your Slack</span>
        <span aria-hidden="true">·</span>
        <Button
          variant="link"
          className="h-[18px] px-0 py-0 text-xs/[18px]"
          disabled={waiting}
          onClick={connect}
        >
          {waiting ? "Waiting for Slack…" : "Connect"}
        </Button>
      </p>
      <p role="status" className="text-xs/[18px] text-destructive empty:hidden">
        {slack.notice ?? ""}
      </p>
    </div>
  );
}
