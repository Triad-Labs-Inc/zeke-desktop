import { XIcon } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { isInsidePopup } from "../lib/modalDialog.ts";
import { Button } from "./ui/button.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";

/**
 * The 400-pixel pane at the right of a channel's page, in the place the
 * thread panel and Channel details take (`channel-page.tsx` shows one at a
 * time): a 48-pixel header with its `title`, where it is (`place`), a hint
 * and Close, then its body. Its heading takes the focus when it opens,
 * unless `focusOnOpen` says another element should; Escape (not one
 * inside a popup it opened, nor one an input method composes) and Close
 * give the focus back to what had it before, else to `focusWhenClosed`.
 */
export function SideDrawer({
  id,
  title,
  place,
  hint,
  closeLabel,
  onClose,
  focusWhenClosed,
  focusOnOpen,
  dataAttribute,
  children,
}: {
  id?: string | undefined;
  title: string;
  place: ReactNode;
  /** A key's hint beside the place ("⌘F"), or nothing. */
  hint?: ReactNode;
  closeLabel: string;
  onClose: () => void;
  focusWhenClosed: () => HTMLElement | null;
  /** What takes the focus on open; the heading when it gives none. */
  focusOnOpen?: () => HTMLElement | null;
  /** A `data-` attribute naming the drawer, for tests and styles. */
  dataAttribute: string;
  children: ReactNode;
}) {
  const titleId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  // What had the focus when the drawer opened: Close gives it back.
  const [opener] = useState(() => document.activeElement);
  const focusFirst = useRef(focusOnOpen);

  useEffect(() => {
    (focusFirst.current?.() ?? heading.current)?.focus();
  }, []);

  const close = () => {
    if (opener instanceof HTMLElement && opener.isConnected && opener !== document.body) {
      opener.focus();
    } else {
      focusWhenClosed()?.focus();
    }
    onClose();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (
      event.key !== "Escape" ||
      event.defaultPrevented ||
      event.nativeEvent.isComposing ||
      isInsidePopup(event.target)
    ) {
      return;
    }
    event.preventDefault();
    close();
  };

  return (
    <aside
      id={id}
      tabIndex={-1}
      aria-labelledby={titleId}
      {...{ [`data-${dataAttribute}`]: "" }}
      onKeyDown={onKeyDown}
      // The thread panel's width and edge (`thread-panel.tsx`). `ph-no-capture`:
      // search results, pins and details never reach session replay (`lib/analytics.ts`).
      className="ph-no-capture flex w-[400px] min-w-0 shrink flex-col border-l border-pane-border bg-background outline-none"
    >
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-pane-border pr-2 pl-4">
        <h2
          id={titleId}
          ref={heading}
          tabIndex={-1}
          className="text-sm font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          {title}
        </h2>
        <span className="min-w-0 flex-1 truncate text-detail text-muted-foreground">{place}</span>
        {hint === undefined ? null : (
          <span aria-hidden="true" className="shrink-0 tabular-nums text-xs text-muted-foreground">
            {hint}
          </span>
        )}
        <Tooltip>
          <TooltipTrigger
            render={
              <Button variant="ghost" size="icon-sm" aria-label={closeLabel} onClick={close} />
            }
          >
            <XIcon aria-hidden="true" />
          </TooltipTrigger>
          <TooltipContent side="bottom">Close</TooltipContent>
        </Tooltip>
      </header>
      {children}
    </aside>
  );
}
