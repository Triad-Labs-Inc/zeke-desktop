import type { RunnerProviderCapability, StudioProvider } from "@zeke/shared";
import { isStudioByokProvider, studioProviders } from "@zeke/shared/studioState";
import { RefreshCwIcon } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { hasGuidedSignOut } from "../../../studio/providerSetup.ts";
import type { StudioProviderActionKind } from "../../../studioIpc.ts";
import { studioProviderStatusText, useStudioFocusRecheck } from "../../lib/studioOnboarding.ts";
import {
  studioProviderConsumerLabels,
  studioProviderLabels,
  studioProviderVendors,
} from "../../lib/studioModels.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { cn } from "../../lib/utils.ts";
import { type Confirmation, ConfirmDialog } from "../confirm-dialog.tsx";
import { Button } from "../ui/button.tsx";
import { StudioProviderIcon } from "./studio-provider-icons.tsx";
import {
  type StudioProviderActionHandler,
  studioSignInLabel,
  StudioSignInCode,
  useStudioProviderActionRunner,
  useStudioGuidedSetup,
} from "./studio-provider-setup.tsx";

/** Every row's buttons sit in the same two columns, so they line up whatever each one says. */
const columnsClass = "grid shrink-0 grid-cols-[6rem_7.5rem] gap-2";
const columnButtonClass = "w-full px-0 text-xs";

/**
 * One AI in AI Accounts: its consumer name, the tool Studio drives it with,
 * a status in plain words, and the actions that state allows.
 *
 * Disconnect pauses the AI in Studio only. Sign out signs its tool out on this
 * Mac after asking; where Studio can't, the button copies the tool's own command.
 * OpenCode and Pi hold keys, not a sign-in: OpenCode's command removes a saved
 * key, and Pi has no such command, so its row offers none.
 */
function StudioAiAccountRow({
  provider,
  capability,
  onAction,
}: {
  readonly provider: StudioProvider;
  readonly capability: RunnerProviderCapability | undefined;
  readonly onAction: StudioProviderActionHandler;
}) {
  const { busy, copiedAction, run } = useStudioProviderActionRunner(provider, onAction);
  const signOutProvider = useStudioStore((s) => s.actions.signOutProvider);
  const [codeAsked, setCodeAsked] = useState(false);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const name = studioProviderConsumerLabels[provider];
  const harness = studioProviderLabels[provider];
  const byok = isStudioByokProvider(provider);
  const status = capability?.status;
  const needsInstall = status === "not_installed" || status === "unsupported_version";
  const guided = useStudioGuidedSetup(provider, status);
  const running = guided?.running === true;
  const titleId = useId();
  const detailParts = [
    harness,
    capability?.version !== null && capability?.version !== undefined
      ? `v${capability.version}`
      : null,
    status === "unsupported_version" && capability?.minimumVersion
      ? `needs ${capability.minimumVersion}+`
      : null,
  ].filter((part): part is string => part !== null);

  const askSignOut = () => {
    setConfirmation({
      title: `Sign out of ${name} on this Mac?`,
      description: `This signs out ${harness} everywhere on this Mac, including Terminal. ${name} threads running in Studio will stop. Your threads stay here.`,
      body: (
        <p className="text-sm text-muted-foreground">
          To stop using {name} only in Studio, choose Disconnect instead.
        </p>
      ),
      confirmLabel: "Sign out",
      destructive: false,
      onConfirm: () => signOutProvider(provider),
    });
  };

  const copyButton = (action: StudioProviderActionKind, text: string, label: string) => (
    <Button
      type="button"
      variant="outline"
      size="sm"
      aria-label={label}
      onClick={() => {
        void run(action);
      }}
      className={columnButtonClass}
    >
      {copiedAction === action ? "Copied" : text}
    </Button>
  );
  const checkAgain = (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={busy}
      aria-label={`Check ${name} again`}
      onClick={() => {
        void run("recheck");
      }}
      className={columnButtonClass}
    >
      {busy ? "Checking…" : "Check again"}
    </Button>
  );
  const copyInstall = copyButton(
    "copy_install",
    "Copy install",
    `Copy install command for ${name}`,
  );

  let first: ReactNode = null;
  let second: ReactNode = null;
  if (guided !== null && running) {
    first =
      guided.openAgain !== null ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label={`Open the ${name} sign-in page again`}
          onClick={guided.openAgain}
          className={columnButtonClass}
        >
          Open again
        </Button>
      ) : null;
    second = (
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-label={`Cancel ${name} setup`}
        onClick={guided.cancel}
        className={columnButtonClass}
      >
        Cancel
      </Button>
    );
  } else if (guided !== null) {
    first = (
      <Button
        type="button"
        size="sm"
        aria-label={status === "signed_out" ? studioSignInLabel(provider) : guided.startLabel}
        onClick={() => {
          setCodeAsked(false);
          guided.start();
        }}
        className={columnButtonClass}
      >
        {status === "signed_out"
          ? "Sign in"
          : status === "unsupported_version"
            ? "Update"
            : guided.startLabel.startsWith("Set up")
              ? "Set up"
              : "Install"}
      </Button>
    );
    // Google's installer stops when `agy` exists, so it can't update one.
    second =
      needsInstall && !(provider === "antigravity" && status === "unsupported_version")
        ? copyInstall
        : checkAgain;
  } else if (status === "ready" || status === "disconnected") {
    const connecting = status === "disconnected";
    first = (
      <Button
        type="button"
        variant={connecting ? "default" : "outline"}
        size="sm"
        disabled={busy}
        aria-label={`${connecting ? "Connect" : "Disconnect"} ${name}`}
        title={
          connecting
            ? undefined
            : byok
              ? "Stop using it in Studio. Its setup on this Mac stays as it is."
              : "Stop using it in Studio. You stay signed in on this Mac."
        }
        onClick={() => {
          void run(connecting ? "connect" : "disconnect");
        }}
        className={columnButtonClass}
      >
        {connecting ? "Connect" : "Disconnect"}
      </Button>
    );
    if (connecting || provider === "pi") {
      second = null;
    } else if (hasGuidedSignOut(provider)) {
      second = (
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label={`Sign out of ${name}`}
          onClick={askSignOut}
          className={columnButtonClass}
        >
          Sign out
        </Button>
      );
    } else {
      second = byok
        ? copyButton("copy_logout", "Copy remove-key", `Copy remove-key command for ${name}`)
        : copyButton("copy_logout", "Copy sign-out", `Copy sign-out command for ${name}`);
    }
  } else if (needsInstall) {
    first = copyInstall;
    second = checkAgain;
  } else if (status === "signed_out") {
    first = byok
      ? copyButton("copy_login", "Copy setup", `Copy setup command for ${name}`)
      : copyButton("copy_login", "Copy sign-in", `Copy sign-in command for ${name}`);
    second = checkAgain;
  }

  return (
    <li
      aria-labelledby={titleId}
      data-provider={provider}
      data-status={status ?? "checking"}
      className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3"
    >
      <div className="flex min-w-0 flex-1 basis-40 items-start gap-2.5">
        <StudioProviderIcon provider={provider} className="mt-0.5 size-4" />
        <div className="flex min-w-0 flex-col">
          <span id={titleId} className="text-detail font-medium text-foreground">
            {name}
            <span className="font-normal text-muted-foreground">
              {" "}
              · {studioProviderVendors[provider]}
            </span>
          </span>
          <span className="truncate text-xs text-muted-foreground">{detailParts.join(" · ")}</span>
          {capability?.providerInstanceId !== undefined ? (
            <span
              className="truncate text-xs text-muted-foreground"
              title="The account profile Studio keeps this AI's threads with"
            >
              Profile {capability.providerInstanceId}
            </span>
          ) : null}
        </div>
      </div>

      <span className="inline-flex w-28 shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
        <span
          aria-hidden="true"
          className={cn(
            "size-1.5 rounded-full",
            running ? "bg-clay" : status === "ready" ? "bg-online" : "bg-muted-foreground/50",
          )}
        />
        {running && guided !== null
          ? guided.step === "sign_in"
            ? "Signing in…"
            : guided.updating
              ? "Updating…"
              : "Installing…"
          : studioProviderStatusText(capability)}
      </span>

      <div className={columnsClass}>
        {first ?? <span />}
        {second ?? <span />}
      </div>

      {guided?.progressLabel != null ? (
        <p role="status" className="basis-full pl-6.5 text-xs text-muted-foreground">
          {guided.progressLabel}
        </p>
      ) : null}
      {guided?.openCodePage != null ? (
        <div className="basis-full pl-6.5 text-detail">
          {codeAsked ? (
            <StudioSignInCode provider={provider} onOpenPage={guided.openCodePage} />
          ) : (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="-ml-2.5 text-xs text-muted-foreground"
              onClick={() => {
                setCodeAsked(true);
                guided.openCodePage?.();
              }}
            >
              Use a code instead
            </Button>
          )}
        </div>
      ) : null}
      {guided?.error != null ? (
        <p role="alert" className="basis-full pl-6.5 text-xs text-destructive">
          {guided.error}
        </p>
      ) : null}
      <ConfirmDialog confirmation={confirmation} onClose={() => setConfirmation(null)} />
    </li>
  );
}

/**
 * Settings › Studio › AI Accounts: every AI Studio knows, how it is
 * connected, and the account actions the model picker no longer carries.
 *
 * Re-reads capabilities when the window regains focus (throttled) with a
 * plain probe, never the per-provider `recheck` that retires sessions.
 */
export function StudioAiAccounts() {
  const capabilities = useStudioStore((s) => s.capabilities);
  const actions = useStudioStore((s) => s.actions);
  const [refreshing, setRefreshing] = useState(false);
  const mountedRef = useRef(true);
  // Only on open: later changes arrive through the store.
  const emptyOnOpenRef = useRef(capabilities.length === 0);
  const headingId = useId();

  useStudioFocusRecheck(true, actions.refreshCapabilities);

  useEffect(() => {
    mountedRef.current = true;
    if (emptyOnOpenRef.current) {
      void actions.refreshCapabilities(false);
    }
    return () => {
      mountedRef.current = false;
    };
  }, [actions]);

  const refresh = async () => {
    setRefreshing(true);
    try {
      await actions.refreshCapabilities(true);
    } finally {
      if (mountedRef.current) {
        setRefreshing(false);
      }
    }
  };

  return (
    <section
      aria-labelledby={headingId}
      className="flex flex-col overflow-hidden rounded-xl border border-border bg-card"
    >
      <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3">
        <div className="flex min-w-0 flex-col">
          <h2 id={headingId} className="text-detail font-medium text-foreground">
            AI Accounts
          </h2>
          <p className="text-xs text-muted-foreground">
            The AI you already use on this Mac. Zeke never stores your passwords or tokens.
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-busy={refreshing || undefined}
          disabled={refreshing}
          onClick={() => {
            void refresh();
          }}
          className="shrink-0 text-xs"
        >
          <RefreshCwIcon
            aria-hidden="true"
            className={refreshing ? "size-3 animate-spin" : "size-3"}
          />
          Refresh
        </Button>
      </div>
      <ul aria-label="AI Accounts" className="flex flex-col divide-y divide-border">
        {studioProviders.map((provider) => (
          <StudioAiAccountRow
            key={provider}
            provider={provider}
            capability={capabilities.find((cap) => cap.provider === provider)}
            onAction={actions.triggerProviderAction}
          />
        ))}
      </ul>
    </section>
  );
}
