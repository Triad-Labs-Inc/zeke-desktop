import { mentionClaimsOf } from "@zeke/shared/mentionClaims";
import { channelToken, hereToken, personToken } from "@zeke/shared/mentionTokens";
import { countedMentions, formattingSpans, isWordCharacter } from "@zeke/shared/messageMarkdown";
import type { MentionNames } from "./messageModel.ts";
import type { ChannelSlackPerson } from "./wire.ts";

/**
 * The `@` picker of the message box, as pure functions, following the
 * desktop window's `lib/mentions.ts`: where an `@query` is being typed,
 * whom the picker offers for it, what picking writes into the box, and
 * the text sent, where each picked name becomes its person's token
 * (`mentionTokens.ts`). The box shows names; the server only ever gets
 * tokens, and only where `countedMentions` (the one rule the server and
 * every app share) says a token counts.
 */

/** Someone the box may name: a member, or someone only in Slack (`slack`). */
export interface PickedPerson {
  readonly userId: string;
  readonly name: string;
  readonly slack?: boolean;
}

/** Someone the picker offers. */
export interface MentionCandidate extends PickedPerson {
  /** `false` lists them after the channel's people, "Not in this channel". */
  readonly inChannel: boolean;
  /** Someone only in Slack: drawn with the Slack mark. */
  readonly slack: boolean;
  /** An external Slack Connect person's company, or `null`. */
  readonly company: string | null;
}

/** One line of the picker: a person, or a broadcast to the channel. */
export type MentionOption =
  | { readonly kind: "person"; readonly candidate: MentionCandidate }
  | {
      readonly kind: "broadcast";
      readonly broadcast: "channel" | "here";
      /** The channel is large enough that the broadcast asks first (`broadcastWarningFrom`). */
      readonly warn: boolean;
    };

/** The `@query` being typed: where its `@` is and where the caret is. */
export interface ActiveMention {
  readonly start: number;
  readonly end: number;
  readonly query: string;
}

/** How long a query may grow before the picker closes: past any name. */
const longestQuery = 40;

/**
 * What joins a name to the word around it: a letter or digit as the
 * parser counts one, and `_`, so `foo_@Ann` and `ann@acme.example` are no
 * mention (an italics `_` excepted, `underscoreMarkers`).
 */
const isNameCharacter = (character: string | undefined) =>
  isWordCharacter(character) || character === "_";

/**
 * The `@query` the caret is in, or `undefined`: an `@` at the start of the
 * text or after something that is not part of a word or a backslash, on
 * the caret's line, with no space right after it.
 */
export const activeMention = (text: string, caret: number): ActiveMention | undefined => {
  const before = text.slice(0, caret);
  const at = before.lastIndexOf("@");
  if (at === -1 || caret - at - 1 > longestQuery) {
    return undefined;
  }
  const query = before.slice(at + 1);
  if (query.includes("\n") || /^\s/.test(query) || query.includes("  ")) {
    return undefined;
  }
  const previous = text[at - 1];
  if (previous === "\\" || (isNameCharacter(previous) && previous !== "_")) {
    return undefined;
  }
  return { start: at, end: caret, query };
};

/** `text` folded for matching: lower case, without accents. */
const folded = (text: string) => text.normalize("NFD").replaceAll(/\p{M}/gu, "").toLowerCase();

/** How well `name` matches `query`: 0 at its start, 1 at a later word's, `undefined` when not. */
const matchRank = (name: string, query: string): number | undefined => {
  const words = folded(name);
  const wanted = folded(query);
  if (wanted === "" || words.startsWith(wanted)) {
    return 0;
  }
  return words.split(/[\s.\-_]+/).some((word) => word.startsWith(wanted)) ||
    words.includes(` ${wanted}`)
    ? 1
    : undefined;
};

/**
 * Who the picker offers, the reader left out: the channel's (or
 * conversation's) people first, by name, then everyone else it may name,
 * marked as not in the channel. `channelPeople` is `undefined` while not
 * loaded: then nobody is marked. A guest is offered only the channel's
 * people and the Slack people who are in it (`mentionCandidates` on
 * desktop). Inactive Slack accounts are never offered.
 */
export const mentionCandidates = (input: {
  readonly readerId: string;
  readonly isGuest: boolean;
  readonly workspaceMembers: ReadonlyArray<PickedPerson>;
  readonly channelPeople: ReadonlyArray<PickedPerson> | undefined;
  readonly slackPeople: ReadonlyArray<ChannelSlackPerson>;
}): ReadonlyArray<MentionCandidate> => {
  const inChannel = new Map<string, MentionCandidate>();
  const person = (from: PickedPerson, isIn: boolean): MentionCandidate => ({
    userId: from.userId,
    name: from.name,
    inChannel: isIn,
    slack: false,
    company: null,
  });
  for (const member of input.channelPeople ?? []) {
    if (member.userId !== input.readerId) {
      inChannel.set(member.userId, person(member, true));
    }
  }
  const others = new Map<string, MentionCandidate>();
  if (!input.isGuest) {
    for (const member of input.workspaceMembers) {
      if (member.userId !== input.readerId && !inChannel.has(member.userId)) {
        others.set(member.userId, person(member, input.channelPeople === undefined));
      }
    }
  }
  for (const slack of input.slackPeople) {
    if (slack.inactive === true || inChannel.has(slack.id) || others.has(slack.id)) {
      continue;
    }
    if (!slack.inChannel && input.isGuest) {
      continue;
    }
    const candidate: MentionCandidate = {
      userId: slack.id,
      name: slack.name,
      inChannel: slack.inChannel,
      slack: true,
      company: slack.external ? slack.company : null,
    };
    (slack.inChannel ? inChannel : others).set(slack.id, candidate);
  }
  const byName = (first: PickedPerson, second: PickedPerson) =>
    first.name.localeCompare(second.name);
  return [...[...inChannel.values()].sort(byName), ...[...others.values()].sort(byName)];
};

/** `people` with `found` (a live Slack search's answer) added, each person once. */
export const withSlackSearch = (
  people: ReadonlyArray<ChannelSlackPerson>,
  found: ReadonlyArray<ChannelSlackPerson>,
): ReadonlyArray<ChannelSlackPerson> => {
  if (found.length === 0) {
    return people;
  }
  const known = new Set(people.map(({ id }) => id));
  return [...people, ...found.filter(({ id }) => !known.has(id))];
};

/** How many people a channel holds before `@channel` and `@here` ask first (desktop's `broadcastWarningFrom`). */
const broadcastWarningFrom = 6;

/** The most people one picker shows. */
const pickerLength = 8;

/**
 * The picker's lines for `query`: the broadcasts first in a channel (never
 * in a conversation) when the query starts their word, then the people
 * whose name or a word of it starts with the query, the channel's people
 * before the others.
 */
export const mentionOptions = (input: {
  readonly query: string;
  readonly candidates: ReadonlyArray<MentionCandidate>;
  /** A channel, not a conversation: the broadcasts are offered. */
  readonly inChannel: boolean;
  readonly peopleInChannel: number;
}): ReadonlyArray<MentionOption> => {
  const options: Array<MentionOption> = [];
  const wanted = folded(input.query);
  if (input.inChannel) {
    for (const broadcast of ["channel", "here"] as const) {
      if (broadcast.startsWith(wanted)) {
        options.push({
          kind: "broadcast",
          broadcast,
          warn: input.peopleInChannel >= broadcastWarningFrom,
        });
      }
    }
  }
  const ranked = input.candidates.flatMap((candidate, index) => {
    const rank = matchRank(candidate.name, input.query);
    return rank === undefined ? [] : [{ candidate, rank, index }];
  });
  // The channel's people first, then the better match, then the given order.
  ranked.sort(
    (first, second) =>
      Number(second.candidate.inChannel) - Number(first.candidate.inChannel) ||
      first.rank - second.rank ||
      first.index - second.index,
  );
  for (const { candidate } of ranked.slice(0, pickerLength)) {
    options.push({ kind: "person", candidate });
  }
  return options;
};

/**
 * How a picked name is written in the box: each backslash, `<` and `@` in
 * it after a backslash, so no name can put a token that counts in the
 * text (desktop's `writtenName`).
 */
export const writtenName = (name: string) => name.replaceAll(/[\\<@]/g, (found) => `\\${found}`);

/** What picking `option` for `active` does to the box: its new text, caret, and the person picked. */
export const insertMention = (
  text: string,
  active: ActiveMention,
  option: MentionOption,
): { readonly text: string; readonly caret: number; readonly picked: PickedPerson | null } => {
  const words =
    option.kind === "broadcast" ? `@${option.broadcast}` : `@${writtenName(option.candidate.name)}`;
  const after = text.slice(active.end);
  const spacer = after.startsWith(" ") ? "" : " ";
  const next = `${text.slice(0, active.start)}${words}${spacer}${after}`;
  return {
    text: next,
    caret: active.start + words.length + 1,
    picked:
      option.kind === "person"
        ? {
            userId: option.candidate.userId,
            name: option.candidate.name,
            ...(option.candidate.slack ? { slack: true } : {}),
          }
        : null,
  };
};

/**
 * Where `text` holds a `_` the parser reads as an italics marker: such a
 * `_` is the edge of a name, not a letter, so `_@Ann_` keeps its mention.
 */
const underscoreMarkers = (text: string): ReadonlySet<number> => {
  const markers = new Set<number>();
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
};

interface Candidate {
  /** The words in the box: `@` and the written name, or `@channel`. */
  readonly words: string;
  readonly token: string;
}

/**
 * `typed` with each candidate's words turned into its token where they
 * are a whole mention (no letter, digit or `_` just before the `@` or
 * just after the words), the longest words first, so "Ada" never takes
 * the place of "Ada Lovelace". Of two people picked under one name, the
 * n-th place written is the n-th picked, and any after the last is the
 * last. A token that would not count (in code, after a backslash) stays
 * the words typed: the server would count nothing there.
 */
const withTokens = (typed: string, candidates: ReadonlyArray<Candidate>): string => {
  const text = typed.replaceAll(/\r\n?/g, "\n");
  const byWords = new Map<string, Array<Candidate>>();
  for (const candidate of candidates) {
    byWords.set(candidate.words, [...(byWords.get(candidate.words) ?? []), candidate]);
  }
  const longestFirst = [...byWords.keys()].sort((first, second) => second.length - first.length);
  const markers = underscoreMarkers(text);
  const joins = (position: number) => isNameCharacter(text[position]) && !markers.has(position);
  const met = new Map<string, number>();
  const places: Array<{ readonly start: number; readonly words: string; readonly token: string }> =
    [];
  let sent = "";
  let index = 0;
  while (index < text.length) {
    const at = text.indexOf("@", index);
    if (at === -1) {
      break;
    }
    sent += text.slice(index, at);
    const words = joins(at - 1)
      ? undefined
      : longestFirst.find((each) => text.startsWith(each, at) && !joins(at + each.length));
    const group = words === undefined ? undefined : byWords.get(words);
    if (words === undefined || group === undefined) {
      sent += "@";
      index = at + 1;
      continue;
    }
    const nth = met.get(words) ?? 0;
    met.set(words, nth + 1);
    const candidate = group[Math.min(nth, group.length - 1)];
    if (candidate === undefined) {
      sent += "@";
      index = at + 1;
      continue;
    }
    places.push({ start: sent.length, words, token: candidate.token });
    sent += candidate.token;
    index = at + words.length;
  }
  sent += text.slice(index);
  if (places.length === 0) {
    return sent;
  }
  // Put the words back wherever the token would not count.
  const counting = new Set(countedMentions(sent).map(({ start }) => start));
  let written = "";
  let from = 0;
  for (const place of places) {
    written += sent.slice(from, place.start);
    written += counting.has(place.start) ? place.token : place.words;
    from = place.start + place.token.length;
  }
  return written + sent.slice(from);
};

/**
 * The text sent for what the person typed: each picked name still written
 * as `@Name` becomes its person's token, and in a channel (`inChannel`)
 * the words `@channel` and `@here` become theirs. A name typed by hand,
 * without the picker, stays words.
 */
export const toSentText = (
  typed: string,
  picked: ReadonlyArray<PickedPerson>,
  inChannel: boolean,
): string =>
  withTokens(typed, [
    ...picked.map((person) => ({
      words: `@${writtenName(person.name)}`,
      token: personToken(person.userId),
    })),
    ...(inChannel
      ? [
          { words: "@channel", token: channelToken },
          { words: "@here", token: hereToken },
        ]
      : []),
  ]);

/**
 * A saved message's text as the box shows it for editing, the other way
 * round from {@link toSentText}: each person's token that counts becomes
 * `@` and their written name, remembered as picked, and in a channel the
 * broadcasts become their words. A token whose words would not turn back
 * into it (a person `names` does not know, one touching a letter, a
 * broadcast in a conversation) stays written out, so what the box shows
 * is what is sent.
 */
export const toTypedText = (
  text: string,
  names: MentionNames,
  inChannel: boolean,
): { readonly text: string; readonly picked: ReadonlyArray<PickedPerson> } => {
  const source = text.replaceAll(/\r\n?/g, "\n");
  const picked: Array<PickedPerson> = [];
  let typed = "";
  let from = 0;
  for (const { token, start, end } of countedMentions(source)) {
    const touches = isNameCharacter(source[start - 1]) || isNameCharacter(source[end]);
    let words: string | undefined;
    if (token.kind === "person") {
      const person = names.people.get(token.userId);
      if (person !== undefined && !touches) {
        words = `@${writtenName(person.name)}`;
        picked.push({ userId: token.userId, name: person.name });
      }
    } else if (inChannel && !touches) {
      words = token.kind === "channel" ? "@channel" : "@here";
    }
    if (words !== undefined) {
      typed += source.slice(from, start) + words;
      from = end;
    }
  }
  return { text: typed + source.slice(from), picked };
};

/**
 * Which broadcast to ask about before `sentText` goes out (`<!channel>`
 * before `<!here>`): in a channel of {@link broadcastWarningFrom} people or
 * more, and not as a plain thread reply, where neither notifies anyone.
 * For an edit, only a broadcast `savedText` did not count already.
 */
export const broadcastToAsk = (input: {
  readonly sentText: string;
  readonly peopleInChannel: number;
  readonly isPlainReply: boolean;
  readonly savedText?: string;
}): "channel" | "here" | undefined => {
  if (input.isPlainReply || input.peopleInChannel < broadcastWarningFrom) {
    return undefined;
  }
  const claims = mentionClaimsOf(input.sentText);
  const broadcast = claims.channel ? "channel" : claims.here ? "here" : undefined;
  if (broadcast === undefined || input.savedText === undefined) {
    return broadcast;
  }
  const saved = mentionClaimsOf(input.savedText);
  return saved.channel || (broadcast === "here" && saved.here) ? undefined : broadcast;
};

/** The question a broadcast asks before it goes out. */
export const broadcastQuestion = (broadcast: "channel" | "here", peopleInChannel: number) =>
  broadcast === "channel"
    ? `This notifies all ${peopleInChannel} people in the channel.`
    : "This notifies everyone in the channel who is online now.";

/**
 * The people of `candidates` whose picked words are written in `text`: the
 * picks of a draft read back from the cache, or kept while the person
 * edits around them. A name typed by hand that matches is taken as
 * picked, as on desktop after an undo.
 */
export const picksWritten = (
  text: string,
  people: ReadonlyArray<PickedPerson>,
): ReadonlyArray<PickedPerson> => {
  const seen = new Set<string>();
  return people.filter((person) => {
    if (seen.has(person.userId) || !text.includes(`@${writtenName(person.name)}`)) {
      return false;
    }
    seen.add(person.userId);
    return true;
  });
};

/**
 * Re-matches `@Name` mentions that were already present in a restored draft
 * as channel members and Slack-only people finish loading, without turning
 * newly hand-typed names into unpicked mentions.
 */
export const restoreDraftPicks = (
  restoredDraft: string | null,
  currentText: string,
  currentPicked: ReadonlyArray<PickedPerson>,
  candidates: ReadonlyArray<PickedPerson>,
): ReadonlyArray<PickedPerson> => {
  if (restoredDraft === null || !restoredDraft.includes("@") || !currentText.includes("@")) {
    return currentPicked;
  }
  const fromDraft = picksWritten(currentText, picksWritten(restoredDraft, candidates));
  if (fromDraft.length === 0) {
    return currentPicked;
  }
  const known = new Set(currentPicked.map(({ userId }) => userId));
  const added = fromDraft.filter(({ userId }) => !known.has(userId));
  return added.length === 0 ? currentPicked : [...currentPicked, ...added];
};
