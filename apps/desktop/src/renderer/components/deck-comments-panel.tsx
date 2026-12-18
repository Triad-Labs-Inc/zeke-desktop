import type { DeckCommentAnchorPlace } from "@zeke/doc-format/deckEditing";
import type { StudioSlideElement, StudioSlidesDeck } from "@zeke/shared/studioSlides";
import { type ReactNode, useMemo } from "react";
import type { AnchoredCommentsView, AnchoredThread } from "../lib/anchoredComments.ts";
import { slideCommentAnchorLabel } from "../lib/deckComments.ts";
import type { SharePerson } from "../lib/docShare.ts";
import type { DocCommentsController } from "../lib/useDocComments.ts";
import {
  type AnchoredCommentsCopy,
  type AnchoredCommentsMode,
  AnchoredCommentsPanel,
} from "./anchored-comments-panel.tsx";

/**
 * A Space deck's comments (boards B13, B14): {@link AnchoredCommentsPanel}
 * with a deck's words. `view` comes from `deckCommentsView`, which the
 * deck page also reads for its pins and counts.
 */
export function DeckCommentsPanel({
  deck,
  view,
  mode,
  onModeChange,
  comments,
  people,
  activeCommentId,
  onSelectComment,
  composer,
  focusRequest,
}: {
  /** The deck as it reads now, for slide numbers and what each object is. */
  deck: StudioSlidesDeck;
  view: AnchoredCommentsView<DeckCommentAnchorPlace>;
  mode: AnchoredCommentsMode;
  onModeChange: (mode: AnchoredCommentsMode) => void;
  comments: DocCommentsController;
  people: ReadonlyArray<SharePerson>;
  activeCommentId: string | null;
  onSelectComment: (commentId: string) => void;
  composer?: ReactNode;
  focusRequest?: number | undefined;
}) {
  const { slideNumbers, elements } = useMemo(() => {
    const numbers = new Map<string, number>();
    const byId = new Map<string, StudioSlideElement>();
    deck.slides.forEach((slide, index) => {
      numbers.set(slide.id, index + 1);
      for (const element of slide.elements) byId.set(`${slide.id} ${element.id}`, element);
    });
    return { slideNumbers: numbers, elements: byId };
  }, [deck]);

  const copy = useMemo(
    (): AnchoredCommentsCopy => ({
      summary: (shown, open) => `${shown === "scope" ? "This slide" : "All slides"} · ${open} open`,
      switchTo: (shown) => (shown === "scope" ? "All slides" : "This slide"),
      resolved: (shown, count) =>
        `${count} resolved ${shown === "scope" ? "on this slide" : "in this deck"}`,
      hideResolved: "Hide resolved",
      scopeHeading: (slideId) => {
        const number = slideId === null ? undefined : slideNumbers.get(slideId);
        return number === undefined ? "Not on a slide" : `Slide ${number}`;
      },
      empty: (shown) =>
        shown === "scope" ? "No open comments on this slide." : "No open comments.",
      loading: "Loading comments…",
    }),
    [slideNumbers],
  );

  const labelOf = (thread: AnchoredThread<DeckCommentAnchorPlace>, shown: AnchoredCommentsMode) =>
    slideCommentAnchorLabel({
      place: thread.anchor,
      quote: thread.comment.quote,
      element:
        thread.anchor === null || thread.anchor.elementId === null
          ? undefined
          : elements.get(`${thread.anchor.slideId} ${thread.anchor.elementId}`),
      slideNumber:
        shown === "scope" || thread.anchor === null
          ? null
          : (slideNumbers.get(thread.anchor.slideId) ?? null),
    });

  return (
    <AnchoredCommentsPanel
      view={view}
      mode={mode}
      onModeChange={onModeChange}
      copy={copy}
      labelOf={labelOf}
      comments={comments}
      people={people}
      activeCommentId={activeCommentId}
      onSelectComment={onSelectComment}
      composer={composer}
      focusRequest={focusRequest}
    />
  );
}
