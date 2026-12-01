import { canManageSlack } from "@zeke/shared/workspacePermissions";
import { maxPastedSlackCodeLength } from "@zeke/shared/desktopSlackLinks";
import { EllipsisIcon } from "lucide-react";
import { type FormEvent, useId, useRef, useState } from "react";
import { avatarTint } from "../lib/avatarTint.ts";
import { windowLocale } from "../lib/days.ts";
import { initialOf } from "../lib/initials.ts";
import type { AccountsController } from "../lib/useAccounts.ts";
import { type SlackController, type SlackWorkspace, slackOf } from "../lib/useSlack.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { findSelectedEntry } from "../lib/workspaces.ts";
import { Notice } from "./notice.tsx";
import { SlackMark } from "./slack-mark.tsx";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "./ui/alert-dialog.tsx";
import { Avatar, AvatarFallback } from "./ui/avatar.tsx";
import { Button } from "./ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { Input } from "./ui/input.tsx";
import { Label } from "./ui/label.tsx";

/**
 * Settings › Slack, for the selected workspace: before Slack is connected,
 * a card that connects it (owners and admins; others are told to ask
 * one), and while it is connected, the workspace's row with its ⋯ menu
 * (Disconnect Slack…, which asks first) and the person's own Slack
 * account. While a connection waits for the browser, the card says so and
 * takes the code Slack's page shows. Every failure says why, with Try
 * again where trying again can help.
 *
 * The channels and people of the connection come later; nothing is drawn
 * for them yet.
 */
export function SlackSettings({
  slack,
  workspaces,
  accounts,
}: {
  slack: SlackController;
  workspaces: WorkspacesController;
  accounts: AccountsController;
}) {
  const selected = findSelectedEntry(workspaces.view);
  if (selected === undefined) {
    return null;
  }
  const view = slackOf(slack.view, selected.accountId, selected.workspace.id);
  const canManage = canManageSlack(selected.workspace.role);
  const personName =
    accounts.view?.accounts.find((account) => account.id === selected.accountId)?.name ?? "";

  if (view === undefined || (view.status === "loading" && view.connection === null)) {
    return (
      <p role="status" className="text-muted-foreground">
        Loading…
      </p>
    );
  }
  const connection = view.connection;
  if (connection === null) {
    return (
      <div className="flex flex-col items-start gap-3">
        <p role="alert" className="text-destructive">
          Zeke could not reach the server.
        </p>
        <Notice text={slack.notice} />
        <Button variant="outline" onClick={() => slack.act(() => window.zeke.refreshSlack())}>
          Try again
        </Button>
      </div>
    );
  }
  const connected = connection.workspace?.status === "connected";
  return (
    <div className="flex flex-col gap-4">
      {view.status === "unreachable" ? (
        <div className="flex items-center gap-3">
          <p className="text-muted-foreground">
            Zeke could not reach the server, so this may be out of date.
          </p>
          <Button variant="outline" onClick={() => slack.act(() => window.zeke.refreshSlack())}>
            Try again
          </Button>
        </div>
      ) : null}
      {connected ? (
        <ConnectedRows view={view} slack={slack} canManage={canManage} personName={personName} />
      ) : (
        <ConnectCard view={view} slack={slack} canManage={canManage} />
      )}
      <Notice text={slack.notice} />
    </div>
  );
}

const connectedDayFormat = new Intl.DateTimeFormat(windowLocale, { day: "numeric", month: "long" });
const connectedDayWithYearFormat = new Intl.DateTimeFormat(windowLocale, {
  day: "numeric",
  month: "long",
  year: "numeric",
});

/** "2 December", or "2 December 2025" for another year than this one. */
function connectedDay(iso: string) {
  const date = new Date(iso);
  return date.getFullYear() === new Date().getFullYear()
    ? connectedDayFormat.format(date)
    : connectedDayWithYearFormat.format(date);
}

/** The 7-pixel dot of a status, before its word. */
function StatusDot({ className }: { className: string }) {
  return <span aria-hidden="true" className={`size-[7px] shrink-0 rounded-full ${className}`} />;
}

/** The card before Slack is connected (or after it was disconnected). */
function ConnectCard({
  view,
  slack,
  canManage,
}: {
  view: SlackWorkspace;
  slack: SlackController;
  canManage: boolean;
}) {
  const titleId = useId();
  const connection = view.connection;
  const removedBySlack = connection?.workspace?.disconnectedBy === "slack";
  const waiting = view.connecting === "waiting" || view.connecting === "finishing";
  return (
    <section
      aria-labelledby={titleId}
      className="flex flex-col items-start gap-4 rounded-[10px] border bg-card p-7"
    >
      <div className="flex size-10 items-center justify-center rounded-lg border">
        <SlackMark className="size-5 text-foreground" />
      </div>
      <div className="flex flex-col gap-1">
        <h2 id={titleId} className="font-display text-lg/6 font-bold">
          Bring your Slack channels into Zeke
        </h2>
        <p className="text-sm/5 text-muted-foreground">
          You choose which channels. Nothing is copied until you link one.
        </p>
        {removedBySlack ? (
          <p className="text-sm/5 text-muted-foreground">
            Zeke Sync was removed in Slack, so {connection?.workspace?.teamName} is no longer
            connected.
          </p>
        ) : null}
      </div>
      {connection?.available === false ? (
        <p className="text-[13px]/[18px] text-muted-foreground">
          Slack is not set up on this server.
        </p>
      ) : !canManage ? (
        <p className="text-[13px]/[18px] text-muted-foreground">Ask an admin to connect Slack.</p>
      ) : waiting ? (
        <WaitingForBrowser view={view} slack={slack} />
      ) : (
        <Button
          className="h-8 px-3.5 text-[13px]/4"
          disabled={view.connecting === "opening"}
          onClick={() =>
            slack.act(() => window.zeke.connectSlack(view.accountId, view.workspaceId))
          }
        >
          {removedBySlack ? "Connect Slack again" : "Connect Slack"}
        </Button>
      )}
    </section>
  );
}

/**
 * A connection waiting for the browser: it says so, takes the code
 * Slack's page shows when Zeke did not open by itself, and can be
 * cancelled. After a finish that could not reach the server, Try again
 * sends the same code.
 */
function WaitingForBrowser({ view, slack }: { view: SlackWorkspace; slack: SlackController }) {
  const [code, setCode] = useState("");
  const codeId = useId();
  const helpId = useId();
  const finishing = view.connecting === "finishing";
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void slack.act(() => window.zeke.pasteSlackCode(code));
  };
  return (
    <div className="flex w-full flex-col gap-3">
      <p role="status">
        {finishing
          ? "Finishing connecting Slack…"
          : "Your browser is open at Slack. Approve Zeke Sync there, and Zeke opens again by itself."}
      </p>
      <form onSubmit={submit} className="flex flex-col gap-1.5">
        <Label htmlFor={codeId}>Paste code</Label>
        <p id={helpId} className="text-xs/[18px] text-muted-foreground">
          If Zeke did not open, copy the code Slack&apos;s page shows and paste it here.
        </p>
        <div className="flex gap-2">
          <Input
            id={codeId}
            aria-describedby={helpId}
            value={code}
            onValueChange={setCode}
            autoComplete="off"
            spellCheck={false}
            maxLength={maxPastedSlackCodeLength}
          />
          <Button type="submit" variant="outline" disabled={finishing || code.trim() === ""}>
            Continue
          </Button>
        </div>
      </form>
      <div className="flex gap-2">
        {slack.notice === null ? null : (
          <Button
            variant="outline"
            disabled={finishing}
            onClick={() => slack.act(() => window.zeke.retrySlackConnect())}
          >
            Try again
          </Button>
        )}
        <Button
          variant="ghost"
          disabled={finishing}
          onClick={() => slack.act(() => window.zeke.cancelSlackConnect())}
        >
          Cancel
        </Button>
      </div>
    </div>
  );
}

/** The workspace's row and the person's own account, while Slack is connected. */
function ConnectedRows({
  view,
  slack,
  canManage,
  personName,
}: {
  view: SlackWorkspace;
  slack: SlackController;
  canManage: boolean;
  personName: string;
}) {
  const workspace = view.connection?.workspace;
  const account = view.connection?.account ?? null;
  const [confirming, setConfirming] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  if (workspace === undefined || workspace === null) {
    return null;
  }
  const day = connectedDay(workspace.connectedAt);
  const accountLine =
    account === null
      ? "Not connected. You can read linked channels."
      : account.status === "connected"
        ? "Connected. What you write in a linked channel is posted to Slack as you."
        : "Slack disconnected your account. Zeke no longer posts to Slack as you.";
  return (
    <div className="flex flex-col">
      <div className="flex items-center gap-3.5 border-t py-4">
        <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border">
          <SlackMark className="size-[18px] text-foreground" />
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h2 className="truncate text-sm/5 font-medium">{workspace.teamName} on Slack</h2>
          <p className="text-[13px]/[18px] text-muted-foreground">
            {workspace.connectedByName === null
              ? `Connected on ${day}.`
              : `Connected on ${day} by ${workspace.connectedByName}.`}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5 text-[13px]/[18px]">
          <StatusDot className="bg-connected" />
          Connected
        </div>
        {canManage ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  ref={menuButton}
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
              <DropdownMenuItem variant="destructive" onSelect={() => setConfirming(true)}>
                Disconnect Slack…
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </div>
      <div className="flex items-center gap-3.5 border-y py-4">
        <Avatar aria-hidden="true" className="size-9">
          <AvatarFallback className={`text-sm font-semibold ${avatarTint(view.accountId)}`}>
            {initialOf(personName)}
          </AvatarFallback>
        </Avatar>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h2 className="text-sm/5 font-medium">Your Slack account</h2>
          <p className="text-[13px]/[18px] text-muted-foreground">{accountLine}</p>
        </div>
        {canManage && account?.status === "revoked" ? (
          <Button
            className="h-[30px] px-3 text-[13px]/4"
            disabled={view.connecting !== "idle"}
            onClick={() =>
              slack.act(() => window.zeke.connectSlack(view.accountId, view.workspaceId))
            }
          >
            Connect again
          </Button>
        ) : null}
      </div>
      {canManage &&
      account?.status === "revoked" &&
      (view.connecting === "waiting" || view.connecting === "finishing") ? (
        <div className="pt-4">
          <WaitingForBrowser view={view} slack={slack} />
        </div>
      ) : null}
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent finalFocus={() => menuButton.current}>
          <AlertDialogHeader>
            <AlertDialogTitle>Disconnect Slack?</AlertDialogTitle>
            <AlertDialogDescription>
              Every linked channel stops syncing. Nothing already in Zeke is removed. You can
              connect again later and turn channels back on.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              action={() =>
                slack.act(() => window.zeke.disconnectSlack(view.accountId, view.workspaceId))
              }
            >
              Disconnect
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
