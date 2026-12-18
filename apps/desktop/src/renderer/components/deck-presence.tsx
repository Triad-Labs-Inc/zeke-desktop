import {
  docPresenceColorOf,
  docPresenceDarkTintPercent,
  docPresenceInitial,
  docPresenceLabel,
  docPresenceName,
  sameDocPresencePeople,
} from "@zeke/shared/docPresence";
import { type CSSProperties, useState } from "react";
import type { DocPresencePerson } from "../../docsIpc.ts";
import { type DeckCollaborator, slideOfPerson } from "../lib/deckPresence.ts";
import { type DocSessionStore, useDocSessionValue } from "../lib/useDocSession.ts";
import { cn } from "../lib/utils.ts";
import { maxPresenceFaces } from "./doc-presence.tsx";

const nobody: ReadonlyArray<DocPresencePerson> = [];

/**
 * Who else is in a Space deck, at the right of its header (boards B13 and
 * C19): 28 round faces side by side, ringed in each person's colour, as
 * in a workbook's header. Clicking a face goes to the slide that person
 * is on. While the deck is offline or reconnecting, the last faces seen
 * stay, faded, since who is here is unknown; nothing while nobody else is.
 */
export function DeckPresence({
  store,
  userId,
  collaborators,
  onGoToSlide,
}: {
  store: DocSessionStore;
  userId: string;
  collaborators: ReadonlyArray<DeckCollaborator>;
  onGoToSlide: (slideId: string) => void;
}) {
  const others = useDocSessionValue(
    store,
    (snapshot) => snapshot.people.filter((person) => person.userId !== userId),
    sameDocPresencePeople,
  );
  const status = useDocSessionValue(store, (snapshot) => snapshot.state?.status ?? null);
  const [lastSeen, setLastSeen] = useState(others);
  if (status === "live" && others !== lastSeen) {
    setLastSeen(others);
  }
  const away = status === "offline" || status === "connecting";
  const shown = status === "live" ? others : away ? lastSeen : nobody;
  const label = docPresenceLabel(shown.map((person) => docPresenceName(person.name)));
  if (label === null) {
    return null;
  }
  const faded = status !== "live";
  return (
    <ul
      aria-label={label}
      data-faded={faded ? "" : undefined}
      className={cn("flex shrink-0 items-center", faded && "opacity-40")}
    >
      {shown.slice(0, maxPresenceFaces).map((person) => {
        const slideId = faded ? undefined : slideOfPerson(collaborators, person.userId);
        return (
          <li key={person.userId} className="flex">
            <DeckFace
              person={person}
              onClick={slideId === undefined ? undefined : () => onGoToSlide(slideId)}
            />
          </li>
        );
      })}
    </ul>
  );
}

function DeckFace({
  person,
  onClick,
}: {
  person: DocPresencePerson;
  /** Goes to their slide; a face without one is not a button. */
  onClick: (() => void) | undefined;
}) {
  const color = docPresenceColorOf(person.userId);
  const name = docPresenceName(person.name);
  const style: CSSProperties & Record<`--${string}`, string> = {
    "--presence-strong": color.strong,
    "--presence-tint": color.tint,
    "--presence-dark-tint": `color-mix(in srgb, ${color.strong} ${docPresenceDarkTintPercent}%, transparent)`,
  };
  const className =
    "flex size-7 items-center justify-center rounded-full border-2 border-(--presence-strong) bg-(--presence-tint) text-xs/4 font-semibold text-(--presence-strong) dark:bg-(--presence-dark-tint) dark:text-foreground";
  if (onClick === undefined) {
    return (
      <span title={name} aria-label={name} style={style} className={className}>
        <span aria-hidden="true">{docPresenceInitial(name)}</span>
      </span>
    );
  }
  return (
    <button
      type="button"
      title={name}
      aria-label={`Go to ${name}'s slide`}
      onClick={onClick}
      style={style}
      className={cn(className, "focus-visible:outline-2 focus-visible:outline-ring")}
    >
      <span aria-hidden="true">{docPresenceInitial(name)}</span>
    </button>
  );
}
