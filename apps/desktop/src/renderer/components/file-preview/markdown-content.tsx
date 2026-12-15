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

export interface MarkdownLocalLinkResolution {
  readonly label?: string;
  readonly title: string;
  readonly onOpen?: () => void;
}

export interface InlineMarkdownOptions {
  readonly onOpenLink?: (url: string) => void;
  readonly resolveLocalLink?: (
    filePath: string,
    label: string,
    rawTarget: string,
  ) => MarkdownLocalLinkResolution | null;
}

const stripFileLineColSuffix = (value: string): string => {
  const match = /^(.*[/\\][^/\\:]+|[^/\\:]+\.[a-zA-Z0-9_-]+):\d+(?::\d+)?$/.exec(value);
  return match !== null ? match[1]! : value;
};

/**
 * Extracts a clean local filesystem path from a Markdown link target (`file://`
 * URL, absolute path, or workspace-relative path), while returning `null` for
 * refused or unknown URI schemes (`javascript:`, `data:`, `vbscript:`, etc.)
 * and remote `file://host/...` targets.
 */
export const parseLocalFileLinkTarget = (rawTarget: string): string | null => {
  const trimmed = rawTarget.trim();
  if (trimmed.length === 0 || trimmed.startsWith("#")) {
    return null;
  }

  if (/^file:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "file:") {
        return null;
      }
      if (parsed.hostname.length > 0 && parsed.hostname.toLowerCase() !== "localhost") {
        return null;
      }
      let decodedPath: string;
      try {
        decodedPath = decodeURIComponent(parsed.pathname);
      } catch {
        decodedPath = parsed.pathname;
      }
      if (/^\/[a-zA-Z]:\//.test(decodedPath)) {
        decodedPath = decodedPath.slice(1);
      }
      const cleaned = stripFileLineColSuffix(decodedPath);
      return cleaned.length > 0 ? cleaned : null;
    } catch {
      return null;
    }
  }

  const hashIdx = trimmed.indexOf("#");
  const withoutHash = hashIdx === -1 ? trimmed : trimmed.slice(0, hashIdx);
  if (withoutHash.length === 0) {
    return null;
  }

  const withoutLine = stripFileLineColSuffix(withoutHash);
  if (/^[a-zA-Z]:[\\/]/.test(withoutLine)) {
    return withoutLine;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(withoutLine)) {
    return null;
  }
  return withoutLine;
};

const renderInlineTokens = (
  text: string,
  options: InlineMarkdownOptions | undefined,
  allowEmphasis: boolean,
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

    if (allowEmphasis && ch === "*" && text[i + 1] === "*" && !isWhitespace(text[i + 2])) {
      nextBold = findNext(nextBold, "**", i + 2);
      if (nextBold > i + 2 && !isWhitespace(text[nextBold - 1])) {
        flushPlain(i);
        key += 1;
        nodes.push(
          <strong key={key} className="font-semibold text-foreground">
            {renderInlineTokens(text.slice(i + 2, nextBold), options, false)}
          </strong>,
        );
        i = nextBold + 2;
        plainStart = i;
        continue;
      }
      i += 1;
      continue;
    }

    if (allowEmphasis && ch === "*" && text[i + 1] !== "*" && !isWhitespace(text[i + 1])) {
      nextItalic = findNext(nextItalic, "*", i + 1);
      if (nextItalic > i + 1 && !isWhitespace(text[nextItalic - 1])) {
        flushPlain(i);
        key += 1;
        nodes.push(
          <em key={key} className="italic">
            {renderInlineTokens(text.slice(i + 1, nextItalic), options, false)}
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
              if (safeUrl !== undefined) {
                flushPlain(i);
                key += 1;
                if (options?.onOpenLink !== undefined) {
                  const openLink = options.onOpenLink;
                  nodes.push(
                    <a
                      key={key}
                      href={safeUrl}
                      title={safeUrl}
                      rel="noreferrer"
                      className="underline decoration-muted-foreground/60 underline-offset-2 hover:decoration-foreground"
                      onClick={(event) => {
                        event.preventDefault();
                        openLink(safeUrl);
                      }}
                      onAuxClick={(event) => {
                        if (event.button === 1) {
                          event.preventDefault();
                          openLink(safeUrl);
                        }
                      }}
                    >
                      {renderInlineCodeOnly(label)}
                    </a>,
                  );
                } else {
                  // Read-only file previews keep links non-navigating while showing safe addresses on hover.
                  nodes.push(
                    <span
                      key={key}
                      title={safeUrl}
                      className="underline decoration-muted-foreground/60 underline-offset-2"
                    >
                      {renderInlineCodeOnly(label)}
                    </span>,
                  );
                }
                i = nextCloseParen + 1;
                plainStart = i;
                continue;
              }

              const localPath = parseLocalFileLinkTarget(rawTarget);
              if (localPath !== null) {
                flushPlain(i);
                key += 1;
                const resolved = options?.resolveLocalLink?.(localPath, label, rawTarget) ?? null;
                const displayLabel = resolved?.label ?? label;
                const displayTitle = resolved?.title ?? localPath;
                if (resolved?.onOpen !== undefined) {
                  const openLocal = resolved.onOpen;
                  nodes.push(
                    <button
                      key={key}
                      type="button"
                      title={displayTitle}
                      onClick={openLocal}
                      className="inline cursor-pointer align-baseline underline decoration-muted-foreground/60 underline-offset-2 hover:decoration-foreground focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none"
                    >
                      {renderInlineCodeOnly(displayLabel)}
                    </button>,
                  );
                } else {
                  nodes.push(
                    <span
                      key={key}
                      title={displayTitle}
                      className="underline decoration-muted-foreground/50 decoration-dotted underline-offset-2"
                    >
                      {renderInlineCodeOnly(displayLabel)}
                    </span>,
                  );
                }
                i = nextCloseParen + 1;
                plainStart = i;
                continue;
              }

              // Refused or unknown URI schemes (e.g. javascript:, data:) stay selectable plain text.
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

/**
 * Strict O(n) single-pass inline Markdown scanner (code, bold, italic, and
 * safe web/file links). Monotonic cursor indices guarantee that repeated
 * unclosed delimiters (e.g. `[a](` repeated thousands of times) never re-scan
 * the remaining line.
 */
export const renderInlineMarkdown = (
  text: string,
  options?: InlineMarkdownOptions,
): ReadonlyArray<ReactNode> => renderInlineTokens(text, options, true);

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
  inlineOptions?: InlineMarkdownOptions,
): ReadonlyArray<ReactNode> =>
  lines.map((line, lineIdx) => (
    <Fragment key={lineIdx}>
      {lineIdx > 0 ? "\n" : null}
      {renderInlineMarkdown(line, inlineOptions)}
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
  inlineOptions?: InlineMarkdownOptions,
): ReactNode => {
  const content = renderInlineMarkdown(text, inlineOptions);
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
  resolveLocalLink,
}: {
  readonly text: string;
  readonly className?: string;
  readonly showCopyButton?: boolean;
  readonly onOpenLink?: ((url: string) => void) | undefined;
  readonly resolveLocalLink?:
    | ((filePath: string, label: string, rawTarget: string) => MarkdownLocalLinkResolution | null)
    | undefined;
}) {
  const blocks = useMemo(() => parseMarkdownBlocks(text), [text]);
  const inlineOptions = useMemo<InlineMarkdownOptions | undefined>(
    () =>
      onOpenLink !== undefined || resolveLocalLink !== undefined
        ? {
            ...(onOpenLink !== undefined ? { onOpenLink } : {}),
            ...(resolveLocalLink !== undefined ? { resolveLocalLink } : {}),
          }
        : undefined,
    [onOpenLink, resolveLocalLink],
  );
  return (
    <div className={cn("flex min-w-0 flex-col gap-3 wrap-anywhere text-foreground", className)}>
      {blocks.map((block, idx) => {
        if (block.kind === "heading") {
          return renderMarkdownHeading(block.level, block.text, idx, inlineOptions);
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
              {renderParagraphLines(block.lines, inlineOptions)}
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
                <li key={itemIdx}>{renderInlineMarkdown(item, inlineOptions)}</li>
              ))}
            </ListTag>
          );
        }
        if (block.kind === "hr") {
          return <hr key={idx} className="my-2 border-border" />;
        }
        return (
          <p key={idx} className="whitespace-pre-wrap">
            {renderParagraphLines(block.lines, inlineOptions)}
          </p>
        );
      })}
    </div>
  );
});
