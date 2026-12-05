import { EllipsisIcon } from "lucide-react";
import { type RefObject, useRef } from "react";
import { windowLocale } from "../lib/days.ts";
import { connectionKeyOf, keyOf, useFocusWhenConnected } from "../lib/slackFocus.ts";
import { useAnnouncedLine } from "../lib/useAnnouncedLine.ts";
import type { SlackController, SlackWorkspace } from "../lib/useSlack.ts";
import { slackBotReady } from "./slack-connect-bar.tsx";
import { AutoSyncSwitchRow } from "./slack-auto-sync.tsx";
import { WaitingForBrowser } from "./slack-connect-card.tsx";
import { DmPolicySwitchRow, JustForYouHeader, PersonalDmSyncRow } from "./slack-dms.tsx";
import { FailureLine } from "./slack-failure-line.tsx";
import { SlackMark } from "./slack-mark.tsx";
import { OwnAccountRow } from "./slack-own-account.tsx";
import { SharedChannelsSwitchRow } from "./slack-shared-channels.tsx";
import { Button } from "./ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { StatusDot } from "./ui/status-dot.tsx";

const connectedDayFormat = new Intl.DateTimeFormat(windowLocale, { day: "numeric", month: "long" });
const connectedDayWithYearFormat = new Intl.DateTimeFormat(windowLocale, {
  day: "numeric",
  month: "long",
  year: "numeric",
});

/** "2 December", or "2 December 2025" for another year than this one. */
export function connectedDay(iso: string) {
  const date = new Date(iso);
  return date.getFullYear() === new Date().getFullYear()
    ? connectedDayFormat.format(date)
    : connectedDayWithYearFormat.format(date);
}

/**
 * The workspace's row and the person's own account, while Slack is
 * connected. When a connection started here for this very workspace has
 * just finished (`focusWhenConnectedRef`), the row it connected takes the
 * focus (its heading) and asks the page to say so (`onConnected`,
 * `onOwnConnected`). A Refresh from Slack that failed says so under the
 * workspace's row, with Try again. Under the person's own account, for
 * everyone but guests (`showAutoSync`), the "New Slack channels" row
 * (`slack-auto-sync.tsx`).
 */
export function ConnectedRows({
  view,
  slack,
  canManage,
  personName,
  workspaceName,
  menuButtonRef,
  focusWhenConnectedRef,
  onConnected,
  onOwnConnected,
  onDisconnect,
  showAutoSync,
}: {
  view: SlackWorkspace;
  slack: SlackController;
  canManage: boolean;
  personName: string;
  workspaceName: string;
  menuButtonRef: RefObject<HTMLButtonElement | null>;
  focusWhenConnectedRef: RefObject<string | null>;
  onConnected: () => void;
  onOwnConnected: () => void;
  /** Disconnect Slack… was chosen: the confirmation opens. */
  onDisconnect: () => void;
  /** Whether the "New Slack channels" row shows: never for a guest. */
  showAutoSync: boolean;
}) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const workspace = view.connection?.workspace;
  const announceRefreshFailure = useAnnouncedLine(view.refreshFailure !== null);
  useFocusWhenConnected({
    connectedNow: view.connecting === "idle",
    connectionKey: connectionKeyOf(view, "workspace"),
    focusWhenConnectedRef,
    heading: headingRef,
    onConnected,
  });
  if (workspace === undefined || workspace === null) {
    return null;
  }
  const day = connectedDay(workspace.connectedAt);
  const refresh = () =>
    void slack.act(() => window.zeke.refreshSlackPeople(view.accountId, view.workspaceId));
  return (
    <div className="flex flex-col">
      <div className="flex flex-col gap-2 border-t py-4">
        <div className="flex items-center gap-3.5">
          <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border">
            <SlackMark className="size-[18px] text-foreground" />
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <h2
              ref={headingRef}
              tabIndex={-1}
              className="truncate text-sm/5 font-medium outline-none"
            >
              {workspace.teamName} on Slack
            </h2>
            <p className="text-[13px]/[18px] text-muted-foreground">
              {workspace.connectedByName === null
                ? `Connected on ${day}.`
                : `Connected on ${day} by ${workspace.connectedByName}.`}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5 text-[13px]/[18px]">
            <StatusDot variant="connected" />
            Connected
          </div>
          {canManage ? (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    ref={menuButtonRef}
                    variant="ghost"
                    size="icon-sm"
                    aria-label="More Slack actions"
                    disabled={view.disconnecting}
                  />
                }
              >
                <EllipsisIcon aria-hidden="true" className="text-muted-foreground" />
              </DropdownMenuTrigger>
              <DropdownMenuContent>
                <DropdownMenuItem disabled={view.refreshing} onSelect={refresh}>
                  Refresh from Slack
                </DropdownMenuItem>
                <DropdownMenuItem variant="destructive" onSelect={onDisconnect}>
                  Disconnect Slack…
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </div>
        {view.refreshFailure === null ? null : (
          <FailureLine
            className="pl-[50px]"
            text={view.refreshFailure}
            announce={announceRefreshFailure}
            onTryAgain={refresh}
          />
        )}
      </div>
      {workspace.canApproveBot === true ? <ApproveBotCard view={view} slack={slack} /> : null}
      <DmPolicySwitchRow key={`dm-policy ${keyOf(view)}`} view={view} slack={slack} />
      <SharedChannelsSwitchRow key={`shared-channels ${keyOf(view)}`} view={view} slack={slack} />
      {workspace.dmSync !== undefined ||
      (view.connection?.dmSync !== undefined && view.connection.dmSync !== null) ? (
        <JustForYouHeader />
      ) : null}
      <OwnAccountRow
        view={view}
        slack={slack}
        personName={personName}
        focusWhenConnectedRef={focusWhenConnectedRef}
        onConnected={onOwnConnected}
      />
      <PersonalDmSyncRow
        key={`dm-sync ${keyOf(view)}`}
        view={view}
        slack={slack}
        workspaceName={workspaceName}
      />
      {showAutoSync ? <AutoSyncSwitchRow view={view} slack={slack} /> : null}
    </div>
  );
}

/** What the Approve card says, by where the workspace's Zeke Sync bot stands. */
const approveBotLines = {
  none: "Approve Zeke Sync so people who don't use Slack can write in linked channels. Their messages show in Slack under their name, through Zeke Sync.",
  revoked:
    "Zeke Sync stopped working in Slack. Approve it again so people who don't use Slack can write in linked channels.",
  ready:
    "People who don't use Slack write in linked channels through Zeke Sync. Their messages show in Slack under their name.",
} as const;

/** Under an approved card's Approve again: when that is needed. */
const approveAgainLine =
  "Only needed if Zeke Sync was approved before it asked for its current Slack permissions.";

/**
 * Zeke Sync's card, for an owner or admin the server offers it to
 * (`canApproveBot`, only from a server with `SLACK_BOT=on`, so it never
 * shows otherwise): where the bot stands, and "Approve Zeke Sync in
 * Slack", which connects the workspace again to the same Slack
 * workspace, asking for the bot (`connectSlack`, as the connect card
 * does). Once approved it offers "Approve again", which grants the
 * permissions the bot gained since an earlier approval. While a
 * connection waits for the browser, the card says so and takes Slack's
 * code.
 */
function ApproveBotCard({ view, slack }: { view: SlackWorkspace; slack: SlackController }) {
  const bot = view.connection?.workspace?.bot;
  const state = bot?.state ?? "none";
  const approved = slackBotReady(view);
  const waiting =
    view.connectingPurpose === "workspace" &&
    view.connectingSharedChannels !== true &&
    (view.connecting === "waiting" || view.connecting === "finishing");
  const approvedBy =
    approved && bot?.approvedByName !== undefined ? ` Approved by ${bot.approvedByName}.` : "";
  return (
    <section
      aria-label="Zeke Sync"
      data-approve-bot={state}
      className="flex flex-col gap-3 border-t py-4"
    >
      <div className="flex items-center gap-3.5">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h2 className="text-sm/5 font-medium">Zeke Sync</h2>
          <p className="text-[13px]/[18px] text-muted-foreground">
            {approveBotLines[state]}
            {approvedBy}
          </p>
          {approved ? (
            <p className="text-[13px]/[18px] text-muted-foreground">{approveAgainLine}</p>
          ) : null}
        </div>
        {approved ? (
          <div className="flex shrink-0 items-center gap-1.5 text-[13px]/[18px]">
            <StatusDot variant="connected" />
            Approved
          </div>
        ) : null}
        <Button
          size="md"
          variant={approved ? "outline" : "default"}
          disabled={view.connecting !== "idle"}
          onClick={() =>
            void slack.act(() => window.zeke.connectSlack(view.accountId, view.workspaceId))
          }
        >
          {approved ? "Approve again" : "Approve Zeke Sync in Slack"}
        </Button>
      </div>
      {waiting ? <WaitingForBrowser view={view} slack={slack} purpose="workspace" /> : null}
    </section>
  );
}
