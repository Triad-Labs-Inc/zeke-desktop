import {
  type GeneratedUiAnswer,
  generatedUiLimits,
  type GeneratedUiQuestion,
} from "@zeke/shared/generatedUi";

/**
 * What a person has put into one question so far. `picked` holds the
 * places of the chosen options ("0", "1", …), `yes`/`no`, or
 * {@link otherPick}, and an ordered list's places in their current order;
 * `text` holds what was typed.
 */
export interface QuestionDraft {
  readonly picked: ReadonlyArray<string>;
  readonly text: string;
}

/** "Something else…", among a question's picks. */
export const otherPick = "other";
/** A date only half typed, which the browser reports as no date at all. */
export const unfinishedDatePick = "unfinished";

const nothing: QuestionDraft = { picked: [], text: "" };

export const firstDraft = (question: GeneratedUiQuestion): QuestionDraft =>
  question.type === "OrderedList"
    ? { picked: question.props.options.map((_, index) => String(index)), text: "" }
    : nothing;

/** What a person has filled in and not sent, by question id. */
export type QuestionDrafts = Readonly<Record<string, QuestionDraft>>;

const partOf = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null && Object.hasOwn(value, key)
    ? Reflect.get(value, key)
    : undefined;

/** The text kept under a question's id, whatever else was kept in its place. */
export const keptText = (kept: unknown, questionId: string): string => {
  const text = partOf(partOf(kept, questionId), "text");
  return typeof text === "string" ? text.slice(0, generatedUiLimits.answerLength) : "";
};

const keptPicks = (kept: unknown, questionId: string): ReadonlyArray<string> => {
  const picked = partOf(partOf(kept, questionId), "picked");
  return Array.isArray(picked)
    ? [...new Set(picked.filter((pick): pick is string => typeof pick === "string"))]
    : [];
};

/** A question as it was left, from drafts that were stored: a pick it doesn't offer is dropped. */
export const keptDraft = (question: GeneratedUiQuestion, kept: unknown): QuestionDraft => {
  const { type, props } = question;
  const picked = keptPicks(kept, props.id);
  const text = keptText(kept, props.id);
  switch (type) {
    case "TextField":
    case "LongText":
    case "Number":
      return { picked: [], text };
    case "Date":
      return { picked: [], text: /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : "" };
    default: {
      const first = firstDraft(question);
      const places = "options" in props ? props.options.map((_, index) => String(index)) : [];
      if (type === "OrderedList") {
        const isWhole =
          picked.length === places.length && picked.every((pick) => places.includes(pick));
        return isWhole ? { picked, text: "" } : first;
      }
      const offered = new Set([
        ...(type === "YesNo" ? ["yes", "no"] : places),
        ...(props.other ? [otherPick] : []),
      ]);
      const known = picked.filter((pick) => offered.has(pick));
      return { picked: type === "MultiChoice" ? known : known.slice(0, 1), text };
    }
  }
};

export type AnswerReading =
  | { readonly ok: true; readonly answer: GeneratedUiAnswer }
  | { readonly ok: false; readonly problem: string };

const answered = (answer: GeneratedUiAnswer): AnswerReading => ({ ok: true, answer });
const problem = (words: string): AnswerReading => ({ ok: false, problem: words });

const numberPattern = /^[-+]?(\d+(\.\d+)?|\.\d+)$/;

/** What a number field holds, or undefined while it holds no plain number. */
export const typedNumber = (text: string): number | undefined => {
  const value = numberPattern.test(text.trim()) ? Number(text) : undefined;
  return value !== undefined && Number.isFinite(value) ? value : undefined;
};

interface NumberLimits {
  readonly min?: number;
  readonly max?: number;
}

/**
 * The typed number one up or down, worked out on its digits: as a
 * JavaScript number, a long one would change in places nobody touched. A
 * step past a limit stops at it, and text that is no number stays.
 */
export const stepNumber = (text: string, step: 1 | -1, { min, max }: NumberLimits): string => {
  const typed = text.trim() === "" ? "0" : text.trim();
  if (!numberPattern.test(typed)) {
    return text;
  }
  const [whole = "", part = ""] = typed.replace(/^[-+]/, "").split(".");
  const size = BigInt(whole + part) * (typed.startsWith("-") ? -1n : 1n);
  const next = size + BigInt(step) * 10n ** BigInt(part.length);
  const digits = String(next < 0n ? -next : next).padStart(part.length + 1, "0");
  const point = digits.length - part.length;
  const stepped = `${next < 0n ? "-" : ""}${digits.slice(0, point)}${part === "" ? "" : `.${digits.slice(point)}`}`;
  const limit =
    min !== undefined && Number(stepped) < min
      ? min
      : max !== undefined && Number(stepped) > max
        ? max
        : undefined;
  if (limit === undefined) {
    return stepped;
  }
  // A limit such as 1e21 has no plain digits to write.
  return numberPattern.test(String(limit)) ? String(limit) : text;
};

/** JavaScript keeps this many digits of any number; past it, some change. */
const keptDigits = 15;

/** A number's digits as JavaScript would write them, without its sign. */
const plainDigits = (digits: string) =>
  digits
    .replace(/^[-+]/, "")
    .replace(/(\.\d*?)0+$/, "$1")
    .replace(/\.$/, "")
    .replace(/^0+(?=\d)/, "")
    .replace(/^\./, "0.");

/** Whether the number the agent gets is the one that was typed. */
const isKept = (text: string, value: number) => {
  const typed = plainDigits(text);
  const significant = typed.replace(".", "").replace(/^0+/, "");
  return significant.length <= keptDigits || typed === plainDigits(String(value));
};

const readNumber = (text: string, { min, max }: NumberLimits): AnswerReading => {
  const value = typedNumber(text);
  if (value === undefined) {
    return problem("Type a number, such as 500.");
  }
  if (!isKept(text, value)) {
    return problem(`Use a number of up to ${keptDigits} digits.`);
  }
  if ((min !== undefined && value < min) || (max !== undefined && value > max)) {
    return problem(
      min === undefined
        ? `Use ${max} or less.`
        : max === undefined
          ? `Use ${min} or more.`
          : `Use a number from ${min} to ${max}.`,
    );
  }
  return answered(value);
};

const emptyWords = {
  TextField: "Type an answer.",
  LongText: "Type an answer.",
  Number: "Type a number.",
  Date: "Pick a date.",
} as const;

/** One question's answer as it goes back to the agent, or what is still wrong with it. */
export const readAnswer = (
  { type, props }: GeneratedUiQuestion,
  { picked, text }: QuestionDraft,
): AnswerReading => {
  const typed = text.trim();
  if (picked.includes(otherPick) && typed === "") {
    return problem("Type your own answer.");
  }
  if (type === "OrderedList") {
    return answered(picked.flatMap((place) => props.options[Number(place)]?.label ?? []));
  }
  if (type === "MultiChoice") {
    const labels = props.options.flatMap(({ label }, index) =>
      picked.includes(String(index)) ? [label] : [],
    );
    const all = picked.includes(otherPick) ? [...labels, typed] : labels;
    return all.length === 0 && !props.optional ? problem("Pick at least one.") : answered(all);
  }
  if (type === "Choice" || type === "Compare" || type === "Select" || type === "YesNo") {
    const [pick] = picked;
    if (pick === undefined) {
      return props.optional ? answered(null) : problem("Pick one.");
    }
    if (pick === otherPick) {
      return answered(typed);
    }
    return answered(
      type === "YesNo" ? pick === "yes" : (props.options[Number(pick)]?.label ?? null),
    );
  }
  if (type === "Date" && picked.includes(unfinishedDatePick)) {
    return problem("Finish the date, or clear it.");
  }
  if (typed === "") {
    return props.optional ? answered(null) : problem(emptyWords[type]);
  }
  return type === "Number" ? readNumber(typed, props) : answered(typed);
};

/** An ordered list's places after the one at `from` moves to `to`. */
export const movePlace = (
  places: ReadonlyArray<string>,
  from: number,
  to: number,
): ReadonlyArray<string> => {
  const moved = places[from];
  if (moved === undefined || to < 0 || to >= places.length) {
    return places;
  }
  const rest = places.filter((_, index) => index !== from);
  return [...rest.slice(0, to), moved, ...rest.slice(to)];
};
