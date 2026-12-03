import { cutToCodePoints } from "@zeke/shared/linkPreviewRules";

/**
 * A preview's texts as plain text: what a page's `<head>` or a Slack
 * unfurl gives is hostile, so every text a preview keeps goes through
 * {@link plainPreviewText}. Every step reads the text once, front to
 * back: no pattern here can backtrack.
 */

/** The named character references a page's metadata commonly uses; any other stays as written. */
const namedEntities: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  laquo: "«",
  raquo: "»",
  lsquo: "‘",
  rsquo: "’",
  sbquo: "‚",
  ldquo: "“",
  rdquo: "”",
  bdquo: "„",
  middot: "·",
  bull: "•",
  copy: "©",
  reg: "®",
  trade: "™",
  deg: "°",
  euro: "€",
  pound: "£",
  yen: "¥",
  cent: "¢",
  times: "×",
  divide: "÷",
};

/** The longest reference read after `&`: `#x10FFFF` and the longest name above. */
const entityMaxLength = 8;

/** The character a numeric reference names, or U+FFFD for one that is no character. */
const fromCodePoint = (code: number) =>
  Number.isSafeInteger(code) && code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
    ? String.fromCodePoint(code)
    : "�";

/**
 * `text` with its HTML character references decoded once: the named ones
 * above, and every decimal (`&#39;`) and hexadecimal (`&#x27;`) one, with
 * or without the closing `;`. A reference that decodes to `&` is not read
 * again, so `&amp;lt;` becomes `&lt;`, as a browser shows it.
 */
export const decodeEntities = (text: string): string => {
  let out = "";
  let index = 0;
  while (index < text.length) {
    const amp = text.indexOf("&", index);
    if (amp < 0) {
      out += text.slice(index);
      break;
    }
    out += text.slice(index, amp);
    let end = amp + 1;
    while (end < text.length && end - amp <= entityMaxLength && /[#0-9A-Za-z]/.test(text[end]!)) {
      end += 1;
    }
    const name = text.slice(amp + 1, end);
    const closed = text[end] === ";";
    let decoded: string | undefined;
    if (/^#[0-9]{1,7}$/.test(name)) {
      decoded = fromCodePoint(Number(name.slice(1)));
    } else if (/^#[xX][0-9A-Fa-f]{1,6}$/.test(name)) {
      decoded = fromCodePoint(Number.parseInt(name.slice(2), 16));
    } else if (closed) {
      decoded = namedEntities[name.toLowerCase()];
    }
    if (decoded === undefined) {
      out += "&";
      index = amp + 1;
    } else {
      out += decoded;
      index = closed ? end + 1 : end;
    }
  }
  return out;
};

/**
 * `text` without anything that reads as a tag: from a `<` followed by a
 * letter, `/`, `!` or `?` to the next `>` (or the end, when there is
 * none). A `<` before anything else (`a < b`) stays.
 */
export const stripTags = (text: string): string => {
  let out = "";
  let index = 0;
  while (index < text.length) {
    const open = text.indexOf("<", index);
    if (open < 0) {
      out += text.slice(index);
      break;
    }
    out += text.slice(index, open);
    const next = text[open + 1];
    if (next !== undefined && /[A-Za-z/!?]/.test(next)) {
      const close = text.indexOf(">", open + 1);
      if (close < 0) {
        break;
      }
      // A tag between words still parts them.
      out += " ";
      index = close + 1;
    } else {
      out += "<";
      index = open + 1;
    }
  }
  return out;
};

/**
 * Characters a preview never shows: control characters, the line and
 * paragraph separators, lone surrogates, and invisible format characters
 * (the direction overrides and isolates among them, which could make a
 * title read as something else), except the zero-width joiner and
 * non-joiner, which emoji and some scripts need. Spaces of every kind
 * become one plain space later.
 */
const droppedCharacter = /[\p{Cc}\p{Cs}\u2028\u2029]|(?![\u200C\u200D])\p{Cf}/gu;

/** Any run of white space. */
const whiteSpace = /\s+/gu;

/**
 * A text a preview may keep, from a page or Slack: references decoded,
 * tags removed (markup is never kept: the window shows plain text),
 * invisible and control characters dropped, white space collapsed to
 * single spaces and trimmed, cut to `maxLength` characters (code points).
 * `null` when nothing is left.
 */
export const plainPreviewText = (
  text: string | null | undefined,
  maxLength: number,
): string | null => {
  if (text === null || text === undefined) {
    return null;
  }
  // Read no more than a generous multiple of what is kept: a title of a
  // megabyte is cut long before it is cleaned.
  const bounded = text.slice(0, maxLength * 16);
  const plain = stripTags(decodeEntities(stripTags(bounded)))
    // Spaces first, so a line break parts words rather than vanishing
    // with the control characters.
    .replace(whiteSpace, " ")
    .replace(droppedCharacter, "")
    .replace(whiteSpace, " ")
    .trim();
  const cut = cutToCodePoints(plain, maxLength).trim();
  return cut === "" ? null : cut;
};
