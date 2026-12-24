import { docPresenceFlagColor } from "@zeke/shared/docPresence";
import {
  elementBox,
  elementsBottomUp,
  type SlideBox,
  selectionFrame,
} from "@zeke/shared/studioSlidesGeometry";
import type { StudioSlideElement } from "@zeke/shared/studioSlides";
import type { CSSProperties } from "react";
import {
  type DeckCollaborator,
  type SlidePresencePerson,
  slidePresenceLabel,
  slideTextCaretOf,
} from "../../lib/deckPresence.ts";
import { cn } from "../../lib/utils.ts";
import { maxPresenceFaces } from "../doc-presence.tsx";

/**
 * Other people in a shared deck (board B13): on the slide, each one's
 * selection as a 2 px frame in their colour with their name above its top
 * left, and while they type in a text box, their caret (and selected
 * text) with their name on it; on the thumbnails, a dot per person on
 * that slide. Only drawn; nothing here can be clicked. Your own selection
 * stays ink.
 */

/** Screen pixels between an object and someone's frame round it, as round your own. */
const framePadPx = 4;

/** The width of someone's frame, and of their caret, in screen pixels. */
const strokePx = 2;

/** Someone's selected text: a share of their colour, readable in both themes. */
const rangePercent = 20;

/** A name tag's height (16 px line, 1 px padding above and below), which it sits that far above its mark. */
const tagHeightPx = 18;

const tagClassName =
  "absolute rounded-[4px] rounded-bl-none px-1.5 py-px text-xs font-semibold whitespace-nowrap text-white";

/** A turned box on screen, `pad` pixels out from its edges. */
const boxStyle = (box: SlideBox, scale: number, pad: number): CSSProperties => ({
  left: box.x * scale - pad,
  top: box.y * scale - pad,
  width: box.width * scale + pad * 2,
  height: box.height * scale + pad * 2,
  transform: box.rotation !== 0 ? `rotate(${box.rotation}deg)` : undefined,
});

/** The frames, carets and name tags of the others on the slide with `elements`. */
export function SlidesPresenceOverlay({
  collaborators,
  elements,
  scale,
}: {
  collaborators: ReadonlyArray<DeckCollaborator>;
  elements: ReadonlyArray<StudioSlideElement>;
  scale: number;
}) {
  const byId = new Map(elementsBottomUp(elements).map((el) => [el.id, el]));
  return collaborators.map((collaborator) => {
    const { text, objectIds } = collaborator.slides;
    const typedIn = text === null ? undefined : byId.get(text.objectId);
    if (text !== null && typedIn?.kind === "text") {
      return (
        <SlidesPresenceCaret
          key={collaborator.connectionId}
          collaborator={collaborator}
          element={typedIn}
          text={text}
          scale={scale}
        />
      );
    }
    const frame = selectionFrame(
      objectIds.flatMap((id) => {
        const el = byId.get(id);
        return el === undefined ? [] : [elementBox(el)];
      }),
    );
    if (frame === null) {
      return null;
    }
    const { strong } = collaborator.color;
    return (
      <div
        key={collaborator.connectionId}
        data-testid="slides-presence-frame"
        className="absolute"
        style={{
          ...boxStyle(frame, scale, framePadPx),
          border: `${strokePx}px solid ${strong}`,
        }}
      >
        <span
          data-testid="slides-presence-tag"
          className={tagClassName}
          style={{
            left: -strokePx * 2,
            top: -strokePx - tagHeightPx,
            backgroundColor: docPresenceFlagColor(collaborator.color),
          }}
        >
          {collaborator.name}
        </span>
      </div>
    );
  });
}

function SlidesPresenceCaret({
  collaborator,
  element,
  text,
  scale,
}: {
  collaborator: DeckCollaborator;
  element: Extract<StudioSlideElement, { kind: "text" }>;
  text: { readonly anchor: number; readonly head: number };
  scale: number;
}) {
  const { caret, range } = slideTextCaretOf(element, text);
  const { strong } = collaborator.color;
  // Placed in the box's own frame, turned with it.
  return (
    <div
      data-testid="slides-presence-typing"
      className="absolute"
      style={boxStyle(elementBox(element), scale, 0)}
    >
      {range.map((rect) => (
        <span
          key={`${rect.x} ${rect.y}`}
          data-testid="slides-presence-range"
          className="absolute"
          style={{
            left: (rect.x - element.x) * scale,
            top: (rect.y - element.y) * scale,
            width: rect.width * scale,
            height: rect.height * scale,
            backgroundColor: `color-mix(in srgb, ${strong} ${rangePercent}%, transparent)`,
          }}
        />
      ))}
      {caret === null ? null : (
        <>
          <span
            data-testid="slides-presence-caret"
            className="absolute"
            style={{
              left: (caret.x - element.x) * scale,
              top: (caret.y - element.y) * scale,
              width: strokePx,
              height: caret.height * scale,
              backgroundColor: strong,
            }}
          />
          <span
            data-testid="slides-presence-tag"
            className={tagClassName}
            style={{
              left: (caret.x - element.x) * scale,
              top: (caret.y - element.y) * scale - tagHeightPx,
              backgroundColor: docPresenceFlagColor(collaborator.color),
            }}
          >
            {collaborator.name}
          </span>
        </>
      )}
    </div>
  );
}

/** Dots at a thumbnail's bottom right, one per person on its slide, in their colours. */
export function SlideThumbPresence({
  people,
  compact,
}: {
  people: ReadonlyArray<SlidePresencePerson> | undefined;
  compact: boolean;
}) {
  if (people === undefined || people.length === 0) {
    return null;
  }
  const label = slidePresenceLabel(people);
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      // Held by its right edge, 4 px in from the thumbnail's (2 px short of
      // the row's in a narrow rail), so more dots grow left and stay on it;
      // one dot starts 18 px in from that edge. 4 px up from its bottom.
      className={cn(
        "pointer-events-none absolute bottom-1 flex",
        compact ? "right-1.5" : "right-1",
      )}
    >
      {people.slice(0, maxPresenceFaces).map((person) => (
        <span
          key={person.userId}
          className="size-3.5 shrink-0 rounded-full border-[1.5px] border-white"
          style={{ backgroundColor: person.color.strong }}
        />
      ))}
    </span>
  );
}
