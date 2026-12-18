import { type FormEvent, useId, useState } from "react";
import { dayInputValue, todayInputValue } from "../lib/days.ts";
import {
  afterStudioSaves,
  clearPendingDocSavesForWorkspace,
} from "../lib/studioWorkspaceSwitch.ts";
import type { Member, MembersController, WorkspaceMembers } from "../lib/useMembers.ts";
import { Notice } from "./notice.tsx";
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

/**
 * The Members page's confirmations and dialogs: Remove, a guest's end
 * date, and Leave workspace. Each is shown only to who may use it
 * (`workspacePermissions.ts`); the server decides, and a refusal comes back
 * as the members notice.
 */

export function RemoveMemberButton({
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
export function AccessEndButton({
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

export function LeaveWorkspace({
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
                  afterStudioSaves(async () => {
                    const view = await window.zeke.leaveWorkspace(
                      workspace.accountId,
                      workspace.workspaceId,
                    );
                    if (view.notice === null) {
                      clearPendingDocSavesForWorkspace(workspace.accountId, workspace.workspaceId);
                    }
                    return view;
                  }),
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
