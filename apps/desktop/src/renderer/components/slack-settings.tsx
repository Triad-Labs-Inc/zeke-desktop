import { canManageSlack } from "@zeke/shared/workspacePermissions";
import { maxPastedSlackCodeLength } from "@zeke/shared/desktopSlackLinks";
import { EllipsisIcon } from "lucide-react";
import {
  type FormEvent,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { windowLocale } from "../lib/days.ts";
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
import { Button } from "./ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { Input } from "./ui/input.tsx";
import { Label } from "./ui/label.tsx";
import { StatusDot } from "./ui/status-dot.tsx";

/**
 * Settings › Slack, for the selected workspace: before Slack is connected,
 * a card that connects it (owners and admins; others are told to ask
 * one), and while it is connected, the workspace's row with its ⋯ menu
 * (Disconnect Slack…, which asks first). When the owner's or admin's own
 * token stopped working (Slack ended it, or this server can no longer read
 * it), the row says the connection needs connecting again, with Connect
 * again. The card always takes the code Slack's page shows, so the page's
 * fallback works even after Zeke was restarted; while a connection waits
 * for the browser, the card says so. Every failure says why, with Try
 * again where trying again can help.
 *
 * The confirmation of Disconnect lives here, not in the connected rows,
 * so it survives them: once Slack is disconnected the focus goes to the
 * card's Connect button. Once a connection started here finishes, the
 * connected row takes the focus, and the page says once, politely, that
 * Slack is connected: only for the workspace whose connection it was, so
 * switching to another connected workspace meanwhile moves and says
 * nothing.
 *
 * The person's own Slack account has no row here yet: connecting one's
 * own account comes in a later layer.
 *
 * The channels and people of the connection come later; nothing is drawn
 * for them yet.
 */
/**
 * How long the polite region stays empty before a sentence: a sentence
 * said again is announced again only after the region changed.
 */
const announceGapMillis = 100;

/** One workspace of one account, as one value to compare. */
const keyOf = (view: SlackWorkspace) => `${view.accountId} ${view.workspaceId}`;

export function SlackSettings({
  slack,
  workspaces,
}: {
  slack: SlackController;
  workspaces: WorkspacesController;
}) {
  const selected = findSelectedEntry(workspaces.view);
  const [confirming, setConfirming] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const announceTimerRef = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(announceTimerRef.current), []);
  // Empties the region first, so the same sentence said again is announced again.
  const announce = useCallback((sentence: string) => {
    setAnnouncement("");
    window.clearTimeout(announceTimerRef.current);
    announceTimerRef.current = window.setTimeout(
      () => setAnnouncement(sentence),
      announceGapMillis,
    );
  }, []);
  const announceConnected = useCallback(() => announce("Slack is connected."), [announce]);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const connectButtonRef = useRef<HTMLButtonElement>(null);
  // Set when Disconnect is confirmed: the card that replaces the rows
  // takes the focus they held.
  const focusCardOnMountRef = useRef(false);
  // The workspace (`keyOf`) whose connection started here is on its way,
  // or `null`: the rows of that workspace take the focus once it finishes,
  // whether they replace the card or were there already (Connect again).
  const focusRowsWhenConnectedRef = useRef<string | null>(null);
  const view =
    selected === undefined
      ? undefined
      : slackOf(slack.view, selected.accountId, selected.workspace.id);
  const connecting = view?.connecting ?? "idle";
  const viewKey = view === undefined ? null : keyOf(view);
  // Children's effects run first: the rows, in the render where the
  // connection finishes, still find the mark this effect set on an earlier
  // render, and it is cleared after them, connected or not.
  useEffect(() => {
    focusRowsWhenConnectedRef.current = connecting === "idle" ? null : viewKey;
  }, [connecting, viewKey, focusRowsWhenConnectedRef]);
  if (selected === undefined) {
    return null;
  }
  const canManage = canManageSlack(selected.workspace.role);
  // The polite region is drawn before anything is said in it, so the
  // sentence is announced when it appears.
  const liveRegion = (
    <p role="status" className="sr-only">
      {announcement}
    </p>
  );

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
        {/* The notice says why when there is one; one line either way. */}
        <p role="alert" className="text-destructive">
          {slack.notice ?? "Zeke could not reach the server."}
        </p>
        <Button variant="outline" onClick={() => slack.act(() => window.zeke.refreshSlack())}>
          Try again
        </Button>
      </div>
    );
  }
  const connected = connection.workspace?.status === "connected";
  const { accountId, workspaceId } = view;
  return (
    <div className="flex flex-col gap-4">
      {liveRegion}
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
        <ConnectedRows
          view={view}
          slack={slack}
          canManage={canManage}
          menuButtonRef={menuButtonRef}
          focusWhenConnectedRef={focusRowsWhenConnectedRef}
          onConnected={announceConnected}
          onDisconnect={() => setConfirming(true)}
        />
      ) : (
        <ConnectCard
          view={view}
          slack={slack}
          canManage={canManage}
          connectButtonRef={connectButtonRef}
          focusOnMountRef={focusCardOnMountRef}
        />
      )}
      <Notice text={slack.notice} />
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent
          finalFocus={() =>
            menuButtonRef.current?.isConnected === true
              ? menuButtonRef.current
              : connectButtonRef.current
          }
        >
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
              action={async () => {
                focusCardOnMountRef.current = true;
                const done = await slack.act(() =>
                  window.zeke.disconnectSlack(accountId, workspaceId),
                );
                // Not disconnected: no card replaces the rows now, so a card
                // later (Slack ending the connection) must not take the focus.
                if (!done) {
                  focusCardOnMountRef.current = false;
                }
                return done;
              }}
            >
              Disconnect
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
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

/**
 * The card before Slack is connected (or after it was disconnected). When
 * it replaces the connected rows after Disconnect (`focusOnMountRef`), and the
 * focus went with them, it takes the focus: its Connect button, else its
 * heading.
 */
function ConnectCard({
  view,
  slack,
  canManage,
  connectButtonRef,
  focusOnMountRef,
}: {
  view: SlackWorkspace;
  slack: SlackController;
  canManage: boolean;
  connectButtonRef: RefObject<HTMLButtonElement | null>;
  focusOnMountRef: RefObject<boolean>;
}) {
  const titleId = useId();
  const titleRef = useRef<HTMLHeadingElement>(null);
  const connection = view.connection;
  const removedBySlack = connection?.workspace?.disconnectedBy === "slack";
  const waiting = view.connecting === "waiting" || view.connecting === "finishing";
  useEffect(() => {
    if (!focusOnMountRef.current) {
      return;
    }
    focusOnMountRef.current = false;
    const focused = document.activeElement;
    if (focused === null || focused === document.body) {
      (connectButtonRef.current ?? titleRef.current)?.focus();
    }
  }, [focusOnMountRef, connectButtonRef]);
  return (
    <section
      aria-labelledby={titleId}
      className="flex flex-col items-start gap-4 rounded-[10px] border bg-card p-7"
    >
      <div className="flex size-10 items-center justify-center rounded-lg border">
        <SlackMark className="size-5 text-foreground" />
      </div>
      <div className="flex flex-col gap-1">
        <h2 id={titleId} ref={titleRef} tabIndex={-1} className="font-display text-lg/6 font-bold">
          Bring your Slack channels into Zeke
        </h2>
        <p className="text-sm/5 text-muted-foreground">
          You choose which channels. Nothing is copied until you link one.
        </p>
        {removedBySlack ? (
          <p className="text-sm/5 text-muted-foreground">
            Slack ended Zeke Sync's access, so {connection?.workspace?.teamName} is no longer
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
        <>
          <Button
            ref={connectButtonRef}
            size="lg"
            disabled={view.connecting === "opening"}
            onClick={() =>
              slack.act(() => window.zeke.connectSlack(view.accountId, view.workspaceId))
            }
          >
            {removedBySlack ? "Connect Slack again" : "Connect Slack"}
          </Button>
          <CodeForm
            slack={slack}
            disabled={view.connecting === "opening"}
            label="Have a code from Slack's page?"
            help="If you approved Zeke Sync in your browser and Zeke did not open, paste the code Slack's page shows."
          />
        </>
      )}
    </section>
  );
}

/**
 * The field that takes the code Slack's page shows, with its Continue
 * button. The main process reads the code out of what was pasted (a whole
 * link too) and finishes with it.
 */
function CodeForm({
  slack,
  disabled,
  label,
  help,
}: {
  slack: SlackController;
  disabled: boolean;
  label: string;
  help: string;
}) {
  const [code, setCode] = useState("");
  const codeId = useId();
  const helpId = useId();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void slack.act(() => window.zeke.pasteSlackCode(code));
  };
  return (
    <form onSubmit={submit} className="flex w-full flex-col gap-1.5">
      <Label htmlFor={codeId}>{label}</Label>
      <p id={helpId} className="text-xs/[18px] text-muted-foreground">
        {help}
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
        <Button type="submit" variant="outline" disabled={disabled || code.trim() === ""}>
          Continue
        </Button>
      </div>
    </form>
  );
}

/**
 * A connection waiting for the browser: it says so, takes the code
 * Slack's page shows when Zeke did not open by itself, and can be
 * cancelled. After a finish that could not reach the server, Try again
 * sends the same code.
 */
function WaitingForBrowser({ view, slack }: { view: SlackWorkspace; slack: SlackController }) {
  const finishing = view.connecting === "finishing";
  return (
    <div className="flex w-full flex-col gap-3">
      <p role="status">
        {finishing
          ? "Finishing connecting Slack…"
          : "Your browser is open at Slack. Approve Zeke Sync there, and Zeke opens again by itself."}
      </p>
      <CodeForm
        slack={slack}
        disabled={finishing}
        label="Paste code"
        help="If Zeke did not open, copy the code Slack's page shows and paste it here."
      />
      <div className="flex gap-2">
        {/* Only a finish the main process holds a code for can go again. */}
        {!view.canRetryFinish ? null : (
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

/** What the row says when the person's own token stopped working, by its reason. */
const reconnectLines = {
  slack: "Slack ended this connection's access. Connect again to keep syncing.",
  unreadable: "Zeke can no longer read this connection. Connect again.",
} as const;

/**
 * The workspace's row while Slack is connected. When a connection started
 * here for this very workspace has just finished
 * (`focusWhenConnectedRef`), and the row no longer needs connecting again,
 * it takes the focus (its heading) and asks the page to say so
 * (`onConnected`).
 */
function ConnectedRows({
  view,
  slack,
  canManage,
  menuButtonRef,
  focusWhenConnectedRef,
  onConnected,
  onDisconnect,
}: {
  view: SlackWorkspace;
  slack: SlackController;
  canManage: boolean;
  menuButtonRef: RefObject<HTMLButtonElement | null>;
  focusWhenConnectedRef: RefObject<string | null>;
  onConnected: () => void;
  /** Disconnect Slack… was chosen: the confirmation opens. */
  onDisconnect: () => void;
}) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const workspace = view.connection?.workspace;
  const account = view.connection?.account ?? null;
  // Only an owner or admin can connect again; for anyone else the
  // workspace's connection is what counts, and it still works.
  const needsReconnect = canManage && account?.status === "revoked";
  const key = keyOf(view);
  // A Connect again that failed or was cancelled leaves the row needing
  // it: nothing to say then.
  const justConnected = view.connecting === "idle" && !needsReconnect;
  useEffect(() => {
    if (!justConnected || focusWhenConnectedRef.current !== key) {
      return;
    }
    focusWhenConnectedRef.current = null;
    headingRef.current?.focus();
    onConnected();
  }, [justConnected, key, focusWhenConnectedRef, onConnected]);
  if (workspace === undefined || workspace === null) {
    return null;
  }
  const day = connectedDay(workspace.connectedAt);
  const waiting = view.connecting === "waiting" || view.connecting === "finishing";
  return (
    <div className="flex flex-col">
      <div className="flex items-center gap-3.5 border-y py-4">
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
            {needsReconnect
              ? reconnectLines[account.revokedReason ?? "slack"]
              : workspace.connectedByName === null
                ? `Connected on ${day}.`
                : `Connected on ${day} by ${workspace.connectedByName}.`}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5 text-[13px]/[18px]">
          <StatusDot variant={needsReconnect ? "attention" : "connected"} />
          {needsReconnect ? "Needs connecting again" : "Connected"}
        </div>
        {needsReconnect ? (
          <Button
            size="md"
            disabled={view.connecting !== "idle"}
            onClick={() =>
              slack.act(() => window.zeke.connectSlack(view.accountId, view.workspaceId))
            }
          >
            Connect again
          </Button>
        ) : null}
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
              <DropdownMenuItem variant="destructive" onSelect={onDisconnect}>
                Disconnect Slack…
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </div>
      {needsReconnect ? (
        <div className="pt-4">
          {waiting ? (
            <WaitingForBrowser view={view} slack={slack} />
          ) : (
            <CodeForm
              slack={slack}
              disabled={view.connecting === "opening"}
              label="Have a code from Slack's page?"
              help="If you approved Zeke Sync in your browser and Zeke did not open, paste the code Slack's page shows."
            />
          )}
        </div>
      ) : null}
    </div>
  );
}
