import { memo, type MouseEvent, type ReactNode } from "react";
import { type MessageInline, parseMessage } from "../lib/messageMarkdown.ts";

/**
 * A message's text, with the bold, italics, links, inline code and code
 * blocks that `lib/messageMarkdown.ts` reads from it; everything else shows
 * as typed. The text comes from other people, so it reaches the DOM only as
 * React text: no HTML string, no style or class name taken from it.
 *
 * A link is a real `<a href>`, so assistive technology knows it, but the
 * window never follows it. Electron draws no status bar for a hovered
 * link, so the address it opens is also its `title`: the label of
 * `[https://accounts.google.com](https://evil.example)` could otherwise
 * hide where it leads until it is clicked. A click or a
 * middle click calls `onOpenLink` with the URL, which the link rule
 * (`safeLinkUrl`) has already accepted, and the main process decides
 * whether to open it in the system browser.
 *
 * Memoised, so a long list parses and renders again only the messages
 * whose text changed. Pass an `onOpenLink` that keeps its identity between
 * renders (a `useCallback`, or a function defined outside the component),
 * or every message parses and renders again.
 */
export const MessageText = memo(function MessageText({
  text,
  onOpenLink,
}: {
  text: string;
  onOpenLink: (url: string) => void;
}) {
  const blocks = parseMessage(text);
  return (
    <div className="flex min-w-0 flex-col gap-2 wrap-anywhere">
      {blocks.map((block, index) =>
        block.kind === "code-block" ? (
          <pre
            key={index}
            className="overflow-x-auto rounded-md bg-muted px-3 py-2 font-mono text-xs/5 wrap-normal whitespace-pre text-foreground"
          >
            <code>{block.code}</code>
          </pre>
        ) : (
          <p key={index} className="whitespace-pre-wrap">
            {renderInlines(block.children, onOpenLink)}
          </p>
        ),
      )}
    </div>
  );
});

/**
 * The elements for a list of pieces. It calls itself for nested pieces;
 * the parser caps how deeply they nest, so this stays shallow.
 */
function renderInlines(pieces: MessageInline[], onOpenLink: (url: string) => void): ReactNode[] {
  return pieces.map((piece, index) => {
    switch (piece.kind) {
      case "text":
        return piece.text;
      case "code":
        return (
          <code key={index} className="rounded-sm bg-muted px-1 py-0.5 font-mono text-[0.9em]">
            {piece.code}
          </code>
        );
      case "bold":
        return <strong key={index}>{renderInlines(piece.children, onOpenLink)}</strong>;
      case "italic":
        return <em key={index}>{renderInlines(piece.children, onOpenLink)}</em>;
      case "link":
        return (
          <MessageLink key={index} url={piece.url} onOpenLink={onOpenLink}>
            {renderInlines(piece.children, onOpenLink)}
          </MessageLink>
        );
    }
    // A new kind of piece fails to compile here until it has a case above.
    return piece satisfies never;
  });
}

/**
 * A link the window never follows. Without `target`, and with the default
 * of every click prevented, nothing navigates here: the main process also
 * blocks navigation, and this is the first line of defence.
 */
function MessageLink({
  url,
  onOpenLink,
  children,
}: {
  url: string;
  onOpenLink: (url: string) => void;
  children: ReactNode;
}) {
  const open = (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    onOpenLink(url);
  };
  return (
    <a
      href={url}
      title={url}
      rel="noreferrer noopener"
      className="text-primary underline underline-offset-2"
      onClick={open}
      onAuxClick={(event) => {
        // A middle click opens the link like a click. Any other button,
        // such as the right one, only loses the browser's own default.
        if (event.button === 1) {
          open(event);
        } else {
          event.preventDefault();
        }
      }}
    >
      {children}
    </a>
  );
}
