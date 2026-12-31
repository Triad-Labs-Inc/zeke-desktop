import type { StudioPermissionMode, StudioProvider } from "@zeke/shared";
import {
  CheckIcon,
  ChevronDownIcon,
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip.tsx";
import { studioQuietTriggerClass } from "./studio-chat-layout.ts";

const permissionIcons: Readonly<Record<StudioPermissionMode, LucideIcon>> = {
  supervised: LockIcon,
  allow_edits: PencilIcon,
  auto: ShieldCheckIcon,
  full_access: ShieldOffIcon,
};

const fullAccessUnsandboxedNote = "Runs outside the sandbox with your user permissions";

/**
 * The composer's labeled four-tier permissions dropdown (Supervised, Allow
 * edits, Auto, Full access). Non-Full-access choices stick as the default for
 * new threads; Full access applies to the current thread unless set as the
 * default in Settings › Studio (`scope="default"`). Tiers the selected harness
 * cannot enforce stay visible as disabled menu items explaining why. The first
 * switch to Full access in a scope asks once; after that it switches straight
 * away. Full access carries an ink icon on a grey fill as its cue while active.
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
  const ActiveIcon = permissionIcons[mode];
  const activeLabel = studioPermissionLabel(mode);
  const triggerLabel = `Permissions: ${activeLabel}`;

  if (!canConfirmFullAccess && confirmingFullAccess) {
    setConfirmingFullAccess(false);
  }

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
      <DropdownMenu>
        <Tooltip>
          <TooltipTrigger
            render={
              <DropdownMenuTrigger
                // Off, it keeps the pointer and the focus, so its tooltip still says which.
                disabled={disabled}
                focusableWhenDisabled
                render={
                  <button
                    type="button"
                    aria-label={triggerLabel}
                    data-permission-mode={mode}
                    data-full-access={isFullAccess ? "true" : "false"}
                    className={cn(
                      studioQuietTriggerClass,
                      "h-7 shrink-0 text-detail font-medium text-foreground",
                      scope === "default" &&
                        "border border-input bg-quiet-button px-2.5 hover:bg-quiet-button-hover",
                      isFullAccess && "bg-muted hover:bg-sidebar-accent",
                      isFullAccess && scope === "default" && "border-control-border",
                      disabled && "opacity-50 hover:bg-transparent",
                      disabled && isFullAccess && "hover:bg-muted",
                    )}
                  />
                }
              />
            }
          >
            <ActiveIcon
              aria-hidden="true"
              className={cn(
                "size-3.5 shrink-0",
                isFullAccess ? "text-foreground" : "text-muted-foreground",
              )}
              strokeWidth={1.75}
            />
            {/* A narrow message box keeps the icon alone; the button's name still says which. */}
            <span className={cn("truncate", scope === "thread" && "@max-lg:hidden")}>
              {activeLabel}
            </span>
            <ChevronDownIcon
              aria-hidden="true"
              className={cn(
                "size-3.5 shrink-0",
                isFullAccess ? "text-foreground" : "text-muted-foreground",
                scope === "thread" && "@max-md:hidden",
              )}
            />
          </TooltipTrigger>
          <TooltipContent side="top">{triggerLabel}</TooltipContent>
        </Tooltip>

        <DropdownMenuContent
          aria-label="Permissions"
          side={scope === "default" ? "bottom" : "top"}
          align={scope === "default" ? "end" : "start"}
          className="w-72"
        >
          <DropdownMenuGroup>
            <DropdownMenuLabel>Permissions</DropdownMenuLabel>
            {studioPermissionChoices.map((choice) => {
              const Icon = permissionIcons[choice.value];
              const active = choice.value === mode;
              const supported = supportedModes.includes(choice.value);
              const description = supported
                ? choice.value === "full_access"
                  ? `${choice.summary} — ${fullAccessUnsandboxedNote}`
                  : choice.summary
                : `${studioProviderLabels[provider]} does not support ${choice.label} mode`;
              return (
                <DropdownMenuItem
                  key={choice.value}
                  label={choice.label}
                  disabled={!supported}
                  description={description}
                  data-permission-choice={choice.value}
                  data-selected={active ? "true" : undefined}
                  onSelect={() => choose(choice.value)}
                >
                  <Icon
                    aria-hidden="true"
                    className={cn(
                      "shrink-0",
                      choice.value === "full_access" && supported
                        ? "text-foreground"
                        : "text-muted-foreground",
                    )}
                    strokeWidth={1.75}
                  />
                  <span className={cn("min-w-0 flex-1", active && "font-medium")}>
                    {choice.label}
                    {active ? <span className="sr-only"> (current)</span> : null}
                  </span>
                  {active ? (
                    <CheckIcon aria-hidden="true" className="shrink-0 text-foreground" />
                  ) : null}
                </DropdownMenuItem>
              );
            })}
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>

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
            <AlertDialogDescription render={<div />} className="flex flex-col gap-2">
              <p>
                Agents can edit or delete any file you can and run commands, without asking first.
              </p>
              <p>
                They can also send messages as you and edit your Spaces and Personal items. They
                still ask before messaging another company, notifying everyone, or posting somewhere
                else after reading something private.
              </p>
              <p>
                They can read Zeke’s files on this computer, including saved messages and DMs you
                didn’t tag.
              </p>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <p className="rounded-md border border-border bg-muted/50 px-3 py-2 text-detail text-muted-foreground">
            {scope === "default"
              ? "New threads start in Full access until you change this. You won’t be asked again."
              : "This applies to this thread only. You can change the default in Settings › Studio. You won’t be asked again."}
          </p>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep {activeLabel}</AlertDialogCancel>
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
