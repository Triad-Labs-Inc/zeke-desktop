import type { StudioScope } from "@zeke/shared";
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
 * whoever shows a quote leaves that to its reader.
 */

/** Words alone, so quotes, punctuation, spaces and capitals make no difference. */
const plainWords = (text: string): string =>
  text
    .normalize("NFKC")
    .toLowerCase()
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

/** Whether the person's own part of `text` holds the quote, whole words of it. */
const holds = (text: string, quote: string): boolean => {
  const words = plainWords(ownWords(text));
  // Without spaces between words there is no telling where one ends.
  return /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u.test(
    quote,
  )
    ? words.includes(quote)
    : ` ${words} `.includes(` ${quote} `);
};

/** What the person answered, without the question's own words, which an agent wrote. */
const answersIn = ({ answer }: StudioThreadQuestion): ReadonlyArray<string> => {
  if (answer === null || !isThreadMessageFromPerson(answer)) return [];
  const read = readStudioAnswer(answer);
  if (read.outcome === "skipped") return [];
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

/** The whole answer beside its question: a "Yes" or a "No" says nothing without it. */
const quoted = ({ question, answer }: StudioThreadQuestion): StudioSentPayload => ({
  askedFor: excerpt(answer?.body ?? ""),
  question: excerpt(question.body),
});

/**
 * The person's words behind `quote`, or `undefined` when there are none. An
 * answer too short to stand alone counts when the agent names its question.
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
    for (const thread of threads) {
      if (questionId === undefined && !isLongEnough) return undefined;
      for (const asked of yield* store.listThreadQuestions(scope, thread)) {
        const isNamed = asked.question.id === questionId;
        if (questionId !== undefined && !isNamed) continue;
        if (answersIn(asked).some((each) => holds(each, words))) return quoted(asked);
      }
      if (questionId !== undefined) continue;
      const typed = yield* store.listTypedMessages(scope, thread);
      if (typed.some((text) => holds(text, words))) return { askedFor: quote };
    }
    return undefined;
  });
