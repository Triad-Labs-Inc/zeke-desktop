import {
  docPresenceColorOf,
  docPresenceDarkTintPercent,
  docPresenceName,
} from "@zeke/shared/docPresence";
import type { CSSProperties } from "react";
import type { DocPresencePerson } from "../../docsIpc.ts";
import { type DocSessionStore, samePeople, useDocSessionValue } from "../lib/useDocSession.ts";

/** Faces shown at most; the label still counts everyone. */
export const maxPresenceFaces = 5;

/**
 * "Priya is here", "Priya and Jonah are here", "Priya, Jonah and Alex are
 * here", "Priya, Jonah and 3 others are here"; `null` for nobody.
 */
export function presenceLabelOf(names: ReadonlyArray<string>): string | null {
  const [first, second, third] = names;
  if (first === undefined) {
    return null;
  }
  if (second === undefined) {
    return `${first} is here`;
  }
  if (third === undefined) {
    return `${first} and ${second} are here`;
  }
  if (names.length === 3) {
    return `${first}, ${second} and ${third} are here`;
  }
  return `${first}, ${second} and ${names.length - 2} others are here`;
}

/** The first letter of a name, as a face shows it. */
const initialOf = (name: string) => Array.from(name)[0]?.toLocaleUpperCase() ?? "?";

/**
 * Who else is in the open doc, at the right of the page bar (boards C1
 * and A4): a face per person, 24 round, ringed in their colour (the
 * colour of their cursor in the text), then a line naming them. Nothing
 * while nobody else is here. Renders only when that list changes.
 */
export function DocPresence({ store, userId }: { store: DocSessionStore; userId: string }) {
  const others = useDocSessionValue(
    store,
    (snapshot) => snapshot.people.filter((person) => person.userId !== userId),
    samePeople,
  );
  const label = presenceLabelOf(others.map((person) => docPresenceName(person.name)));
  if (label === null) {
    return null;
  }
  return (
    <div className="flex min-w-0 items-center gap-3">
      <ul aria-hidden="true" className="flex shrink-0 items-center gap-1">
        {others.slice(0, maxPresenceFaces).map((person) => (
          <Face key={person.userId} person={person} />
        ))}
      </ul>
      <p className="truncate text-[13px]/5 text-muted-foreground">{label}</p>
    </div>
  );
}

function Face({ person }: { person: DocPresencePerson }) {
  const color = docPresenceColorOf(person.userId);
  const name = docPresenceName(person.name);
  const style: CSSProperties & Record<`--${string}`, string> = {
    "--presence-strong": color.strong,
    "--presence-tint": color.tint,
    "--presence-dark-tint": `color-mix(in srgb, ${color.strong} ${docPresenceDarkTintPercent}%, transparent)`,
  };
  return (
    <li
      title={name}
      style={style}
      className="flex size-6 items-center justify-center rounded-full border-2 border-(--presence-strong) bg-(--presence-tint) text-[10px]/3 font-semibold text-foreground dark:bg-(--presence-dark-tint)"
    >
      {initialOf(name)}
    </li>
  );
}
