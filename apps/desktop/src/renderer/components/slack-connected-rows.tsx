import { EllipsisIcon } from "lucide-react";
import { type RefObject, useRef } from "react";
import { windowLocale } from "../lib/days.ts";
import { connectionKeyOf, useFocusWhenConnected } from "../lib/slackFocus.ts";
import { useAnnouncedLine } from "../lib/useAnnouncedLine.ts";
import type { SlackController, SlackWorkspace } from "../lib/useSlack.ts";
import { FailureLine } from "./slack-failure-line.tsx";
import { SlackMark } from "./slack-mark.tsx";
import { OwnAccountRow } from "./slack-own-account.tsx";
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
 * workspace's row, with Try again.
 */
export function ConnectedRows({
  view,
  slack,
  canManage,
  personName,
  menuButtonRef,
  focusWhenConnectedRef,
  onConnected,
  onOwnConnected,
  onDisconnect,
}: {
  view: SlackWorkspace;
  slack: SlackController;
  canManage: boolean;
  personName: string;
  menuButtonRef: RefObject<HTMLButtonElement | null>;
  focusWhenConnectedRef: RefObject<string | null>;
  onConnected: () => void;
  onOwnConnected: () => void;
  /** Disconnect Slack… was chosen: the confirmation opens. */
  onDisconnect: () => void;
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
      <OwnAccountRow
        view={view}
        slack={slack}
        personName={personName}
        focusWhenConnectedRef={focusWhenConnectedRef}
        onConnected={onOwnConnected}
      />
    </div>
  );
}
