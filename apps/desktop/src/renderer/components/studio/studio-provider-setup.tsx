import type { RunnerProviderCapability, StudioProvider } from "@zeke/shared";
import { isStudioByokProvider } from "@zeke/shared/studioState";
import {
  CheckIcon,
  CircleAlertIcon,
  CopyIcon,
  ExternalLinkIcon,
  Loader2Icon,
  PlugIcon,
  RefreshCwIcon,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import {
  hasGuidedInstall,
  hasGuidedSignIn,
  hasSignInCode,
  hasSignInLink,
} from "../../../studio/providerSetup.ts";
import type { StudioProviderActionKind, StudioProviderActionResult } from "../../../studioIpc.ts";
import {
  studioProviderConsumerLabels,
  studioProviderLabels,
  studioProviderVendors,
} from "../../lib/studioModels.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import type { StudioSetupStep } from "../../lib/studioStoreTypes.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { Input } from "../ui/input.tsx";
import { studioCardClass } from "./studio-card.tsx";
import { studioColumnClass } from "./studio-chat-layout.ts";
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

const needsInstallNow = (status: StudioRecoveryKind | undefined): boolean =>
  status === "not_installed" || status === "unsupported_version";

/** What the button that signs in to an AI says. */
export const studioSignInLabel = (provider: StudioProvider): string =>
  provider === "antigravity"
    ? "Sign in with Google"
    : `Sign in to ${studioProviderConsumerLabels[provider]}`;

/**
 * Setup Studio can run in the app (install, update, sign in), or `null` when
 * there is nothing to run here for the provider's state.
 */
export const useStudioGuidedSetup = (
  provider: StudioProvider,
  status: StudioRecoveryKind | undefined,
) => {
  const state = useStudioStore((s) => s.providerSetup[provider]);
  const actions = useStudioStore((s) => s.actions);
  const running = state !== undefined && state.error === null;
  const canInstall = needsInstallNow(status) && hasGuidedInstall(provider);
  const canSignIn = status === "signed_out" && hasGuidedSignIn(provider);
  if (!canInstall && !canSignIn && !running) {
    return null;
  }
  // Setup that failed says so only while its step is still the one to take.
  const failed =
    state !== undefined &&
    state.error !== null &&
    (state.step === "install" ? needsInstallNow(status) : status === "signed_out");
  const name = studioProviderConsumerLabels[provider];
  const harness = studioProviderLabels[provider];
  const updating = status === "unsupported_version";
  const step = running || failed ? state.step : null;
  return {
    running,
    step,
    steps: step === null ? [] : (state?.steps ?? []),
    error: failed ? state.error : null,
    updating,
    startLabel:
      status === "signed_out"
        ? studioSignInLabel(provider)
        : updating
          ? `Update ${name}`
          : hasGuidedSignIn(provider)
            ? `Set up ${name}`
            : `Install ${harness}`,
    progressLabel: !running
      ? null
      : step === "install"
        ? `${updating ? "Updating" : "Installing"} ${harness}. This can take a minute.`
        : "Finish in your browser.",
    start: () => {
      void actions.setUpProvider(provider);
    },
    cancel: () => actions.cancelProviderSetup(provider),
    /** Opens the running sign-in's page again; `null` when the CLI opened it itself. */
    openAgain:
      running && step === "sign_in" && hasSignInLink(provider)
        ? () => {
            void actions.triggerProviderAction(provider, "open_sign_in");
          }
        : null,
    /**
     * Opens the page that ends in a code to paste, and answers whether it did; `null` for a
     * provider without one. Right after a start it waits for the CLI to hand the page over.
     */
    openCodePage:
      running && step === "sign_in" && hasSignInCode(provider)
        ? async () => (await actions.triggerProviderAction(provider, "open_sign_in_code")) !== null
        : null,
  };
};

/** Turns a running sign-in to its pasted code, once the page that shows one has opened. */
export function StudioUseCodeButton({
  onOpenPage,
  onOpened,
  className,
}: {
  readonly onOpenPage: () => Promise<boolean>;
  readonly onOpened: () => void;
  readonly className?: string;
}) {
  const [state, setState] = useState<"idle" | "opening" | "missing">("idle");
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        disabled={state === "opening"}
        className={cn("text-muted-foreground", className)}
        onClick={() => {
          setState("opening");
          void onOpenPage().then((opened) => {
            setState(opened ? "idle" : "missing");
            if (opened) {
              onOpened();
            }
          });
        }}
      >
        {state === "opening" ? "Opening…" : "Use a code instead"}
      </Button>
      {state === "missing" ? (
        <span role="alert" className="text-muted-foreground">
          That page didn't open. Try again, or finish in your browser.
        </span>
      ) : null}
    </>
  );
}

/**
 * The way on when a sign-in's page can't come back to this Mac by itself: a
 * page that ends in a code, and a field to paste it in.
 */
export function StudioSignInCode({
  provider,
  onOpenPage,
}: {
  readonly provider: StudioProvider;
  readonly onOpenPage: () => Promise<boolean>;
}) {
  const submitSignInCode = useStudioStore((s) => s.actions.submitSignInCode);
  const [code, setCode] = useState("");
  const [sending, setSending] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const refusalId = useId();
  const name = studioProviderConsumerLabels[provider];
  const submit = async () => {
    if (sending || code.trim().length === 0) {
      return;
    }
    setSending(true);
    setRefusal(null);
    const why = await submitSignInCode(provider, code);
    setRefusal(why);
    setSending(false);
    if (why === null) {
      setCode("");
    }
  };
  return (
    <form
      className="flex w-full flex-col items-start gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div className="flex w-full items-center gap-2">
        <Input
          autoFocus
          autoComplete="off"
          spellCheck={false}
          aria-label={`Code from ${name}`}
          aria-invalid={refusal !== null || undefined}
          aria-describedby={refusal !== null ? refusalId : undefined}
          placeholder={`Code from ${name}`}
          value={code}
          onChange={(event) => setCode(event.target.value)}
        />
        <Button type="submit" disabled={sending || code.trim().length === 0}>
          {sending ? "Checking…" : "Finish"}
        </Button>
      </div>
      {refusal !== null ? (
        <span id={refusalId} role="alert" className="text-destructive">
          {refusal}
        </span>
      ) : null}
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="-ml-2.5 text-muted-foreground"
        onClick={() => {
          void onOpenPage();
        }}
      >
        Open the page again
      </Button>
    </form>
  );
}

export type StudioGuidedSetup = NonNullable<ReturnType<typeof useStudioGuidedSetup>>;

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
          body: `Studio runs ${vendor}'s own installer for ${harness}, which also adds it to your shell profile, then opens sign-in in your browser. ${harness} keeps your sign-in. Zeke never sees your password or tokens.`,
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
    body: `${harness} is already on this Mac. Sign in with your ${provider === "antigravity" ? "Google" : name} account in your browser. ${harness} keeps your sign-in. Zeke never sees your password or tokens.`,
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

type SetupStepState = "done" | "running" | "asking" | "failed" | "todo";

/** One numbered line of setup at work: done, at work, failed, or still to come. */
function SetupStep({
  state,
  number,
  title,
  children,
}: {
  readonly state: SetupStepState;
  readonly number: number;
  readonly title: string;
  readonly children?: ReactNode;
}) {
  return (
    <li
      className="flex items-start gap-2.5"
      aria-current={state === "done" || state === "todo" ? undefined : "step"}
    >
      <span
        aria-hidden="true"
        className={cn(
          "flex size-4.5 shrink-0 items-center justify-center rounded-full",
          state === "todo" && "border border-border-strong text-xs text-muted-foreground",
          state === "asking" && "bg-primary text-xs font-medium text-primary-foreground",
        )}
      >
        {state === "done" ? (
          <CheckIcon className="size-4 text-connected" />
        ) : state === "running" ? (
          <Loader2Icon className="size-4 animate-spin" />
        ) : state === "failed" ? (
          <CircleAlertIcon className="size-4 text-destructive" />
        ) : (
          number
        )}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span
          className={cn(
            "font-medium",
            state === "todo"
              ? "text-muted-foreground"
              : state === "failed"
                ? "text-destructive"
                : "text-foreground",
          )}
        >
          {title}
        </span>
        {children}
      </div>
    </li>
  );
}

const stepTitle = (
  provider: StudioProvider,
  step: StudioSetupStep,
  state: SetupStepState,
  updating: boolean,
): string => {
  const name = studioProviderConsumerLabels[provider];
  const harness = studioProviderLabels[provider];
  if (step === "install") {
    switch (state) {
      case "done":
        return `${harness} is installed`;
      case "failed":
        return updating ? "The update didn't finish" : "The install didn't finish";
      default:
        return `${updating ? "Updating" : "Installing"} ${harness}`;
    }
  }
  switch (state) {
    case "running":
      return `Finish signing in to ${name}`;
    case "asking":
      return `Paste your code from ${name}`;
    case "failed":
      return "Sign-in didn't finish";
    default:
      return `Sign in to ${name}`;
  }
};

/** The steps of setup at work or failed, with what can be done about the one it is on. */
function SetupSteps({
  provider,
  guided,
  terminal,
}: {
  readonly provider: StudioProvider;
  readonly guided: StudioGuidedSetup;
  readonly terminal: ReactNode;
}) {
  const name = studioProviderConsumerLabels[provider];
  const [codeAsked, setCodeAsked] = useState(false);
  const { openCodePage } = guided;
  const askingCode = codeAsked && openCodePage !== null;
  const current = guided.step === null ? -1 : guided.steps.indexOf(guided.step);
  return (
    <ol aria-label="Setup steps" className="flex flex-col gap-3.5 pl-6.5">
      {guided.steps.map((step, index) => {
        const state =
          index < current
            ? "done"
            : index > current
              ? "todo"
              : guided.error !== null
                ? "failed"
                : askingCode
                  ? "asking"
                  : "running";
        return (
          <SetupStep
            key={step}
            number={index + 1}
            state={state}
            title={stepTitle(provider, step, state, guided.updating)}
          >
            {state === "running" ? (
              <>
                <span role="status" className="text-muted-foreground">
                  {step === "install"
                    ? `Running ${studioProviderVendors[provider]}'s installer. This can take a minute.`
                    : "Your browser opens the sign-in page. This updates when you're done."}
                </span>
                {guided.openAgain !== null ? (
                  <div className="flex flex-wrap items-center gap-2 pt-2">
                    <Button type="button" variant="outline" size="sm" onClick={guided.openAgain}>
                      Open again
                    </Button>
                    {openCodePage !== null ? (
                      <StudioUseCodeButton
                        onOpenPage={openCodePage}
                        onOpened={() => setCodeAsked(true)}
                      />
                    ) : null}
                  </div>
                ) : null}
              </>
            ) : null}
            {state === "asking" && openCodePage !== null ? (
              <>
                <span className="pb-2 text-muted-foreground">
                  {name} shows a code after you sign in. Zeke only passes it to{" "}
                  {studioProviderLabels[provider]}.
                </span>
                <StudioSignInCode provider={provider} onOpenPage={openCodePage} />
              </>
            ) : null}
            {state === "failed" ? (
              <>
                <span role="alert" className="break-words text-muted-foreground">
                  {guided.error}
                </span>
                <div className="flex flex-wrap items-center gap-2 pt-2">
                  <Button type="button" size="sm" onClick={guided.start}>
                    Try again
                  </Button>
                  {terminal}
                </div>
              </>
            ) : null}
          </SetupStep>
        );
      })}
    </ol>
  );
}

/**
 * Plain-English recovery card for one AI that is not ready in Studio.
 *
 * Security & UX invariants:
 * - Studio never downloads or installs anything without a click and never
 *   stores provider credentials, tokens, or emails.
 * - Only opens static allowlisted vendor pages, and sign-in pages Main checked.
 * - Terminal commands show only once asked for, off the main path.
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
  const [terminalShown, setTerminalShown] = useState(false);
  const terminalId = useId();
  if (kind === "ready" && guided === null) {
    return null;
  }

  const name = studioProviderConsumerLabels[provider];
  const needsInstall = needsInstallNow(kind);
  const step = guided?.step ?? null;
  const useGuidedCopy =
    guided !== null &&
    (kind === "not_installed" || kind === "unsupported_version" || kind === "signed_out");
  const { heading, body } =
    step !== null
      ? {
          heading: `Setting up ${name}`,
          body:
            guided !== null && guided.steps.length > 1
              ? `Step ${guided.steps.indexOf(step) + 1} of ${guided.steps.length}`
              : null,
        }
      : useGuidedCopy
        ? guidedRecoveryCopy(kind, provider, capability)
        : recoveryCopy(kind, provider, capability);
  // Google's installer stops when `agy` exists, so an outdated Antigravity gets no install command.
  const terminalCommand = needsInstall
    ? provider === "antigravity" && kind === "unsupported_version"
      ? null
      : (capability?.installCommand ?? null)
    : kind === "signed_out"
      ? (capability?.authCommand ?? null)
      : null;
  const copyAction: StudioProviderActionKind = needsInstall ? "copy_install" : "copy_login";

  const checkAgain = (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={busy}
      onClick={() => {
        void run("recheck");
      }}
    >
      <RefreshCwIcon aria-hidden="true" className={busy ? "size-3.5 animate-spin" : "size-3.5"} />
      Check again
    </Button>
  );
  const terminalToggle =
    terminalCommand !== null ? (
      <Button
        type="button"
        variant="ghost"
        size="sm"
        aria-expanded={terminalShown}
        aria-controls={terminalId}
        className="text-muted-foreground"
        onClick={() => setTerminalShown((shown) => !shown)}
      >
        Use Terminal instead
      </Button>
    ) : (
      checkAgain
    );

  return (
    <section
      aria-label={`${name} setup`}
      aria-busy={kind === "probing" || busy || undefined}
      data-recovery-kind={kind}
      className={cn(
        studioCardClass,
        "flex w-full flex-col gap-3 text-detail",
        compact ? "p-3" : cn(studioColumnClass, "p-4"),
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
          {body !== null ? <p className="text-muted-foreground">{body}</p> : null}
        </div>
        {guided !== null && step !== null ? (
          <Button type="button" variant="outline" size="sm" onClick={guided.cancel}>
            {guided.running ? "Cancel" : "Close"}
          </Button>
        ) : null}
      </div>

      {guided !== null && step !== null ? (
        <SetupSteps provider={provider} guided={guided} terminal={terminalToggle} />
      ) : null}

      {guided !== null && step === null ? (
        <div className="flex flex-wrap items-center gap-2 pl-6.5">
          <Button type="button" size="sm" onClick={guided.start}>
            {guided.startLabel}
          </Button>
          {terminalToggle}
        </div>
      ) : null}

      {guided === null && kind !== "probing" ? (
        <div className="flex flex-wrap items-center gap-2">
          {kind === "disconnected" ? (
            <Button
              type="button"
              size="sm"
              disabled={busy}
              onClick={() => {
                void run("connect");
              }}
            >
              <PlugIcon aria-hidden="true" className="size-3.5" />
              Connect {name}
            </Button>
          ) : null}

          {needsInstall ? (
            <Button
              type="button"
              size="sm"
              onClick={() => {
                void run("open_install_url");
              }}
            >
              <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
              Open download page
            </Button>
          ) : null}

          {kind === "signed_out" ? (
            <Button
              type="button"
              size="sm"
              onClick={() => {
                void run("copy_login");
              }}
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

          {kind !== "disconnected" ? checkAgain : null}
          {needsInstall && terminalCommand !== null ? terminalToggle : null}
        </div>
      ) : null}

      {terminalShown && terminalCommand !== null && (needsInstall || guided !== null) ? (
        <div id={terminalId} className="flex flex-col items-start gap-2 pl-6.5">
          <div className="flex w-full items-center justify-between gap-2 rounded-md border border-border bg-card-fill px-3 py-2 font-mono text-xs text-foreground">
            <span className="min-w-0 flex-1 truncate">{terminalCommand}</span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                void run(copyAction);
              }}
              className="shrink-0 gap-1"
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
          {guided !== null ? checkAgain : null}
        </div>
      ) : null}

      {kind === "signed_out" && guided === null && terminalCommand !== null ? (
        <p className="text-xs text-muted-foreground">
          {isStudioByokProvider(provider)
            ? "Paste it in Terminal and add a key or model there. Studio notices when you come back."
            : "Paste it in Terminal and finish signing in in your browser. Studio notices when you come back."}
        </p>
      ) : null}
    </section>
  );
}
