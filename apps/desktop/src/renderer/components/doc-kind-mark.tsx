import type { DocKind } from "@zeke/shared";
import { kindLabel } from "../lib/spaces.ts";
import { cn } from "../lib/utils.ts";

/**
 * A document's kind, as the Spaces boards draw it (A1 to A3, F32a): a Doc
 * grey, Slides clay, a Sheet green, a Whiteboard yellow, the same colours as Studio's file
 * tiles. `KindIcon` is the bare icon (a sidebar row, the ⌘T list);
 * `KindTile` puts it on its tint (a Space's home, the New menu).
 */

const strokes: Record<DocKind, string> = {
  doc: "stroke-kind-doc",
  slides: "stroke-kind-slides",
  sheets: "stroke-kind-sheets",
  whiteboard: "stroke-kind-whiteboard",
};

const tiles: Record<DocKind, string> = {
  doc: "bg-kind-doc-tile",
  slides: "bg-kind-slides-tile",
  sheets: "bg-kind-sheets-tile",
  whiteboard: "bg-kind-whiteboard-tile",
};

/** The Space mark: two stacked layers. */
export function SpaceIcon({
  className,
  strokeWidth = 1.9,
}: {
  className?: string;
  strokeWidth?: number;
}) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinejoin="round"
      className={cn("shrink-0", className)}
    >
      <path d="M12 3 3 8l9 5 9-5z" />
      <path d="m3 13 9 5 9-5" />
    </svg>
  );
}

/** A kind's icon in its colour; `strokeWidth` as the board draws it at that size. */
export function KindIcon({
  kind,
  className,
  strokeWidth = 2.2,
}: {
  kind: DocKind;
  className?: string;
  strokeWidth?: number;
}) {
  return (
    <svg
      aria-hidden="true"
      data-kind={kind}
      viewBox="0 0 24 24"
      fill="none"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn("shrink-0", strokes[kind], className)}
    >
      {kind === "slides" ? (
        <>
          <rect x="3" y="4" width="18" height="13" rx="2" />
          <path d="M12 17v4M8 21h8" />
        </>
      ) : kind === "sheets" ? (
        <>
          <rect x="4" y="4" width="16" height="16" rx="2" />
          <path d="M4 10h16M4 15h16M10 4v16" />
        </>
      ) : kind === "whiteboard" ? (
        <path d="M3.5 16.5c1.6-5 3.6-9.3 5.3-8.7 2.1.7-1.9 9.4.3 9.6 1.8.2 2.9-6.6 4.7-6.2 1.4.3-.4 4.2 1 4.6 1.2.3 2.2-2.4 3.4-2.3.8.1 1 1 2.3 1" />
      ) : (
        <>
          <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
          <path d="M14 3v5h5M9 13h6M9 17h4" />
        </>
      )}
    </svg>
  );
}

type TileSize = "row" | "narrow" | "header" | "start" | "card";

const tileSizes: Record<
  TileSize,
  { readonly tile: string; readonly icon: string; readonly strokeWidth: number }
> = {
  row: { tile: "size-6 rounded-sm", icon: "size-3.5", strokeWidth: 2.2 },
  narrow: { tile: "size-7 rounded-sm", icon: "size-[15px]", strokeWidth: 2.2 },
  header: { tile: "size-7 rounded-sm", icon: "size-4", strokeWidth: 2.1 },
  start: { tile: "size-7.5 rounded-md", icon: "size-[17px]", strokeWidth: 2 },
  card: { tile: "size-8 rounded-md", icon: "size-[18px]", strokeWidth: 2 },
};

/**
 * A kind's tile: 24 with a 14 icon in a row (`size="row"`), 28 with a 15
 * icon in a narrow window's two-line row (`"narrow"`), 28 with a 16 icon
 * in an editor's header (`"header"`, D23), 30 with a 17 icon on the start
 * page (`"start"`, board 9), 32 with an 18 icon
 * in the empty Space's choices (`"card"`). It says its kind to a screen
 * reader only when `labelled`, where nothing beside it does.
 */
export function KindTile({
  kind,
  size = "row",
  labelled = false,
}: {
  kind: DocKind;
  size?: TileSize;
  labelled?: boolean;
}) {
  const { tile, icon, strokeWidth } = tileSizes[size];
  return (
    <span
      role={labelled ? "img" : undefined}
      aria-label={labelled ? kindLabel(kind) : undefined}
      aria-hidden={labelled ? undefined : true}
      className={cn("flex shrink-0 items-center justify-center", tiles[kind], tile)}
    >
      <KindIcon kind={kind} strokeWidth={strokeWidth} className={icon} />
    </span>
  );
}
