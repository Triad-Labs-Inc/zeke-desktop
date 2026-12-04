import type { GrantableRole } from "@zeke/shared";
import {
  inviteLifetimeDays,
  isPickableEndDay,
  pickableEndYears,
} from "@zeke/shared/desktopInvites";
import { maxEmailInvitesPerBatch, parseInviteEmailInput } from "@zeke/shared/inviteEmails";
import { canCreateInvite } from "@zeke/shared/workspacePermissions";
import { type FormEvent, useId, useRef, useState } from "react";
import { todayInputValue } from "../lib/days.ts";
import { inviteRoleOrder, roleName } from "../lib/roles.ts";
import type { Member, MembersPageController, WorkspaceMembers } from "../lib/useMembers.ts";
import { Button } from "./ui/button.tsx";
import { Input } from "./ui/input.tsx";
import { Label } from "./ui/label.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.tsx";
import { Textarea } from "./ui/textarea.tsx";

const maxEndDay = `${pickableEndYears.last}-12-31`;

/**
 * The "Invite by email" section of the members page, for the owner and admins:
 * enter up to 50 email addresses, pick a role (and optional guest end date),
 * and send single-use 7-day links. Falls back quietly when email invites are
 * not configured on the server.
 */
export function InviteByEmail({
  workspace,
  you,
  members,
}: {
  workspace: WorkspaceMembers;
  you: Member;
  members: MembersPageController;
}) {
  const titleId = useId();
  const emailsId = useId();
  const endDayId = useId();
  const choices = inviteRoleOrder.filter((role) => canCreateInvite(you.role, role));
  const [rawEmails, setRawEmails] = useState("");
  const [role, setRole] = useState<GrantableRole>("member");
  const [endDay, setEndDay] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const inFlightRef = useRef(false);

  const chosen = choices.includes(role) ? role : choices[0];
  if (chosen === undefined) {
    return null;
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (inFlightRef.current) return;

    const parsed = parseInviteEmailInput(rawEmails);
    if (parsed.invalid.length > 0) {
      const sample = parsed.invalid.slice(0, 3).join(", ");
      const more = parsed.invalid.length > 3 ? ` and ${parsed.invalid.length - 3} more` : "";
      setValidationError(`Check these email addresses: ${sample}${more}.`);
      return;
    }
    if (parsed.emails.length === 0) {
      setValidationError("Enter at least one email address.");
      return;
    }
    if (parsed.emails.length > maxEmailInvitesPerBatch) {
      setValidationError(`Enter at most ${maxEmailInvitesPerBatch} email addresses at a time.`);
      return;
    }
    const guestEnd = chosen === "guest" && endDay !== "" ? endDay : null;
    if (guestEnd !== null && !isPickableEndDay(guestEnd)) {
      setValidationError(
        `Pick an end date between the years ${pickableEndYears.first} and ${pickableEndYears.last}.`,
      );
      return;
    }

    setValidationError(null);
    inFlightRef.current = true;
    setPending(true);
    try {
      const view = await members.actView(() =>
        window.zeke.sendEmailInvites(
          workspace.accountId,
          workspace.workspaceId,
          parsed.emails,
          chosen,
          guestEnd,
        ),
      );
      if (
        view !== undefined &&
        view.notice === null &&
        view.workspace?.accountId === workspace.accountId &&
        view.workspace.workspaceId === workspace.workspaceId &&
        view.workspace.emailInviteOutcome !== undefined
      ) {
        // Clear the field when every address succeeded or was already a member;
        // keep only failed addresses so the person can retry them directly.
        setRawEmails(view.workspace.emailInviteOutcome.failed.map((item) => item.email).join(", "));
      }
    } finally {
      inFlightRef.current = false;
      setPending(false);
    }
  };

  return (
    <section aria-labelledby={titleId} className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <h2 id={titleId} className="font-display text-base/5 font-bold">
          Invite by email
        </h2>
        <p className="text-muted-foreground">
          Each person gets their own single-use link by email. Links stop working{" "}
          {inviteLifetimeDays} days after they are sent.
        </p>
      </div>

      {workspace.emailEnabled !== true ? (
        <p className="text-muted-foreground">
          Email invites are not set up on this server. Use an invite link below instead.
        </p>
      ) : (
        <form
          aria-label="Invite people by email"
          onSubmit={(event) => void submit(event)}
          className="flex flex-col gap-4"
        >
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={emailsId}>Email addresses</Label>
            <Textarea
              id={emailsId}
              rows={3}
              value={rawEmails}
              disabled={pending}
              onValueChange={(value) => {
                setRawEmails(value);
                if (validationError !== null) {
                  setValidationError(null);
                }
              }}
              placeholder="name@example.com, other@example.com"
              aria-invalid={validationError !== null}
              spellCheck={false}
              className="min-h-20"
            />
            <p className="text-xs/[18px] text-muted-foreground">
              Separate addresses with commas, spaces, or new lines. Up to {maxEmailInvitesPerBatch}{" "}
              at a time.
            </p>
            {validationError === null ? null : (
              <p role="alert" className="text-xs/[18px] text-destructive">
                {validationError}
              </p>
            )}
          </div>

          <div className="flex flex-wrap items-end gap-3">
            <div className="flex flex-col gap-1.5">
              <span className="text-[13px]/4 font-medium">Role</span>
              <Select
                value={chosen}
                disabled={pending}
                onValueChange={(value) => {
                  const next = choices.find((candidate) => candidate === value);
                  if (next !== undefined) setRole(next);
                }}
              >
                <SelectTrigger aria-label="Role for email invites" className="w-32">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {choices.map((choice) => (
                    <SelectItem key={choice} value={choice}>
                      {roleName[choice]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {chosen === "guest" ? (
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={endDayId}>Last day of access (optional)</Label>
                <Input
                  id={endDayId}
                  type="date"
                  min={todayInputValue()}
                  max={maxEndDay}
                  disabled={pending}
                  value={endDay}
                  onValueChange={(value) => {
                    setEndDay(value);
                    if (validationError !== null) {
                      setValidationError(null);
                    }
                  }}
                  className="w-44"
                />
              </div>
            ) : null}

            <Button type="submit" disabled={pending}>
              Send invites
            </Button>
          </div>

          {workspace.emailInviteOutcome !== undefined ? (
            <EmailInviteOutcomeSummary outcome={workspace.emailInviteOutcome} />
          ) : null}
        </form>
      )}
    </section>
  );
}

function EmailInviteOutcomeSummary({
  outcome,
}: {
  outcome: NonNullable<WorkspaceMembers["emailInviteOutcome"]>;
}) {
  const { sentEmails, alreadyMembers, failed } = outcome;
  if (sentEmails.length === 0 && alreadyMembers.length === 0 && failed.length === 0) {
    return null;
  }

  return (
    <div
      role="status"
      className="flex flex-col gap-1 rounded-md border bg-muted/40 px-3.5 py-2.5 text-xs/[18px]"
    >
      {sentEmails.length > 0 ? (
        <p className="text-foreground">
          {sentEmails.length === 1
            ? `Sent invite to ${sentEmails[0]}.`
            : `Sent invites to ${sentEmails.length} people.`}
        </p>
      ) : null}
      {alreadyMembers.length > 0 ? (
        <p className="text-muted-foreground">
          Already in this workspace: {alreadyMembers.join(", ")}.
        </p>
      ) : null}
      {failed.map((item) => (
        <p key={item.email} className="text-destructive">
          Could not send to {item.email}: {item.message}
        </p>
      ))}
    </div>
  );
}
