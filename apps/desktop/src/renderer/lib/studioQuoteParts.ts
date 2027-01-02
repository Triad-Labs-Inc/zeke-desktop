import { quotedLines } from "@zeke/shared/studioPassages";

/**
 * A Studio message as text and quotes in turn. The draft stays one string, with each quote as
 * Markdown's own (`quotedLines`), so keeping, queueing, retrying and sending know nothing of them.
 */

export interface StudioMessagePart {
  readonly kind: "text" | "quote";
  readonly text: string;
}

const fence = /^ {0,3}(`{3,}|~{3,})/u;
const quoteLine = /^ {0,3}>/u;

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
    const marker = fence.exec(line)?.[1];
    if (marker !== undefined) {
      if (openFence === null) openFence = marker;
      else if (marker.startsWith(openFence)) openFence = null;
    }
    text.push(line);
  }
  closeQuote();
  return [...parts, { kind: "text", text: text.join("\n") }];
};

/** The draft the parts stand for. */
export const studioDraftOfParts = (parts: ReadonlyArray<StudioMessagePart>): string =>
  parts
    .filter(({ text }, index) => text !== "" || (index === 0 && parts.length === 1))
    .map(({ kind, text }) => (kind === "quote" ? quotedLines(text) : text))
    .join("\n\n");

export const hasStudioQuote = (parts: ReadonlyArray<StudioMessagePart>): boolean =>
  parts.some(({ kind }) => kind === "quote");
