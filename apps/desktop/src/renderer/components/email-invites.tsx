import type { GrantableRole } from "@zeke/shared";
import {
  inviteLifetimeDays,
  isPickableEndDay,
  pickableEndYears,
} from "@zeke/shared/desktopInvites";
import { maxEmailInvitesPerBatch } from "@zeke/shared/inviteEmails";
import { canCreateInvite, isAlwaysInGeneral } from "@zeke/shared/workspacePermissions";
import { type FormEvent, useId, useRef, useState } from "react";
import { addChips, chipsProblem, type EmailChip, validEmailsOf } from "../lib/inviteEmailsInput.ts";
import { type EmailInvite, inviteSummaryLine } from "../lib/inviteSummary.ts";
import { inviteRoleOrder, roleName } from "../lib/roles.ts";
import type { Invite, Member, MembersPageController, WorkspaceMembers } from "../lib/useMembers.ts";
import { EmailInviteChips } from "./email-invite-chips.tsx";
import { GuestEndDateField } from "./guest-end-date.tsx";
import { RevokeInviteButton } from "./invite-revoke.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { Label } from "./ui/label.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.tsx";

/**
 * The "Invite by email" card of the Invite page, for the owner and admins:
 * addresses as chips (`email-invite-chips.tsx`), up to 50 at a time, a role
 * (and optional guest end date), the channels they will be in, and the
 * invites sent and not yet used, with Resend and Revoke. Falls back quietly
 * when email invites are not configured on the server.
 */
export function InviteByEmail({
  workspace,
  invites,
  you,
  members,
}: {
  workspace: WorkspaceMembers;
  /** The live invites sent by email. */
  invites: ReadonlyArray<EmailInvite<Invite>>;
  you: Member;
  members: MembersPageController;
}) {
  const titleId = useId();
  const emailsId = useId();
  const hintId = useId();
  const choices = inviteRoleOrder.filter((role) => canCreateInvite(you.role, role));
  const [chips, setChips] = useState<ReadonlyArray<EmailChip>>([]);
  const [draft, setDraft] = useState("");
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

    // What is still typed counts, as if Enter had made it a chip.
    const all = addChips(chips, draft);
    setChips(all);
    setDraft("");
    const problem = chipsProblem(all, maxEmailInvitesPerBatch);
    if (problem !== null) {
      setValidationError(problem);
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
          validEmailsOf(all),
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
        setChips(
          addChips(
            [],
            view.workspace.emailInviteOutcome.failed.map((item) => item.email).join(" "),
          ),
        );
      }
    } finally {
      inFlightRef.current = false;
      setPending(false);
    }
  };

  return (
    <section
      aria-labelledby={titleId}
      className="flex flex-col gap-4 rounded-lg border border-border bg-background p-5"
    >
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
            <EmailInviteChips
              id={emailsId}
              chips={chips}
              draft={draft}
              disabled={pending}
              invalid={validationError !== null}
              describedBy={hintId}
              onChipsChange={(next) => {
                setChips(next);
                if (validationError !== null) setValidationError(null);
              }}
              onDraftChange={(next) => {
                setDraft(next);
                if (validationError !== null) setValidationError(null);
              }}
            />
            <p id={hintId} className="text-xs/[18px] text-muted-foreground">
              Press Enter, a comma or a space after each address, or paste a list. Up to{" "}
              {maxEmailInvitesPerBatch} at a time.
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
              <GuestEndDateField
                value={endDay}
                disabled={pending}
                onChange={(value) => {
                  setEndDay(value);
                  if (validationError !== null) {
                    setValidationError(null);
                  }
                }}
              />
            ) : null}

            <Button type="submit" disabled={pending}>
              Send invites
            </Button>
          </div>

          <DefaultChannels role={chosen} />

          {workspace.emailInviteOutcome !== undefined ? (
            <EmailInviteOutcomeSummary outcome={workspace.emailInviteOutcome} />
          ) : null}
        </form>
      )}

      <PendingEmailInvites workspace={workspace} invites={invites} you={you} members={members} />
    </section>
  );
}

/**
 * Where people joining with `role` start, as the server puts them: everyone
 * but a guest is always in #general (`isAlwaysInGeneral`); a guest is in
 * no channel until someone adds them.
 */
function DefaultChannels({ role }: { role: GrantableRole }) {
  return (
    <div
      data-default-channels=""
      className="flex flex-wrap items-center gap-2 rounded-md bg-sidebar px-3.5 py-2.5 text-xs/[18px] text-muted-foreground"
    >
      {isAlwaysInGeneral(role) ? (
        <>
          <Badge variant="tag" className="bg-background font-mono text-foreground">
            #general
          </Badge>
          <span>Joins #general automatically and can browse public channels.</span>
        </>
      ) : (
        <span>Guests join no channels by default — add them from a channel’s Members tab.</span>
      )}
    </div>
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
      className="flex flex-col gap-1 rounded-md border border-border px-3.5 py-2.5 text-xs/[18px]"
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

/** The email invites not used yet, with Resend (while email is on) and Revoke. */
function PendingEmailInvites({
  workspace,
  invites,
  you,
  members,
}: {
  workspace: WorkspaceMembers;
  invites: ReadonlyArray<EmailInvite<Invite>>;
  you: Member;
  members: MembersPageController;
}) {
  const [resentEmail, setResentEmail] = useState<string | null>(null);
  if (invites.length === 0) {
    return null;
  }
  return (
    <div className="flex flex-col gap-2 border-t border-border pt-4">
      <h3 className="font-medium">Pending email invites</h3>
      {workspace.emailEnabled === true && resentEmail !== null ? (
        <p role="status" className="text-xs/[18px] text-muted-foreground">
          Sent a fresh invite to {resentEmail}. The previous link no longer works.
        </p>
      ) : null}
      <ul aria-label="Pending email invites" className="flex flex-col divide-y divide-border">
        {invites.map((invite) => (
          <PendingEmailInviteRow
            key={invite.id}
            invite={invite}
            workspace={workspace}
            you={you}
            members={members}
            onResent={setResentEmail}
          />
        ))}
      </ul>
    </div>
  );
}

function PendingEmailInviteRow({
  invite,
  workspace,
  you,
  members,
  onResent,
}: {
  invite: EmailInvite<Invite>;
  workspace: WorkspaceMembers;
  you: Member;
  members: MembersPageController;
  onResent: (email: string | null) => void;
}) {
  const [resending, setResending] = useState(false);
  const resendingRef = useRef(false);
  const { email } = invite;
  const canResend = workspace.emailEnabled === true && canCreateInvite(you.role, invite.role);

  const resend = async () => {
    if (resendingRef.current) return;
    resendingRef.current = true;
    setResending(true);
    onResent(null);
    try {
      const ok = await members.act(() =>
        window.zeke.resendInvite(workspace.accountId, workspace.workspaceId, invite.id),
      );
      if (ok) onResent(email);
    } finally {
      resendingRef.current = false;
      setResending(false);
    }
  };

  return (
    <li className="flex items-center gap-3 py-2.5">
      <div className="min-w-0 flex-1">
        <p className="flex min-w-0 items-center gap-1.5">
          <span className="truncate font-medium">{email}</span>
          <Badge variant="tag" data-role-badge={invite.role}>
            {roleName[invite.role]}
          </Badge>
        </p>
        <p className="text-xs/[18px] text-muted-foreground">
          {inviteSummaryLine(invite)}
          {invite.createdByName === null
            ? " · Sent by someone no longer here"
            : ` · Sent by ${invite.createdByName}`}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {canResend ? (
          <Button
            variant="ghost"
            aria-label={`Resend invite to ${email}`}
            disabled={resending}
            focusableWhenDisabled
            onClick={resend}
          >
            Resend
          </Button>
        ) : null}
        <RevokeInviteButton
          label={`Revoke the invite for ${email}`}
          title={`Revoke the invite for ${email}?`}
          disabled={resending}
          onRevoke={async () => {
            const ok = await members.act(() =>
              window.zeke.revokeInvite(workspace.accountId, workspace.workspaceId, invite.id),
            );
            if (ok) onResent(null);
            return ok;
          }}
        />
      </div>
    </li>
  );
}
