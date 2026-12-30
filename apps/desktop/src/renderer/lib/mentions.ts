import type { ChannelSlackPerson } from "@zeke/shared";
import { mentionClaimsOf, plainMentionText } from "@zeke/shared/mentionClaims";
import {
  channelToken,
  hereToken,
  type MentionToken,
  maxMentionedPeople,
  personToken,
} from "@zeke/shared/mentionTokens";
import { countedMentions, formattingSpans, isWordCharacter } from "@zeke/shared/messageMarkdown";

/**
 * Mentions in the window, as pure functions: how a mention token of a
 * message's text shows (`message-text.tsx`), how the text box turns the
 * names the person picked into tokens when it sends, and who the picker
 * offers. The tokens themselves are `mentionTokens.ts` in `@zeke/shared`.
 */

/** A person as the window can name them. */
export interface NamedPerson {
  readonly userId: string;
  readonly name: string;
  /** `true` when this person is only in Slack (`slack_people.id`), not a Zeke member. */
  readonly slack?: true;
}

/**
 * A person a saved message mentions, as the main process sends it: with
 * `slack`, someone only in Slack (a message from Slack), whose id is their
 * Slack person's.
 */
export interface MentionedPerson extends NamedPerson {
  readonly slack?: true;
}

/** How a mentioned person shows: their name, and whether they are only in Slack. */
export interface MentionedName {
  readonly name: string;
  readonly slack: boolean;
}

/**
 * What the mentions of one text show by: the people by user id, each with
 * their name and whether they are only in Slack (drawn with the Slack
 * mark), whether `<!channel>` and `<!here>` are mentions there, who is
 * looking (their mention is the solid chip), and whether the message
 * counts as a mention of them (`readerMentioned`, the message's
 * `mentionsReader`), from which `mentionLook` tells whether a broadcast
 * reached them.
 */
export interface MentionNames {
  readonly people: ReadonlyMap<string, MentionedName>;
  readonly channel: boolean;
  readonly here: boolean;
  readonly readerId: string;
  readonly readerMentioned: boolean;
}

/** No mention at all: every token shows as an unknown person or plain words. */
export const noMentionNames = (readerId: string): MentionNames => ({
  people: new Map(),
  channel: false,
  here: false,
  readerId,
  readerMentioned: false,
});

/**
 * How a mention is drawn (`mention-chip.tsx`): `other`, a
 * grey chip, for someone else, or in Studio for a place of the workspace; `you`, a stronger one, for the
 * person looking and for `@channel` and `@here` that reached them;
 * `slack`, a grey chip with the Slack mark, for someone only in Slack;
 * `thread`, in the colour of a link, for a Studio thread or project.
 */
export type MentionChip = "other" | "you" | "slack" | "thread";

/** How the message box draws one of its chips. */
export interface ChipLook {
  readonly look: MentionChip;
  /** Its `@` is drawn as a channel's `#`. */
  readonly isChannel?: boolean;
}

/** What one token shows: its words, and its chip, or `null` for plain words. */
export interface MentionLook {
  readonly text: string;
  readonly chip: MentionChip | null;
}

/**
 * How `token` shows by `names`. A person shows `@` and their current name,
 * the solid chip when it is the person looking; one `names` does not know
 * (an account deleted since, or an id that was never a member) shows as
 * `@unknown` on the tinted chip; someone only in Slack (`slack`) shows `@`
 * and their Slack name on the neutral chip. `<!channel>` and `<!here>` show as chips
 * where they count, and as their plain words where they do not (a
 * conversation). A broadcast is solid only when it reached the person
 * looking ({@link broadcastReachedReader}).
 */
export const mentionLook = (token: MentionToken, names: MentionNames): MentionLook => {
  if (token.kind === "person") {
    const person = names.people.get(token.userId);
    if (person === undefined) {
      return { text: "@unknown", chip: "other" };
    }
    if (person.slack) {
      return { text: `@${person.name}`, chip: "slack" };
    }
    return { text: `@${person.name}`, chip: token.userId === names.readerId ? "you" : "other" };
  }
  const counts = token.kind === "channel" ? names.channel : names.here;
  return {
    text: token.kind === "channel" ? "@channel" : "@here",
    chip: counts ? (broadcastReachedReader(token.kind, names) ? "you" : "other") : null,
  };
};

/**
 * Whether a broadcast that counted reached the person looking, as far as
 * the message says: it says only whether it counts as a mention of them
 * at all (`readerMentioned`), not why. `<!channel>` reaches everyone in
 * the channel, so it reached them whenever the message mentions them.
 * `<!here>` reaches only those online: it reached them only when nothing
 * else in the message could have mentioned them (their own name, or
 * `<!channel>`). With either beside it, `@here` stays tinted even when it
 * did reach them, which only the server's own reason could tell.
 */
const broadcastReachedReader = (kind: "channel" | "here", names: MentionNames) =>
  names.readerMentioned &&
  (kind === "channel" || (!names.channel && !names.people.has(names.readerId)));

/** What a saved message mentions, as the main process sends it. */
interface MessageMentions {
  readonly people: ReadonlyArray<MentionedPerson>;
  readonly channel: boolean;
  readonly here: boolean;
}

/**
 * A message's mentions as one plain string, so a memoised row can take it
 * as a prop and compare it by value (`MessageRow` in `message-rows.tsx`);
 * `null` for none. It is the JSON of a list of strings: whether
 * `<!channel>` and `<!here>` counted ("1" or "0"), then for each person
 * whether they are only in Slack ("1" or "0"), their id and their name.
 * {@link mentionNamesOf} reads it back.
 */
export const mentionsKeyOf = (mentions: MessageMentions | null): string | null =>
  mentions === null
    ? null
    : JSON.stringify([
        mentions.channel ? "1" : "0",
        mentions.here ? "1" : "0",
        ...mentions.people.flatMap((person) => [
          person.slack === true ? "1" : "0",
          person.userId,
          person.name,
        ]),
      ]);

/** {@link mentionsKeyOf}'s list of strings read back; empty when it does not read. */
const partsOf = (key: string): ReadonlyArray<string> => {
  const value: unknown = JSON.parse(key);
  return Array.isArray(value) && value.every((part): part is string => typeof part === "string")
    ? value
    : [];
};

/**
 * The names a saved message shows its mentions by, from {@link mentionsKeyOf}'s
 * string; `readerMentioned` is the message's `mentionsReader` (`false`
 * where only the words matter: a copy, the editing names).
 */
export const mentionNamesOf = (
  key: string | null,
  readerId: string,
  readerMentioned: boolean,
): MentionNames => {
  if (key === null) {
    return { ...noMentionNames(readerId), readerMentioned };
  }
  const [channel, here, ...parts] = partsOf(key);
  const people = new Map<string, MentionedName>();
  for (let index = 0; index + 2 < parts.length; index += 3) {
    people.set(parts[index + 1] ?? "", {
      name: parts[index + 2] ?? "",
      slack: parts[index] === "1",
    });
  }
  return { people, channel: channel === "1", here: here === "1", readerId, readerMentioned };
};

/**
 * The names an unsent message shows its mentions by, from the people the
 * window has at hand: the server has not said yet what it mentions, so
 * `<!channel>` and `<!here>` count in a channel, never in a conversation,
 * as the server will decide.
 */
export const unsentMentionNames = (
  people: ReadonlyArray<NamedPerson>,
  inChannel: boolean,
  readerId: string,
): MentionNames => ({
  people: new Map(
    people.map((person) => [person.userId, { name: person.name, slack: person.slack === true }]),
  ),
  channel: inChannel,
  here: inChannel,
  readerId,
  readerMentioned: false,
});

/**
 * The names an edit not saved yet shows its mentions by: the message's own
 * mentions (`mentionsKey`, as {@link mentionsKeyOf} writes them) over the
 * people at hand, since the server has not said yet what the new text
 * mentions; `<!channel>` and `<!here>` as for an unsent message.
 */
export const pendingEditMentionNames = (
  people: ReadonlyArray<NamedPerson>,
  inChannel: boolean,
  mentionsKey: string | null,
  readerId: string,
): MentionNames => {
  const atHand = unsentMentionNames(people, inChannel, readerId);
  const own = mentionNamesOf(mentionsKey, readerId, false);
  // The message's own people only in Slack keep their chip: the server
  // keeps those the edit still names.
  return { ...atHand, people: new Map([...atHand.people, ...own.people]) };
};

/**
 * What "Copy text" puts on the clipboard for a message: its text as
 * written, Markdown markers and all, with each mention token that counts
 * written as the message shows it (`mentionLook`: `@Ada Lovelace`,
 * `@unknown`, `@channel`). The source rather than plain text, so pasting
 * it into the text box gives the same formatting back; a pasted `@Name`
 * is plain words there, as any name typed without the picker. Line
 * breaks read as `\n`, as `countedMentions` counts them.
 */
export const copiedMessageText = (text: string, names: MentionNames): string => {
  const source = text.replaceAll(/\r\n?/g, "\n");
  let written = "";
  let from = 0;
  for (const { token, start, end } of countedMentions(source)) {
    written += source.slice(from, start) + mentionLook(token, names).text;
    from = end;
  }
  return written + source.slice(from);
};

/**
 * Like {@link plainExcerpt}, taking a prebuilt `userId -> name` map so batch
 * callers (such as in-channel find) do not rebuild the map per message.
 */
export const plainExcerptWithNames = (excerpt: string, names: ReadonlyMap<string, string>) => {
  const cut = excerpt.endsWith("…");
  const body = cut ? excerpt.slice(0, -1) : excerpt;
  // Most messages contain no mention tokens (`<@...>` / `<!...>`): skip the
  // markdown/mention parser and only normalize line endings.
  const plain = (
    body.includes("<")
      ? plainMentionText(body, (userId) => names.get(userId))
      : body.replace(/\r\n?/g, "\n")
  ).trimEnd();
  return cut ? `${plain}…` : plain;
};

/**
 * A reply's excerpt of its parent (as `threadExcerpt` gives it, maybe
 * ending in "…") as plain text, its tokens as `@Name` from the people at
 * hand (`@unknown` for anyone else), a token the excerpt cut in half
 * dropped.
 */
export const plainExcerpt = (excerpt: string, people: ReadonlyArray<NamedPerson>) =>
  plainExcerptWithNames(excerpt, new Map(people.map((person) => [person.userId, person.name])));

/**
 * What joins a name to the word around it: a letter or a digit, as the
 * parser counts one (`isWordCharacter`), and also `_`, unlike the parser,
 * so `foo_@Ann` is no mention (an italics `_` excepted: `underscoreMarkers`).
 */
const isNameCharacter = (character: string | undefined) =>
  isWordCharacter(character) || character === "_";

/**
 * Where `text` holds a `_` that the parser reads as an italics marker
 * (`formattingSpans`): such a `_` is the edge of a name, not a letter, so
 * `_@Ann_` keeps its mention. A `_` inside a word (`foo_@Ann_bar`) is
 * no marker, and still counts as a letter.
 */
function underscoreMarkers(text: string): ReadonlySet<number> {
  const markers = new Set<number>();
  // Most drafts hold no `_`: no need to read the text a second time.
  if (!text.includes("_")) {
    return markers;
  }
  for (const span of formattingSpans(text)) {
    if (span.kind !== "italic") {
      continue;
    }
    for (const position of [span.openStart, span.closeEnd - 1]) {
      if (text[position] === "_") {
        markers.add(position);
      }
    }
  }
  return markers;
}

/**
 * How a person's name is written in the text box when it is picked: each
 * backslash, `<` and `@` in it after a backslash, so no name, whatever it
 * holds (`<!channel>`, `<@id>`, `@here`), can put a token that counts in
 * the text, even once the person edits it and it no longer turns into the
 * person's token. A Markdown escape, so a message that keeps it shows the
 * name as it is.
 */
export const writtenName = (name: string) => name.replaceAll(/[\\<@]/g, (found) => `\\${found}`);

/**
 * The text the window sends for what the person typed: each name they
 * picked from the picker (`picked`, as {@link writtenName} wrote it) that
 * is still written as `@Name` becomes that person's token, the longest
 * names first, so a name that starts another ("Ada" and "Ada Lovelace") is
 * never mistaken. Two people picked under the same name are told apart by
 * order (`picked` keeps the text's order: {@link withPickAt},
 * {@link picksAfterChange}): the n-th `@Sam` written is the n-th Sam
 * picked, and one written after the last picked Sam is that last Sam
 * (the details, with names that do not count, at {@link withTokens}).
 * And, in a channel (`inChannel`), the words `@channel`
 * and `@here` become their tokens, picked or typed. A mention starts where
 * no letter, digit or `_` comes before the `@` (so an email address stays
 * as it is) and ends where none follows; a `_` the parser reads as an
 * italics marker is not a letter here (`underscoreMarkers`). A name typed by hand, without the
 * picker, stays plain text. Words in code or after a backslash stay as
 * they are: a token there would not count (`countedMentions`, the one
 * rule the server and the window share), so none is made.
 */
export const toSentText = (
  typed: string,
  picked: ReadonlyArray<NamedPerson>,
  inChannel: boolean,
): string => draftMentionsOf(typed, picked, inChannel).sentText;
// Kept beside `draftMentionsOf` for the callers that need only the text
// sent (the tests of the send rules, and anything that sends without a box).

/**
 * A picked name in the text box that will be sent as its person's token
 * ({@link toSentText}): the box draws it as one chip, and the caret steps
 * over it whole (`lib/mentionChips.ts`). `start` and `end` are where `@Name`
 * is written in the box's text.
 */
export interface ComposerChip {
  readonly start: number;
  readonly end: number;
  readonly userId: string;
}

/**
 * What the box sends for `typed` ({@link toSentText}) and where its chips
 * are, from one reading of the text: a chip is exactly a written name that
 * becomes a person's token that counts, so the box never shows a chip for
 * a name that is sent as words, nor words for a mention.
 */
export const draftMentionsOf = (
  typed: string,
  picked: ReadonlyArray<NamedPerson>,
  inChannel: boolean,
): { readonly sentText: string; readonly chips: ReadonlyArray<ComposerChip> } => {
  const candidates: Array<Candidate> = [
    ...picked.map(candidateOf),
    ...(inChannel
      ? [
          { words: "@channel", token: channelToken },
          { words: "@here", token: hereToken },
        ]
      : []),
  ];
  const { sent, made } = withTokens(typed, candidates);
  // Back to the words wherever the token would not count, from the end, so
  // the earlier places stay where they are.
  let result = sent;
  for (const token of made.toReversed()) {
    if (!token.counts) {
      result = result.slice(0, token.start) + token.words + result.slice(token.end);
    }
  }
  const chips: Array<ComposerChip> = [];
  for (const { at, words, counts, userId } of made) {
    if (counts && userId !== undefined) {
      chips.push({ start: at, end: at + words.length, userId });
    }
  }
  return { sentText: result, chips };
};

/**
 * Where the box's text `typed` writes `@channel` as a mention that counts
 * in a channel, the start of each, in order: exactly the places
 * {@link draftMentionsOf} sends as `<!channel>`, never the words in code,
 * after a backslash, or inside a longer picked name. What "Use @here"
 * changes (`lib/broadcastReplace.ts`).
 */
export const countedChannelWordsOf = (
  typed: string,
  picked: ReadonlyArray<NamedPerson>,
): ReadonlyArray<number> =>
  withTokens(typed, [
    ...picked.map(candidateOf),
    { words: "@channel", token: channelToken },
    { words: "@here", token: hereToken },
  ]).made.flatMap((token) =>
    token.counts && token.userId === undefined && token.words === "@channel" ? [token.at] : [],
  );

/**
 * A saved message's text as the text box shows it for editing, the other
 * way round from {@link toSentText}: each person's token that counts
 * becomes `@` and their name as {@link writtenName} writes it, remembered
 * as picked, and in a channel (`inChannel`) `<!channel>` and `<!here>`
 * become their words, so sending it unchanged gives the same tokens back.
 * `names` holds the names at hand (the message's own mentions first).
 *
 * A token stays as it is, written out, where its words would not turn
 * back into it: a person `names` does not know (an account deleted since),
 * one with a letter or digit right before or after it (`toSentText` would
 * read that as part of a word), and `<!channel>` or `<!here>` in a
 * conversation. Such a token is never turned into plain words: what the
 * box shows is what is sent.
 */
export const toTypedText = (
  sent: string,
  names: ReadonlyMap<string, string>,
  inChannel: boolean,
): { readonly text: string; readonly picked: ReadonlyArray<NamedPerson> } => {
  const source = sent.replaceAll(/\r\n?/g, "\n");
  // One pick per name written, in the text's order, so two people of the
  // same name each keep their own (`toSentText`).
  const picked: Array<NamedPerson> = [];
  let text = "";
  let from = 0;
  for (const { token, start, end } of countedMentions(source)) {
    const standsAlone = !isWordCharacter(source[start - 1]) && !isWordCharacter(source[end]);
    let words: string | undefined;
    if (standsAlone && token.kind === "person") {
      const name = names.get(token.userId);
      if (name !== undefined) {
        const written = writtenName(name);
        words = `@${written}`;
        picked.push({ userId: token.userId, name: written });
      }
    } else if (standsAlone && inChannel) {
      words = token.kind === "channel" ? "@channel" : "@here";
    }
    text += source.slice(from, start) + (words ?? source.slice(start, end));
    from = end;
  }
  return { text: text + source.slice(from), picked };
};

/** Words that may become a token, the token, and the person's id for a person's. */
interface Candidate {
  readonly words: string;
  readonly token: string;
  readonly userId?: string;
}

/** One place of {@link withTokens} where candidate words became a token. */
interface MadeToken {
  /** Where the words start in the text read (its line breaks as `\n`). */
  readonly at: number;
  /** Where the token is in the text sent. */
  readonly start: number;
  readonly end: number;
  readonly words: string;
  /** Every candidate words that fit there, the longest first. */
  readonly fitting: ReadonlyArray<string>;
  /** The person whose token is written there; `undefined` for `@channel` and `@here`. */
  readonly userId: string | undefined;
  /** Whether the token counts there (`countedMentions`). */
  readonly counts: boolean;
  /**
   * Which candidate of these words holds this place, from 0, as the picks
   * hold it (`pickedStillIn`, `picksAfterChange`); `-1` for none.
   */
  readonly holds: number;
}

/**
 * `typed` with each candidate written as a mention turned into its
 * token (the longest words that fit at each `@`; see {@link toSentText}),
 * and where each token is and whether it counts (`made`). Candidates with
 * the same words (two people of the same name) are taken in their order:
 *
 * - With a candidate for every place the words are written, one per
 *   place, counting or not: the n-th `@Sam` is the n-th Sam. A `@Sam` that
 *   does not count for now (a backslash typed before it, a backtick pair
 *   around it) keeps its Sam and sends no token, so taking the backslash
 *   away gives it back, and the names after it keep theirs.
 * - With fewer candidates than places (a `@Sam` typed by hand in code,
 *   which `toTypedText` gives no pick), one per place that counts: the
 *   n-th `@Sam` that counts is the n-th Sam, and any after the last is the
 *   last. A place that does not count holds none.
 *
 * It reads the text at most twice (`underscoreMarkers`, `countedMentions`),
 * however many candidates: whether a place counts is read once, with the
 * first candidate's token in every place of the words, and the tokens are
 * then given out by order. A person's token is read whole by the parser
 * whatever its id (letters, digits, `_` and `-`), so swapping one for
 * another changes nothing about where tokens count.
 */
function withTokens(
  typed: string,
  candidates: ReadonlyArray<Candidate>,
): { readonly sent: string; readonly made: ReadonlyArray<MadeToken> } {
  // `countedMentions` reads line breaks as `\n`; a text box writes no other.
  const text = typed.replaceAll(/\r\n?/g, "\n");
  const byWords = new Map<string, Array<Candidate>>();
  for (const candidate of candidates) {
    if (candidate.words.length > 1) {
      byWords.set(candidate.words, [...(byWords.get(candidate.words) ?? []), candidate]);
    }
  }
  const byLength = [...byWords.keys()].toSorted((first, second) => second.length - first.length);
  const markers = underscoreMarkers(text);
  /** Whether the character at `position` joins a name to a word around it. */
  const joins = (position: number) => isNameCharacter(text[position]) && !markers.has(position);
  // First, every place with the first candidate of its words, to learn
  // where a token counts.
  let firstSent = "";
  let index = 0;
  const places: Array<{
    readonly at: number;
    readonly start: number;
    readonly words: string;
    readonly fitting: ReadonlyArray<string>;
  }> = [];
  while (index < text.length) {
    const at = text.indexOf("@", index);
    if (at === -1) {
      break;
    }
    firstSent += text.slice(index, at);
    const fitting = joins(at - 1)
      ? []
      : byLength.filter((words) => text.startsWith(words, at) && !joins(at + words.length));
    const longest = fitting[0];
    const first = longest === undefined ? undefined : byWords.get(longest)?.[0];
    if (longest === undefined || first === undefined) {
      firstSent += "@";
      index = at + 1;
    } else {
      places.push({ at, start: firstSent.length, words: longest, fitting });
      firstSent += first.token;
      index = at + longest.length;
    }
  }
  firstSent += text.slice(index);
  if (places.length === 0) {
    return { sent: firstSent, made: [] };
  }
  const counting = new Set(countedMentions(firstSent).map((mention) => mention.start));
  // Then the tokens given out by order: among every place of the words when
  // there is a candidate for each, else among the places that count.
  const written = new Map<string, number>();
  for (const place of places) {
    written.set(place.words, (written.get(place.words) ?? 0) + 1);
  }
  const metWritten = new Map<string, number>();
  const metCounting = new Map<string, number>();
  const made: Array<MadeToken> = [];
  let sent = "";
  let from = 0;
  for (const place of places) {
    const group = byWords.get(place.words) ?? [];
    const counts = counting.has(place.start);
    const ordinal = metWritten.get(place.words) ?? 0;
    metWritten.set(place.words, ordinal + 1);
    const nth = metCounting.get(place.words) ?? 0;
    if (counts) {
      metCounting.set(place.words, nth + 1);
    }
    let holds = -1;
    if (group.length >= (written.get(place.words) ?? 0)) {
      holds = ordinal;
    } else if (counts && nth < group.length) {
      holds = nth;
    }
    const chosen = group[holds === -1 ? group.length - 1 : holds] ?? group[0]!;
    sent += text.slice(from, place.at);
    made.push({
      at: place.at,
      start: sent.length,
      end: sent.length + chosen.token.length,
      words: place.words,
      fitting: place.fitting,
      userId: chosen.userId,
      counts,
      holds,
    });
    sent += chosen.token;
    from = place.at + place.words.length;
  }
  return { sent: sent + text.slice(from), made };
}

/**
 * Whether `sentText` names more people than a message may mention: the
 * server refuses it, so the text box does not send it.
 */
export const mentionsTooMany = (sentText: string) =>
  mentionClaimsOf(sentText).userIds.length > maxMentionedPeople;

/**
 * The picked names still written in `text`, so a draft remembers only
 * those (see {@link toSentText} for where a name counts as written).
 *
 * A name a letter now touches (`S@Ann`, typed letter by letter before a
 * chip on the way to `So @Ann`) is still written: it sends no token while
 * it touches the letter, and its pick, kept, makes it a mention (and a
 * chip) again once a space parts them. Of a name picked more than once,
 * `picksAfterChange` has already dropped the pick such a letter took, so
 * the others keep their order.
 */
export const pickedStillIn = (text: string, picked: ReadonlyArray<NamedPerson>) => {
  // One reading of the text for everyone picked, as it runs at each key.
  const { made } = withTokens(text, picked.map(candidateOf));
  // Of each name, how many picks the text still uses, in order; and the
  // shorter names that fit where a longer one was written ("Ada" inside
  // "Ada Lovelace"), kept whole.
  const used = new Map<string, number>();
  const inside = new Set<string>();
  for (const place of made) {
    if (place.holds !== -1) {
      used.set(place.words, Math.max(used.get(place.words) ?? 0, place.holds + 1));
      for (const words of place.fitting.slice(1)) {
        inside.add(words);
      }
    }
  }
  const met = new Map<string, number>();
  const isWrittenTouching = writtenTouchingIn(text);
  return picked.filter((person) => {
    const words = `@${person.name}`;
    const nth = met.get(words) ?? 0;
    met.set(words, nth + 1);
    return inside.has(words) || nth < (used.get(words) ?? 0) || isWrittenTouching(words, nth);
  });
};

/**
 * For {@link pickedStillIn}: whether the `nth` pick of `words` (from 0)
 * is still written in `text` even where no mention reads it, such as a
 * name a letter now touches. Each name's places are counted once.
 */
function writtenTouchingIn(text: string): (words: string, nth: number) => boolean {
  const written = new Map<string, number>();
  return (words, nth) => {
    let count = written.get(words);
    if (count === undefined) {
      count = timesWritten(text, words);
      written.set(words, count);
    }
    return nth < count;
  };
}

/** How many times `words` is written in `text`, side by side or not. */
function timesWritten(text: string, words: string): number {
  let count = 0;
  for (let at = text.indexOf(words); at !== -1; at = text.indexOf(words, at + words.length)) {
    count += 1;
  }
  return count;
}

const candidateOf = (person: NamedPerson): Candidate => ({
  words: `@${person.name}`,
  token: personToken(person.userId),
  userId: person.userId,
});

/** A place where a name of `people` is written, as {@link placesOf} reads it. */
interface WrittenPlace {
  readonly at: number;
  readonly counts: boolean;
  readonly holds: number;
}

/**
 * Of each name of `people` as written (`@Sam`), every place in `text` where
 * it is written, in order, whether it counts as a mention there, and which
 * pick of that name holds it ({@link withTokens}). One reading of the text,
 * however many people.
 */
export function placesOf(
  text: string,
  people: ReadonlyArray<NamedPerson>,
): ReadonlyMap<string, ReadonlyArray<WrittenPlace>> {
  const places = new Map<string, Array<WrittenPlace>>();
  for (const place of withTokens(text, people.map(candidateOf)).made) {
    places.set(place.words, [
      ...(places.get(place.words) ?? []),
      { at: place.at, counts: place.counts, holds: place.holds },
    ]);
  }
  return places;
}

/**
 * The picks after `person` was picked from the picker at `at`, where the
 * name is about to be written: in its place among the picks of the same
 * name, by how many places before `at` hold a pick of that name once it is
 * written (every place of the name, or only those that count, as
 * {@link withTokens} gives them out), so the n-th `@Sam` stays the n-th Sam
 * picked ({@link toSentText}). A pick of the same person twice is kept
 * twice, for the same reason.
 */
export const withPickAt = (
  text: string,
  at: number,
  picked: ReadonlyArray<NamedPerson>,
  person: NamedPerson,
): ReadonlyArray<NamedPerson> => {
  const words = `@${person.name}`;
  if (!picked.some((other) => `@${other.name}` === words)) {
    // The first of its name: nothing to order it among, nothing to read.
    return [...picked, person];
  }
  // The places of the name besides the one being written.
  const places = (placesOf(text, [...picked, person]).get(words) ?? []).filter(
    (place) => place.at !== at,
  );
  const picksOfName = picked.filter((other) => `@${other.name}` === words).length;
  // Once written: a pick for every place, or fewer picks than places.
  const everyPlace = picksOfName >= places.length;
  const before = places.filter((place) => place.at < at && (everyPlace || place.counts)).length;
  let sameName = 0;
  const index = picked.findIndex((other) => `@${other.name}` === words && sameName++ === before);
  return index === -1 ? [...picked, person] : picked.toSpliced(index, 0, person);
};

/**
 * The changed stretch of `before`: from where the texts part to where they meet again, and by how
 * much it grew. A change ends at the caret (`caret`, in `after`, when known), which tells deleting
 * the first of "@Sam @Sam" from deleting the second.
 */
export const changedStretch = (
  before: string,
  after: string,
  caret?: number,
): { readonly start: number; readonly changedEnd: number; readonly grown: number } => {
  const grown = after.length - before.length;
  const endsAtCaret =
    caret !== undefined &&
    caret >= Math.max(0, grown) &&
    caret <= after.length &&
    after.slice(caret) === before.slice(caret - grown);
  let changedEnd = endsAtCaret ? caret - grown : before.length;
  const startLimit = endsAtCaret
    ? Math.min(caret, changedEnd)
    : Math.min(before.length, after.length);
  let start = 0;
  while (start < startLimit && before[start] === after[start]) {
    start += 1;
  }
  if (!endsAtCaret) {
    let end = 0;
    while (
      end < before.length - start &&
      end < after.length - start &&
      before[before.length - 1 - end] === after[after.length - 1 - end]
    ) {
      end += 1;
    }
    changedEnd = before.length - end;
  }
  return { start, changedEnd, grown };
};

/**
 * The picks after the person changed the text from `before` to `after`:
 * of a name picked more than once, the picks whose place the change took
 * away (or broke) go, so the names after it keep their own people. A
 * change elsewhere keeps every pick, also of a name it stopped counting
 * for now (a backslash or a backtick typed before it): that name keeps its
 * pick ({@link withTokens}), and taking the backslash away, or Undo, gives
 * the mention back. A name picked once needs nothing (every `@Name` is
 * that person), so most changes cost one look at the picks; one picked
 * more than once reads `before` once ({@link placesOf}).
 *
 * The limits: names are told apart only by their order. A change that
 * moves one `@Sam` past another (cut and paste) swaps who they are, and a
 * `@Sam` typed by hand where there are already as many as picks of it
 * shares the picks among the names that count.
 */
export const picksAfterChange = (
  before: string,
  after: string,
  picked: ReadonlyArray<NamedPerson>,
  /** Where the caret is in `after`, when known: the change ended there. */
  caret?: number,
): ReadonlyArray<NamedPerson> => {
  const counts = new Map<string, number>();
  for (const person of picked) {
    const words = `@${person.name}`;
    counts.set(words, (counts.get(words) ?? 0) + 1);
  }
  const repeated = [...counts].filter(([, count]) => count > 1).map(([words]) => words);
  if (repeated.length === 0 || before === after) {
    return picked;
  }
  const { start, changedEnd, grown } = changedStretch(before, after, caret);
  // A pick goes when the place it holds was in the changed stretch, unless
  // the change kept the name whole: markers put around a selected name
  // ("@Sam" written again as "`@Sam`"), or taken away from around it (Undo).
  const replaced = before.slice(start, changedEnd);
  const written = after.slice(start, changedEnd + grown);
  let keptFrom = 0;
  let keptTo = 0;
  if (replaced !== "" && written.includes(replaced)) {
    keptFrom = start;
    keptTo = changedEnd;
  } else if (written !== "" && replaced.includes(written)) {
    keptFrom = start + replaced.indexOf(written);
    keptTo = keptFrom + written.length;
  }
  const placesBefore = placesOf(before, picked);
  const placesAfter = placesOf(after, picked);
  const gone = new Map<string, ReadonlySet<number>>();
  for (const words of repeated) {
    gone.set(
      words,
      new Set(
        (placesBefore.get(words) ?? []).flatMap((place) => {
          const end = place.at + words.length;
          const inChange = place.at < changedEnd && end > start;
          const kept = place.at >= keptFrom && end <= keptTo;
          // Outside the change, a place goes when a letter typed against it
          // made it no name at all ("@Samx"): that pick goes, not another's.
          const moved = place.at < start ? place.at : place.at + grown;
          const stillPlace = (placesAfter.get(words) ?? []).some((other) => other.at === moved);
          const isGone = inChange ? !kept : !stillPlace;
          return place.holds !== -1 && isGone ? [place.holds] : [];
        }),
      ),
    );
  }
  const met = new Map<string, number>();
  return picked.filter((person) => {
    const words = `@${person.name}`;
    const nth = met.get(words) ?? 0;
    met.set(words, nth + 1);
    return gone.get(words)?.has(nth) !== true;
  });
};

/** Someone the picker offers, and whether they are in the channel on screen. */
export type MentionCandidate =
  | {
      readonly userId: string;
      readonly name: string;
      /** `false` lists them after the channel's people, "Not in this channel". */
      readonly inChannel: boolean;
      readonly slack?: never;
    }
  | {
      readonly userId: string;
      readonly name: string;
      readonly inChannel: boolean;
      readonly slack: true;
      readonly company: string | null;
      readonly hasPicture: boolean;
    };

/**
 * Who the picker offers, from what the window has at hand, the person
 * looking left out: the channel's (or conversation's) people first, by
 * name, then everyone else it may name, by name, marked as not in the
 * channel. `channelPeople` is `undefined` while not loaded: then nobody is
 * marked. A guest is offered only people they already see (the channel's
 * people, channel-participating Slack-only people, and `messageable`, the
 * people they may message), never the whole workspace (`workspaceMembers`
 * or workspace-wide Slack-only people).
 */
export const mentionCandidates = (input: {
  readonly readerId: string;
  readonly isGuest: boolean;
  readonly workspaceMembers: ReadonlyArray<NamedPerson>;
  readonly messageable: ReadonlyArray<NamedPerson>;
  readonly channelPeople: ReadonlyArray<NamedPerson> | undefined;
  readonly slackPeople?: ReadonlyArray<ChannelSlackPerson>;
}): ReadonlyArray<MentionCandidate> => {
  const inChannel = new Map<string, MentionCandidate>();
  for (const person of input.channelPeople ?? []) {
    if (person.userId !== input.readerId) {
      inChannel.set(person.userId, { userId: person.userId, name: person.name, inChannel: true });
    }
  }
  const others = new Map<string, MentionCandidate>();
  for (const person of input.isGuest ? input.messageable : input.workspaceMembers) {
    if (person.userId !== input.readerId && !inChannel.has(person.userId)) {
      others.set(person.userId, {
        userId: person.userId,
        name: person.name,
        inChannel: input.channelPeople === undefined,
      });
    }
  }
  for (const person of input.slackPeople ?? []) {
    if (person.id === input.readerId || inChannel.has(person.id) || others.has(person.id)) {
      continue;
    }
    if (!person.inChannel && input.isGuest) {
      continue;
    }
    const candidate: MentionCandidate = {
      userId: person.id,
      name: person.name,
      inChannel: person.inChannel,
      slack: true,
      company: person.external ? person.company : null,
      hasPicture: person.hasPicture === true,
    };
    if (person.inChannel) {
      inChannel.set(person.id, candidate);
    } else {
      others.set(person.id, candidate);
    }
  }
  const byName = (first: NamedPerson, second: NamedPerson) => first.name.localeCompare(second.name);
  return [...[...inChannel.values()].toSorted(byName), ...[...others.values()].toSorted(byName)];
};

/** How many people a channel holds before `@channel` and `@here` ask first. */
export const broadcastWarningFrom = 6;

/**
 * Which broadcast to ask about before the text `sentText` goes out
 * (`<!channel>` before `<!here>`): in a channel of
 * {@link broadcastWarningFrom} people or more, and not as a plain thread
 * reply, where neither notifies anyone. For an edit, only a broadcast its
 * `savedText` did not count already: saving it again notifies nobody, and
 * `@channel` saved covers `@here`, which reaches fewer people. `undefined`
 * for no question. The one rule for the question before sending or saving
 * (`BroadcastWarning`) and the line that says it ahead (`BroadcastNotice`).
 */
export const broadcastToAsk = (input: {
  readonly sentText: string;
  readonly peopleInChannel: number;
  readonly isPlainReply: boolean;
  /** For an edit, the message's text as saved. */
  readonly savedText?: string | undefined;
}): "channel" | "here" | undefined => {
  if (input.isPlainReply || input.peopleInChannel < broadcastWarningFrom) {
    return undefined;
  }
  // Counted as the server counts it: never in code or after a backslash.
  const claims = mentionClaimsOf(input.sentText);
  const broadcast = claims.channel ? "channel" : claims.here ? "here" : undefined;
  if (broadcast === undefined || input.savedText === undefined) {
    return broadcast;
  }
  const saved = mentionClaimsOf(input.savedText);
  return saved.channel || (broadcast === "here" && saved.here) ? undefined : broadcast;
};
