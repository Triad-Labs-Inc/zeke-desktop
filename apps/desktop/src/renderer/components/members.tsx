import {
  canChangeMemberRole,
  canCreateInvite,
  canLeaveWorkspace,
  canRemoveMember,
  canSetGuestAccessEnd,
  grantableRoles,
} from "@zeke/shared/workspacePermissions";
import { type FormEvent, type ReactNode, useEffect, useId, useMemo, useState } from "react";
import { dayInputValue, formatDay, todayInputValue } from "../lib/days.ts";
import { roleName } from "../lib/roles.ts";
import type { LiveViewEncoded, MessagesViewEncoded } from "@zeke/shared";
import { leaveUnsentWarning, unsentCountOf } from "../lib/sendQueueLine.ts";
import { type ChannelsController, channelsOf } from "../lib/useChannels.ts";
import { liveOf, type Presence, presenceOf } from "../lib/useLive.ts";
import type {
  Member,
  MembersController,
  MembersPageController,
  WorkspaceMembers,
} from "../lib/useMembers.ts";
import { type SlackController, slackOf } from "../lib/useSlack.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import {
  CandidatesProblem,
  candidatesOf,
  MessagePersonButton,
  messageableIds,
} from "./conversations.tsx";
import { InviteByEmail } from "./email-invites.tsx";
import { InviteFromSlackDialog } from "./invite-from-slack-dialog.tsx";
import { InviteLinks } from "./invite-links.tsx";
import { Notice } from "./notice.tsx";
import { PersonAvatar } from "./person-avatar.tsx";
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
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "./ui/dialog.tsx";
import { Input } from "./ui/input.tsx";
import { Label } from "./ui/label.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.tsx";

/**
 * The members page of the selected workspace: its people, each with their
 * presence dot when the live connection knows it and "Message" for those
 * the person may message, its invite links for those who may see them,
 * and Leave workspace. Who may be messaged comes from the channels view's
 * `candidates`, loaded when the page opens if the window has none.
 *
 * It draws the members view only when that view is about the workspace on
 * screen, so a view the main process has not replaced yet (just after a
 * change of selection) never shows another workspace's people. Buttons are
 * chosen with `workspacePermissions.ts`, the person's own row being the
 * actor; the server decides, and a refusal comes back as the notice.
 */
export function MembersPage({
  entry,
  members,
  channels,
  pages,
  live,
  slack,
  unsentCounts,
  unsentUnchecked,
}: {
  entry: AccountWorkspace;
  members: MembersPageController;
  channels: ChannelsController;
  pages: WorkspacePageController;
  live: LiveViewEncoded | undefined;
  slack?: SlackController;
  /** The counts of unsent messages: leaving the workspace deletes its own. */
  unsentCounts: MessagesViewEncoded["unsentCounts"] | undefined;
  /** Whether Zeke could not read this account's unsent messages (`uncheckedAccounts`). */
  unsentUnchecked: boolean;
}) {
  const peopleTitleId = useId();
  const shownLive = liveOf(live, entry);
  const candidates = candidatesOf(channels, entry);
  const messageable = useMemo(() => messageableIds(candidates), [candidates]);
  const channelsShown = channelsOf(channels, entry) !== undefined;
  const needsCandidates = channelsShown && candidates === null;
  // When the page opens on a workspace, or the channels view about it
  // arrives without the people the person may message.
  const { act } = channels;
  const accountId = entry.accountId;
  const workspaceId = entry.workspace.id;
  useEffect(() => {
    if (needsCandidates) {
      void act(() => window.zeke.loadConversationCandidates(accountId, workspaceId));
    }
  }, [needsCandidates, act, accountId, workspaceId]);
  const current = members.view?.workspace;
  const shown =
    current !== null &&
    current !== undefined &&
    current.accountId === entry.accountId &&
    current.workspaceId === entry.workspace.id
      ? current
      : undefined;

  if (shown === undefined || (shown.status === "loading" && shown.members.length === 0)) {
    return (
      <p role="status" className="text-muted-foreground">
        Loading the people in this workspace…
      </p>
    );
  }

  const you = shown.members.find((member) => member.isYou);
  const slackWorkspace =
    slack === undefined ? undefined : slackOf(slack.view, shown.accountId, shown.workspaceId);
  const canInviteFromSlack =
    you !== undefined &&
    slack !== undefined &&
    slackWorkspace?.connection?.workspace?.status === "connected" &&
    canCreateInvite(you.role, "member");
  return (
    <div className="flex flex-col gap-10">
      <section aria-labelledby={peopleTitleId} className="flex flex-col gap-3">
        <h2 id={peopleTitleId} className="font-display text-base/5 font-bold">
          People
        </h2>
        {shown.status === "unreachable" ? <CouldNotLoad members={members} /> : null}
        <CandidatesProblem entry={entry} channels={channels} />
        {shown.members.length === 0 ? null : (
          <ul aria-label="People" className="flex flex-col divide-y">
            {shown.members.map((member) => (
              <MemberRow
                key={member.userId}
                member={member}
                presence={presenceOf(shownLive, member.userId)}
                you={you}
                workspace={shown}
                workspaceName={entry.workspace.name}
                members={members}
                messageButton={
                  !member.isYou && messageable.has(member.userId) ? (
                    <MessagePersonButton
                      entry={entry}
                      person={member}
                      channels={channels}
                      pages={pages}
                    />
                  ) : null
                }
              />
            ))}
          </ul>
        )}
      </section>

      {shown.invites === null || you === undefined ? null : (
        <>
          <InviteByEmail
            key={`email:${shown.accountId}:${shown.workspaceId}`}
            workspace={shown}
            you={you}
            members={members}
            headerAction={
              canInviteFromSlack && slack !== undefined && slackWorkspace !== undefined ? (
                <InviteFromSlackDialog
                  workspace={shown}
                  slackWorkspace={slackWorkspace}
                  slack={slack}
                  members={members}
                />
              ) : undefined
            }
          />
          <InviteLinks
            key={`links:${shown.accountId}:${shown.workspaceId}`}
            workspace={shown}
            invites={shown.invites}
            you={you}
            members={members}
          />
        </>
      )}

      {you !== undefined && canLeaveWorkspace(you.role) ? (
        <LeaveWorkspace
          workspace={shown}
          workspaceName={entry.workspace.name}
          members={members}
          warning={leaveUnsentWarning(
            unsentCountOf(unsentCounts, entry.accountId, entry.workspace.id),
            unsentUnchecked,
          )}
        />
      ) : null}
    </div>
  );
}

function CouldNotLoad({ members }: { members: MembersController }) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <p role="alert">Zeke could not load the people in this workspace.</p>
      <Button
        variant="outline"
        pendingAnnouncement="Loading"
        onClick={() => members.act(() => window.zeke.refreshMembers())}
      >
        Try again
      </Button>
    </div>
  );
}

/** "Access ends 12 Dec 2026" or "Access ended …" for a guest with an end date. */
function accessLine(member: Member) {
  if (member.accessEndsAt === null) {
    return null;
  }
  const day = formatDay(member.accessEndsAt);
  return member.accessEnded ? `Access ended ${day}` : `Access ends ${day}`;
}

function MemberRow({
  member,
  presence,
  you,
  workspace,
  workspaceName,
  members,
  messageButton,
}: {
  member: Member;
  presence: Presence | undefined;
  you: Member | undefined;
  workspace: WorkspaceMembers;
  workspaceName: string;
  members: MembersController;
  /** "Message", when the person may message this member. */
  messageButton: ReactNode;
}) {
  const target = { userId: member.userId, role: member.role };
  const actor = you === undefined ? undefined : { userId: you.userId, role: you.role };
  // The roles offered: the current one, and those this actor may give.
  const roleChoices =
    actor === undefined
      ? []
      : grantableRoles.filter(
          (role) => role === member.role || canChangeMemberRole({ actor, target, newRole: role }),
        );
  const canChangeRole = roleChoices.some((role) => role !== member.role);
  const canRemove = actor !== undefined && canRemoveMember({ actor, target });
  const canSetEnd = actor !== undefined && canSetGuestAccessEnd({ actor, target });
  const access = accessLine(member);

  return (
    <li className="flex items-center gap-3 py-2.5">
      <PersonAvatar userId={member.userId} name={member.name} presence={presence} />
      <div className="min-w-0 flex-1">
        <p className="flex min-w-0 items-baseline gap-2">
          <span className="truncate font-medium">{member.name}</span>
          {member.isYou ? (
            <span className="shrink-0 text-xs/[18px] text-muted-foreground">You</span>
          ) : null}
        </p>
        <p className="truncate text-xs/[18px] text-muted-foreground">{member.email}</p>
        {access === null ? null : (
          <p
            className={
              member.accessEnded
                ? "text-xs/[18px] text-destructive"
                : "text-xs/[18px] text-muted-foreground"
            }
          >
            {access}
          </p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {messageButton}
        {canSetEnd ? (
          <AccessEndButton
            member={member}
            workspace={workspace}
            workspaceName={workspaceName}
            members={members}
          />
        ) : null}
        {canRemove ? (
          <RemoveMemberButton
            member={member}
            workspace={workspace}
            workspaceName={workspaceName}
            members={members}
          />
        ) : null}
        {canChangeRole ? (
          <Select
            value={member.role}
            onValueChange={(role) => {
              const chosen = grantableRoles.find((candidate) => candidate === role);
              if (chosen === undefined || chosen === member.role) return;
              void members.act(() =>
                window.zeke.changeMemberRole(
                  workspace.accountId,
                  workspace.workspaceId,
                  member.userId,
                  chosen,
                ),
              );
            }}
          >
            <SelectTrigger size="sm" aria-label={`Role of ${member.name}`} className="w-24">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {roleChoices.map((role) => (
                <SelectItem key={role} value={role}>
                  {roleName[role]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <span className="w-24 px-2.5 text-[13px]/4 text-muted-foreground">
            {roleName[member.role]}
          </span>
        )}
      </div>
    </li>
  );
}

function RemoveMemberButton({
  member,
  workspace,
  workspaceName,
  members,
}: {
  member: Member;
  workspace: WorkspaceMembers;
  workspaceName: string;
  members: MembersController;
}) {
  return (
    <AlertDialog>
      <AlertDialogTrigger render={<Button variant="ghost" aria-label={`Remove ${member.name}`} />}>
        Remove
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Remove {member.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            They lose access to {workspaceName} at once. They can come back only with a new invite.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            action={() =>
              members.act(() =>
                window.zeke.removeMember(workspace.accountId, workspace.workspaceId, member.userId),
              )
            }
          >
            Remove
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/**
 * Sets, changes or clears the day a guest's access ends. The day is sent as
 * the date input gives it; the main process makes it the end of that day.
 */
function AccessEndButton({
  member,
  workspace,
  workspaceName,
  members,
}: {
  member: Member;
  workspace: WorkspaceMembers;
  workspaceName: string;
  members: MembersController;
}) {
  const [open, setOpen] = useState(false);
  const [day, setDay] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const dayId = useId();
  const hasEnd = member.accessEndsAt !== null;
  // The accessible name starts with the words on the button.
  const buttonText = hasEnd ? "Change end date" : "Set end date";

  const changeOpen = (next: boolean) => {
    if (next) {
      // Each opening starts from the guest's current end date and no old problem.
      setDay(member.accessEndsAt === null ? "" : dayInputValue(member.accessEndsAt));
      setSubmitted(false);
    }
    setOpen(next);
  };

  const save = async (endDay: string | null) => {
    setSubmitted(true);
    const saved = await members.act(() =>
      window.zeke.setGuestAccessEnd(
        workspace.accountId,
        workspace.workspaceId,
        member.userId,
        endDay,
      ),
    );
    if (saved) setOpen(false);
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (day !== "") void save(day);
  };

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger
        render={<Button variant="ghost" aria-label={`${buttonText} for ${member.name}`} />}
      >
        {buttonText}
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>When access ends</DialogTitle>
          <DialogDescription className="wrap-anywhere">
            {member.name} can reach {workspaceName} until the end of the day you pick.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={dayId}>Last day</Label>
            <Input
              id={dayId}
              type="date"
              min={todayInputValue()}
              value={day}
              onValueChange={setDay}
            />
          </div>
          {submitted ? <Notice text={members.notice} /> : null}
          <DialogFooter>
            {hasEnd ? (
              <Button
                type="button"
                variant="ghost"
                className="sm:mr-auto"
                onClick={() => save(null)}
              >
                Remove end date
              </Button>
            ) : null}
            <DialogClose render={<Button variant="outline" type="button" />}>Cancel</DialogClose>
            <Button type="submit" disabled={day === ""}>
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function LeaveWorkspace({
  workspace,
  workspaceName,
  members,
  warning,
}: {
  workspace: WorkspaceMembers;
  workspaceName: string;
  members: MembersController;
  /** What leaving would delete of the unsent messages (`leaveUnsentWarning`), if anything. */
  warning: string | null;
}) {
  return (
    <div className="border-t pt-6">
      <AlertDialog>
        <AlertDialogTrigger render={<Button variant="outline" />}>
          Leave workspace
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Leave {workspaceName}?</AlertDialogTitle>
            <AlertDialogDescription>
              You lose access to it at once. To come back, you need a new invite.
              {warning === null ? null : ` ${warning}`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              action={() =>
                members.act(() =>
                  window.zeke.leaveWorkspace(workspace.accountId, workspace.workspaceId),
                )
              }
            >
              {warning === null ? "Leave" : "Leave anyway"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
