import {
  canManageSlack,
  canMatchSlackPeople,
  canSeeSlackPeople,
} from "@zeke/shared/workspacePermissions";
import { maxPastedSlackCodeLength } from "@zeke/shared/desktopSlackLinks";
import { slackPeopleQueryMaxLength } from "@zeke/shared/slackPeopleLimits";
import { ChevronRightIcon, EllipsisIcon, SearchIcon } from "lucide-react";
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
import type { AccountsController } from "../lib/useAccounts.ts";
import type { MembersController } from "../lib/useMembers.ts";
import { type SlackController, type SlackWorkspace, slackOf } from "../lib/useSlack.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { findSelectedEntry } from "../lib/workspaces.ts";
import { Notice } from "./notice.tsx";
import { InitialAvatar } from "./person-avatar.tsx";
import { SlackMark } from "./slack-mark.tsx";
import { SlackPeople } from "./slack-people.tsx";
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
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "./ui/collapsible.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { Input } from "./ui/input.tsx";
import { Label } from "./ui/label.tsx";
import { StatusDot } from "./ui/status-dot.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs.tsx";

/**
 * Settings › Slack, for the selected workspace: before Slack is connected,
 * a card that connects it (owners and admins; others are told to ask
 * one), and while it is connected, the workspace's row with its ⋯ menu
 * (Refresh from Slack, and Disconnect Slack…, which asks first) and the
 * person's own Slack account, which every member connects and disconnects
 * for themselves. When the person's own token stopped working (Slack ended
 * it, or this server can no longer read it), their row says why, with
 * Connect again. The card, and the account's row while it is not
 * connected (behind "Have a code?"), always take the code Slack's page
 * shows, so the page's fallback works even after Zeke was restarted;
 * while a connection waits for the browser, its card or row says so and
 * shows the field. Every failure says why, with
 * Try again where trying again can help.
 *
 * The confirmation of Disconnect lives here, not in the connected rows,
 * so it survives them: once Slack is disconnected the focus goes to the
 * card's Connect button. Once a connection started here finishes, the row
 * it connected (the workspace's, or the person's own) takes the focus, and
 * the page says once, politely, what is connected: only for the workspace
 * whose connection it was, so switching to another connected workspace
 * meanwhile moves and says nothing.
 *
 * Under them, for everyone but guests, the connection's tabs: People
 * (`slack-people.tsx`) for now; Channels comes first once it exists.
 */
/**
 * How long the polite region stays empty before a sentence: a sentence
 * said again is announced again only after the region changed.
 */
const announceGapMillis = 100;

/** One workspace of one account, as one value to compare. */
const keyOf = (view: SlackWorkspace) => `${view.accountId} ${view.workspaceId}`;

/** A connection of one workspace of one account, and what it is for. */
const connectionKeyOf = (view: SlackWorkspace, purpose: "workspace" | "own") =>
  `${keyOf(view)} ${purpose}`;

export function SlackSettings({
  slack,
  workspaces,
  accounts,
  members,
}: {
  slack: SlackController;
  workspaces: WorkspacesController;
  accounts: AccountsController;
  members: MembersController;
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
  const announceOwnConnected = useCallback(
    () => announce("Your Slack account is connected."),
    [announce],
  );
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const connectButtonRef = useRef<HTMLButtonElement>(null);
  // Set when Disconnect is confirmed: the card that replaces the rows
  // takes the focus they held.
  const focusCardOnMountRef = useRef(false);
  // The connection (`connectionKeyOf`) started here that is on its way, or
  // `null`: the row it connects takes the focus once it finishes, the
  // workspace's (which replaces the card) or the person's own.
  const focusRowsWhenConnectedRef = useRef<string | null>(null);
  const view =
    selected === undefined
      ? undefined
      : slackOf(slack.view, selected.accountId, selected.workspace.id);
  const connecting = view?.connecting ?? "idle";
  const connectionKey = view === undefined ? null : connectionKeyOf(view, view.connectingPurpose);
  // Children's effects run first: the rows, in the render where the
  // connection finishes, still find the mark this effect set on an earlier
  // render, and it is cleared after them, connected or not.
  useEffect(() => {
    focusRowsWhenConnectedRef.current = connecting === "idle" ? null : connectionKey;
  }, [connecting, connectionKey, focusRowsWhenConnectedRef]);
  if (selected === undefined) {
    return null;
  }
  const canManage = canManageSlack(selected.workspace.role);
  const personName =
    accounts.view?.accounts.find((account) => account.id === selected.accountId)?.name ?? "";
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
        <>
          <ConnectedRows
            view={view}
            slack={slack}
            canManage={canManage}
            personName={personName}
            menuButtonRef={menuButtonRef}
            focusWhenConnectedRef={focusRowsWhenConnectedRef}
            onConnected={announceConnected}
            onOwnConnected={announceOwnConnected}
            onDisconnect={() => setConfirming(true)}
          />
          {canSeeSlackPeople(selected.workspace.role) ? (
            <ConnectionTabs
              // Another workspace starts its tabs afresh: the tab, the
              // search and what the People tab asked for.
              key={keyOf(view)}
              view={view}
              slack={slack}
              members={members}
              canMatch={canMatchSlackPeople(selected.workspace.role)}
            />
          ) : null}
        </>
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

/**
 * Moves the focus to `heading` and asks the page to say so (`onConnected`)
 * once a connection started here for this very row (`connectionKey`) has
 * just finished and `connectedNow` holds: the row is connected.
 */
function useFocusWhenConnected({
  connectedNow,
  connectionKey,
  focusWhenConnectedRef,
  heading,
  onConnected,
}: {
  connectedNow: boolean;
  connectionKey: string;
  focusWhenConnectedRef: RefObject<string | null>;
  heading: RefObject<HTMLHeadingElement | null>;
  onConnected: () => void;
}) {
  useEffect(() => {
    if (!connectedNow || focusWhenConnectedRef.current !== connectionKey) {
      return;
    }
    focusWhenConnectedRef.current = null;
    heading.current?.focus();
    onConnected();
  }, [connectedNow, connectionKey, focusWhenConnectedRef, heading, onConnected]);
}

/**
 * The workspace's row and the person's own account, while Slack is
 * connected. When a connection started here for this very workspace has
 * just finished (`focusWhenConnectedRef`), the row it connected takes the
 * focus (its heading) and asks the page to say so (`onConnected`,
 * `onOwnConnected`).
 */
function ConnectedRows({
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
  return (
    <div className="flex flex-col">
      <div className="flex items-center gap-3.5 border-t py-4">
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
              <DropdownMenuItem
                disabled={view.refreshing}
                onSelect={() =>
                  void slack.act(() =>
                    window.zeke.refreshSlackPeople(view.accountId, view.workspaceId),
                  )
                }
              >
                Refresh from Slack
              </DropdownMenuItem>
              <DropdownMenuItem variant="destructive" onSelect={onDisconnect}>
                Disconnect Slack…
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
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

/** What the person's own row says, by the account's state and why a revoked one stopped. */
const ownAccountLines = {
  none: "Not connected. You can read linked channels; connect to write in them.",
  connected: "Connected. What you write in a linked channel is posted to Slack as you.",
  slack: "Slack disconnected your account. Zeke no longer posts to Slack as you.",
  unreadable: "Zeke can no longer read this connection. Connect again.",
} as const;

/**
 * "Your Slack account", for every member: connect it to write in linked
 * channels as yourself, or disconnect it (which asks first). A revoked
 * account says why (Slack ended it, or this server can no longer read
 * it) and offers Connect again. When Zeke read the people from Slack and
 * found none matched to this person, the row says so: Zeke looks for them
 * by their email. Once their own connection started here finishes, the
 * row takes the focus.
 */
function OwnAccountRow({
  view,
  slack,
  personName,
  focusWhenConnectedRef,
  onConnected,
}: {
  view: SlackWorkspace;
  slack: SlackController;
  personName: string;
  focusWhenConnectedRef: RefObject<string | null>;
  onConnected: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  // Disconnect, or Connect in its place: once the account is disconnected
  // the confirmation gives the focus to Connect.
  const actionButton = useRef<HTMLButtonElement>(null);
  const account = view.connection?.account ?? null;
  const people = view.connection?.people ?? null;
  useFocusWhenConnected({
    connectedNow: view.connecting === "idle" && account?.status === "connected",
    connectionKey: connectionKeyOf(view, "own"),
    focusWhenConnectedRef,
    heading: headingRef,
    onConnected,
  });
  const waiting =
    view.connectingPurpose === "own" &&
    (view.connecting === "waiting" || view.connecting === "finishing");
  const connect = () =>
    void slack.act(() => window.zeke.connectOwnSlack(view.accountId, view.workspaceId));
  const line =
    account === null
      ? ownAccountLines.none
      : account.status === "connected"
        ? ownAccountLines.connected
        : ownAccountLines[account.revokedReason ?? "slack"];
  const notFound =
    account?.status !== "connected" &&
    people !== null &&
    people.readAt !== null &&
    !people.ownPersonFound;
  return (
    <div className="flex flex-col border-y">
      <div className="flex items-center gap-3.5 py-4">
        <InitialAvatar userId={view.accountId} name={personName} size="lg" />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h2 ref={headingRef} tabIndex={-1} className="text-sm/5 font-medium outline-none">
            Your Slack account
          </h2>
          <p className="text-[13px]/[18px] text-muted-foreground">{line}</p>
          {notFound ? (
            <p className="text-[13px]/[18px] text-muted-foreground">
              Zeke found no one in Slack with your email.
            </p>
          ) : null}
        </div>
        {account?.status === "revoked" ? (
          <div className="flex shrink-0 items-center gap-1.5 text-[13px]/[18px]">
            <StatusDot variant="attention" />
            Needs connecting again
          </div>
        ) : null}
        {account?.status === "connected" ? (
          <Button
            ref={actionButton}
            variant="outline"
            size="md"
            disabled={view.disconnectingAccount}
            onClick={() => setConfirming(true)}
          >
            Disconnect
          </Button>
        ) : (
          <Button
            ref={actionButton}
            size="md"
            disabled={view.connecting !== "idle"}
            onClick={connect}
          >
            {account === null ? "Connect" : "Connect again"}
          </Button>
        )}
      </div>
      {waiting ? (
        <div className="pb-4">
          <WaitingForBrowser view={view} slack={slack} />
        </div>
      ) : account?.status === "connected" ? null : (
        // Folded away until asked for: the code is the page's fallback
        // when Zeke did not open, which a connection waiting here shows.
        <Collapsible className="pb-4">
          <CollapsibleTrigger className="group/code inline-flex items-center gap-1 self-start text-[13px]/[18px] font-medium text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
            <ChevronRightIcon
              aria-hidden="true"
              className="size-3.5 transition-transform group-data-open/code:rotate-90"
            />
            Have a code?
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <CodeForm
              slack={slack}
              disabled={view.connecting !== "idle"}
              label="Code from Slack's page"
              help="If you approved Zeke Sync in your browser and Zeke did not open, paste the code Slack's page shows."
            />
          </CollapsiblePanel>
        </Collapsible>
      )}
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent finalFocus={() => actionButton.current}>
          <AlertDialogHeader>
            <AlertDialogTitle>Disconnect your Slack account?</AlertDialogTitle>
            <AlertDialogDescription>
              Zeke stops posting to Slack as you. You can still read linked channels, but not write
              in them.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              action={() =>
                slack.act(() => window.zeke.disconnectOwnSlack(view.accountId, view.workspaceId))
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

/** The connection's tabs. */
type ConnectionTab = "people";

/**
 * The connection's tabs, each with its count, and the active tab's search
 * box at the end of their row. Only People exists so far; Channels goes
 * first in the list once it does, with its own search in the same place.
 */
function ConnectionTabs({
  view,
  slack,
  members,
  canMatch,
}: {
  view: SlackWorkspace;
  slack: SlackController;
  members: MembersController;
  canMatch: boolean;
}) {
  const [tab, setTab] = useState<ConnectionTab>("people");
  const [peopleQuery, setPeopleQuery] = useState(view.people?.query ?? "");
  const count = view.connection?.people?.count ?? null;
  return (
    <Tabs<ConnectionTab>
      value={tab}
      onValueChange={(value) => {
        if (value !== null) setTab(value);
      }}
    >
      <div className="flex items-center justify-between gap-3">
        <TabsList aria-label="Slack connection">
          <TabsTrigger value="people">
            People
            {count === null ? null : (
              <>
                <span
                  aria-hidden="true"
                  className="text-[13px]/[18px] font-normal text-muted-foreground"
                >
                  {count}
                </span>
                <span className="sr-only"> ({count})</span>
              </>
            )}
          </TabsTrigger>
        </TabsList>
        {tab === "people" ? (
          <TabSearch
            label="Search people"
            value={peopleQuery}
            onValueChange={setPeopleQuery}
            maxLength={slackPeopleQueryMaxLength}
          />
        ) : null}
      </div>
      <TabsContent value="people">
        <SlackPeople
          view={view}
          slack={slack}
          members={members}
          canMatch={canMatch}
          query={peopleQuery}
        />
      </TabsContent>
    </Tabs>
  );
}

/**
 * The active tab's search box, in the tabs row. A plain text field with
 * the search role: Chromium's search field would add a clear button of its
 * own, drawn outside our tokens.
 */
function TabSearch({
  label,
  value,
  onValueChange,
  maxLength,
}: {
  label: string;
  value: string;
  onValueChange: (value: string) => void;
  maxLength: number;
}) {
  return (
    <div className="relative w-[220px] shrink-0">
      <SearchIcon
        aria-hidden="true"
        className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
      />
      <Input
        type="text"
        role="searchbox"
        aria-label={label}
        placeholder={label}
        value={value}
        onValueChange={onValueChange}
        maxLength={maxLength}
        autoComplete="off"
        spellCheck={false}
        className="h-[30px] pl-8"
      />
    </div>
  );
}
