import type { RunnerProviderCapability, StudioProvider } from "@zeke/shared";
import { CheckIcon, CopyIcon, ExternalLinkIcon, RefreshCwIcon, TerminalIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { StudioProviderActionKind, StudioProviderActionResult } from "../../../studioIpc.ts";
import { studioProviderLabels } from "../../lib/studioModels.ts";
import { Button } from "../ui/button.tsx";

/**
 * Consent-guided setup / sign-in card for Claude Code, Codex, and Antigravity.
 * Studio never downloads CLIs silently or stores provider credentials; every
 * step shows the exact vendor command or verified link for user consent.
 */
export function StudioProviderSetupCard({
  capability,
  onAction,
}: {
  readonly capability: RunnerProviderCapability;
  readonly onAction: (
    provider: StudioProvider,
    action: StudioProviderActionKind,
    authUrl?: string | null,
  ) => Promise<StudioProviderActionResult | null>;
}) {
  const [checking, setChecking] = useState(false);
  const [copied, setCopied] = useState(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current);
      }
    },
    [],
  );

  if (capability.status === "ready") {
    return null;
  }

  const label = studioProviderLabels[capability.provider];
  const needsInstall =
    capability.status === "not_installed" || capability.status === "unsupported_version";
  const command = needsInstall ? capability.installCommand : capability.authCommand;

  const heading =
    capability.status === "not_installed"
      ? `Install ${label} to use it in Studio`
      : capability.status === "unsupported_version"
        ? `Update ${label} to ${capability.minimumVersion ?? "the latest version"} or newer`
        : `Sign in to ${label}`;

  const copyCommand = async () => {
    const res = await onAction(capability.provider, needsInstall ? "copy_install" : "copy_login");
    if (res?.copiedText !== undefined) {
      setCopied(true);
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current);
      }
      copiedTimerRef.current = setTimeout(() => {
        setCopied(false);
        copiedTimerRef.current = null;
      }, 1_500);
    }
  };

  const recheck = async () => {
    setChecking(true);
    try {
      await onAction(capability.provider, "recheck");
    } finally {
      setChecking(false);
    }
  };

  return (
    <section
      aria-label={`${label} setup`}
      className="mx-auto flex w-full max-w-3xl flex-col gap-3 rounded-xl border border-border bg-card p-4 text-[13px]/5"
    >
      <div className="flex items-start gap-2.5">
        <TerminalIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <h2 className="font-medium text-foreground">{heading}</h2>
          <p className="text-muted-foreground">
            {capability.detail ??
              `Studio runs your local ${label} CLI directly and never stores your login credentials.`}
          </p>
        </div>
      </div>

      {command !== null ? (
        <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 font-mono text-[12px]/4 text-foreground">
          <span className="min-w-0 flex-1 truncate">{command}</span>
          <Button
            type="button"
            variant="ghost"
            size="md"
            onClick={() => {
              void copyCommand();
            }}
            className="h-6 shrink-0 gap-1 px-2 text-[12px]"
          >
            {copied ? (
              <>
                <CheckIcon aria-hidden="true" className="size-3" />
                Copied
              </>
            ) : (
              <>
                <CopyIcon aria-hidden="true" className="size-3" />
                Copy
              </>
            )}
          </Button>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        {needsInstall ? (
          <Button
            type="button"
            variant="outline"
            size="md"
            onClick={() => {
              void onAction(capability.provider, "open_install_url");
            }}
            className="gap-1.5"
          >
            <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
            Open download page
          </Button>
        ) : null}

        <Button
          type="button"
          size="md"
          disabled={checking}
          onClick={() => {
            void recheck();
          }}
          className="gap-1.5"
        >
          <RefreshCwIcon
            aria-hidden="true"
            className={checking ? "size-3.5 animate-spin" : "size-3.5"}
          />
          Check again
        </Button>
      </div>
    </section>
  );
}
