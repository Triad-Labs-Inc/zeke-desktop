import type { StudioScope, StudioThreadMessage } from "@zeke/shared";
import { generatedUiAnswerWords } from "@zeke/shared/generatedUiAnswers";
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

/**
 * What is left without quoted lines: a message can carry somebody else's words, such as a
 * review comment Zeke put in the message box (`buildStudioAddressFeedbackPrompt`).
 */
const ownWords = (text: string): string =>
  text
    .split("\n")
    .filter((line) => !/^\s*>/u.test(line))
    .join("\n");

/** Where plain `words` hold the plain quote, whole words of it; -1 where they don't. */
const placeOf = (words: string, quote: string): number =>
  // Without spaces between words there is no telling where one ends.
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u.test(
    quote,
  )
    ? words.indexOf(quote)
    : ` ${words} `.indexOf(` ${quote} `);

/** Whether the person's own part of `text` holds the quote. */
const holds = (text: string, quote: string): boolean =>
  placeOf(plainWords(ownWords(text)), quote) !== -1;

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

/**
 * The part of the person's own text that `quote` is, which `holds` found there: as they wrote
 * it, with the signs at its first and last word.
 */
const pieceOf = (text: string, quote: string): string | undefined => {
  const own = ownWords(text);
  let words = "";
  /** For each character of `words`, where what it came from starts and ends in `own`. */
  const places: Array<readonly [start: number, end: number]> = [];
  for (const { segment, index } of graphemes.segment(own)) {
    const plain = plainWords(segment);
    // An apostrophe is no gap between two words.
    const isGap = plain === "" && !/^['’‘ʼ`]+$/u.test(segment);
    const added = isGap ? (words === "" || words.endsWith(" ") ? "" : " ") : plain;
    for (let at = 0; at < added.length; at += 1) places.push([index, index + segment.length]);
    words += added;
  }
  const at = placeOf(words, quote);
  const first = places[at];
  const last = places[at + quote.length - 1];
  if (first === undefined || last === undefined) return undefined;
  const before = signsBefore.exec(own.slice(Math.max(0, first[0] - 20), first[0]))?.[1] ?? "";
  const after = signsAfter.exec(own.slice(last[1], last[1] + 20))?.[0] ?? "";
  return before + own.slice(first[0], last[1]) + after;
};

/** What the person answered, without the question's own words, which an agent wrote. */
const answersIn = ({ answer }: StudioThreadQuestion): ReadonlyArray<string> => {
  if (answer === null || !isThreadMessageFromPerson(answer)) return [];
  const read = readStudioAnswer(answer);
  // A repository's name is nobody's request, and an agent may have given it.
  if (read.outcome === "skipped" || read.outcome === "repository") return [];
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
  askedFor: excerpt(answer.body),
  saidAt: answer.createdAt,
  question: excerpt(question.body),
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
    const words = plainWords(quote);
    if (words === "") return undefined;
    const above = yield* store.listChatAncestors(scope, chatId);
    const threads = [chatId, ...above.map((chat) => chat.chatId)];
    const isLongEnough = countWords(words) >= studioTalkLimits.quotedWords;
    if (questionId === undefined && !isLongEnough) return undefined;
    const said: Array<Said> = [];
    for (const thread of threads) {
      for (const asked of yield* store.listThreadQuestions(scope, thread)) {
        const isNamed = asked.question.id === questionId;
        if (questionId !== undefined && !isNamed) continue;
        if (asked.answer !== null && answersIn(asked).some((each) => holds(each, words))) {
          said.push(quoted(asked, asked.answer));
        }
      }
      if (questionId !== undefined) continue;
      // The newest first, so the first that holds the quote is the last time they said it.
      for (const { text, at } of yield* store.listTypedMessages(scope, thread)) {
        const piece = holds(text, words) ? pieceOf(text, words) : undefined;
        if (piece === undefined) continue;
        said.push({ askedFor: excerpt(piece), saidAt: at });
        break;
      }
    }
    return said.toSorted((one, other) => Date.parse(other.saidAt) - Date.parse(one.saidAt))[0];
  });
