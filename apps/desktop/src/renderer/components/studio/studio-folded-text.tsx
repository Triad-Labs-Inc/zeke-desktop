import { useId, useLayoutEffect, useRef, useState } from "react";
import { cn } from "../../lib/utils.ts";
import {
  MarkdownContent,
  type MarkdownLocalLinkResolution,
} from "../file-preview/markdown-content.tsx";
import { Button } from "../ui/button.tsx";

/** The line height of `text-reading`. */
const lineHeightPx = 23;
/** Folding that hides less than this many lines would only cost a click. */
const linesWorthHiding = 2;

/**
 * An agent's Markdown, cut off after a few lines when it is long, with
 * "Show all" under it. What is cut off is still in the page, so a screen
 * reader reads all of it, and a link in it that gets the focus opens it.
 */
export function StudioFoldedText({
  text,
  what,
  lines = 6,
  onOpenLink,
  resolveLocalLink,
}: {
  readonly text: string;
  /** What the button shows all of, for a screen reader: "the task". */
  readonly what: string;
  /** How many lines of a long text show. */
  readonly lines?: number;
  readonly onOpenLink: (url: string) => void;
  readonly resolveLocalLink: (filePath: string) => MarkdownLocalLinkResolution | null;
}) {
  const [isLong, setIsLong] = useState(false);
  const [isOpen, setIsOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const boxId = useId();

  useLayoutEffect(() => {
    const inner = content.current;
    if (inner === null) return undefined;
    const measure = () => {
      const height = inner.scrollHeight;
      // Hidden under Settings it measures 0, which says nothing.
      if (height > 0) setIsLong(height > (lines + linesWorthHiding) * lineHeightPx);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(inner);
    return () => observer.disconnect();
  }, [lines]);

  const isFolded = isLong && !isOpen;
  return (
    <div className="flex min-w-0 flex-col items-start gap-1.5">
      <div
        ref={box}
        id={boxId}
        data-studio-folded={isFolded ? "" : undefined}
        style={isFolded ? { maxHeight: lines * lineHeightPx } : undefined}
        onFocus={() => setIsOpen(true)}
        className={cn(
          "w-full min-w-0",
          isFolded &&
            "overflow-hidden [mask-image:linear-gradient(to_bottom,black_calc(100%-40px),transparent)]",
        )}
      >
        <div ref={content}>
          <MarkdownContent
            text={text}
            onOpenLink={onOpenLink}
            resolveLocalLink={resolveLocalLink}
            className="gap-2 text-reading text-foreground/87"
          />
        </div>
      </div>
      {isLong ? (
        <Button
          type="button"
          variant="inline"
          size="inline"
          aria-expanded={isOpen}
          aria-controls={boxId}
          aria-label={isOpen ? `Show less of ${what}` : `Show all of ${what}`}
          onClick={() => {
            setIsOpen(!isOpen);
            // Its start may be far above by now.
            if (isOpen) box.current?.scrollIntoView?.({ block: "nearest" });
          }}
          className="text-detail text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
        >
          {isOpen ? "Show less" : "Show all"}
        </Button>
      ) : null}
    </div>
  );
}
