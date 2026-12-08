import {
  canManageSlack,
  canInvitePeople,
  canMatchSlackPeople,
  canSeeSlackPeople,
} from "@zeke/shared/workspacePermissions";
import { useCallback, useEffect, useRef, useState } from "react";
import { connectionKeyOf, keyOf } from "../lib/slackFocus.ts";
import type { AccountsController } from "../lib/useAccounts.ts";
import { type ChannelsController, channelsOf } from "../lib/useChannels.ts";
import type { MembersPageController } from "../lib/useMembers.ts";
import { type SlackController, slackOf } from "../lib/useSlack.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { findSelectedEntry } from "../lib/workspaces.ts";
import { Notice } from "./notice.tsx";
import { ConnectCard } from "./slack-connect-card.tsx";
import { ConnectedRows } from "./slack-connected-rows.tsx";
import { HeldChannels } from "./slack-auto-sync.tsx";
import { ConnectionTabs } from "./slack-connection-tabs.tsx";
import { DisconnectSlackDialog, type SlackDialogTarget } from "./slack-dialogs.tsx";
import { Button } from "./ui/button.tsx";

/**
 * Settings › Slack, for the selected workspace: before Slack is connected,
 * a card that connects it (owners and admins; others are told to ask
 * one, `slack-connect-card.tsx`), and while it is connected, for owners
 * and admins a bar with Refresh from Slack and the ⋯ menu (Disconnect
 * Slack…, which asks first), then the workspace's card beside the
 * person's own Slack account, which every member connects and
 * disconnects for themselves (`slack-connected-rows.tsx`,
 * `slack-own-account.tsx`). When the person's
 * own token stopped working (Slack ended it, or this server can no longer
 * read it), their row says why, with Connect again. The card, and the
 * account's row while it is not connected (behind "Have a code?"), always
 * take the code Slack's page shows, so the page's fallback works even
 * after Zeke was restarted; while a connection waits for the browser, its
 * card or row says so and shows the field. Every failure says why, with
 * Try again where trying again can help: a failed Refresh, own disconnect
 * or match in the row it was taken from, the others in the notice below.
 *
 * The confirmation of Disconnect lives here, not in the connected rows,
 * so it survives them: once Slack is disconnected the focus goes to the
 * card's Connect button. Once a connection started here finishes, the row
 * it connected (the workspace's, or the person's own) takes the focus, and
 * the page says once, politely, what is connected: only for the workspace
 * whose connection it was, so switching to another connected workspace
 * meanwhile moves and says nothing.
 *
 * Under them, for an owner or admin, the new Slack channels auto-sync
 * holds for a name taken in Zeke (`slack-auto-sync.tsx`); then, for
 * everyone but guests, the connection's tabs
 * (`slack-connection-tabs.tsx`): Channels (`slack-channels.tsx`), then
 * People (`slack-people.tsx`).
 */
/**
 * How long the polite region stays empty before a sentence: a sentence
 * said again is announced again only after the region changed.
 */
const announceGapMillis = 100;

export function SlackSettings({
  slack,
  workspaces,
  accounts,
  members,
  channels,
}: {
  slack: SlackController;
  workspaces: WorkspacesController;
  accounts: AccountsController;
  members: MembersPageController;
  channels: ChannelsController;
}) {
  const selected = findSelectedEntry(workspaces.view);
  const [confirming, setConfirming] = useState<SlackDialogTarget | null>(null);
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
            workspaceName={selected.workspace.name}
            menuButtonRef={menuButtonRef}
            focusWhenConnectedRef={focusRowsWhenConnectedRef}
            onConnected={announceConnected}
            onOwnConnected={announceOwnConnected}
            onDisconnect={() =>
              setConfirming({ accountId: view.accountId, workspaceId: view.workspaceId })
            }
            showAutoSync={canSeeSlackPeople(selected.workspace.role)}
          />
          {connection.workspace?.autoSync?.canChange === true ? (
            // Keyed like the tabs: another workspace asks for its own list.
            <HeldChannels key={`held ${keyOf(view)}`} view={view} slack={slack} />
          ) : null}
          {canSeeSlackPeople(selected.workspace.role) ? (
            <ConnectionTabs
              // Another workspace starts its tabs afresh: the tab, the
              // search and what each tab asked for.
              key={`tabs ${keyOf(view)}`}
              view={view}
              slack={slack}
              members={members}
              zekeChannels={channelsOf(channels, selected)}
              canManage={canManage}
              canMatch={canMatchSlackPeople(selected.workspace.role)}
              canInvite={canInvitePeople(selected.workspace.role)}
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
      <DisconnectSlackDialog
        target={confirming}
        slack={slack}
        onClose={() => setConfirming(null)}
        finalFocus={() =>
          menuButtonRef.current?.isConnected === true
            ? menuButtonRef.current
            : connectButtonRef.current
        }
        beforeDisconnect={() => {
          focusCardOnMountRef.current = true;
        }}
        afterDisconnect={(done) => {
          // Not disconnected: no card replaces the rows now, so a card
          // later (Slack ending the connection) must not take the focus.
          if (!done) {
            focusCardOnMountRef.current = false;
          }
        }}
      />
    </div>
  );
}
