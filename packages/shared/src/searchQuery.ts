/**
 * Workspace search's tabs, limits, operators and highlighting, without
 * Effect, so the desktop window can read them too. The Schemas are in
 * `Search.ts`.
 *
 * What the search box holds is free text and operators:
 *
 * - `in:#channel` (or `in:channel`): only that channel;
 * - `from:@person` (or `from:person`, or `from:@"Ada Lovelace"`): only
 *   messages by that person;
 * - `has:file`, `has:link`: only messages with a file, or a link;
 * - `is:pinned`: only pinned messages (with `in:`, a channel's pins).
 *
 * Operator keys and `has:` and `is:` values are read in any case. A token that only
 * looks like an operator (`has:image`, `foo:bar`) stays free text. The
 * window resolves a channel's or a person's name to its id and sends the
 * ids (`workspaceSearchPath`); the server reads only free text in `q`.
 *
 * Free text matches whole words by their start (`dep` finds `deploy`),
 * every word in any order; a `"quoted phrase"` matches those words in
 * that order. Words are split where Postgres' search splits them
 * ({@link searchTextParts}), so the highlight ({@link highlightSegments})
 * marks what the server matched.
 */

/** The tabs of the search results: messages, docs, files, channels and people. */
export const searchTabs = ["messages", "docs", "files", "channels", "people"] as const;

export type SearchTab = (typeof searchTabs)[number];

/** Whether `text` is one of {@link searchTabs}. */
export const isSearchTab = (text: string): text is SearchTab =>
  (searchTabs as ReadonlyArray<string>).includes(text);

/** The words of the tabs, as the search results show them. */
export const searchTabLabels: Readonly<Record<SearchTab, string>> = {
  messages: "Messages",
  docs: "Docs",
  files: "Files",
  channels: "Channels",
  people: "People",
};

/**
 * How messages, docs and files are ordered: newest first (a doc by when
 * its text last changed), or the best matches first (newest first among
 * equals). Channels and people are always by name.
 */
export const searchSorts = ["newest", "relevant"] as const;

export type SearchSort = (typeof searchSorts)[number];

/** Whether `text` is one of {@link searchSorts}. */
export const isSearchSort = (text: string): text is SearchSort =>
  (searchSorts as ReadonlyArray<string>).includes(text);

/**
 * The kinds of file the Files tab can keep: every file, an image (one of
 * `fileKinds` in `messageFileRules.ts`), a video, a sound or a PDF (the
 * families of `mediaKinds`), or any other file.
 */
export const searchFileTypes = ["all", "image", "video", "audio", "pdf", "other"] as const;

export type SearchFileType = (typeof searchFileTypes)[number];

/** Whether `text` is one of {@link searchFileTypes}. */
export const isSearchFileType = (text: string): text is SearchFileType =>
  (searchFileTypes as ReadonlyArray<string>).includes(text);

/** How many hits one page holds when the request does not say. */
export const searchPageSize = 20;

/** The most hits one page may hold. */
export const searchMaxLimit = 50;

/** The longest `q` the server takes, in UTF-16 code units (`String.length`). */
export const searchMaxQueryLength = 200;

/** The longest `authorUserId` (`from:`) the server takes. */
export const searchMaxAuthorUserIdLength = 255;

/** The most words and phrases one search matches; the rest are ignored. */
export const searchMaxTerms = 12;

/** How many code points of a message a hit's excerpt shows. */
export const searchExcerptLength = 160;

// ---------------------------------------------------------------------------
// Operators.

/** What the search box holds, read ({@link parseSearchQuery}). */
export interface ParsedSearchQuery {
  /**
   * The free text: every token that is not an operator, in order, one
   * space apart, a quoted phrase in its quotes. Empty with none.
   */
  readonly text: string;
  /** The last `in:` channel's name, without `#`; `null` with none. */
  readonly inChannel: string | null;
  /** The last `from:` person's name, without `@`; `null` with none. */
  readonly fromPerson: string | null;
  readonly hasFile: boolean;
  readonly hasLink: boolean;
  /** `is:pinned`: only pinned messages. */
  readonly isPinned: boolean;
}

/** Nothing typed. */
export const emptySearchQuery: ParsedSearchQuery = {
  text: "",
  inChannel: null,
  fromPerson: null,
  hasFile: false,
  hasLink: false,
  isPinned: false,
};

const isQuote = (character: string | undefined) =>
  character === '"' || character === "“" || character === "”";

const isSpace = (character: string | undefined) => character !== undefined && /\s/u.test(character);

/** An operator whose value may be quoted, right up to its opening quote. */
const quotedOperatorStart = /^(?:in|from):[#@]?["“”]$/iu;

/**
 * The tokens of `input`: runs of non-space, a `"phrase"` (to its closing
 * quote, or the end), and an `in:`/`from:` whose value is quoted, with
 * its spaces.
 */
const tokensOf = (input: string): Array<string> => {
  const characters = Array.from(input);
  const tokens: Array<string> = [];
  let index = 0;
  while (index < characters.length) {
    while (isSpace(characters[index])) {
      index += 1;
    }
    if (index >= characters.length) {
      break;
    }
    let token = "";
    if (isQuote(characters[index])) {
      token = '"';
      index += 1;
      while (index < characters.length && !isQuote(characters[index])) {
        token += characters[index];
        index += 1;
      }
      index += 1;
      tokens.push(`${token}"`);
      continue;
    }
    while (index < characters.length && !isSpace(characters[index])) {
      const character = characters[index] ?? "";
      token += character;
      index += 1;
      if (isQuote(character) && quotedOperatorStart.test(token)) {
        while (index < characters.length && !isQuote(characters[index])) {
          token += characters[index];
          index += 1;
        }
        index += 1;
        token += '"';
        break;
      }
    }
    tokens.push(token);
  }
  return tokens;
};

/** A token's value after `key:`, without its quotes and its leading `sigil`, trimmed. */
const operatorValue = (raw: string, sigil: string) => {
  let value = raw;
  if (value.startsWith(sigil)) {
    value = value.slice(sigil.length);
  }
  const unquoted =
    isQuote(Array.from(value)[0]) && value.length >= 2
      ? value.slice(1, -1)
      : value.replace(/"/g, "");
  let result = unquoted.trim();
  if (result.startsWith(sigil)) {
    result = result.slice(sigil.length).trim();
  }
  return result;
};

/**
 * Reads what the search box holds: its operators (the last `in:` and
 * `from:` win; `has:` and `is:` flags count once) and its free text. An `in:` or
 * `from:` with no value yet is dropped, so a search typed half-way never
 * looks for the word `in`. Never fails.
 */
export const parseSearchQuery = (input: string): ParsedSearchQuery => {
  const text: Array<string> = [];
  let inChannel: string | null = null;
  let fromPerson: string | null = null;
  let hasFile = false;
  let hasLink = false;
  let isPinned = false;
  for (const token of tokensOf(input)) {
    const colon = token.indexOf(":");
    const key = colon > 0 && !isQuote(token[0]) ? token.slice(0, colon).toLowerCase() : "";
    const raw = token.slice(colon + 1);
    if (key === "in") {
      const value = operatorValue(raw, "#");
      if (value !== "") {
        inChannel = value;
      }
      continue;
    }
    if (key === "from") {
      const value = operatorValue(raw, "@");
      if (value !== "") {
        fromPerson = value;
      }
      continue;
    }
    if (key === "has" && raw.toLowerCase() === "file") {
      hasFile = true;
      continue;
    }
    if (key === "has" && raw.toLowerCase() === "link") {
      hasLink = true;
      continue;
    }
    if (key === "is" && raw.toLowerCase() === "pinned") {
      isPinned = true;
      continue;
    }
    if (token !== '""') {
      text.push(token);
    }
  }
  return { text: text.join(" "), inChannel, fromPerson, hasFile, hasLink, isPinned };
};

/** An operator's value as the box writes it: quoted when it holds a space. */
const writtenValue = (sigil: string, value: string) => {
  const clean = value.replace(/["“”]/g, "").trim();
  return /\s/u.test(clean) ? `${sigil}"${clean}"` : `${sigil}${clean}`;
};

/**
 * What the search box shows for `query`: its operators first (`in:`,
 * `from:`, `has:file`, `has:link`, `is:pinned`), then its free text, so reading it
 * back ({@link parseSearchQuery}) gives the same query.
 */
export const formatSearchQuery = (query: ParsedSearchQuery): string => {
  const parts: Array<string> = [];
  if (query.inChannel !== null && query.inChannel.trim() !== "") {
    parts.push(`in:${writtenValue("#", query.inChannel)}`);
  }
  if (query.fromPerson !== null && query.fromPerson.trim() !== "") {
    parts.push(`from:${writtenValue("@", query.fromPerson)}`);
  }
  if (query.hasFile) {
    parts.push("has:file");
  }
  if (query.hasLink) {
    parts.push("has:link");
  }
  if (query.isPinned) {
    parts.push("is:pinned");
  }
  if (query.text.trim() !== "") {
    parts.push(query.text.trim());
  }
  return parts.join(" ");
};

// ---------------------------------------------------------------------------
// Words, phrases and highlights.

/** What free text matches: whole words by their start, and phrases. */
export interface SearchTextParts {
  /** The words outside quotes, each once (in any case), in order. */
  readonly words: ReadonlyArray<string>;
  /** Each quoted phrase's words, one space apart. */
  readonly phrases: ReadonlyArray<string>;
}

/**
 * What splits words: anything but a letter, a mark or a digit, as
 * Postgres' search parser splits them (the server also turns ASCII
 * punctuation into spaces first, so `foo.bar` and `snake_case` are two
 * words each on both sides).
 */
const wordSplitter = /[^\p{L}\p{M}\p{N}]+/u;

const wordsOf = (text: string) => text.split(wordSplitter).filter((word) => word !== "");

/**
 * The words and phrases of free text (`ParsedSearchQuery.text`), at most
 * {@link searchMaxTerms} together. A quote left open runs to the end. A
 * phrase of one word is a word.
 */
export const searchTextParts = (text: string): SearchTextParts => {
  const words: Array<string> = [];
  const phrases: Array<string> = [];
  const seenWords = new Set<string>();
  const seenPhrases = new Set<string>();
  const addWord = (word: string) => {
    const key = word.toLowerCase();
    if (!seenWords.has(key) && words.length + phrases.length < searchMaxTerms) {
      seenWords.add(key);
      words.push(word);
    }
  };
  for (const token of tokensOf(text)) {
    if (isQuote(token[0])) {
      const phraseWords = wordsOf(token);
      if (phraseWords.length === 1) {
        addWord(phraseWords[0] ?? "");
      } else if (phraseWords.length > 1) {
        const phrase = phraseWords.join(" ");
        const key = phrase.toLowerCase();
        if (!seenPhrases.has(key) && words.length + phrases.length < searchMaxTerms) {
          seenPhrases.add(key);
          phrases.push(phrase);
        }
      }
      continue;
    }
    for (const word of wordsOf(token)) {
      addWord(word);
    }
  }
  return { words, phrases };
};

/** Whether `parts` match anything at all. */
export const hasSearchText = (parts: SearchTextParts) =>
  parts.words.length > 0 || parts.phrases.length > 0;

/** One piece of a text, matched or not, for the window to draw as plain text. */
export interface HighlightSegment {
  readonly text: string;
  readonly matched: boolean;
}

const escapeForPattern = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A pattern that finds `parts` in a text: a phrase's whole words in order
 * with anything but letters and digits between, or a word by its start,
 * each only at a word's start, longest first; `undefined` for nothing to
 * find.
 */
const highlightPattern = (parts: SearchTextParts) => {
  const alternatives = [
    ...parts.phrases.map(
      (phrase) =>
        `${wordsOf(phrase).map(escapeForPattern).join("[^\\p{L}\\p{M}\\p{N}]+")}(?![\\p{L}\\p{M}\\p{N}])`,
    ),
    ...parts.words.map(escapeForPattern),
  ].sort((a, b) => b.length - a.length);
  return alternatives.length === 0
    ? undefined
    : new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])(?:${alternatives.join("|")})`, "giu");
};

/**
 * `text` in pieces, each marked `matched` where `parts` match it (a word
 * by its start, a phrase whole), for the window to draw with `<mark>`:
 * plain text, never HTML. Joined, the pieces are `text` exactly. With
 * nothing to find, one unmatched piece (none for an empty text).
 */
export const highlightSegments = (
  text: string,
  parts: SearchTextParts,
): ReadonlyArray<HighlightSegment> => {
  if (text === "") {
    return [];
  }
  const pattern = highlightPattern(parts);
  if (pattern === undefined) {
    return [{ text, matched: false }];
  }
  const segments: Array<HighlightSegment> = [];
  let from = 0;
  for (const match of text.matchAll(pattern)) {
    if (match[0] === "") {
      continue;
    }
    const start = match.index;
    if (start > from) {
      segments.push({ text: text.slice(from, start), matched: false });
    }
    segments.push({ text: match[0], matched: true });
    from = start + match[0].length;
  }
  if (from < text.length) {
    segments.push({ text: text.slice(from), matched: false });
  }
  return segments;
};

/** A hit's excerpt of a message: the window shown, and whether text was left out on each side. */
export interface SearchExcerpt {
  readonly excerpt: string;
  readonly cutBefore: boolean;
  readonly cutAfter: boolean;
}

/** How many code points the excerpt keeps before its first match. */
const excerptLead = 40;

/** A mention token (`<@id>`, `<!here>`), which an excerpt never cuts in half. */
const mentionToken = /<[@!][A-Za-z0-9_-]*>/g;

/**
 * The part of a message's `text` a hit shows: at most `length` code
 * points, its spaces and line breaks each read as one space, starting a
 * little before the first match of `parts` (from the start when that is
 * near it, or with no match). Never ends in half a surrogate pair or half
 * a mention token.
 */
export const searchExcerptOf = (
  text: string,
  parts: SearchTextParts,
  length: number = searchExcerptLength,
): SearchExcerpt => {
  const flat = text.replace(/\s+/gu, " ").trim();
  const characters = Array.from(flat);
  if (characters.length <= length) {
    return { excerpt: flat, cutBefore: false, cutAfter: false };
  }
  const pattern = highlightPattern(parts);
  const firstMatch = pattern === undefined ? null : pattern.exec(flat);
  const matchAt = firstMatch === null ? 0 : Array.from(flat.slice(0, firstMatch.index)).length;
  let start = Math.max(0, Math.min(matchAt - excerptLead, characters.length - length));
  // Start at a word: past the space after a cut word, when one is near.
  if (start > 0) {
    const space = characters.slice(start, start + 15).indexOf(" ");
    if (space >= 0 && start + space + 1 <= matchAt) {
      start += space + 1;
    }
  }
  let end = Math.min(characters.length, start + length);
  // Precompute UTF-16 code unit offsets once so keeping mention tokens whole stays O(n).
  const unitOffsets: Array<number> = [];
  let offset = 0;
  for (const character of characters) {
    unitOffsets.push(offset);
    offset += character.length;
  }
  unitOffsets.push(offset);
  let startUnit = unitOffsets[start]!;
  let endUnit = unitOffsets[end]!;
  for (const token of flat.matchAll(mentionToken)) {
    const tokenStart = token.index;
    if (tokenStart >= endUnit) {
      break;
    }
    const tokenEnd = tokenStart + token[0].length;
    if (tokenStart < startUnit && tokenEnd > startUnit) {
      while (start < characters.length && unitOffsets[start]! < tokenEnd) {
        start += 1;
      }
      startUnit = unitOffsets[start]!;
    }
    if (tokenStart < endUnit && tokenEnd > endUnit) {
      while (end > start && unitOffsets[end]! > tokenStart) {
        end -= 1;
      }
      endUnit = unitOffsets[end]!;
      break;
    }
  }
  return {
    excerpt: characters.slice(start, end).join("").trim(),
    cutBefore: start > 0,
    cutAfter: end < characters.length,
  };
};
