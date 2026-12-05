import type { SlackSharedInvite } from "@zeke/shared";
import { ChevronRightIcon } from "lucide-react";
import { useId } from "react";
import { useAnnouncedLine } from "../lib/useAnnouncedLine.ts";
import type { SlackController, SlackWorkspace } from "../lib/useSlack.ts";
import { CodeForm, WaitingForBrowser } from "./slack-connect-card.tsx";
import { FailureLine } from "./slack-failure-line.tsx";
import { Button } from "./ui/button.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "./ui/collapsible.tsx";
import { StatusDot } from "./ui/status-dot.tsx";
import { Switch } from "./ui/switch.tsx";

/**
 * Slack Connect shared channels UI (issue #101):
 *
 * - {@link SharedChannelsSwitchRow}: workspace-level switch in Settings › Slack
 *   for owners and admins (`workspace.sharedChannels.canChange`). Turning it on
 *   when Zeke Sync does not yet hold the incremental shared-channel bot scopes
 *   starts incremental workspace OAuth (`sharedChannels: true`) so nobody else
 *   has to reconnect; when scopes are already granted, toggles the workspace
 *   setting directly.
 * - {@link SlackSharedInviteBanner}: unobtrusive top banner on a channel page
 *   while an external Slack Connect invite is pending or declined; clears
 *   automatically once accepted.
 */
export function SharedChannelsSwitchRow({
  view,
  slack,
}: {
  view: SlackWorkspace;
  slack: SlackController;
}) {
  const lineId = useId();
  const savingId = useId();
  const sharedChannels = view.connection?.workspace?.sharedChannels;
  const failure = view.sharedChannelsFailure;
  const announceFailure = useAnnouncedLine(failure !== null);
  if (sharedChannels === undefined || sharedChannels.canChange !== true) {
    return null;
  }
  const missingScopesWhileOn = sharedChannels.enabled && !sharedChannels.hasScopes;
  const openingOAuth = view.connectingSharedChannels === true && view.connecting === "opening";
  const waitingOAuth =
    view.connectingSharedChannels === true &&
    (view.connecting === "waiting" || view.connecting === "finishing");
  const approveForSharedChannels = () =>
    void slack.act(() => window.zeke.connectSlack(view.accountId, view.workspaceId, true));
  const toggle = (enabled: boolean) => {
    if (enabled && !sharedChannels.hasScopes) {
      approveForSharedChannels();
      return;
    }
    void slack.act(() =>
      window.zeke.setSlackSharedChannels(view.accountId, view.workspaceId, enabled),
    );
  };
  const description = missingScopesWhileOn
    ? "Approve Zeke Sync again so owners and admins can create shared channels with other companies. Requires a paid Slack plan."
    : sharedChannels.enabled
      ? "Owners and admins can create Slack Connect channels with people at other companies from Create channel. Requires a paid Slack plan."
      : sharedChannels.hasScopes
        ? "Let owners and admins create Slack Connect channels with people at other companies from Create channel. Requires a paid Slack plan."
        : "Let owners and admins create Slack Connect channels with people at other companies from Create channel. Turning this on asks Slack to approve shared-channel permissions for Zeke Sync so nobody else has to reconnect. Requires a paid Slack plan.";
  const stateAttr = sharedChannels.enabled
    ? sharedChannels.hasScopes
      ? "on"
      : "missing-scopes"
    : "off";
  return (
    <section
      aria-label="Shared channels (Slack Connect)"
      data-shared-channels={stateAttr}
      className="flex flex-col gap-3 border-t py-4"
    >
      <div className="flex items-center gap-3.5">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h2 className="text-sm/5 font-medium">Shared channels (Slack Connect)</h2>
          {missingScopesWhileOn ? (
            <p className="flex items-center gap-[7px] text-[13px]/[18px] font-medium text-destructive">
              <StatusDot variant="attention" />
              Zeke Sync needs shared-channel permissions in Slack
            </p>
          ) : null}
          <p id={lineId} className="text-[13px]/[18px] text-muted-foreground">
            {description}
          </p>
        </div>
        {missingScopesWhileOn ? (
          <Button
            size="md"
            variant="outline"
            disabled={view.connecting !== "idle"}
            onClick={approveForSharedChannels}
          >
            Approve in Slack
          </Button>
        ) : null}
        {view.switchingSharedChannels ? (
          <span id={savingId} className="sr-only">
            Saving…
          </span>
        ) : null}
        <Switch
          aria-label="Shared channels (Slack Connect)"
          aria-describedby={view.switchingSharedChannels ? `${lineId} ${savingId}` : lineId}
          checked={sharedChannels.enabled}
          unavailable={view.switchingSharedChannels || view.connecting !== "idle"}
          onCheckedChange={toggle}
        />
      </div>
      {openingOAuth ? (
        <p role="status" className="text-[13px]/[18px] text-muted-foreground">
          Opening Slack in your browser…
        </p>
      ) : null}
      {waitingOAuth ? (
        <WaitingForBrowser view={view} slack={slack} purpose="workspace" />
      ) : openingOAuth || sharedChannels.hasScopes ? null : (
        // Folded away until asked for: lets an admin paste a completed
        // shared-channel approval code if Zeke restarted while Slack was open.
        <Collapsible>
          <CollapsibleTrigger variant="disclosure">
            <ChevronRightIcon aria-hidden="true" />
            Have a code?
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <CodeForm
              slack={slack}
              purpose="workspace"
              disabled={view.connecting !== "idle"}
              label="Code from Slack's page"
              help="If you approved Zeke Sync in your browser and Zeke did not open, paste the code Slack's page shows."
            />
          </CollapsiblePanel>
        </Collapsible>
      )}
      {failure === null ? null : (
        <FailureLine
          text={failure.notice}
          announce={announceFailure}
          onTryAgain={failure.canRetry ? () => toggle(failure.enabled) : undefined}
        />
      )}
    </section>
  );
}

/**
 * Top banner inside a channel synced via Slack Connect while its external
 * invite is still waiting for acceptance or was declined. Renders nothing
 * once accepted or when no invite metadata is present.
 */
export function SlackSharedInviteBanner({
  sharedInvite,
}: {
  sharedInvite: SlackSharedInvite | null | undefined;
}) {
  if (sharedInvite === undefined || sharedInvite === null || sharedInvite.status === "accepted") {
    return null;
  }
  if (sharedInvite.status === "pending") {
    return (
      <div
        role="status"
        data-shared-invite="pending"
        className="flex shrink-0 items-center gap-2 border-b bg-muted/30 px-6 py-2 text-[13px]/[18px] text-muted-foreground"
      >
        <StatusDot variant="working" />
        <p className="min-w-0 wrap-anywhere">
          Waiting for{" "}
          <span className="font-medium text-foreground">{sharedInvite.recipientEmail}</span> to
          accept the Slack Connect invite.
        </p>
      </div>
    );
  }
  return (
    <div
      role="status"
      data-shared-invite="declined"
      className="flex shrink-0 items-center gap-2 border-b bg-muted/30 px-6 py-2 text-[13px]/[18px] text-muted-foreground"
    >
      <StatusDot variant="attention" />
      <p className="min-w-0 wrap-anywhere">
        <span className="font-medium text-destructive">Invite declined</span>
        <span aria-hidden="true"> · </span>
        {sharedInvite.recipientEmail} declined the Slack Connect invite.
      </p>
    </div>
  );
}
