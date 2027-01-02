import { HashIcon, TextQuoteIcon, XIcon } from "lucide-react";
import {
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { studioPassageMaxLength } from "@zeke/shared/studioPassages";
import { useStore } from "zustand";
import { findPassage, selectedPassage } from "../../lib/studioPassages.ts";
import { type StudioPassage, studioQuoteBox } from "../../lib/studioQuoteBox.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { Toolbar, ToolbarButton, ToolbarSeparator } from "../ui/toolbar.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip.tsx";
import { StudioSendPassageDialog } from "./studio-send-passage.tsx";

/** The registered name of what stays tinted (`styles.css`). */
const quotedHighlight = "studio-quoted";
const gapPx = 6;
const edgePx = 8;
/** Narrower than this the bar shows only its icons. */
const narrowPx = 380;
/** Time to get from a tinted passage to the bar over it. */
const leaveMillis = 250;
const lookAgainMillis = 1_000;

interface Target {
  readonly passage: StudioPassage;
  readonly range: Range;
  /** The quote in the message box it already is. */
  readonly quoteId: string | null;
}

interface Place {
  readonly left: number;
  readonly top: number;
  readonly isNarrow: boolean;
}

/** Ranges shrink to nothing as their text goes. */
const isStillThere = (range: Range): boolean =>
  !range.collapsed && range.startContainer.isConnected && range.endContainer.isConnected;

const isIn = (range: Range, x: number, y: number): boolean =>
  [...range.getClientRects()].some(
    ({ left, right, top, bottom }) => x >= left && x <= right && y >= top && y <= bottom,
  );

/**
 * Over words the person selected in a reply, or a passage they already quoted: Quote, or Remove
 * quote, and Send to channel. It also keeps the quoted passages tinted, which touches no element
 * of the page (the CSS Custom Highlight API), so a reply still streams and is selected as before.
 */
export function StudioPassageBar({
  chatId,
  viewport,
  content,
}: {
  readonly chatId: string;
  /** What scrolls. The bar lies over its parent, which does not. */
  readonly viewport: RefObject<HTMLElement | null>;
  readonly content: RefObject<HTMLElement | null>;
}) {
  const quotes = useStore(studioQuoteBox, (s) => s.quotes);
  const add = useStore(studioQuoteBox, (s) => s.add);
  const remove = useStore(studioQuoteBox, (s) => s.remove);
  const [target, setTarget] = useState<Target | null>(null);
  const [place, setPlace] = useState<Place | null>(null);
  const [sending, setSending] = useState<StudioPassage | null>(null);
  /** For a screen reader, which the line under the reply tells nothing. */
  const [said, setSaid] = useState("");
  const bar = useRef<HTMLDivElement>(null);
  const quoted = useRef<ReadonlyArray<Target>>([]);

  useEffect(() => {
    const area = content.current;
    const view = viewport.current;
    if (area === null || view === null || quotes.length === 0) {
      quoted.current = [];
      return undefined;
    }
    let frame = 0;
    let later: ReturnType<typeof setTimeout> | undefined;
    const paint = () => {
      const before = new Map(quoted.current.map((each) => [each.quoteId, each]));
      quoted.current = quotes.flatMap(({ id, text, source }) => {
        const known = before.get(id);
        if (known !== undefined && isStillThere(known.range)) return [known];
        const found = findPassage(view, text, source);
        return found === null ? [] : [{ ...found, quoteId: id }];
      });
      if (typeof Highlight === "undefined") return;
      CSS.highlights.set(
        quotedHighlight,
        new Highlight(...quoted.current.map(({ range }) => range)),
      );
    };
    paint();
    // A reply drawn anew has other text nodes. This runs at each step of one that streams, so a
    // passage that is nowhere is looked for only now and then.
    const observer = new MutationObserver(() => {
      if (quoted.current.some(({ range }) => !isStillThere(range))) {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(paint);
      } else if (quoted.current.length < quotes.length && later === undefined) {
        later = setTimeout(() => {
          later = undefined;
          paint();
        }, lookAgainMillis);
      }
    });
    observer.observe(area, { childList: true, subtree: true, characterData: true });
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(later);
      observer.disconnect();
      if (typeof Highlight !== "undefined") CSS.highlights.delete(quotedHighlight);
    };
  }, [quotes, content, viewport]);

  useEffect(() => {
    const view = viewport.current;
    if (view === null) return undefined;
    let isPressed = false;
    let leaving: ReturnType<typeof setTimeout> | undefined;
    const readSelection = () => {
      const found = selectedPassage(view, document.getSelection());
      setTarget((before) =>
        found === null ? (before?.quoteId == null ? null : before) : { ...found, quoteId: null },
      );
    };
    const onPress = (event: PointerEvent) => {
      if (event.target instanceof Node && bar.current?.contains(event.target) === true) return;
      isPressed = true;
      setTarget(null);
    };
    const onRelease = () => {
      if (!isPressed) return;
      isPressed = false;
      // A press on selected words lets go of them only after this.
      setTimeout(readSelection, 0);
    };
    const onSelectionChange = () => {
      if (!isPressed) readSelection();
    };
    let moved = 0;
    const onMove = (event: PointerEvent) => {
      if (quoted.current.length === 0) return;
      // Where words are is asked of the layout, so once for each frame at most.
      cancelAnimationFrame(moved);
      moved = requestAnimationFrame(() => pointAt(event));
    };
    const pointAt = (event: PointerEvent) => {
      if (isPressed) return;
      const over = quoted.current.find(({ range }) => isIn(range, event.clientX, event.clientY));
      const isOnBar = event.target instanceof Node && bar.current?.contains(event.target) === true;
      if (over !== undefined || isOnBar) {
        clearTimeout(leaving);
        leaving = undefined;
      }
      if (over !== undefined) {
        setTarget((before) =>
          before !== null && (before.quoteId === null || before.quoteId === over.quoteId)
            ? before
            : over,
        );
      } else if (!isOnBar && leaving === undefined) {
        leaving = setTimeout(() => {
          leaving = undefined;
          setTarget((before) => (before?.quoteId == null ? before : null));
        }, leaveMillis);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setTarget(null);
    };
    const host = view.parentElement ?? view;
    document.addEventListener("pointerdown", onPress);
    document.addEventListener("pointerup", onRelease);
    document.addEventListener("pointercancel", onRelease);
    document.addEventListener("selectionchange", onSelectionChange);
    document.addEventListener("keydown", onKeyDown);
    host.addEventListener("pointermove", onMove);
    return () => {
      clearTimeout(leaving);
      cancelAnimationFrame(moved);
      document.removeEventListener("pointerdown", onPress);
      document.removeEventListener("pointerup", onRelease);
      document.removeEventListener("pointercancel", onRelease);
      document.removeEventListener("selectionchange", onSelectionChange);
      document.removeEventListener("keydown", onKeyDown);
      host.removeEventListener("pointermove", onMove);
    };
  }, [viewport]);

  useLayoutEffect(() => {
    const view = viewport.current;
    const host = view?.parentElement;
    if (target === null || view === null || host === null || host === undefined) return undefined;
    const settle = () => {
      const words = target.range.getBoundingClientRect();
      const shown = view.getBoundingClientRect();
      const around = host.getBoundingClientRect();
      const own = bar.current?.getBoundingClientRect();
      if (words.bottom < shown.top || words.top > shown.bottom) {
        setPlace(null);
        return;
      }
      const [width, height] = [own?.width ?? 0, own?.height ?? 0];
      const middle = words.left + words.width / 2 - width / 2;
      const above = words.top - height - gapPx;
      const top = above >= shown.top + edgePx ? above : words.bottom + gapPx;
      setPlace({
        left: Math.max(edgePx, Math.min(middle - around.left, around.width - width - edgePx)),
        top: Math.max(edgePx, Math.min(top - around.top, around.height - height - edgePx)),
        isNarrow: around.width < narrowPx,
      });
    };
    settle();
    view.addEventListener("scroll", settle, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(settle);
    observer?.observe(view);
    // It is narrower without its words.
    if (bar.current !== null) observer?.observe(bar.current);
    if (content.current !== null) observer?.observe(content.current);
    return () => {
      view.removeEventListener("scroll", settle);
      observer?.disconnect();
    };
  }, [target, viewport, content]);

  const done = () => {
    setTarget(null);
    document.getSelection()?.removeAllRanges();
  };
  const isNarrow = place?.isNarrow === true;
  const quoteId = target?.quoteId ?? null;
  return (
    <>
      {target === null ? null : (
        <Toolbar
          ref={bar}
          aria-label="Selected words"
          data-studio-passage-bar=""
          // Keeps the words selected, and the caret where a quote goes.
          onMouseDown={(event) => event.preventDefault()}
          style={{ left: place?.left ?? 0, top: place?.top ?? 0 }}
          className={cn(
            "absolute z-20 rounded-md border border-border bg-popover p-0.5 text-popover-foreground shadow-md",
            place === null && "invisible",
          )}
        >
          {target.passage.text.length > studioPassageMaxLength ? (
            <span className="px-2 py-1 text-detail text-muted-foreground">Shorten selection</span>
          ) : (
            <>
              {quoteId !== null ? (
                <BarButton
                  label="Remove quote"
                  icon={<XIcon aria-hidden="true" />}
                  isNarrow={isNarrow}
                  onClick={() => {
                    done();
                    remove?.(quoteId);
                  }}
                />
              ) : add !== null ? (
                <BarButton
                  label="Quote"
                  icon={<TextQuoteIcon aria-hidden="true" />}
                  isNarrow={isNarrow}
                  onClick={() => {
                    done();
                    add(target.passage);
                  }}
                />
              ) : null}
              {add === null ? null : <ToolbarSeparator />}
              <BarButton
                label="Send to channel"
                icon={<HashIcon aria-hidden="true" />}
                isNarrow={isNarrow}
                onClick={() => {
                  setTarget(null);
                  setSending(target.passage);
                }}
              />
            </>
          )}
        </Toolbar>
      )}
      <p role="status" className="sr-only">
        {said}
      </p>
      {sending === null ? null : (
        <StudioSendPassageDialog
          chatId={chatId}
          passage={sending}
          onClose={(sentTo) => {
            setSending(null);
            setSaid(sentTo === null ? "" : `Sent to ${sentTo.name}`);
          }}
        />
      )}
    </>
  );
}

function BarButton({
  label,
  icon,
  isNarrow,
  onClick,
}: {
  readonly label: string;
  readonly icon: ReactNode;
  readonly isNarrow: boolean;
  readonly onClick: () => void;
}) {
  if (!isNarrow) {
    return (
      <ToolbarButton
        render={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onClick}
            className="gap-1.5 px-2"
          />
        }
      >
        {icon}
        {label}
      </ToolbarButton>
    );
  }
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <ToolbarButton
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={label}
                onClick={onClick}
              />
            }
          />
        }
      >
        {icon}
      </TooltipTrigger>
      <TooltipContent side="top">{label}</TooltipContent>
    </Tooltip>
  );
}
