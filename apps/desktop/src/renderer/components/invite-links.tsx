import type { GrantableRole } from "@zeke/shared";
import { inviteLifetimeDays } from "@zeke/shared/desktopInvites";
import { canCreateInvite, isSingleUseInvite } from "@zeke/shared/workspacePermissions";
import { type FormEvent, useId, useRef, useState } from "react";
import { formatDay, todayInputValue } from "../lib/days.ts";
import { inviteRoleOrder, roleName } from "../lib/roles.ts";
import type { Invite, Member, MembersController, WorkspaceMembers } from "../lib/useMembers.ts";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "./ui/alert-dialog.tsx";
import { Button } from "./ui/button.tsx";
import { Input } from "./ui/input.tsx";
import { Label } from "./ui/label.tsx";
import { RadioGroup, RadioGroupItem } from "./ui/radio-group.tsx";

/** What each kind of link gives, in one line under its choice. */
const inviteRoleLine: Record<GrantableRole, string> = {
  member: "Joins as a full member. The link works many times, for anyone who has it.",
  guest: "Sees only the channels they are invited to. The link works once.",
  admin: "Can invite, remove and manage people. The link works once.",
};

/**
 * The invite links section of the members page, for the owner and admins
 * (the main process loads the links only for them): create a link, the
 * link just created shown once, and the live links with Revoke. A refusal
 * or failure shows as the members notice at the top of the main area.
 */
export function InviteLinks({
  workspace,
  invites,
  you,
  members,
}: {
  workspace: WorkspaceMembers;
  invites: ReadonlyArray<Invite>;
  you: Member;
  members: MembersController;
}) {
  const titleId = useId();
  const [resentEmail, setResentEmail] = useState<string | null>(null);

  return (
    <section aria-labelledby={titleId} className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <h2 id={titleId} className="font-display text-base/5 font-bold">
          Invite links
        </h2>
        <p className="text-muted-foreground">
          Anyone with a link can join. Every link stops working {inviteLifetimeDays} days after it
          is made.
        </p>
      </div>
      {workspace.createdInvite === null ? (
        <CreateInviteForm
          workspace={workspace}
          you={you}
          members={members}
          onCreateStart={() => setResentEmail(null)}
        />
      ) : (
        <CreatedInvite
          key={workspace.createdInvite.id}
          workspace={workspace}
          created={workspace.createdInvite}
          members={members}
        />
      )}
      <h3 className="pt-3 font-medium">Live links</h3>
      {workspace.emailEnabled === true && resentEmail !== null ? (
        <p role="status" className="text-xs/[18px] text-muted-foreground">
          Sent a fresh invite to {resentEmail}. The previous link no longer works.
        </p>
      ) : null}
      {invites.length === 0 ? (
        <p className="text-muted-foreground">No live links.</p>
      ) : (
        <ul aria-label="Live links" className="flex flex-col divide-y">
          {invites.map((invite) => (
            <InviteRow
              key={invite.id}
              invite={invite}
              workspace={workspace}
              you={you}
              members={members}
              onResent={setResentEmail}
              onRevoked={() => setResentEmail(null)}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function CreateInviteForm({
  workspace,
  you,
  members,
  onCreateStart,
}: {
  workspace: WorkspaceMembers;
  you: Member;
  members: MembersController;
  onCreateStart: () => void;
}) {
  const choices = inviteRoleOrder.filter((role) => canCreateInvite(you.role, role));
  const [role, setRole] = useState<GrantableRole>("member");
  const [endDay, setEndDay] = useState("");
  const [pending, setPending] = useState(false);
  const roleLabelId = useId();
  const endDayId = useId();
  const chosen = choices.includes(role) ? role : choices[0];

  if (chosen === undefined) {
    return null;
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (pending) return;
    onCreateStart();
    setPending(true);
    const guestEnd = chosen === "guest" && endDay !== "" ? endDay : null;
    await members.act(() =>
      window.zeke.createInvite(workspace.accountId, workspace.workspaceId, chosen, guestEnd),
    );
    setPending(false);
  };

  return (
    <form
      aria-label="Create an invite link"
      onSubmit={(event) => void submit(event)}
      className="flex flex-col gap-4"
    >
      <div className="flex flex-col gap-1.5">
        <span id={roleLabelId} className="text-[13px]/4 font-medium">
          Role
        </span>
        <RadioGroup
          aria-labelledby={roleLabelId}
          value={chosen}
          onValueChange={(value) => {
            const next = choices.find((candidate) => candidate === value);
            if (next !== undefined) setRole(next);
          }}
        >
          {choices.map((choice) => (
            <label key={choice} className="flex items-start gap-2.5">
              <RadioGroupItem value={choice} className="mt-[3px]" />
              <span className="min-w-0">
                <span className="block">{roleName[choice]}</span>
                <span className="block text-xs/[18px] text-muted-foreground">
                  {inviteRoleLine[choice]}
                </span>
              </span>
            </label>
          ))}
        </RadioGroup>
      </div>
      {chosen === "guest" ? (
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={endDayId}>Last day of access (optional)</Label>
          <Input
            id={endDayId}
            type="date"
            min={todayInputValue()}
            value={endDay}
            onValueChange={setEndDay}
            className="w-44"
          />
        </div>
      ) : null}
      <div>
        <Button type="submit" disabled={pending}>
          Create link
        </Button>
      </div>
    </form>
  );
}

/**
 * The link just created. The server shows it only once, so this is the one
 * chance to copy it; "Done" forgets it (and then runs `onDone`: Settings ›
 * Slack › Members shows it in a dialog it closes). The main process copies
 * it, so the window never touches the clipboard.
 */
export function CreatedInvite({
  workspace,
  created,
  members,
  onDone,
}: {
  workspace: WorkspaceMembers;
  created: NonNullable<WorkspaceMembers["createdInvite"]>;
  members: MembersController;
  onDone?: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const linkId = useId();
  const usage = isSingleUseInvite(created.role, created.forSlackPerson === true)
    ? "It works once."
    : "It works many times.";

  return (
    <div className="flex flex-col gap-3 rounded-md border bg-muted/40 p-4">
      <Label htmlFor={linkId}>New {roleName[created.role].toLowerCase()} link</Label>
      <div className="flex gap-2">
        <Input
          id={linkId}
          readOnly
          value={created.link}
          spellCheck={false}
          className="font-mono text-xs"
          onFocus={(event) => event.currentTarget.select()}
        />
        <Button
          variant="outline"
          onClick={async () => {
            const done = await members.act(() =>
              window.zeke.copyInviteLink(workspace.accountId, workspace.workspaceId),
            );
            setCopied(done);
          }}
        >
          Copy link
        </Button>
      </div>
      <p className="text-xs/[18px] text-muted-foreground">
        {usage} It expires {formatDay(created.expiresAt)}
        {created.guestAccessEndsAt === null
          ? "."
          : `, and the guest's access ends ${formatDay(created.guestAccessEndsAt)}.`}
      </p>
      <p className="font-medium">
        Zeke will not show this link again. Copy it before you close it.
      </p>
      <p role="status" className="text-muted-foreground empty:hidden">
        {copied ? "Link copied." : ""}
      </p>
      <div>
        <Button
          onClick={async () => {
            await members.act(() =>
              window.zeke.dismissInviteLink(workspace.accountId, workspace.workspaceId),
            );
            onDone?.();
          }}
        >
          Done
        </Button>
      </div>
    </div>
  );
}

function InviteRow({
  invite,
  workspace,
  you,
  members,
  onResent,
  onRevoked,
}: {
  invite: Invite;
  workspace: WorkspaceMembers;
  you: Member;
  members: MembersController;
  onResent: (email: string | null) => void;
  onRevoked: () => void;
}) {
  const [resending, setResending] = useState(false);
  const resendingRef = useRef(false);
  const role = roleName[invite.role];
  const expires = formatDay(invite.expiresAt);
  const email = invite.email ?? null;
  const verb = email === null ? "Made" : "Sent";
  const canResend =
    email !== null && workspace.emailEnabled === true && canCreateInvite(you.role, invite.role);

  const resend = async () => {
    if (email === null || resendingRef.current) return;
    resendingRef.current = true;
    setResending(true);
    onResent(null);
    try {
      const ok = await members.act(() =>
        window.zeke.resendInvite(workspace.accountId, workspace.workspaceId, invite.id),
      );
      if (ok) {
        onResent(email);
      }
    } finally {
      resendingRef.current = false;
      setResending(false);
    }
  };

  return (
    <li className="flex items-center gap-3 py-2.5">
      <div className="min-w-0 flex-1">
        {email === null ? (
          <p className="font-medium">
            {role} link{invite.forSlackPerson === true ? " for someone in Slack" : ""}
          </p>
        ) : (
          <p className="flex min-w-0 items-baseline gap-2">
            <span className="truncate font-medium">{email}</span>
            <span className="shrink-0 text-xs/[18px] text-muted-foreground">{role}</span>
          </p>
        )}
        <p className="text-xs/[18px] text-muted-foreground">
          {invite.createdByName === null
            ? `${verb} by someone no longer here`
            : `${verb} by ${invite.createdByName}`}
          {` · Expires ${expires}`}
          {invite.guestAccessEndsAt === null
            ? null
            : ` · Guest access ends ${formatDay(invite.guestAccessEndsAt)}`}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {canResend ? (
          <Button variant="ghost" aria-label={`Resend invite to ${email}`} onClick={resend}>
            Resend
          </Button>
        ) : null}
        <AlertDialog>
          <AlertDialogTrigger
            render={
              <Button
                variant="ghost"
                disabled={resending}
                aria-label={
                  email === null
                    ? `Revoke the ${role.toLowerCase()} link that expires ${expires}`
                    : `Revoke the invite for ${email}`
                }
              />
            }
          >
            Revoke
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {email === null
                  ? `Revoke this ${role.toLowerCase()} link?`
                  : `Revoke the invite for ${email}?`}
              </AlertDialogTitle>
              <AlertDialogDescription>
                Nobody can join with it after this. People who already joined stay.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                action={async () => {
                  const ok = await members.act(() =>
                    window.zeke.revokeInvite(workspace.accountId, workspace.workspaceId, invite.id),
                  );
                  if (ok) onRevoked();
                  return ok;
                }}
              >
                Revoke
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </li>
  );
}
