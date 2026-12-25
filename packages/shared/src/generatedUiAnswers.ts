import {
  type GeneratedUiAnswer,
  type GeneratedUiAnswers,
  type GeneratedUiComparedOption,
  generatedUiLimits,
  type GeneratedUiOption,
  type GeneratedUiQuestion,
  type GeneratedUiSpec,
} from "./generatedUiDefinitions.ts";
import { generatedUiQuestions } from "./generatedUi.ts";
import { hasVisibleText } from "./generatedUiText.ts";
import { toWellFormedText } from "./wellFormedText.ts";

/**
 * A person's answers to a checked layout: whether they fit it, and the
 * plain words of both. Pure, so the window can use the same words that the
 * main process saves.
 */

export type GeneratedUiAnswersCheck =
  | { readonly ok: true; readonly answers: GeneratedUiAnswers }
  /** Each error is one short sentence naming the question. */
  | { readonly ok: false; readonly errors: ReadonlyArray<string> };

type Read = { readonly answer: GeneratedUiAnswer } | { readonly problem: string };

const problem = (words: string): Read => ({ problem: words });

/** What a person typed, within its limit, or `undefined`. */
const readTyped = (value: unknown): string | undefined => {
  const text = typeof value === "string" ? toWellFormedText(value).trim() : "";
  return hasVisibleText(text) && text.length <= generatedUiLimits.answerLength ? text : undefined;
};
const typedProblem = `needs text of 1 to ${generatedUiLimits.answerLength} characters.`;

const isDay = (value: unknown): value is string => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const day = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(value);
};

const isTextList = (value: unknown): value is ReadonlyArray<string> =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

const readList = (
  question: Extract<GeneratedUiQuestion, { type: "MultiChoice" | "OrderedList" }>,
  value: unknown,
): Read => {
  const labels = question.props.options.map(({ label }) => label);
  if (!isTextList(value)) {
    return problem("needs a list.");
  }
  const picked = [...new Set(value)];
  if (question.type === "OrderedList") {
    return picked.length === labels.length &&
      value.length === labels.length &&
      picked.every((label) => labels.includes(label))
      ? { answer: picked }
      : problem("must hold every option once.");
  }
  const known = picked.filter((label) => labels.includes(label));
  const [own, ...more] = picked.filter((label) => !labels.includes(label));
  if (own === undefined) {
    return known.length === 0 && !question.props.optional
      ? problem("needs an answer.")
      : { answer: known };
  }
  const typed = readTyped(own);
  if (!question.props.other || more.length > 0 || typed === undefined) {
    return problem("holds something that is not one of its options.");
  }
  return { answer: [...known, typed] };
};

const readOne = (question: GeneratedUiQuestion, value: unknown): Read => {
  const { type, props } = question;
  if (type === "OrderedList") {
    return readList(question, value);
  }
  if (value === null || value === undefined) {
    return props.optional
      ? { answer: type === "MultiChoice" ? [] : null }
      : problem("needs an answer.");
  }
  switch (type) {
    case "MultiChoice":
      return readList(question, value);
    case "Choice":
    case "Compare":
    case "Select":
      if (typeof value === "string" && props.options.some(({ label }) => label === value)) {
        return { answer: value };
      }
      break;
    case "YesNo":
      if (typeof value === "boolean") {
        return { answer: value };
      }
      break;
    case "Number": {
      const { min = -Infinity, max = Infinity } = props;
      return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max
        ? { answer: value }
        : problem("needs a number within its limits.");
    }
    case "Date":
      return isDay(value) ? { answer: value } : problem("needs a day, as YYYY-MM-DD.");
    case "TextField":
    case "LongText": {
      const text = readTyped(value);
      return text === undefined || (type === "TextField" && /[\r\n]/.test(text))
        ? problem(type === "TextField" ? "needs one line of text." : typedProblem)
        : { answer: text };
    }
  }
  // Only the kinds with options get here, with something that is not one of them.
  const own = props.other ? readTyped(value) : undefined;
  return own === undefined
    ? problem("holds something that is not one of its options.")
    : { answer: own };
};

/** Checks answers by question id against the layout they are for; an optional one may be missing. */
export const checkGeneratedUiAnswers = (
  spec: GeneratedUiSpec,
  input: unknown,
): GeneratedUiAnswersCheck => {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { ok: false, errors: ["The answers must be an object by question id."] };
  }
  const given = new Map<string, unknown>(Object.entries(input));
  const answers: Record<string, GeneratedUiAnswer> = {};
  const errors: Array<string> = [];
  for (const question of generatedUiQuestions(spec)) {
    const { id, label } = question.props;
    const read = readOne(question, given.get(id));
    given.delete(id);
    if ("problem" in read) {
      errors.push(`“${label}” ${read.problem}`);
    } else {
      answers[id] = read.answer;
    }
  }
  if (given.size > 0) {
    errors.push("There is an answer to a question that was not asked.");
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, answers };
};

const answerHints: Readonly<Record<GeneratedUiQuestion["type"], string>> = {
  Choice: "pick one",
  MultiChoice: "pick any",
  Compare: "pick one",
  Select: "pick one",
  YesNo: "yes or no",
  OrderedList: "put in order",
  TextField: "text",
  LongText: "text",
  Number: "a number",
  Date: "a day",
};

const optionLines = (
  option: GeneratedUiOption | GeneratedUiComparedOption,
): ReadonlyArray<string> => {
  const line = `- ${option.label}${option.note === undefined ? "" : `: ${option.note}`}`;
  if (!("preview" in option)) {
    return [line];
  }
  const { preview } = option;
  const shown =
    preview.kind === "text"
      ? preview.text
      : preview.kind === "code"
        ? preview.code
        : `[image${preview.alt === undefined ? "" : `: ${preview.alt}`}]`;
  return [line, ...shown.split("\n").map((each) => `  ${each}`)];
};

const questionLines = ({ type, props }: GeneratedUiQuestion): ReadonlyArray<string> => {
  const optional = "optional" in props && props.optional ? ", optional" : "";
  const options: ReadonlyArray<GeneratedUiOption | GeneratedUiComparedOption> =
    "options" in props ? props.options : [];
  return [
    `${props.label} (${answerHints[type]}${optional})`,
    ...options.flatMap(optionLines),
    ...("other" in props && props.other ? ["- Something else"] : []),
  ];
};

/** A layout as text, in reading order: for an agent, or wherever it cannot be drawn. */
export const generatedUiQuestionText = (spec: GeneratedUiSpec): string => {
  const only = generatedUiQuestions(spec);
  return Object.values(spec.elements)
    .flatMap((element): ReadonlyArray<string> => {
      switch (element.type) {
        case "Stack":
        case "Row":
        case "Divider":
          return [];
        case "Heading":
        case "Text":
          return [element.props.text];
        case "LongText":
          // A lone free-text question needs no hint about how to answer.
          return only.length === 1 ? [element.props.label] : questionLines(element);
        default:
          return questionLines(element);
      }
    })
    .join("\n");
};

/** One answer in words. */
export const generatedUiAnswerWords = (answer: GeneratedUiAnswer): string => {
  if (answer === null) {
    return "No answer";
  }
  if (typeof answer === "boolean") {
    return answer ? "Yes" : "No";
  }
  if (typeof answer === "object") {
    return answer.length === 0 ? "No answer" : answer.join(", ");
  }
  return String(answer);
};

/** Checked answers in words: the answer alone to one question, a line for each of several. */
export const generatedUiAnswersText = (
  spec: GeneratedUiSpec,
  answers: GeneratedUiAnswers,
): string => {
  const questions = generatedUiQuestions(spec);
  return questions
    .map(({ props }) => {
      const words = generatedUiAnswerWords(answers[props.id] ?? null);
      return questions.length === 1 ? words : `${props.label}: ${words}`;
    })
    .join("\n");
};
