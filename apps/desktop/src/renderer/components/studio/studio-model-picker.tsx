import type {
  RunnerProviderCapability,
  RunTarget,
  StudioPermissionMode,
  StudioProvider,
  StudioReasoningEffort,
} from "@zeke/shared";
import { studioProviders } from "@zeke/shared/studioState";
import {
  AlertTriangleIcon,
  CheckIcon,
  ChevronDownIcon,
  RefreshCwIcon,
  StarIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  modelLabelFor,
  modelsForProvider,
  resolveEffortForModel,
  type StudioModelChoice,
  studioModelKey,
  studioPermissionChoices,
  studioProviderLabels,
  studioReasoningChoices,
} from "../../lib/studioModels.ts";
import { cn } from "../../lib/utils.ts";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../ui/alert-dialog.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";
import { RadioGroup, RadioGroupItem } from "../ui/radio-group.tsx";
import { Separator } from "../ui/separator.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs.tsx";
import { StudioProviderIcon, StudioProviderStatusDot } from "./studio-provider-icons.tsx";
import {
  type StudioProviderActionHandler,
  StudioProviderConnectionBar,
} from "./studio-provider-setup.tsx";

type PickerTab = "favorites" | StudioProvider;

/**
 * Unified Model + Harness/Account + Favorites + Supported Reasoning Effort +
 * Access Level picker for the Studio composer:
 * - Tabs: Favorites | Claude Code | Codex | Antigravity (ui-sdk `Tabs`) with
 *   subtle provider icons and live connection controls (Disconnect vs Sign out).
 * - Reasoning effort renders ONLY when supported by the active model and sticks
 *   per `(provider, model)` (`ui-sdk` `RadioGroup`).
 * - Access level anchored at the bottom (`ui-sdk` `RadioGroup`); choosing
 *   `Full access` requires explicit `AlertDialog` confirmation before applying
 *   and keeps a persistent subtle warning icon visible on the trigger.
 * - Zero billing or folder controls.
 */
export function StudioModelPicker({
  target,
  capabilities,
  favorites,
  disabled,
  onSelectModel,
  onSelectEffort,
  onSelectPermissionMode,
  onToggleFavorite,
  onRefreshCapabilities,
  onProviderAction,
}: {
  readonly target: RunTarget;
  readonly capabilities: ReadonlyArray<RunnerProviderCapability>;
  readonly favorites: ReadonlyArray<string>;
  readonly disabled: boolean;
  readonly onSelectModel: (provider: StudioProvider, model: string) => void;
  readonly onSelectEffort: (effort: StudioReasoningEffort) => void;
  readonly onSelectPermissionMode: (mode: StudioPermissionMode) => void;
  readonly onToggleFavorite: (provider: StudioProvider, model: string) => void;
  readonly onRefreshCapabilities?: ((force?: boolean) => Promise<void>) | undefined;
  readonly onProviderAction?: StudioProviderActionHandler | undefined;
}) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<PickerTab>(target.provider);
  const [refreshing, setRefreshing] = useState(false);
  const [confirmingFullAccess, setConfirmingFullAccess] = useState(false);
  const mountedRef = useRef(true);
  const refreshInFlightRef = useRef(false);
  const [showOverflowByProvider, setShowOverflowByProvider] = useState<
    Partial<Record<StudioProvider, boolean>>
  >({});

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const hasMissingLiveModels = capabilities.some(
    (cap) =>
      cap.status === "ready" && (cap.modelInfos === undefined || cap.modelInfos.length === 0),
  );

  const runRefresh = async (force: boolean) => {
    if (onRefreshCapabilities === undefined || refreshInFlightRef.current) {
      return;
    }
    refreshInFlightRef.current = true;
    setRefreshing(true);
    try {
      await onRefreshCapabilities(force);
    } catch {
      // Keep existing model catalog if refresh rejects.
    } finally {
      refreshInFlightRef.current = false;
      if (mountedRef.current) {
        setRefreshing(false);
      }
    }
  };

  const isFullAccess = target.options.permissionMode === "full_access";
  const currentModelChoices = modelsForProvider(target.provider, capabilities);
  const currentModelMeta = currentModelChoices.find((m) => m.model === target.model);
  const supportsEffort = currentModelMeta?.supportsEffort === true;
  const availableEffortChoices =
    currentModelMeta !== undefined && currentModelMeta.supportedEfforts.length > 0
      ? studioReasoningChoices.filter((c) => currentModelMeta.supportedEfforts.includes(c.value))
      : studioReasoningChoices;
  const currentEffort =
    resolveEffortForModel(currentModelMeta, target.options.reasoningEffort) ??
    target.options.reasoningEffort ??
    "medium";
  const currentPermissionLabel =
    studioPermissionChoices.find((choice) => choice.value === target.options.permissionMode)
      ?.label ?? "Supervised";

  const pickModel = (provider: StudioProvider, model: string) => {
    onSelectModel(provider, model);
  };

  const pickEffort = (effort: StudioReasoningEffort) => {
    onSelectEffort(effort);
  };

  const applyPermission = (permissionMode: StudioPermissionMode) => {
    onSelectPermissionMode(permissionMode);
  };

  const requestPermissionChange = (permissionMode: StudioPermissionMode) => {
    if (permissionMode === "full_access" && target.options.permissionMode !== "full_access") {
      setOpen(false);
      setConfirmingFullAccess(true);
      return;
    }
    applyPermission(permissionMode);
  };

  // Include both static catalog models and capability-discovered CLI models in Favorites.
  const allAvailableModels = studioProviders.flatMap((provider) =>
    modelsForProvider(provider, capabilities),
  );
  const favoriteModels = allAvailableModels.filter((choice) =>
    favorites.includes(studioModelKey(choice.provider, choice.model)),
  );

  const renderModelRows = (models: ReadonlyArray<StudioModelChoice>, showProviderIcon: boolean) => (
    <ul className="flex flex-col gap-0.5">
      {models.map((choice) => {
        const active = target.provider === choice.provider && target.model === choice.model;
        const isFav = favorites.includes(studioModelKey(choice.provider, choice.model));
        return (
          <li
            key={studioModelKey(choice.provider, choice.model)}
            className="flex items-center gap-1"
          >
            <button
              type="button"
              aria-pressed={active}
              title={choice.description ?? undefined}
              onClick={() => pickModel(choice.provider, choice.model)}
              className={cn(
                "flex min-w-0 flex-1 items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-left text-[13px]/4",
                "focus-visible:outline-2 focus-visible:outline-ring",
                active ? "bg-accent font-medium text-foreground" : "hover:bg-accent/60",
              )}
            >
              <span className="flex min-w-0 flex-1 items-center gap-1.5">
                {showProviderIcon ? (
                  <StudioProviderIcon
                    provider={choice.provider}
                    className="size-3 text-muted-foreground"
                  />
                ) : null}
                <span className="min-w-0 flex-1 truncate">{choice.label}</span>
              </span>
              {active ? <CheckIcon aria-hidden="true" className="size-3.5 shrink-0" /> : null}
            </button>
            <button
              type="button"
              aria-label={isFav ? `Unfavorite ${choice.label}` : `Favorite ${choice.label}`}
              onClick={() => onToggleFavorite(choice.provider, choice.model)}
              className="flex size-7 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            >
              <StarIcon
                aria-hidden="true"
                className={cn("size-3.5", isFav && "fill-current text-foreground")}
              />
            </button>
          </li>
        );
      })}
    </ul>
  );

  const renderModelList = (
    models: ReadonlyArray<StudioModelChoice>,
    emptyText: string,
    provider?: StudioProvider,
  ) => {
    if (models.length === 0) {
      return (
        <p className="px-2 py-4 text-center text-[12px]/4 text-muted-foreground">{emptyText}</p>
      );
    }
    if (provider === undefined) {
      return renderModelRows(models, true);
    }
    const primary = models.filter((m) => !m.overflow);
    const overflow = models.filter((m) => m.overflow);
    if (primary.length === 0 || overflow.length === 0) {
      return renderModelRows(models, false);
    }
    const activeIsOverflow = overflow.some(
      (m) => target.provider === m.provider && target.model === m.model,
    );
    const expanded = showOverflowByProvider[provider] ?? activeIsOverflow;
    return (
      <div className="flex flex-col gap-1">
        {renderModelRows(primary, false)}
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setShowOverflowByProvider((prev) => ({ ...prev, [provider]: !expanded }))}
          className="flex items-center justify-between rounded-sm px-2 py-1 text-left text-[11px]/4 font-medium text-muted-foreground hover:bg-accent/50 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        >
          <span>{expanded ? "Hide older models" : `Older models (${overflow.length})`}</span>
          <ChevronDownIcon
            aria-hidden="true"
            className={cn("size-3 transition-transform", expanded && "rotate-180")}
          />
        </button>
        {expanded ? renderModelRows(overflow, false) : null}
      </div>
    );
  };

  return (
    <>
      <Popover
        open={open}
        onOpenChange={(nextOpen) => {
          if (nextOpen) {
            setTab(target.provider);
            setShowOverflowByProvider({});
            if (capabilities.length === 0 || hasMissingLiveModels) {
              void runRefresh(false);
            }
          }
          setOpen(nextOpen);
        }}
      >
        <PopoverTrigger
          render={
            <button
              type="button"
              disabled={disabled}
              data-full-access={isFullAccess ? "true" : "false"}
              data-permission-mode={target.options.permissionMode}
              className={cn(
                "inline-flex h-7 max-w-full min-w-0 items-center gap-1.5 rounded-md border border-border bg-background px-2.5 text-[12px]/4 font-medium text-foreground transition-colors",
                "hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                "disabled:pointer-events-none disabled:opacity-50",
              )}
            />
          }
        >
          {isFullAccess ? (
            <>
              <AlertTriangleIcon
                aria-hidden="true"
                className="size-3.5 shrink-0 text-clay"
                data-testid="full-access-warning"
              />
              <span className="sr-only">Full access active, </span>
            </>
          ) : null}
          <StudioProviderIcon
            provider={target.provider}
            className="size-3 shrink-0 text-muted-foreground"
          />
          <span className="max-w-[160px] truncate">
            {modelLabelFor(target.provider, target.model, capabilities)}
          </span>
          {supportsEffort ? (
            <span className="shrink-0 text-muted-foreground capitalize">{currentEffort}</span>
          ) : null}
          <span className="hidden shrink-0 text-muted-foreground sm:inline">
            · {currentPermissionLabel}
          </span>
          <ChevronDownIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        </PopoverTrigger>

        <PopoverContent
          align="start"
          side="top"
          aria-label="Choose model, reasoning, and access"
          className="w-[min(392px,calc(100vw-2rem))] p-0"
        >
          <div className="flex flex-col">
            <Tabs<PickerTab>
              value={tab}
              onValueChange={(next) => {
                if (next !== null) {
                  setTab(next);
                }
              }}
              className="gap-0"
            >
              <div className="flex items-center justify-between gap-1 border-b border-border px-2 pt-2 pb-1.5">
                <TabsList
                  aria-label="Model sources"
                  className="min-w-0 flex-1 gap-1 overflow-x-auto border-b-0 p-0"
                >
                  <TabsTrigger
                    value="favorites"
                    className="h-auto rounded-sm border-b-0 px-2 py-1 text-[12px]/4 data-selected:bg-accent"
                  >
                    Favorites
                  </TabsTrigger>
                  {studioProviders.map((provider) => {
                    const cap = capabilities.find((c) => c.provider === provider);
                    return (
                      <TabsTrigger
                        key={provider}
                        value={provider}
                        className="h-auto rounded-sm border-b-0 px-2 py-1 text-[12px]/4 data-selected:bg-accent"
                      >
                        <StudioProviderIcon provider={provider} className="size-3" />
                        {studioProviderLabels[provider]}
                        <StudioProviderStatusDot status={cap?.status} />
                      </TabsTrigger>
                    );
                  })}
                </TabsList>
                {onRefreshCapabilities !== undefined ? (
                  <button
                    type="button"
                    aria-label="Refresh available models"
                    title="Refresh available models"
                    aria-disabled={refreshing || undefined}
                    aria-busy={refreshing || undefined}
                    onClick={() => {
                      if (!refreshing) {
                        void runRefresh(true);
                      }
                    }}
                    className="inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring aria-disabled:pointer-events-none aria-disabled:opacity-50"
                  >
                    <RefreshCwIcon
                      aria-hidden="true"
                      className={cn("size-3.5", refreshing && "animate-spin")}
                    />
                  </button>
                ) : null}
              </div>

              <TabsContent value="favorites" className="max-h-48 overflow-y-auto p-1.5">
                {renderModelList(favoriteModels, "Star a model to pin it in Favorites.")}
              </TabsContent>
              {studioProviders.map((provider) => {
                const cap = capabilities.find((c) => c.provider === provider);
                return (
                  <TabsContent
                    key={provider}
                    value={provider}
                    className="max-h-60 overflow-y-auto p-1.5"
                  >
                    {renderModelList(
                      modelsForProvider(provider, capabilities),
                      "No models listed.",
                      provider,
                    )}
                    {onProviderAction !== undefined ? (
                      <StudioProviderConnectionBar
                        provider={provider}
                        capability={cap}
                        onAction={onProviderAction}
                      />
                    ) : null}
                  </TabsContent>
                );
              })}
            </Tabs>

            {supportsEffort ? (
              <>
                <Separator />
                <div className="flex flex-col gap-1.5 px-3 py-2.5">
                  <span className="text-[11px]/3 font-medium tracking-[0.04em] text-muted-foreground uppercase">
                    Reasoning effort
                  </span>
                  <RadioGroup
                    aria-label="Reasoning effort"
                    value={currentEffort}
                    onValueChange={(value) => {
                      const matched = availableEffortChoices.find((c) => c.value === value);
                      if (matched !== undefined) {
                        pickEffort(matched.value);
                      }
                    }}
                    className={cn(
                      "gap-1",
                      availableEffortChoices.length === 1
                        ? "grid-cols-1"
                        : availableEffortChoices.length === 2
                          ? "grid-cols-2"
                          : availableEffortChoices.length === 3
                            ? "grid-cols-3"
                            : "grid-cols-4",
                    )}
                  >
                    {availableEffortChoices.map((choice) => {
                      const checked = currentEffort === choice.value;
                      return (
                        <label
                          key={choice.value}
                          className={cn(
                            "flex cursor-pointer items-center justify-center gap-1 rounded-sm border px-2 py-1 text-[12px]/4 font-medium transition-colors",
                            "has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-1 has-[:focus-visible]:outline-ring",
                            checked
                              ? "border-foreground/30 bg-accent text-foreground"
                              : "border-border text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                          )}
                        >
                          <RadioGroupItem value={choice.value} className="sr-only" />
                          {choice.label}
                        </label>
                      );
                    })}
                  </RadioGroup>
                </div>
              </>
            ) : null}

            <Separator />

            <div className="flex flex-col gap-1.5 px-3 py-2.5">
              <span className="text-[11px]/3 font-medium tracking-[0.04em] text-muted-foreground uppercase">
                Access
              </span>
              <RadioGroup
                aria-label="Access"
                value={target.options.permissionMode}
                onValueChange={(value) => {
                  const matched = studioPermissionChoices.find((c) => c.value === value);
                  if (matched !== undefined) {
                    requestPermissionChange(matched.value);
                  }
                }}
                className="gap-1"
              >
                {studioPermissionChoices.map((choice) => {
                  const checked = target.options.permissionMode === choice.value;
                  return (
                    <label
                      key={choice.value}
                      className={cn(
                        "flex cursor-pointer items-start gap-2 rounded-sm border px-2.5 py-1.5 text-left transition-colors",
                        checked
                          ? "border-foreground/30 bg-accent text-foreground"
                          : "border-transparent hover:bg-accent/50",
                      )}
                    >
                      <RadioGroupItem value={choice.value} className="mt-0.5" />
                      <span className="flex flex-col gap-0.5">
                        <span className="flex items-center gap-1.5 text-[12px]/4 font-medium">
                          {choice.value === "full_access" ? (
                            <AlertTriangleIcon aria-hidden="true" className="size-3.5 text-clay" />
                          ) : null}
                          {choice.label}
                        </span>
                        <span className="text-[11px]/4 text-muted-foreground">
                          {choice.summary}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </RadioGroup>
            </div>
          </div>
        </PopoverContent>
      </Popover>

      <AlertDialog
        open={confirmingFullAccess}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setConfirmingFullAccess(false);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Enable Full access?</AlertDialogTitle>
            <AlertDialogDescription>
              In Full access mode, this conversation can edit files inside its working folder and
              run commands without asking first. Protected Studio folders remain locked. You can
              switch back to Supervised at any time.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              action={() => {
                applyPermission("full_access");
                setConfirmingFullAccess(false);
              }}
            >
              Enable Full access
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
