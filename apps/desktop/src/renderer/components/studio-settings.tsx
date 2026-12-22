import type { RunnerProviderCapability, StudioProvider } from "@zeke/shared";
import { studioPermissionModes } from "@zeke/shared/studioState";
import {
  resolveStudioTitleModel,
  type StudioTitleModelChoice,
  studioTitleModelChoices,
} from "@zeke/shared/studioTitles";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import { useId } from "react";
import { modelsForProvider, studioProviderLabels } from "../lib/studioModels.ts";
import { useStudioStore } from "../lib/studioStore.ts";
import { Notice } from "./notice.tsx";
import { SettingsCard, SettingsRow } from "./settings-rows.tsx";
import { StudioAiAccounts } from "./studio/studio-ai-accounts.tsx";
import { StudioPermissionControl } from "./studio/studio-permission-control.tsx";
import { Button } from "./ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";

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
 * Settings › Studio: AI Accounts (each AI's connection and account actions),
 * which model titles new Claude threads after their first reply
 * (its real name in the button, or Off), and the permission tier new
 * threads start in, the same sticky default the composer's pill sets.
 * Both are this workspace's and stay on this computer.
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

  if (scope === null) {
    return <Notice text="Sign in and choose a workspace to change Studio settings." />;
  }
  if (snapshotLoaded && !enabled) {
    return <Notice text="Studio is turned off on this computer." />;
  }

  const setting = studioSettings.titleModel;
  const choices = studioTitleModelChoices(capabilities);
  const resolved = resolveStudioTitleModel(setting, capabilities);
  const chosen = setting === "off" ? null : resolved;
  const triggerLabel =
    setting === "off"
      ? studioTitlesOffLabel
      : resolved === null
        ? "No model ready"
        : modelLabelOf(resolved, capabilities);

  return (
    <div className="flex flex-col gap-4">
      <StudioAiAccounts />
      <SettingsCard as="section" aria-label="Studio" className="gap-0 divide-y py-0">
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
                  size="md"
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
                  <span className="shrink-0 text-[11px]/4 text-muted-foreground">
                    {studioProviderLabels[choice.provider]}
                  </span>
                  {sameChoice(chosen, choice) ? (
                    <CheckIcon aria-hidden="true" className="text-muted-foreground" />
                  ) : null}
                </DropdownMenuItem>
              ))}
              {choices.length === 0 ? (
                <p className="px-2 py-1.5 text-[12px]/4 text-muted-foreground">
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
          description="The tier new threads start in. The composer's permission pill changes it too."
        >
          <StudioPermissionControl
            mode={defaultPermissionMode}
            provider={selectedProvider}
            supportedModes={studioPermissionModes}
            fullAccessAcknowledged={fullAccessAcknowledged}
            disabled={busyAction}
            onSelect={actions.setDefaultPermissionMode}
            onAcknowledgeFullAccess={actions.acknowledgeFullAccess}
          />
        </SettingsRow>
      </SettingsCard>

      <Notice text={actionError} />
    </div>
  );
}
