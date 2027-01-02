import { TextQuoteIcon } from "lucide-react";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";

/** A passage of a reply, as a block: in the message box, in what was sent, and before it is sent on. */
export function StudioQuoteCard({
  text,
  surface = "card",
  onShow,
  children,
}: {
  readonly text: string;
  /** What it lies on: the person's own bubble is grey already. */
  readonly surface?: "card" | "bubble";
  /** Goes to where it was said. */
  readonly onShow?: () => void;
  /** At its end, such as what removes it. */
  readonly children?: ReactNode;
}) {
  const words = useRef<HTMLQuoteElement>(null);
  const [isLong, setIsLong] = useState(false);
  const [isOpen, setIsOpen] = useState(false);
  useLayoutEffect(() => {
    const box = words.current;
    if (box === null || isOpen) return undefined;
    const measure = () => setIsLong(box.scrollHeight > box.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  }, [text, isOpen]);
  return (
    <div
      data-studio-quote=""
      className={cn(
        "flex min-w-0 items-start gap-2.5 rounded-md border border-border px-3 py-2 text-sm/5 text-foreground",
        surface === "bubble" ? "bg-background" : "bg-muted",
      )}
    >
      {onShow === undefined ? (
        <span className="flex h-5 shrink-0 items-center text-muted-foreground">
          <TextQuoteIcon aria-hidden="true" className="size-3.5" />
        </span>
      ) : (
        <button
          type="button"
          aria-label="Show where it was said"
          title="Show where it was said"
          onClick={onShow}
          className="flex h-5 shrink-0 items-center rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        >
          <TextQuoteIcon aria-hidden="true" className="size-3.5" />
        </button>
      )}
      <div className="flex min-w-0 flex-1 flex-col items-start gap-1">
        <blockquote
          ref={words}
          dir="auto"
          className={cn(
            "max-w-full min-w-0 wrap-anywhere whitespace-pre-wrap",
            !isOpen && "line-clamp-3",
          )}
        >
          {text}
        </blockquote>
        {isLong ? (
          <Button
            type="button"
            variant="inline"
            size="inline"
            aria-expanded={isOpen}
            aria-label={isOpen ? "Show less of the quote" : "Show all of the quote"}
            onClick={() => setIsOpen(!isOpen)}
            className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          >
            {isOpen ? "Show less" : "Show all"}
          </Button>
        ) : null}
      </div>
      {children}
    </div>
  );
}
