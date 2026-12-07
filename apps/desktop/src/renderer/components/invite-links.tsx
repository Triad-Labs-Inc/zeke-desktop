import type { GrantableRole } from "@zeke/shared";
import { inviteLifetimeDays } from "@zeke/shared/desktopInvites";
import { canCreateInvite } from "@zeke/shared/workspacePermissions";
import { CheckIcon, CopyIcon } from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import { formatDay } from "../lib/days.ts";
import {
  expiresInWords,
  hasGuestAccessEnded,
  inviteSummaryLine,
  inviteUsageWord,
} from "../lib/inviteSummary.ts";
import { cn } from "../lib/utils.ts";
import { inviteRoleOrder, roleName } from "../lib/roles.ts";
import type { Invite, Member, MembersController, WorkspaceMembers } from "../lib/useMembers.ts";
import { GuestEndDateField } from "./guest-end-date.tsx";
import { RevokeInviteButton } from "./invite-revoke.tsx";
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
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { Input } from "./ui/input.tsx";
import { Label } from "./ui/label.tsx";
import { offTakesPointerClass } from "./ui/off-control.ts";
import { RadioGroup, RadioGroupItem } from "./ui/radio-group.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

/** What each kind of link gives, in one line under its choice. */
const inviteRoleLine: Record<GrantableRole, string> = {
  member: "Joins as a full member. The link works many times, for anyone who has it.",
  guest: "Sees only the channels they are invited to. The link works once.",
  admin: "Can invite, remove and manage people. The link works once.",
};

/**
 * The "Invite links" card of the Invite page, for the owner and admins
 * (the main process loads the links only for them): create a link, the
 * link just created shown once, and the live copyable links (not those sent
 * by email, which `email-invites.tsx` lists) with Regenerate and Revoke.
 * Regenerating swaps a link for a fresh one in one call to the server, so
 * the old one never stops working without a new one to copy. A refusal or
 * failure shows as the members notice at the top of the main area.
 */
export function InviteLinks({
  workspace,
  invites,
  you,
  members,
}: {
  workspace: WorkspaceMembers;
  /** The live links that were not sent by email (`invite.email` empty). */
  invites: ReadonlyArray<Invite>;
  you: Member;
  members: MembersController;
}) {
  const titleId = useId();
  // When the card first showed: a guest link past its end date then offers no Regenerate.
  const [shownAt] = useState(() => Date.now());

  return (
    <section
      aria-labelledby={titleId}
      className="flex flex-col gap-4 rounded-lg border border-border bg-background p-5"
    >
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
        <CreateInviteForm workspace={workspace} you={you} members={members} />
      ) : (
        <CreatedInvite
          key={workspace.createdInvite.id}
          workspace={workspace}
          created={workspace.createdInvite}
          members={members}
          revocable
        />
      )}
      <div className="flex flex-col gap-2 border-t border-border pt-4">
        <h3 className="font-medium">Live links</h3>
        {invites.length === 0 ? (
          <p className="text-muted-foreground">No live links.</p>
        ) : (
          <ul aria-label="Live links" className="flex flex-col divide-y divide-border">
            {invites.map((invite) => (
              <InviteLinkRow
                key={invite.id}
                invite={invite}
                workspace={workspace}
                canRegenerate={
                  invite.forSlackPerson !== true &&
                  canCreateInvite(you.role, invite.role) &&
                  !hasGuestAccessEnded(invite, shownAt)
                }
                // The link just made shows only once: copy it before making another.
                regenerateBlocked={workspace.createdInvite !== null}
                members={members}
              />
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

function CreateInviteForm({
  workspace,
  you,
  members,
}: {
  workspace: WorkspaceMembers;
  you: Member;
  members: MembersController;
}) {
  const choices = inviteRoleOrder.filter((role) => canCreateInvite(you.role, role));
  const [role, setRole] = useState<GrantableRole>("member");
  const [endDay, setEndDay] = useState("");
  const [pending, setPending] = useState(false);
  const roleLabelId = useId();
  const chosen = choices.includes(role) ? role : choices[0];

  if (chosen === undefined) {
    return null;
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    const guestEnd = chosen === "guest" && endDay !== "" ? endDay : null;
    try {
      await members.act(() =>
        window.zeke.createInvite(workspace.accountId, workspace.workspaceId, chosen, guestEnd),
      );
    } finally {
      setPending(false);
    }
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
        <GuestEndDateField value={endDay} disabled={pending} onChange={setEndDay} />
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
 * The link just created. The server shows it only once (it keeps only a
 * hash of the code), so this is the one chance to copy it; "Done" forgets
 * it (and then runs `onDone`: Settings › Slack › Members shows it in a
 * dialog it closes), and Revoke, when `revocable`, stops it working. The
 * main process copies it, so the window never touches the clipboard.
 */
export function CreatedInvite({
  workspace,
  created,
  members,
  onDone,
  revocable = false,
}: {
  workspace: WorkspaceMembers;
  created: NonNullable<WorkspaceMembers["createdInvite"]>;
  members: MembersController;
  onDone?: () => void;
  revocable?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  // When the card first showed: its expiry counts from then, not each render.
  const [shownAt] = useState(() => Date.now());
  const linkId = useId();
  const summary = [inviteUsageWord(created), expiresInWords(created.expiresAt, shownAt)];
  if (created.guestAccessEndsAt !== null) {
    summary.push(`Guest access ends ${formatDay(created.guestAccessEndsAt)}`);
  }

  return (
    <div
      data-created-invite=""
      className="flex flex-col gap-3 rounded-md border border-border bg-sidebar p-4"
    >
      <div className="flex items-center gap-2">
        <Label htmlFor={linkId}>New {roleName[created.role].toLowerCase()} link</Label>
        <Badge variant="tag" data-role-badge={created.role} className="bg-background">
          {roleName[created.role]}
        </Badge>
      </div>
      <div className="flex gap-2">
        <Input
          id={linkId}
          readOnly
          value={created.link}
          spellCheck={false}
          className="bg-background font-mono text-xs"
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
          {copied ? <CheckIcon aria-hidden="true" /> : <CopyIcon aria-hidden="true" />}
          {copied ? "Copied" : "Copy link"}
        </Button>
      </div>
      <p className="text-xs/[18px] text-muted-foreground">{summary.join(" · ")}</p>
      <p className="font-medium">
        Zeke will not show this link again. Copy it before you close it.
      </p>
      <p role="status" className="text-muted-foreground empty:hidden">
        {copied ? "Link copied." : ""}
      </p>
      <div className="flex items-center gap-2">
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
        {revocable ? (
          <RevokeInviteButton
            label="Revoke the new link"
            title={`Revoke this ${roleName[created.role].toLowerCase()} link?`}
            onRevoke={() =>
              members.act(() =>
                window.zeke.revokeInvite(workspace.accountId, workspace.workspaceId, created.id),
              )
            }
          />
        ) : null}
      </div>
    </div>
  );
}

function InviteLinkRow({
  invite,
  workspace,
  canRegenerate,
  regenerateBlocked,
  members,
}: {
  invite: Invite;
  workspace: WorkspaceMembers;
  canRegenerate: boolean;
  /** Whether a link just made still waits to be copied, which Regenerate would replace. */
  regenerateBlocked: boolean;
  members: MembersController;
}) {
  const role = roleName[invite.role];
  const expires = formatDay(invite.expiresAt);
  const regenerateLabel = `Regenerate the ${role.toLowerCase()} link that expires ${expires}`;
  return (
    <li className="flex items-center gap-3 py-2.5">
      <div className="min-w-0 flex-1">
        <p className="flex min-w-0 items-center gap-1.5">
          <span className="truncate font-medium">{role} link</span>
          <Badge variant="tag" data-role-badge={invite.role}>
            {role}
          </Badge>
          {invite.forSlackPerson === true ? (
            <Badge variant="tag" data-slack-person="">
              For someone in Slack
            </Badge>
          ) : null}
        </p>
        <p className="text-xs/[18px] text-muted-foreground">
          {inviteSummaryLine(invite)}
          {invite.createdByName === null
            ? " · Made by someone no longer here"
            : ` · Made by ${invite.createdByName}`}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {!canRegenerate ? null : regenerateBlocked ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  aria-label={regenerateLabel}
                  disabled
                  focusableWhenDisabled
                  className={cn(offTakesPointerClass, "data-disabled:opacity-60")}
                />
              }
            >
              Regenerate
            </TooltipTrigger>
            <TooltipContent side="bottom">Finish copying the new link first</TooltipContent>
          </Tooltip>
        ) : (
          <AlertDialog>
            <AlertDialogTrigger render={<Button variant="ghost" aria-label={regenerateLabel} />}>
              Regenerate
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Regenerate this invite link?</AlertDialogTitle>
                <AlertDialogDescription>
                  The old link will stop working and a new link will be created to copy.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction
                  action={() =>
                    members.act(() =>
                      window.zeke.regenerateInvite(
                        workspace.accountId,
                        workspace.workspaceId,
                        invite.id,
                      ),
                    )
                  }
                >
                  Regenerate
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        )}
        <RevokeInviteButton
          label={`Revoke the ${role.toLowerCase()} link that expires ${expires}`}
          title={`Revoke this ${role.toLowerCase()} link?`}
          onRevoke={() =>
            members.act(() =>
              window.zeke.revokeInvite(workspace.accountId, workspace.workspaceId, invite.id),
            )
          }
        />
      </div>
    </li>
  );
}
