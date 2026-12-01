import type { MatchSlackPersonRequest, SlackMatchKind } from "@zeke/shared";
import { type FormEvent, type RefObject, useId, useState } from "react";
import type { MembersController } from "../lib/useMembers.ts";
import type { SlackController, SlackWorkspace } from "../lib/useSlack.ts";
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
import { RadioGroup, RadioGroupItem } from "./ui/radio-group.tsx";

type SlackPersonRow = NonNullable<SlackWorkspace["people"]>["people"][number];

/** How a match was made, under the member's name. */
export const matchWords: Record<SlackMatchKind, string> = {
  email: "Matched by email",
  account: "Connected their Slack",
  admin: "Matched by an admin",
};

/** The picker's values that are not a user id. */
const notInZeke = "not-in-zeke";
const automatic = "automatic";

/** The person's match now, as a picker value, or `null` when nothing chose one. */
const currentChoiceOf = (person: SlackPersonRow) =>
  person.match?.userId ?? (person.pinned ? notInZeke : null);

/** How the person is matched now, in words, before the admin changes it. */
const currentWordsOf = (person: SlackPersonRow) => {
  if (person.match !== null) {
    return `Now: ${person.match.name}. ${matchWords[person.match.how]}.`;
  }
  return person.pinned
    ? "Now: Not in Zeke. Set by an admin."
    : "Now: not matched to anyone in Zeke.";
};

/** A picker value as the request's choice. */
const requestOf = (choice: string): MatchSlackPersonRequest => {
  if (choice === notInZeke) return { kind: "notInZeke" };
  if (choice === automatic) return { kind: "automatic" };
  return { kind: "member", userId: choice };
};

/**
 * The match picker: the workspace's active members not matched to someone
 * else, "Not in Zeke", and, when an admin chose for this person,
 * "Match automatically", which takes that choice away. It says how the
 * person is matched now; a person nobody chose for starts with no choice,
 * and Save stays off until the choice differs from the match now. The
 * server decides; a refusal shows under the person's row with Try again.
 */
export function MatchDialog({
  person,
  view,
  slack,
  members,
  opener,
  onClose,
}: {
  person: SlackPersonRow | undefined;
  view: SlackWorkspace;
  slack: SlackController;
  members: MembersController;
  /** The row's button that opened the picker. */
  opener: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  return (
    <Dialog
      open={person !== undefined}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        className="sm:max-w-md"
        // The row stays after a match (its button reads Change), so the
        // focus goes back to the button that opened the picker.
        finalFocus={() => (opener.current?.isConnected === true ? opener.current : undefined)}
      >
        {person === undefined ? null : (
          // Keyed by the person, so each opening starts from their match.
          <MatchForm
            key={person.id}
            person={person}
            view={view}
            slack={slack}
            members={members}
            onClose={onClose}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function MatchForm({
  person,
  view,
  slack,
  members,
  onClose,
}: {
  person: SlackPersonRow;
  view: SlackWorkspace;
  slack: SlackController;
  members: MembersController;
  onClose: () => void;
}) {
  const labelId = useId();
  const nowId = useId();
  const current = currentChoiceOf(person);
  const [choice, setChoice] = useState<string | null>(current);
  const matched = new Set(view.people?.matchedUserIds ?? []);
  const workspaceMembers = members.view?.workspace;
  const candidates =
    workspaceMembers?.workspaceId === view.workspaceId &&
    workspaceMembers.accountId === view.accountId
      ? workspaceMembers.members.filter(
          (member) =>
            !member.accessEnded &&
            (!matched.has(member.userId) || member.userId === person.match?.userId),
        )
      : [];
  // Only an admin's choice can be taken away.
  const chosenByAdmin = person.pinned || person.match?.how === "admin";
  const canSave = choice !== null && choice !== current;

  const save = (event: FormEvent) => {
    event.preventDefault();
    if (choice === null || !canSave) return;
    onClose();
    void slack.act(() =>
      window.zeke.matchSlackPerson(view.accountId, view.workspaceId, person.id, requestOf(choice)),
    );
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>Match {person.name}</DialogTitle>
        <DialogDescription>
          Choose who this person is in Zeke. Their Slack messages then show as that member.
        </DialogDescription>
      </DialogHeader>
      <form onSubmit={save} className="flex flex-col gap-4">
        <p id={nowId} className="text-[13px]/[18px] text-muted-foreground">
          {currentWordsOf(person)}
        </p>
        <span id={labelId} className="sr-only">
          Member in Zeke
        </span>
        <RadioGroup
          aria-labelledby={labelId}
          aria-describedby={nowId}
          value={choice}
          onValueChange={(value) => setChoice(value ?? null)}
          className="max-h-72 overflow-y-auto"
        >
          {candidates.map((member) => (
            <label key={member.userId} className="flex items-center gap-2.5">
              <RadioGroupItem value={member.userId} />
              <span className="min-w-0 truncate">{member.name}</span>
            </label>
          ))}
          <label className="flex items-center gap-2.5">
            <RadioGroupItem value={notInZeke} />
            <span>Not in Zeke</span>
          </label>
          {chosenByAdmin ? (
            <label className="flex items-center gap-2.5">
              <RadioGroupItem value={automatic} />
              <span>Match automatically</span>
            </label>
          ) : null}
        </RadioGroup>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" type="button" />}>Cancel</DialogClose>
          <Button type="submit" disabled={!canSave}>
            Save
          </Button>
        </DialogFooter>
      </form>
    </>
  );
}
