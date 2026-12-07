import type { SlackSharedInvite } from "@zeke/shared";
import { ChevronRightIcon } from "lucide-react";
import { useMemo } from "react";
import { sharedChannelPartnerLabel, sharedChannelPartners } from "../lib/sharedChannelPartners.ts";
import type { SlackController, SlackWorkspace } from "../lib/useSlack.ts";
import { SlackRecoveryCard } from "./slack-card.tsx";
import { CodeForm, WaitingForBrowser } from "./slack-connect-card.tsx";
import { SlackSwitchRow } from "./slack-dms.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "./ui/collapsible.tsx";
import { StatusDot } from "./ui/status-dot.tsx";

/**
 * Slack Connect shared channels UI (issue #101):
 *
 * - {@link SharedChannelsSwitchRow}: workspace-level switch in Settings › Slack
 *   for owners and admins (`workspace.sharedChannels.canChange`). Turning it on
 *   when Zeke Sync does not yet hold the incremental shared-channel bot scopes
 *   starts incremental workspace OAuth (`sharedChannels: true`) so nobody else
 *   has to reconnect; when scopes are already granted, toggles the workspace
 *   setting directly.
 * - {@link SharedChannelMark}: the EXT pill and partner line after a shared
 *   channel's heading.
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
  const sharedChannels = view.connection?.workspace?.sharedChannels;
  const failure = view.sharedChannelsFailure;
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
  const description = sharedChannels.enabled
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
    <SlackSwitchRow
      title="Shared channels (Slack Connect)"
      description={description}
      switchLabel="Shared channels (Slack Connect)"
      checked={sharedChannels.enabled}
      unavailable={view.switchingSharedChannels || view.connecting !== "idle"}
      saving={view.switchingSharedChannels}
      onCheckedChange={toggle}
      failure={
        failure === null
          ? null
          : {
              notice: failure.notice,
              onTryAgain: failure.canRetry ? () => toggle(failure.enabled) : undefined,
            }
      }
      dataAttr={{ "data-shared-channels": stateAttr }}
    >
      {missingScopesWhileOn ? (
        <SlackRecoveryCard
          tone="warning"
          title="Zeke Sync needs shared-channel permissions in Slack"
          description="Approve Zeke Sync again so owners and admins can create shared channels with other companies. Nobody else has to reconnect."
          actions={
            <>
              <Button
                size="md"
                disabled={view.connecting !== "idle"}
                onClick={approveForSharedChannels}
              >
                Approve in Slack
              </Button>
              <span className="text-xs/4 text-muted-foreground">Requires a paid Slack plan</span>
            </>
          }
        >
          <SharedChannelsOAuthProgress
            view={view}
            slack={slack}
            openingOAuth={openingOAuth}
            waitingOAuth={waitingOAuth}
            hasScopes={sharedChannels.hasScopes}
          />
        </SlackRecoveryCard>
      ) : (
        <SharedChannelsOAuthProgress
          view={view}
          slack={slack}
          openingOAuth={openingOAuth}
          waitingOAuth={waitingOAuth}
          hasScopes={sharedChannels.hasScopes}
        />
      )}
    </SlackSwitchRow>
  );
}

/**
 * Opening Slack, waiting for the browser, or, folded away until asked for,
 * "Have a code?": it lets an admin paste a completed shared-channel
 * approval code if Zeke restarted while Slack was open.
 */
function SharedChannelsOAuthProgress({
  view,
  slack,
  openingOAuth,
  waitingOAuth,
  hasScopes,
}: {
  view: SlackWorkspace;
  slack: SlackController;
  openingOAuth: boolean;
  waitingOAuth: boolean;
  hasScopes: boolean;
}) {
  return (
    <>
      {openingOAuth ? (
        <p role="status" className="text-[13px]/[18px] text-muted-foreground">
          Opening Slack in your browser…
        </p>
      ) : null}
      {waitingOAuth ? (
        <WaitingForBrowser view={view} slack={slack} purpose="workspace" />
      ) : openingOAuth || hasScopes ? null : (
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
    </>
  );
}

/**
 * After a Slack Connect channel's heading: the amber EXT pill, and who it
 * is shared with ("Shared with Acme Design · Zeke Sync", or "Shared
 * externally · Zeke Sync" while no partner's company is known), read from
 * the loaded messages' partners and the latest external invite
 * (`sharedChannelPartners`).
 */
export function SharedChannelMark({
  messages,
  sharedInvite,
}: {
  messages: Parameters<typeof sharedChannelPartners>[0];
  sharedInvite: SlackSharedInvite | null | undefined;
}) {
  const label = useMemo(
    () => sharedChannelPartnerLabel(sharedChannelPartners(messages, sharedInvite)),
    [messages, sharedInvite],
  );
  return (
    <>
      <Badge variant="external" className="shrink-0">
        <span aria-hidden="true">EXT</span>
        <span className="sr-only">Shared with another company</span>
      </Badge>
      <span
        data-shared-partners=""
        title={label}
        className="min-w-0 truncate text-[13px]/[18px] text-muted-foreground"
      >
        {label}
      </span>
    </>
  );
}

/**
 * Top banner inside a channel synced via Slack Connect while its external
 * invite is still waiting for acceptance or was declined: a calm band of
 * the thread tint while pending, the danger pill's tint once declined,
 * each with a 1px bottom border (never a coloured stripe). Renders nothing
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
        // Muted text reads at AA on the light tint (styles.css).
        data-on-tint=""
        className="flex shrink-0 items-center gap-2 border-b bg-thread-tint px-6 py-2.5 text-[13px]/[18px] text-muted-foreground"
      >
        <StatusDot variant="working" />
        <p className="min-w-0 wrap-anywhere">
          Waiting for{" "}
          <span className="font-medium text-foreground">{sharedInvite.recipientEmail}</span> to
          accept the Slack Connect invite. Messages flow once they accept.
        </p>
      </div>
    );
  }
  return (
    <div
      role="status"
      data-shared-invite="declined"
      className="flex shrink-0 items-center gap-2 border-b bg-pill-danger px-6 py-2.5 text-[13px]/[18px] text-foreground"
    >
      <StatusDot variant="attention" />
      <p className="min-w-0 wrap-anywhere">
        <span className="font-semibold text-pill-danger-foreground">Invite declined</span>
        <span aria-hidden="true"> · </span>
        {sharedInvite.recipientEmail} declined the Slack Connect invite.
      </p>
    </div>
  );
}
