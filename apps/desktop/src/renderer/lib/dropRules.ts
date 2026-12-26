import { hasOrder } from "@zeke/shared/docOrder";
import { docTitleOf, isSharedByYou } from "./docsSidebar.ts";
import {
  docOf,
  type DocPlace,
  homeName,
  itemsOfPlace,
  type PlacedRef,
  type PlaceLists,
  placeName,
  placeOfItem,
  planMove,
  planSpaceMove,
  sameHome,
  samePlace,
  sameRef,
  spaceOf,
  spacesInOrder,
  withEdits,
} from "./arrangedPlaces.ts";

/**
 * What can be dropped where in Spaces, and what each place says about it,
 * plain and pure: one answer for the pointer, the keys and the menus. The
 * server decides again; these choose what is offered.
 *
 * - A doc goes anywhere in its own home (Personal, or a Space the person
 *   can edit) at once. Into another home only its owner takes it, only
 *   where they can edit, and it asks first unless nobody else can open the
 *   doc before or after ({@link DropVerdict}).
 * - A folder moves among the items at the top of its own home.
 * - A Space moves in the person's own list, below Personal.
 * - Files of the computer go wherever a new document can, offline too: the
 *   document is made once the server is back, on another try.
 */

/** What is being moved. */
export type Dragged = PlacedRef | { readonly kind: "space"; readonly id: string };

/** Files of the computer over the window: how many, `0` when the system does not say. */
export interface HeldFiles {
  readonly kind: "files";
  readonly count: number;
}

/** What is over a place, from this window or from outside it. */
export type Held = Dragged | HeldFiles;

/** Where it would land. */
export type DropSpot =
  /** In the place, on top: on a folder's, a Space's or Personal's own row. */
  | { readonly kind: "into"; readonly place: DocPlace }
  /** Right after an item of the place, or on top with `null`: a line between two rows. */
  | { readonly kind: "after"; readonly place: DocPlace; readonly after: PlacedRef | null }
  /** Right after a Space in the list, or first, below Personal, with `null`. */
  | { readonly kind: "after-space"; readonly after: string | null };

export type DropVerdict =
  /** It cannot go there: the sentence that says why. */
  | { readonly kind: "refused"; readonly reason: string }
  /** It is there already. */
  | { readonly kind: "stays" }
  /** It goes there at once. */
  | { readonly kind: "goes" }
  /**
   * Into another home, and as far as the lists know only the person can open
   * the doc before and after: the server says so first (`onlyYouAcross.ts`),
   * else it asks.
   */
  | { readonly kind: "checks"; readonly to: DocPlace }
  /** Who can open the doc changes: ask before moving it to this Space, or to Personal. */
  | { readonly kind: "asks"; readonly to: DocPlace };

/** The lists, and why nothing can be arranged now, or `null`. */
export interface DropContext {
  readonly lists: PlaceLists;
  readonly blocked: string | null;
}

export const dropSentences = {
  offline: "You are offline. You can move things once you are back.",
  loading: "Your docs are still loading. Try again in a moment.",
  gone: "This is not here any more.",
  folderInFolder: "A folder can't go inside another folder.",
} as const;

const refused = (reason: string): DropVerdict => ({ kind: "refused", reason });

/** Whether the person arranges the place's home: Personal is theirs, a Space its editors'. */
export const canArrange = (lists: PlaceLists, place: DocPlace) =>
  place.kind === "personal" || spaceOf(lists, place.spaceId)?.role === "edit";

/** Why nothing can be put in the place, or `null` when it can: the same for a doc and a new file. */
export function whyNotInto(lists: PlaceLists, place: DocPlace): string | null {
  if (place.kind === "personal") return null;
  const space = spaceOf(lists, place.spaceId);
  if (space === undefined) return dropSentences.gone;
  return space.role === "edit"
    ? null
    : `You can only ${space.role === "comment" ? "comment in" : "view"} ${space.name}.`;
}

/** Whether the lists have the person alone in the place's home. */
const isAloneIn = (lists: PlaceLists, place: DocPlace) =>
  place.kind === "personal" || (spaceOf(lists, place.spaceId)?.memberCount ?? 2) <= 1;

/** Whether `dragged` can be picked up at all: arranged where it is, or taken out by its owner. */
export function canDrag({ lists, blocked }: DropContext, dragged: Dragged): boolean {
  if (blocked !== null) return false;
  if (dragged.kind === "space") {
    return spaceOf(lists, dragged.id) !== undefined && hasOrder(lists.spaces);
  }
  const place = placeOfItem(lists, dragged);
  if (place === null) return false;
  if (dragged.kind === "folder") {
    const folders =
      place.kind === "personal" ? lists.folders : spaceOf(lists, place.spaceId)?.folders;
    return canArrange(lists, place) && hasOrder(folders ?? []);
  }
  const doc = docOf(lists, dragged.id);
  return doc?.position !== undefined && (doc.isOwner || canArrange(lists, place));
}

export function dropOn(context: DropContext, dragged: Held, spot: DropSpot): DropVerdict {
  const { lists, blocked } = context;
  if (dragged.kind === "files") {
    if (spot.kind === "after-space") return { kind: "stays" };
    const whyNot = whyNotInto(lists, spot.place);
    return whyNot === null ? { kind: "goes" } : refused(whyNot);
  }
  if (blocked !== null) return refused(blocked);
  if (dragged.kind === "space") {
    if (spot.kind !== "after-space") return { kind: "stays" };
    return spot.after === dragged.id
      ? { kind: "stays" }
      : verdictOf(planSpaceMove(lists, dragged.id, spot.after));
  }
  if (spot.kind === "after-space") return { kind: "stays" };
  const from = placeOfItem(lists, dragged);
  if (from === null) return refused(dropSentences.gone);
  const { place } = spot;
  if (dragged.kind === "folder") {
    if (!sameHome(from, place)) {
      return refused(`A folder stays in ${homeName(lists, from)}. Move its docs instead.`);
    }
    if (place.folderId !== null) {
      return place.folderId === dragged.id
        ? { kind: "stays" }
        : refused(dropSentences.folderInFolder);
    }
  }
  const whyNot = whyNotInto(lists, place);
  if (sameHome(from, place)) {
    if (whyNot !== null) return refused(whyNot);
    // On its own place's row, or beside itself: nothing to do.
    if (spot.kind === "into") {
      return samePlace(from, place)
        ? { kind: "stays" }
        : verdictOf(planMove(lists, dragged, place, null));
    }
    return sameRef(spot.after, dragged)
      ? { kind: "stays" }
      : verdictOf(planMove(lists, dragged, place, spot.after));
  }
  const doc = docOf(lists, dragged.id);
  if (doc === undefined) return refused(dropSentences.gone);
  if (!doc.isOwner) {
    return refused(`Only ${doc.ownerName} can move this out of ${homeName(lists, from)}.`);
  }
  if (whyNot !== null) return refused(whyNot);
  return !isSharedByYou(doc) && isAloneIn(lists, from) && isAloneIn(lists, place)
    ? { kind: "checks", to: place }
    : { kind: "asks", to: place };
}

const verdictOf = (plan: ReturnType<typeof planMove>): DropVerdict =>
  plan === "changed"
    ? refused(dropSentences.gone)
    : plan === null
      ? { kind: "stays" }
      : { kind: "goes" };

/**
 * Where a drop shows: at the row's upper or lower edge, on the row itself,
 * or below the open folder the row is in or is.
 */
export type RowZone = "before" | "on" | "after" | "below";

/**
 * The zone at `ratio` of a row's height, from 0 at its top. A row that takes
 * things in keeps its middle half for that; any other is split in two.
 */
export const rowZone = (ratio: number, takesIn: boolean): Exclude<RowZone, "below"> =>
  takesIn
    ? ratio < 0.25
      ? "before"
      : ratio > 0.75
        ? "after"
        : "on"
    : ratio < 0.5
      ? "before"
      : "after";

/** A row of a place, as its list shows it. */
export interface DropRow {
  readonly place: DocPlace;
  readonly item: PlacedRef;
  /** The item right above it in the place, shown or behind "N more"; `null` for the first. */
  readonly previous: PlacedRef | null;
  /** A folder that shows its docs under its row. */
  readonly open?: boolean;
  /** The row of the folder it is in; none at the top. */
  readonly folder?: DropRow;
}

/** Whether the row takes `dragged` in: a folder takes docs, and files that become one. */
export const takesIn = (row: DropRow, dragged: Held) =>
  row.item.kind === "folder" && (dragged.kind === "doc" || dragged.kind === "files");

/** Where a drop on `zone` of the row lands. */
export function spotOnRow(row: DropRow, zone: Exclude<RowZone, "below">): DropSpot {
  const inside: DocPlace = { ...row.place, folderId: row.item.id };
  if (zone === "on") return { kind: "into", place: inside };
  if (zone === "before") return { kind: "after", place: row.place, after: row.previous };
  // Under an open folder's row its first doc follows: the line there is inside it.
  return row.open === true
    ? { kind: "after", place: inside, after: null }
    : { kind: "after", place: row.place, after: row.item };
}

/** Right after the folder whose row it is, below everything in it. */
export const spotBelow = (row: DropRow): DropSpot => ({
  kind: "after",
  place: row.place,
  after: row.item,
});

/**
 * Where `dragged` lands at `ratio` of the row's height, or `null` for a row
 * that has nothing to say of it. An open folder and the docs in it are one
 * thing to another folder: it goes above the folder's row, or below them all.
 */
export function landingOnRow(
  row: DropRow,
  dragged: Held,
  ratio: number,
): { readonly spot: DropSpot; readonly zone: RowZone } | null {
  if (dragged.kind === "space") return null;
  if (dragged.kind === "folder") {
    const folder = row.folder ?? (row.open === true && ratio >= 0.5 ? row : undefined);
    if (folder !== undefined) return { spot: spotBelow(folder), zone: "below" };
  }
  const zone = rowZone(ratio, takesIn(row, dragged));
  return { spot: spotOnRow(row, zone), zone };
}

export const sameSpot = (a: DropSpot | null, b: DropSpot | null): boolean => {
  if (a === null || b === null) return a === b;
  if (a.kind === "after-space") return b.kind === "after-space" && a.after === b.after;
  if (a.kind === "into") return b.kind === "into" && samePlace(a.place, b.place);
  return b.kind === "after" && samePlace(a.place, b.place) && sameRef(a.after, b.after);
};

/** What a doc, a folder or a Space is called, or `null` once it is gone. */
export function draggedName(lists: PlaceLists, dragged: Dragged): string | null {
  if (dragged.kind === "doc") {
    const doc = docOf(lists, dragged.id);
    return doc === undefined ? null : docTitleOf(doc.title);
  }
  if (dragged.kind === "space") return spaceOf(lists, dragged.id)?.name ?? null;
  const folders = [...lists.folders, ...lists.spaces.flatMap((space) => space.folders ?? [])];
  return folders.find((folder) => folder.id === dragged.id)?.name ?? null;
}

/** Everything in the list `dragged` is arranged in, itself included, in its order. */
export function rowsBeside(lists: PlaceLists, dragged: Dragged): ReadonlyArray<Dragged> {
  if (dragged.kind === "space") {
    return spacesInOrder(lists.spaces).map(({ id }) => ({ kind: "space", id }));
  }
  const place = placeOfItem(lists, dragged);
  return place === null ? [] : itemsOfPlace(lists, place).map(({ kind, id }) => ({ kind, id }));
}

/** One step up (-1) or down (1) in its own list, or `null` at that end of it. */
export function stepSpot(lists: PlaceLists, dragged: Dragged, step: -1 | 1): DropSpot | null {
  const rows = rowsBeside(lists, dragged);
  const at = rows.findIndex((row) => row.id === dragged.id);
  const to = at + step;
  if (at < 0 || to < 0 || to >= rows.length) return null;
  const after = rows[step === 1 ? to : to - 1] ?? null;
  if (dragged.kind === "space" || after?.kind === "space") {
    return { kind: "after-space", after: after?.id ?? null };
  }
  const place = placeOfItem(lists, dragged);
  return place === null ? null : { kind: "after", place, after };
}

/**
 * What a screen reader hears once `dragged` is in its spot: where it is in
 * a list it stayed in ("My notes is now 2 of 5"), else where it went.
 */
export function movedSentence(lists: PlaceLists, dragged: Dragged, spot: DropSpot): string {
  const name = draggedName(lists, dragged) ?? "It";
  if (dragged.kind === "space" || spot.kind === "after-space") {
    const plan =
      dragged.kind === "space" && spot.kind === "after-space"
        ? planSpaceMove(lists, dragged.id, spot.after)
        : null;
    return nowAt(name, plan, lists, dragged);
  }
  const from = placeOfItem(lists, dragged);
  if (from === null || !samePlace(from, spot.place)) {
    return `Moved ${name} to ${placeName(lists, spot.place)}.`;
  }
  const after = spot.kind === "after" ? spot.after : null;
  return nowAt(name, planMove(lists, dragged, spot.place, after), lists, dragged);
}

function nowAt(
  name: string,
  plan: ReturnType<typeof planMove>,
  lists: PlaceLists,
  dragged: Dragged,
): string {
  const after = plan === null || plan === "changed" ? lists : withEdits(lists, [plan]);
  const rows = rowsBeside(after, dragged);
  return `${name} is now ${rows.findIndex((row) => row.id === dragged.id) + 1} of ${rows.length}.`;
}
