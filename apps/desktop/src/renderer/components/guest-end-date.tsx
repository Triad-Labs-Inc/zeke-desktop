import { pickableEndYears } from "@zeke/shared/desktopInvites";
import { useId } from "react";
import { todayInputValue } from "../lib/days.ts";
import { Input } from "./ui/input.tsx";
import { Label } from "./ui/label.tsx";

export const maxGuestEndDay = `${pickableEndYears.last}-12-31`;

/** Optional last day of access date input shared across email and Slack invite forms. */
export function GuestEndDateField({
  value,
  disabled,
  onChange,
  compact = false,
}: {
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
  compact?: boolean;
}) {
  const endDayId = useId();
  return (
    <div className={compact ? "flex flex-col gap-1" : "flex flex-col gap-1.5"}>
      <Label htmlFor={endDayId} className={compact ? "text-xs/4" : ""}>
        Last day of access (optional)
      </Label>
      <Input
        id={endDayId}
        type="date"
        min={todayInputValue()}
        max={maxGuestEndDay}
        disabled={disabled}
        value={value}
        onValueChange={onChange}
        className={compact ? "h-8 w-44" : "w-44"}
      />
    </div>
  );
}
