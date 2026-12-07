import { LockIcon } from "lucide-react";
import { type ReactNode, useId, useRef, useState } from "react";
import { useAnnouncedLine } from "../lib/useAnnouncedLine.ts";
import type { SlackController, SlackWorkspace } from "../lib/useSlack.ts";
import { SlackCard, SlackCardHeader, SlackCardIconTile } from "./slack-card.tsx";
import { RemoveCopiesCheckbox, type SlackDialogTarget } from "./slack-dialogs.tsx";
import { FailureLine } from "./slack-failure-line.tsx";
import { Badge } from "./ui/badge.tsx";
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
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog.tsx";
import { Progress } from "./ui/progress.tsx";
import { StatusDot } from "./ui/status-dot.tsx";
import { Switch } from "./ui/switch.tsx";

/**
 * Direct-message sync controls in Settings › Slack (issue #98):
 *
 * - {@link SlackSwitchRow}: shared bordered settings switch row used by
 *   {@link DmPolicySwitchRow} and `AutoSyncSwitchRow`.
 * - {@link DmPolicySwitchRow}: workspace-level switch for owners and admins
 *   ("Allow direct message sync"). Turning it off stops everyone's DM sync
 *   and keeps copies; it never turns anyone's on, nor shows their messages.
 * - {@link JustForYouHeader}: section heading above the personal rows
 *   ("Your Slack account" and "Your direct messages").
 * - {@link PersonalDmSyncRow}: each member's and guest's own "Your direct
 *   messages" row (keyed by workspace in `slack-connected-rows.tsx`), with
 *   its opt-in dialog ({@link StartDmSyncDialog}), stop dialog
 *   ({@link StopDmSyncDialog}), reconnect-for-permission state, clay
 *   progress bar while conversations backfill, and revoked states.
 */

interface StartDmSyncTarget extends SlackDialogTarget {
  readonly workspaceName: string;
  readonly hasScopes: boolean;
}

/**
 * A workspace-level Slack switch as a {@link SlackCard}, which the connected
 * rows pair side by side (`SlackCardGrid`).
 */
export function SlackSwitchRow({
  title,
  description,
  switchLabel,
  checked,
  unavailable,
  saving,
  onCheckedChange,
  icon,
  status,
  action,
  children,
  failure,
  dataAttr,
}: {
  title: string;
  description: string;
  switchLabel: string;
  checked: boolean;
  unavailable: boolean;
  saving: boolean;
  onCheckedChange: (next: boolean) => void;
  icon?: ReactNode;
  status?: ReactNode;
  action?: ReactNode;
  children?: ReactNode;
  failure: { readonly notice: string; readonly onTryAgain?: (() => void) | undefined } | null;
  dataAttr: Record<string, string>;
}) {
  const lineId = useId();
  const savingId = useId();
  const announceFailure = useAnnouncedLine(failure !== null);
  return (
    <SlackCard aria-label={title} {...dataAttr}>
      <SlackCardHeader
        leading={icon === undefined ? undefined : <SlackCardIconTile>{icon}</SlackCardIconTile>}
        trailing={
          <>
            {saving ? (
              <span id={savingId} className="sr-only">
                Saving…
              </span>
            ) : null}
            <Switch
              className="mt-0.5"
              aria-label={switchLabel}
              aria-describedby={saving ? `${lineId} ${savingId}` : lineId}
              checked={checked}
              unavailable={unavailable}
              onCheckedChange={onCheckedChange}
            />
          </>
        }
      >
        <h2 className="text-sm/5 font-medium">{title}</h2>
        {status}
        <p id={lineId} className="text-[13px]/[18px] text-muted-foreground">
          {description}
        </p>
        {action}
      </SlackCardHeader>
      {children}
      {failure === null ? null : (
        <FailureLine
          {...(icon === undefined ? {} : { className: "pl-12" })}
          text={failure.notice}
          announce={announceFailure}
          onTryAgain={failure.onTryAgain}
        />
      )}
    </SlackCard>
  );
}

/**
 * Workspace-level DM policy row, shown in the workspace part of Settings ›
 * Slack only to owners and admins (`workspace.dmSync.canChange`).
 */
export function DmPolicySwitchRow({
  view,
  slack,
}: {
  view: SlackWorkspace;
  slack: SlackController;
}) {
  const dmPolicy = view.connection?.workspace?.dmSync;
  const failure = view.dmPolicyFailure;
  if (dmPolicy === undefined || dmPolicy.canChange !== true) {
    return null;
  }
  const toggle = (allowed: boolean) =>
    void slack.act(() => window.zeke.setSlackDmPolicy(view.accountId, view.workspaceId, allowed));
  return (
    <SlackSwitchRow
      title="Allow direct message sync"
      description="Each member opts in separately; admins never read others' DMs."
      switchLabel="Allow direct message sync"
      checked={dmPolicy.allowed}
      unavailable={view.switchingDmPolicy}
      saving={view.switchingDmPolicy}
      onCheckedChange={toggle}
      failure={
        failure === null
          ? null
          : {
              notice: failure.notice,
              onTryAgain: failure.canRetry ? () => toggle(failure.allow) : undefined,
            }
      }
      dataAttr={{ "data-dm-policy": dmPolicy.allowed ? "on" : "off" }}
    />
  );
}

/** Label above the personal rows in Settings › Slack ("JUST FOR YOU"). */
export function JustForYouHeader() {
  return (
    <div className="flex items-baseline justify-between gap-4 border-t pt-5 pb-2">
      <p className="text-[11px]/4 font-medium tracking-[0.06em] text-muted-foreground uppercase">
        Just for you
      </p>
      <p className="text-xs/4 text-muted-foreground">Nobody else can see or change these.</p>
    </div>
  );
}

const conversationCountWords = (count: number) =>
  count === 1 ? "1 conversation" : `${count} conversations`;

type DmSyncData = NonNullable<NonNullable<SlackWorkspace["connection"]>["dmSync"]>;

type PersonalDmMode =
  | { readonly kind: "admin-disabled" }
  | { readonly kind: "revoked-account" }
  | { readonly kind: "revoked-permission" }
  | { readonly kind: "account-not-connected" }
  | { readonly kind: "removing"; readonly removingConversations: number }
  | { readonly kind: "backfilling"; readonly dmSync: DmSyncData; readonly percent: number | null }
  | { readonly kind: "active"; readonly totalConversations: number }
  | { readonly kind: "permission-prompt" }
  | { readonly kind: "off" };

/** Single precedence-ordered state machine for `PersonalDmSyncRow`. */
function derivePersonalDmMode(input: {
  readonly adminDisabled: boolean;
  readonly accountStatus: "connected" | "revoked" | null;
  readonly dmSync: DmSyncData | null;
  readonly needsPermission: boolean;
}): PersonalDmMode {
  const { adminDisabled, accountStatus, dmSync, needsPermission } = input;
  const state = dmSync?.state ?? "off";
  if (adminDisabled) {
    return { kind: "admin-disabled" };
  }
  const accountConnected = accountStatus === "connected";
  if (
    state === "revoked"
      ? dmSync?.revokedReason === "account"
      : accountStatus === "revoked" && dmSync !== null && dmSync.totalConversations > 0
  ) {
    return { kind: "revoked-account" };
  }
  if (accountConnected && state === "revoked" && dmSync?.revokedReason === "permission") {
    return { kind: "revoked-permission" };
  }
  if (!accountConnected) {
    return { kind: "account-not-connected" };
  }
  if (state === "removing") {
    return { kind: "removing", removingConversations: dmSync?.removingConversations ?? 0 };
  }
  if (state === "active" && dmSync !== null) {
    const backfilling =
      dmSync.discovering ||
      (dmSync.totalConversations > 0 && dmSync.syncedConversations < dmSync.totalConversations);
    if (backfilling) {
      const percent =
        dmSync.totalConversations > 0
          ? Math.min(
              100,
              Math.round((dmSync.syncedConversations / dmSync.totalConversations) * 100),
            )
          : null;
      return { kind: "backfilling", dmSync, percent };
    }
    return { kind: "active", totalConversations: dmSync.totalConversations };
  }
  // Shown after the person confirms "Bring them in" while their token still
  // lacks DM scopes (`OwnAccountRow` directly above renders the one
  // `WaitingForBrowser` panel while OAuth is open, avoiding duplicates).
  if (needsPermission && state === "off" && dmSync?.hasScopes !== true) {
    return { kind: "permission-prompt" };
  }
  return { kind: "off" };
}

const reconnectButtonFor: Partial<
  Record<
    PersonalDmMode["kind"],
    { readonly label: string; readonly variant?: "outline"; readonly attachRef?: true }
  >
> = {
  "revoked-account": { label: "Connect again" },
  "revoked-permission": { label: "Reconnect", variant: "outline" },
  "permission-prompt": { label: "Reconnect Slack", attachRef: true },
};

/**
 * Each person's own "Your direct messages" row under "Your Slack account".
 * Keyed by `keyOf(view)` in `ConnectedRows` so local prompt/dialog state
 * never carries across workspace switches, and both dialogs snapshot their
 * workspace target when opened.
 */
export function PersonalDmSyncRow({
  view,
  slack,
  workspaceName,
}: {
  view: SlackWorkspace;
  slack: SlackController;
  workspaceName: string;
}) {
  const lineId = useId();
  const [startTarget, setStartTarget] = useState<StartDmSyncTarget | null>(null);
  const [stopTarget, setStopTarget] = useState<SlackDialogTarget | null>(null);
  const [needsPermission, setNeedsPermission] = useState(false);
  const switchRef = useRef<HTMLButtonElement>(null);
  const reconnectRef = useRef<HTMLButtonElement>(null);

  const connection = view.connection;
  const workspace = connection?.workspace ?? null;
  const account = connection?.account ?? null;
  const dmPolicy = workspace?.dmSync;
  const dmSync = connection?.dmSync ?? null;
  const failure = view.dmSyncFailure;
  const announceFailure = useAnnouncedLine(failure !== null);

  if (workspace === null || (dmPolicy === undefined && dmSync === null)) {
    return null;
  }

  const state = dmSync?.state ?? "off";
  const adminDisabled = dmPolicy?.allowed === false;
  const mode = derivePersonalDmMode({
    adminDisabled,
    accountStatus: account?.status ?? null,
    dmSync,
    needsPermission,
  });
  const reconnectForDms = () =>
    void slack.act(() =>
      window.zeke.connectOwnSlack(view.accountId, view.workspaceId, false, true),
    );
  const retryFailure = () => {
    if (failure === null) return;
    if (failure.action === "stop") {
      void slack.act(() =>
        window.zeke.stopSlackDmSync(
          view.accountId,
          view.workspaceId,
          failure.removeCopies === true,
        ),
      );
      return;
    }
    void slack.act(() => window.zeke.startSlackDmSync(view.accountId, view.workspaceId));
  };

  const reconnectButton = reconnectButtonFor[mode.kind];
  const showSwitch =
    mode.kind === "admin-disabled" ||
    mode.kind === "removing" ||
    mode.kind === "backfilling" ||
    mode.kind === "active" ||
    mode.kind === "off";
  const switchUnavailable =
    adminDisabled || state === "removing" || view.switchingDmSync || view.disconnectingAccount;

  return (
    <SlackCard aria-label="Your direct messages" data-dm-sync={adminDisabled ? "disabled" : state}>
      <SlackCardHeader
        leading={
          <SlackCardIconTile
            className={adminDisabled ? "text-muted-foreground/50" : "text-foreground"}
          >
            <LockIcon aria-hidden="true" className="size-[17px]" />
          </SlackCardIconTile>
        }
        trailing={
          reconnectButton !== undefined ? (
            <Button
              ref={reconnectButton.attachRef ? reconnectRef : undefined}
              size="md"
              variant={reconnectButton.variant}
              disabled={view.connecting !== "idle"}
              onClick={reconnectForDms}
            >
              {reconnectButton.label}
            </Button>
          ) : showSwitch ? (
            <Switch
              ref={switchRef}
              className="mt-0.5"
              aria-label="Your direct messages"
              aria-describedby={lineId}
              checked={!adminDisabled && state === "active"}
              unavailable={switchUnavailable}
              onCheckedChange={(next) => {
                if (next) {
                  setStartTarget({
                    accountId: view.accountId,
                    workspaceId: view.workspaceId,
                    workspaceName,
                    hasScopes: dmSync?.hasScopes === true,
                  });
                } else {
                  setStopTarget({ accountId: view.accountId, workspaceId: view.workspaceId });
                }
              }}
            />
          ) : null
        }
      >
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <h2 className={`text-sm/5 font-medium ${adminDisabled ? "text-muted-foreground" : ""}`}>
            Your direct messages
          </h2>
          {mode.kind === "active" ? (
            <Badge variant="connected">
              <StatusDot variant="connected" />
              Synced
            </Badge>
          ) : null}
        </div>
        <PersonalDmModeBody mode={mode} lineId={lineId} workspaceName={workspaceName} />
      </SlackCardHeader>
      {failure === null ? null : (
        <FailureLine
          className="pl-12"
          text={failure.notice}
          announce={announceFailure}
          onTryAgain={failure.canRetry ? retryFailure : undefined}
        />
      )}
      <StartDmSyncDialog
        target={startTarget}
        slack={slack}
        onNeedPermission={() => setNeedsPermission(true)}
        onClose={() => setStartTarget(null)}
        finalFocus={() => switchRef.current ?? reconnectRef.current}
      />
      <StopDmSyncDialog
        target={stopTarget}
        slack={slack}
        onClose={() => setStopTarget(null)}
        finalFocus={() => switchRef.current}
      />
    </SlackCard>
  );
}

/** How a person's own DM sync works, under its line while it is on. */
export const personalDmPrivacyLine =
  "Synced with your own Slack token. Existing Zeke DMs merge by time; external Slack Connect DMs show their company name.";

/** Body copy and progress indicator for one `PersonalDmMode`. */
function PersonalDmModeBody({
  mode,
  lineId,
  workspaceName,
}: {
  mode: PersonalDmMode;
  lineId: string;
  workspaceName: string;
}) {
  switch (mode.kind) {
    case "admin-disabled":
      return (
        <p id={lineId} className="text-[13px]/[18px] text-muted-foreground">
          Turned off for {workspaceName} by an admin.
        </p>
      );
    case "revoked-account":
      return (
        <>
          <p className="flex items-center gap-[7px] text-[13px]/[18px] font-medium text-destructive">
            <StatusDot variant="attention" />
            Slack disconnected your account
          </p>
          <p id={lineId} className="text-[13px]/[18px] text-muted-foreground">
            Nothing new comes in until you connect again. What is here stays.
          </p>
        </>
      );
    case "revoked-permission":
      return (
        <>
          <p className="flex items-center gap-[7px] text-[13px]/[18px] font-medium text-destructive">
            <StatusDot variant="attention" />
            Slack took back the permission
          </p>
          <p id={lineId} className="text-[13px]/[18px] text-muted-foreground">
            Your channels still sync. Reconnect to bring direct messages again.
          </p>
        </>
      );
    case "account-not-connected":
      return (
        <p id={lineId} className="text-[13px]/[18px] text-muted-foreground">
          Connect your Slack account first.
        </p>
      );
    case "removing":
      return (
        <p
          id={lineId}
          className="flex items-center gap-[7px] text-[13px]/[18px] text-muted-foreground"
        >
          <StatusDot variant="working" />
          {mode.removingConversations > 0
            ? `Removing your copies from Zeke (${conversationCountWords(mode.removingConversations)} left)…`
            : "Removing your copies from Zeke…"}
        </p>
      );
    case "backfilling":
      return (
        <div className="flex flex-col gap-1.5">
          <p className="flex items-center gap-[7px] text-[13px]/[18px] font-medium">
            <StatusDot variant="working" />
            {mode.dmSync.totalConversations > 0
              ? `Bringing them in · ${mode.dmSync.syncedConversations} of ${mode.dmSync.totalConversations} conversations`
              : "Bringing them in…"}
          </p>
          <Progress
            tone="clay"
            value={mode.percent}
            aria-label="Direct messages brought in so far"
          />
          <p id={lineId} className="text-[13px]/[18px] text-muted-foreground">
            New messages already arrive. Older ones fill in over the next day.
          </p>
        </div>
      );
    case "active":
      return (
        <>
          <p id={lineId} className="text-[13px]/[18px] text-muted-foreground">
            {mode.totalConversations > 0
              ? `On. ${conversationCountWords(mode.totalConversations)} from Slack, only visible to the people in them.`
              : "On. Direct messages from Slack come in here, only visible to the people in them."}
          </p>
          <p className="text-xs/[18px] text-muted-foreground">{personalDmPrivacyLine}</p>
        </>
      );
    case "permission-prompt":
      return (
        <p id={lineId} className="text-[13px]/[18px] text-muted-foreground">
          Zeke needs one more permission from Slack to read your direct messages.
        </p>
      );
    case "off":
      return (
        <p id={lineId} className="text-[13px]/[18px] text-muted-foreground">
          Bring your Slack direct messages into Zeke. Only the people in each conversation can see
          them.
        </p>
      );
    default: {
      const exhaustive: never = mode;
      return exhaustive;
    }
  }
}

/**
 * Opt-in confirmation dialog ("Bring your direct messages into Zeke?"),
 * acting only on the workspace snapshotted in `target` when it opened.
 * If the person's Slack token already has DM scopes, starts sync directly;
 * otherwise begins personal OAuth with `dms: true`.
 */
function StartDmSyncDialog({
  target,
  slack,
  onNeedPermission,
  onClose,
  finalFocus,
}: {
  target: StartDmSyncTarget | null;
  slack: SlackController;
  onNeedPermission: () => void;
  onClose: () => void;
  finalFocus: () => HTMLElement | null;
}) {
  const [pending, setPending] = useState(false);
  const confirm = async () => {
    if (pending || target === null) return;
    setPending(true);
    try {
      const done = target.hasScopes
        ? await slack.act(() => window.zeke.startSlackDmSync(target.accountId, target.workspaceId))
        : await slack.act(() =>
            window.zeke.connectOwnSlack(target.accountId, target.workspaceId, false, true),
          );
      if (done) {
        if (!target.hasScopes) {
          onNeedPermission();
        }
        onClose();
      }
    } finally {
      setPending(false);
    }
  };
  const bullets = [
    "Your one-to-one and group messages from the last 180 days, then new ones as they come.",
    "Each one shows only to the people in it.",
    `${target?.workspaceName ?? ""}'s admins can't read them, and can't turn this on for anyone.`,
    "You can stop at any time.",
  ];
  return (
    <Dialog
      open={target !== null}
      onOpenChange={(next) => {
        if (!next && !pending) onClose();
      }}
    >
      <DialogContent className="sm:max-w-[460px]" finalFocus={finalFocus}>
        <DialogHeader>
          <DialogTitle>Bring your direct messages into Zeke?</DialogTitle>
          <DialogDescription>From your own Slack account, for you alone.</DialogDescription>
        </DialogHeader>
        <ul className="flex flex-col gap-2 text-sm/5">
          {bullets.map((line) => (
            <li key={line} className="flex gap-2.5">
              <span aria-hidden="true" className="w-2.5 shrink-0 text-muted-foreground">
                ·
              </span>
              <span>{line}</span>
            </li>
          ))}
        </ul>
        <p className="border-t pt-3.5 text-[13px]/[19px] text-muted-foreground">
          People from other companies come in with their company after their name; they are shown,
          never invited. Messages with Slack apps stay in Slack.
        </p>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" type="button" disabled={pending} />}>
            Cancel
          </DialogClose>
          <Button type="button" disabled={pending} onClick={() => void confirm()}>
            {pending ? "Starting…" : "Bring them in"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Stop confirmation dialog ("Stop bringing your direct messages?"), acting
 * only on the workspace snapshotted in `target` when it opened. Starts with
 * "Also remove the copies from Zeke" unticked and uses a dark primary
 * "Stop" button (not red).
 */
function StopDmSyncDialog({
  target,
  slack,
  onClose,
  finalFocus,
}: {
  target: SlackDialogTarget | null;
  slack: SlackController;
  onClose: () => void;
  finalFocus: () => HTMLElement | null;
}) {
  const [removeCopies, setRemoveCopies] = useState(false);
  return (
    <AlertDialog
      open={target !== null}
      onOpenChange={(next) => {
        if (!next) {
          setRemoveCopies(false);
          onClose();
        }
      }}
    >
      <AlertDialogContent className="sm:max-w-[460px]" finalFocus={finalFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>Stop bringing your direct messages?</AlertDialogTitle>
          <AlertDialogDescription>
            New Slack messages stop coming in. What you write in these conversations stays in Zeke.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <RemoveCopiesCheckbox checked={removeCopies} onCheckedChange={setRemoveCopies} />
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            action={async () => {
              if (target === null) return false;
              const done = await slack.act(() =>
                window.zeke.stopSlackDmSync(target.accountId, target.workspaceId, removeCopies),
              );
              if (done) {
                setRemoveCopies(false);
              }
              return done;
            }}
          >
            Stop
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
