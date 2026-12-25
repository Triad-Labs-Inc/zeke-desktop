import { describe, expect, it } from "vitest";
import { checkGeneratedUi, type GeneratedUiSpec } from "../src/generatedUi.ts";
import {
  checkGeneratedUiAnswers,
  generatedUiAnswersText,
  generatedUiQuestionText,
} from "../src/generatedUiAnswers.ts";
import {
  readStudioAnswer,
  savedStudioQuestion,
  studioQuestionPayload,
  studioQuestionStatus,
} from "../src/studioQuestions.ts";
import type { StudioThreadMessage } from "../src/DesktopStudio.ts";

const specOf = (input: unknown): GeneratedUiSpec => {
  const check = checkGeneratedUi(input);
  if (!check.ok) throw new Error(check.errors.join(" "));
  return check.spec;
};

const props = {
  one: ["Choice", { label: "One", options: ["A", "B"] }],
  strict: ["Select", { label: "Strict", options: ["A", "B"], other: false }],
  many: ["MultiChoice", { label: "Many", options: ["A", "B", "C"] }],
  sure: ["YesNo", { label: "Sure?" }],
  order: ["OrderedList", { label: "Order", options: ["A", "B"] }],
  line: ["TextField", { label: "Line" }],
  long: ["LongText", { label: "Long" }],
  goal: ["Number", { label: "Goal", min: 1, max: 9 }],
  day: ["Date", { label: "Day" }],
  maybe: ["TextField", { label: "Maybe", optional: true }],
  few: ["MultiChoice", { label: "Few", options: ["A", "B"], optional: true }],
} as const;
type Id = keyof typeof props;

const layoutOf = (ids: ReadonlyArray<Id>): GeneratedUiSpec =>
  specOf({
    root: "card",
    elements: {
      card: { type: "Stack", children: ids },
      ...Object.fromEntries(
        ids.map((id) => [id, { type: props[id][0], props: { id, ...props[id][1] } }]),
      ),
    },
  });
const isTaken = (id: Id, value: unknown) =>
  checkGeneratedUiAnswers(layoutOf([id]), { [id]: value }).ok;

describe("answers to a laid-out question", () => {
  it("fit it, whatever its kinds", () => {
    const spec = layoutOf(["one", "many", "sure", "order", "line", "goal", "day", "maybe", "few"]);
    const answers = {
      one: "B",
      many: ["A", "my own"],
      sure: false,
      order: ["B", "A"],
      line: "Hi",
      goal: 9,
      day: "2024-02-29",
    };
    expect(checkGeneratedUiAnswers(spec, answers)).toEqual({
      ok: true,
      answers: { ...answers, maybe: null, few: [] },
    });
  });

  it.each<readonly [Id, ReadonlyArray<unknown>, ReadonlyArray<unknown>]>([
    ["one", ["A", " typed "], ["", "\u200b", null, 1, ["A"], undefined, "x".repeat(10_001)]],
    ["strict", ["A"], ["C", "a", "A "]],
    ["many", [["A"], ["C", "own"]], [[], "A", ["own", "more"], [1], null]],
    ["sure", [true], ["true", null, "maybe"]],
    ["order", [["B", "A"]], [["A"], ["A", "A"], ["A", "B", "C"], "A", null]],
    ["line", ["x"], ["x\ny", "", " "]],
    ["long", ["x\ny"], ["", 3]],
    ["goal", [1, 9, 2.5], [0, 10, "5", Number.NaN, null]],
    ["day", ["2025-12-31"], ["2025-02-30", "2025-1-1", "tomorrow", 20251231]],
    ["maybe", [null, undefined, "x"], [false]],
    ["few", [[], null], [["A", "x", "y"]]],
  ])("takes and refuses the right values for %s", (id, right, wrong) => {
    expect(right.filter((value) => !isTaken(id, value))).toEqual([]);
    expect(wrong.filter((value) => isTaken(id, value))).toEqual([]);
  });

  it("are refused with the question's own words, also for ids nobody asked about", () => {
    const check = checkGeneratedUiAnswers(layoutOf(["goal", "one"]), { goal: 99, constructor: 1 });
    expect(check.ok ? [] : check.errors).toEqual([
      "“Goal” needs a number within its limits.",
      "“One” needs an answer.",
      "There is an answer to a question that was not asked.",
    ]);
    for (const input of [null, "A", ["A"], undefined]) {
      expect(checkGeneratedUiAnswers(layoutOf(["one"]), input).ok).toBe(false);
    }
  });

  it("read as words, alone for one question and by its label for several", () => {
    const spec = layoutOf(["many", "sure", "maybe"]);
    expect(generatedUiAnswersText(spec, { many: ["A", "B"], sure: true, maybe: null })).toBe(
      "Many: A, B\nSure?: Yes\nMaybe: No answer",
    );
    const one = specOf({ question: "Who?", options: ["A", "B"] });
    expect(generatedUiAnswersText(one, { answer: "A" })).toBe("A");
  });
});

describe("a question as text", () => {
  it("has every word a person would see, and how to answer", () => {
    expect(
      generatedUiQuestionText(
        specOf({ question: "Who?", options: [{ label: "A", note: "small" }, "B"] }),
      ),
    ).toBe("Who? (pick one)\n- A: small\n- B\n- Something else");
    expect(generatedUiQuestionText(specOf({ question: "Why?" }))).toBe("Why?");
    const compared = specOf({
      root: "card",
      elements: {
        card: { type: "Stack", children: ["title", "look", "when"] },
        title: { type: "Heading", props: { text: "Launch" } },
        look: {
          type: "Compare",
          props: {
            id: "look",
            label: "Look",
            options: [
              { label: "Calm", preview: { kind: "text", text: "one\ntwo" } },
              {
                label: "Loud",
                preview: { kind: "image", fileId: "f1", versionNumber: 2, alt: "red" },
              },
            ],
          },
        },
        when: { type: "Date", props: { id: "when", label: "When", optional: true } },
      },
    });
    expect(generatedUiQuestionText(compared)).toBe(
      "Launch\nLook (pick one)\n- Calm\n  one\n  two\n- Loud\n  [image: red]\nWhen (a day, optional)",
    );
  });
});

const message = (fields: Partial<StudioThreadMessage>): StudioThreadMessage => ({
  id: "m",
  fromChatId: "chat",
  fromLabel: "Thread",
  fromRunId: "run",
  toChatId: null,
  kind: "question",
  body: "Who?",
  payload: null,
  inReplyTo: null,
  state: "pending",
  createdAt: "2026-01-01T00:00:00.000Z",
  deliveredRunId: null,
  deliveredAt: null,
  ...fields,
});

describe("a thread's question", () => {
  it("keeps its layout, and says how it stands", () => {
    const spec = specOf({ question: "Who?" });
    const question = message({ payload: studioQuestionPayload(spec) });
    expect(savedStudioQuestion(question)).toEqual({ version: 1, spec });
    expect(savedStudioQuestion(message({ payload: "odd" }))).toBeUndefined();

    const answer = (payload: unknown) => message({ kind: "answer", payload });
    const statusOf = (fields: Partial<StudioThreadMessage>, payload?: unknown) =>
      studioQuestionStatus({
        question: message(fields),
        answer: payload === undefined ? null : answer(payload),
      });
    expect(statusOf({})).toBe("with_person");
    expect(statusOf({ toChatId: "parent" })).toBe("with_parent");
    expect(statusOf({ state: "cancelled" })).toBe("closed");
    expect(statusOf({ state: "delivered" }, { outcome: "words" })).toBe("answered");
    expect(statusOf({ state: "delivered" }, { outcome: "skipped" })).toBe("skipped");
    expect(readStudioAnswer(answer({ outcome: "answered", answers: { a: 1 } }))).toEqual({
      outcome: "answered",
      answers: { a: 1 },
    });
    expect(readStudioAnswer(answer({ outcome: "answered" }))).toEqual({ outcome: "words" });
  });
});
