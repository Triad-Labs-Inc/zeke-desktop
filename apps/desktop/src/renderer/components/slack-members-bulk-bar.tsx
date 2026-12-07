import { maxEmailInvitesPerBatch } from "@zeke/shared/inviteEmails";
import { useId } from "react";
import { roleName } from "../lib/roles.ts";
import { type SlackInviteRole, slackInviteRoles } from "../lib/slackInvites.ts";
import { GuestEndDateField } from "./guest-end-date.tsx";
import { Button } from "./ui/button.tsx";
import { Label } from "./ui/label.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.tsx";

const selectedWords = (count: number) =>
  `${count} Slack ${count === 1 ? "member" : "members"} selected`;

const sendWords = (count: number) => `Send ${count} ${count === 1 ? "invite" : "invites"}`;

/**
 * Bulk action bar for Settings › Slack › Members when one or more Slack
 * people are checked for email invites: a calm 1px hairline card (never a
 * coloured stripe) with the selected count, one Role for everyone selected
 * ("Mixed" while their rows differ; a choice sets every selected row), a
 * guest access end date whenever any selected person is being invited as a
 * guest, Clear, and Send N invites. It unmounts with nobody selected, so it
 * holds no dialog of its own.
 */
export function SlackMembersBulkBar({
  selectedCount,
  selectedRole,
  onRoleChange,
  hasGuest,
  endDay,
  onEndDayChange,
  validationError,
  pending,
  onSend,
  onClear,
}: {
  selectedCount: number;
  /** The role every selected person gets, or "mixed" while they differ. */
  selectedRole: SlackInviteRole | "mixed" | null;
  onRoleChange: (role: SlackInviteRole) => void;
  hasGuest: boolean;
  endDay: string;
  onEndDayChange: (value: string) => void;
  validationError: string | null;
  pending: boolean;
  onSend: () => void;
  onClear: () => void;
}) {
  const roleId = useId();
  if (selectedCount === 0) {
    return null;
  }

  return (
    <div
      role="region"
      aria-label="Selected Slack members"
      className="flex flex-col gap-2.5 rounded-[10px] border bg-sidebar/60 px-4 py-3"
    >
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-end gap-x-3 gap-y-2">
          <span className="self-center text-[13px]/[18px] font-medium tabular-nums">
            {selectedWords(selectedCount)}
            {selectedCount >= maxEmailInvitesPerBatch ? ` (max ${maxEmailInvitesPerBatch})` : ""}
          </span>
          <div className="flex flex-col gap-1">
            <Label htmlFor={roleId} className="text-xs/4">
              Role
            </Label>
            <Select
              value={selectedRole === "mixed" ? null : selectedRole}
              disabled={pending}
              onValueChange={(nextValue) => {
                const next = slackInviteRoles.find((candidate) => candidate === nextValue);
                if (next !== undefined) onRoleChange(next);
              }}
            >
              <SelectTrigger
                id={roleId}
                size="sm"
                aria-label="Role for selected Slack members"
                className="h-8 w-fit min-w-[104px] bg-background"
              >
                <SelectValue placeholder="Mixed" />
              </SelectTrigger>
              <SelectContent>
                {slackInviteRoles.map((choice) => (
                  <SelectItem key={choice} value={choice}>
                    {roleName[choice]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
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
            {sendWords(selectedCount)}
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
