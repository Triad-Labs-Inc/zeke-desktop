import type {
  BoardCommentPin,
  BoardCommentPlaces,
  BoardNewComment,
  BoardPlacedComment,
} from "@zeke/board-editor";
import type { DocCommentEncoded, NewDocCommentInput } from "../../docsIpc.ts";
import {
  type AnchoredCommentRules,
  type AnchoredCommentsView,
  anchoredCommentsView,
  type AnchoredThread,
} from "./anchoredComments.ts";

/** Where a comment on a whiteboard stands among the others, as its canvas tells (`BoardComments`). */
export type BoardCommentAnchor = BoardPlacedComment & { readonly order: number };

/** A whiteboard is one part: every comment is on this board. */
const wholeBoard = "board";

const rules: AnchoredCommentRules<BoardCommentAnchor> = {
  scopeOf: () => wholeBoard,
  scopeOrder: [wholeBoard],
  compareAnchors: (a, b) => a.order - b.order,
};

/** The board's comments placed by `places`; one whose item was deleted has no anchor. */
export const boardCommentsView = (
  comments: ReadonlyArray<DocCommentEncoded>,
  places: BoardCommentPlaces,
): AnchoredCommentsView<BoardCommentAnchor> => {
  const anchors = new Map<string, BoardCommentAnchor>();
  for (const [id, { label, order }] of places) {
    if (order !== null) anchors.set(id, { label, order });
  }
  return anchoredCommentsView(comments, anchors, rules, wholeBoard);
};

const threadsOf = (groups: AnchoredCommentsView<BoardCommentAnchor>["allOpen"]) =>
  groups.flatMap((group) => group.threads);

/** The pins of the open threads, and of the resolved one that is shown, if any. */
export const boardCommentPins = (
  view: AnchoredCommentsView<BoardCommentAnchor>,
  openId: string | null,
): ReadonlyArray<BoardCommentPin> => {
  const pinOf = ({ comment, pinNumber }: AnchoredThread<BoardCommentAnchor>) => ({
    id: comment.id,
    number: pinNumber,
    replies: comment.replies.length,
  });
  return [
    ...threadsOf(view.allOpen).filter((thread) => thread.pinNumber !== null),
    ...threadsOf(view.allResolved).filter((thread) => thread.comment.id === openId),
  ].map(pinOf);
};

/**
 * What a thread's card says it is on. The room places a new comment a
 * moment after it was made: until then its own quote says it.
 */
export const boardCommentLabel = (
  { comment }: Pick<AnchoredThread<BoardCommentAnchor>, "comment">,
  places: BoardCommentPlaces,
): string =>
  places.get(comment.id)?.label ??
  (comment.quote === "" ? "On the board" : `On “${comment.quote}”`);

/** A new comment as main sends it. */
export const boardCommentInput = (
  { place, quote }: BoardNewComment,
  body: string,
  mentionedUserIds: ReadonlyArray<string>,
): NewDocCommentInput => ({
  body,
  quote,
  anchor: { kind: "board", ...("itemId" in place ? place : { point: place }) },
  mentionedUserIds,
});
