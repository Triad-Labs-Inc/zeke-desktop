import { safeLinkUrl } from "@zeke/shared/messageLinks";
import { isWordCharacter } from "@zeke/shared/messageMarkdown";
import { readStudioLink } from "@zeke/shared/studioLinks";
import { withoutCutOffStudioLink } from "@zeke/shared/studioMentions";
import { Fragment, memo, type ReactNode, useMemo } from "react";
import { useCopyFeedback } from "../../lib/useCopyFeedback.ts";
import { cn } from "../../lib/utils.ts";
import { StudioReferenceLink } from "../studio/studio-reference.tsx";

/**
 * Safe, plain-React Markdown renderer shared by Studio chat messages
 * (assistant replies and user messages) and the File Preview Markdown viewer.
 * Never uses `dangerouslySetInnerHTML`, never executes HTML/script tags, and
 * guarantees O(n) inline scanning with bounded nesting depth.
 */

const maxInlineDepth = 4;
const maxTableColumns = 64;
const maxTableRows = 250;
const maxTableCells = 5_000;

const isWhitespace = (ch: string | undefined): boolean =>
  ch === " " || ch === "\t" || ch === "\n" || ch === "\r";

const isBareUrlStop = (ch: string | undefined): boolean =>
  ch === undefined ||
  isWhitespace(ch) ||
  ch === "<" ||
  ch === ">" ||
  ch === '"' ||
  ch === "'" ||
  ch === "`";

const isTrailingUrlPunctuation = (ch: string): boolean =>
  ch === "." ||
  ch === "," ||
  ch === "!" ||
  ch === "?" ||
  ch === ":" ||
  ch === ";" ||
  ch === "…" ||
  ch === "。";

/**
 * Trims trailing sentence punctuation and unbalanced closing brackets from a
 * bare `http(s)://` token in a single O(k) pass so `(https://example.com/a_(b)).`
 * resolves to `https://example.com/a_(b)` without quadratic rescanning.
 */
const trimBareUrlCandidate = (raw: string): string => {
  let openParen = 0;
  let closeParen = 0;
  let openBracket = 0;
  let closeBracket = 0;
  let openBrace = 0;
  let closeBrace = 0;
  for (let i = 0; i < raw.length; i += 1) {
    switch (raw[i]) {
      case "(":
        openParen += 1;
        break;
      case ")":
        closeParen += 1;
        break;
      case "[":
        openBracket += 1;
        break;
      case "]":
        closeBracket += 1;
        break;
      case "{":
        openBrace += 1;
        break;
      case "}":
        closeBrace += 1;
        break;
    }
  }
  let end = raw.length;
  while (end > 0) {
    const last = raw[end - 1]!;
    if (isTrailingUrlPunctuation(last)) {
      end -= 1;
      continue;
    }
    if (last === ")" && closeParen > openParen) {
      closeParen -= 1;
      end -= 1;
      continue;
    }
    if (last === "]" && closeBracket > openBracket) {
      closeBracket -= 1;
      end -= 1;
      continue;
    }
    if (last === "}" && closeBrace > openBrace) {
      closeBrace -= 1;
      end -= 1;
      continue;
    }
    break;
  }
  return raw.slice(0, end);
};

/**
 * What the text sits on: `default` is a file's own page, `chat` is Studio's
 * answer on the bare page, and `muted` is a message's filled bubble.
 */
export type MarkdownSurface = "default" | "chat" | "muted";

const inlineCodeClassFor = (surface: MarkdownSurface): string =>
  surface === "default"
    ? "rounded border border-border/60 bg-muted/60 px-1.5 py-0.5 font-mono text-detail text-foreground"
    : "font-mono text-detail text-foreground";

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
  readonly surface?: MarkdownSurface;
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

interface BacktickIndex {
  readonly byLength: Map<number, Array<number>>;
  readonly cursorByLength: Map<number, number>;
}

/** Indexes all backtick runs in `text` in a single O(n) pass. */
const buildBacktickIndex = (text: string): BacktickIndex => {
  const byLength = new Map<number, Array<number>>();
  const len = text.length;
  let pos = 0;
  while (pos < len) {
    if (text[pos] === "`") {
      let end = pos + 1;
      while (end < len && text[end] === "`") {
        end += 1;
      }
      const runLen = end - pos;
      const list = byLength.get(runLen);
      if (list !== undefined) {
        list.push(pos);
      } else {
        byLength.set(runLen, [pos]);
      }
      pos = end;
      continue;
    }
    pos += 1;
  }
  return { byLength, cursorByLength: new Map() };
};

/** Finds the next exact run of `runLen` backticks at or after `from` in amortized O(1). */
const findClosingBacktickRun = (index: BacktickIndex, from: number, runLen: number): number => {
  const positions = index.byLength.get(runLen);
  if (positions === undefined) {
    return -1;
  }
  let cursor = index.cursorByLength.get(runLen) ?? 0;
  while (cursor < positions.length && positions[cursor]! < from) {
    cursor += 1;
  }
  index.cursorByLength.set(runLen, cursor);
  return cursor < positions.length ? positions[cursor]! : -1;
};

const renderWebLink = (
  key: number,
  safeUrl: string,
  children: ReactNode,
  onOpenLink: ((url: string) => void) | undefined,
): ReactNode =>
  onOpenLink !== undefined ? (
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
      {children}
    </a>
  ) : (
    // Read-only file previews keep links non-navigating while showing safe addresses on hover.
    <span
      key={key}
      title={safeUrl}
      className="underline decoration-muted-foreground/60 underline-offset-2"
    >
      {children}
    </span>
  );

/**
 * A link to a Studio thread or project, in a conversation. It shows today's title,
 * not the text's own words, and only opens what the window lists; anywhere else,
 * and for one that is gone, those words stay plain (`studio-reference.tsx`).
 */
const renderStudioLink = (
  key: number,
  link: string,
  look: "state" | "mention",
  words: ReactNode,
  options: InlineMarkdownOptions | undefined,
): ReactNode => {
  const target = options?.onOpenLink === undefined ? undefined : readStudioLink(link);
  return target === undefined ? undefined : (
    <StudioReferenceLink key={key} target={target} look={look}>
      {words}
    </StudioReferenceLink>
  );
};

/** Starts a bare Studio link; `readStudioLink` says whether it is one. */
const bareStudioLink =
  /zeke-desktop(?:-dev)?:\/\/studio\/(?:threads|projects)\/[0-9a-f-]{36}(?![0-9a-z/?#-])/iy;

/** How far back a link's label is looked for, so that no text takes long. */
const maxLabelLength = 400;

/**
 * Where the label starts that ends at `end`, just before the `](`, when it has
 * brackets of its own, as a title can; -1 when there is none after `from`.
 */
const labelStart = (text: string, from: number, end: number): number => {
  let depth = 1;
  for (let at = end - 1; at >= Math.max(from, end - maxLabelLength); at -= 1) {
    if (text[at] === "]") depth += 1;
    else if (text[at] === "[") depth -= 1;
    if (depth === 0) return at;
  }
  return -1;
};

const isWordCharAt = (text: string, index: number): boolean => {
  if (index < 0 || index >= text.length) {
    return false;
  }
  return isWordCharacter(text[index]);
};

const renderInlineTokens = (
  text: string,
  options: InlineMarkdownOptions | undefined,
  depth: number,
  allowLinks: boolean,
): ReadonlyArray<ReactNode> => {
  const nodes: Array<ReactNode> = [];
  const len = text.length;
  const allowEmphasis = depth < maxInlineDepth;
  const codeClass = inlineCodeClassFor(options?.surface ?? "default");
  let plainStart = 0;
  let i = 0;
  let key = 0;

  let backtickIndex: BacktickIndex | null = null;
  let nextBoldItalic = -2;
  let nextBold = -2;
  let nextItalic = -2;
  let nextUnderBold = -2;
  let nextUnderItalic = -2;
  let nextStrike = -2;
  let nextOpenBracket = -2;
  let nextCloseBracket = -2;
  let nextOpenParen = -2;
  let nextCloseParen = -2;

  const findNext = (cached: number, needle: string, from: number): number =>
    cached === -1 || cached >= from ? cached : text.indexOf(needle, from);

  /** Finds the next word-boundary closing `__` monotonically in O(n) total time. */
  const findNextValidUnderBold = (from: number): number => {
    if (nextUnderBold === -1 || nextUnderBold >= from) {
      return nextUnderBold;
    }
    let pos = from;
    while (pos < len) {
      const found = text.indexOf("__", pos);
      if (found === -1) {
        nextUnderBold = -1;
        return -1;
      }
      if (!isWhitespace(text[found - 1]) && !isWordCharAt(text, found + 2)) {
        nextUnderBold = found;
        return found;
      }
      pos = found + 2;
    }
    nextUnderBold = -1;
    return -1;
  };

  /** Finds the next single word-boundary closing `_` monotonically in O(n) total time. */
  const findNextValidUnderItalic = (from: number): number => {
    if (nextUnderItalic === -1 || nextUnderItalic >= from) {
      return nextUnderItalic;
    }
    let pos = from;
    while (pos < len) {
      const found = text.indexOf("_", pos);
      if (found === -1) {
        nextUnderItalic = -1;
        return -1;
      }
      if (
        text[found - 1] !== "_" &&
        text[found + 1] !== "_" &&
        !isWhitespace(text[found - 1]) &&
        !isWordCharAt(text, found + 1)
      ) {
        nextUnderItalic = found;
        return found;
      }
      pos = found + 1;
    }
    nextUnderItalic = -1;
    return -1;
  };

  const flushPlain = (end: number) => {
    if (end > plainStart) {
      nodes.push(text.slice(plainStart, end));
    }
  };

  while (i < len) {
    const ch = text[i];

    // Multi-backtick inline code (e.g. `code` or ``a ` b``).
    if (ch === "`") {
      if (backtickIndex === null) {
        backtickIndex = buildBacktickIndex(text);
      }
      let runEnd = i + 1;
      while (runEnd < len && text[runEnd] === "`") {
        runEnd += 1;
      }
      const runLen = runEnd - i;
      const close = findClosingBacktickRun(backtickIndex, runEnd, runLen);
      if (close > runEnd) {
        let codeText = text.slice(runEnd, close);
        if (
          codeText.length >= 2 &&
          codeText.startsWith(" ") &&
          codeText.endsWith(" ") &&
          codeText.trim().length > 0
        ) {
          codeText = codeText.slice(1, -1);
        }
        flushPlain(i);
        key += 1;
        nodes.push(
          <code key={key} className={codeClass}>
            {codeText}
          </code>,
        );
        i = close + runLen;
        plainStart = i;
        continue;
      }
      i = runEnd;
      continue;
    }

    // Bold + italic (`***text***`).
    if (
      allowEmphasis &&
      ch === "*" &&
      text[i + 1] === "*" &&
      text[i + 2] === "*" &&
      text[i + 3] !== "*" &&
      !isWhitespace(text[i + 3])
    ) {
      nextBoldItalic = findNext(nextBoldItalic, "***", i + 3);
      if (nextBoldItalic > i + 3 && !isWhitespace(text[nextBoldItalic - 1])) {
        flushPlain(i);
        key += 1;
        nodes.push(
          <strong key={key} className="font-semibold text-foreground">
            <em className="italic">
              {renderInlineTokens(
                text.slice(i + 3, nextBoldItalic),
                options,
                depth + 1,
                allowLinks,
              )}
            </em>
          </strong>,
        );
        i = nextBoldItalic + 3;
        plainStart = i;
        continue;
      }
      i += 1;
      continue;
    }

    // Bold (`**text**`).
    if (allowEmphasis && ch === "*" && text[i + 1] === "*" && !isWhitespace(text[i + 2])) {
      nextBold = findNext(nextBold, "**", i + 2);
      if (nextBold > i + 2 && !isWhitespace(text[nextBold - 1])) {
        flushPlain(i);
        key += 1;
        nodes.push(
          <strong key={key} className="font-semibold text-foreground">
            {renderInlineTokens(text.slice(i + 2, nextBold), options, depth + 1, allowLinks)}
          </strong>,
        );
        i = nextBold + 2;
        plainStart = i;
        continue;
      }
      i += 1;
      continue;
    }

    // Italic (`*text*`).
    if (allowEmphasis && ch === "*" && text[i + 1] !== "*" && !isWhitespace(text[i + 1])) {
      nextItalic = findNext(nextItalic, "*", i + 1);
      if (nextItalic > i + 1 && !isWhitespace(text[nextItalic - 1])) {
        flushPlain(i);
        key += 1;
        nodes.push(
          <em key={key} className="italic">
            {renderInlineTokens(text.slice(i + 1, nextItalic), options, depth + 1, allowLinks)}
          </em>,
        );
        i = nextItalic + 1;
        plainStart = i;
        continue;
      }
      i += 1;
      continue;
    }

    // Word-boundary bold (`__text__`) — skips interior underscores like `foo__bar` when scanning.
    if (
      allowEmphasis &&
      ch === "_" &&
      text[i + 1] === "_" &&
      !isWordCharAt(text, i - 1) &&
      !isWhitespace(text[i + 2]) &&
      text[i + 2] !== "_"
    ) {
      const close = findNextValidUnderBold(i + 2);
      if (close > i + 2) {
        flushPlain(i);
        key += 1;
        nodes.push(
          <strong key={key} className="font-semibold text-foreground">
            {renderInlineTokens(text.slice(i + 2, close), options, depth + 1, allowLinks)}
          </strong>,
        );
        i = close + 2;
        plainStart = i;
        continue;
      }
      i += 2;
      continue;
    }

    // Word-boundary italic (`_text_`) — never triggers inside `snake_case_names` and skips them as closers.
    if (
      allowEmphasis &&
      ch === "_" &&
      text[i + 1] !== "_" &&
      !isWordCharAt(text, i - 1) &&
      !isWhitespace(text[i + 1])
    ) {
      const close = findNextValidUnderItalic(i + 1);
      if (close > i + 1) {
        flushPlain(i);
        key += 1;
        nodes.push(
          <em key={key} className="italic">
            {renderInlineTokens(text.slice(i + 1, close), options, depth + 1, allowLinks)}
          </em>,
        );
        i = close + 1;
        plainStart = i;
        continue;
      }
      i += 1;
      continue;
    }

    // Strikethrough (`~~text~~`).
    if (allowEmphasis && ch === "~" && text[i + 1] === "~" && !isWhitespace(text[i + 2])) {
      nextStrike = findNext(nextStrike, "~~", i + 2);
      if (nextStrike > i + 2 && !isWhitespace(text[nextStrike - 1])) {
        flushPlain(i);
        key += 1;
        nodes.push(
          <s key={key} className="line-through">
            {renderInlineTokens(text.slice(i + 2, nextStrike), options, depth + 1, allowLinks)}
          </s>,
        );
        i = nextStrike + 2;
        plainStart = i;
        continue;
      }
      i += 2;
      continue;
    }

    // Markdown links (`[label](url)` or local file links).
    if (allowLinks && ch === "[") {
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
                nodes.push(
                  renderWebLink(
                    key,
                    safeUrl,
                    renderInlineTokens(label, options, depth + 1, false),
                    options?.onOpenLink,
                  ),
                );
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
                      {renderInlineTokens(displayLabel, options, depth + 1, false)}
                    </button>,
                  );
                } else {
                  nodes.push(
                    <span
                      key={key}
                      title={displayTitle}
                      className="underline decoration-muted-foreground/50 decoration-dotted underline-offset-2"
                    >
                      {renderInlineTokens(displayLabel, options, depth + 1, false)}
                    </span>,
                  );
                }
                i = nextCloseParen + 1;
                plainStart = i;
                continue;
              }

              const studioLink = renderStudioLink(
                key + 1,
                rawTarget,
                label.startsWith("@") ? "mention" : "state",
                renderInlineTokens(label, options, depth + 1, false),
                options,
              );
              if (studioLink !== undefined) {
                flushPlain(i);
                key += 1;
                nodes.push(studioLink);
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

    // Bare `http://` or `https://` URLs.
    if (
      allowLinks &&
      (ch === "h" || ch === "H") &&
      !isWordCharAt(text, i - 1) &&
      /^https?:\/\//i.test(text.slice(i, i + 8))
    ) {
      let end = i;
      while (end < len && !isBareUrlStop(text[end])) {
        end += 1;
      }
      const candidate = trimBareUrlCandidate(text.slice(i, end));
      const safeUrl = safeLinkUrl(candidate);
      if (safeUrl !== undefined) {
        flushPlain(i);
        key += 1;
        nodes.push(renderWebLink(key, safeUrl, candidate, options?.onOpenLink));
        i += candidate.length;
        plainStart = i;
        continue;
      }
      i = end;
      continue;
    }

    // Bare links to a Studio thread or project.
    if (allowLinks && (ch === "z" || ch === "Z") && !isWordCharAt(text, i - 1)) {
      bareStudioLink.lastIndex = i;
      const link = bareStudioLink.exec(text)?.[0];
      const isLabelled =
        link !== undefined && text.startsWith("](", i - 2) && text[i + link.length] === ")";
      const start = isLabelled ? labelStart(text, plainStart, i - 2) : -1;
      const studioLink =
        link === undefined
          ? undefined
          : renderStudioLink(
              key + 1,
              link,
              "state",
              start === -1 ? link : text.slice(start + 1, i - 2),
              options,
            );
      if (link !== undefined && studioLink !== undefined) {
        flushPlain(start === -1 ? i : start);
        key += 1;
        nodes.push(studioLink);
        i += link.length + (start === -1 ? 0 : 1);
        plainStart = i;
        continue;
      }
    }

    i += 1;
  }

  flushPlain(len);
  return nodes;
};

/**
 * Strict O(n) single-pass inline Markdown scanner (code, bold, italic,
 * strikethrough, safe web/file links, and bare `http(s)://` URLs). Monotonic
 * cursor indices guarantee that repeated unclosed delimiters (e.g. `[a](`
 * repeated thousands of times) never re-scan the remaining line.
 */
export const renderInlineMarkdown = (
  text: string,
  options?: InlineMarkdownOptions,
): ReadonlyArray<ReactNode> => renderInlineTokens(text, options, 0, true);

export type MarkdownTableAlign = "left" | "center" | "right";

export interface MarkdownListItem {
  readonly text: string;
  readonly depth: number;
  readonly checked?: boolean;
}

export type MarkdownBlock =
  | { readonly kind: "heading"; readonly level: number; readonly text: string }
  | { readonly kind: "code"; readonly code: string; readonly language: string | null }
  | { readonly kind: "quote"; readonly lines: ReadonlyArray<string> }
  | {
      readonly kind: "list";
      readonly ordered: boolean;
      readonly start: number;
      readonly items: ReadonlyArray<MarkdownListItem>;
    }
  | {
      readonly kind: "table";
      readonly headers: ReadonlyArray<string>;
      readonly alignments: ReadonlyArray<MarkdownTableAlign>;
      readonly rows: ReadonlyArray<ReadonlyArray<string>>;
    }
  | { readonly kind: "hr" }
  | { readonly kind: "paragraph"; readonly lines: ReadonlyArray<string> };

const isHorizontalRule = (trimmed: string): boolean => /^(-{3,}|\*{3,}|_{3,})$/.test(trimmed);

interface CodeFenceOpen {
  readonly char: "`" | "~";
  readonly length: number;
  readonly language: string | null;
}

const parseCodeFenceOpen = (trimmed: string): CodeFenceOpen | null => {
  const match = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
  if (match === null) {
    return null;
  }
  const marker = match[1]!;
  const info = match[2]!.trim();
  // CommonMark: backtick info strings cannot contain backticks (so ```code``` is inline code).
  if (marker[0] === "`" && info.includes("`")) {
    return null;
  }
  const firstToken = info.split(/\s+/)[0] ?? "";
  const language = firstToken.length > 0 && firstToken.length <= 32 ? firstToken : null;
  return {
    char: marker[0] === "~" ? "~" : "`",
    length: marker.length,
    language,
  };
};

const isCodeFenceClose = (trimmed: string, fence: CodeFenceOpen): boolean => {
  if (trimmed.length < fence.length) {
    return false;
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] !== fence.char) {
      return false;
    }
  }
  return true;
};

/** Splits a GFM table row on unescaped `|` outside matched backtick code spans, stripping outer pipes. */
const splitTableRow = (rawLine: string): Array<string> => {
  const trimmed = rawLine.trim();
  const start = trimmed.startsWith("|") ? 1 : 0;
  const end =
    trimmed.endsWith("|") && !trimmed.endsWith("\\|") ? trimmed.length - 1 : trimmed.length;
  const slice = trimmed.slice(start, end);
  const backticks = slice.includes("`") ? buildBacktickIndex(slice) : null;
  const cells: Array<string> = [];
  let current = "";
  let i = 0;
  while (i < slice.length) {
    const ch = slice[i]!;
    if (ch === "`" && backticks !== null) {
      let runEnd = i + 1;
      while (runEnd < slice.length && slice[runEnd] === "`") {
        runEnd += 1;
      }
      const runLen = runEnd - i;
      const close = findClosingBacktickRun(backticks, runEnd, runLen);
      if (close > runEnd) {
        current += slice.slice(i, close + runLen);
        i = close + runLen;
        continue;
      }
      current += slice.slice(i, runEnd);
      i = runEnd;
      continue;
    }
    if (ch === "\\" && slice[i + 1] === "|") {
      current += "|";
      i += 2;
      continue;
    }
    if (ch === "|") {
      cells.push(current.trim());
      current = "";
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }
  cells.push(current.trim());
  return cells;
};

const parseTableDelimiterRow = (
  rawLine: string,
  expectedCols: number,
): ReadonlyArray<MarkdownTableAlign> | null => {
  if (!rawLine.includes("|") && expectedCols > 1) {
    return null;
  }
  const cells = splitTableRow(rawLine);
  if (cells.length !== expectedCols || cells.length === 0) {
    return null;
  }
  const alignments: Array<MarkdownTableAlign> = [];
  for (const cell of cells) {
    if (!/^:?-{3,}:?$/.test(cell)) {
      return null;
    }
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    alignments.push(left && right ? "center" : right ? "right" : "left");
  }
  return alignments;
};

const isTableStartAt = (lines: ReadonlyArray<string>, index: number): boolean => {
  const headerLine = lines[index];
  const delimLine = lines[index + 1];
  if (headerLine === undefined || delimLine === undefined || !headerLine.includes("|")) {
    return false;
  }
  const headers = splitTableRow(headerLine);
  return (
    headers.length >= 2 &&
    headers.length <= maxTableColumns &&
    parseTableDelimiterRow(delimLine, headers.length) !== null
  );
};

const leadingIndentDepth = (rawLine: string): number => {
  let spaces = 0;
  for (let i = 0; i < rawLine.length; i += 1) {
    if (rawLine[i] === " ") {
      spaces += 1;
    } else if (rawLine[i] === "\t") {
      spaces += 2;
    } else {
      break;
    }
  }
  return Math.min(3, Math.floor(spaces / 2));
};

const parseUnorderedListItem = (rawLine: string): MarkdownListItem | null => {
  const trimmed = rawLine.trim();
  if (!/^[-*+]\s+/.test(trimmed)) {
    return null;
  }
  const depth = leadingIndentDepth(rawLine);
  const body = trimmed.replace(/^[-*+]\s+/, "");
  const taskMatch = /^\[([ xX])\]\s+(.*)$/.exec(body);
  if (taskMatch !== null) {
    return {
      text: taskMatch[2]!,
      depth,
      checked: taskMatch[1]!.toLowerCase() === "x",
    };
  }
  return { text: body, depth };
};

const parseOrderedListItem = (
  rawLine: string,
): { readonly number: number; readonly item: MarkdownListItem } | null => {
  const trimmed = rawLine.trim();
  const match = /^(\d{1,9})\.\s+(.*)$/.exec(trimmed);
  if (match === null) {
    return null;
  }
  return {
    number: Number.parseInt(match[1]!, 10),
    item: {
      text: match[2]!,
      depth: leadingIndentDepth(rawLine),
    },
  };
};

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

    const fence = parseCodeFenceOpen(trimmed);
    if (fence !== null) {
      const codeLines: Array<string> = [];
      i += 1;
      while (i < lines.length && !isCodeFenceClose((lines[i] ?? "").trim(), fence)) {
        codeLines.push(lines[i] ?? "");
        i += 1;
      }
      if (i < lines.length) {
        i += 1;
      }
      blocks.push({ kind: "code", code: codeLines.join("\n"), language: fence.language });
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

    if (isTableStartAt(lines, i)) {
      const headers = splitTableRow(line);
      const alignments = parseTableDelimiterRow(lines[i + 1]!, headers.length)!;
      i += 2;
      const rows: Array<ReadonlyArray<string>> = [];
      let totalCells = headers.length;
      while (
        i < lines.length &&
        rows.length < maxTableRows &&
        totalCells + headers.length <= maxTableCells
      ) {
        const rowLine = lines[i] ?? "";
        const rowTrimmed = rowLine.trim();
        if (
          rowTrimmed.length === 0 ||
          !rowTrimmed.includes("|") ||
          parseCodeFenceOpen(rowTrimmed) !== null ||
          /^(#{1,6})\s+/.test(rowTrimmed) ||
          rowTrimmed.startsWith(">") ||
          isHorizontalRule(rowTrimmed)
        ) {
          break;
        }
        const cells = splitTableRow(rowLine);
        const normalized: Array<string> = [];
        for (let col = 0; col < headers.length; col += 1) {
          normalized.push(cells[col] ?? "");
        }
        rows.push(normalized);
        totalCells += headers.length;
        i += 1;
      }
      blocks.push({ kind: "table", headers, alignments, rows });
      continue;
    }

    const firstUnordered = parseUnorderedListItem(line);
    if (firstUnordered !== null) {
      const items: Array<MarkdownListItem> = [firstUnordered];
      i += 1;
      while (i < lines.length) {
        const nextItem = parseUnorderedListItem(lines[i] ?? "");
        if (nextItem === null) {
          break;
        }
        items.push(nextItem);
        i += 1;
      }
      blocks.push({ kind: "list", ordered: false, start: 1, items });
      continue;
    }

    const firstOrdered = parseOrderedListItem(line);
    if (firstOrdered !== null) {
      const items: Array<MarkdownListItem> = [firstOrdered.item];
      i += 1;
      while (i < lines.length) {
        const nextItem = parseOrderedListItem(lines[i] ?? "");
        if (nextItem === null) {
          break;
        }
        items.push(nextItem.item);
        i += 1;
      }
      blocks.push({ kind: "list", ordered: true, start: firstOrdered.number, items });
      continue;
    }

    const paraLines: Array<string> = [trimmed];
    i += 1;
    while (i < lines.length) {
      const nextRaw = lines[i] ?? "";
      const next = nextRaw.trim();
      if (
        next.length === 0 ||
        /^(#{1,6})\s+/.test(next) ||
        parseCodeFenceOpen(next) !== null ||
        next.startsWith(">") ||
        isHorizontalRule(next) ||
        isTableStartAt(lines, i) ||
        parseUnorderedListItem(nextRaw) !== null ||
        parseOrderedListItem(nextRaw) !== null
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

/** The same for what an agent says, which may break off inside a Studio link: that shows by its words. */
const parseConversationBlocks = (text: string): ReadonlyArray<MarkdownBlock> => {
  const blocks = parseMarkdownBlocks(text);
  const whole = withoutCutOffStudioLink(text);
  // In a code block it is code, as a whole link is.
  return whole === text || blocks.at(-1)?.kind === "code" ? blocks : parseMarkdownBlocks(whole);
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

/** The box of a code block or a table. */
const blockBoxClass: Readonly<Record<MarkdownSurface, string>> = {
  default: "rounded-lg border border-border bg-muted/40",
  chat: "rounded-xl border border-border bg-card",
  muted: "rounded-lg border border-border bg-background/80",
};

const codeBlockClassFor = (surface: MarkdownSurface): string =>
  cn(
    blockBoxClass[surface],
    "overflow-x-auto p-3 font-mono text-xs/5 whitespace-pre text-foreground",
  );

const codeCopyButtonClass =
  "h-6 rounded-sm border border-input bg-quiet-button px-2 font-sans text-xs font-medium text-muted-foreground select-none hover:bg-quiet-button-hover hover:text-foreground focus-visible:border-ring focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none";

function CopyableMarkdownCodeBlock({
  code,
  language,
  surface,
}: {
  readonly code: string;
  readonly language: string | null;
  readonly surface: MarkdownSurface;
}) {
  const { result, copy } = useCopyFeedback("Could not copy a code block");
  const copied = result === "copied";
  if (language !== null) {
    return (
      <div className={cn("min-w-0 overflow-hidden", blockBoxClass[surface])}>
        <div
          data-not-copied=""
          className={cn(
            "flex items-center justify-between gap-2 border-b border-border/70 px-3 py-1.5",
            surface === "chat" ? "bg-card-fill" : "bg-muted/40",
          )}
        >
          <span className="truncate font-mono text-xs text-muted-foreground select-none">
            {language}
          </span>
          <button
            type="button"
            data-code-copy=""
            aria-label={copied ? "Copied" : "Copy code"}
            className={codeCopyButtonClass}
            onClick={() => void copy(code)}
          >
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
        <pre className="overflow-x-auto p-3 font-mono text-xs/5 whitespace-pre text-foreground">
          <code>{code}</code>
        </pre>
      </div>
    );
  }
  return (
    <div className="relative min-w-0">
      <pre className={cn(codeBlockClassFor(surface), "pr-[72px]")}>
        <code>{code}</code>
      </pre>
      <button
        type="button"
        data-code-copy=""
        data-not-copied=""
        aria-label={copied ? "Copied" : "Copy code"}
        className={cn(codeCopyButtonClass, "absolute top-2 right-2")}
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
  inlineOptions: InlineMarkdownOptions | undefined,
  trailing: ReactNode,
): ReactNode => {
  const content = renderInlineMarkdown(text, inlineOptions);
  switch (level) {
    case 1:
      return (
        <h2
          key={key}
          className="mt-2 text-xl font-semibold tracking-tight text-foreground first:mt-0"
        >
          {content}
          {trailing}
        </h2>
      );
    case 2:
      return (
        <h3
          key={key}
          className={cn(
            "mt-2 font-semibold tracking-tight text-foreground first:mt-0",
            // An agent opens a section with `##` far more often than `#`.
            inlineOptions?.surface === "chat" ? "text-xl" : "text-lg",
          )}
        >
          {content}
          {trailing}
        </h3>
      );
    case 3:
      return (
        <h4 key={key} className="mt-1 text-base font-semibold text-foreground first:mt-0">
          {content}
          {trailing}
        </h4>
      );
    case 4:
      return (
        <h5 key={key} className="mt-1 text-reading font-semibold text-foreground first:mt-0">
          {content}
          {trailing}
        </h5>
      );
    default:
      return (
        <h6 key={key} className="mt-1 text-reading font-semibold text-muted-foreground first:mt-0">
          {content}
          {trailing}
        </h6>
      );
  }
};

const listIndentClass = (depth: number): string => {
  switch (depth) {
    case 1:
      return "ml-4";
    case 2:
      return "ml-8";
    case 3:
      return "ml-12";
    default:
      return "";
  }
};

const tableAlignClass = (align: MarkdownTableAlign | undefined): string => {
  switch (align) {
    case "center":
      return "text-center";
    case "right":
      return "text-right";
    default:
      return "text-left";
  }
};

export const MarkdownContent = memo(function MarkdownContent({
  text,
  className,
  showCopyButton = false,
  surface = "default",
  after = null,
  onOpenLink,
  resolveLocalLink,
}: {
  readonly text: string;
  readonly className?: string;
  readonly showCopyButton?: boolean;
  readonly surface?: MarkdownSurface;
  readonly after?: ReactNode;
  readonly onOpenLink?: ((url: string) => void) | undefined;
  readonly resolveLocalLink?:
    | ((filePath: string, label: string, rawTarget: string) => MarkdownLocalLinkResolution | null)
    | undefined;
}) {
  const drawsStudioLinks = onOpenLink !== undefined;
  const blocks = useMemo(
    () => (drawsStudioLinks ? parseConversationBlocks(text) : parseMarkdownBlocks(text)),
    [text, drawsStudioLinks],
  );
  const inlineOptions = useMemo<InlineMarkdownOptions | undefined>(
    () =>
      onOpenLink !== undefined || resolveLocalLink !== undefined || surface !== "default"
        ? {
            ...(onOpenLink !== undefined ? { onOpenLink } : {}),
            ...(resolveLocalLink !== undefined ? { resolveLocalLink } : {}),
            ...(surface !== "default" ? { surface } : {}),
          }
        : undefined,
    [onOpenLink, resolveLocalLink, surface],
  );
  const lastIndex = blocks.length - 1;
  const lastBlock = blocks[lastIndex];
  const afterBelow =
    after !== null &&
    (lastBlock === undefined ||
      lastBlock.kind === "code" ||
      lastBlock.kind === "table" ||
      lastBlock.kind === "hr");

  return (
    <div
      data-markdown=""
      className={cn("flex min-w-0 flex-col gap-3 wrap-anywhere text-foreground", className)}
    >
      {blocks.map((block, idx) => {
        const trailing = idx === lastIndex && !afterBelow ? after : null;
        if (block.kind === "heading") {
          return renderMarkdownHeading(block.level, block.text, idx, inlineOptions, trailing);
        }
        if (block.kind === "code") {
          return showCopyButton ? (
            <CopyableMarkdownCodeBlock
              key={idx}
              code={block.code}
              language={block.language}
              surface={surface}
            />
          ) : (
            <pre key={idx} className={codeBlockClassFor(surface)}>
              <code>{block.code}</code>
            </pre>
          );
        }
        if (block.kind === "quote") {
          return (
            <blockquote
              key={idx}
              className={cn(
                blockBoxClass[surface],
                "px-3.5 py-2 whitespace-pre-wrap text-muted-foreground italic",
              )}
            >
              {renderParagraphLines(block.lines, inlineOptions)}
              {trailing}
            </blockquote>
          );
        }
        if (block.kind === "table") {
          return (
            <div
              key={idx}
              className={cn(
                blockBoxClass[surface],
                "min-w-0 overflow-x-auto",
                surface === "default" && "bg-background",
              )}
            >
              <table className="w-full border-collapse text-detail">
                <thead>
                  <tr
                    className={cn(
                      "border-b border-border",
                      surface === "chat" ? "bg-card-fill" : "bg-muted/40",
                    )}
                  >
                    {block.headers.map((header, colIdx) => (
                      <th
                        key={colIdx}
                        data-align={block.alignments[colIdx]}
                        className={cn(
                          "px-3 py-2 font-medium text-foreground",
                          tableAlignClass(block.alignments[colIdx]),
                        )}
                      >
                        {renderInlineMarkdown(header, inlineOptions)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {block.rows.map((row, rowIdx) => (
                    <tr key={rowIdx} className="border-t border-border/70">
                      {row.map((cell, colIdx) => (
                        <td
                          key={colIdx}
                          data-align={block.alignments[colIdx]}
                          className={cn(
                            "px-3 py-2 align-top text-foreground",
                            tableAlignClass(block.alignments[colIdx]),
                          )}
                        >
                          {renderInlineMarkdown(cell, inlineOptions)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        if (block.kind === "list") {
          const hasTasks = !block.ordered && block.items.some((item) => item.checked !== undefined);
          if (block.ordered) {
            return (
              <ol key={idx} start={block.start} className="list-decimal space-y-1 pl-6">
                {block.items.map((item, itemIdx) => (
                  <li key={itemIdx} data-depth={item.depth} className={listIndentClass(item.depth)}>
                    {renderInlineMarkdown(item.text, inlineOptions)}
                    {itemIdx === block.items.length - 1 ? trailing : null}
                  </li>
                ))}
              </ol>
            );
          }
          return (
            <ul
              key={idx}
              className={cn("space-y-1", hasTasks ? "list-none pl-1" : "list-disc pl-5")}
            >
              {block.items.map((item, itemIdx) => (
                <li
                  key={itemIdx}
                  data-depth={item.depth}
                  data-checked={item.checked}
                  className={cn(
                    listIndentClass(item.depth),
                    item.checked !== undefined ? "flex items-baseline gap-2" : undefined,
                  )}
                >
                  {item.checked !== undefined ? (
                    <>
                      <span
                        aria-hidden="true"
                        className={cn(
                          "inline-flex size-3.5 shrink-0 translate-y-[2px] items-center justify-center rounded-[3px] border text-xs/none",
                          item.checked
                            ? "border-foreground/70 bg-foreground text-background"
                            : "border-border-strong bg-background text-transparent",
                        )}
                      >
                        ✓
                      </span>
                      <span data-not-copied="" className="sr-only">
                        {item.checked ? "Completed task: " : "Incomplete task: "}
                      </span>
                    </>
                  ) : null}
                  <span className={item.checked !== undefined ? "min-w-0 flex-1" : undefined}>
                    {renderInlineMarkdown(item.text, inlineOptions)}
                    {itemIdx === block.items.length - 1 ? trailing : null}
                  </span>
                </li>
              ))}
            </ul>
          );
        }
        if (block.kind === "hr") {
          return <hr key={idx} className="my-2 border-border" />;
        }
        return (
          <p key={idx} className="whitespace-pre-wrap">
            {renderParagraphLines(block.lines, inlineOptions)}
            {trailing}
          </p>
        );
      })}
      {afterBelow ? <div className="select-none">{after}</div> : null}
    </div>
  );
});
