import type { BoardCommentPlaced, BoardPageComments } from "./boardBridge.ts";
import { isOpenComment } from "./docCommentsModel.ts";
import type { DocComment } from "./wire.ts";

/**
 * A whiteboard's comments among its items: the board's page says where each
 * stands and in what order (`commentPlaces`); here they are numbered, for
 * the pins and the list alike, as on the desktop.
 */

export type BoardCommentPlaces = ReadonlyMap<string, BoardCommentPlaced>;

/** What the comments sheet says one is on. */
export interface CommentPlaceLabel {
  readonly label: string;
  /** The number of its pin; `null` without one. */
  readonly number: number | null;
  /** Whether it stands somewhere the board can show. */
  readonly canShow: boolean;
}

const orderOf = (places: BoardCommentPlaces, { id }: DocComment) => places.get(id)?.order ?? null;

/** The comments in the order of the board, those without a place last. */
const placed = (comments: ReadonlyArray<DocComment>, places: BoardCommentPlaces) =>
  [...comments].sort((a, b) => {
    const [one, other] = [orderOf(places, a), orderOf(places, b)];
    if (one !== other) return (one ?? Number.MAX_VALUE) - (other ?? Number.MAX_VALUE);
    return a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0;
  });

export const boardCommentsOf = (
  comments: ReadonlyArray<DocComment>,
  places: BoardCommentPlaces,
  openId: string | null,
): {
  readonly ordered: ReadonlyArray<DocComment>;
  readonly labels: ReadonlyMap<string, CommentPlaceLabel>;
  readonly pins: BoardPageComments["pins"];
} => {
  const ordered = placed(comments, places);
  const labels = new Map<string, CommentPlaceLabel>();
  const pins: Array<BoardPageComments["pins"][number]> = [];
  let last = 0;
  for (const comment of ordered) {
    const { id, quote, replies } = comment;
    const place = places.get(id);
    const isPlaced = place !== undefined && place.order !== null;
    const isOpen = isOpenComment(comment);
    if (isPlaced && isOpen) last += 1;
    const number = isPlaced && isOpen ? last : null;
    // The room places a new comment a moment after it was made: until then its quote says it.
    const label = place?.label ?? (quote === "" ? "On the board" : `On “${quote}”`);
    labels.set(id, { label, number, canShow: isPlaced });
    if (isPlaced && (isOpen || id === openId)) pins.push({ id, number, replies: replies.length });
  }
  return { ordered, labels, pins };
};
