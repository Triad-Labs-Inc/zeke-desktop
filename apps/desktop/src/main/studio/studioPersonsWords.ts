import type { StudioScope, StudioThreadMessage } from "@zeke/shared";
import { generatedUiAnswerWords } from "@zeke/shared/generatedUiAnswers";
import { studioMentionsIn, withPlainStudioMentions } from "@zeke/shared/studioMentions";
import { readStudioAnswer, type StudioThreadQuestion } from "@zeke/shared/studioQuestions";
import { isThreadMessageFromPerson } from "@zeke/shared/studioState";
import { type StudioSentPayload, studioTalkLimits } from "@zeke/shared/studioThreadTalks";
import { Effect } from "effect";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";

/**
 * Whether an agent that quotes the person really does. Only what they typed or
 * answered counts, in the agent's own thread or one above it: never what an
 * agent or a file said, nor what they quote (`> `). It proves the words, not what they were meant for, so
 * whoever shows a quote leaves that to its reader. What is shown is the person's own text, never
 * the agent's spelling of it: a "/", a "?" or a line break changes what words say.
 */

/** Words alone, so quotes, punctuation, spaces and capitals make no difference. */
const plainWords = (text: string): string =>
  text
    .normalize("NFKC")
    .toLowerCase()
    // The one letter whose lower case goes by its place in the word.
    .replace(/ς/gu, "σ")
    .replace(/['’‘ʼ`]/gu, "")
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();

/** Also where no spaces stand between words, as in Chinese. */
const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });
const countWords = (text: string): number =>
  [...segmenter.segment(text)].filter(({ isWordLike }) => isWordLike === true).length;

/** Whether a quote says enough by itself; a shorter answer needs the question it was to. */
export const standsAlone = (quote: string): boolean =>
  countWords(plainWords(withPlainStudioMentions(quote))) >= studioTalkLimits.quotedWords;

/**
 * What is left without quoted lines: a message can carry somebody else's words, such as a
 * review comment Zeke put in the message box (`buildStudioAddressFeedbackPrompt`).
 */
const ownWords = (text: string): string => text.split("\n").filter(isOwnLine).join("\n");
const isOwnLine = (line: string): boolean => !/^\s*>/u.test(line);

const unspaced =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/** Every place where plain `words` hold the plain quote, whole words of it. */
const placesOf = (words: string, quote: string): ReadonlyArray<number> => {
  const places: Array<number> = [];
  // Without spaces between words there is no telling where one ends.
  const isUnspaced = unspaced.test(quote);
  for (let at = words.indexOf(quote); at !== -1; at = words.indexOf(quote, at + 1)) {
    const end = at + quote.length;
    const isWhole =
      (at === 0 || words[at - 1] === " ") && (end === words.length || words[end] === " ");
    if (isUnspaced || isWhole) places.push(at);
  }
  return places;
};

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const brackets = "\"'“”‘’`()[\\]{}«»";
/** Signs that belong to the word after them, as in "-500" or "/clear", but not to one before. */
const signsBefore = new RegExp(
  `(?:^|[\\s${brackets}])([^\\s\\p{L}\\p{M}\\p{N}${brackets}]+)$`,
  "u",
);
/** Those of the word before them, as in "50%", and the end of its sentence. */
const signsAfter = new RegExp(
  `^[^\\s\\p{L}\\p{M}\\p{N},;:${brackets}]+(?=$|[\\s,;:${brackets}])`,
  "u",
);

interface Range {
  readonly start: number;
  readonly end: number;
}

/** The plain words of `text`, and for each of their characters where in it that came from. */
const wordsWithPlaces = (
  text: string,
): { readonly words: string; readonly places: ReadonlyArray<Range> } => {
  let words = "";
  const places: Array<Range> = [];
  for (const { segment, index } of graphemes.segment(text)) {
    const plain = plainWords(segment);
    // An apostrophe is no gap between two words.
    const isGap = plain === "" && !/^['’‘ʼ`]+$/u.test(segment);
    const added = isGap ? (words === "" || words.endsWith(" ") ? "" : " ") : plain;
    for (let at = 0; at < added.length; at += 1) {
      places.push({ start: index, end: index + segment.length });
    }
    words += added;
  }
  return { words, places };
};

/** Where the names of threads and projects are in `own` once each link is only its words. */
const namesIn = (own: string): ReadonlyArray<Range> => {
  let shorter = 0;
  return studioMentionsIn(own).map(({ label, start, end }) => {
    const at = start - shorter;
    shorter += end - start - label.length;
    return { start: at, end: at + label.length };
  });
};

/** A letter that belongs to the word beside it: with no spaces between words, none does. */
const joinedLetter = (letter: string | undefined): boolean =>
  letter !== undefined && letter !== " " && !unspaced.test(letter);

/** A name's part of the plain words, or `undefined` when it has no letters. */
const wordsOfName = (
  words: string,
  places: ReadonlyArray<Range>,
  name: Range,
): Range | undefined => {
  let start = places.findIndex((place) => place.end > name.start);
  let end = places.findLastIndex((place) => place.start < name.end) + 1;
  if (start === -1) return undefined;
  while (words[start] === " ") start += 1;
  while (words[end - 1] === " ") end -= 1;
  if (start >= end) return undefined;
  // "@Plan's" is no word "s" of theirs.
  while (joinedLetter(words[end])) end += 1;
  while (joinedLetter(words[start - 1])) start -= 1;
  return { start, end };
};

/** How many typed words, not merely between two names, it takes for names to count at all. */
const wordsBesideNames = 2;

/**
 * How many of the person's own words the quote at `quote` has. A thread they named
 * with `@` is theirs to quote by its title, but the title is not their wording, an
 * agent may have written it. So all names together count for one word, and only
 * beside at least two words of theirs before the first name or after the last:
 * "ask @A today" is enough, while "see @A", "@A and @B" and "@A, @B, please" are not.
 */
const countOwnWords = (words: string, names: ReadonlyArray<Range>, quote: Range): number => {
  const quoted = names.filter((name) => name.end > quote.start && name.start < quote.end);
  const typed: Array<number> = [];
  let next = quote.start;
  for (const name of quoted) {
    typed.push(countWords(words.slice(next, Math.max(next, name.start))));
    next = Math.min(quote.end, name.end);
  }
  typed.push(countWords(words.slice(next, quote.end)));
  const beside = (typed[0] ?? 0) + (typed.at(-1) ?? 0);
  const isNamed = quoted.some((name) => name.start >= quote.start && name.end <= quote.end);
  const count = typed.reduce((sum, each) => sum + each, 0);
  return count + (isNamed && beside >= wordsBesideNames ? 1 : 0);
};

/** The part of the person's own text that a quote is, and how much it proves. */
interface Quoted {
  /** As they wrote it, each link by its words. */
  readonly piece: string;
  /** The message it is from with all it quotes, or as much of that as fits around it. */
  readonly around: string;
  readonly isCut: boolean;
  readonly ownWords: number;
}

/** Where in all of a message a place in only its own lines (`ownWords`) is. */
const placeInAll = (all: string, place: number): number => {
  let own = 0;
  let start = 0;
  for (const line of all.split("\n")) {
    if (isOwnLine(line)) {
      if (place <= own + line.length) return start + place - own;
      own += line.length + 1;
    }
    start += line.length + 1;
  }
  return all.length;
};

/**
 * As much of a message around a part of its own lines as another agent is shown, with a "…" where
 * it is cut. What it quotes stays in it: that can be the very condition of what it asks.
 */
const aroundIn = (all: string, own: Range): Pick<Quoted, "around" | "isCut"> => {
  const { aroundQuoteLength: length } = studioTalkLimits;
  if (all.length <= length) return { around: all, isCut: false };
  const start = placeInAll(all, own.start);
  const room = Math.max(length / 4, (length - (placeInAll(all, own.end) - start)) / 2);
  const from = Math.max(0, Math.min(Math.floor(start - room), all.length - length));
  const shown = all.slice(from, from + length).toWellFormed();
  // The rest of a line they quote must not read as their own.
  const [line = ""] = all.slice(all.lastIndexOf("\n", from - 1) + 1).split("\n", 1);
  const mark = from === 0 ? "" : isOwnLine(line) ? "…" : "> …";
  return { around: `${mark}${shown}${from + length === all.length ? "" : "…"}`, isCut: true };
};

/**
 * Where the person's own part of `text` holds the quote with the most words of
 * theirs, with the signs at its first and last word.
 */
const quotedIn = (text: string, quote: string): Quoted | undefined => {
  const own = ownWords(text);
  const readable = withPlainStudioMentions(own);
  // Most messages don't hold it, and this is much quicker than the places.
  if (placesOf(plainWords(readable), quote).length === 0) return undefined;
  const { words, places } = wordsWithPlaces(readable);
  const names = namesIn(own).flatMap((name) => wordsOfName(words, places, name) ?? []);
  let best: Quoted | undefined;
  for (const at of placesOf(words, quote)) {
    const first = places[at];
    const last = places[at + quote.length - 1];
    if (first === undefined || last === undefined) continue;
    const count = countOwnWords(words, names, { start: at, end: at + quote.length });
    if (best !== undefined && best.ownWords >= count) continue;
    const signs = signsBefore.exec(readable.slice(Math.max(0, first.start - 20), first.start))?.[1];
    // With its "@", a title at the start still reads as one and not as their wording.
    const isNameFirst =
      readable[first.start - 1] === "@" && names.some(({ start }) => start === at);
    const before = signs ?? (isNameFirst ? "@" : "");
    const after = signsAfter.exec(readable.slice(last.end, last.end + 20))?.[0] ?? "";
    best = {
      piece: before + readable.slice(first.start, last.end) + after,
      ...aroundIn(withPlainStudioMentions(text), { start: first.start, end: last.end }),
      ownWords: count,
    };
  }
  return best;
};

/** What the person answered, without the question's own words, which an agent wrote. */
const answersIn = ({ answer }: StudioThreadQuestion): ReadonlyArray<string> => {
  if (answer === null || !isThreadMessageFromPerson(answer)) return [];
  const read = readStudioAnswer(answer);
  // A repository's name is nobody's request, and an agent may have given it.
  if (read.outcome === "skipped" || read.outcome === "repository") return [];
  // Nor is a message they let an agent send, or a change they let it make: its words are Zeke's.
  if (read.outcome === "send" || read.outcome === "edit") return [];
  return read.outcome === "words"
    ? [answer.body]
    : Object.values(read.answers)
        .filter((each) => each !== null)
        .map(generatedUiAnswerWords);
};

const excerpt = (text: string): string => {
  const { askedForLength } = studioTalkLimits;
  return text.length <= askedForLength
    ? text
    : `${text.slice(0, askedForLength).trimEnd().toWellFormed()}…`;
};

interface Said extends StudioSentPayload {
  readonly saidAt: string;
}

/** The whole answer beside its question: a "Yes" or a "No" says nothing without it. */
const quoted = (
  { question }: StudioThreadQuestion,
  answer: Pick<StudioThreadMessage, "body" | "createdAt">,
): Said => ({
  askedFor: excerpt(withPlainStudioMentions(answer.body)),
  saidAt: answer.createdAt,
  question: excerpt(withPlainStudioMentions(question.body)),
});

/**
 * The person's words behind `quote`, the last time they said them, or `undefined`
 * when there are none. An answer too short to stand alone counts when the agent
 * names its question.
 */
export const findPersonsWords = (
  store: Pick<
    StudioStoreService,
    "listChatAncestors" | "listTypedMessages" | "listThreadQuestions"
  >,
  scope: StudioScope,
  chatId: string,
  { quote, questionId }: { readonly quote: string; readonly questionId?: string | undefined },
): Effect.Effect<StudioSentPayload | undefined, StudioStoreError> =>
  Effect.gen(function* () {
    const words = plainWords(withPlainStudioMentions(quote));
    if (words === "") return undefined;
    const above = yield* store.listChatAncestors(scope, chatId);
    const threads = [chatId, ...above.map((chat) => chat.chatId)];
    const least = questionId === undefined ? studioTalkLimits.quotedWords : 1;
    if (countWords(words) < least) return undefined;
    const theirsIn = (text: string): Quoted | undefined => {
      const found = quotedIn(text, words);
      return found === undefined || found.ownWords < least ? undefined : found;
    };
    const said: Array<Said> = [];
    for (const thread of threads) {
      for (const asked of yield* store.listThreadQuestions(scope, thread)) {
        const isNamed = asked.question.id === questionId;
        if (questionId !== undefined && !isNamed) continue;
        if (
          asked.answer !== null &&
          answersIn(asked).some((each) => theirsIn(each) !== undefined)
        ) {
          said.push(quoted(asked, asked.answer));
        }
      }
      if (questionId !== undefined) continue;
      // The newest first, so the first that holds the quote is the last time they said it.
      for (const { text, at, position } of yield* store.listTypedMessages(scope, thread)) {
        const found = theirsIn(text);
        if (found === undefined) continue;
        said.push({
          askedFor: excerpt(found.piece),
          saidAt: at,
          around: found.around,
          ...(found.isCut ? { wholeAt: { thread, position } } : {}),
        });
        break;
      }
    }
    return said.toSorted((one, other) => Date.parse(other.saidAt) - Date.parse(one.saidAt))[0];
  });
