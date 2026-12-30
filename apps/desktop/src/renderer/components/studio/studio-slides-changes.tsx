import type { DocAgentChangedObject, DocAgentChangedSlide } from "@zeke/shared/docAgentPlaces";
import type { StudioSlide, StudioSlideElement, StudioSlideTheme } from "@zeke/shared/studioSlides";
import {
  studioSlideHeight,
  studioSlideTextMetrics,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { boxBounds, elementBox } from "@zeke/shared/studioSlidesGeometry";
import type { CSSProperties } from "react";
import { cn } from "../../lib/utils.ts";
import { slideBoxOnScreen } from "./studio-slides-comment-pins.tsx";

/**
 * What an agent changed in a Space's deck, while someone looks at it: a line
 * beside each changed slide in the list, and on the slide itself the earlier
 * words struck through over the new, for those who may edit. Anything else
 * that changed is outlined. Only the editor draws these: never a thumbnail,
 * presenting, an export or an older version.
 */

/** Screen pixels between an object and its outline: clear of a comment's. */
const outlinePadPx = 5;

/** The earlier words are half the size of the new, and always readable. */
const smallestPx = 12;
const largestPx = 24;

/** The line beside a changed slide in the list. Its button says it in words (`changedSlideWords`). */
export function SlideChangedLine({ className }: { readonly className: string }) {
  return (
    <span
      aria-hidden="true"
      data-testid="slide-changed-line"
      className={cn("absolute top-1 bottom-1 w-0.5 rounded-[1px] bg-control-border", className)}
    />
  );
}

/** ", added", after a slide's name; nothing for one that did not change. */
export const changedSlideWords = (change: DocAgentChangedSlide | undefined): string =>
  change === undefined ? "" : `, ${change.kind}`;

/** How the words stand in a text box; of a shape, a table or a chart, plain ones. */
const wordsIn = (element: StudioSlideElement, theme: StudioSlideTheme) =>
  element.kind === "text"
    ? {
        ...studioSlideTextMetrics(element),
        align: element.align ?? "left",
        color: element.color ?? theme.foreground,
      }
    : { fontSize: 20, padding: 0, align: "left" as const, color: theme.foreground };

/** Over the object where there is room, else under it, else on its top. */
const earlierPlace = (element: StudioSlideElement, scale: number, line: number): CSSProperties => {
  const bounds = boxBounds(elementBox(element));
  const [above, below] = [bounds.y * scale, (bounds.y + bounds.height) * scale];
  const under = studioSlideHeight * scale - below;
  return above >= line
    ? { bottom: `calc(100% - ${above}px)`, maxHeight: above }
    : under >= line
      ? { top: below, maxHeight: under }
      : { top: Math.max(0, above) };
};

export function SlideChangesLayer({
  objects,
  slide,
  theme,
  scale,
}: {
  readonly objects: ReadonlyArray<DocAgentChangedObject>;
  readonly slide: StudioSlide;
  readonly theme: StudioSlideTheme;
  readonly scale: number;
}) {
  const byId = new Map(slide.elements.map((element) => [element.id, element]));
  return (
    <div
      data-testid="slide-changes"
      className="pointer-events-none absolute inset-0 overflow-visible"
    >
      {objects.map(({ id, kind, was }) => {
        const element = byId.get(id);
        if (element === undefined) return null;
        if (was === null || was === "") {
          return (
            <div
              key={id}
              data-testid="slide-change-outline"
              className="absolute rounded-[2px] border-2 border-slide-comment shadow-slide-selection"
              style={slideBoxOnScreen(elementBox(element), scale, outlinePadPx)}
            >
              <span className="sr-only">{kind}</span>
            </div>
          );
        }
        const { fontSize, padding, align, color } = wordsIn(element, theme);
        const size = Math.min(largestPx, Math.max(smallestPx, (fontSize * scale) / 2));
        const { x, width } = boxBounds(elementBox(element));
        const left = Math.max(0, (x + padding) * scale);
        return (
          <p
            key={id}
            data-testid="slide-change-earlier"
            className="absolute overflow-hidden leading-[1.4] whitespace-pre-line wrap-anywhere"
            style={{
              left,
              width: Math.min(
                studioSlideWidth * scale - left,
                Math.max(160, (width - padding * 2) * scale),
              ),
              ...earlierPlace(element, scale, size * 1.4),
              fontSize: size,
              textAlign: align,
              // In the deck's own colours, which are the same in light and dark.
              color: `color-mix(in srgb, ${color} 70%, transparent)`,
            }}
          >
            <span className="sr-only">Before: </span>
            <s className="decoration-1">{was}</s>
          </p>
        );
      })}
    </div>
  );
}
