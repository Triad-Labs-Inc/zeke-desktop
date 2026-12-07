import type { SlackReadMarkState } from "@zeke/shared/slackReadMarks";
import { ChevronRightIcon } from "lucide-react";
import { type RefObject, useId, useRef, useState } from "react";
import { connectionKeyOf, useFocusWhenConnected } from "../lib/slackFocus.ts";
import { useAnnouncedLine } from "../lib/useAnnouncedLine.ts";
import type { SlackController, SlackWorkspace } from "../lib/useSlack.ts";
import { InitialAvatar } from "./person-avatar.tsx";
import { SlackCard, SlackCardHeader, SlackRecoveryCard } from "./slack-card.tsx";
import { slackBotReady } from "./slack-connect-bar.tsx";
import { CodeForm, WaitingForBrowser } from "./slack-connect-card.tsx";
import { DisconnectOwnSlackDialog, type DisconnectOwnSlackTarget } from "./slack-dialogs.tsx";
import { FailureLine } from "./slack-failure-line.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "./ui/collapsible.tsx";
import { StatusDot } from "./ui/status-dot.tsx";

/** What the person's own row says, by the account's state and why a revoked one stopped. */
const ownAccountLines = {
  none: "Not connected. You can read linked channels; connect to write in them.",
  // Only once Zeke Sync is approved (a server with `SLACK_BOT=on`).
  noneThroughBot:
    "Not connected. In linked channels you post as Zeke Sync under your name; connect to post as yourself.",
  connected: "Connected. What you write in a linked channel is posted to Slack as you.",
  slack: "Slack disconnected your account. Zeke no longer posts to Slack as you.",
  unreadable: "Zeke can no longer read this connection. Connect again.",
} as const;

/**
 * Whether read marks are on for a connected account, by the server's
 * `readMarks`. Their Slack permission (`channels:write`, `groups:write`)
 * is broad, so the line that says they are on says that too.
 */
export const readMarkLines: Record<SlackReadMarkState, string> = {
  on: "Read marks sync to Slack: a channel you read here is marked read there. Slack's permission for this also allows archiving, renaming and inviting to channels; Zeke never does those. To turn read marks off, disconnect and connect again without allowing them.",
  "server-off": "Read marks are off: this server does not ask Slack for them.",
  "not-granted":
    "Read marks are off: you did not allow them when you connected. Disconnect and connect again to allow them.",
  refused:
    "Read marks are off: Slack refused them for your account. Disconnect and connect again to try again.",
};

/**
 * "Your Slack account", the card beside the workspace's, for every member:
 * connect it to write in linked channels as yourself, or disconnect it
 * (which asks first, about the workspace on screen when it opened). A
 * revoked account says why (Slack ended it, or this server can no longer
 * read it) in an error-toned recovery box, with Connect again and Have a
 * code? inside it. When Zeke read the people from Slack
 * and found none matched to this person, the card says so: Zeke looks for
 * them by their email. A connected account's card says whether read marks
 * are on, and why not. Once their own connection started here finishes,
 * the card takes the focus. A disconnect that failed says so in the card,
 * with Try again.
 */
export function OwnAccountRow({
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
  const [confirming, setConfirming] = useState<DisconnectOwnSlackTarget | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const headingId = useId();
  // Disconnect, or Connect in its place: once the account is disconnected
  // the confirmation gives the focus to Connect.
  const actionButton = useRef<HTMLButtonElement>(null);
  const account = view.connection?.account ?? null;
  const people = view.connection?.people ?? null;
  const announceDisconnectFailure = useAnnouncedLine(view.disconnectAccountFailure !== null);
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
  const botReady = slackBotReady(view);
  const line =
    account === null
      ? botReady
        ? ownAccountLines.noneThroughBot
        : ownAccountLines.none
      : account.status === "connected"
        ? ownAccountLines.connected
        : ownAccountLines[account.revokedReason ?? "slack"];
  const revoked = account?.status === "revoked";
  const notFound =
    account?.status !== "connected" &&
    people !== null &&
    people.readAt !== null &&
    !people.ownPersonFound;
  return (
    <SlackCard aria-labelledby={headingId}>
      <SlackCardHeader
        leading={<InitialAvatar userId={view.accountId} name={personName} size="lg" />}
      >
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <h2
            id={headingId}
            ref={headingRef}
            tabIndex={-1}
            className="text-sm/5 font-medium outline-none"
          >
            Your Slack account
          </h2>
          {account?.status === "connected" ? (
            <Badge variant="connected">
              <StatusDot variant="connected" />
              Connected
            </Badge>
          ) : account?.status === "revoked" ? (
            <Badge variant="danger">
              <StatusDot variant="attention" />
              Needs connecting again
            </Badge>
          ) : null}
        </div>
        {revoked ? null : <p className="text-[13px]/[18px] text-muted-foreground">{line}</p>}
      </SlackCardHeader>
      {account?.status === "connected" && account.readMarks !== undefined ? (
        <p className="text-xs/[18px] text-muted-foreground">{readMarkLines[account.readMarks]}</p>
      ) : null}
      {notFound ? (
        <p className="text-xs/[18px] text-muted-foreground">
          Zeke found no one in Slack with your email.
        </p>
      ) : null}
      {revoked ? (
        <SlackRecoveryCard
          tone="error"
          title="Connect your Slack account again"
          description={line}
          actions={
            <Button
              ref={actionButton}
              size="md"
              disabled={view.connecting !== "idle"}
              onClick={connect}
            >
              Connect again
            </Button>
          }
        >
          {waiting ? (
            <WaitingForBrowser view={view} slack={slack} purpose="own" />
          ) : (
            <HaveACode view={view} slack={slack} />
          )}
        </SlackRecoveryCard>
      ) : (
        <>
          <div className="flex items-center gap-2">
            {account?.status === "connected" ? (
              <Button
                ref={actionButton}
                variant="outline"
                size="md"
                disabled={view.disconnectingAccount}
                onClick={() =>
                  setConfirming({
                    accountId: view.accountId,
                    workspaceId: view.workspaceId,
                    hasActiveDmSync: view.connection?.dmSync?.state === "active",
                  })
                }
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
                Connect
              </Button>
            )}
          </div>
          {waiting ? (
            <WaitingForBrowser view={view} slack={slack} purpose="own" />
          ) : account?.status === "connected" ? null : (
            <HaveACode view={view} slack={slack} />
          )}
        </>
      )}
      {view.disconnectAccountFailure === null ? null : (
        <FailureLine
          text={view.disconnectAccountFailure}
          announce={announceDisconnectFailure}
          onTryAgain={() =>
            void slack.act(() =>
              window.zeke.disconnectOwnSlack(
                view.accountId,
                view.workspaceId,
                view.disconnectAccountRemoveCopies,
              ),
            )
          }
        />
      )}
      <DisconnectOwnSlackDialog
        target={confirming}
        slack={slack}
        onClose={() => setConfirming(null)}
        finalFocus={() => actionButton.current}
      />
    </SlackCard>
  );
}

/**
 * "Have a code?", folded away until asked for: the code is the page's
 * fallback when Zeke did not open, which a connection waiting here shows.
 */
function HaveACode({ view, slack }: { view: SlackWorkspace; slack: SlackController }) {
  return (
    <Collapsible>
      <CollapsibleTrigger variant="disclosure">
        <ChevronRightIcon aria-hidden="true" />
        Have a code?
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <CodeForm
          slack={slack}
          purpose="own"
          disabled={view.connecting !== "idle"}
          label="Code from Slack's page"
          help="If you approved Zeke Sync in your browser and Zeke did not open, paste the code Slack's page shows."
        />
      </CollapsiblePanel>
    </Collapsible>
  );
}
