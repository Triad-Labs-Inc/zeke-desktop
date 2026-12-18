import {
  docPresenceColorOf,
  docPresenceDarkTintPercent,
  docPresenceInitial,
  docPresenceLabel,
  docPresenceName,
  sameDocPresencePeople,
} from "@zeke/shared/docPresence";
import type { CSSProperties } from "react";
import type { DocPresencePerson } from "../../docsIpc.ts";
import { cn } from "../lib/utils.ts";
import { type DocSessionStore, useDocSessionValue } from "../lib/useDocSession.ts";

/** Faces shown at most; the label still counts everyone. */
export const maxPresenceFaces = 5;

/** Everyone in the doc of `store` but the person `userId`; renders only when that list changes. */
function useOthersHere(store: DocSessionStore, userId: string) {
  return useDocSessionValue(
    store,
    (snapshot) => snapshot.people.filter((person) => person.userId !== userId),
    sameDocPresencePeople,
  );
}

/**
 * Who else is in the open doc, at the right of the page bar (boards C1
 * and A4): a face per person, 24 round, ringed in their colour (the
 * colour of their cursor in the text), then a line naming them. Nothing
 * while nobody else is here. Renders only when that list changes.
 */
export function DocPresence({ store, userId }: { store: DocSessionStore; userId: string }) {
  const others = useOthersHere(store, userId);
  const label = docPresenceLabel(others.map((person) => docPresenceName(person.name)));
  if (label === null) {
    return null;
  }
  return (
    <div className="flex min-w-0 items-center gap-3">
      <PresenceFaces people={others} size="page" />
      <p className="truncate text-[13px]/5 text-muted-foreground">{label}</p>
    </div>
  );
}

/**
 * Who else is in an open workbook or deck, at the right of its editor's
 * header (board D23): 28 round faces side by side, without a line; the
 * screen reader reads who is here. Any editor, prose or not, may use it.
 */
export function EditorPresence({ store, userId }: { store: DocSessionStore; userId: string }) {
  const others = useOthersHere(store, userId);
  const label = docPresenceLabel(others.map((person) => docPresenceName(person.name)));
  if (label === null) {
    return null;
  }
  return (
    <div role="group" aria-label={label} className="flex shrink-0 items-center">
      <PresenceFaces people={others} size="header" />
    </div>
  );
}

/** A face per person, at most {@link maxPresenceFaces}, ringed in their colours. */
export function PresenceFaces({
  people,
  size,
}: {
  people: ReadonlyArray<DocPresencePerson>;
  /** `page`: 24 apart, a doc's page bar; `header`: 28 side by side, an editor's header. */
  size: "page" | "header";
}) {
  return (
    <ul aria-hidden="true" className={cn("flex shrink-0 items-center", size === "page" && "gap-1")}>
      {people.slice(0, maxPresenceFaces).map((person) => (
        <Face key={person.userId} person={person} size={size} />
      ))}
    </ul>
  );
}

function Face({ person, size }: { person: DocPresencePerson; size: "page" | "header" }) {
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
      className={cn(
        "flex items-center justify-center rounded-full border-2 border-(--presence-strong) bg-(--presence-tint) font-semibold dark:bg-(--presence-dark-tint)",
        size === "page"
          ? "size-6 text-[10px]/3 text-foreground"
          : "size-7 text-xs/4 text-(--presence-strong) dark:text-foreground",
      )}
    >
      {docPresenceInitial(name)}
    </li>
  );
}
