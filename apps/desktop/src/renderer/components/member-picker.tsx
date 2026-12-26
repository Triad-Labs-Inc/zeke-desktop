import { XIcon } from "lucide-react";
import { type KeyboardEvent, useId } from "react";
import { type SpacePickPerson, spaceMemberCandidates } from "../lib/spaces.ts";
import { useComboboxActive } from "../lib/useComboboxActive.ts";
import { cn } from "../lib/utils.ts";
import { InitialAvatar } from "./person-avatar.tsx";
import { Button } from "./ui/button.tsx";

const personKey = (person: SpacePickPerson) => person.userId;

/**
 * The chips of the people picked, then the field that finds more; its list
 * opens under it. New Space and a Space's Members (A5) share it.
 */
export function MemberPicker({
  inputId,
  label,
  placeholder = "Add people",
  people,
  picked,
  query,
  onQuery,
  onPick,
  onUnpick,
}: {
  inputId?: string;
  /** Names the field where no `<Label>` does. */
  label?: string;
  placeholder?: string;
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
            className="flex items-center gap-1.5 rounded-full bg-muted py-0.5 pr-0.5 pl-0.5 text-detail text-foreground"
          >
            <InitialAvatar userId={person.userId} name={person.name} size="xs" />
            {person.name}
            <button
              type="button"
              aria-label={`Remove ${person.name}`}
              onClick={() => onUnpick(person.userId)}
              className="-my-0.5 flex size-6 items-center justify-center rounded-full text-muted-foreground hover:bg-background hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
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
          aria-label={label}
          placeholder={placeholder}
          value={query}
          onChange={(event) => onQuery(event.target.value)}
          onKeyDown={onKeyDown}
          className="min-w-24 flex-1 bg-transparent text-sm outline-hidden placeholder:text-muted-foreground"
        />
      </div>
      {open ? (
        <ul
          id={listId}
          role="listbox"
          aria-label="People"
          className="absolute top-full left-0 z-10 mt-1 flex w-full flex-col rounded-lg border border-border bg-popover p-1.5 shadow-lg"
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
                "flex cursor-pointer items-center gap-2.5 rounded-sm px-2 py-[7px]",
                active?.userId === person.userId && "bg-muted",
              )}
            >
              <InitialAvatar userId={person.userId} name={person.name} size="quote" />
              <span className="min-w-0 truncate text-sm font-medium">{person.name}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** Why the picker finds nobody: the people who can be added could not be read. */
export function PeopleNotLoaded({ onTryAgain }: { onTryAgain: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-x-2 text-detail">
      <p className="text-muted-foreground">Zeke could not load the people you can add.</p>
      <Button type="button" variant="link" size="inline" onClick={onTryAgain}>
        Try again
      </Button>
    </div>
  );
}
