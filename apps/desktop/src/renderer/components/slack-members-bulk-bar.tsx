import { maxEmailInvitesPerBatch } from "@zeke/shared/inviteEmails";
import { GuestEndDateField } from "./guest-end-date.tsx";
import { Button } from "./ui/button.tsx";

/**
 * Bulk action bar for Settings › Slack › Members when one or more Slack
 * people are checked for email invites. Shows the selected count, an optional
 * guest access end date whenever any selected person is being invited as a
 * guest, and Send invites.
 */
export function SlackMembersBulkBar({
  selectedCount,
  hasGuest,
  endDay,
  onEndDayChange,
  validationError,
  pending,
  onSend,
  onClear,
}: {
  selectedCount: number;
  hasGuest: boolean;
  endDay: string;
  onEndDayChange: (value: string) => void;
  validationError: string | null;
  pending: boolean;
  onSend: () => void;
  onClear: () => void;
}) {
  if (selectedCount === 0) {
    return null;
  }

  return (
    <div
      role="region"
      aria-label="Selected Slack members"
      className="flex flex-col gap-2.5 rounded-md border bg-muted/40 px-3.5 py-2.5"
    >
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex flex-wrap items-end gap-3">
          <span className="self-center text-[13px]/[18px] font-medium tabular-nums">
            {selectedCount} selected
            {selectedCount >= maxEmailInvitesPerBatch ? ` (max ${maxEmailInvitesPerBatch})` : ""}
          </span>
          {hasGuest ? (
            <GuestEndDateField
              value={endDay}
              disabled={pending}
              onChange={onEndDayChange}
              compact
            />
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          <Button type="button" variant="ghost" disabled={pending} onClick={onClear}>
            Clear
          </Button>
          <Button type="button" disabled={pending} onClick={onSend}>
            Send invites
          </Button>
        </div>
      </div>
      {validationError === null ? null : (
        <p role="alert" className="text-xs/[18px] text-destructive">
          {validationError}
        </p>
      )}
    </div>
  );
}
