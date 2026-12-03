import { assert, describe, it } from "@effect/vitest";
import {
  arrowOverChip,
  caretOutOfChip,
  chipToSelect,
  copiedMentions,
  pastedMentions,
  selectedChipOf,
} from "../src/renderer/lib/mentionChips.ts";
import { draftMentionsOf, picksAfterChange, pickedStillIn } from "../src/renderer/lib/mentions.ts";

/**
 * The message box's mention chips as pure functions: where they are in a
 * draft, how the arrows, Backspace and Delete treat one, and how a copy
 * carries one to a paste.
 */

const maya = { userId: "u-maya", name: "Maya Chen" };
const theo = { userId: "u-theo", name: "Theo Brandt" };
const sam1 = { userId: "u-sam1", name: "Sam" };
const sam2 = { userId: "u-sam2", name: "Sam" };

const caret = (at: number) => ({ start: at, end: at, direction: "none" as const });

describe("draftMentionsOf", () => {
  it("puts a chip exactly where a picked name is sent as a mention", () => {
    const text = "Can you check, @Maya Chen and @Theo Brandt?";
    const { sentText, chips } = draftMentionsOf(text, [maya, theo], true);
    assert.strictEqual(sentText, "Can you check, <@u-maya> and <@u-theo>?");
    assert.deepStrictEqual(chips, [
      { start: 15, end: 25, userId: "u-maya" },
      { start: 30, end: 42, userId: "u-theo" },
    ]);
  });

  it("draws no chip for a name sent as words: in code, after a backslash, joined to a word, or not picked", () => {
    for (const text of ["`@Maya Chen`", "\\@Maya Chen", "x@Maya Chen", "@Maya Chenx"]) {
      assert.deepStrictEqual(draftMentionsOf(text, [maya], true).chips, [], text);
    }
    assert.deepStrictEqual(draftMentionsOf("@Maya Chen", [], true).chips, []);
    // @channel and @here are words in the box, never chips.
    assert.deepStrictEqual(draftMentionsOf("@channel @here", [], true).chips, []);
  });

  it("tells two people of one name apart by order", () => {
    const { chips } = draftMentionsOf("@Sam and @Sam", [sam1, sam2], false);
    assert.deepStrictEqual(
      chips.map((chip) => chip.userId),
      ["u-sam1", "u-sam2"],
    );
  });

  it("keeps the picks when text is typed or deleted around a chip", () => {
    const before = "Hi @Sam and @Sam";
    const after = "Hi there, @Sam and @Sam";
    const picks = pickedStillIn(after, picksAfterChange(before, after, [sam1, sam2], 10));
    assert.deepStrictEqual(
      draftMentionsOf(after, picks, false).chips.map((chip) => [chip.start, chip.userId]),
      [
        [10, "u-sam1"],
        [19, "u-sam2"],
      ],
    );
    // Deleting the first chip whole leaves the second its own person.
    const deleted = "Hi  and @Sam";
    const left = pickedStillIn(deleted, picksAfterChange(before, deleted, [sam1, sam2], 3));
    assert.deepStrictEqual(
      draftMentionsOf(deleted, left, false).chips.map((chip) => chip.userId),
      ["u-sam2"],
    );
  });
});

describe("A letter typed against a chip", () => {
  it("keeps the pick while the letter touches the name, so a space makes the chip again", () => {
    // "So " typed letter by letter before a chip.
    let picks = pickedStillIn("S@Maya Chen", [maya]);
    assert.deepStrictEqual(picks, [maya]);
    assert.deepStrictEqual(draftMentionsOf("S@Maya Chen", picks, false), {
      sentText: "S@Maya Chen",
      chips: [],
    });
    picks = pickedStillIn("So @Maya Chen", picks);
    assert.deepStrictEqual(draftMentionsOf("So @Maya Chen", picks, false).chips, [
      { start: 3, end: 13, userId: "u-maya" },
    ]);
    // A name no longer written at all is forgotten.
    assert.deepStrictEqual(pickedStillIn("So @Maya", picks), []);
  });
});

describe("The caret and a chip", () => {
  const chips = draftMentionsOf("Hi @Maya Chen ok", [maya], false).chips;
  const chip = chips[0]!;

  it("steps over a chip with the arrows", () => {
    assert.deepStrictEqual(arrowOverChip(chips, caret(3), "right", false), caret(13));
    assert.deepStrictEqual(arrowOverChip(chips, caret(13), "left", false), caret(3));
    // Away from a chip, or a selection, the text area has the key.
    assert.isUndefined(arrowOverChip(chips, caret(2), "right", false));
    assert.isUndefined(arrowOverChip(chips, caret(13), "right", false));
    assert.isUndefined(
      arrowOverChip(chips, { start: 0, end: 3, direction: "forward" }, "right", false),
    );
  });

  it("extends a selection over a whole chip with Shift", () => {
    assert.deepStrictEqual(arrowOverChip(chips, caret(3), "right", true), {
      start: 3,
      end: 13,
      direction: "forward",
    });
    assert.deepStrictEqual(arrowOverChip(chips, caret(13), "left", true), {
      start: 3,
      end: 13,
      direction: "backward",
    });
    // A selection made backward from after the chip shrinks back over it.
    assert.deepStrictEqual(
      arrowOverChip(chips, { start: 3, end: 15, direction: "backward" }, "right", true),
      { start: 13, end: 15, direction: "backward" },
    );
  });

  it("selects a chip on the first Backspace after it, or Delete before it", () => {
    assert.strictEqual(chipToSelect(chips, caret(13), "Backspace"), chip);
    assert.strictEqual(chipToSelect(chips, caret(3), "Delete"), chip);
    assert.isUndefined(chipToSelect(chips, caret(14), "Backspace"));
    assert.isUndefined(chipToSelect(chips, caret(3), "Backspace"));
    // Selected, the second press is the text area's: it deletes it whole.
    assert.isUndefined(chipToSelect(chips, { start: 3, end: 13, direction: "none" }, "Backspace"));
    assert.strictEqual(selectedChipOf(chips, { start: 3, end: 13 }), chip);
    assert.isUndefined(selectedChipOf(chips, { start: 3, end: 12 }));
  });

  it("puts a caret that lands inside a chip at its nearer edge", () => {
    assert.strictEqual(caretOutOfChip(chips, 5), 3);
    assert.strictEqual(caretOutOfChip(chips, 11), 13);
    assert.strictEqual(caretOutOfChip(chips, 8), 13);
    assert.isUndefined(caretOutOfChip(chips, 3));
    assert.isUndefined(caretOutOfChip(chips, 13));
  });
});

/** What a crafted clipboard could hold for `text`, with one chip. */
const crafted = (userId: string, start = 0, end = 4, text = "@Ann") =>
  JSON.stringify({ text, chips: [{ start, end, userId }] });

const ann = { userId: "u-ann", name: "Ann" };

describe("Copying and pasting a chip", () => {
  const text = "Hi @Maya Chen and @Theo Brandt ok";
  const chips = draftMentionsOf(text, [maya, theo], false).chips;
  const candidates = [maya, theo, ann];

  it("carries the chips held whole by the selection, by place in the copied text", () => {
    const data = copiedMentions(text, 0, 20, chips) ?? "";
    const pasted = pastedMentions(data, text.slice(0, 20), candidates);
    assert.deepStrictEqual(pasted, [{ start: 3, person: maya }]);
    assert.isUndefined(copiedMentions(text, 0, 8, chips));
    assert.deepStrictEqual(
      pastedMentions(copiedMentions(text, 3, 30, chips) ?? "", text.slice(3, 30), candidates),
      [
        { start: 0, person: maya },
        { start: 15, person: theo },
      ],
    );
  });

  it("refuses what does not read, another text, or an id that is not a token's", () => {
    const data = copiedMentions(text, 0, 20, chips) ?? "";
    assert.deepStrictEqual(pastedMentions(data, "other text", candidates), []);
    assert.deepStrictEqual(pastedMentions("not json", "Hi", candidates), []);
    assert.deepStrictEqual(pastedMentions(crafted("x> <!channel"), "@Ann", candidates), []);
    assert.deepStrictEqual(pastedMentions(crafted("u-ann", 1, 4), "@Ann", candidates), []);
    assert.deepStrictEqual(pastedMentions(crafted("u-ann", 0, 9), "@Ann", candidates), []);
    assert.deepStrictEqual(pastedMentions(crafted("u-ann"), "@Ann", candidates), [
      { start: 0, person: ann },
    ]);
  });

  it("keeps only chips of people the box may mention, under the name the picker writes", () => {
    // Someone the box does not offer: plain words.
    assert.deepStrictEqual(pastedMentions(crafted("u-ann"), "@Ann", [maya]), []);
    // A known id under another name: plain words, never a rename.
    assert.deepStrictEqual(
      pastedMentions(crafted("u-ann", 0, 6, "@Grace"), "@Grace", candidates),
      [],
    );
    // A name as the picker writes it (escaped), never as typed raw.
    const odd = { userId: "u-odd", name: "<Odd>" };
    assert.deepStrictEqual(pastedMentions(crafted("u-odd", 0, 6, "@<Odd>"), "@<Odd>", [odd]), []);
    assert.deepStrictEqual(pastedMentions(crafted("u-odd", 0, 7, "@\\<Odd>"), "@\\<Odd>", [odd]), [
      { start: 0, person: { userId: "u-odd", name: "\\<Odd>" } },
    ]);
  });

  it("keeps at most fifty pasted chips", () => {
    const people = Array.from({ length: 60 }, (_, index) => ({
      userId: `u-${index}`,
      name: `P${index}`,
    }));
    const plain = people.map((person) => `@${person.name}`).join(" ");
    let at = 0;
    const many = people.map((person) => {
      const chip = { start: at, end: at + person.name.length + 1, userId: person.userId };
      at = chip.end + 1;
      return chip;
    });
    const data = JSON.stringify({ text: plain, chips: many });
    assert.strictEqual(pastedMentions(data, plain, people).length, 50);
  });
});
