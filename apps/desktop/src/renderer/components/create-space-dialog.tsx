import type { DocRole } from "@zeke/shared";
import { spaceNameMaxLength } from "@zeke/shared/docRules";
import { LockIcon } from "lucide-react";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import type { SpacePickPerson } from "../lib/spaces.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { RoleSelect } from "./doc-share-menu.tsx";
import { MemberPicker, PeopleNotLoaded } from "./member-picker.tsx";
import { Notice } from "./notice.tsx";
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
 * New Space (board 15): a name (Create stays disabled until it has text)
 * and, if the person likes, people. There is no "private or shared?": with
 * nobody added the Space is just theirs. People picked all get one role,
 * chosen beside them once there are any (Can edit unless changed). Create
 * makes the Space and its first members in one request (all or nothing) and
 * opens the new, empty Space (A3); Escape or Cancel closes with nothing
 * made, and closing while it is on its way never opens the Space it made.
 */
export function CreateSpaceDialog({
  docs,
  people,
  onPeopleRetry,
}: {
  docs: DocsController;
  people: ReadonlyArray<SpacePickPerson>;
  /** Reads the people who can be added again, when they could not be; else `null`. */
  onPeopleRetry: (() => void) | null;
}) {
  return (
    <Dialog
      open={docs.createSpaceOpen}
      onOpenChange={(open) => {
        if (!open) docs.setCreateSpaceOpen(false);
      }}
    >
      {docs.createSpaceOpen ? (
        <CreateSpaceForm docs={docs} people={people} onPeopleRetry={onPeopleRetry} />
      ) : null}
    </Dialog>
  );
}

function CreateSpaceForm({
  docs,
  people,
  onPeopleRetry,
}: {
  docs: DocsController;
  people: ReadonlyArray<SpacePickPerson>;
  /** Reads the people who can be added again, when they could not be; else `null`. */
  onPeopleRetry: (() => void) | null;
}) {
  const [name, setName] = useState(docs.createSpaceName);
  const nameInput = useRef<HTMLInputElement>(null);
  const [picked, setPicked] = useState<ReadonlyArray<SpacePickPerson>>([]);
  const [query, setQuery] = useState("");
  const [role, setRole] = useState<DocRole>("edit");
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const nameId = useId();
  const peopleId = useId();
  const blocked = pending || name.trim() === "";
  // A suggested name is there to be typed over.
  useEffect(() => nameInput.current?.select(), []);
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
      description: null,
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
    <DialogContent
      className="sm:max-w-[480px]"
      showCloseButton={false}
      initialFocus={() => nameInput.current}
    >
      <form onSubmit={(event) => void submit(event)} className="flex flex-col gap-5">
        <DialogHeader>
          <DialogTitle>New Space</DialogTitle>
        </DialogHeader>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={nameId} className="text-detail font-semibold">
            Name
          </Label>
          <Input
            ref={nameInput}
            id={nameId}
            value={name}
            maxLength={spaceNameMaxLength}
            onValueChange={setName}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={peopleId} className="text-detail font-semibold">
            People
          </Label>
          <div className="flex gap-2">
            <MemberPicker
              inputId={peopleId}
              placeholder={picked.length === 0 ? "Add people, or leave it empty" : "Add people"}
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
            {picked.length === 0 ? null : <RoleSelect role={role} onRole={setRole} />}
          </div>
          {onPeopleRetry === null ? null : <PeopleNotLoaded onTryAgain={onPeopleRetry} />}
          <DialogDescription className="flex items-center gap-1.5 text-detail">
            {picked.length === 0 ? (
              <>
                <LockIcon aria-hidden="true" strokeWidth={2} className="size-[13px] shrink-0" />
                Just you for now. You can add people any time.
              </>
            ) : (
              "Their role is for everything in this Space. You can change it any time."
            )}
          </DialogDescription>
        </div>
        <Notice text={failure} />
        <DialogFooter>
          <DialogClose render={<Button variant="outline" type="button" />}>Cancel</DialogClose>
          <Button type="submit" disabled={blocked}>
            Create
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}
