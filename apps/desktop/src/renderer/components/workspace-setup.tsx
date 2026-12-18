import { workspaceNameMaxLength } from "@zeke/shared/workspaceNames";
import { ArrowLeftRightIcon, CheckIcon } from "lucide-react";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { initialOf } from "../lib/initials.ts";
import type {
  WorkspaceSetup,
  WorkspaceSetupController,
  WorkspaceSetupOrigin,
} from "../lib/onboarding.ts";
import { type AccountsController, usableAccounts } from "../lib/useAccounts.ts";
import type { ChannelsController } from "../lib/useChannels.ts";
import {
  connectedSlackOf,
  type SlackController,
  type SlackWorkspace,
  slackOf,
} from "../lib/useSlack.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { cn } from "../lib/utils.ts";
import { afterStudioSaves } from "../lib/studioWorkspaceSwitch.ts";
import { activeAccountIdOf, findSelectedEntry, findWorkspaceEntry } from "../lib/workspaces.ts";
import { Notice } from "./notice.tsx";
import { OnboardingCard, OnboardingDivider, OnboardingTitle } from "./onboarding-layout.tsx";
import { NotRememberedNote } from "./sign-in.tsx";
import { cancelPendingSlack, isWaitingForSlack, SlackBrowserWait } from "./slack-browser-wait.tsx";
import { SlackChannelPicker } from "./slack-channel-picker.tsx";
import { SlackColorMark } from "./slack-mark.tsx";
import { Button } from "./ui/button.tsx";
import { Input } from "./ui/input.tsx";
import { Label } from "./ui/label.tsx";
import { workspaceIconSrc } from "./workspace-avatar.tsx";
import { createWorkspaceDescription, noAccountReason } from "./workspace-form.tsx";
import { ZekeMark } from "./zeke-mark.tsx";

/**
 * Creating a workspace from the onboarding canvas: "Name your workspace",
 * then "Connect Slack", which is optional, and once Slack is connected
 * the channels to bring in (`slack-channel-picker.tsx`). Whatever the
 * person does, it ends in the new workspace's #general.
 *
 * `setup` is `null` on the first-workspace screen until Create is
 * pressed. The onboarding canvas renders this same component for that
 * screen and for the setup, so what was typed survives the switch.
 */
export function WorkspaceSetupFlow({
  setup,
  controller,
  accounts,
  workspaces,
  channels,
  slack,
  onJoinWithCode,
}: {
  setup: WorkspaceSetup | null;
  controller: WorkspaceSetupController;
  accounts: AccountsController;
  workspaces: WorkspacesController;
  channels: ChannelsController;
  slack: SlackController;
  onJoinWithCode: () => void;
}) {
  if (setup?.stage === "slack") {
    // Into the workspace, on #general: the main process already shows the
    // new workspace; this makes sure a channel linked meanwhile is not the
    // one on screen.
    const finish = () => {
      const general = zekeGeneralOf(channels, setup);
      if (general !== undefined && channels.view?.workspace?.selectedChannelId !== general.id) {
        void channels.act(() =>
          window.zeke.selectChannel(setup.accountId, setup.workspaceId, general.id),
        );
      }
      controller.end();
    };
    const connected = connectedSlackOf(slack.view, setup.accountId, setup.workspaceId);
    if (connected !== undefined) {
      return (
        <SlackChannelPicker
          view={connected}
          slack={slack}
          zekeGeneralId={zekeGeneralOf(channels, setup)?.id}
          importedIcon={importedIconOf(accounts, workspaces, setup)}
          onDone={finish}
        />
      );
    }
    const view = slackOf(slack.view, setup.accountId, setup.workspaceId);
    return <ConnectSlackStep view={view} slack={slack} onSkip={finish} />;
  }
  const origin = setup?.origin ?? "first";
  const activeAccountId = activeAccountIdOf(workspaces.view) ?? "";
  return (
    <NameStep
      key={activeAccountId}
      origin={origin}
      accounts={accounts}
      workspaces={workspaces}
      controller={controller}
      onJoinWithCode={() => {
        controller.end();
        onJoinWithCode();
      }}
    />
  );
}

/**
 * The picture of the workspace being set up, for the picker's "Workspace
 * icon imported": setup offers no upload, so a new workspace has one only
 * when connecting Slack brought the Slack workspace's.
 */
function importedIconOf(
  accounts: AccountsController,
  workspaces: WorkspacesController,
  setup: { readonly accountId: string; readonly workspaceId: string },
) {
  const entry = findWorkspaceEntry(workspaces.view, setup);
  const src =
    entry === undefined
      ? undefined
      : workspaceIconSrc(accounts.view, entry.accountId, entry.workspace);
  return entry === undefined || src === undefined ? undefined : { name: entry.workspace.name, src };
}

/** Zeke's #general in the workspace being set up, once its channel list is in. */
function zekeGeneralOf(
  channels: ChannelsController,
  setup: { readonly accountId: string; readonly workspaceId: string },
) {
  const shown = channels.view?.workspace ?? null;
  return shown !== null &&
    shown.accountId === setup.accountId &&
    shown.workspaceId === setup.workspaceId
    ? shown.channels.find((channel) => channel.isGeneral)
    : undefined;
}

/** "Step 1 of 2 · Workspace" and its two-part bar. */
function SetupProgress({ step, label }: { step: 1 | 2; label: string }) {
  return (
    <div className="flex flex-col gap-2">
      <p className="font-mono text-[11px]/4 font-medium tracking-[0.08em] text-muted-foreground uppercase">
        Step {step} of 2 · {label}
      </p>
      <div aria-hidden="true" data-setup-progress={step} className="flex gap-1.5">
        <span className="h-1 flex-1 rounded-full bg-primary" />
        <span className={cn("h-1 flex-1 rounded-full", step === 2 ? "bg-primary" : "bg-muted")} />
      </div>
    </div>
  );
}

/**
 * Step 1: the workspace's name, with its initial as the rail will draw
 * it, live in the field. A picture is set later in Settings. A problem
 * shows only after Create workspace was pressed.
 */
function NameStep({
  origin,
  accounts,
  workspaces,
  controller,
  onJoinWithCode,
}: {
  origin: WorkspaceSetupOrigin;
  accounts: AccountsController;
  workspaces: WorkspacesController;
  controller: WorkspaceSetupController;
  onJoinWithCode: () => void;
}) {
  const titleId = useId();
  const fieldId = useId();
  const usable = usableAccounts(accounts.view);
  const activeId = activeAccountIdOf(workspaces.view);
  const activeAccount = usable.find((account) => account.id === activeId) ?? usable[0];
  const accountId = activeAccount?.status === "signed-in" ? activeAccount.id : undefined;
  const [name, setName] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [pending, setPending] = useState(false);
  // False once the step is gone, so a late answer sets no state on it.
  // The setup's own moves still go to `controller`: they outlive the step.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const reason = noAccountReason(activeAccount);
  const trimmed = name.trim();
  const canSubmit = accountId !== undefined && trimmed !== "";

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSubmit || pending) {
      return;
    }
    setSubmitted(true);
    setPending(true);
    // Held before asking: the main process selects the new workspace,
    // which would otherwise end onboarding before step 2. The attempt token
    // ignores this reply if Back or an account switch ended setup meanwhile.
    const attempt = controller.begin(origin, accountId);
    const answer = await workspaces.actView(() =>
      afterStudioSaves(() => window.zeke.createWorkspace(accountId, name)),
    );
    const entry =
      answer !== undefined && answer.notice === null ? findSelectedEntry(answer) : undefined;
    if (entry !== undefined) {
      controller.created(attempt, entry);
    } else if (origin === "first") {
      // The first-workspace screen shows this same step again.
      controller.end(attempt);
    }
    if (mounted.current) {
      setPending(false);
    }
  };

  return (
    <OnboardingCard labelledBy={titleId}>
      <SetupProgress step={1} label="Workspace" />
      <div className="flex flex-col gap-1.5">
        <OnboardingTitle id={titleId}>Name your workspace</OnboardingTitle>
        <p className="text-muted-foreground">{createWorkspaceDescription}</p>
      </div>
      <form onSubmit={(event) => void submit(event)} className="flex flex-col gap-4 text-left">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={fieldId}>Workspace name</Label>
          <div className="relative">
            <span
              aria-hidden="true"
              data-workspace-tile=""
              className={cn(
                "pointer-events-none absolute top-1/2 left-1.5 flex size-6 -translate-y-1/2 items-center justify-center rounded-[5px] font-display text-[13px]/4 font-bold",
                trimmed === ""
                  ? "border border-dashed border-border-strong text-muted-foreground"
                  : "bg-sidebar-accent text-sidebar-accent-foreground",
              )}
            >
              {trimmed === "" ? null : initialOf(trimmed)}
            </span>
            <Input
              id={fieldId}
              value={name}
              onValueChange={setName}
              maxLength={workspaceNameMaxLength}
              autoComplete="off"
              placeholder="Acme Research"
              className="h-9 pl-9 text-[14px]/5"
            />
          </div>
        </div>
        {reason === null ? null : <p className="text-muted-foreground">{reason}</p>}
        {submitted ? <Notice text={workspaces.notice} /> : null}
        <Button
          type="submit"
          className="h-10 w-full rounded-md text-[14px]/5"
          disabled={!canSubmit || pending}
        >
          Create workspace
        </Button>
      </form>
      <OnboardingDivider />
      {origin === "first" ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-muted-foreground">Joining an existing team?</span>
          <Button variant="outline" onClick={onJoinWithCode}>
            Join with a code
          </Button>
        </div>
      ) : (
        <div>
          <Button variant="ghost" onClick={() => controller.end()}>
            Back
          </Button>
        </div>
      )}
      <NotRememberedNote accounts={accounts} />
    </OnboardingCard>
  );
}

const trustLines = [
  "You choose which channels to sync",
  "Sidebar focuses on active DMs from the last 30 days",
  "Disconnect anytime in Settings › Slack",
] as const;

/**
 * Step 2: Connect Slack, optional. It connects the new workspace through
 * the same calls as Settings › Slack, waits for the browser with the
 * code to paste, and lets the person skip into #general at any point.
 */
function ConnectSlackStep({
  view,
  slack,
  onSkip,
}: {
  view: SlackWorkspace | undefined;
  slack: SlackController;
  onSkip: () => void;
}) {
  const titleId = useId();
  const connection = view?.connection ?? null;
  const waiting = isWaitingForSlack(view, "workspace");
  const connect = (accountId: string, workspaceId: string) =>
    slack.act(() => window.zeke.connectSlack(accountId, workspaceId));
  const skip = () => {
    cancelPendingSlack(view, slack, "workspace");
    onSkip();
  };

  return (
    <OnboardingCard labelledBy={titleId}>
      <SetupProgress step={2} label="Connect Slack" />
      <div className="flex items-center justify-center gap-3 py-1">
        <ZekeMark className="size-11" />
        <ArrowLeftRightIcon aria-hidden="true" className="size-4 text-muted-foreground" />
        <span className="flex size-11 items-center justify-center rounded-[10px] border border-onboarding-border bg-onboarding-surface">
          <SlackColorMark className="size-6" />
        </span>
      </div>
      <div className="flex flex-col gap-1.5">
        <p className="text-xs/4 font-medium text-muted-foreground">Optional</p>
        <OnboardingTitle id={titleId}>Bring your Slack channels into Zeke</OnboardingTitle>
      </div>
      <ul className="flex flex-col gap-2">
        {trustLines.map((line) => (
          <li key={line} className="flex items-start gap-2.5 text-[14px]/5">
            <CheckIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-online" />
            <span>{line}</span>
          </li>
        ))}
      </ul>
      <Notice text={slack.notice} />
      {view === undefined || (connection === null && view.status !== "unreachable") ? (
        <p role="status" className="text-muted-foreground">
          Checking Slack…
        </p>
      ) : connection === null ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p role="alert" className="text-muted-foreground">
            Zeke could not reach the server to check Slack.
          </p>
          <Button variant="outline" onClick={() => slack.act(() => window.zeke.refreshSlack())}>
            Try again
          </Button>
        </div>
      ) : !connection.available ? (
        <p className="text-muted-foreground">Slack is not set up on this server.</p>
      ) : waiting ? (
        <SlackBrowserWait
          view={view}
          slack={slack}
          purpose="workspace"
          waitingLine="Your browser is open at Slack. Approve Zeke Sync there, and Zeke opens again by itself."
          onReopen={() => connect(view.accountId, view.workspaceId)}
        />
      ) : (
        <Button
          className="h-10 w-full rounded-md text-[14px]/5"
          disabled={view.connecting === "opening"}
          onClick={() => connect(view.accountId, view.workspaceId)}
        >
          Connect Slack
        </Button>
      )}
      <OnboardingDivider />
      <div className="flex justify-center">
        <Button variant="ghost" onClick={skip}>
          Skip for now — go to #general
        </Button>
      </div>
    </OnboardingCard>
  );
}
