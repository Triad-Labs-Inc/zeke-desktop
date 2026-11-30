import { describe, expect, it } from "vitest";
import {
  focusAfterPillGone,
  pickedReaction,
  reactBlockedReason,
  reactionFailuresByMessage,
  reactionFailuresOf,
  reactionPillLabel,
  reactionProblemLine,
  reactionsKeyOf,
  reactionsFromKey,
  reactionsFullReason,
  reactorsPieces,
  reactorsWords,
  quickReactionLabel,
  emojiWords,
  type ShownReaction,
} from "../src/renderer/lib/messageReactions.ts";

/* The window's rules of reactions: the words, the row keys, and what a pick does. */

const person = (name: string) => ({ userId: `u-${name.toLowerCase()}`, name });
const reaction = (
  count: number,
  reacted: boolean,
  names: ReadonlyArray<string> = [],
  emoji = "🎉",
): ShownReaction => ({ emoji, count, reacted, people: names.map(person) });

describe("Who reacted, for the tooltip", () => {
  it("names one other", () => {
    expect(reactorsWords(reaction(1, false, ["Lauren"]))).toBe("Lauren");
  });

  it("names two others", () => {
    expect(reactorsWords(reaction(2, false, ["Lauren", "Varun"]))).toBe("Lauren and Varun");
  });

  it("names the others, then you", () => {
    expect(reactorsWords(reaction(4, true, ["Lauren", "Varun", "Priya"]))).toBe(
      "Lauren, Varun, Priya and you",
    );
    expect(reactorsWords(reaction(2, true, ["Lauren"]))).toBe("Lauren and you");
  });

  it("names ten, then counts the rest", () => {
    const ten = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"];
    expect(reactorsWords(reaction(16, false, ten))).toBe(
      "A, B, C, D, E, F, G, H, I, J and 6 others",
    );
    expect(reactorsWords(reaction(17, true, ten))).toBe(
      "A, B, C, D, E, F, G, H, I, J, you and 6 others",
    );
    expect(reactorsWords(reaction(11, false, ten))).toBe(
      "A, B, C, D, E, F, G, H, I, J and 1 other",
    );
  });

  it("says You when only the person reacted", () => {
    expect(reactorsWords(reaction(1, true))).toBe("You");
  });

  it("never changes a name, not even its first letter: only You is capitalised", () => {
    expect(reactorsWords(reaction(1, false, ["dana"]))).toBe("dana");
    expect(reactorsWords(reaction(2, true, ["dana"]))).toBe("dana and you");
    expect(reactorsWords(reaction(2, false, ["élodie"]))).toBe("élodie and 1 other");
  });

  it("marks each name, so the tooltip can isolate its direction", () => {
    expect(reactorsPieces(reaction(3, true, ["دانا", "Lauren"]))).toEqual([
      { text: "دانا", name: true },
      { text: ", ", name: false },
      { text: "Lauren", name: true },
      { text: " and ", name: false },
      { text: "you", name: false },
    ]);
  });

  it("counts people it cannot name", () => {
    expect(reactorsWords(reaction(3, false))).toBe("3 people");
    expect(reactorsWords(reaction(1, false))).toBe("1 person");
    expect(reactorsWords(reaction(3, true))).toBe("You and 2 others");
  });
});

describe("A pill's name", () => {
  const names = new Map([
    ["🎉", "Party popper"],
    ["👍", "Thumbs up"],
  ]);

  it("says the emoji's name, its count, and whether the person is among them", () => {
    expect(reactionPillLabel(reaction(3, true), names)).toBe(
      "party popper, 3 reactions, including yours",
    );
    expect(reactionPillLabel(reaction(1, false), names)).toBe("party popper, 1 reaction");
  });

  it("says the emoji itself while the names are not loaded, or for one they do not know", () => {
    expect(reactionPillLabel(reaction(1, false), null)).toBe("🎉, 1 reaction");
    expect(reactionPillLabel(reaction(1, false, [], "🫨"), names)).toBe("🫨, 1 reaction");
  });

  it("names a quick reaction the same way", () => {
    expect(quickReactionLabel("👍", names)).toBe("React with thumbs up");
    expect(quickReactionLabel("👍", null)).toBe("React with 👍");
    expect(emojiWords("✅", names)).toBe("✅");
  });
});

describe("The row keys", () => {
  it("read back what they wrote, and none is null", () => {
    const reactions = [reaction(2, true, ["Lauren"]), reaction(1, false, ["Varun"], "👍")];
    expect(reactionsKeyOf([])).toBeNull();
    expect(reactionsFromKey(reactionsKeyOf(reactions))).toEqual(reactions);
    expect(reactionsFromKey(null)).toEqual([]);
  });

  it("group the failures by message", () => {
    const byMessage = reactionFailuresByMessage([
      { messageId: "m-1", emoji: "👍", on: true, problem: "offline" },
      { messageId: "m-2", emoji: "🎉", on: false, problem: "not-done" },
      { messageId: "m-1", emoji: "🎉", on: true, problem: "too-many" },
    ]);
    expect(reactionFailuresOf(byMessage.get("m-1") ?? null)).toEqual([
      { emoji: "👍", on: true, problem: "offline" },
      { emoji: "🎉", on: true, problem: "too-many" },
    ]);
    expect(byMessage.get("m-3")).toBeUndefined();
  });
});

describe("When reacting is off", () => {
  const twenty = Array.from({ length: 20 }, (_, index) =>
    reaction(1, false, ["Lauren"], String.fromCodePoint(0x1f600 + index)),
  );

  it("is the blocked reason first", () => {
    expect(reactBlockedReason([], "👍", "You are offline")).toBe("You are offline");
  });

  it("is a new emoji on a message with 20, never one it carries", () => {
    expect(reactBlockedReason(twenty, "👍", null)).toBe(reactionsFullReason);
    expect(reactBlockedReason(twenty, null, null)).toBe(reactionsFullReason);
    expect(reactBlockedReason(twenty, "😀", null)).toBeNull();
    expect(reactBlockedReason(twenty.slice(1), "👍", null)).toBeNull();
  });
});

describe("A pick in the picker", () => {
  it("adds a new emoji, in its canonical form", () => {
    expect(pickedReaction([], "❤")).toEqual({ emoji: "❤️", on: true });
  });

  it("takes the person's reaction back, or adds theirs to someone else's", () => {
    expect(pickedReaction([reaction(1, true)], "🎉")).toEqual({ emoji: "🎉", on: false });
    expect(pickedReaction([reaction(1, false)], "🎉")).toEqual({ emoji: "🎉", on: true });
  });

  it("does nothing for what is no reaction, and says full for a new emoji on a full message", () => {
    expect(pickedReaction([], "ab")).toBeNull();
    const twenty = Array.from({ length: 20 }, (_, index) =>
      reaction(1, false, [], String.fromCodePoint(0x1f600 + index)),
    );
    expect(pickedReaction(twenty, "👍")).toBe("full");
    expect(pickedReaction(twenty, "😀")).toEqual({ emoji: "😀", on: true });
  });
});

describe("The line under a press that did not take", () => {
  it("says what did not happen and why", () => {
    expect(reactionProblemLine({ on: true, problem: "too-many" })).toBe(
      "Reaction not added. A message holds up to 20 different emoji.",
    );
    expect(reactionProblemLine({ on: false, problem: "offline" })).toBe(
      "Reaction not removed. You are offline.",
    );
    expect(reactionProblemLine({ on: true, problem: "too-fast" })).toBe(
      "Reaction not added. You are reacting too fast. Try again in a moment.",
    );
  });
});

describe("focusAfterPillGone", () => {
  it("names the next pill still there, else the previous, else Add reaction", () => {
    expect(focusAfterPillGone(["a", "b", "c"], ["a", "b", "c"], "b")).toBeNull();
    expect(focusAfterPillGone(["a", "b", "c"], ["a", "c"], "b")).toBe(1);
    // The next went too (someone else's): the one after it.
    expect(focusAfterPillGone(["a", "b", "c", "d"], ["a", "d"], "b")).toBe(1);
    expect(focusAfterPillGone(["a", "b", "c"], ["a", "b"], "c")).toBe(1);
    // Nothing left: Add reaction, after the pills.
    expect(focusAfterPillGone(["a"], [], "a")).toBe(0);
    // A pill that came meanwhile does not count as a neighbour.
    expect(focusAfterPillGone(["a"], ["z"], "a")).toBe(1);
  });
});
