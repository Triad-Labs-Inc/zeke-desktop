import { type DocPlace, homeName, type PlaceLists, placeName, spaceOf } from "./arrangedPlaces.ts";

/**
 * What a drop of files from the computer says before it is made (boards 11
 * and 12): where they go and who will see them, plain and pure.
 */

/** Who opens what is put in a place, as the server just said; `null` when that is not known (yet). */
export type SeenBy = "only-you" | { readonly members: number } | null;

const files = (count: number) =>
  // `0`: the system does not say how many.
  count === 0 ? "files" : count === 1 ? "1 file" : `${count} files`;

/** "Add 3 files to Q1 planning". */
export const addFilesTitle = (lists: PlaceLists, place: DocPlace, count: number) =>
  `Add ${files(count)} to ${placeName(lists, place)}`;

/** "Adding 3 files to Q1 planning.", for a screen reader. */
export const addingFilesSentence = (lists: PlaceLists, place: DocPlace, count: number) =>
  `Adding ${files(count)} to ${placeName(lists, place)}.`;

/** "All 6 members will see them", with no number unless the server just gave it. */
export function seenByWords(
  lists: PlaceLists,
  place: DocPlace,
  count: number,
  seenBy: SeenBy,
): string {
  const them = count === 1 ? "it" : "them";
  if (place.kind === "personal" || seenBy === "only-you") return `Only you will see ${them}`;
  if (seenBy === null) return `Everyone in ${homeName(lists, place)} will see ${them}`;
  return seenBy.members === 2
    ? `Both members will see ${them}`
    : `All ${seenBy.members} members will see ${them}`;
}

/** Whether the place is in a Space the list still has, whose members can be asked for. */
export const spaceToAsk = (lists: PlaceLists, place: DocPlace | null): string | null =>
  place?.kind === "space" && spaceOf(lists, place.spaceId) !== undefined ? place.spaceId : null;
