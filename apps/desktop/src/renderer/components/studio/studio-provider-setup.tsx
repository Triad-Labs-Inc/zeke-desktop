import type { RunnerProviderCapability, StudioProvider } from "@zeke/shared";
import {
  CheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  LogOutIcon,
  PlugIcon,
  RefreshCwIcon,
  UnplugIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { extractValidatedGoogleAuthUrl } from "../../../studio/googleAuthUrl.ts";
import type { StudioProviderActionKind, StudioProviderActionResult } from "../../../studioIpc.ts";
import { studioProviderLabels } from "../../lib/studioModels.ts";
import { Button } from "../ui/button.tsx";
import { StudioProviderIcon } from "./studio-provider-icons.tsx";

export type StudioProviderActionHandler = (
  provider: StudioProvider,
  action: StudioProviderActionKind,
  authUrl?: string | null,
) => Promise<StudioProviderActionResult | null>;

/**
 * Consent-guided setup, sign-in, and connection card for Claude Code, Codex,
 * and Antigravity.
 *
 * Security & UX invariants:
 * - Studio never downloads or installs CLIs silently and never stores provider
 *   credentials, tokens, or emails.
 * - Clearly distinguishes Disconnect (hides the tool in Studio without signing
 *   out the local CLI) from Sign out (copies the CLI's own logout command).
 * - Only opens static allowlisted vendor download pages or strictly validated
 *   `https://accounts.google.com` Antigravity OAuth URLs.
 */
export function StudioProviderSetupCard({
  capability,
  onAction,
}: {
  readonly capability: RunnerProviderCapability;
  readonly onAction: StudioProviderActionHandler;
}) {
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const mountedRef = useRef(true);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  if (capability.status === "ready") {
    return null;
  }

  const label = studioProviderLabels[capability.provider];
  const needsInstall =
    capability.status === "not_installed" || capability.status === "unsupported_version";
  const isDisconnected = capability.status === "disconnected";
  const isSignedOut = capability.status === "signed_out";
  const command = needsInstall
    ? capability.installCommand
    : isSignedOut
      ? capability.authCommand
      : null;
  const validatedGoogleUrl =
    isSignedOut && capability.provider === "antigravity"
      ? extractValidatedGoogleAuthUrl(capability.detail)
      : null;

  const heading =
    capability.status === "not_installed"
      ? `Install ${label} to use it in Studio`
      : capability.status === "unsupported_version"
        ? `Update ${label} to ${capability.minimumVersion ?? "the latest version"} or newer`
        : isDisconnected
          ? `${label} is disconnected from Studio`
          : `Sign in to ${label}`;

  const body =
    capability.status === "not_installed"
      ? `Studio did not find ${label} on this computer and will not install it automatically. Install it yourself, then check again.`
      : capability.status === "unsupported_version"
        ? `${capability.version !== null ? `Found version ${capability.version}. ` : ""}Update your local ${label} CLI to ${capability.minimumVersion ?? "a supported version"} or newer, then check again.`
        : isDisconnected
          ? `Studio detected ${label} on this computer, but it is currently disconnected. Disconnecting only pauses it in Studio — your local CLI sign-in stays untouched.`
          : `Studio uses your local ${label} sign-in directly and never stores your tokens or passwords.`;

  const copyCommand = async () => {
    const res = await onAction(capability.provider, needsInstall ? "copy_install" : "copy_login");
    if (!mountedRef.current) {
      return;
    }
    if (res?.copiedText !== undefined) {
      setCopied(true);
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current);
      }
      copiedTimerRef.current = setTimeout(() => {
        if (mountedRef.current) {
          setCopied(false);
        }
        copiedTimerRef.current = null;
      }, 1_500);
    }
  };

  const runAction = async (action: StudioProviderActionKind, authUrl?: string | null) => {
    setBusy(true);
    try {
      await onAction(capability.provider, action, authUrl);
    } finally {
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  };

  return (
    <section
      aria-label={`${label} setup`}
      className="mx-auto flex w-full max-w-3xl flex-col gap-3 rounded-xl border border-border bg-card p-4 text-[13px]/5"
    >
      <div className="flex items-start gap-2.5">
        <StudioProviderIcon
          provider={capability.provider}
          className="mt-0.5 size-4 shrink-0 text-muted-foreground"
        />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <h2 className="font-medium text-foreground">{heading}</h2>
          <p className="text-muted-foreground">{body}</p>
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
        {isDisconnected ? (
          <Button
            type="button"
            size="md"
            disabled={busy}
            onClick={() => {
              void runAction("connect");
            }}
            className="gap-1.5"
          >
            <PlugIcon aria-hidden="true" className="size-3.5" />
            Connect {label}
          </Button>
        ) : null}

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

        {validatedGoogleUrl !== null ? (
          <Button
            type="button"
            variant="outline"
            size="md"
            onClick={() => {
              void onAction(capability.provider, "open_auth_url", validatedGoogleUrl);
            }}
            className="gap-1.5"
          >
            <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
            Open Google sign-in
          </Button>
        ) : null}

        {!isDisconnected ? (
          <Button
            type="button"
            size="md"
            disabled={busy}
            onClick={() => {
              void runAction("recheck");
            }}
            className="gap-1.5"
          >
            <RefreshCwIcon
              aria-hidden="true"
              className={busy ? "size-3.5 animate-spin" : "size-3.5"}
            />
            Check again
          </Button>
        ) : null}
      </div>
    </section>
  );
}

/**
 * Compact per-provider connection and sign-out controls rendered inside each
 * provider tab of the combined `StudioModelPicker`.
 *
 * Explicitly separates:
 * - Disconnect: stops using the harness in Studio without signing out the CLI.
 * - Sign out (CLI): copies the vendor CLI logout command for explicit user action.
 */
export function StudioProviderConnectionBar({
  provider,
  capability,
  onAction,
}: {
  readonly provider: StudioProvider;
  readonly capability: RunnerProviderCapability | undefined;
  readonly onAction: StudioProviderActionHandler;
}) {
  const [busy, setBusy] = useState(false);
  const [copiedState, setCopiedState] = useState<{
    readonly key: string;
    readonly label: string;
  } | null>(null);
  const mountedRef = useRef(true);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const label = studioProviderLabels[provider];
  const currentStatusKey = `${provider}:${capability?.status ?? ""}`;
  const copiedLabel = copiedState?.key === currentStatusKey ? copiedState.label : null;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  if (capability === undefined) {
    return null;
  }

  const runAction = async (
    action: StudioProviderActionKind,
    copiedNote?: string,
    authUrl?: string | null,
  ) => {
    setBusy(true);
    try {
      const result = await onAction(provider, action, authUrl);
      if (!mountedRef.current) {
        return;
      }
      if (copiedNote !== undefined && result?.copiedText !== undefined) {
        setCopiedState({ key: currentStatusKey, label: copiedNote });
        if (copiedTimerRef.current !== null) {
          clearTimeout(copiedTimerRef.current);
        }
        copiedTimerRef.current = setTimeout(() => {
          if (mountedRef.current) {
            setCopiedState(null);
          }
          copiedTimerRef.current = null;
        }, 1_500);
      }
    } finally {
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  };

  if (capability.status === "ready") {
    return (
      <div className="mt-1.5 flex flex-wrap items-center justify-between gap-1.5 border-t border-border px-1.5 pt-2 text-[11px]/4 text-muted-foreground">
        <span className="truncate">
          Connected{capability.version !== null ? ` · v${capability.version}` : ""}
        </span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={busy}
            title="Disconnect from Studio only; keeps your local CLI signed in"
            onClick={() => {
              void runAction("disconnect");
            }}
            className="inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-[11px]/4 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
          >
            <UnplugIcon aria-hidden="true" className="size-3" />
            Disconnect
          </button>
          <button
            type="button"
            disabled={busy}
            title={`Copy CLI sign-out command for ${label} (signs out of your local CLI)`}
            onClick={() => {
              void runAction("copy_logout", "CLI sign-out copied");
            }}
            className="inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-[11px]/4 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
          >
            <LogOutIcon aria-hidden="true" className="size-3" />
            {copiedLabel ?? "Sign out CLI"}
          </button>
        </div>
      </div>
    );
  }

  if (capability.status === "disconnected") {
    return (
      <div className="mt-1.5 flex flex-col gap-1.5 border-t border-border px-1.5 pt-2 text-[11px]/4 text-muted-foreground">
        <span>Disconnected in Studio. Your local CLI login is unchanged.</span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              void runAction("connect");
            }}
            className="inline-flex items-center gap-1 rounded-sm border border-border bg-background px-2 py-1 text-[11px]/4 font-medium text-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
          >
            <PlugIcon aria-hidden="true" className="size-3" />
            Connect {label}
          </button>
        </div>
      </div>
    );
  }

  const needsInstall =
    capability.status === "not_installed" || capability.status === "unsupported_version";
  const validatedGoogleUrl =
    capability.status === "signed_out" && provider === "antigravity"
      ? extractValidatedGoogleAuthUrl(capability.detail)
      : null;

  return (
    <div className="mt-1.5 flex flex-col gap-1.5 border-t border-border px-1.5 pt-2 text-[11px]/4 text-muted-foreground">
      <span>
        {capability.status === "not_installed"
          ? `${label} is not installed on this computer.`
          : capability.status === "unsupported_version"
            ? `Update ${label} to ${capability.minimumVersion ?? "the latest version"} or newer.`
            : `Sign in with your local ${label} CLI to use it in Studio.`}
      </span>
      <div className="flex flex-wrap items-center gap-1">
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            void runAction(
              needsInstall ? "copy_install" : "copy_login",
              needsInstall ? "Install command copied" : "Sign-in command copied",
            );
          }}
          className="inline-flex items-center gap-1 rounded-sm border border-border bg-background px-2 py-0.5 text-[11px]/4 text-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
        >
          <CopyIcon aria-hidden="true" className="size-3" />
          {copiedLabel ?? (needsInstall ? "Copy install command" : "Copy sign-in command")}
        </button>
        {needsInstall ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              void runAction("open_install_url");
            }}
            className="inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-[11px]/4 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
          >
            <ExternalLinkIcon aria-hidden="true" className="size-3" />
            Download
          </button>
        ) : null}
        {validatedGoogleUrl !== null ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              void runAction("open_auth_url", undefined, validatedGoogleUrl);
            }}
            className="inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-[11px]/4 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
          >
            <ExternalLinkIcon aria-hidden="true" className="size-3" />
            Open Google sign-in
          </button>
        ) : null}
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            void runAction("recheck");
          }}
          className="inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-[11px]/4 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
        >
          <RefreshCwIcon aria-hidden="true" className={busy ? "size-3 animate-spin" : "size-3"} />
          Check again
        </button>
      </div>
    </div>
  );
}
