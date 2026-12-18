/**
 * The slide the Slides editor shows, held by its id rather than its place
 * in the deck: another person adding, deleting or moving slides never
 * changes what this window is looking at. Its last known place is kept
 * beside it, for when the slide itself goes.
 */
export interface CurrentSlide {
  readonly slideId: string | undefined;
  readonly index: number;
}

/**
 * `current` in the deck's `slides` now: the same object while its slide is
 * where it was; its new place when it moved; and when it is gone, the
 * slide now at its last place (the one after it), or the last slide.
 */
export function followCurrentSlide(
  slides: ReadonlyArray<{ readonly id: string }>,
  current: CurrentSlide,
): CurrentSlide {
  if (slides.length === 0) {
    return current;
  }
  const found =
    current.slideId === undefined ? -1 : slides.findIndex((slide) => slide.id === current.slideId);
  if (found >= 0) {
    return found === current.index ? current : { slideId: current.slideId, index: found };
  }
  const index = Math.max(0, Math.min(slides.length - 1, current.index));
  return { slideId: slides[index]?.id, index };
}

/** The slide at `index` of `slides`, as the current one. */
export const currentSlideAt = (
  slides: ReadonlyArray<{ readonly id: string }>,
  index: number,
): CurrentSlide => ({ slideId: slides[index]?.id, index });
