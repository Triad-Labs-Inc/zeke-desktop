import type { DocRole } from "@zeke/shared";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import { useId, useState } from "react";
import type { SpaceDetailsEncoded } from "../../spacesIpc.ts";
import { roleWords } from "../lib/docShare.ts";
import {
  leaveBlockedReason,
  type MemberControls,
  memberControlsOf,
  memberRoles,
  membersInOrder,
  roleLines,
} from "../lib/spaceAccess.ts";
import {
  docsListViewOf,
  docsOfSpace,
  firstPeopleQuestion,
  memberCountLabel,
  type SpacePickPerson,
} from "../lib/spaces.ts";
import { firstNameOf } from "../lib/roster.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { useSpaceMembers } from "../lib/useSpaceMembers.ts";
import { useStillOnWorkspace } from "../lib/useStillOnWorkspace.ts";
import { cn } from "../lib/utils.ts";
import { type Confirmation, ConfirmDialog } from "./confirm-dialog.tsx";
import { RoleSelect } from "./doc-share-menu.tsx";
import { MemberPicker, PeopleNotLoaded } from "./member-picker.tsx";
import { Notice } from "./notice.tsx";
import { InitialAvatar } from "./person-avatar.tsx";
import { Button } from "./ui/button.tsx";
import {
  Dialog,
  DialogClose,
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
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

type Member = SpaceDetailsEncoded["members"][number];

/**
 * A Space's Members (board A5), opened from the Space's page bar and from
 * Share on any of its documents (`DocsController.showSpaceMembers`). One
 * role per person, for the whole Space: each row shows it, and each role's
 * menu item explains it in one line (for commenters and viewers, each
 * row's role carries its line as its description). Who can edit adds
 * people with a role and changes or removes everyone else from each row's
 * menu; commenters and viewers see the list read-only. A Space the person
 * is not in any more (removed, or it was deleted) says so, with Close
 * only. Nobody's own row has a menu: they
 * leave from the footer. Adding the first other people to a Space that
 * already holds documents asks once, saying how many they will be able to
 * open; so do removing someone and leaving. The last
 * member who can edit cannot leave (Leave is disabled, its reason the
 * tooltip), be removed or be given a lower role; the server refuses those
 * too, and its sentence shows in the dialog.
 */
export function SpaceMembersDialog({
  docs,
  people,
  onPeopleRetry,
  viewerId,
  workspaceName,
}: {
  docs: DocsController;
  people: ReadonlyArray<SpacePickPerson>;
  /** Reads the people who can be added again, when they could not be; else `null`. */
  onPeopleRetry: (() => void) | null;
  viewerId: string;
  workspaceName: string;
}) {
  const spaceId = docs.spaceMembersOf;
  return (
    <Dialog
      open={spaceId !== null}
      onOpenChange={(open) => {
        if (!open) docs.showSpaceMembers(null);
      }}
    >
      {spaceId === null ? null : (
        <MembersContent
          // Afresh for each Space: its add row and notice start over.
          key={spaceId}
          docs={docs}
          spaceId={spaceId}
          people={people}
          onPeopleRetry={onPeopleRetry}
          viewerId={viewerId}
          workspaceName={workspaceName}
        />
      )}
    </Dialog>
  );
}

function MembersContent({
  docs,
  spaceId,
  people,
  onPeopleRetry,
  viewerId,
  workspaceName,
}: {
  docs: DocsController;
  spaceId: string;
  people: ReadonlyArray<SpacePickPerson>;
  onPeopleRetry: (() => void) | null;
  viewerId: string;
  workspaceName: string;
}) {
  // Opened from a document's Share, the Space's home may not be held yet.
  const { home, failure: unreadable } = useSpaceMembers(docs.spaces, spaceId);
  const details = home?.details ?? null;
  const summary = docs.spaces.summaryOf(spaceId);
  const name = details?.name ?? summary?.name ?? "";
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const stillOnWorkspace = useStillOnWorkspace(docs.spaces.workspace);

  const documentCount = docsOfSpace(docs.workspace?.docs ?? [], spaceId).length;
  const { known: docsKnown } = docsListViewOf(docs.workspace);
  const run = async (call: () => Promise<string | null>) => {
    setBusy(true);
    setFailure(null);
    const error = await call();
    setBusy(false);
    setFailure(error);
    return error === null;
  };
  /**
   * The person left the Space: close, and leave its home if it is on
   * screen; nothing, if they switched workspace or this dialog closed
   * while leaving (the Members dialog open now may be another Space's).
   */
  const left = (onSame: () => boolean) => {
    if (!onSame()) {
      return;
    }
    docs.showSpaceMembers(null);
    if (docs.spacesPage?.kind === "space" && docs.spacesPage.spaceId === spaceId) {
      docs.showSpaces({ kind: "overview" });
    }
    docs.reload();
  };
  const askRemove = (member: Member) =>
    setConfirmation({
      title: `Remove ${member.name}?`,
      description: `${firstNameOf(member.name)} will lose access to ${
        !docsKnown
          ? "every document"
          : documentCount === 1
            ? "the 1 document"
            : `all ${documentCount} documents`
      } in ${name}, including any open right now.`,
      confirmLabel: "Remove",
      onConfirm: () => docs.spaces.removeMember(spaceId, member.userId),
    });
  const askLeave = () =>
    setConfirmation({
      title: `Leave ${name}?`,
      description: `You will lose access to its ${
        !docsKnown ? "documents" : documentCount === 1 ? "1 document" : `${documentCount} documents`
      }. A member who can edit can add you back.`,
      confirmLabel: "Leave",
      onConfirm: async () => {
        const onSame = stillOnWorkspace();
        const error = await docs.spaces.leave(spaceId);
        if (error === null) left(onSame);
        return error;
      },
    });

  const canManage = details?.role === "edit";
  const members = details === null ? [] : membersInOrder(details.members, viewerId);
  const leaveReason = details === null ? null : leaveBlockedReason(details.members, viewerId);
  return (
    <DialogContent className="gap-0 p-0 sm:max-w-[560px]">
      <DialogHeader className="gap-1 px-6 pt-5 pb-3">
        <DialogTitle>Members of {name}</DialogTitle>
        <DialogDescription className="text-sm">
          A role applies to every document in this Space.
        </DialogDescription>
      </DialogHeader>
      {home?.gone === true ? (
        <>
          <p role="status" className="px-6 pb-2 text-sm text-muted-foreground">
            You are not a member of this Space any more, or it was deleted.
          </p>
          <DialogFooter className="px-6 pt-3 pb-5">
            <DialogClose render={<Button variant="outline" type="button" />}>Close</DialogClose>
          </DialogFooter>
        </>
      ) : details === null ? (
        <p role="status" className="px-6 pb-6 text-sm text-muted-foreground">
          {unreadable ?? "Loading members…"}
        </p>
      ) : (
        <>
          {canManage ? (
            <AddRow
              details={details}
              people={people}
              workspaceName={workspaceName}
              busy={busy}
              onAdd={(userIds, role, added) =>
                run(async () => {
                  for (const userId of userIds) {
                    const error = await docs.spaces.setMember(spaceId, userId, role);
                    if (error !== null) return error;
                    added(userId);
                  }
                  return null;
                })
              }
              askFirst={
                details.members.length > 1 || (docsKnown && documentCount === 0)
                  ? null
                  : (names, add) =>
                      setConfirmation({
                        ...firstPeopleQuestion(names, docsKnown ? documentCount : null, name),
                        confirmLabel: "Add",
                        destructive: false,
                        // A refusal shows above the list, beside whoever is still picked.
                        onConfirm: () => add().then(() => null),
                      })
              }
            />
          ) : null}
          {canManage && onPeopleRetry !== null ? (
            <div className="px-6 pb-3">
              <PeopleNotLoaded onTryAgain={onPeopleRetry} />
            </div>
          ) : null}
          <p className="px-6 py-1 text-xs font-semibold text-muted-foreground">
            {memberCountLabel(details.members.length)}
          </p>
          {failure === null ? null : (
            <div className="px-6 pt-1 text-detail">
              <Notice text={failure} />
            </div>
          )}
          <ul
            aria-label="Members"
            className="flex max-h-[340px] flex-col overflow-y-auto px-4 pb-2"
          >
            {members.map((member) => (
              <MemberRow
                key={member.userId}
                member={member}
                isYou={member.userId === viewerId}
                controls={memberControlsOf(details, member, viewerId)}
                busy={busy}
                onRole={(role) =>
                  void run(() => docs.spaces.setMember(spaceId, member.userId, role))
                }
                onRemove={() => askRemove(member)}
              />
            ))}
          </ul>
          <div className="flex items-center justify-between gap-3 border-t border-border px-6 py-3.5">
            <LeaveButton reason={leaveReason} onLeave={askLeave} />
            <p className="text-detail text-muted-foreground">Members who can edit manage members</p>
          </div>
        </>
      )}
      <ConfirmDialog confirmation={confirmation} onClose={() => setConfirmation(null)} />
    </DialogContent>
  );
}

/** "Add people from <workspace>", the role they get, and Add (editors only). */
function AddRow({
  details,
  people,
  workspaceName,
  busy,
  onAdd,
  askFirst,
}: {
  details: SpaceDetailsEncoded;
  people: ReadonlyArray<SpacePickPerson>;
  workspaceName: string;
  busy: boolean;
  /** Adds them one by one, calling `added` for each the server took; whether all were. */
  onAdd: (
    userIds: ReadonlyArray<string>,
    role: DocRole,
    added: (userId: string) => void,
  ) => Promise<boolean>;
  /** Asks before `add` runs for the people named, or `null` to add them at once. */
  askFirst: ((names: ReadonlyArray<string>, add: () => Promise<void>) => void) | null;
}) {
  const [picked, setPicked] = useState<ReadonlyArray<SpacePickPerson>>([]);
  const [query, setQuery] = useState("");
  const [role, setRole] = useState<DocRole>("edit");
  const inSpace = new Set(details.members.map((member) => member.userId));
  const addable = people.filter((person) => !inSpace.has(person.userId));
  const add = async () => {
    // Each one added leaves the picked at once: a later refusal leaves only who is still to add.
    const all = await onAdd(
      picked.map((person) => person.userId),
      role,
      (userId) => setPicked((previous) => previous.filter((each) => each.userId !== userId)),
    );
    if (all) {
      setQuery("");
    }
  };
  return (
    <div className="flex gap-2 px-6 pb-3">
      <MemberPicker
        label={`Add people from ${workspaceName}`}
        placeholder={`Add people from ${workspaceName}`}
        people={addable}
        picked={picked}
        query={query}
        onQuery={setQuery}
        onPick={(person) => {
          setPicked((previous) => [...previous, person]);
          setQuery("");
        }}
        onUnpick={(userId) =>
          setPicked((previous) => previous.filter((each) => each.userId !== userId))
        }
      />
      <RoleSelect role={role} onRole={setRole} lines={roleLines} />
      <Button
        disabled={busy || picked.length === 0}
        onClick={() => {
          if (askFirst === null) {
            void add();
          } else {
            askFirst(
              picked.map((person) => person.name),
              add,
            );
          }
        }}
      >
        Add
      </Button>
    </div>
  );
}

function MemberRow({
  member,
  isYou,
  controls,
  busy,
  onRole,
  onRemove,
}: {
  member: Member;
  isYou: boolean;
  controls: MemberControls;
  busy: boolean;
  onRole: (role: DocRole) => void;
  onRemove: () => void;
}) {
  return (
    <li className="flex h-11 shrink-0 items-center gap-2.5 rounded-md px-2">
      <InitialAvatar userId={member.userId} name={member.name} size="quote" />
      <span className="min-w-0 flex-1 truncate text-sm text-foreground">
        {member.name}
        {isYou ? <span className="text-muted-foreground"> you</span> : null}
      </span>
      {controls.menu ? (
        <MemberRoleMenu
          member={member}
          controls={controls}
          disabled={busy}
          onRole={onRole}
          onRemove={onRemove}
        />
      ) : (
        <ReadOnlyRole role={member.role} />
      )}
    </li>
  );
}

/** A role without a menu: its one line shows on hover, and is read after it. */
function ReadOnlyRole({ role }: { role: DocRole }) {
  return (
    <span
      title={roleLines[role]}
      className="w-[130px] shrink-0 text-right text-sm text-muted-foreground"
    >
      {roleWords[role]}
      <span className="sr-only">, {roleLines[role]}</span>
    </span>
  );
}

/** A member's role and its menu (A5): each role with its line, then Remove from Space. */
function MemberRoleMenu({
  member,
  controls,
  disabled,
  onRole,
  onRemove,
}: {
  member: Member;
  controls: MemberControls;
  disabled: boolean;
  onRole: (role: DocRole) => void;
  onRemove: () => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="sm"
            disabled={disabled}
            aria-label={`${roleWords[member.role]}, ${member.name}`}
            className="w-[130px] shrink-0 justify-end px-1.5 font-normal"
          />
        }
      >
        {roleWords[member.role]}
        <ChevronDownIcon
          aria-hidden="true"
          strokeWidth={2.6}
          className="size-3! text-muted-foreground"
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-[296px] p-1.5">
        {memberRoles.map((role) => {
          const offered = controls.roles.includes(role);
          return (
            <DropdownMenuItem
              key={role}
              label={roleWords[role]}
              description={roleLines[role]}
              disabled={!offered}
              onClick={() => role !== member.role && onRole(role)}
              className={cn("py-[7px]", role === member.role && "bg-accent/60")}
            >
              <span className="flex-1 font-medium">{roleWords[role]}</span>
              {role === member.role ? (
                <CheckIcon aria-hidden="true" strokeWidth={2.4} className="size-3.5!" />
              ) : null}
            </DropdownMenuItem>
          );
        })}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          variant="destructive"
          disabled={!controls.canRemove}
          {...(controls.reason === null ? {} : { description: controls.reason })}
          label="Remove from Space"
          onClick={onRemove}
        >
          Remove from Space
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Leave this Space; disabled for its only editor, with the reason as its tooltip (A5). */
function LeaveButton({ reason, onLeave }: { reason: string | null; onLeave: () => void }) {
  const reasonId = useId();
  const button = (
    <button
      type="button"
      aria-disabled={reason === null ? undefined : true}
      aria-describedby={reason === null ? undefined : reasonId}
      onClick={() => {
        if (reason === null) onLeave();
      }}
      className={cn(
        "rounded-sm text-sm font-medium text-destructive focus-visible:outline-2 focus-visible:outline-ring",
        reason === null ? "hover:underline" : "cursor-not-allowed opacity-50",
      )}
    >
      Leave this Space
    </button>
  );
  if (reason === null) {
    return button;
  }
  return (
    <>
      <span id={reasonId} className="sr-only">
        {reason}
      </span>
      <Tooltip>
        <TooltipTrigger render={button} />
        <TooltipContent side="top" className="max-w-64">
          {reason}
        </TooltipContent>
      </Tooltip>
    </>
  );
}
