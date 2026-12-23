import type { RunnerProviderCapability, StudioProvider } from "@zeke/shared";
import { isStudioByokProvider, studioProviders } from "@zeke/shared/studioState";
import {
  CheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  LogOutIcon,
  PlugIcon,
  RefreshCwIcon,
  UnplugIcon,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { studioProviderStatusText, useStudioFocusRecheck } from "../../lib/studioOnboarding.ts";
import {
  studioProviderConsumerLabels,
  studioProviderLabels,
  studioProviderVendors,
} from "../../lib/studioModels.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { StudioProviderIcon } from "./studio-provider-icons.tsx";
import {
  type StudioProviderActionHandler,
  useStudioProviderActionRunner,
  useStudioGuidedSetup,
} from "./studio-provider-setup.tsx";

const rowActionClass = "h-7 gap-1.5 px-2.5 text-[12px]/4";

/**
 * One AI in AI Accounts: its consumer name, the tool Studio drives it with,
 * a status in plain words, and the actions that state allows.
 *
 * Disconnect pauses the AI in Studio only; Sign out CLI copies the tool's own
 * sign-out command, so signing out stays a step the person takes themselves.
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
  const name = studioProviderConsumerLabels[provider];
  const harness = studioProviderLabels[provider];
  const byok = isStudioByokProvider(provider);
  const status = capability?.status;
  const needsInstall = status === "not_installed" || status === "unsupported_version";
  const guided = useStudioGuidedSetup(provider, status);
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

  return (
    <li
      aria-labelledby={titleId}
      data-provider={provider}
      data-status={status ?? "checking"}
      className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3"
    >
      <div className="flex min-w-0 items-start gap-2.5">
        <StudioProviderIcon provider={provider} className="mt-0.5 size-4 text-muted-foreground" />
        <div className="flex min-w-0 flex-col">
          <span id={titleId} className="text-[13px]/5 font-medium text-foreground">
            {name}
            <span className="font-normal text-muted-foreground">
              {" "}
              · {studioProviderVendors[provider]}
            </span>
          </span>
          <span className="truncate text-[12px]/4 text-muted-foreground">
            {detailParts.join(" · ")}
          </span>
          {capability?.providerInstanceId !== undefined ? (
            <span
              className="truncate text-[11px]/4 text-muted-foreground/80"
              title="The account profile Studio keeps this AI's threads with"
            >
              Profile {capability.providerInstanceId}
            </span>
          ) : null}
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-end gap-1.5">
        <span className="mr-1 inline-flex items-center gap-1.5 text-[12px]/4 text-muted-foreground">
          <span
            aria-hidden="true"
            className={cn(
              "size-1.5 rounded-full",
              status === "ready" ? "bg-online" : "bg-muted-foreground/50",
            )}
          />
          {studioProviderStatusText(capability)}
        </span>

        {status === "ready" ? (
          <>
            <Button
              type="button"
              variant="outline"
              size="md"
              disabled={busy}
              aria-label={`Disconnect ${name}`}
              title={
                byok
                  ? "Stop using it in Studio. Its setup on this Mac stays as it is."
                  : "Stop using it in Studio. You stay signed in on this Mac."
              }
              onClick={() => {
                void run("disconnect");
              }}
              className={rowActionClass}
            >
              <UnplugIcon aria-hidden="true" className="size-3" />
              Disconnect
            </Button>
            {provider !== "pi" ? (
              <Button
                type="button"
                variant="ghost"
                size="md"
                aria-label={
                  byok ? `Copy remove-key command for ${name}` : `Sign out CLI for ${name}`
                }
                title={
                  byok
                    ? `Copies ${harness}'s command for removing a saved key, for you to run`
                    : `Copies ${harness}'s sign-out command for you to run`
                }
                onClick={() => {
                  void run("copy_logout");
                }}
                className={rowActionClass}
              >
                {copiedAction === "copy_logout" ? (
                  <CheckIcon aria-hidden="true" className="size-3" />
                ) : (
                  <LogOutIcon aria-hidden="true" className="size-3" />
                )}
                {byok
                  ? copiedAction === "copy_logout"
                    ? "Copied"
                    : "Copy remove-key"
                  : copiedAction === "copy_logout"
                    ? "Sign-out command copied"
                    : "Sign out CLI"}
              </Button>
            ) : null}
          </>
        ) : null}

        {status === "disconnected" ? (
          <Button
            type="button"
            size="md"
            disabled={busy}
            aria-label={`Connect ${name}`}
            onClick={() => {
              void run("connect");
            }}
            className={rowActionClass}
          >
            <PlugIcon aria-hidden="true" className="size-3" />
            Connect
          </Button>
        ) : null}

        {guided !== null && guided.phase === null ? (
          <>
            <Button type="button" size="md" onClick={guided.start} className={rowActionClass}>
              {guided.startLabel}
            </Button>
            {needsInstall && !(provider === "antigravity" && status === "unsupported_version") ? (
              <Button
                type="button"
                variant="ghost"
                size="md"
                aria-label={`Copy install command for ${name}`}
                onClick={() => {
                  void run("copy_install");
                }}
                className={rowActionClass}
              >
                {copiedAction === "copy_install" ? (
                  <CheckIcon aria-hidden="true" className="size-3" />
                ) : (
                  <CopyIcon aria-hidden="true" className="size-3" />
                )}
                {copiedAction === "copy_install" ? "Copied" : "Copy install"}
              </Button>
            ) : null}
          </>
        ) : null}
        {guided !== null && guided.phase !== null ? (
          <Button
            type="button"
            variant="outline"
            size="md"
            aria-label={`Cancel ${name} setup`}
            onClick={guided.cancel}
            className={rowActionClass}
          >
            Cancel
          </Button>
        ) : null}

        {needsInstall && guided === null ? (
          <>
            <Button
              type="button"
              variant="outline"
              size="md"
              aria-label={`Open download page for ${name}`}
              onClick={() => {
                void run("open_install_url");
              }}
              className={rowActionClass}
            >
              <ExternalLinkIcon aria-hidden="true" className="size-3" />
              Open download page
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="md"
              aria-label={`Copy install command for ${name}`}
              onClick={() => {
                void run("copy_install");
              }}
              className={rowActionClass}
            >
              {copiedAction === "copy_install" ? (
                <CheckIcon aria-hidden="true" className="size-3" />
              ) : (
                <CopyIcon aria-hidden="true" className="size-3" />
              )}
              {copiedAction === "copy_install" ? "Copied" : "Copy install"}
            </Button>
          </>
        ) : null}

        {status === "signed_out" && guided === null ? (
          <>
            <Button
              type="button"
              variant="ghost"
              size="md"
              aria-label={`Copy ${byok ? "setup" : "sign-in"} command for ${name}`}
              onClick={() => {
                void run("copy_login");
              }}
              className={rowActionClass}
            >
              {copiedAction === "copy_login" ? (
                <CheckIcon aria-hidden="true" className="size-3" />
              ) : (
                <CopyIcon aria-hidden="true" className="size-3" />
              )}
              {copiedAction === "copy_login" ? "Copied" : byok ? "Copy setup" : "Copy sign-in"}
            </Button>
          </>
        ) : null}

        {status !== undefined &&
        status !== "ready" &&
        status !== "disconnected" &&
        (guided === null || guided.phase === null) ? (
          <Button
            type="button"
            variant="ghost"
            size="md"
            disabled={busy}
            aria-label={`Check ${name} again`}
            onClick={() => {
              void run("recheck");
            }}
            className={rowActionClass}
          >
            <RefreshCwIcon aria-hidden="true" className={busy ? "size-3 animate-spin" : "size-3"} />
            Check again
          </Button>
        ) : null}
      </div>
      {guided?.progressLabel != null ? (
        <p role="status" className="basis-full text-[12px]/4 text-muted-foreground">
          {guided.progressLabel}
        </p>
      ) : null}
      {guided?.error != null ? (
        <p role="alert" className="basis-full text-[12px]/4 text-destructive">
          {guided.error}
        </p>
      ) : null}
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
          <h2 id={headingId} className="text-[13px]/5 font-medium text-foreground">
            AI Accounts
          </h2>
          <p className="text-[12px]/4 text-muted-foreground">
            The AI you already use, through the apps on this Mac. Zeke never stores your passwords
            or tokens.
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="md"
          aria-busy={refreshing || undefined}
          disabled={refreshing}
          onClick={() => {
            void refresh();
          }}
          className="h-7 shrink-0 gap-1.5 px-2.5 text-[12px]/4"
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
