import { AlarmClockIcon } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { todayInputValue } from "../lib/days.ts";
import { useNow } from "../lib/useNow.ts";
import {
  customReminderInstant,
  reminderAllowed,
  reminderInstant,
  reminderPresets,
} from "../lib/reminders.ts";
import { Button } from "./ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";

/**
 * "Remind me": the quick choices (In 20 minutes, In 1 hour, Tomorrow
 * morning, Next Monday), "Custom date & time…", and with `onRemove`
 * "Remove reminder". Items of a menu's content or a submenu's: each picks
 * an ISO 8601 instant (`onPick`), worked out at the press, so a menu left
 * open never sends a stale time. "Custom date & time…" asks its caller to
 * open {@link CustomReminderDialog}, which lives outside the menu.
 */
export function RemindMeItems({
  onPick,
  onCustom,
  onRemove,
}: {
  onPick: (remindAt: string) => void;
  onCustom: () => void;
  onRemove?: (() => void) | undefined;
}) {
  return (
    <>
      {reminderPresets.map((preset) => (
        <DropdownMenuItem
          key={preset.key}
          label={preset.label}
          onSelect={() => onPick(reminderInstant(preset.at(new Date())))}
        >
          {preset.label}
          {preset.hint === null ? null : <DropdownMenuShortcut>{preset.hint}</DropdownMenuShortcut>}
        </DropdownMenuItem>
      ))}
      <DropdownMenuItem onSelect={onCustom}>Custom date & time…</DropdownMenuItem>
      {onRemove === undefined ? null : (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={onRemove}>Remove reminder</DropdownMenuItem>
        </>
      )}
    </>
  );
}

/** The time a custom reminder starts at: the next whole hour. */
const nextHour = () => {
  const at = new Date();
  at.setMinutes(0, 0, 0);
  at.setHours(at.getHours() + 1);
  return `${String(at.getHours()).padStart(2, "0")}:00`;
};

/**
 * "Remind me": a date and a time, in this computer's time zone, and Set
 * reminder, off with why while the time has passed or is more than a year
 * away (`reminderAllowed`). Rendered outside any menu, opened by its
 * `open` prop; `onSet` gets the instant, ISO 8601 in UTC.
 */
export function CustomReminderDialog({
  open,
  onOpenChange,
  onSet,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSet: (remindAt: string) => void;
}) {
  const [day, setDay] = useState(todayInputValue);
  const [time, setTime] = useState(nextHour);
  const dayId = useId();
  const timeId = useId();
  const nowMs = useNow(30_000);
  const instant = customReminderInstant(day, time);
  const allowed = instant !== null && reminderAllowed(instant, nowMs);
  const problem =
    instant === null
      ? "Pick a date and a time."
      : allowed
        ? null
        : Date.parse(instant) < nowMs
          ? "Pick a time that has not passed."
          : "Pick a time within a year.";
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) {
          setDay(todayInputValue());
          setTime(nextHour());
        }
        onOpenChange(next);
      }}
    >
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>Remind me</DialogTitle>
          <DialogDescription>Zeke reminds you on this computer and your phone.</DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (instant !== null && allowed) {
              onSet(instant);
              onOpenChange(false);
            }
          }}
        >
          <div className="flex gap-3">
            <label htmlFor={dayId} className="flex flex-1 flex-col gap-1 text-[13px]/4">
              Date
              <input
                id={dayId}
                type="date"
                value={day}
                min={todayInputValue()}
                onChange={(event) => setDay(event.target.value)}
                className="h-8 rounded-md border border-input bg-background px-2 text-sm"
              />
            </label>
            <label htmlFor={timeId} className="flex w-28 flex-col gap-1 text-[13px]/4">
              Time
              <input
                id={timeId}
                type="time"
                value={time}
                onChange={(event) => setTime(event.target.value)}
                className="h-8 rounded-md border border-input bg-background px-2 text-sm"
              />
            </label>
          </div>
          {problem === null ? null : (
            <p role="status" className="text-xs/4 text-muted-foreground">
              {problem}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!allowed}>
              Set reminder
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * A "Remind" button with the Remind me menu under it, and its own custom
 * time dialog: for a saved message's card and its pane in Later.
 */
export function RemindButton({
  onRemind,
  onRemove,
  children,
  className,
  size = "md",
  label = "Remind me",
}: {
  onRemind: (remindAt: string) => void;
  onRemove?: (() => void) | undefined;
  /** The button's face; the clock and "Remind" by default. */
  children?: ReactNode;
  className?: string;
  size?: "md" | "icon-sm";
  label?: string;
}) {
  const [custom, setCustom] = useState(false);
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant={size === "md" ? "outline" : "ghost"}
              size={size}
              aria-label={label}
              {...(className === undefined ? {} : { className })}
            />
          }
        >
          {children ?? (
            <>
              <AlarmClockIcon aria-hidden="true" />
              Remind
            </>
          )}
        </DropdownMenuTrigger>
        <DropdownMenuContent size="sm" className="w-56">
          <RemindMeItems onPick={onRemind} onCustom={() => setCustom(true)} onRemove={onRemove} />
        </DropdownMenuContent>
      </DropdownMenu>
      <CustomReminderDialog open={custom} onOpenChange={setCustom} onSet={onRemind} />
    </>
  );
}
