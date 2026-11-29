import { afterEach, describe, expect, it, vi } from "vitest";
import { pickedStillIn, toSentText } from "../src/renderer/lib/mentions.ts";
import { applyFormat } from "../src/renderer/lib/textFormatting.ts";
import { countedMentions, formattingSpans } from "@zeke/shared/messageMarkdown";

/**
 * How often the formatting row and the mention rules read the draft: the
 * parser, watched. Each must read it a bounded number of times, however
 * many lines are formatted or people picked, since they run at a press or
 * at each key.
 */
vi.mock("@zeke/shared/messageMarkdown", async (importOriginal) => {
  const original = await importOriginal<typeof import("@zeke/shared/messageMarkdown")>();
  return {
    ...original,
    formattingSpans: vi.fn<typeof original.formattingSpans>(original.formattingSpans),
    countedMentions: vi.fn<typeof original.countedMentions>(original.countedMentions),
  };
});

const reads = () =>
  vi.mocked(formattingSpans).mock.calls.length + vi.mocked(countedMentions).mock.calls.length;

afterEach(() => {
  vi.mocked(formattingSpans).mockClear();
  vi.mocked(countedMentions).mockClear();
});

describe("reading the draft", () => {
  it("formats 1,000 lines with a couple of readings, not one per line", () => {
    const text = Array.from({ length: 1_000 }, (_, index) => `line ${index}`).join("\n");
    const on = applyFormat({ text, selectionStart: 0, selectionEnd: text.length }, "italic");
    expect(reads()).toBeLessThanOrEqual(3);
    vi.mocked(formattingSpans).mockClear();
    applyFormat(on, "italic");
    expect(reads()).toBeLessThanOrEqual(3);
  });

  it("checks 30 picked people in a long draft with one reading of each kind", () => {
    const people = Array.from({ length: 30 }, (_, index) => ({
      userId: `u-${index}`,
      name: `Person ${index}`,
    }));
    const draft = `${people.map((person) => `_@${person.name}_ says hi`).join(" ")} ${"words ".repeat(1_000)}`;
    expect(pickedStillIn(draft, people)).toEqual(people);
    expect(vi.mocked(formattingSpans).mock.calls.length).toBeLessThanOrEqual(1);
    expect(vi.mocked(countedMentions).mock.calls.length).toBeLessThanOrEqual(1);
    expect(toSentText(draft, people, false)).toContain("<@u-29>");
  });
});
