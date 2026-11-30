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
}

/**
 * What the mentions of one text show by: the people's names by user id,
 * whether `<!channel>` and `<!here>` are mentions there, and who is looking
 * (their mention is highlighted).
 */
export interface MentionNames {
  readonly names: ReadonlyMap<string, string>;
  readonly channel: boolean;
  readonly here: boolean;
  readonly readerId: string;
}

/** No mention at all: every token shows as an unknown person or plain words. */
export const noMentionNames = (readerId: string): MentionNames => ({
  names: new Map(),
  channel: false,
  here: false,
  readerId,
});

/** What one token shows: its words, whether it is a mention, and whether it is highlighted. */
export interface MentionLook {
  readonly text: string;
  readonly isMention: boolean;
  readonly highlighted: boolean;
}

/**
 * How `token` shows by `names`. A person shows `@` and their current name,
 * highlighted when it is the person looking; one `names` does not know (an
 * account deleted since, or an id that was never a member) shows as a
 * neutral `@unknown` mention. `<!channel>` and `<!here>` show as
 * highlighted mentions where they count, and as their plain words where
 * they do not (a conversation).
 */
export const mentionLook = (token: MentionToken, names: MentionNames): MentionLook => {
  if (token.kind === "person") {
    const name = names.names.get(token.userId);
    return name === undefined
      ? { text: "@unknown", isMention: true, highlighted: false }
      : { text: `@${name}`, isMention: true, highlighted: token.userId === names.readerId };
  }
  const counts = token.kind === "channel" ? names.channel : names.here;
  return {
    text: token.kind === "channel" ? "@channel" : "@here",
    isMention: counts,
    highlighted: counts,
  };
};

/** What a saved message mentions, as the main process sends it. */
interface MessageMentions {
  readonly people: ReadonlyArray<NamedPerson>;
  readonly channel: boolean;
  readonly here: boolean;
}

/**
 * A message's mentions as one plain string, so a memoised row can take it
 * as a prop and compare it by value (`MessageRow` in `message-rows.tsx`);
 * `null` for none. It is the JSON of a list of strings: whether
 * `<!channel>` and `<!here>` counted ("1" or "0"), then each person's id
 * and name. {@link mentionNamesOf} reads it back.
 */
export const mentionsKeyOf = (mentions: MessageMentions | null): string | null =>
  mentions === null
    ? null
    : JSON.stringify([
        mentions.channel ? "1" : "0",
        mentions.here ? "1" : "0",
        ...mentions.people.flatMap((person) => [person.userId, person.name]),
      ]);

/** {@link mentionsKeyOf}'s list of strings read back; empty when it does not read. */
const partsOf = (key: string): ReadonlyArray<string> => {
  const value: unknown = JSON.parse(key);
  return Array.isArray(value) && value.every((part): part is string => typeof part === "string")
    ? value
    : [];
};

/** The names a saved message shows its mentions by, from {@link mentionsKeyOf}'s string. */
export const mentionNamesOf = (key: string | null, readerId: string): MentionNames => {
  if (key === null) {
    return noMentionNames(readerId);
  }
  const [channel, here, ...people] = partsOf(key);
  const names = new Map<string, string>();
  for (let index = 0; index + 1 < people.length; index += 2) {
    names.set(people[index] ?? "", people[index + 1] ?? "");
  }
  return { names, channel: channel === "1", here: here === "1", readerId };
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
  names: new Map(people.map((person) => [person.userId, person.name])),
  channel: inChannel,
  here: inChannel,
  readerId,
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
  const own = mentionNamesOf(mentionsKey, readerId);
  return { ...atHand, names: new Map([...atHand.names, ...own.names]) };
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
 * A reply's excerpt of its parent (as `threadExcerpt` gives it, maybe
 * ending in "…") as plain text, its tokens as `@Name` from the people at
 * hand (`@unknown` for anyone else), a token the excerpt cut in half
 * dropped.
 */
export const plainExcerpt = (excerpt: string, people: ReadonlyArray<NamedPerson>) => {
  const names = new Map(people.map((person) => [person.userId, person.name]));
  const cut = excerpt.endsWith("…");
  const plain = plainMentionText(cut ? excerpt.slice(0, -1) : excerpt, (userId) =>
    names.get(userId),
  ).trimEnd();
  return cut ? `${plain}…` : plain;
};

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
 * never mistaken; and, in a channel (`inChannel`), the words `@channel`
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
): string => {
  const candidates: Array<Candidate> = [
    ...picked.map((person) => ({ words: `@${person.name}`, token: personToken(person.userId) })),
    ...(inChannel
      ? [
          { words: "@channel", token: channelToken },
          { words: "@here", token: hereToken },
        ]
      : []),
  ];
  const { sent, made, counting } = withTokens(typed, candidates);
  // Back to the words wherever the token would not count, from the end, so
  // the earlier places stay where they are.
  let result = sent;
  for (const token of made.toReversed()) {
    if (!counting.has(token.start)) {
      result = result.slice(0, token.start) + token.words + result.slice(token.end);
    }
  }
  return result;
};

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
  const picked = new Map<string, NamedPerson>();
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
        picked.set(token.userId, { userId: token.userId, name: written });
      }
    } else if (standsAlone && inChannel) {
      words = token.kind === "channel" ? "@channel" : "@here";
    }
    text += source.slice(from, start) + (words ?? source.slice(start, end));
    from = end;
  }
  return { text: text + source.slice(from), picked: [...picked.values()] };
};

/** Words that may become a token, and the token. */
interface Candidate {
  readonly words: string;
  readonly token: string;
}

/**
 * `typed` with each candidate written as a mention turned into its
 * token (the longest that fits at each `@`; see {@link toSentText}),
 * where each token is (`made`, with every candidate that fits there), and
 * where a token counts (`counting`). It reads the text at most twice
 * (`underscoreMarkers`, `countedMentions`), however many candidates.
 */
function withTokens(typed: string, candidates: ReadonlyArray<Candidate>) {
  // `countedMentions` reads line breaks as `\n`; a text box writes no other.
  const text = typed.replaceAll(/\r\n?/g, "\n");
  const byLength = candidates
    .filter((candidate) => candidate.words.length > 1)
    .toSorted((first, second) => second.words.length - first.words.length);
  const markers = underscoreMarkers(text);
  /** Whether the character at `position` joins a name to a word around it. */
  const joins = (position: number) => isNameCharacter(text[position]) && !markers.has(position);
  let sent = "";
  let index = 0;
  const made: Array<{
    readonly start: number;
    readonly end: number;
    readonly words: string;
    readonly fitting: ReadonlyArray<Candidate>;
  }> = [];
  while (index < text.length) {
    const at = text.indexOf("@", index);
    if (at === -1) {
      break;
    }
    sent += text.slice(index, at);
    const fitting = joins(at - 1)
      ? []
      : byLength.filter(
          (candidate) =>
            text.startsWith(candidate.words, at) && !joins(at + candidate.words.length),
        );
    const longest = fitting[0];
    if (longest === undefined) {
      sent += "@";
      index = at + 1;
    } else {
      made.push({
        start: sent.length,
        end: sent.length + longest.token.length,
        words: longest.words,
        fitting,
      });
      sent += longest.token;
      index = at + longest.words.length;
    }
  }
  sent += text.slice(index);
  const counting: ReadonlySet<number> =
    made.length === 0 ? new Set() : new Set(countedMentions(sent).map((mention) => mention.start));
  return { sent, made, counting };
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
 */
export const pickedStillIn = (text: string, picked: ReadonlyArray<NamedPerson>) => {
  // One reading of the text for everyone picked, as it runs at each key.
  const tokens = new Map(picked.map((person) => [personToken(person.userId), person]));
  const { made, counting } = withTokens(
    text,
    picked.map((person) => ({ words: `@${person.name}`, token: personToken(person.userId) })),
  );
  const still = new Set<NamedPerson>();
  for (const place of made) {
    if (counting.has(place.start)) {
      for (const candidate of place.fitting) {
        const person = tokens.get(candidate.token);
        if (person !== undefined) {
          still.add(person);
        }
      }
    }
  }
  return picked.filter((person) => still.has(person));
};

/** Someone the picker offers, and whether they are in the channel on screen. */
export interface MentionCandidate extends NamedPerson {
  /** `false` lists them after the channel's people, "Not in this channel". */
  readonly inChannel: boolean;
}

/**
 * Who the picker offers, from what the window has at hand, the person
 * looking left out: the channel's (or conversation's) people first, by
 * name, then everyone else it may name, by name, marked as not in the
 * channel. `channelPeople` is `undefined` while not loaded: then nobody is
 * marked. A guest is offered only people they already see (the channel's
 * people and `messageable`, the people they may message), never the whole
 * workspace (`workspaceMembers`).
 */
export const mentionCandidates = (input: {
  readonly readerId: string;
  readonly isGuest: boolean;
  readonly workspaceMembers: ReadonlyArray<NamedPerson>;
  readonly messageable: ReadonlyArray<NamedPerson>;
  readonly channelPeople: ReadonlyArray<NamedPerson> | undefined;
}): ReadonlyArray<MentionCandidate> => {
  const inChannel = new Map((input.channelPeople ?? []).map((person) => [person.userId, person]));
  const others = new Map<string, NamedPerson>();
  for (const person of input.isGuest ? input.messageable : input.workspaceMembers) {
    if (!inChannel.has(person.userId)) {
      others.set(person.userId, person);
    }
  }
  const byName = (first: NamedPerson, second: NamedPerson) => first.name.localeCompare(second.name);
  const notMe = (person: NamedPerson) => person.userId !== input.readerId;
  return [
    ...[...inChannel.values()]
      .filter(notMe)
      .toSorted(byName)
      .map((person) => ({ userId: person.userId, name: person.name, inChannel: true })),
    ...[...others.values()]
      .filter(notMe)
      .toSorted(byName)
      .map((person) => ({
        userId: person.userId,
        name: person.name,
        inChannel: input.channelPeople === undefined,
      })),
  ];
};

/** How many people a channel holds before `@channel` and `@here` ask first. */
export const broadcastWarningFrom = 6;

/**
 * Which broadcast a text about to be sent holds (`<!channel>` before
 * `<!here>`), when it needs the warning first: in a channel of
 * {@link broadcastWarningFrom} people or more, and not as a plain thread
 * reply, where neither notifies anyone. `undefined` for no warning.
 */
export const broadcastNeedingWarning = (input: {
  readonly sentText: string;
  readonly peopleInChannel: number;
  readonly isPlainReply: boolean;
}): "channel" | "here" | undefined => {
  if (input.isPlainReply || input.peopleInChannel < broadcastWarningFrom) {
    return undefined;
  }
  // Counted as the server counts it: never in code or after a backslash.
  const claims = mentionClaimsOf(input.sentText);
  if (claims.channel) {
    return "channel";
  }
  return claims.here ? "here" : undefined;
};
