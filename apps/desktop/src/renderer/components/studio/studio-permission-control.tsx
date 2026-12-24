import type { StudioPermissionMode, StudioProvider } from "@zeke/shared";
import {
  LockIcon,
  type LucideIcon,
  PencilIcon,
  ShieldCheckIcon,
  ShieldOffIcon,
} from "lucide-react";
import { useState } from "react";
import {
  studioPermissionChoices,
  studioPermissionLabel,
  studioProviderLabels,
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
import { Badge } from "../ui/badge.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip.tsx";

const permissionIcons: Readonly<Record<StudioPermissionMode, LucideIcon>> = {
  supervised: LockIcon,
  allow_edits: PencilIcon,
  auto: ShieldCheckIcon,
  full_access: ShieldOffIcon,
};

const fullAccessUnsandboxedNote = "Runs outside the sandbox with your user permissions";

/**
 * The composer's four-tier permission pill (Supervised, Allow edits, Auto,
 * Full access). Non-Full-access choices stick as the default for new threads;
 * Full access applies to the current thread unless set as the default in
 * Settings › Studio (`scope="default"`). Tiers the selected harness cannot
 * enforce stay visible but disabled, with the reason in their tooltip. The
 * first switch to Full access in a scope asks once; after that it switches
 * straight away. Full access keeps a clay tint while active.
 */
export function StudioPermissionControl({
  mode,
  provider,
  supportedModes,
  fullAccessAcknowledged,
  disabled,
  scope = "thread",
  onSelect,
  onAcknowledgeFullAccess,
}: {
  readonly mode: StudioPermissionMode;
  readonly provider: StudioProvider;
  readonly supportedModes: ReadonlyArray<StudioPermissionMode>;
  readonly fullAccessAcknowledged: boolean;
  readonly disabled: boolean;
  readonly scope?: "thread" | "default";
  readonly onSelect: (mode: StudioPermissionMode) => void;
  readonly onAcknowledgeFullAccess: () => void;
}) {
  const [confirmingFullAccess, setConfirmingFullAccess] = useState(false);
  const isFullAccess = mode === "full_access";
  const canConfirmFullAccess =
    !disabled && !fullAccessAcknowledged && supportedModes.includes("full_access");

  const choose = (next: StudioPermissionMode) => {
    if (disabled || next === mode || !supportedModes.includes(next)) {
      return;
    }
    if (next === "full_access" && !fullAccessAcknowledged) {
      setConfirmingFullAccess(true);
      return;
    }
    onSelect(next);
  };

  return (
    <>
      <div
        role="group"
        aria-label="Permissions"
        data-permission-mode={mode}
        data-full-access={isFullAccess ? "true" : "false"}
        className={cn(
          "inline-flex h-7 shrink-0 items-center gap-0.5 rounded-md border p-0.5 transition-colors",
          isFullAccess ? "border-clay/40 bg-clay/10" : "border-border bg-background",
          disabled && "opacity-50",
        )}
      >
        {studioPermissionChoices.map((choice) => {
          const Icon = permissionIcons[choice.value];
          const active = choice.value === mode;
          const supported = supportedModes.includes(choice.value);
          const tooltip = supported
            ? `${choice.label}: ${choice.summary}${choice.value === "full_access" ? `. ${fullAccessUnsandboxedNote}` : ""}`
            : `${studioProviderLabels[provider]} does not support ${choice.label} mode`;
          return (
            <Tooltip key={choice.value}>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label={choice.label}
                    aria-pressed={active}
                    aria-disabled={!supported || undefined}
                    aria-description={tooltip}
                    disabled={disabled}
                    data-permission-choice={choice.value}
                    onClick={() => choose(choice.value)}
                    className={cn(
                      "inline-flex size-6 items-center justify-center rounded-[5px] transition-colors",
                      "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring",
                      "disabled:pointer-events-none",
                      "aria-disabled:cursor-not-allowed aria-disabled:opacity-40",
                      active
                        ? choice.value === "full_access"
                          ? "bg-clay/15 text-clay"
                          : "bg-muted text-foreground"
                        : "text-muted-foreground hover:bg-muted/60 hover:text-foreground aria-disabled:hover:bg-transparent aria-disabled:hover:text-muted-foreground",
                    )}
                  />
                }
              >
                <Icon aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
              </TooltipTrigger>
              <TooltipContent side="top">{tooltip}</TooltipContent>
            </Tooltip>
          );
        })}
      </div>

      <AlertDialog
        open={confirmingFullAccess && canConfirmFullAccess}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setConfirmingFullAccess(false);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <Badge variant="tag" className="w-fit">
              Shown once only
            </Badge>
            <AlertDialogTitle>Enable Full access?</AlertDialogTitle>
            <AlertDialogDescription>
              In Full access, Studio agents can edit files and run commands outside the sandbox,
              with your user permissions, without asking for confirmation first.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <p className="rounded-md border border-border bg-muted/50 px-3 py-2 text-[13px]/5 text-muted-foreground">
            {scope === "default"
              ? "This sets Full access as the default for new Studio threads until you switch tiers. You won’t be asked again."
              : "Full access applies to this thread only. New threads still start in your default tier, which you can change in Settings › Studio. You won’t be asked again."}
          </p>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep {studioPermissionLabel(mode)}</AlertDialogCancel>
            <AlertDialogAction
              action={() => {
                setConfirmingFullAccess(false);
                if (!canConfirmFullAccess) {
                  return;
                }
                onAcknowledgeFullAccess();
                onSelect("full_access");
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
