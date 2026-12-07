import type { NotificationSettingsAccountView } from "@zeke/shared";
import { pausedUntilOf, pausePresetLabels, pausePresetValues } from "@zeke/shared/notifySettings";
import { MoonIcon } from "lucide-react";
import { formatUntil } from "../lib/days.ts";
import {
  type NotificationSettingsController,
  saveSettingsChange,
} from "../lib/useNotificationSettings.ts";
import {
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "./ui/dropdown-menu.tsx";

/**
 * The account menu's quick pause, for an account whose settings have
 * loaded: a "Pause notifications" submenu of the presets while not
 * paused, else "Paused until …" and "Resume notifications". Each saves the
 * settings whole with the new end, as Settings › Notifications does.
 * `pausedUntil` is the pause's end while paused (`activePauseOf`), else `null`.
 */
export function AccountPauseItems({
  controller,
  settings,
  pausedUntil,
  now,
}: {
  controller: NotificationSettingsController;
  settings: NotificationSettingsAccountView;
  pausedUntil: string | null;
  now: number;
}) {
  const save = (next: string | null) => {
    void saveSettingsChange(controller, settings, { pausedUntil: next });
  };
  if (pausedUntil !== null) {
    const until = `Paused until ${formatUntil(pausedUntil, now)}`;
    return (
      <DropdownMenuItem
        label="Resume notifications"
        description={until}
        onSelect={() => save(null)}
      >
        <MoonIcon aria-hidden="true" className="text-muted-foreground" />
        Resume notifications
      </DropdownMenuItem>
    );
  }
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>Pause notifications</DropdownMenuSubTrigger>
      <DropdownMenuSubContent aria-label="Pause notifications" className="w-44">
        {pausePresetValues.map((preset) => (
          <DropdownMenuItem key={preset} onSelect={() => save(pausedUntilOf(preset, Date.now()))}>
            {pausePresetLabels[preset]}
          </DropdownMenuItem>
        ))}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

/**
 * The quiet moon on the account button's top corner while the account's
 * notifications are paused. Only for the eye: the button's tooltip, which
 * describes it, says "Notifications paused". The update dot sits on the
 * bottom corner, so the two never overlap.
 */
export function PausedBadge() {
  return (
    <span
      aria-hidden="true"
      data-paused-badge=""
      className="absolute -top-0.5 -right-0.5 flex size-3.5 items-center justify-center rounded-full bg-sidebar text-muted-foreground ring-1 ring-border [&_svg]:size-2.5"
    >
      <MoonIcon />
    </span>
  );
}
