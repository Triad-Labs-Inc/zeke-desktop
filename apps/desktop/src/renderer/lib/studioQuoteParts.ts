import { quotedLines } from "@zeke/shared/studioPassages";

/**
 * A Studio message as text and quotes in turn. The draft stays one string, with each quote as
 * Markdown's own (`quotedLines`), so keeping, queueing, retrying and sending know nothing of them.
 */

export interface StudioMessagePart {
  readonly kind: "text" | "quote";
  readonly text: string;
}

// Not `.`, which stops at the `\r` of a line that ends in `\r\n`.
const fence = /^ {0,3}(`{3,}(?![^\n]*`)|~{3,})([^\n]*)/u;
const quoteLine = /^ {0,3}>/u;

/** The fence a code block is open with after `line`, or `null` outside of one. */
const fenceAfter = (open: string | null, line: string): string | null => {
  const [, marker = "", info = ""] = fence.exec(line) ?? [];
  if (open === null) return marker === "" ? null : marker;
  return marker !== "" && marker.startsWith(open) && info.trim() === "" ? null : open;
};

/** The place in `text` nearest to `at` where a quote does not become part of a code block. */
export const placeOutsideCode = (text: string, at: number): number => {
  let open: string | null = null;
  let start = 0;
  for (const line of text.split("\n")) {
    if (open === null && start >= at) return at;
    const end = start + line.length;
    const wasOpen = open !== null;
    open = fenceAfter(open, line);
    if (wasOpen && open === null && at <= end) return end;
    start = end + 1;
  }
  return open === null ? at : text.length;
};

/** `text` with a code block that is still open at its end closed, or it takes in the quote after it. */
const withCodeClosed = (text: string): string => {
  const open = text.split("\n").reduce<string | null>(fenceAfter, null);
  return open === null ? text : `${text}\n${open}`;
};

/** Text first and last, and between any two quotes, so that there is always a place to write. */
export const studioMessageParts = (draft: string): ReadonlyArray<StudioMessagePart> => {
  const parts: Array<StudioMessagePart> = [];
  let text: Array<string> = [];
  let quote: Array<string> = [];
  let openFence: string | null = null;
  const closeQuote = () => {
    if (quote.length === 0) return;
    // One blank line on each side is what sets a quote apart, and no words of the person's.
    if (text.length > 1 && text.at(-1) === "") text.pop();
    parts.push({ kind: "text", text: text.join("\n") }, { kind: "quote", text: quote.join("\n") });
    text = [];
    quote = [];
  };
  let isAfterQuote = false;
  for (const line of draft.split("\n")) {
    if (openFence === null && quoteLine.test(line)) {
      quote.push(line.replace(/^ {0,3}> ?/u, ""));
      isAfterQuote = true;
      continue;
    }
    closeQuote();
    if (isAfterQuote && line === "") {
      isAfterQuote = false;
      continue;
    }
    isAfterQuote = false;
    openFence = fenceAfter(openFence, line);
    text.push(line);
  }
  closeQuote();
  return [...parts, { kind: "text", text: text.join("\n") }];
};

/** The draft the parts stand for. */
export const studioDraftOfParts = (parts: ReadonlyArray<StudioMessagePart>): string =>
  parts
    .filter(({ text }, index) => text !== "" || (index === 0 && parts.length === 1))
    .map(({ kind, text }, index, shown) => {
      if (kind === "quote") return quotedLines(text);
      return index === shown.length - 1 ? text : withCodeClosed(text);
    })
    .join("\n\n");
