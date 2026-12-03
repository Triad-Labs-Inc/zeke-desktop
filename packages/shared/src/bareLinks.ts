import { endsUrl, escapable, isWordCharacter } from "./markdownCharacters.ts";
import { safeLinkUrl } from "./messageLinks.ts";
import { topLevelDomains } from "./topLevelDomains.ts";

/**
 * The links a message's text holds with no Markdown around them, for the
 * message parser (`messageMarkdown.ts`, whose header says where they are
 * read): a bare `http://` or `https://` URL, and a bare domain such as
 * `zeke.so` or `docs.zeke.so/billing`, which opens as `https://` and the
 * domain. Each one's url passes `safeLinkUrl`, or the text stays as typed.
 * It imports no Effect, so the window bundles it as it is.
 *
 * A bare domain is ASCII labels of letters, digits and hyphens (none
 * starting or ending with one) joined by dots, at least two, the last a
 * top-level domain on IANA's list (`topLevelDomains.ts`) but those that
 * read as file names ({@link fileLikeTopLevelDomains}), in any case. So
 * `notes.md`, `v1.2.3` and `e.g.` stay text. It is never part of a word
 * (a combining mark counts as one's letter), an email address, even with
 * formatting markers between (`a@**zeke.so**`), or a path (see
 * {@link mayStartBareDomain}, and nothing may follow it that would make
 * it one: a letter or mark, `@`, `_` inside a word, or a port), and the
 * parser never looks in code or a link's label. A
 * `/`, `?` or `#` right after it starts a path, which ends as a bare URL
 * ends. Only ASCII domains are read; an internationalised one links only
 * in its `xn--` form.
 *
 * Every search moves only forward and is bounded by the text, and only
 * the first character of a run of domain characters can start a domain,
 * so each run is read once and the parser stays linear.
 */

/**
 * Top-level domains on IANA's list that read as file names, which a bare
 * domain never ends in, so `notes.md` and `build.zip` stay text.
 */
export const fileLikeTopLevelDomains: ReadonlySet<string> = new Set([
  "zip",
  "mov",
  "md",
  "py",
  "sh",
  "rs",
  "pl",
]);

const linkedTopLevelDomains: ReadonlySet<string> = new Set(
  topLevelDomains.filter((domain) => !fileLikeTopLevelDomains.has(domain)),
);

/** Whether a bare domain may end in `label`: on IANA's list and not file-like, in any case. */
export const isLinkedTopLevelDomain = (label: string) =>
  linkedTopLevelDomains.has(label.toLowerCase());

/** A bare link the parser found: where it ends, its url, and which kind it is. */
export interface BareLink {
  readonly end: number;
  /** The url from `safeLinkUrl`, `undefined` when it is refused: the text stays as typed. */
  readonly url: string | undefined;
  readonly bare: "url" | "domain";
}

/**
 * The bare URL (at an `h` or `H`) or bare domain that starts at `start`,
 * read up to `to` in a part of the text that starts at `from`, or
 * `undefined` when there is none.
 */
export function bareLinkAt(
  source: string,
  start: number,
  from: number,
  to: number,
): BareLink | undefined {
  const character = source[start];
  const url =
    character === "h" || character === "H" ? readBareUrl(source, start, from, to) : undefined;
  if (url !== undefined) {
    return { ...url, bare: "url" };
  }
  const domain = mayStartBareDomain(source, start, from)
    ? readBareDomain(source, start, to)
    : undefined;
  return domain === undefined ? undefined : { ...domain, bare: "domain" };
}

/**
 * Characters dropped from the end of a bare URL, as GitHub does, with the
 * closing quotes, the ellipsis and the CJK full stops and closing brackets
 * a sentence puts after a link (`“zeke.so/x”`, `zeke.so/x…`).
 */
const trailingPunctuation = new Set([
  ".",
  ",",
  ":",
  ";",
  "!",
  "?",
  "'",
  '"',
  "*",
  "_",
  "~",
  "\u201D", // ”
  "\u2019", // ’
  "\u00BB", // »
  "\u203A", // ›
  "\u2026", // …
  "\u3002", // 。
  "\u3001", // 、
  "\uFF0C", // ，
  "\uFF0E", // ．
  "\uFF01", // ！
  "\uFF1F", // ？
  "\u300D", // 」
  "\u300F", // 』
  "\u3011", // 】
  "\u3009", // 〉
  "\u300B", // 》
]);

/**
 * The brackets a bare URL keeps only balanced: a closing one at its end
 * with no opening one inside it is the sentence's (`(see zeke.so/x)`,
 * `[zeke.so/docs]`), and a link to `…/Foo_(bar)` keeps its own.
 */
const balancedBrackets: ReadonlyMap<string, string> = new Map([
  [")", "("],
  ["]", "["],
  ["}", "{"],
]);
const openingBrackets: ReadonlySet<string> = new Set(balancedBrackets.values());

/** Where a bare URL cannot continue, besides `endsUrl`. */
const endsBareUrl = (character: string) =>
  endsUrl(character) || character === "<" || character === ">" || character === "`";

/**
 * A letter, a digit or a combining mark: what a bare link may not touch.
 * A mark joins the character before it (`zeke.so` with an accent on its
 * `o`), so a link that stopped before it would split a letter. Only the
 * bare links count marks: the emphasis markers keep `isWordCharacter`.
 */
const isWordOrMark = (character: string | undefined) =>
  isWordCharacter(character) || (character !== undefined && /\p{M}/u.test(character));

/** The formatting markers a bare domain may sit inside: `**zeke.so**`, `_zeke.so_`. */
const isFormattingMarker = (character: string | undefined) =>
  character === "*" || character === "_" || character === "~";

/** An ASCII letter or digit: what a domain's label starts with. */
const isAsciiAlphanumeric = (character: string | undefined) => {
  const code = character?.charCodeAt(0) ?? 0;
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
};

/** A character of a domain: an ASCII letter, a digit, a hyphen or a dot. */
const isDomainCharacter = (character: string | undefined) =>
  character === "." || character === "-" || isAsciiAlphanumeric(character);

/**
 * Characters after which no bare domain starts: it would be part of an
 * email address (`@`), a path (`/`, `\`), a longer name (`.`, `-`) or
 * another URL (`:`).
 */
const beforeNoDomain = new Set(["@", "/", "\\", ".", ":", "-"]);

/** The longest domain, and the longest label of one, as DNS allows. */
const domainMaxLength = 253;
const labelMaxLength = 63;

/**
 * Reads a bare `http://` or `https://` URL starting at `start`. `undefined`
 * when there is none there; it must not follow a letter or digit, so
 * `xhttp://` is plain. Otherwise where the URL ends, after trailing
 * punctuation is dropped, and the url from `safeLinkUrl`.
 */
function readBareUrl(
  source: string,
  start: number,
  from: number,
  to: number,
): { end: number; url: string | undefined } | undefined {
  if (start > from && isWordOrMark(source[start - 1])) {
    return undefined;
  }
  const scheme = source.slice(start, start + 8).toLowerCase();
  if (!scheme.startsWith("http://") && !scheme.startsWith("https://")) {
    return undefined;
  }

  const end = bareUrlEnd(source, start, start, to);
  if (end <= start) {
    return undefined;
  }
  return { end, url: safeLinkUrl(source.slice(start, end)) };
}

/**
 * Where a bare URL that starts at `start` ends: before whitespace, `<`,
 * `>`, a backtick or a backslash that escapes punctuation, then without
 * trailing punctuation and unbalanced `)`, `]` and `}`, but never before
 * `keep`. One pass forward, then one back over the end.
 */
function bareUrlEnd(source: string, start: number, keep: number, to: number): number {
  let end = start;
  // How many of each bracket the URL holds, opening and closing.
  const counts = new Map<string, number>();
  while (end < to && !endsBareUrl(source[end]!)) {
    const character = source[end]!;
    // A backslash before punctuation is an escape, not part of the URL
    // (`safeLinkUrl` refuses every URL with a backslash anyway), so
    // `https://a.example/\<!here>` keeps its `<` plain.
    if (character === "\\" && end + 1 < to && escapable.has(source[end + 1]!)) {
      break;
    }
    if (balancedBrackets.has(character) || openingBrackets.has(character)) {
      counts.set(character, (counts.get(character) ?? 0) + 1);
    }
    end += 1;
  }
  while (end > keep) {
    const last = source[end - 1]!;
    const opening = balancedBrackets.get(last);
    if (trailingPunctuation.has(last)) {
      end -= 1;
    } else if (opening !== undefined && (counts.get(last) ?? 0) > (counts.get(opening) ?? 0)) {
      counts.set(last, (counts.get(last) ?? 0) - 1);
      end -= 1;
    } else {
      break;
    }
  }
  return end;
}

/**
 * Whether a bare domain may start at `at`, in a part of the text that
 * starts at `from`: an ASCII letter or digit that follows no letter,
 * digit, combining mark or {@link beforeNoDomain} character, and, past
 * any formatting markers right before it (`*`, `_`, `~`), no letter,
 * digit, mark or `@` (`a@**zeke.so**` and `user@_example.com_` are an
 * address; `my_lib.so` a name; an italics marker such as `_zeke.so_` is
 * fine). The parser stops its plain text there to ask {@link bareLinkAt}.
 *
 * Past a marker run only a letter, digit, mark or `@` blocks, never the
 * other {@link beforeNoDomain} characters: they block a domain they touch
 * because it would continue a path or a name, and a marker between ends
 * that (`docs/_x.so_` reads as `docs/` and an italic `x.so`, which links),
 * while an address or a word goes on through markers, which the parser
 * reads only at a word's edge.
 *
 * The look back over markers reads only the run of markers right before
 * `at`, which only `at` follows, so each run is read once.
 */
export function mayStartBareDomain(source: string, at: number, from: number): boolean {
  if (!isAsciiAlphanumeric(source[at])) {
    return false;
  }
  if (at === from) {
    return true;
  }
  const before = source[at - 1]!;
  if (isWordOrMark(before) || beforeNoDomain.has(before)) {
    return false;
  }
  let past = at - 1;
  while (past >= from && isFormattingMarker(source[past])) {
    past -= 1;
  }
  if (past === at - 1 || past < from) {
    return true;
  }
  const beforeMarkers = source[past];
  return !(isWordOrMark(beforeMarkers) || beforeMarkers === "@");
}

/**
 * Reads a bare domain starting at `start`, where {@link mayStartBareDomain}
 * says one may start. `undefined` when there is none (see the top of this
 * file); otherwise where it ends, with its path if one follows, and the
 * url from `safeLinkUrl` of `https://` and the text.
 */
function readBareDomain(
  source: string,
  start: number,
  to: number,
): { end: number; url: string | undefined } | undefined {
  let scanned = start;
  while (scanned < to && isDomainCharacter(source[scanned])) {
    scanned += 1;
  }
  // A sentence's full stop is not the domain's: `see zeke.so.`
  let hostEnd = scanned;
  while (hostEnd > start && source[hostEnd - 1] === ".") {
    hostEnd -= 1;
  }
  if (hostEnd - start > domainMaxLength) {
    return undefined;
  }
  const labels = source.slice(start, hostEnd).split(".");
  if (
    labels.length < 2 ||
    !labels.every(
      (label) =>
        label.length > 0 &&
        label.length <= labelMaxLength &&
        !label.startsWith("-") &&
        !label.endsWith("-"),
    ) ||
    !isLinkedTopLevelDomain(labels.at(-1)!)
  ) {
    return undefined;
  }
  // Not part of a longer word or name, an email address (`zeke.so@x`) or
  // a host with a port (`zeke.so:8080`).
  const after = scanned < to ? source[scanned] : undefined;
  if (
    isWordOrMark(after) ||
    after === "@" ||
    (after === "_" && scanned + 1 < to && isWordOrMark(source[scanned + 1])) ||
    (after === ":" && scanned + 1 < to && /[0-9]/.test(source[scanned + 1]!))
  ) {
    return undefined;
  }
  let end = hostEnd;
  if (hostEnd === scanned && (after === "/" || after === "?" || after === "#")) {
    end = bareUrlEnd(source, start, hostEnd, to);
  }
  return { end, url: safeLinkUrl(`https://${source.slice(start, end)}`) };
}
