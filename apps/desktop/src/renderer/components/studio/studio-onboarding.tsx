import type { RunnerProviderCapability, StudioProvider } from "@zeke/shared";
import {
  isStudioByokProvider,
  studioDeveloperCliProviders,
  studioPrimaryConsumerProviders,
  studioProviders,
} from "@zeke/shared/studioState";
import {
  ArrowRightIcon,
  CheckIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  Loader2Icon,
  LockIcon,
} from "lucide-react";
import { useId, useState } from "react";
import { hasGuidedInstall, hasGuidedSignIn } from "../../../studio/providerSetup.ts";
import { readyStudioProviders, useStudioFocusRecheck } from "../../lib/studioOnboarding.ts";
import {
  joinStudioConsumerLabels,
  studioProviderConsumerLabels,
  studioProviderLabels,
  studioProviderVendors,
} from "../../lib/studioModels.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible.tsx";
import { StudioProviderIcon } from "./studio-provider-icons.tsx";
import { StudioProviderSetupCard } from "./studio-provider-setup.tsx";

type OnboardingStep = "auto" | "choose" | "consent" | "setup";

/** What one AI still needs, in plain words, for the consent step. */
const needsText = (
  provider: StudioProvider,
  capability: RunnerProviderCapability | undefined,
): string => {
  const byok = isStudioByokProvider(provider);
  switch (capability?.status) {
    case "ready":
      return byok ? "Ready — already set up on this Mac" : "Ready — already signed in on this Mac";
    case "signed_out":
      return byok ? "Add an API key or a local model" : "Sign in, in your browser";
    case "not_installed":
      if (hasGuidedSignIn(provider)) {
        return "Studio installs its command-line tool, then you sign in with Google";
      }
      if (hasGuidedInstall(provider)) {
        return byok
          ? "Studio installs its command-line tool, then you add an API key or a local model"
          : "Studio installs its command-line tool, then you sign in";
      }
      return byok
        ? "Install its app, then add an API key or a local model"
        : "Install its app, then sign in";
    case "unsupported_version":
      return hasGuidedInstall(provider)
        ? "Studio updates its command-line tool for you"
        : "Update its app";
    case "disconnected":
      return "Reconnect it in Studio";
    default:
      return "We'll check this Mac first";
  }
};

/** What the chosen AIs run on: an account, keys the person brings, or both. */
const ownAccessText = (selected: ReadonlyArray<StudioProvider>): string => {
  if (!selected.some(isStudioByokProvider)) {
    return "your own account";
  }
  return selected.every(isStudioByokProvider)
    ? "your own API keys or local models"
    : "your own account, API keys, or local models";
};

function OnlyYouBadge() {
  return (
    <span className="inline-flex items-center gap-1 rounded-full border border-border px-2 py-0.5 text-[11px]/4 font-medium text-muted-foreground">
      <LockIcon aria-hidden="true" className="size-3" />
      Only you
    </span>
  );
}

function LearnMoreButtons({
  providers,
  onOpen,
}: {
  readonly providers: ReadonlyArray<StudioProvider>;
  readonly onOpen: (provider: StudioProvider) => void;
}) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {providers.map((provider) => (
        <Button
          key={provider}
          type="button"
          variant="outline"
          size="md"
          onClick={() => onOpen(provider)}
          className="h-7 gap-1.5 px-2.5 text-[12px]/4"
        >
          <ExternalLinkIcon aria-hidden="true" className="size-3" />
          Learn about {studioProviderConsumerLabels[provider]}
        </Button>
      ))}
    </div>
  );
}

function StartButton({
  provider,
  onStart,
}: {
  readonly provider: StudioProvider;
  readonly onStart: (provider: StudioProvider) => void;
}) {
  return (
    <Button type="button" size="md" onClick={() => onStart(provider)} className="gap-1.5">
      Start using Studio with {studioProviderConsumerLabels[provider]}
      <ArrowRightIcon aria-hidden="true" className="size-3.5" />
    </Button>
  );
}

/**
 * Studio's first-run setup, shown in place of the empty conversation for a
 * scope that never finished it:
 * - Fast path: a tool already signed in on this Mac is offered with one click.
 *   Finding it is not consent; only the click completes setup.
 * - Otherwise: pick the AI you already use, read a three-point disclosure
 *   of what happens on this Mac, then follow each AI's live status. The first
 *   one that is ready can start Studio; the rest can finish later in
 *   Settings › Studio.
 * Nothing installs or signs in by itself: every step is an explicit click on
 * an allowlisted page, a copied command, or a verified Google sign-in link.
 */
export function StudioOnboarding({
  coveredBySettings = false,
}: {
  readonly coveredBySettings?: boolean;
}) {
  const capabilities = useStudioStore((s) => s.capabilities);
  const visible = useStudioStore((s) => s.visible);
  const runnerPhase = useStudioStore((s) => s.runnerPhase);
  const actions = useStudioStore((s) => s.actions);
  const [step, setStep] = useState<OnboardingStep>("auto");
  const [selected, setSelected] = useState<ReadonlyArray<StudioProvider>>([]);
  const chooseHeadingId = useId();

  useStudioFocusRecheck(visible && !coveredBySettings, actions.refreshCapabilities);

  const ready = readyStudioProviders(capabilities);
  const probing =
    capabilities.length === 0 && runnerPhase !== "circuit_open" && runnerPhase !== "stopped";
  const capabilityOf = (provider: StudioProvider) =>
    capabilities.find((cap) => cap.provider === provider);
  const start = (provider: StudioProvider) => {
    actions.completeOnboarding(provider);
  };
  const toggle = (provider: StudioProvider) => {
    setSelected((prev) =>
      prev.includes(provider)
        ? prev.filter((entry) => entry !== provider)
        : studioProviders.filter((entry) => entry === provider || prev.includes(entry)),
    );
  };

  const view: OnboardingStep | "probing" | "found" =
    step !== "auto" ? step : probing ? "probing" : ready.length > 0 ? "found" : "choose";

  return (
    <section
      aria-label="Set up Studio"
      data-onboarding-step={view}
      className="mx-auto flex w-full max-w-xl flex-1 flex-col justify-center gap-5 py-4"
    >
      <header className="flex flex-col gap-1.5">
        <div className="flex items-center gap-2">
          <h2 className="font-display text-[17px]/6 font-semibold text-foreground">
            Set up Studio
          </h2>
          <OnlyYouBadge />
        </div>
        <p className="text-[13px]/5 text-muted-foreground">
          Studio works with the AI you already use. It runs on this Mac, and only you can see your
          threads and files.
        </p>
      </header>

      {view === "probing" ? (
        <p role="status" className="flex items-center gap-2 text-[13px]/5 text-muted-foreground">
          <Loader2Icon aria-hidden="true" className="size-4 animate-spin" />
          Looking for AI on this Mac…
        </p>
      ) : null}

      {view === "found" ? (
        <div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
          <div className="flex items-start gap-2.5">
            <CheckIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-online" />
            <div className="flex flex-col gap-1">
              <h3 className="text-[14px]/5 font-medium text-foreground">
                We found {joinStudioConsumerLabels(ready)} ready on this Mac
              </h3>
              <p className="text-[13px]/5 text-muted-foreground">
                It's already set up, so there is nothing to install. Studio uses your own account or
                API keys and never stores them.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {ready[0] !== undefined ? <StartButton provider={ready[0]} onStart={start} /> : null}
            <Button
              type="button"
              variant="ghost"
              size="md"
              onClick={() => {
                setSelected([]);
                setStep("choose");
              }}
            >
              Connect another AI
            </Button>
          </div>
        </div>
      ) : null}

      {view === "choose" ? (
        <div className="flex flex-col gap-3">
          <h3 id={chooseHeadingId} className="text-[14px]/5 font-medium text-foreground">
            Which AI do you already use?
          </h3>
          <div role="group" aria-labelledby={chooseHeadingId} className="grid gap-2 sm:grid-cols-3">
            {studioPrimaryConsumerProviders.map((provider) => {
              const checked = selected.includes(provider);
              const isReady = capabilityOf(provider)?.status === "ready";
              return (
                <button
                  key={provider}
                  type="button"
                  role="checkbox"
                  aria-checked={checked}
                  onClick={() => toggle(provider)}
                  className={cn(
                    "flex flex-col items-start gap-1 rounded-xl border bg-card p-3 text-left transition-colors",
                    "hover:bg-muted/40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                    checked ? "border-foreground/50" : "border-border",
                  )}
                >
                  <span className="flex w-full items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 text-[13px]/5 font-medium text-foreground">
                      <StudioProviderIcon provider={provider} className="size-3.5" />
                      {studioProviderConsumerLabels[provider]}
                    </span>
                    <span
                      aria-hidden="true"
                      className={cn(
                        "flex size-4 items-center justify-center rounded-sm border",
                        checked
                          ? "border-foreground bg-foreground text-background"
                          : "border-border",
                      )}
                    >
                      {checked ? <CheckIcon className="size-3" /> : null}
                    </span>
                  </span>
                  <span className="text-[12px]/4 text-muted-foreground">
                    {isReady ? "Ready on this Mac" : `By ${studioProviderVendors[provider]}`}
                  </span>
                </button>
              );
            })}
          </div>

          <Collapsible>
            <CollapsibleTrigger variant="disclosure">
              <ChevronRightIcon aria-hidden="true" />
              Using OpenCode, Pi, or another developer tool?
            </CollapsibleTrigger>
            <CollapsiblePanel>
              <div className="flex flex-col gap-3 rounded-lg border border-border p-3 text-[12px]/5 text-muted-foreground">
                <div className="grid gap-2 sm:grid-cols-2">
                  {studioDeveloperCliProviders.map((provider) => {
                    const checked = selected.includes(provider);
                    const isReady = capabilityOf(provider)?.status === "ready";
                    return (
                      <button
                        key={provider}
                        type="button"
                        role="checkbox"
                        aria-checked={checked}
                        onClick={() => toggle(provider)}
                        className={cn(
                          "flex flex-col items-start gap-1 rounded-lg border bg-card p-2.5 text-left transition-colors",
                          "hover:bg-muted/40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                          checked ? "border-foreground/50" : "border-border",
                        )}
                      >
                        <span className="flex w-full items-center justify-between gap-2">
                          <span className="flex items-center gap-1.5 text-[13px]/5 font-medium text-foreground">
                            <StudioProviderIcon provider={provider} className="size-3.5" />
                            {studioProviderLabels[provider]}
                          </span>
                          <span
                            aria-hidden="true"
                            className={cn(
                              "flex size-4 items-center justify-center rounded-sm border",
                              checked
                                ? "border-foreground bg-foreground text-background"
                                : "border-border",
                            )}
                          >
                            {checked ? <CheckIcon className="size-3" /> : null}
                          </span>
                        </span>
                        <span className="text-[11.5px]/4 text-muted-foreground">
                          {isReady ? "Ready on this Mac" : studioProviderVendors[provider]}
                        </span>
                      </button>
                    );
                  })}
                </div>
                <p>
                  Studio drives each AI through its own command-line tool on this Mac. If you
                  already use one in Terminal, set it up there and Studio finds it.
                </p>
                <ul className="flex flex-col gap-0.5">
                  {studioProviders.map((provider) => (
                    <li key={provider}>
                      {studioProviderConsumerLabels[provider]} →{" "}
                      <span className="font-medium text-foreground">
                        {studioProviderLabels[provider]}
                      </span>
                      {capabilityOf(provider)?.authCommand ? (
                        <>
                          {" "}
                          <code className="font-mono text-[11px]">
                            {capabilityOf(provider)?.authCommand}
                          </code>
                        </>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>
            </CollapsiblePanel>
          </Collapsible>

          <Collapsible>
            <CollapsibleTrigger variant="disclosure">
              <ChevronRightIcon aria-hidden="true" />
              Don't have an account yet?
            </CollapsibleTrigger>
            <CollapsiblePanel>
              <div className="flex flex-col gap-2 rounded-lg border border-border p-3 text-[12px]/5 text-muted-foreground">
                <p>
                  Studio uses your own account with one of these companies. Pick one on its own
                  site, then come back here.
                </p>
                <LearnMoreButtons
                  providers={studioPrimaryConsumerProviders}
                  onOpen={(provider) => {
                    void actions.triggerProviderAction(provider, "open_install_url");
                  }}
                />
              </div>
            </CollapsiblePanel>
          </Collapsible>

          <Collapsible>
            <CollapsibleTrigger variant="disclosure">
              <ChevronRightIcon aria-hidden="true" />
              Bring your own API keys or local models
            </CollapsibleTrigger>
            <CollapsiblePanel>
              <div className="flex flex-col gap-2 rounded-lg border border-border p-3 text-[12px]/5 text-muted-foreground">
                <p>
                  OpenCode and Pi are open source. Add your own API keys, or point them at models
                  running on this Mac.
                </p>
                <LearnMoreButtons
                  providers={studioDeveloperCliProviders}
                  onOpen={(provider) => {
                    void actions.triggerProviderAction(provider, "open_install_url");
                  }}
                />
              </div>
            </CollapsiblePanel>
          </Collapsible>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="md"
              disabled={selected.length === 0}
              onClick={() => setStep("consent")}
              className="gap-1.5"
            >
              {selected.length === 0
                ? "Choose at least one"
                : `Set up ${joinStudioConsumerLabels(selected)}`}
              <ArrowRightIcon aria-hidden="true" className="size-3.5" />
            </Button>
            {ready[0] !== undefined && step === "choose" ? (
              <Button type="button" variant="ghost" size="md" onClick={() => setStep("auto")}>
                Back
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {view === "consent" ? (
        <div className="flex flex-col gap-4 rounded-xl border border-border bg-card p-4">
          <h3 className="text-[14px]/5 font-medium text-foreground">Before we start</h3>
          <ol className="flex flex-col gap-3 text-[13px]/5">
            <li className="flex gap-2.5">
              <span className="font-medium text-muted-foreground">1</span>
              <span className="text-foreground">
                Everything happens on this Mac. Studio uses each AI's own app here, with{" "}
                {ownAccessText(selected)}. Zeke never stores your passwords or tokens.
              </span>
            </li>
            <li className="flex gap-2.5">
              <span className="font-medium text-muted-foreground">2</span>
              <div className="flex flex-col gap-1">
                <span className="text-foreground">What each one needs:</span>
                <ul aria-label="What each AI needs" className="flex flex-col gap-0.5">
                  {selected.map((provider) => (
                    <li key={provider} className="text-muted-foreground">
                      <span className="font-medium text-foreground">
                        {studioProviderConsumerLabels[provider]}
                      </span>{" "}
                      — {needsText(provider, capabilityOf(provider))}
                    </li>
                  ))}
                </ul>
              </div>
            </li>
            <li className="flex gap-2.5">
              <span className="font-medium text-muted-foreground">3</span>
              <span className="text-foreground">
                Nothing installs or signs in until you click, and you can stop at any time.
              </span>
            </li>
          </ol>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="md" onClick={() => setStep("setup")} className="gap-1.5">
              Continue
              <ArrowRightIcon aria-hidden="true" className="size-3.5" />
            </Button>
            <Button type="button" variant="ghost" size="md" onClick={() => setStep("choose")}>
              Back
            </Button>
          </div>
        </div>
      ) : null}

      {view === "setup" ? (
        <StudioOnboardingSetup
          selected={selected}
          capabilities={capabilities}
          probing={probing}
          onStart={start}
          onBack={() => setStep("choose")}
        />
      ) : null}
    </section>
  );
}

/**
 * Step three: each chosen AI's live status with its safe next step. Setup
 * never blocks on all of them: the first ready one can start Studio.
 */
function StudioOnboardingSetup({
  selected,
  capabilities,
  probing,
  onStart,
  onBack,
}: {
  readonly selected: ReadonlyArray<StudioProvider>;
  readonly capabilities: ReadonlyArray<RunnerProviderCapability>;
  readonly probing: boolean;
  readonly onStart: (provider: StudioProvider) => void;
  readonly onBack: () => void;
}) {
  const actions = useStudioStore((s) => s.actions);
  const ready = readyStudioProviders(capabilities);
  const readySelected = selected.filter((provider) => ready.includes(provider));
  const startWith = readySelected[0] ?? ready[0];
  const stillSettingUp = selected.filter((provider) => !ready.includes(provider));

  return (
    <div className="flex flex-col gap-3">
      <ul aria-label="Setup progress" className="flex flex-col gap-2">
        {selected.map((provider) => {
          const capability = capabilities.find((cap) => cap.provider === provider);
          if (capability?.status === "ready") {
            return (
              <li
                key={provider}
                className="flex items-center gap-2.5 rounded-xl border border-border bg-card p-3 text-[13px]/5"
              >
                <CheckIcon aria-hidden="true" className="size-4 text-online" />
                <span className="font-medium text-foreground">
                  {studioProviderConsumerLabels[provider]}
                </span>
                <span className="text-muted-foreground">is ready</span>
              </li>
            );
          }
          return (
            <li key={provider}>
              <StudioProviderSetupCard
                provider={provider}
                capability={capability}
                probing={probing}
                compact
                onAction={actions.triggerProviderAction}
              />
            </li>
          );
        })}
      </ul>
      <div className="flex flex-wrap items-center gap-2">
        {startWith !== undefined ? <StartButton provider={startWith} onStart={onStart} /> : null}
        <Button type="button" variant="ghost" size="md" onClick={onBack}>
          Back
        </Button>
      </div>
      {startWith !== undefined && stillSettingUp.length > 0 ? (
        <p className="text-[12px]/4 text-muted-foreground">
          You can finish {joinStudioConsumerLabels(stillSettingUp)} later in Settings › Studio.
        </p>
      ) : null}
      {startWith === undefined ? (
        <p className="text-[12px]/4 text-muted-foreground">
          Studio checks again when you come back to this window.
        </p>
      ) : null}
    </div>
  );
}
