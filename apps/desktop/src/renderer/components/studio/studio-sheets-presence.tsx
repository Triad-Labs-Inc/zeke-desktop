import { docPresenceDarkTintPercent, docPresenceFlagColor } from "@zeke/shared/docPresence";
import type { CSSProperties } from "react";
import type { CellPresenceMark, SheetPresencePerson } from "../../lib/sheetsPresence.ts";

/**
 * Other people in a workbook's grid (board D23): their selection as a 2 px
 * frame in their colour with a name tag at its top right ("· typing" while
 * they type in it), and dots on the sheet tabs of who is on each sheet.
 * Only drawn; nothing here can be clicked.
 */

/** The width of a collaborator's frame, in pixels. */
const frameWidth = 2;

/** A collaborator's light fill over their range: a share of their colour, readable in both themes. */
const fillPercent = 12;

/** The frames (and name tags) of the people whose selection covers one cell, inside its `td`. */
export function SheetCellPresence({ marks }: { marks: ReadonlyArray<CellPresenceMark> }) {
  return marks.map((mark) => {
    const { strong } = mark.collaborator.color;
    const edge = (on: boolean) => (on ? `${frameWidth}px solid ${strong}` : undefined);
    const frame: CSSProperties = {
      borderTop: edge(mark.top),
      borderRight: edge(mark.right),
      borderBottom: edge(mark.bottom),
      borderLeft: edge(mark.left),
      backgroundColor:
        mark.typing === null
          ? `color-mix(in srgb, ${strong} ${fillPercent}%, transparent)`
          : undefined,
    };
    return (
      <span key={mark.collaborator.connectionId} aria-hidden="true">
        <span
          data-testid="sheet-presence-frame"
          className="pointer-events-none absolute inset-0"
          style={frame}
        />
        {mark.tag ? (
          <span
            data-testid="sheet-presence-tag"
            className="pointer-events-none absolute top-0 z-10 rounded-tr-[4px] rounded-b-[4px] px-1.5 py-px text-xs font-semibold whitespace-nowrap text-white"
            style={{
              left: `calc(100% - ${frameWidth}px)`,
              backgroundColor: docPresenceFlagColor(mark.collaborator.color),
            }}
          >
            {mark.typing === null ? mark.collaborator.name : `${mark.collaborator.name} · typing`}
          </span>
        ) : null}
      </span>
    );
  });
}

/** What someone else is typing into a cell, in place of its value, with their caret. */
export function SheetCellTyping({ value }: { value: string }) {
  return (
    <span data-testid="sheet-presence-typing" className="block truncate font-mono">
      {value}
      <span aria-hidden="true" className="animate-pulse">
        |
      </span>
    </span>
  );
}

/** A column header's tint for someone whose selection spans it: their light colour. */
export function columnPresenceStyle(color: {
  readonly strong: string;
  readonly tint: string;
}): CSSProperties & Record<`--${string}`, string> {
  return {
    "--presence-strong": color.strong,
    "--presence-tint": color.tint,
    "--presence-dark-tint": `color-mix(in srgb, ${color.strong} ${docPresenceDarkTintPercent}%, transparent)`,
  };
}

/** The classes that use {@link columnPresenceStyle}'s colours. */
export const columnPresenceClassName =
  "bg-(--presence-tint) text-(--presence-strong) dark:bg-(--presence-dark-tint)";

/** "Priya Raman is on this sheet", "Priya Raman and Jonah Okafor are on this sheet", … */
export const sheetTabPresenceLabel = (people: ReadonlyArray<SheetPresencePerson>): string => {
  const names = people.map((person) => person.name);
  const last = names.at(-1) ?? "";
  return names.length <= 1
    ? `${last} is on this sheet`
    : `${names.slice(0, -1).join(", ")} and ${last} are on this sheet`;
};

/** Dots on a sheet's tab, one per person on it, in their colours; nothing for nobody. */
export function SheetTabPresenceDots({
  people,
}: {
  people: ReadonlyArray<SheetPresencePerson> | undefined;
}) {
  if (people === undefined || people.length === 0) {
    return null;
  }
  const label = sheetTabPresenceLabel(people);
  return (
    <span role="img" aria-label={label} title={label} className="mr-2 inline-flex shrink-0">
      {people.slice(0, 5).map((person) => (
        <span
          key={person.userId}
          className="size-2 rounded-full"
          style={{ backgroundColor: person.color.strong }}
        />
      ))}
    </span>
  );
}
