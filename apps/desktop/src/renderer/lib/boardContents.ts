import type { StudioPublishKind } from "../../studioPublishKinds.ts";

/** What a copy leaves behind of a whiteboard, in the copy and publish dialogs' words. */
export const leftOutLine = (count: number) =>
  count === 1
    ? "1 item from a newer version of Zeke is left out"
    : `${count} items from a newer version of Zeke are left out`;

/** What of one private whiteboard the publish dialog names. */
export interface BoardToPublish {
  readonly cards: number;
  readonly pictures: number;
  /** Items this app cannot read, and so cannot say are safe to share. */
  readonly unreadable: number;
}

/** `kind` in the publish dialog's words for this one whiteboard. */
export const boardPublishKind = (
  kind: StudioPublishKind,
  { cards, pictures, unreadable }: BoardToPublish,
): StudioPublishKind => ({
  ...kind,
  included: [
    "Everything drawn and written on it",
    ...(pictures === 0
      ? []
      : [pictures === 1 ? "The picture on it" : `The ${pictures} pictures on it`]),
    ...(cards === 0
      ? []
      : [cards === 1 ? "The card on it, as a link" : `The ${cards} cards on it, as links`]),
  ],
  neverIncluded: [
    ...(cards === 0 ? [] : ["What your copy keeps of the cards"]),
    ...kind.neverIncluded,
  ],
  notes: [
    ...(cards === 0 ? [] : ["A card shows each person only what they can open."]),
    ...(unreadable === 0 ? [] : [`${leftOutLine(unreadable)}.`]),
  ],
});
