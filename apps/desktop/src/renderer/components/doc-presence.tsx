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
import { useNarrowEditor } from "../lib/useNarrowWindow.ts";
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

/** A face that is a button: its label, and its click for those who have one. */
export interface PresencePick {
  readonly label: (name: string) => string;
  /** `undefined` for someone with nowhere to go: their face is not a button. */
  readonly of: (userId: string) => (() => void) | undefined;
}

const nobody: ReadonlyArray<DocPresencePerson> = [];

/**
 * Who else is in an open workbook or deck, at the right of its editor's
 * header (board D23): 28 round faces side by side, without a line; the
 * screen reader reads who is here. Any editor, prose or not, may use it.
 * With `fadeWhileAway` (a deck, C19), the last faces seen stay, faded and
 * never buttons, while the doc is offline or reconnecting, since who is
 * here is unknown; with `pick` a face is a button (B13).
 */
export function EditorPresence({
  store,
  userId,
  fadeWhileAway = false,
  pick,
}: {
  store: DocSessionStore;
  userId: string;
  fadeWhileAway?: boolean;
  pick?: PresencePick;
}) {
  const others = useOthersHere(store, userId);
  const status = useDocSessionValue(store, (snapshot) => snapshot.state?.status ?? null);
  const [lastSeen, setLastSeen] = useState(others);
  if (fadeWhileAway && status === "live" && others !== lastSeen) {
    setLastSeen(others);
  }
  const away = fadeWhileAway && (status === "offline" || status === "connecting");
  const shown = !fadeWhileAway || status === "live" ? others : away ? lastSeen : nobody;
  const label = docPresenceLabel(shown.map((person) => docPresenceName(person.name)));
  // A narrow window folds the faces to the first and +N (F31a); the label still names everyone.
  const collapsed = useNarrowEditor() && shown.length > 1;
  if (label === null) {
    return null;
  }
  if (collapsed) {
    const [first, ...rest] = shown;
    const restNames = rest.map((person) => docPresenceName(person.name)).join(", ");
    return (
      <ul
        aria-label={label}
        data-faded={away ? "" : undefined}
        data-testid="presence-collapsed"
        className={cn(
          "flex shrink-0 items-center gap-1 rounded-full bg-muted py-0.5 pr-2 pl-0.5",
          away && "opacity-40",
        )}
      >
        {first === undefined ? null : (
          <li className="flex">
            <PickableFace
              person={first}
              pick={away || (!fadeWhileAway && pick === undefined) ? undefined : pick}
              small
            />
          </li>
        )}
        <li title={restNames} className="text-xs/4 font-semibold text-muted-foreground">
          <span aria-hidden="true">+{rest.length}</span>
          <span className="sr-only">Also here: {restNames}</span>
        </li>
      </ul>
    );
  }
  if (!fadeWhileAway && pick === undefined) {
    return (
      <div role="group" aria-label={label} className="flex shrink-0 items-center">
        <PresenceFaces people={shown} size="header" />
      </div>
    );
  }
  return (
    <ul
      aria-label={label}
      data-faded={away ? "" : undefined}
      className={cn("flex shrink-0 items-center", away && "opacity-40")}
    >
      {shown.slice(0, maxPresenceFaces).map((person) => (
        <li key={person.userId} className="flex">
          <PickableFace person={person} pick={away ? undefined : pick} />
        </li>
      ))}
    </ul>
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

const faceStyle = (person: DocPresencePerson): CSSProperties & Record<`--${string}`, string> => {
  const color = docPresenceColorOf(person.userId);
  return {
    "--presence-strong": color.strong,
    "--presence-tint": color.tint,
    "--presence-dark-tint": `color-mix(in srgb, ${color.strong} ${docPresenceDarkTintPercent}%, transparent)`,
  };
};

const faceClass =
  "flex items-center justify-center rounded-full border-2 border-(--presence-strong) bg-(--presence-tint) font-semibold dark:bg-(--presence-dark-tint)";
const headerFaceClass = "size-7 text-xs/4 text-(--presence-strong) dark:text-foreground";

function Face({ person, size }: { person: DocPresencePerson; size: "page" | "header" }) {
  const name = docPresenceName(person.name);
  return (
    <li
      title={name}
      style={faceStyle(person)}
      className={cn(
        faceClass,
        size === "page" ? "size-6 text-[10px]/3 text-foreground" : headerFaceClass,
      )}
    >
      {docPresenceInitial(name)}
    </li>
  );
}

/** A header face read on its own: a button where `pick` gives it a click, else an image. */
function PickableFace({
  person,
  pick,
  small = false,
}: {
  person: DocPresencePerson;
  pick: PresencePick | undefined;
  /** 22 round, the one face a narrow window shows (F31a). */
  small?: boolean;
}) {
  const name = docPresenceName(person.name);
  const onClick = pick?.of(person.userId);
  const className = cn(faceClass, headerFaceClass, small && "size-[22px] text-[10px]/3");
  if (pick === undefined || onClick === undefined) {
    return (
      <span
        role="img"
        title={name}
        aria-label={name}
        style={faceStyle(person)}
        className={className}
      >
        <span aria-hidden="true">{docPresenceInitial(name)}</span>
      </span>
    );
  }
  return (
    <button
      type="button"
      title={name}
      aria-label={pick.label(name)}
      onClick={onClick}
      style={faceStyle(person)}
      className={cn(className, "focus-visible:outline-2 focus-visible:outline-ring")}
    >
      <span aria-hidden="true">{docPresenceInitial(name)}</span>
    </button>
  );
}
