import type { RunnerProviderCapability, StudioProvider } from "@zeke/shared";
import { isStudioByokProvider } from "@zeke/shared/studioState";
import {
  CheckIcon,
  ChevronRightIcon,
  CopyIcon,
  ExternalLinkIcon,
  Loader2Icon,
  PlugIcon,
  RefreshCwIcon,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { hasGuidedInstall, hasGuidedSignIn } from "../../../studio/providerSetup.ts";
import type { StudioProviderActionKind, StudioProviderActionResult } from "../../../studioIpc.ts";
import {
  studioProviderConsumerLabels,
  studioProviderLabels,
  studioProviderVendors,
} from "../../lib/studioModels.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible.tsx";
import { StudioProviderIcon } from "./studio-provider-icons.tsx";

export type StudioProviderActionHandler = (
  provider: StudioProvider,
  action: StudioProviderActionKind,
) => Promise<StudioProviderActionResult | null>;

/**
 * Every state a provider can be in from the person's side: the five health
 * statuses, plus `probing` (the first check has not answered) and
 * `unavailable` (the check answered without this provider, or Studio's
 * helper stopped).
 */
export type StudioRecoveryKind =
  | "ready"
  | "not_installed"
  | "unsupported_version"
  | "signed_out"
  | "disconnected"
  | "unavailable"
  | "probing";

export const studioRecoveryKind = (
  capability: RunnerProviderCapability | undefined,
  probing: boolean,
): StudioRecoveryKind => {
  if (capability !== undefined) {
    return capability.status;
  }
  return probing ? "probing" : "unavailable";
};

/**
 * Runs one provider action with a busy flag and a short "copied" note, and
 * ignores answers that arrive after unmount.
 */
export const useStudioProviderActionRunner = (
  provider: StudioProvider,
  onAction: StudioProviderActionHandler,
) => {
  const [busy, setBusy] = useState(false);
  const [copiedAction, setCopiedAction] = useState<StudioProviderActionKind | null>(null);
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

  const run = useCallback(
    async (action: StudioProviderActionKind) => {
      const tracksBusy = action === "connect" || action === "disconnect" || action === "recheck";
      if (tracksBusy) {
        setBusy(true);
      }
      try {
        const result = await onAction(provider, action);
        if (mountedRef.current && result?.copiedText !== undefined) {
          setCopiedAction(action);
          if (copiedTimerRef.current !== null) {
            clearTimeout(copiedTimerRef.current);
          }
          copiedTimerRef.current = setTimeout(() => {
            if (mountedRef.current) {
              setCopiedAction(null);
            }
            copiedTimerRef.current = null;
          }, 1_500);
        }
      } finally {
        if (tracksBusy && mountedRef.current) {
          setBusy(false);
        }
      }
    },
    [provider, onAction],
  );

  return { busy, copiedAction, run };
};

/**
 * One-click install/update (and Google sign-in for Antigravity) for curl-installable
 * providers, or `null` when there is nothing to run in-app.
 */
export const useStudioGuidedSetup = (
  provider: StudioProvider,
  status: StudioRecoveryKind | undefined,
) => {
  const state = useStudioStore((s) => s.providerSetup[provider]);
  const actions = useStudioStore((s) => s.actions);
  const phase = state?.phase ?? null;
  const canInstall =
    (status === "not_installed" || status === "unsupported_version") && hasGuidedInstall(provider);
  const canSignIn = status === "signed_out" && hasGuidedSignIn(provider);
  if (!canInstall && !canSignIn && phase === null) {
    return null;
  }
  const name = studioProviderConsumerLabels[provider];
  const harness = studioProviderLabels[provider];
  return {
    phase,
    error: state?.error ?? null,
    startLabel:
      status === "signed_out" && hasGuidedSignIn(provider)
        ? "Sign in with Google"
        : status === "unsupported_version"
          ? `Update ${name}`
          : hasGuidedSignIn(provider)
            ? `Set up ${name}`
            : `Install ${harness}`,
    progressLabel:
      phase === "installing"
        ? `${status === "unsupported_version" ? "Updating" : "Installing"} ${harness}. This can take a minute.`
        : phase === "signing_in"
          ? "Finish signing in with Google in your browser."
          : null,
    start: () => {
      void actions.setUpProvider(provider);
    },
    cancel: () => actions.cancelProviderSetup(provider),
  };
};

const guidedRecoveryCopy = (
  kind: "not_installed" | "unsupported_version" | "signed_out",
  provider: StudioProvider,
  capability: RunnerProviderCapability | undefined,
): { readonly heading: string; readonly body: string } => {
  const name = studioProviderConsumerLabels[provider];
  const harness = studioProviderLabels[provider];
  const vendor = studioProviderVendors[provider];
  switch (kind) {
    case "not_installed":
      if (hasGuidedSignIn(provider)) {
        return {
          heading: `Set up ${name}`,
          body: `Studio runs ${vendor}'s installer for the ${harness} CLI, which also adds it to your shell profile, then opens Google sign-in in your browser. ${name} keeps your sign-in; Zeke never sees it.`,
        };
      }
      if (isStudioByokProvider(provider)) {
        return {
          heading: `Install ${harness}`,
          body: `Studio runs ${harness}'s official installer, which also adds it to your shell profile. After it installs, add an API key or model in Terminal — Zeke never sees your keys.`,
        };
      }
      return {
        heading: `Install ${harness} to use ${name}`,
        body: `Studio runs ${vendor}'s official installer for ${harness}, which also adds it to your shell profile. After it installs, sign in with your own ${name} account — Zeke never sees your password or tokens.`,
      };
    case "unsupported_version": {
      const found = capability?.version ?? null;
      const minimum = capability?.minimumVersion ?? "the latest version";
      return {
        heading: `Update ${name} to ${minimum} or newer`,
        body: `${found !== null ? `Found version ${found}. ` : ""}Studio runs ${harness}'s official update for you.`,
      };
    }
    case "signed_out":
      break;
  }
  return {
    heading: `Sign in to ${name}`,
    body: `Google sign-in opens in your browser. ${name} keeps your sign-in; Zeke never stores your password or tokens.`,
  };
};

const recoveryCopy = (
  kind: StudioRecoveryKind,
  provider: StudioProvider,
  capability: RunnerProviderCapability | undefined,
): { readonly heading: string; readonly body: string } => {
  const name = studioProviderConsumerLabels[provider];
  const harness = studioProviderLabels[provider];
  switch (kind) {
    case "not_installed":
      return {
        heading: `Install ${harness} to use ${name}`,
        body: `Studio talks to ${name} through ${harness} on this Mac. Studio did not find it and will not install it automatically — install it yourself, then check again.`,
      };
    case "unsupported_version": {
      const minimum = capability?.minimumVersion ?? "the latest version";
      const found = capability?.version ?? null;
      return {
        heading: `Update ${name} to ${minimum} or newer`,
        body: `${found !== null ? `Found version ${found}. ` : ""}Studio needs ${harness} ${minimum} or newer. Update it yourself, then check again.`,
      };
    }
    case "signed_out":
      if (isStudioByokProvider(provider)) {
        return {
          heading: `Add a model to ${name}`,
          body: `${name} uses your own API keys or local models. Set one up in ${name} on this Mac; Studio never stores your keys.`,
        };
      }
      return {
        heading: `Sign in to ${name}`,
        body: `Studio uses your own ${name} sign-in on this Mac and never stores your password or tokens.`,
      };
    case "disconnected":
      return {
        heading: `${name} is disconnected from Studio`,
        body: `${name} is still on this Mac, but Studio is not using it. Disconnecting only pauses it in Studio — your ${isStudioByokProvider(provider) ? "setup" : "sign-in"} on this Mac stays untouched.`,
      };
    case "unavailable":
      return {
        heading: `Studio can't reach ${name} right now`,
        body: "The check on this Mac didn't finish. Check again in a moment; if it keeps happening, quit and reopen Zeke.",
      };
    case "probing":
      return {
        heading: `Looking for ${name} on this Mac…`,
        body: "This only takes a moment. Nothing is installed or changed.",
      };
    case "ready":
      break;
  }
  return { heading: `${name} is ready`, body: `Studio can use ${name} on this Mac.` };
};

/**
 * Plain-English recovery card for one AI that is not ready in Studio.
 *
 * Security & UX invariants:
 * - Studio never downloads or installs anything without a click and never
 *   stores provider credentials, tokens, or emails.
 * - Only opens static allowlisted vendor pages.
 * - Terminal commands sit behind a disclosure, off the main path.
 */
export function StudioProviderSetupCard({
  provider,
  capability,
  probing = false,
  compact = false,
  onAction,
}: {
  readonly provider: StudioProvider;
  readonly capability: RunnerProviderCapability | undefined;
  readonly probing?: boolean;
  readonly compact?: boolean;
  readonly onAction: StudioProviderActionHandler;
}) {
  const { busy, copiedAction, run } = useStudioProviderActionRunner(provider, onAction);
  const kind = studioRecoveryKind(capability, probing);
  const guided = useStudioGuidedSetup(provider, kind);
  if (kind === "ready") {
    return null;
  }

  const name = studioProviderConsumerLabels[provider];
  const useGuidedCopy =
    guided !== null &&
    (kind === "not_installed" ||
      kind === "unsupported_version" ||
      (kind === "signed_out" && hasGuidedSignIn(provider)));
  const { heading, body } = useGuidedCopy
    ? guidedRecoveryCopy(kind, provider, capability)
    : recoveryCopy(kind, provider, capability);
  const needsInstall = kind === "not_installed" || kind === "unsupported_version";
  // Google's installer stops when `agy` exists, so an outdated Antigravity gets no install command.
  const terminalCommand = needsInstall
    ? provider === "antigravity" && kind === "unsupported_version"
      ? null
      : (capability?.installCommand ?? null)
    : kind === "signed_out"
      ? (capability?.authCommand ?? null)
      : null;
  const copyAction: StudioProviderActionKind = needsInstall ? "copy_install" : "copy_login";
  const showTerminalDisclosure =
    terminalCommand !== null &&
    (needsInstall || (kind === "signed_out" && hasGuidedSignIn(provider)));

  return (
    <section
      aria-label={`${name} setup`}
      aria-busy={kind === "probing" || busy || undefined}
      data-recovery-kind={kind}
      className={cn(
        "mx-auto flex w-full flex-col gap-3 rounded-xl border border-border bg-card text-[13px]/5",
        compact ? "p-3" : "max-w-3xl p-4",
      )}
    >
      <div className="flex items-start gap-2.5">
        {kind === "probing" ? (
          <Loader2Icon
            aria-hidden="true"
            className="mt-0.5 size-4 shrink-0 animate-spin text-muted-foreground"
          />
        ) : (
          <StudioProviderIcon
            provider={provider}
            className="mt-0.5 size-4 shrink-0 text-muted-foreground"
          />
        )}
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <h3 className="font-medium text-foreground">{heading}</h3>
          <p className="text-muted-foreground">{body}</p>
        </div>
      </div>

      {kind === "probing" ? null : (
        <div className="flex flex-wrap items-center gap-2">
          {kind === "disconnected" ? (
            <Button
              type="button"
              size="md"
              disabled={busy}
              onClick={() => {
                void run("connect");
              }}
              className="gap-1.5"
            >
              <PlugIcon aria-hidden="true" className="size-3.5" />
              Connect {name}
            </Button>
          ) : null}

          {guided !== null && guided.phase === null ? (
            <Button type="button" size="md" onClick={guided.start}>
              {guided.startLabel}
            </Button>
          ) : null}

          {guided !== null && guided.phase !== null ? (
            <>
              <span role="status" className="inline-flex items-center gap-1.5 text-foreground">
                <Loader2Icon aria-hidden="true" className="size-3.5 animate-spin" />
                {guided.progressLabel}
              </span>
              <Button type="button" variant="outline" size="md" onClick={guided.cancel}>
                Cancel
              </Button>
            </>
          ) : null}

          {needsInstall && guided === null ? (
            <Button
              type="button"
              size="md"
              onClick={() => {
                void run("open_install_url");
              }}
              className="gap-1.5"
            >
              <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
              Open download page
            </Button>
          ) : null}

          {kind === "signed_out" && guided === null ? (
            <Button
              type="button"
              size="md"
              onClick={() => {
                void run("copy_login");
              }}
              className="gap-1.5"
            >
              {copiedAction === "copy_login" ? (
                <CheckIcon aria-hidden="true" className="size-3.5" />
              ) : (
                <CopyIcon aria-hidden="true" className="size-3.5" />
              )}
              {copiedAction === "copy_login"
                ? "Copied"
                : isStudioByokProvider(provider)
                  ? "Copy setup command"
                  : "Copy sign-in command"}
            </Button>
          ) : null}

          {kind !== "disconnected" && (guided === null || guided.phase === null) ? (
            <Button
              type="button"
              variant="outline"
              size="md"
              disabled={busy}
              onClick={() => {
                void run("recheck");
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
      )}

      {guided !== null && guided.error !== null ? (
        <p role="alert" className="text-destructive">
          {guided.error}
        </p>
      ) : null}

      {showTerminalDisclosure ? (
        <Collapsible>
          <CollapsibleTrigger variant="disclosure">
            <ChevronRightIcon aria-hidden="true" />
            Prefer Terminal?
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 font-mono text-[12px]/4 text-foreground">
              <span className="min-w-0 flex-1 truncate">{terminalCommand}</span>
              <Button
                type="button"
                variant="ghost"
                size="md"
                onClick={() => {
                  void run(copyAction);
                }}
                className="h-6 shrink-0 gap-1 px-2 text-[12px]"
              >
                {copiedAction === copyAction ? (
                  <CheckIcon aria-hidden="true" className="size-3" />
                ) : (
                  <CopyIcon aria-hidden="true" className="size-3" />
                )}
                {copiedAction === copyAction
                  ? "Copied"
                  : needsInstall
                    ? "Copy install command"
                    : "Copy sign-in command"}
              </Button>
            </div>
          </CollapsiblePanel>
        </Collapsible>
      ) : null}

      {kind === "signed_out" && guided === null && terminalCommand !== null ? (
        <p className="text-[12px]/4 text-muted-foreground">
          {isStudioByokProvider(provider)
            ? "Paste it in Terminal and add a key or model there. Studio notices when you come back."
            : "Paste it in Terminal and finish signing in in your browser. Studio notices when you come back."}
        </p>
      ) : null}
    </section>
  );
}
