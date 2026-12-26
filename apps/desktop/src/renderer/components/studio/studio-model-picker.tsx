import type {
  RunnerProviderCapability,
  RunTarget,
  StudioProvider,
  StudioReasoningEffort,
} from "@zeke/shared";
import {
  formatStudioModelOptionValueLabel,
  type StudioModelOptionDescriptor,
  studioProviders,
  studioReasoningEffortFromOptionValue,
} from "@zeke/shared/studioState";
import { CheckIcon, ChevronDownIcon, PlusIcon, RefreshCwIcon, StarIcon } from "lucide-react";
import {
  Fragment,
  type KeyboardEvent,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { modalDialogIsOpen } from "../../lib/modalDialog.ts";
import { OpenSettingsContext } from "../../lib/openSettings.ts";
import {
  allStudioModelChoices,
  classifyModelChoiceOptions,
  type LastModelByProvider,
  modelLabelFor,
  modelsForProvider,
  resolveEffectiveModelOptions,
  type StickyModelOptionsMap,
  type StudioModelChoice,
  studioModelKey,
  studioProviderConsumerLabels,
  studioProviderLabels,
  upstreamProviderOfModel,
} from "../../lib/studioModels.ts";
import { studioProviderStatusText } from "../../lib/studioOnboarding.ts";
import { cn } from "../../lib/utils.ts";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";
import { SearchInput } from "../ui/search-input.tsx";
import { useShortcut, useShortcutHint } from "../ui/shortcuts.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip.tsx";
import { studioQuietTriggerClass } from "./studio-chat-layout.ts";
import { StudioProviderIcon, StudioProviderStatusDot } from "./studio-provider-icons.tsx";

type PickerTab = "favorites" | StudioProvider;

const pickerTabs: ReadonlyArray<PickerTab> = ["favorites", ...studioProviders];

export const studioModelPickerShortcut = "mod+shift+m";

const railButtonClass = cn(
  "relative flex size-8 shrink-0 items-center justify-center rounded-md border-b-0 p-0 text-muted-foreground transition-colors",
  "hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring",
  "data-selected:border-b-0 data-selected:bg-sidebar-accent data-selected:text-foreground",
  "data-selected:before:absolute data-selected:before:inset-y-1.5 data-selected:before:-left-1.5 data-selected:before:w-[3px] data-selected:before:rounded-r-full data-selected:before:bg-foreground",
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

const isFastModeValueId = (valueId: string | undefined): boolean => {
  if (valueId === undefined) {
    return false;
  }
  const lower = valueId.trim().toLowerCase();
  return lower === "fast" || lower === "priority";
};

const optionValueLabelFor = (
  descriptor: StudioModelOptionDescriptor,
  valueId: string | undefined,
): string | null => {
  if (valueId === undefined) {
    return null;
  }
  const matched = descriptor.values.find((entry) => entry.id === valueId);
  return matched?.label ?? formatStudioModelOptionValueLabel(valueId);
};

/**
 * Studio composer's 3-column model picker:
 * - Left icon rail (~44px): Favorites star tab at top, all 5 local harnesses
 *   with tooltips and a dot on any that needs attention, refresh and Add AI tool (`+`) at bottom.
 * - Middle column (~270px): Auto-focused cross-provider search (`⌘⇧M`),
 *   scrollable model list (`14px`) with favorite stars, `⌘1`–`⌘5` shortcut hints
 *   on the first 5 Favorites, and quiet overflow disclosure. Clicking a model
 *   selects it and keeps the picker open so options can be adjusted in one
 *   gesture; closing happens on click-outside, `Esc`, or `Enter`.
 * - Right column (~200px): named after the model whose options it shows, with
 *   every native advertised value and, when the model declares it, the
 *   `Standard | Fast` toggle. While browsing another provider it shows that
 *   provider's model without selecting it; picking an option there does.
 * The popover keeps one size whatever it shows; only the lists scroll.
 * Permissions live exclusively on the composer bar, never here.
 */
export function StudioModelPicker({
  target,
  capabilities,
  favorites,
  disabled,
  shortcutEnabled = true,
  stickyOptions,
  stickyEfforts,
  lastModels = {},
  onSelectModel,
  onSelectOption,
  onSelectEffort,
  onToggleFavorite,
  onRefreshCapabilities,
}: {
  readonly target: RunTarget;
  readonly capabilities: ReadonlyArray<RunnerProviderCapability>;
  readonly favorites: ReadonlyArray<string>;
  readonly disabled: boolean;
  readonly shortcutEnabled?: boolean;
  readonly stickyOptions?: StickyModelOptionsMap | undefined;
  readonly stickyEfforts?: Readonly<Record<string, StudioReasoningEffort>> | undefined;
  readonly lastModels?: LastModelByProvider | undefined;
  readonly onSelectModel: (provider: StudioProvider, model: string) => void;
  readonly onSelectOption?: ((optionId: string, valueId: string) => void) | undefined;
  readonly onSelectEffort?: ((effort: StudioReasoningEffort) => void) | undefined;
  readonly onToggleFavorite: (provider: StudioProvider, model: string) => void;
  readonly onRefreshCapabilities?: ((force?: boolean) => Promise<void>) | undefined;
}) {
  const openSettings = useContext(OpenSettingsContext);
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<PickerTab>(() =>
    favorites.length > 0 ? "favorites" : target.provider,
  );
  const [query, setQueryText] = useState("");
  // A result clicked during the current search; until then the first result is shown.
  const [searchPickKey, setSearchPickKey] = useState<string | null>(null);
  const setQuery = (next: string) => {
    setQueryText(next);
    setSearchPickKey(null);
  };
  const [refreshing, setRefreshing] = useState(false);
  const [showOverflowByProvider, setShowOverflowByProvider] = useState<
    Partial<Record<StudioProvider, boolean>>
  >({});
  const mountedRef = useRef(true);
  const refreshInFlightRef = useRef(false);
  const optionsHeadingId = useId();
  const searchRef = useRef<HTMLInputElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const shortcutHint = useShortcutHint(studioModelPickerShortcut);
  const favHint1 = useShortcutHint("mod+1");
  const favHint2 = useShortcutHint("mod+2");
  const favHint3 = useShortcutHint("mod+3");
  const favHint4 = useShortcutHint("mod+4");
  const favHint5 = useShortcutHint("mod+5");
  const favHints = [favHint1, favHint2, favHint3, favHint4, favHint5] as const;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  if (disabled && open) {
    setOpen(false);
  }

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

  // Includes both static catalog models and capability-discovered CLI models.
  const allModels = useMemo(() => allStudioModelChoices(capabilities), [capabilities]);
  const favoriteModels = useMemo(() => {
    const byKey = new Map(
      allModels.map((choice) => [studioModelKey(choice.provider, choice.model), choice] as const),
    );
    const list: Array<StudioModelChoice> = [];
    for (const key of favorites) {
      const matched = byKey.get(key);
      if (matched !== undefined) {
        list.push(matched);
      }
    }
    return list;
  }, [allModels, favorites]);

  const changeOpen = (nextOpen: boolean) => {
    if (nextOpen) {
      if (disabled) {
        return;
      }
      setTab(favoriteModels.length > 0 ? "favorites" : target.provider);
      setQuery("");
      setShowOverflowByProvider({});
      if (capabilities.length === 0 || hasMissingLiveModels) {
        void runRefresh(false);
      }
    }
    setOpen(nextOpen);
  };

  const shortcutsActive = shortcutEnabled && !disabled;
  const canRunShortcut = () =>
    !modalDialogIsOpen() && triggerRef.current?.closest("[inert]") === null;

  useShortcut(shortcutsActive ? studioModelPickerShortcut : null, () => changeOpen(!open), {
    when: canRunShortcut,
  });

  const selectFavoriteSlot = (index: number) => {
    if (disabled) {
      return;
    }
    const favorite = favoriteModels[index];
    if (favorite !== undefined) {
      onSelectModel(favorite.provider, favorite.model);
    }
  };

  useShortcut(
    shortcutsActive && favoriteModels[0] !== undefined ? "mod+1" : null,
    () => selectFavoriteSlot(0),
    { when: canRunShortcut },
  );
  useShortcut(
    shortcutsActive && favoriteModels[1] !== undefined ? "mod+2" : null,
    () => selectFavoriteSlot(1),
    { when: canRunShortcut },
  );
  useShortcut(
    shortcutsActive && favoriteModels[2] !== undefined ? "mod+3" : null,
    () => selectFavoriteSlot(2),
    { when: canRunShortcut },
  );
  useShortcut(
    shortcutsActive && favoriteModels[3] !== undefined ? "mod+4" : null,
    () => selectFavoriteSlot(3),
    { when: canRunShortcut },
  );
  useShortcut(
    shortcutsActive && favoriteModels[4] !== undefined ? "mod+5" : null,
    () => selectFavoriteSlot(4),
    { when: canRunShortcut },
  );

  const currentModelChoices = modelsForProvider(target.provider, capabilities);
  const currentModelMeta = currentModelChoices.find((m) => m.model === target.model);
  const currentModelLabel = modelLabelFor(target.provider, target.model, capabilities);
  const classified = classifyModelChoiceOptions(currentModelMeta);
  const resolvedOptions = resolveEffectiveModelOptions({
    choice: currentModelMeta,
    explicitExtra: target.options.extra,
    explicitReasoningEffort: target.options.reasoningEffort,
  });

  const activeThinkingValue =
    classified.thinking !== null ? resolvedOptions.extra?.[classified.thinking.id] : undefined;
  const activeThinkingLabel =
    classified.thinking !== null
      ? optionValueLabelFor(classified.thinking, activeThinkingValue)
      : null;

  const fastModeOption =
    classified.fastMode !== null && classified.fastMode.values.length >= 2
      ? classified.fastMode
      : null;
  const activeFastModeValue =
    fastModeOption !== null ? resolvedOptions.extra?.[fastModeOption.id] : undefined;
  const fastModeActive = fastModeOption !== null && isFastModeValueId(activeFastModeValue);

  const searching = query.trim().length > 0;
  const searchResults = searching ? allModels.filter((choice) => matchesQuery(choice, query)) : [];

  /**
   * The model whose options the right column shows. It always belongs to the
   * list beside it: browsing another provider shows the model last used there,
   * and a search shows the result Enter would pick. Favorites span providers,
   * so they keep the current model.
   */
  const shownModel = ((): { readonly provider: StudioProvider; readonly model: string } | null => {
    if (searching) {
      return (
        searchResults.find((c) => studioModelKey(c.provider, c.model) === searchPickKey) ??
        searchResults[0] ??
        null
      );
    }
    if (tab === "favorites" || tab === target.provider) {
      return target;
    }
    const choices = modelsForProvider(tab, capabilities);
    return (
      choices.find((c) => c.model === lastModels[tab]) ??
      choices.find((c) => !c.overflow) ??
      choices[0] ??
      null
    );
  })();
  const shownKey =
    shownModel !== null ? studioModelKey(shownModel.provider, shownModel.model) : null;
  const shownIsCurrent = shownKey === studioModelKey(target.provider, target.model);
  const shownChoice =
    shownModel === null
      ? undefined
      : modelsForProvider(shownModel.provider, capabilities).find(
          (c) => c.model === shownModel.model,
        );
  const shownClassified = shownIsCurrent ? classified : classifyModelChoiceOptions(shownChoice);
  const shownExtra = shownIsCurrent
    ? resolvedOptions.extra
    : resolveEffectiveModelOptions({ choice: shownChoice, stickyOptions, stickyEfforts }).extra;
  const shownFastMode =
    shownClassified.fastMode !== null && shownClassified.fastMode.values.length >= 2
      ? shownClassified.fastMode
      : null;
  const shownHasOptions =
    shownClassified.thinking !== null ||
    shownClassified.secondary.length > 0 ||
    shownFastMode !== null;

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

  const selectModel = (provider: StudioProvider, model: string) => {
    if (disabled) {
      return;
    }
    if (searching) {
      setSearchPickKey(studioModelKey(provider, model));
    }
    if (shownChoice?.overflow === true && shownChoice.provider === provider) {
      // The overflow was open to show this model; picking another must not fold it away.
      setShowOverflowByProvider((prev) => ({ ...prev, [provider]: prev[provider] ?? true }));
    }
    onSelectModel(provider, model);
  };

  /** Sets an option of the shown model, switching to that model first when it is not the current one. */
  const selectOption = (optionId: string, valueId: string) => {
    if (disabled || shownModel === null) {
      return;
    }
    if (!shownIsCurrent) {
      selectModel(shownModel.provider, shownModel.model);
    }
    if (onSelectOption !== undefined) {
      onSelectOption(optionId, valueId);
      return;
    }
    if (shownClassified.thinking?.id === optionId && onSelectEffort !== undefined) {
      const projected = studioReasoningEffortFromOptionValue(valueId);
      if (projected !== undefined) {
        onSelectEffort(projected);
      }
    }
  };

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter" || event.nativeEvent.isComposing) {
      return;
    }
    event.preventDefault();
    if (searching && shownModel !== null) {
      selectModel(shownModel.provider, shownModel.model);
    }
    setOpen(false);
  };

  const renderModelRows = (
    models: ReadonlyArray<StudioModelChoice>,
    options: { readonly showProviderIcon: boolean; readonly showFavoriteShortcuts?: boolean },
  ) => (
    <ul className="flex flex-col gap-0.5">
      {models.map((choice, index) => {
        const active = target.provider === choice.provider && target.model === choice.model;
        const shown = shownKey === studioModelKey(choice.provider, choice.model);
        const isFav = favorites.includes(studioModelKey(choice.provider, choice.model));
        const favHint = options.showFavoriteShortcuts === true ? favHints[index] : undefined;
        const upstream = upstreamProviderOfModel(choice.provider, choice.model);
        return (
          <li
            key={studioModelKey(choice.provider, choice.model)}
            className={cn(
              "group/row flex items-center gap-0.5 rounded-sm",
              shown ? "bg-muted" : "hover:bg-muted/60",
            )}
          >
            <button
              type="button"
              aria-pressed={active}
              aria-keyshortcuts={favHint?.ariaKeyshortcuts}
              title={choice.description ?? undefined}
              onClick={() => selectModel(choice.provider, choice.model)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  if (!active) {
                    selectModel(choice.provider, choice.model);
                  }
                  setOpen(false);
                }
              }}
              className={cn(
                "flex min-h-8 min-w-0 flex-1 items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm",
                "focus-visible:outline-2 focus-visible:outline-ring",
                shown ? "font-medium text-foreground" : "text-foreground",
              )}
            >
              {options.showProviderIcon ? (
                <StudioProviderIcon provider={choice.provider} className="size-3.5 shrink-0" />
              ) : null}
              <span className="min-w-0 flex-1 truncate">{choice.label}</span>
              {upstream !== null ? (
                <span className="shrink-0 text-xs font-normal text-muted-foreground">
                  {upstream}
                </span>
              ) : null}
              {favHint !== undefined ? (
                <kbd
                  aria-hidden="true"
                  className="shrink-0 font-sans text-xs font-normal text-muted-foreground"
                >
                  {favHint.text}
                </kbd>
              ) : null}
              {active ? (
                <CheckIcon aria-hidden="true" className="size-3.5 shrink-0" />
              ) : upstream !== null || favHint !== undefined ? (
                // Holds the check's place, so the text before it stays put when the row is picked.
                <span aria-hidden="true" className="size-3.5 shrink-0" />
              ) : null}
            </button>
            <button
              type="button"
              aria-label={isFav ? `Unfavorite ${choice.label}` : `Favorite ${choice.label}`}
              aria-pressed={isFav}
              onClick={() => onToggleFavorite(choice.provider, choice.model)}
              className={cn(
                "flex size-7 shrink-0 items-center justify-center rounded-sm transition-colors",
                "focus-visible:outline-2 focus-visible:outline-ring",
                isFav
                  ? "text-foreground"
                  : "text-muted-foreground group-hover/row:text-foreground hover:text-foreground",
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
    listOptions: {
      readonly provider?: StudioProvider;
      readonly showFavoriteShortcuts?: boolean;
    } = {},
  ) => {
    if (models.length === 0) {
      return <p className="px-2 py-4 text-center text-xs text-muted-foreground">{emptyText}</p>;
    }
    const { provider, showFavoriteShortcuts } = listOptions;
    if (provider === undefined) {
      return renderModelRows(models, {
        showProviderIcon: true,
        ...(showFavoriteShortcuts === true ? { showFavoriteShortcuts: true } : {}),
      });
    }
    const primary = models.filter((m) => !m.overflow);
    const overflow = models.filter((m) => m.overflow);
    if (primary.length === 0 || overflow.length === 0) {
      return renderModelRows(models, { showProviderIcon: false });
    }
    const shownIsOverflow = overflow.some((m) => studioModelKey(m.provider, m.model) === shownKey);
    const expanded = showOverflowByProvider[provider] ?? shownIsOverflow;
    return (
      <div className="flex flex-col gap-1">
        {renderModelRows(primary, { showProviderIcon: false })}
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setShowOverflowByProvider((prev) => ({ ...prev, [provider]: !expanded }))}
          className="flex min-h-8 items-center justify-between rounded-sm px-2 py-1.5 text-left text-xs font-medium text-muted-foreground hover:bg-muted/60 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        >
          <span>{expanded ? "Show less" : `Show ${overflow.length} more`}</span>
          <ChevronDownIcon
            aria-hidden="true"
            className={cn("size-3 transition-transform", expanded && "rotate-180")}
          />
        </button>
        {expanded ? renderModelRows(overflow, { showProviderIcon: false }) : null}
      </div>
    );
  };

  const renderPanel = (value: PickerTab) => {
    if (searching) {
      return renderModelList(searchResults, `No models match “${query.trim()}”.`);
    }
    if (value === "favorites") {
      return renderModelList(favoriteModels, "Star a model to pin it in Favorites.", {
        showFavoriteShortcuts: true,
      });
    }
    const cap = capabilities.find((c) => c.provider === value);
    return (
      <>
        {renderModelList(modelsForProvider(value, capabilities), "No models listed.", {
          provider: value,
        })}
        {cap !== undefined && cap.status !== "ready" ? (
          <div className="mt-1.5 flex flex-wrap items-center justify-between gap-1.5 border-t border-border px-1.5 pt-2 text-xs text-muted-foreground">
            <span>
              {studioProviderConsumerLabels[value]}: {studioProviderStatusText(cap)}
            </span>
            {openAiAccounts !== null ? (
              <button
                type="button"
                onClick={openAiAccounts}
                className="inline-flex items-center rounded-sm px-1.5 py-0.5 text-xs font-medium text-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
              >
                Set up in AI Accounts
              </button>
            ) : null}
          </div>
        ) : null}
      </>
    );
  };

  const handleRadioArrowKey = (
    event: KeyboardEvent<HTMLButtonElement>,
    descriptor: StudioModelOptionDescriptor,
    index: number,
  ): boolean => {
    const count = descriptor.values.length;
    if (count < 2) {
      return false;
    }
    let nextIndex: number | null = null;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      nextIndex = (index + 1) % count;
    } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      nextIndex = (index - 1 + count) % count;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = count - 1;
    }
    if (nextIndex === null) {
      return false;
    }
    const nextValue = descriptor.values[nextIndex];
    if (nextValue === undefined) {
      return false;
    }
    event.preventDefault();
    selectOption(descriptor.id, nextValue.id);
    const group = event.currentTarget.closest<HTMLElement>('[role="radiogroup"]');
    const radios = group?.querySelectorAll<HTMLButtonElement>('[role="radio"]');
    radios?.[nextIndex]?.focus();
    return true;
  };

  const renderOptionGroup = (descriptor: StudioModelOptionDescriptor) => {
    const selectedValue = shownExtra?.[descriptor.id];
    const activeIndex = Math.max(
      0,
      descriptor.values.findIndex((entry) => entry.id === selectedValue),
    );
    return (
      <div
        role="radiogroup"
        aria-label={descriptor.label}
        data-option-group={descriptor.id}
        className="flex flex-col gap-0.5"
      >
        {descriptor.values.map((val, index) => {
          const checked = selectedValue === val.id;
          const isDefault = descriptor.default !== null && descriptor.default === val.id;
          return (
            <button
              key={val.id}
              type="button"
              role="radio"
              aria-checked={checked}
              tabIndex={index === activeIndex ? 0 : -1}
              data-option-id={descriptor.id}
              data-option-value={val.id}
              onClick={() => selectOption(descriptor.id, val.id)}
              onKeyDown={(event) => {
                if (handleRadioArrowKey(event, descriptor, index)) {
                  return;
                }
                if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  if (!checked || !shownIsCurrent) {
                    selectOption(descriptor.id, val.id);
                  }
                  setOpen(false);
                }
              }}
              className={cn(
                "flex min-h-8 w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm transition-colors",
                "focus-visible:outline-2 focus-visible:outline-ring",
                checked
                  ? "bg-muted font-medium text-foreground"
                  : "text-foreground hover:bg-muted/60",
              )}
            >
              <span className="min-w-0 flex-1 truncate">{val.label}</span>
              {isDefault ? (
                <span className="shrink-0 text-xs font-normal text-muted-foreground">Default</span>
              ) : null}
              {checked ? (
                <CheckIcon aria-hidden="true" className="size-3.5 shrink-0" />
              ) : isDefault ? (
                // Keeps "Default" in place when the check comes and goes.
                <span aria-hidden="true" className="size-3.5 shrink-0" />
              ) : null}
            </button>
          );
        })}
      </div>
    );
  };

  const shownLabel =
    shownModel !== null ? modelLabelFor(shownModel.provider, shownModel.model, capabilities) : "";
  const shownFastModeValue = shownFastMode !== null ? shownExtra?.[shownFastMode.id] : undefined;

  return (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger
        render={
          <button
            ref={triggerRef}
            type="button"
            disabled={disabled}
            aria-keyshortcuts={shortcutHint.ariaKeyshortcuts}
            data-fast-mode={fastModeActive ? "true" : "false"}
            className={cn(studioQuietTriggerClass, "h-7 text-detail font-medium text-foreground")}
          />
        }
      >
        <StudioProviderIcon
          provider={target.provider}
          className="size-3.5 shrink-0 @min-2xs:@max-[22rem]:hidden"
        />
        <span className="max-w-[220px] min-w-0 truncate @max-2xs:sr-only">{currentModelLabel}</span>
        {/*
          In a narrow message box these words go first, Fast before the effort, so the model's name
          stays readable beside Stop. The spaces are for the button's name; between flex items they
          draw nothing.
        */}
        {activeThinkingLabel !== null ? (
          <>
            {" "}
            <span className="shrink-0 font-normal text-muted-foreground @max-[38rem]:sr-only">
              {activeThinkingLabel}
            </span>
          </>
        ) : null}
        {fastModeActive ? (
          <>
            {" "}
            <span className="shrink-0 font-normal text-muted-foreground @max-2xl:sr-only">
              Fast
            </span>
          </>
        ) : null}
        <ChevronDownIcon
          aria-hidden="true"
          className="size-3.5 shrink-0 text-muted-foreground @max-md:hidden"
        />
      </PopoverTrigger>

      <PopoverContent
        align="end"
        side="top"
        collisionPadding={8}
        aria-label="Choose model"
        initialFocus={() => searchRef.current}
        className={cn(
          // One size whatever it shows, so nothing moves when the provider, model or search changes.
          "flex h-96 max-h-(--available-height) w-[min(520px,calc(100vw-2rem))] max-w-(--available-width) flex-col overflow-hidden p-0 shadow-dialog",
        )}
      >
        <Tabs<PickerTab>
          value={tab}
          orientation="vertical"
          onValueChange={(next) => {
            if (next !== null) {
              setTab(next);
              setQuery("");
            }
          }}
          className="flex min-h-0 flex-1 flex-row gap-0"
        >
          {/* Left icon rail (~44px) */}
          <div className="flex w-11 shrink-0 flex-col items-center overflow-y-auto border-r border-border bg-muted/30 py-1.5">
            <TabsList
              aria-label="Model sources"
              className="flex flex-1 flex-col items-center gap-1"
            >
              {pickerTabs.map((value) => {
                if (value === "favorites") {
                  return (
                    <Fragment key={value}>
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <TabsTrigger
                              value={value}
                              aria-label="Favorites"
                              className={railButtonClass}
                            />
                          }
                        >
                          <StarIcon
                            aria-hidden="true"
                            className={cn(
                              "size-4",
                              (tab === "favorites" || favoriteModels.length > 0) &&
                                "fill-current text-foreground",
                            )}
                          />
                        </TooltipTrigger>
                        <TooltipContent side="right">Favorites</TooltipContent>
                      </Tooltip>
                      <span
                        role="presentation"
                        aria-hidden="true"
                        className="my-0.5 h-px w-5 bg-border"
                      />
                    </Fragment>
                  );
                }
                const cap = capabilities.find((c) => c.provider === value);
                const statusLabel = cap !== undefined ? ` · ${studioProviderStatusText(cap)}` : "";
                return (
                  <Tooltip key={value}>
                    <TooltipTrigger
                      render={<TabsTrigger value={value} className={railButtonClass} />}
                    >
                      <StudioProviderIcon provider={value} className="size-4" />
                      <span className="sr-only">{studioProviderLabels[value]}</span>
                      {cap?.status !== undefined ? (
                        <span className="pointer-events-none absolute right-1 bottom-1 flex">
                          <StudioProviderStatusDot provider={value} status={cap.status} />
                        </span>
                      ) : null}
                    </TooltipTrigger>
                    <TooltipContent side="right">
                      {studioProviderLabels[value]}
                      {statusLabel}
                    </TooltipContent>
                  </Tooltip>
                );
              })}
            </TabsList>

            <div className="mt-1.5 flex flex-col items-center gap-1 border-t border-border pt-1.5">
              {onRefreshCapabilities !== undefined ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        aria-label="Refresh available models"
                        aria-disabled={refreshing || undefined}
                        aria-busy={refreshing || undefined}
                        onClick={() => {
                          if (!refreshing) {
                            void runRefresh(true);
                          }
                        }}
                        className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring aria-disabled:pointer-events-none aria-disabled:opacity-50"
                      />
                    }
                  >
                    <RefreshCwIcon
                      aria-hidden="true"
                      className={cn("size-3.5", refreshing && "animate-spin")}
                    />
                  </TooltipTrigger>
                  <TooltipContent side="right">Refresh available models</TooltipContent>
                </Tooltip>
              ) : null}

              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      aria-label="Add AI tool"
                      onClick={addAiTool}
                      className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                    />
                  }
                >
                  <PlusIcon aria-hidden="true" className="size-4" />
                </TooltipTrigger>
                <TooltipContent side="right">Add AI tool</TooltipContent>
              </Tooltip>
            </div>
          </div>

          {/* Middle searchable models column (~270px) */}
          <div className="flex min-w-0 flex-1 flex-col">
            <div className="flex h-12 shrink-0 items-center gap-1.5 border-b border-border px-2">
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
                className="shrink-0 rounded-sm border border-border bg-muted px-1.5 py-0.5 font-sans text-xs text-muted-foreground"
              >
                {shortcutHint.text}
              </kbd>
            </div>

            {pickerTabs.map((value) => (
              <TabsContent
                key={value}
                value={value}
                className="min-h-0 flex-1 overflow-y-auto rounded-none p-1.5 [scrollbar-gutter:stable]"
              >
                {open && value === tab ? renderPanel(value) : null}
              </TabsContent>
            ))}
          </div>

          {/* Right per-model native options column (~200px) */}
          <div
            data-studio-model-options=""
            role="group"
            aria-labelledby={optionsHeadingId}
            className="flex w-[200px] max-w-[44%] shrink-0 flex-col border-l border-border bg-muted/20"
          >
            <div className="flex h-12 shrink-0 flex-col justify-center border-b border-border px-3.5">
              {shownModel !== null ? (
                <>
                  <span
                    id={optionsHeadingId}
                    title={shownLabel}
                    className="truncate text-sm font-semibold text-foreground"
                  >
                    {shownLabel}
                  </span>
                  <span className="truncate text-xs text-muted-foreground">
                    {shownClassified.thinking?.label ?? studioProviderLabels[shownModel.provider]}
                  </span>
                </>
              ) : null}
            </div>

            <div key={shownKey} className="flex min-h-0 flex-1 flex-col overflow-y-auto p-1.5">
              {shownModel !== null && !shownHasOptions ? (
                <p className="px-2 py-1.5 text-xs text-muted-foreground">
                  No options for this model
                </p>
              ) : null}
              {shownClassified.thinking !== null
                ? renderOptionGroup(shownClassified.thinking)
                : null}
              {shownClassified.thinking !== null && shownClassified.secondary.length > 0 ? (
                <div role="separator" className="my-1.5 h-px shrink-0 bg-border" />
              ) : null}
              {shownClassified.secondary.length > 0 ? (
                <div className="flex flex-col gap-2">
                  {shownClassified.secondary.map((option) => (
                    <div key={option.id} className="flex flex-col gap-0.5">
                      <span className="px-2 pt-0.5 pb-1 text-xs font-medium text-muted-foreground">
                        {option.label}
                      </span>
                      {renderOptionGroup(option)}
                    </div>
                  ))}
                </div>
              ) : null}
            </div>

            {shownFastMode !== null ? (
              <div data-studio-fast-mode="" className="shrink-0 border-t border-border p-2">
                <div
                  role="radiogroup"
                  aria-label={shownFastMode.label}
                  className="flex items-center gap-0.5 rounded-md bg-inset p-0.5"
                >
                  {shownFastMode.values.map((val, index) => {
                    const checked = shownFastModeValue === val.id;
                    const activeFastIndex = Math.max(
                      0,
                      shownFastMode.values.findIndex((entry) => entry.id === shownFastModeValue),
                    );
                    return (
                      <button
                        key={val.id}
                        type="button"
                        role="radio"
                        aria-checked={checked}
                        tabIndex={index === activeFastIndex ? 0 : -1}
                        data-option-id={shownFastMode.id}
                        data-option-value={val.id}
                        onClick={() => selectOption(shownFastMode.id, val.id)}
                        onKeyDown={(event) => {
                          if (handleRadioArrowKey(event, shownFastMode, index)) {
                            return;
                          }
                          if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                            event.preventDefault();
                            if (!checked || !shownIsCurrent) {
                              selectOption(shownFastMode.id, val.id);
                            }
                            setOpen(false);
                          }
                        }}
                        className={cn(
                          "flex h-7 flex-1 items-center justify-center rounded-sm px-2.5 text-xs font-medium transition-colors",
                          "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring",
                          checked
                            ? "bg-inset-chosen text-foreground shadow-xs"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {val.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}
          </div>
        </Tabs>
      </PopoverContent>
    </Popover>
  );
}
