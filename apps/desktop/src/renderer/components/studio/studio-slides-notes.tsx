import { studioMaxSlideNotesLength } from "@zeke/shared/studioSlides";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import { type PointerEvent, memo, useId, useRef, useState } from "react";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";

export interface StudioSlidesNotesProps {
  readonly slideNumber: number;
  readonly notes: string;
  readonly canEdit: boolean;
  readonly onChange: (notes: string) => void;
  /** Folds the notes away from outside, as a narrow editor's Notes does; then they never fold themselves. */
  readonly onFold?: () => void;
}

const minHeight = 96;
const maxHeight = 420;
const defaultHeight = 200;

/**
 * Speaker notes under the slide: plain text with line breaks. Drag the top
 * edge to make them taller; the chevron folds them away.
 */
export const StudioSlidesNotes = memo(function StudioSlidesNotes({
  slideNumber,
  notes,
  canEdit,
  onChange,
  onFold,
}: StudioSlidesNotesProps) {
  const [open, setOpen] = useState(true);
  const [height, setHeight] = useState(defaultHeight);
  const dragRef = useRef<{ readonly startY: number; readonly startHeight: number } | null>(null);
  const labelId = useId();

  const onResizeStart = (event: PointerEvent<HTMLDivElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = { startY: event.clientY, startHeight: height };
  };
  const onResizeMove = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (drag === null) {
      return;
    }
    setHeight(
      Math.min(maxHeight, Math.max(minHeight, drag.startHeight + drag.startY - event.clientY)),
    );
  };
  const onResizeEnd = () => {
    dragRef.current = null;
  };

  return (
    <section
      aria-labelledby={labelId}
      style={open ? { height } : undefined}
      className="relative flex shrink-0 flex-col gap-1 border-t border-border bg-background px-5 py-2.5"
    >
      {open ? (
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize speaker notes"
          onPointerDown={onResizeStart}
          onPointerMove={onResizeMove}
          onPointerUp={onResizeEnd}
          onPointerCancel={onResizeEnd}
          className="absolute -top-1 right-0 left-0 h-2 cursor-row-resize"
        />
      ) : null}
      <div className="flex items-center justify-between">
        <span id={labelId} className="text-[12px]/4 font-semibold text-muted-foreground">
          Speaker notes · slide {slideNumber}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="md"
          aria-expanded={open}
          aria-label={open ? "Hide speaker notes" : "Show speaker notes"}
          onClick={() => (onFold === undefined ? setOpen((prev) => !prev) : onFold())}
          className="size-6 p-0 text-muted-foreground [&_svg]:size-3"
        >
          {open ? <ChevronDownIcon aria-hidden="true" /> : <ChevronUpIcon aria-hidden="true" />}
        </Button>
      </div>
      {open ? (
        <textarea
          aria-labelledby={labelId}
          value={notes}
          readOnly={!canEdit}
          maxLength={studioMaxSlideNotesLength}
          placeholder={canEdit ? "Add speaker notes" : "No speaker notes for this slide."}
          onChange={(event) => onChange(event.target.value)}
          className={cn(
            "min-h-0 flex-1 resize-none bg-transparent text-[14px]/[21px] text-foreground/85 outline-none placeholder:text-muted-foreground",
          )}
        />
      ) : null}
    </section>
  );
});
