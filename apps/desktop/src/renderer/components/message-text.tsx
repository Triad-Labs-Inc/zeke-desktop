import { Fragment, memo, type MouseEvent, type ReactNode, useEffect, useState } from "react";
import { type MessageBlock, type MessageInline, parseMessage } from "@zeke/shared/messageMarkdown";
import { type MentionNames, mentionLook, noMentionNames } from "../lib/mentions.ts";
import { copyToClipboard } from "../lib/clipboard.ts";
import { emojiTextPieces } from "../lib/customEmoji.ts";
import { CustomEmojiInText } from "./custom-emoji.tsx";
import { MentionSlackMark, mentionChipClass } from "./mention-chip.tsx";
import { cn } from "../lib/utils.ts";

/**
 * A message's text, with the bold, italics, strikethrough, links, inline
 * code, code blocks, quotes and lists that `messageMarkdown.ts` in
 * `@zeke/shared` reads from it; everything else shows as typed. A list's
 * numbers are the browser's own (`<ol start>`), from a number the parser
 * read, never text from the message. The text comes from other people, so it reaches the DOM only as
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
 * A mention token shows as `mentions` says (`mentionLook` in
 * `lib/mentions.ts`): `@` and the person's current name, `@unknown`,
 * `@channel` or `@here`, as a chip (`mention-chip.tsx`): tinted for
 * someone else, solid for the person looking and for `@channel` and
 * `@here` that reached them, and neutral with the Slack mark for someone
 * only in Slack. Only the name is taken from data, as React text.
 *
 * A `:name:` written outside code and links (`emojiTextPieces`; a link's
 * text is its address, or a label that names it, never an emoji) is a leaf of its
 * own (`CustomEmojiInText`), which reads the workspace's custom emoji
 * itself: their image at the text's height, or a quiet chip for a name
 * the workspace does not have. This component reads no context, so a
 * change of the emoji list renders those leaves and no message.
 *
 * A code block has a Copy button at its top right (`CodeBlock`), which
 * puts the block's code on the clipboard as written. The button floats
 * over the block, out of its flow and of any selection, so the block's
 * height never changes as it says "Copied" and selecting the code copies
 * the code alone. Inert text (no `onOpenLink`) has no button.
 *
 * `after` (the "(edited)" mark) goes at the end of the last line of text,
 * inline after a space, or on a line of its own after a code block; it is
 * not part of the text, so a selection (and its copy) leaves it out.
 *
 * Memoised, so a long list parses and renders again only the messages
 * whose text changed. Pass an `onOpenLink` and `mentions` that keep their
 * identity between renders (a `useCallback` or `useMemo`, or a value
 * defined outside the component), or every message parses and renders
 * again.
 */
const noMentions = noMentionNames("");

export const MessageText = memo(function MessageText({
  text,
  onOpenLink,
  mentions = noMentions,
  after = null,
}: {
  text: string;
  /** Opens a link; without it, the text is inert: links show as plain text and code has no Copy. */
  onOpenLink?: ((url: string) => void) | undefined;
  /** What the text's mention tokens show by; none mentioned when left out. */
  mentions?: MentionNames;
  /** What follows the text inline, such as "(edited)"; keep its identity between renders. */
  after?: ReactNode;
}) {
  const blocks = parseMessage(text);
  const last = blocks.length - 1;
  const lastIsCode = blocks[last]?.kind === "code-block";
  return (
    <div className="flex min-w-0 flex-col gap-2 wrap-anywhere">
      {blocks.map((block, index) =>
        renderBlock(block, index, onOpenLink, mentions, index === last ? after : null),
      )}
      {after !== null && (last === -1 || lastIsCode) ? (
        <p className="select-none">{after}</p>
      ) : null}
    </div>
  );
});

/**
 * The highest number a numbered list starts at on screen: a list typed
 * from `123456789.` starts at 999 instead, so its numbers (four digits at
 * most for any list a message can hold) stay inside the list's gutter.
 * Notifications' plain text keeps the number typed.
 */
export const maxShownListStart = 999;

/** What opens a link, or `undefined` where links are plain text. */
type OpenLink = ((url: string) => void) | undefined;

/** The element for one block of the message. */
function renderBlock(
  block: MessageBlock,
  key: number,
  onOpenLink: OpenLink,
  mentions: MentionNames,
  after: ReactNode,
): ReactNode {
  // At the end of the block's last line, after a space, both out of any
  // selection: copying the message gives its text alone.
  const trailing = after === null ? null : <span className="select-none"> {after}</span>;
  switch (block.kind) {
    case "code-block":
      return onOpenLink === undefined ? (
        <pre key={key} className={codeBlockClass}>
          <code>{block.code}</code>
        </pre>
      ) : (
        <CodeBlock key={key} code={block.code} />
      );
    case "paragraph":
      return (
        <p key={key} className="whitespace-pre-wrap">
          {renderInlines(block.children, onOpenLink, mentions)}
          {trailing}
        </p>
      );
    case "quote":
      return (
        <blockquote
          key={key}
          className="border-l-[3px] border-border-strong pl-3 whitespace-pre-wrap text-muted-foreground"
        >
          {renderInlines(block.children, onOpenLink, mentions)}
          {trailing}
        </blockquote>
      );
    case "list": {
      const items = block.items.map((item, index) => (
        <li key={index} className="pl-0.5 whitespace-pre-wrap">
          {renderInlines(item, onOpenLink, mentions)}
          {index === block.items.length - 1 ? trailing : null}
        </li>
      ));
      return block.ordered ? (
        <ol
          key={key}
          start={Math.min(block.start, maxShownListStart)}
          className="list-decimal pl-8"
        >
          {items}
        </ol>
      ) : (
        <ul key={key} className="list-disc pl-5">
          {items}
        </ul>
      );
    }
  }
  // A new kind of block fails to compile here until it has a case above.
  return block satisfies never;
}

const codeBlockClass =
  "overflow-x-auto rounded-md bg-muted px-3 py-2 font-mono text-xs/5 wrap-normal whitespace-pre text-foreground";

/** How long a code block's button says "Copied" before it says "Copy" again. */
export const codeCopiedFor = 2_000;

/**
 * A code block with its Copy button. A leaf of its own, so a click renders
 * this block and never the message. The button floats in the block's top
 * right corner (out of the flow, so "Copied" moves nothing), the block
 * keeps room on its right for it, and `select-none` keeps its word out of
 * a selection of the code. A failed copy leaves the button as it was and
 * says so in the log in a fixed sentence, never with the code.
 */
function CodeBlock({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) {
      return undefined;
    }
    const timer = setTimeout(() => setCopied(false), codeCopiedFor);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = () => {
    void copyToClipboard(code, "Could not copy a code block").then((done) => {
      if (done) {
        setCopied(true);
      }
    });
  };
  return (
    <div className="relative">
      <pre className={cn(codeBlockClass, "pr-[72px]")}>
        <code>{code}</code>
      </pre>
      <button
        type="button"
        data-code-copy=""
        aria-label={copied ? "Copied" : "Copy code"}
        className="absolute top-[7px] right-[7px] h-[22px] rounded-[5px] border bg-background px-2 font-sans text-[11px]/[14px] font-medium text-muted-foreground select-none hover:border-border-strong hover:text-foreground focus-visible:border-ring focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
        onClick={copy}
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

/**
 * The elements for a list of pieces. It calls itself for nested pieces;
 * the parser caps how deeply they nest, so this stays shallow. `inLink`:
 * the pieces are a link's text, where `:name:` stays text.
 */
function renderInlines(
  pieces: MessageInline[],
  onOpenLink: OpenLink,
  mentions: MentionNames,
  inLink = false,
): ReactNode[] {
  return pieces.map((piece, index) => {
    switch (piece.kind) {
      case "text":
        return inLink ? piece.text : renderText(piece.text, index);
      case "code":
        return (
          <code key={index} className="rounded-sm bg-muted px-1 py-0.5 font-mono text-[0.9em]">
            {piece.code}
          </code>
        );
      case "bold":
        return (
          <strong key={index}>{renderInlines(piece.children, onOpenLink, mentions, inLink)}</strong>
        );
      case "italic":
        return <em key={index}>{renderInlines(piece.children, onOpenLink, mentions, inLink)}</em>;
      case "strike":
        return <s key={index}>{renderInlines(piece.children, onOpenLink, mentions, inLink)}</s>;
      case "mention": {
        const look = mentionLook(piece.mention, mentions);
        if (look.chip === null) {
          return <span key={index}>{look.text}</span>;
        }
        return (
          <span key={index} data-mention={look.chip} className={mentionChipClass(look.chip, false)}>
            {look.text}
            {look.chip === "slack" ? <MentionSlackMark /> : null}
          </span>
        );
      }
      case "link":
        return onOpenLink === undefined ? (
          <span key={index}>{renderInlines(piece.children, onOpenLink, mentions, true)}</span>
        ) : (
          <MessageLink key={index} url={piece.url} onOpenLink={onOpenLink}>
            {renderInlines(piece.children, onOpenLink, mentions, true)}
          </MessageLink>
        );
    }
    // A new kind of piece fails to compile here until it has a case above.
    return piece satisfies never;
  });
}

/**
 * A text piece: as it is, or with each `:name:` it writes as a custom
 * emoji's leaf. A plain string when it writes none, as before.
 */
function renderText(text: string, key: number): ReactNode {
  const pieces = emojiTextPieces(text);
  if (pieces.length === 1 && typeof pieces[0] === "string") {
    return pieces[0];
  }
  return (
    <Fragment key={key}>
      {pieces.map((piece, index) =>
        typeof piece === "string" ? piece : <CustomEmojiInText key={index} name={piece.name} />,
      )}
    </Fragment>
  );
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
      className="text-link underline decoration-link/40 underline-offset-2 hover:decoration-link"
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
