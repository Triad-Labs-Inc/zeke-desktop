import { use, useId, useLayoutEffect, useRef, useState } from "react";
import {
  hasKeyboardFocus,
  keepStudioFold,
  readStudioFold,
  StudioConversationContext,
} from "../../lib/studioConversationPlace.ts";
import { cn } from "../../lib/utils.ts";
import {
  MarkdownContent,
  type MarkdownLocalLinkResolution,
  type MarkdownSurface,
} from "../file-preview/markdown-content.tsx";
import { Button } from "../ui/button.tsx";

/** The line height of `text-reading`. */
const lineHeightPx = 23;
/** Folding that hides less than this many lines would only cost a click. */
const linesWorthHiding = 2;

/**
 * A message's Markdown, cut off after a few lines when it is long, with
 * "Show all" under it. What is cut off is still in the page, so a screen
 * reader reads all of it, and the keyboard going to a link in it opens it. A
 * press on a link in the lines that show does not: the link would move from
 * under the pointer before the press is over.
 */
export function StudioFoldedText({
  id,
  text,
  what,
  lines = 6,
  surface = "default",
  showCopyButton = false,
  onOpenLink,
  resolveLocalLink,
}: {
  /** The message it is from: the window remembers what was unfolded. */
  readonly id: string;
  readonly text: string;
  /** What the button shows all of, for a screen reader: "the task". */
  readonly what: string;
  /** How many lines of a long text show. */
  readonly lines?: number;
  readonly surface?: MarkdownSurface;
  readonly showCopyButton?: boolean;
  readonly onOpenLink: (url: string) => void;
  readonly resolveLocalLink: (filePath: string) => MarkdownLocalLinkResolution | null;
}) {
  const { stopFollowing } = use(StudioConversationContext);
  const [isLong, setIsLong] = useState(() => readStudioFold(id).isLong);
  const [isOpen, setIsOpen] = useState(() => readStudioFold(id).isOpen);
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

  useLayoutEffect(() => keepStudioFold(id, { isLong, isOpen }), [id, isLong, isOpen]);

  const wasOpen = useRef(isOpen);
  useLayoutEffect(() => {
    if (wasOpen.current === isOpen) return;
    wasOpen.current = isOpen;
    const focused = document.activeElement;
    if (!isOpen) {
      // Its start may be far above by now.
      box.current?.scrollIntoView?.({ block: "nearest" });
    } else if (focused !== null && box.current?.contains(focused) === true) {
      // The link the keyboard went to was further down than the box reached.
      focused.scrollIntoView?.({ block: "nearest" });
    }
  }, [isOpen]);

  const unfold = () => {
    // It grows below its first line, so the page stays where it is: also near its end.
    stopFollowing();
    setIsOpen(true);
  };
  const isFolded = isLong && !isOpen;
  return (
    <div className="flex min-w-0 flex-col items-start gap-1.5">
      <div
        ref={box}
        id={boxId}
        data-studio-folded={isFolded ? "" : undefined}
        style={isFolded ? { maxHeight: lines * lineHeightPx } : undefined}
        onFocus={(event) => {
          if (isFolded && hasKeyboardFocus(event.target)) unfold();
        }}
        className={cn(
          "w-full min-w-0",
          isFolded &&
            "overflow-hidden [mask-image:linear-gradient(to_bottom,black_calc(100%-40px),transparent)]",
        )}
      >
        <div ref={content}>
          <MarkdownContent
            text={text}
            surface={surface}
            showCopyButton={showCopyButton}
            onOpenLink={onOpenLink}
            resolveLocalLink={resolveLocalLink}
            className={cn("gap-2 text-reading", surface !== "muted" && "text-foreground/87")}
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
          onClick={isOpen ? () => setIsOpen(false) : unfold}
          className="text-detail text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
        >
          {isOpen ? "Show less" : "Show all"}
        </Button>
      ) : null}
    </div>
  );
}
