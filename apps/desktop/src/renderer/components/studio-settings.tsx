import type { RunnerProviderCapability, StudioProvider } from "@zeke/shared";
import { formatFileSize } from "@zeke/shared/fileSizes";
import { studioPermissionModes } from "@zeke/shared/studioState";
import {
  resolveStudioSettings,
  resolveStudioTitleModel,
  type StudioTitleModelChoice,
  studioTitleModelChoices,
} from "@zeke/shared/studioTitles";
import { CheckIcon, ChevronDownIcon, FolderIcon } from "lucide-react";
import { useEffect, useId, useState } from "react";
import type { StudioCodebaseStorageUsage } from "../../studioIpc.ts";
import { modelsForProvider, studioProviderLabels } from "../lib/studioModels.ts";
import { useStudioStore } from "../lib/studioStore.ts";
import { Notice } from "./notice.tsx";
import { SettingsCard, SettingsGroup, SettingsRow } from "./settings-rows.tsx";
import { StudioAiAccounts } from "./studio/studio-ai-accounts.tsx";
import { StudioPermissionControl } from "./studio/studio-permission-control.tsx";
import { StudioRunningThreadsSetting } from "./studio/studio-running-threads-setting.tsx";
import { StudioWorktreeSettings } from "./studio/studio-worktree-settings.tsx";
import { Button } from "./ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { RadioGroup, RadioGroupItem } from "./ui/radio-group.tsx";
import { Switch } from "./ui/switch.tsx";

export const studioTitlesOffLabel = "Off — use first message";

/** The name the composer's model picker uses, so both read the same. */
const modelLabelOf = (
  choice: StudioTitleModelChoice,
  capabilities: ReadonlyArray<RunnerProviderCapability>,
): string =>
  modelsForProvider(choice.provider, capabilities).find((entry) => entry.model === choice.model)
    ?.label ?? choice.label;

const sameChoice = (
  a: { readonly provider: StudioProvider; readonly model: string } | null,
  b: StudioTitleModelChoice,
): boolean => a !== null && a.provider === b.provider && a.model === b.model;

/**
 * Settings › Studio: AI Accounts, Threads (titles, default permissions, how
 * many run at once), New worktrees, and Codebases & Storage (board 05 / R4).
 * Every preference stays on this computer.
 */
export function StudioSettings() {
  const scope = useStudioStore((s) => s.scope);
  const enabled = useStudioStore((s) => s.enabled);
  const snapshotLoaded = useStudioStore((s) => s.snapshotLoaded);
  const studioSettings = useStudioStore((s) => s.studioSettings);
  const capabilities = useStudioStore((s) => s.capabilities);
  const defaultPermissionMode = useStudioStore((s) => s.defaultPermissionMode);
  const fullAccessAcknowledged = useStudioStore((s) => s.fullAccessAcknowledged);
  const selectedProvider = useStudioStore((s) => s.selectedProvider);
  const busyAction = useStudioStore((s) => s.busyAction);
  const actionError = useStudioStore((s) => s.actionError);
  const actions = useStudioStore((s) => s.actions);
  const titlesTitleId = useId();
  const titlesDescriptionId = useId();
  const permissionsTitleId = useId();
  const permissionsDescriptionId = useId();
  const storageTitleId = useId();
  const storageDescriptionId = useId();
  const clonedTitleId = useId();
  const clonedDescriptionId = useId();
  const createdTitleId = useId();
  const createdDescriptionId = useId();
  const usageTitleId = useId();
  const usageDescriptionId = useId();

  const [storageError, setStorageError] = useState<string | null>(null);
  const [pickingFolder, setPickingFolder] = useState(false);
  const [usageState, setUsageState] = useState<
    | {
        readonly scopeKey: string;
        readonly status: "ready";
        readonly usage: StudioCodebaseStorageUsage;
      }
    | { readonly scopeKey: string; readonly status: "error" }
    | null
  >(null);
  const scopeKey = scope === null ? null : `${scope.accountId}:${scope.workspaceId}`;

  useEffect(() => {
    if (scopeKey === null || (snapshotLoaded && !enabled)) {
      return undefined;
    }
    let cancelled = false;
    void actions
      .getCodebaseStorageUsage()
      .then((result) => {
        if (cancelled) {
          return;
        }
        if (result.ok) {
          setUsageState({ scopeKey, status: "ready", usage: result.data });
        } else {
          setUsageState({ scopeKey, status: "error" });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setUsageState({ scopeKey, status: "error" });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [scopeKey, enabled, snapshotLoaded, actions]);

  if (scope === null) {
    return <Notice text="Sign in and choose a workspace to change Studio settings." />;
  }
  if (snapshotLoaded && !enabled) {
    return <Notice text="Studio is turned off on this computer." />;
  }

  const resolvedSettings = resolveStudioSettings(studioSettings);
  const setting = resolvedSettings.titleModel;
  const choices = studioTitleModelChoices(capabilities);
  const resolved = resolveStudioTitleModel(setting, capabilities);
  const chosen = setting === "off" ? null : resolved;
  const triggerLabel =
    setting === "off"
      ? studioTitlesOffLabel
      : resolved === null
        ? "No model ready"
        : modelLabelOf(resolved, capabilities);

  const storageMode = resolvedSettings.codebaseStorage.kind;
  const customRootPath =
    resolvedSettings.codebaseStorage.kind === "custom"
      ? resolvedSettings.codebaseStorage.rootPath
      : null;

  const chooseCustomFolder = async () => {
    setStorageError(null);
    setPickingFolder(true);
    const picked = await actions.pickCodebaseStorageFolder();
    setPickingFolder(false);
    if (!picked.ok) {
      setStorageError(picked.message);
      return;
    }
    if (picked.data !== null) {
      await actions.updateStudioSettings({
        codebaseStorage: { kind: "custom", rootPath: picked.data.rootPath },
      });
    }
  };

  const handleStorageModeChange = (value: string | null) => {
    setStorageError(null);
    if (value === "studio") {
      void actions.updateStudioSettings({ codebaseStorage: { kind: "studio" } });
    } else if (value === "custom") {
      if (customRootPath !== null) {
        void actions.updateStudioSettings({
          codebaseStorage: { kind: "custom", rootPath: customRootPath },
        });
      } else {
        void chooseCustomFolder();
      }
    }
  };

  const currentUsage = usageState !== null && usageState.scopeKey === scopeKey ? usageState : null;
  const managedSummary =
    currentUsage === null
      ? "Checking storage…"
      : currentUsage.status === "error"
        ? "Could not calculate storage"
        : currentUsage.usage.managedCount === 0
          ? "No managed codebases yet"
          : `${currentUsage.usage.managedCount} managed ${currentUsage.usage.managedCount === 1 ? "codebase" : "codebases"} · ${formatFileSize(currentUsage.usage.totalBytes)}`;

  return (
    <div className="flex flex-col gap-4">
      <StudioAiAccounts />
      <SettingsGroup label="Threads">
        <SettingsCard className="gap-0 divide-y py-0">
          <SettingsRow
            titleId={titlesTitleId}
            descriptionId={titlesDescriptionId}
            title="Thread titles"
            description="Claude threads are titled automatically after the first reply. Other threads keep their first message as the title. Manual renames are always kept."
          >
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-labelledby={titlesTitleId}
                    aria-describedby={titlesDescriptionId}
                    className="max-w-64 justify-between gap-2"
                  />
                }
              >
                <span className="min-w-0 truncate" data-title-model-label="">
                  {triggerLabel}
                </span>
                <ChevronDownIcon aria-hidden="true" className="text-muted-foreground" />
              </DropdownMenuTrigger>
              <DropdownMenuContent aria-label="Thread title model" align="end" className="w-64">
                {choices.map((choice) => (
                  <DropdownMenuItem
                    key={`${choice.provider}:${choice.model}`}
                    label={modelLabelOf(choice, capabilities)}
                    onSelect={() => {
                      void actions.updateStudioSettings({
                        titleModel: { provider: choice.provider, model: choice.model },
                      });
                    }}
                  >
                    <span className="min-w-0 flex-1 truncate">
                      {modelLabelOf(choice, capabilities)}
                    </span>
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {studioProviderLabels[choice.provider]}
                    </span>
                    {sameChoice(chosen, choice) ? (
                      <CheckIcon aria-hidden="true" className="text-muted-foreground" />
                    ) : null}
                  </DropdownMenuItem>
                ))}
                {choices.length === 0 ? (
                  <p className="px-2 py-1.5 text-xs text-muted-foreground">
                    Connect Claude in AI Accounts to title its threads with a model.
                  </p>
                ) : null}
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  label={studioTitlesOffLabel}
                  onSelect={() => {
                    void actions.updateStudioSettings({ titleModel: "off" });
                  }}
                >
                  <span className="min-w-0 flex-1 truncate">{studioTitlesOffLabel}</span>
                  {setting === "off" ? (
                    <CheckIcon aria-hidden="true" className="text-muted-foreground" />
                  ) : null}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </SettingsRow>
          <SettingsRow
            titleId={permissionsTitleId}
            descriptionId={permissionsDescriptionId}
            title="Default permissions"
            description="The tier new threads start in. Switching a thread to Full access in the composer applies to that thread only."
          >
            <StudioPermissionControl
              mode={defaultPermissionMode}
              provider={selectedProvider}
              supportedModes={studioPermissionModes}
              fullAccessAcknowledged={fullAccessAcknowledged}
              disabled={busyAction}
              scope="default"
              onSelect={actions.setDefaultPermissionMode}
              onAcknowledgeFullAccess={actions.acknowledgeFullAccess}
            />
          </SettingsRow>
          <StudioRunningThreadsSetting />
        </SettingsCard>
      </SettingsGroup>

      <StudioWorktreeSettings />

      <SettingsCard
        as="section"
        aria-label="Codebases and storage"
        className="ph-no-capture gap-0 divide-y py-0"
      >
        <div className="flex flex-col gap-3 py-4">
          <div className="flex flex-col gap-0.5">
            <h3 id={storageTitleId} className="text-sm font-medium">
              Codebases &amp; storage
            </h3>
            <p id={storageDescriptionId} className="text-detail text-muted-foreground">
              Where Studio puts newly cloned repositories and agent-created projects. Changing this
              applies to new clones and projects only; existing codebases stay where they are.
            </p>
          </div>
          <RadioGroup
            aria-labelledby={storageTitleId}
            aria-describedby={storageDescriptionId}
            value={storageMode}
            onValueChange={handleStorageModeChange}
            className="flex flex-col gap-2"
          >
            <label className="flex cursor-pointer items-start gap-2.5 rounded-md border border-border px-3 py-2.5 text-detail">
              <RadioGroupItem value="studio" className="mt-0.5" />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="font-medium text-foreground">Inside Studio (default)</span>
                <span className="text-xs text-muted-foreground">
                  Keeps cloned and created projects tucked inside Studio&rsquo;s own managed folder.
                </span>
              </span>
            </label>
            <div className="flex items-start gap-2.5 rounded-md border border-border px-3 py-2.5 text-detail">
              <label className="flex min-w-0 flex-1 cursor-pointer items-start gap-2.5">
                <RadioGroupItem value="custom" className="mt-0.5" />
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="font-medium text-foreground">Custom folder</span>
                  <span
                    title={customRootPath ?? undefined}
                    className="truncate font-mono text-xs text-muted-foreground"
                  >
                    {customRootPath ?? "Choose a folder on this computer for new repos"}
                  </span>
                </span>
              </label>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busyAction || pickingFolder}
                onClick={() => {
                  void chooseCustomFolder();
                }}
                className="shrink-0"
              >
                <FolderIcon aria-hidden="true" className="size-3.5" />
                {customRootPath !== null ? "Change…" : "Choose folder…"}
              </Button>
            </div>
          </RadioGroup>
          {storageError !== null ? (
            <p role="alert" className="text-xs text-destructive">
              {storageError}
            </p>
          ) : null}
        </div>

        <SettingsRow
          titleId={clonedTitleId}
          descriptionId={clonedDescriptionId}
          title="Auto-manage cloned repositories"
          description="Keep repositories agents clone out of your Library and add them to Codebases automatically."
        >
          <Switch
            aria-labelledby={clonedTitleId}
            aria-describedby={clonedDescriptionId}
            checked={resolvedSettings.autoManageClonedRepos}
            disabled={busyAction}
            onCheckedChange={(checked) => {
              void actions.updateStudioSettings({ autoManageClonedRepos: checked });
            }}
          />
        </SettingsRow>

        <SettingsRow
          titleId={createdTitleId}
          descriptionId={createdDescriptionId}
          title="Auto-manage scaffolded projects"
          description="Keep multi-file code projects agents scaffold out of your Library and add them to Codebases automatically."
        >
          <Switch
            aria-labelledby={createdTitleId}
            aria-describedby={createdDescriptionId}
            checked={resolvedSettings.autoManageCreatedProjects}
            disabled={busyAction}
            onCheckedChange={(checked) => {
              void actions.updateStudioSettings({ autoManageCreatedProjects: checked });
            }}
          />
        </SettingsRow>

        <SettingsRow
          titleId={usageTitleId}
          descriptionId={usageDescriptionId}
          title="Managed storage"
          description="Disk space used by repositories cloned or created by Studio. Attached folders are not counted."
        >
          <span
            aria-labelledby={usageTitleId}
            aria-describedby={usageDescriptionId}
            data-managed-storage-summary=""
            className="text-detail text-muted-foreground"
          >
            {managedSummary}
          </span>
        </SettingsRow>
      </SettingsCard>

      <Notice text={actionError} />
    </div>
  );
}
