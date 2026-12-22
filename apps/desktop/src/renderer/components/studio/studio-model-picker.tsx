import type {
  RunnerProviderCapability,
  RunTarget,
  StudioProvider,
  StudioReasoningEffort,
} from "@zeke/shared";
import { studioProviders } from "@zeke/shared/studioState";
import { CheckIcon, ChevronDownIcon, PlusIcon, RefreshCwIcon, StarIcon } from "lucide-react";
import { type KeyboardEvent, useContext, useEffect, useRef, useState } from "react";
import { modalDialogIsOpen } from "../../lib/modalDialog.ts";
import { OpenSettingsContext } from "../../lib/openSettings.ts";
import { studioProviderStatusText } from "../../lib/studioOnboarding.ts";
import {
  allStudioModelChoices,
  modelLabelFor,
  modelsForProvider,
  resolveEffortForModel,
  type StudioModelChoice,
  studioModelKey,
  studioProviderConsumerLabels,
  studioProviderLabels,
  studioReasoningChoices,
  upstreamProviderOfModel,
} from "../../lib/studioModels.ts";
import { cn } from "../../lib/utils.ts";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";
import { RadioGroup, RadioGroupItem } from "../ui/radio-group.tsx";
import { SearchInput } from "../ui/search-input.tsx";
import { useShortcut, useShortcutHint } from "../ui/shortcuts.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs.tsx";
import { StudioProviderIcon, StudioProviderStatusDot } from "./studio-provider-icons.tsx";

type PickerTab = "favorites" | StudioProvider;

const pickerTabs: ReadonlyArray<PickerTab> = ["favorites", ...studioProviders];

export const studioModelPickerShortcut = "mod+shift+m";

const railTabClass = cn(
  "h-7 w-full justify-start gap-1.5 rounded-sm border-b-0 px-2 text-[12px]/4 font-medium",
  "hover:bg-muted/70 data-selected:border-b-0 data-selected:bg-muted data-selected:font-medium",
);

const matchesQuery = (choice: StudioModelChoice, query: string): boolean => {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) {
    return true;
  }
  return (
    choice.label.toLowerCase().includes(needle) ||
    choice.model.toLowerCase().includes(needle) ||
    (choice.description?.toLowerCase().includes(needle) ?? false) ||
    studioProviderLabels[choice.provider].toLowerCase().includes(needle)
  );
};

/**
 * Studio composer's split model picker:
 * - A search field on top (auto-focused; `⌘⇧M` / `Ctrl+Shift+M` opens and
 *   closes the picker while Studio is showing) that searches every harness.
 * - A vertical harness rail on the left: Favorites, each harness with its
 *   readiness dot, and "Add AI tool", which opens Settings › Studio's AI
 *   Accounts (outside the app shell: the first harness that still needs setup).
 * - Account actions (Disconnect, Sign out CLI, Connect) live in AI Accounts,
 *   not here, so the picker stays about choosing a model.
 * - The selected rail entry's models on the right, each with a favorite star;
 *   the active one carries a check.
 * - A Reasoning effort bar at the bottom, only when the active model has one.
 * Permissions live in their own composer control, not here.
 */
export function StudioModelPicker({
  target,
  capabilities,
  favorites,
  disabled,
  shortcutEnabled = true,
  onSelectModel,
  onSelectEffort,
  onToggleFavorite,
  onRefreshCapabilities,
}: {
  readonly target: RunTarget;
  readonly capabilities: ReadonlyArray<RunnerProviderCapability>;
  readonly favorites: ReadonlyArray<string>;
  readonly disabled: boolean;
  readonly shortcutEnabled?: boolean;
  readonly onSelectModel: (provider: StudioProvider, model: string) => void;
  readonly onSelectEffort: (effort: StudioReasoningEffort) => void;
  readonly onToggleFavorite: (provider: StudioProvider, model: string) => void;
  readonly onRefreshCapabilities?: ((force?: boolean) => Promise<void>) | undefined;
}) {
  const openSettings = useContext(OpenSettingsContext);
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<PickerTab>(target.provider);
  const [query, setQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [showOverflowByProvider, setShowOverflowByProvider] = useState<
    Partial<Record<StudioProvider, boolean>>
  >({});
  const mountedRef = useRef(true);
  const refreshInFlightRef = useRef(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const shortcutHint = useShortcutHint(studioModelPickerShortcut);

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

  const changeOpen = (nextOpen: boolean) => {
    if (nextOpen) {
      setTab(target.provider);
      setQuery("");
      setShowOverflowByProvider({});
      if (capabilities.length === 0 || hasMissingLiveModels) {
        void runRefresh(false);
      }
    }
    setOpen(nextOpen);
  };

  useShortcut(
    shortcutEnabled && !disabled ? studioModelPickerShortcut : null,
    () => changeOpen(!open),
    { when: () => !modalDialogIsOpen() },
  );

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

  // Includes both static catalog models and capability-discovered CLI models.
  const allModels = allStudioModelChoices(capabilities);
  const favoriteModels = allModels.filter((choice) =>
    favorites.includes(studioModelKey(choice.provider, choice.model)),
  );
  const searching = query.trim().length > 0;
  const searchResults = searching ? allModels.filter((choice) => matchesQuery(choice, query)) : [];

  const firstProviderNeedingSetup = studioProviders.find(
    (provider) => capabilities.find((cap) => cap.provider === provider)?.status !== "ready",
  );

  const openAiAccounts =
    openSettings === null
      ? null
      : () => {
          setOpen(false);
          openSettings("studio");
        };

  const addAiTool = () => {
    setQuery("");
    if (openAiAccounts !== null) {
      openAiAccounts();
      return;
    }
    if (firstProviderNeedingSetup !== undefined) {
      setTab(firstProviderNeedingSetup);
      return;
    }
    void runRefresh(true);
  };

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter" || event.nativeEvent.isComposing) {
      return;
    }
    const first = searchResults[0];
    if (first !== undefined) {
      event.preventDefault();
      onSelectModel(first.provider, first.model);
    }
  };

  const renderModelRows = (models: ReadonlyArray<StudioModelChoice>, showProviderIcon: boolean) => (
    <ul className="flex flex-col gap-0.5">
      {models.map((choice) => {
        const active = target.provider === choice.provider && target.model === choice.model;
        const isFav = favorites.includes(studioModelKey(choice.provider, choice.model));
        return (
          <li
            key={studioModelKey(choice.provider, choice.model)}
            className={cn(
              "group/row flex items-center gap-0.5 rounded-sm",
              active ? "bg-muted" : "hover:bg-muted/60",
            )}
          >
            <button
              type="button"
              aria-pressed={active}
              title={choice.description ?? undefined}
              onClick={() => onSelectModel(choice.provider, choice.model)}
              className={cn(
                "flex min-w-0 flex-1 items-center gap-1.5 rounded-sm px-2 py-1.5 text-left text-[13px]/4",
                "focus-visible:outline-2 focus-visible:outline-ring",
                active ? "font-medium text-foreground" : "text-foreground/90",
              )}
            >
              {showProviderIcon ? (
                <StudioProviderIcon
                  provider={choice.provider}
                  className="size-3 text-muted-foreground"
                />
              ) : null}
              <span className="min-w-0 flex-1 truncate">{choice.label}</span>
              {(() => {
                const upstream = upstreamProviderOfModel(choice.provider, choice.model);
                return upstream !== null ? (
                  <span className="shrink-0 font-mono text-[10.5px]/4 text-muted-foreground">
                    {upstream}
                  </span>
                ) : null;
              })()}
              {active ? <CheckIcon aria-hidden="true" className="size-3.5 shrink-0" /> : null}
            </button>
            <button
              type="button"
              aria-label={isFav ? `Unfavorite ${choice.label}` : `Favorite ${choice.label}`}
              aria-pressed={isFav}
              onClick={() => onToggleFavorite(choice.provider, choice.model)}
              className={cn(
                "flex size-7 shrink-0 items-center justify-center rounded-sm transition-opacity",
                "focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-ring",
                isFav
                  ? "text-clay"
                  : "text-muted-foreground opacity-0 group-hover/row:opacity-100 hover:text-foreground",
              )}
            >
              <StarIcon aria-hidden="true" className={cn("size-3.5", isFav && "fill-current")} />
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
          className="flex items-center justify-between rounded-sm px-2 py-1 text-left text-[11px]/4 font-medium text-muted-foreground hover:bg-muted/60 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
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

  const renderPanel = (value: PickerTab) => {
    if (searching) {
      return renderModelList(searchResults, `No models match “${query.trim()}”.`);
    }
    if (value === "favorites") {
      return renderModelList(favoriteModels, "Star a model to pin it in Favorites.");
    }
    const cap = capabilities.find((c) => c.provider === value);
    return (
      <>
        {renderModelList(modelsForProvider(value, capabilities), "No models listed.", value)}
        {cap !== undefined && cap.status !== "ready" ? (
          <div className="mt-1.5 flex flex-wrap items-center justify-between gap-1.5 border-t border-border px-1.5 pt-2 text-[11px]/4 text-muted-foreground">
            <span>
              {studioProviderConsumerLabels[value]}: {studioProviderStatusText(cap)}
            </span>
            {openAiAccounts !== null ? (
              <button
                type="button"
                onClick={openAiAccounts}
                className="inline-flex items-center rounded-sm px-1.5 py-0.5 text-[11px]/4 font-medium text-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
              >
                Set up in AI Accounts
              </button>
            ) : null}
          </div>
        ) : null}
      </>
    );
  };

  return (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            disabled={disabled}
            aria-keyshortcuts={shortcutHint.ariaKeyshortcuts}
            className={cn(
              "inline-flex h-7 max-w-full min-w-0 items-center gap-1.5 rounded-md border border-border bg-background px-2.5 text-[12px]/4 font-medium text-foreground transition-colors",
              "hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
              "disabled:pointer-events-none disabled:opacity-50",
            )}
          />
        }
      >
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
        <ChevronDownIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      </PopoverTrigger>

      <PopoverContent
        align="start"
        side="top"
        aria-label="Choose model"
        initialFocus={() => searchRef.current}
        className="flex w-[min(400px,calc(100vw-2rem))] flex-col overflow-hidden p-0"
      >
        <div className="flex items-center gap-1.5 border-b border-border p-2">
          <SearchInput
            ref={searchRef}
            label="Search models…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onClear={() => setQuery("")}
            onKeyDown={handleSearchKeyDown}
            className="min-w-0 flex-1"
          />
          <kbd
            aria-hidden="true"
            className="shrink-0 rounded-sm border border-border bg-muted px-1.5 py-0.5 font-sans text-[10px]/3 text-muted-foreground"
          >
            {shortcutHint.text}
          </kbd>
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
              className="inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring aria-disabled:pointer-events-none aria-disabled:opacity-50"
            >
              <RefreshCwIcon
                aria-hidden="true"
                className={cn("size-3.5", refreshing && "animate-spin")}
              />
            </button>
          ) : null}
        </div>

        <Tabs<PickerTab>
          value={tab}
          orientation="vertical"
          onValueChange={(next) => {
            if (next !== null) {
              setTab(next);
              setQuery("");
            }
          }}
          className="flex min-h-0 flex-row gap-0"
        >
          <div className="flex w-[132px] shrink-0 flex-col border-r border-border bg-muted/30">
            <TabsList
              aria-label="Model sources"
              className="flex flex-1 flex-col items-stretch gap-0.5 p-1.5"
            >
              {pickerTabs.map((value) =>
                value === "favorites" ? (
                  <div key={value} className="flex flex-col gap-0.5">
                    <TabsTrigger value={value} className={railTabClass}>
                      <StarIcon aria-hidden="true" className="size-3 fill-current text-clay" />
                      Favorites
                    </TabsTrigger>
                    <span aria-hidden="true" className="mx-1 my-1 h-px bg-border" />
                  </div>
                ) : (
                  <TabsTrigger key={value} value={value} className={railTabClass}>
                    <StudioProviderIcon provider={value} className="size-3" />
                    <span className="min-w-0 flex-1 truncate text-left">
                      {studioProviderLabels[value]}
                    </span>
                    <StudioProviderStatusDot
                      provider={value}
                      status={capabilities.find((c) => c.provider === value)?.status}
                    />
                  </TabsTrigger>
                ),
              )}
            </TabsList>
            <button
              type="button"
              onClick={addAiTool}
              className="m-1.5 mt-0 inline-flex h-7 items-center gap-1.5 rounded-sm px-2 text-[12px]/4 font-medium text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            >
              <PlusIcon aria-hidden="true" className="size-3" />
              Add AI tool
            </button>
          </div>

          <div className="flex min-w-0 flex-1 flex-col">
            {pickerTabs.map((value) => (
              <TabsContent
                key={value}
                value={value}
                className="max-h-64 min-h-40 overflow-y-auto rounded-none p-1.5"
              >
                {renderPanel(value)}
              </TabsContent>
            ))}

            {supportsEffort ? (
              <div className="mt-auto flex flex-col gap-1.5 border-t border-border px-2.5 py-2">
                <span className="text-[10px]/3 font-medium tracking-[0.06em] text-muted-foreground uppercase">
                  Reasoning effort
                </span>
                <RadioGroup
                  aria-label="Reasoning effort"
                  value={currentEffort}
                  onValueChange={(value) => {
                    const matched = availableEffortChoices.find((c) => c.value === value);
                    if (matched !== undefined) {
                      onSelectEffort(matched.value);
                    }
                  }}
                  className="grid auto-cols-fr grid-flow-col gap-0.5 rounded-md bg-muted p-0.5"
                >
                  {availableEffortChoices.map((choice) => {
                    const checked = currentEffort === choice.value;
                    return (
                      <label
                        key={choice.value}
                        className={cn(
                          "flex cursor-pointer items-center justify-center rounded-[5px] px-1.5 py-1 text-[12px]/4 font-medium transition-colors",
                          "has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-1 has-[:focus-visible]:outline-ring",
                          checked
                            ? "bg-background text-foreground shadow-xs"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        <RadioGroupItem value={choice.value} className="sr-only" />
                        {choice.label}
                      </label>
                    );
                  })}
                </RadioGroup>
              </div>
            ) : null}
          </div>
        </Tabs>
      </PopoverContent>
    </Popover>
  );
}
