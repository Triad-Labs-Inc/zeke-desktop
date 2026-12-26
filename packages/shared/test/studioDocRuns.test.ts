import { describe, expect, it } from "vitest";
import {
  studioDocBlockNoun,
  studioDocRemovedWords,
  type StudioDocRunSummary,
  studioDocRunWords,
  type StudioDocUndoSummary,
  studioDocUndoWords,
} from "../src/studioDocRuns.ts";

const nothing: StudioDocRunSummary = {
  added: 0,
  changed: 0,
  moved: 0,
  removed: 0,
  noun: "paragraph",
  renamed: false,
};
const noUndo: StudioDocUndoSummary = {
  restored: 0,
  removed: 0,
  edited: 0,
  byOthers: 0,
  unknown: 0,
  tied: 0,
  onlyCopy: 0,
  stillThere: 0,
  noun: "paragraph",
  title: null,
};

describe("what a run changed in a doc, in words", () => {
  it.each([
    [{ changed: 2, removed: 1 }, "changed 2 paragraphs and removed 1"],
    [{ changed: 1 }, "changed 1 paragraph"],
    [{ removed: 1, noun: "code block" }, "removed 1 code block"],
    [
      { added: 1200, changed: 1, moved: 3, removed: 2, noun: "block" },
      "added 1,200 blocks, changed 1, moved 3 and removed 2",
    ],
    [{ added: 1, noun: "list", renamed: true }, "added 1 list and renamed the doc"],
    [{ renamed: true }, "renamed the doc"],
    [{}, ""],
  ] as const)("%o", (change, words) => {
    expect(studioDocRunWords({ ...nothing, ...change })).toBe(words);
  });

  it("names a restored version, and gives no numbers it does not have", () => {
    expect(studioDocRunWords(nothing, "restored")).toBe("restored an earlier version");
    expect(studioDocRunWords({ ...nothing, changed: 2 }, "restored")).toBe(
      "restored an earlier version and changed 2 paragraphs",
    );
    expect(studioDocRunWords(nothing, "too-much")).toBe("changed much of this doc");
  });

  it("calls blocks by one name only while they are all that", () => {
    expect(studioDocBlockNoun(["bulletList", "taskList"])).toBe("list");
    expect(studioDocBlockNoun(["paragraph", "heading"])).toBe("block");
    expect(studioDocBlockNoun(["somethingNewer"])).toBe("block");
    expect(studioDocBlockNoun([])).toBe("block");
    expect(studioDocRemovedWords(["paragraph"])).toBe("1 paragraph removed");
    expect(studioDocRemovedWords(["table", "paragraph"])).toBe("2 blocks removed");
  });
});

describe("what Undo did, in words", () => {
  it.each([
    [
      { restored: 2, edited: 1 },
      "Put back 2 paragraphs. You edited 1 since, so it stays as you left it.",
    ],
    [{ restored: 1 }, "Put back 1 paragraph."],
    [{ edited: 2 }, "You edited 2 paragraphs since, so they stay as you left them."],
    [
      { restored: 1, byOthers: 1 },
      "Put back 1 paragraph. Another agent changed 1 since, so it stays.",
    ],
    [{ restored: 1, unknown: 2 }, "Put back 1 paragraph. 2 changed since, so they stay."],
    [{ unknown: 1 }, "1 paragraph changed since, so it stays."],
    [
      { restored: 1, edited: 1, onlyCopy: 2 },
      "Put back 1 paragraph. You edited 1 since, so it stays as you left it. 2 more stay, because they hold something that is nowhere else now.",
    ],
    [{ restored: 3, title: "restored", noun: "block" }, "Put back 3 blocks and the doc’s name."],
    [{ onlyCopy: 1 }, "1 paragraph stays, because it holds something that is nowhere else now."],
    [
      { edited: 1, tied: 1 },
      "You edited 1 paragraph since, so it stays as you left it. 1 more stays, because it belongs with one that stays.",
    ],
    [
      { edited: 1, stillThere: 1 },
      "You edited 1 paragraph since, so it stays as you left it. 1 more is not put back, because its earlier words are still in the doc.",
    ],
    [
      { restored: 1, edited: 1, stillThere: 2 },
      "Put back 1 paragraph. You edited 1 since, so it stays as you left it. 2 more are not put back, because their earlier words are still in the doc.",
    ],
    [
      { stillThere: 1 },
      "1 paragraph is not put back, because its earlier words are still in the doc.",
    ],
    [{ removed: 1 }, "Removed 1 added paragraph."],
    [
      { removed: 2, edited: 1, noun: "list" },
      "Removed 2 added lists. You edited 1 since, so it stays as you left it.",
    ],
    [
      { restored: 2, removed: 1, edited: 1 },
      "Put back 2 paragraphs and removed 1 that was added. You edited 1 since, so it stays as you left it.",
    ],
    [
      { restored: 1, removed: 2, title: "restored" },
      "Put back 1 paragraph and the doc’s name, and removed 2 that were added.",
    ],
    [
      { removed: 2, title: "restored" },
      "Put back the doc’s name and removed 2 paragraphs that were added.",
    ],
    [{ title: "kept" }, "The doc’s name changed since, so it stays."],
    [{}, "Nothing was left to put back."],
  ] as const)("%o", (done, words) => {
    expect(studioDocUndoWords({ ...noUndo, ...done })).toBe(words);
  });
});
