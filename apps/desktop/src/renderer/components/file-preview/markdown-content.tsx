import { safeLinkUrl } from "@zeke/shared/messageLinks";
import { Fragment, memo, type ReactNode, useMemo } from "react";
import { useCopyFeedback } from "../../lib/useCopyFeedback.ts";
import { cn } from "../../lib/utils.ts";

/**
 * Safe, plain-React Markdown renderer shared by Studio assistant replies and
 * the File Preview Markdown viewer. Never uses `dangerouslySetInnerHTML`, never
 * executes HTML/script tags, and guarantees O(n) inline scanning.
 */

const isWhitespace = (ch: string | undefined): boolean =>
  ch === " " || ch === "\t" || ch === "\n" || ch === "\r";

const inlineCodeClass = "rounded bg-muted px-1 py-0.5 font-mono text-[12px]/4 text-foreground";

/** Single-pass O(n) inline-code scanner used inside bold/italic spans without recursion. */
const renderInlineCodeOnly = (text: string): ReadonlyArray<ReactNode> => {
  if (!text.includes("`")) {
    return [text];
  }
  const nodes: Array<ReactNode> = [];
  const len = text.length;
  let plainStart = 0;
  let i = 0;
  let key = 0;
  let nextBacktick = -2;

  while (i < len) {
    if (text[i] === "`") {
      if (nextBacktick !== -1 && nextBacktick < i + 1) {
        nextBacktick = text.indexOf("`", i + 1);
      }
      if (nextBacktick > i + 1) {
        if (i > plainStart) {
          nodes.push(text.slice(plainStart, i));
        }
        key += 1;
        nodes.push(
          <code key={key} className={inlineCodeClass}>
            {text.slice(i + 1, nextBacktick)}
          </code>,
        );
        i = nextBacktick + 1;
        plainStart = i;
        continue;
      }
    }
    i += 1;
  }
  if (len > plainStart) {
    nodes.push(text.slice(plainStart, len));
  }
  return nodes;
};

/**
 * Strict O(n) single-pass inline Markdown scanner (code, bold, italic, and
 * non-navigating underlined links). Monotonic cursor indices guarantee that
 * repeated unclosed delimiters (e.g. `[a](` repeated thousands of times)
 * never re-scan the remaining line.
 */
export const renderInlineMarkdown = (
  text: string,
  onOpenLink?: (url: string) => void,
): ReadonlyArray<ReactNode> => {
  const nodes: Array<ReactNode> = [];
  const len = text.length;
  let plainStart = 0;
  let i = 0;
  let key = 0;

  let nextBacktick = -2;
  let nextBold = -2;
  let nextItalic = -2;
  let nextOpenBracket = -2;
  let nextCloseBracket = -2;
  let nextOpenParen = -2;
  let nextCloseParen = -2;

  const findNext = (cached: number, needle: string, from: number): number =>
    cached === -1 || cached >= from ? cached : text.indexOf(needle, from);

  const flushPlain = (end: number) => {
    if (end > plainStart) {
      nodes.push(text.slice(plainStart, end));
    }
  };

  while (i < len) {
    const ch = text[i];

    if (ch === "`") {
      nextBacktick = findNext(nextBacktick, "`", i + 1);
      if (nextBacktick > i + 1) {
        flushPlain(i);
        key += 1;
        nodes.push(
          <code key={key} className={inlineCodeClass}>
            {text.slice(i + 1, nextBacktick)}
          </code>,
        );
        i = nextBacktick + 1;
        plainStart = i;
        continue;
      }
      i += 1;
      continue;
    }

    if (ch === "*" && text[i + 1] === "*" && !isWhitespace(text[i + 2])) {
      nextBold = findNext(nextBold, "**", i + 2);
      if (nextBold > i + 2 && !isWhitespace(text[nextBold - 1])) {
        flushPlain(i);
        key += 1;
        nodes.push(
          <strong key={key} className="font-semibold text-foreground">
            {renderInlineCodeOnly(text.slice(i + 2, nextBold))}
          </strong>,
        );
        i = nextBold + 2;
        plainStart = i;
        continue;
      }
      i += 1;
      continue;
    }

    if (ch === "*" && text[i + 1] !== "*" && !isWhitespace(text[i + 1])) {
      nextItalic = findNext(nextItalic, "*", i + 1);
      if (nextItalic > i + 1 && !isWhitespace(text[nextItalic - 1])) {
        flushPlain(i);
        key += 1;
        nodes.push(
          <em key={key} className="italic">
            {renderInlineCodeOnly(text.slice(i + 1, nextItalic))}
          </em>,
        );
        i = nextItalic + 1;
        plainStart = i;
        continue;
      }
      i += 1;
      continue;
    }

    if (ch === "[") {
      nextCloseBracket = findNext(nextCloseBracket, "]", i + 1);
      if (nextCloseBracket > i + 1 && text[nextCloseBracket + 1] === "(") {
        nextOpenBracket = findNext(nextOpenBracket, "[", i + 1);
        const labelHasNestedOpen = nextOpenBracket !== -1 && nextOpenBracket < nextCloseBracket;
        if (!labelHasNestedOpen) {
          nextCloseParen = findNext(nextCloseParen, ")", nextCloseBracket + 2);
          if (nextCloseParen > nextCloseBracket + 2) {
            nextOpenParen = findNext(nextOpenParen, "(", nextCloseBracket + 2);
            const urlHasNestedOpen = nextOpenParen !== -1 && nextOpenParen < nextCloseParen;
            if (!urlHasNestedOpen) {
              const label = text.slice(i + 1, nextCloseBracket);
              const rawTarget = text.slice(nextCloseBracket + 2, nextCloseParen).trim();
              const safeUrl = safeLinkUrl(rawTarget);
              if (onOpenLink !== undefined && safeUrl !== undefined) {
                flushPlain(i);
                key += 1;
                nodes.push(
                  <a
                    key={key}
                    href={safeUrl}
                    title={safeUrl}
                    rel="noreferrer"
                    className="underline decoration-muted-foreground/60 underline-offset-2 hover:decoration-foreground"
                    onClick={(event) => {
                      event.preventDefault();
                      onOpenLink(safeUrl);
                    }}
                    onAuxClick={(event) => {
                      if (event.button === 1) {
                        event.preventDefault();
                        onOpenLink(safeUrl);
                      }
                    }}
                  >
                    {label}
                  </a>,
                );
                i = nextCloseParen + 1;
                plainStart = i;
                continue;
              }
              if (onOpenLink === undefined) {
                flushPlain(i);
                key += 1;
                // Read-only file previews keep links non-navigating while showing safe addresses on hover.
                nodes.push(
                  <span
                    key={key}
                    title={safeUrl}
                    className="underline decoration-muted-foreground/60 underline-offset-2"
                  >
                    {label}
                  </span>,
                );
                i = nextCloseParen + 1;
                plainStart = i;
                continue;
              }
              // Interactive replies with non-http(s)/mailto link targets (e.g. relative file paths
              // or refused schemes) stay selectable plain text so the address is never hidden.
            }
          }
        }
      }
      i += 1;
      continue;
    }

    i += 1;
  }

  flushPlain(len);
  return nodes;
};

export type MarkdownBlock =
  | { readonly kind: "heading"; readonly level: number; readonly text: string }
  | { readonly kind: "code"; readonly code: string }
  | { readonly kind: "quote"; readonly lines: ReadonlyArray<string> }
  | { readonly kind: "list"; readonly ordered: boolean; readonly items: ReadonlyArray<string> }
  | { readonly kind: "hr" }
  | { readonly kind: "paragraph"; readonly lines: ReadonlyArray<string> };

const isHorizontalRule = (trimmed: string): boolean => /^(-{3,}|\*{3,}|_{3,})$/.test(trimmed);

export const parseMarkdownBlocks = (text: string): ReadonlyArray<MarkdownBlock> => {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks: Array<MarkdownBlock> = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      i += 1;
      continue;
    }

    if (trimmed.startsWith("```")) {
      const codeLines: Array<string> = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith("```")) {
        codeLines.push(lines[i] ?? "");
        i += 1;
      }
      if (i < lines.length) {
        i += 1;
      }
      blocks.push({ kind: "code", code: codeLines.join("\n") });
      continue;
    }

    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch !== null) {
      blocks.push({
        kind: "heading",
        level: headingMatch[1]!.length,
        text: headingMatch[2]!.trim(),
      });
      i += 1;
      continue;
    }

    if (isHorizontalRule(trimmed)) {
      blocks.push({ kind: "hr" });
      i += 1;
      continue;
    }

    if (trimmed.startsWith(">")) {
      const quoteLines: Array<string> = [];
      while (i < lines.length && (lines[i] ?? "").trim().startsWith(">")) {
        quoteLines.push((lines[i] ?? "").trim().replace(/^>\s?/, ""));
        i += 1;
      }
      blocks.push({ kind: "quote", lines: quoteLines });
      continue;
    }

    if (/^[-*+]\s+/.test(trimmed)) {
      const items: Array<string> = [];
      while (i < lines.length && /^[-*+]\s+/.test((lines[i] ?? "").trim())) {
        items.push((lines[i] ?? "").trim().replace(/^[-*+]\s+/, ""));
        i += 1;
      }
      blocks.push({ kind: "list", ordered: false, items });
      continue;
    }

    if (/^\d+\.\s+/.test(trimmed)) {
      const items: Array<string> = [];
      while (i < lines.length && /^\d+\.\s+/.test((lines[i] ?? "").trim())) {
        items.push((lines[i] ?? "").trim().replace(/^\d+\.\s+/, ""));
        i += 1;
      }
      blocks.push({ kind: "list", ordered: true, items });
      continue;
    }

    const paraLines: Array<string> = [trimmed];
    i += 1;
    while (i < lines.length) {
      const next = (lines[i] ?? "").trim();
      if (
        next.length === 0 ||
        /^(#{1,6})\s+/.test(next) ||
        next.startsWith("```") ||
        next.startsWith(">") ||
        isHorizontalRule(next) ||
        /^[-*+]\s+/.test(next) ||
        /^\d+\.\s+/.test(next)
      ) {
        break;
      }
      paraLines.push(next);
      i += 1;
    }
    blocks.push({ kind: "paragraph", lines: paraLines });
  }

  return blocks;
};

const renderParagraphLines = (
  lines: ReadonlyArray<string>,
  onOpenLink?: (url: string) => void,
): ReadonlyArray<ReactNode> =>
  lines.map((line, lineIdx) => (
    <Fragment key={lineIdx}>
      {lineIdx > 0 ? "\n" : null}
      {renderInlineMarkdown(line, onOpenLink)}
    </Fragment>
  ));

const codeBlockClass =
  "overflow-x-auto rounded-lg border border-border bg-muted/40 p-3 font-mono text-[12px]/5 whitespace-pre text-foreground";

function CopyableMarkdownCodeBlock({ code }: { readonly code: string }) {
  const { result, copy } = useCopyFeedback("Could not copy a code block");
  const copied = result === "copied";
  return (
    <div className="relative min-w-0">
      <pre className={cn(codeBlockClass, "pr-[72px]")}>
        <code>{code}</code>
      </pre>
      <button
        type="button"
        data-code-copy=""
        aria-label={copied ? "Copied" : "Copy code"}
        className="absolute top-2 right-2 h-[22px] rounded-[5px] border border-border bg-background px-2 font-sans text-[11px]/[14px] font-medium text-muted-foreground select-none hover:border-border-strong hover:text-foreground focus-visible:border-ring focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
        onClick={() => void copy(code)}
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

const renderMarkdownHeading = (
  level: number,
  text: string,
  key: number,
  onOpenLink?: (url: string) => void,
): ReactNode => {
  const content = renderInlineMarkdown(text, onOpenLink);
  switch (level) {
    case 1:
      return (
        <h2 key={key} className="mt-2 text-[20px]/7 font-semibold">
          {content}
        </h2>
      );
    case 2:
      return (
        <h3 key={key} className="mt-2 text-[16px]/6 font-semibold">
          {content}
        </h3>
      );
    case 3:
      return (
        <h4 key={key} className="mt-1 text-[14px]/5 font-semibold">
          {content}
        </h4>
      );
    case 4:
      return (
        <h5 key={key} className="mt-1 text-[13.5px]/5 font-semibold">
          {content}
        </h5>
      );
    default:
      return (
        <h6 key={key} className="mt-1 text-[13px]/5 font-semibold text-muted-foreground">
          {content}
        </h6>
      );
  }
};

export const MarkdownContent = memo(function MarkdownContent({
  text,
  className,
  showCopyButton = false,
  onOpenLink,
}: {
  readonly text: string;
  readonly className?: string;
  readonly showCopyButton?: boolean;
  readonly onOpenLink?: ((url: string) => void) | undefined;
}) {
  const blocks = useMemo(() => parseMarkdownBlocks(text), [text]);
  return (
    <div className={cn("flex min-w-0 flex-col gap-3 wrap-anywhere text-foreground", className)}>
      {blocks.map((block, idx) => {
        if (block.kind === "heading") {
          return renderMarkdownHeading(block.level, block.text, idx, onOpenLink);
        }
        if (block.kind === "code") {
          return showCopyButton ? (
            <CopyableMarkdownCodeBlock key={idx} code={block.code} />
          ) : (
            <pre key={idx} className={codeBlockClass}>
              <code>{block.code}</code>
            </pre>
          );
        }
        if (block.kind === "quote") {
          return (
            <blockquote
              key={idx}
              className="rounded-md border border-border bg-muted/30 px-3.5 py-2 whitespace-pre-wrap text-muted-foreground italic"
            >
              {renderParagraphLines(block.lines, onOpenLink)}
            </blockquote>
          );
        }
        if (block.kind === "list") {
          const ListTag = block.ordered ? "ol" : "ul";
          return (
            <ListTag
              key={idx}
              className={block.ordered ? "list-decimal space-y-1 pl-5" : "list-disc space-y-1 pl-5"}
            >
              {block.items.map((item, itemIdx) => (
                <li key={itemIdx}>{renderInlineMarkdown(item, onOpenLink)}</li>
              ))}
            </ListTag>
          );
        }
        if (block.kind === "hr") {
          return <hr key={idx} className="my-2 border-border" />;
        }
        return (
          <p key={idx} className="whitespace-pre-wrap">
            {renderParagraphLines(block.lines, onOpenLink)}
          </p>
        );
      })}
    </div>
  );
});
