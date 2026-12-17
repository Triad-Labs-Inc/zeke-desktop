import type { DocRole } from "@zeke/shared";
import { spaceDescriptionMaxLength, spaceNameMaxLength } from "@zeke/shared/docRules";
import { XIcon } from "lucide-react";
import { type FormEvent, type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { type SpacePickPerson, spaceMemberCandidates } from "../lib/spaces.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { useComboboxActive } from "../lib/useComboboxActive.ts";
import { cn } from "../lib/utils.ts";
import { RoleSelect } from "./doc-share-menu.tsx";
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
import { Input } from "./ui/input.tsx";
import { Label } from "./ui/label.tsx";

/**
 * Create a Space (board A4): a name (Create Space stays disabled until it
 * has text), an optional description, and the first members, picked from
 * the workspace with the same kind of picker as Share, who all get the
 * one role chosen on the right (Can edit unless changed). The person
 * creating it is its editor. Create Space makes the Space and its first
 * members in one request (all or nothing) and opens the new, empty Space
 * (A3); Escape or Cancel closes with nothing made, and closing while it is
 * on its way never opens the Space it made.
 */
export function CreateSpaceDialog({
  docs,
  people,
  workspaceName,
}: {
  docs: DocsController;
  people: ReadonlyArray<SpacePickPerson>;
  workspaceName: string;
}) {
  return (
    <Dialog
      open={docs.createSpaceOpen}
      onOpenChange={(open) => {
        if (!open) docs.setCreateSpaceOpen(false);
      }}
    >
      {docs.createSpaceOpen ? (
        <CreateSpaceForm docs={docs} people={people} workspaceName={workspaceName} />
      ) : null}
    </Dialog>
  );
}

function CreateSpaceForm({
  docs,
  people,
  workspaceName,
}: {
  docs: DocsController;
  people: ReadonlyArray<SpacePickPerson>;
  workspaceName: string;
}) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [picked, setPicked] = useState<ReadonlyArray<SpacePickPerson>>([]);
  const [query, setQuery] = useState("");
  const [role, setRole] = useState<DocRole>("edit");
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const nameId = useId();
  const descriptionId = useId();
  const membersId = useId();
  const blocked = pending || name.trim() === "";
  // The form unmounts when the dialog closes: an answer after that opens nothing.
  const closed = useRef(false);
  useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
    };
  }, []);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (blocked) {
      return;
    }
    setPending(true);
    setFailure(null);
    const created = await docs.spaces.createSpace({
      name: name.trim(),
      description: description.trim() === "" ? null : description,
      memberIds: picked.map((person) => person.userId),
      role,
    });
    if (closed.current) {
      return;
    }
    setPending(false);
    if (!created.ok) {
      setFailure(created.error);
      return;
    }
    docs.setCreateSpaceOpen(false);
    docs.showSpaces({ kind: "space", spaceId: created.space.id });
  };

  return (
    <DialogContent className="gap-0 p-0 sm:max-w-[520px]">
      <form onSubmit={(event) => void submit(event)} className="flex flex-col">
        <DialogHeader className="gap-1 px-6 pt-5 pb-1">
          <DialogTitle className="font-display text-xl/7 font-bold tracking-[-0.01em]">
            Create a Space
          </DialogTitle>
          <DialogDescription className="text-sm/5">
            A shared place for docs, slides and sheets. Everyone you add gets one role for
            everything in it.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-4 px-6 py-4">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={nameId} className="text-[13px]/[18px] font-semibold">
              Name
            </Label>
            <Input
              id={nameId}
              autoFocus
              value={name}
              maxLength={spaceNameMaxLength}
              onValueChange={setName}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={descriptionId} className="text-[13px]/[18px] font-semibold">
              Description <span className="font-normal text-muted-foreground">optional</span>
            </Label>
            <Input
              id={descriptionId}
              value={description}
              placeholder="What is this Space for?"
              maxLength={spaceDescriptionMaxLength}
              onValueChange={setDescription}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={membersId} className="text-[13px]/[18px] font-semibold">
              Members
            </Label>
            <div className="flex gap-2">
              <MemberPicker
                inputId={membersId}
                people={people}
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
              <RoleSelect role={role} onRole={setRole} />
            </div>
            <p className="text-[13px]/[18px] text-muted-foreground">
              Only people in {workspaceName}. You can change roles later in Members.
            </p>
          </div>
          <Notice text={failure} />
        </div>
        <DialogFooter className="px-6 pt-3 pb-5">
          <DialogClose render={<Button variant="outline" type="button" />}>Cancel</DialogClose>
          <Button type="submit" disabled={blocked}>
            Create Space
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

const personKey = (person: SpacePickPerson) => person.userId;

/** The chips of the people picked, then the field that finds more; its list opens under it. */
function MemberPicker({
  inputId,
  people,
  picked,
  query,
  onQuery,
  onPick,
  onUnpick,
}: {
  inputId: string;
  people: ReadonlyArray<SpacePickPerson>;
  picked: ReadonlyArray<SpacePickPerson>;
  query: string;
  onQuery: (query: string) => void;
  onPick: (person: SpacePickPerson) => void;
  onUnpick: (userId: string) => void;
}) {
  const listId = useId();
  const candidates = spaceMemberCandidates(
    people,
    query,
    picked.map((person) => person.userId),
  );
  const { active, setActiveKey, onKey } = useComboboxActive(candidates, personKey);
  const open = candidates.length > 0;
  // Escape clears the words first; the next one closes the dialog.
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (onKey(event, { open, query, onPick, onQuery })) {
      return;
    }
    if (event.key === "Backspace" && query === "" && picked.length > 0) {
      const last = picked.at(-1);
      if (last !== undefined) onUnpick(last.userId);
    }
  };
  return (
    <div className="relative flex min-w-0 flex-1">
      <div className="flex min-h-[34px] min-w-0 flex-1 flex-wrap items-center gap-1.5 rounded-md border border-border px-2 py-[5px] focus-within:border-foreground">
        {picked.map((person) => (
          <span
            key={person.userId}
            className="flex items-center gap-1.5 rounded-full bg-muted py-0.5 pr-1 pl-0.5 text-[13px]/[18px] text-foreground"
          >
            <InitialAvatar userId={person.userId} name={person.name} size="xs" />
            {person.name}
            <button
              type="button"
              aria-label={`Remove ${person.name}`}
              onClick={() => onUnpick(person.userId)}
              className="flex size-4 items-center justify-center rounded-full text-muted-foreground hover:bg-background hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            >
              <XIcon aria-hidden="true" className="size-3" />
            </button>
          </span>
        ))}
        <input
          id={inputId}
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={open && active !== null ? `${listId}-${active.userId}` : undefined}
          placeholder="Add people"
          value={query}
          onChange={(event) => onQuery(event.target.value)}
          onKeyDown={onKeyDown}
          className="min-w-24 flex-1 bg-transparent text-sm/5 outline-hidden placeholder:text-muted-foreground"
        />
      </div>
      {open ? (
        <ul
          id={listId}
          role="listbox"
          aria-label="People"
          className="absolute top-full left-0 z-10 mt-1 flex w-full flex-col rounded-[10px] border border-border bg-popover p-1.5 shadow-lg"
        >
          {candidates.map((person) => (
            <li
              key={person.userId}
              id={`${listId}-${person.userId}`}
              role="option"
              aria-selected={active?.userId === person.userId}
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => setActiveKey(person.userId)}
              onClick={() => onPick(person)}
              className={cn(
                "flex cursor-pointer items-center gap-2.5 rounded-[7px] px-2 py-[7px]",
                active?.userId === person.userId && "bg-muted",
              )}
            >
              <InitialAvatar userId={person.userId} name={person.name} size="quote" />
              <span className="min-w-0 truncate text-sm/5 font-medium">{person.name}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
