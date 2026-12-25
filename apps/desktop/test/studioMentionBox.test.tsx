import type { StudioChat } from "@zeke/shared";
import { studioMentionsIn, studioMentionText } from "@zeke/shared/studioMentions";
import { topLevelStudioChatPlace } from "@zeke/shared/studioState";
import { afterEach, describe, expect, it } from "vitest";
import type { NamedPerson } from "../src/renderer/lib/mentions.ts";
import {
  studioBoxChips,
  studioBoxOf,
  studioDraftOf,
  studioPicksAfterChange,
  withStudioPickAt,
} from "../src/renderer/lib/studioMentionBox.ts";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import { makeBaseTarget } from "./studioRunnerTestHelpers.ts";

/** A draft with links to threads, opened in Studio's message box, edited and saved. */

const idOf = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const linkTo = (index: number) => `zeke-desktop://studio/threads/${idOf(index)}`;
const mention = (index: number, title: string) =>
  studioMentionText({ kind: "thread", id: idOf(index) }, title)!;

const reopened = (draft: string) => {
  const box = studioBoxOf(draft);
  return {
    ...box,
    chips: studioBoxChips(box.text, box.picked),
    saved: studioDraftOf(box.text, box.picked),
    /** What is saved once `typed` is put in at `at`, as the message box does it. */
    typing: (typed: string, at: number) => {
      const next = box.text.slice(0, at) + typed + box.text.slice(at);
      const picks = studioPicksAfterChange(box.text, next, box.picked, at + typed.length);
      return studioDraftOf(next, picks);
    },
  };
};

afterEach(() => studioStore.getState().actions.resetForTests());

describe("a draft with links, opened again", () => {
  const plan = mention(1, "Plan");

  it.each([
    ["in inline code", `Use \`${plan}\` here`, 0],
    ["in a code block", `\`\`\`\n${plan}\n\`\`\`\nthen ${plan}`, 1],
    ["after a letter", `foo${plan} bar`, 0],
    ["before a letter", `${plan}s and ${plan}'s`, 1],
    ["after a letter, beside one of its name", `foo${plan} and ${mention(2, "Plan")}`, 1],
    ["in a row", `${plan}${mention(2, "Site")} ${mention(3, "Shop")}`, 2],
    ["beside a longer title", `${plan} B and ${mention(2, "Plan B")}`, 1],
    ["beside its words in code", `\`@Plan\` is ${plan}`, 1],
    ["beside its words, typed", `@Plan is ${plan}`, 1],
    ["between its words, typed", `${plan} is @Plan, not ${mention(2, "Site")}`, 2],
    ["as an agent writes it", `[Plan](${linkTo(1)}) and ${plan}`, 1],
    ["with brackets in its title", `[@Fix [WIP] now](${linkTo(1)}) and ${plan}`, 1],
    ["of the development app", `[@Plan](${linkTo(1).replace(":", "-dev:")})`, 0],
    ["with Windows line breaks", `One\r\n${plan}\r\n`, 0],
  ])("keeps a link %s", (_, draft, chips) => {
    const box = reopened(draft);
    expect(box.chips).toHaveLength(chips);
    expect(box.saved).toBe(draft);
    expect(box.typing("First\n", 0)).toBe(`First\n${draft}`);
  });

  it("shows today's title, and in code the link as it was", () => {
    const chat: StudioChat = {
      ...topLevelStudioChatPlace,
      chatId: idOf(1),
      title: "Launch [new]",
      titleSource: "user",
      projectId: null,
      codebaseId: null,
      executionMode: "project_only",
      worktreePath: null,
      worktreeBranch: null,
      status: "archived",
      workDir: null,
      draftText: "",
      lastTarget: makeBaseTarget(),
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      deletedAt: null,
    };
    studioStore.setState({ settledChats: [chat] });
    const box = reopened(`\`${plan}\` and ${plan}`);
    expect(box.text).toBe(`\`${plan}\` and @Launch (new)`);
    expect(box.saved).toBe(`\`${plan}\` and ${mention(1, "Launch (new)")}`);
  });
});

const pickAt = (box: { text: string; picked: ReadonlyArray<NamedPerson> }, index: number) => {
  const at = box.text.length;
  const picked = withStudioPickAt(box.text, at, box.picked, {
    userId: `thread_${idOf(index)}`,
    name: "Plan",
  });
  const text = `${box.text}@Plan `;
  return { text, picked: studioPicksAfterChange(box.text, text, picked, text.length) };
};
const typed = (box: { text: string; picked: ReadonlyArray<NamedPerson> }, words: string) => {
  let { text, picked } = box;
  for (const letter of words) {
    const next = text + letter;
    picked = studioPicksAfterChange(text, next, picked, next.length);
    text = next;
  }
  return { text, picked };
};
const savedOf = ({ text, picked }: { text: string; picked: ReadonlyArray<NamedPerson> }) =>
  studioDraftOf(text, picked);

describe("a pick beside the same name", () => {
  it("leaves what was typed or put in code as words, wherever it is", () => {
    let box = typed({ text: "", picked: [] }, "`@Plan` and @Plan, see ");
    box = pickAt(box, 1);
    box = typed(box, "or @Plan or ");
    box = pickAt(box, 2);
    const now = `\`@Plan\` and @Plan, see ${mention(1, "Plan")} or @Plan or ${mention(2, "Plan")} `;
    expect(savedOf(box)).toBe(now);
    expect(savedOf(reopened(now))).toBe(now);
    // One more by hand beside links alone is a word too, and takes none of theirs.
    const links = `${mention(1, "Plan")} ${mention(2, "Plan")}`;
    const { text, picked } = reopened(links);
    expect(savedOf(typed({ text: `${text} `, picked }, "@Plan, "))).toBe(`${links} @Plan, `);
    // Taking the first word away moves no link to another.
    const next = box.text.replace(" and @Plan,", " and");
    const after = {
      text: next,
      picked: studioPicksAfterChange(box.text, next, box.picked, "`@Plan` and".length),
    };
    expect(savedOf(after)).toBe(now.replace(" and @Plan,", " and"));
  });
});

/** The same drafts each time (mulberry32). */
const randomFrom = (seed: number) => {
  let state = seed;
  return (below: number): number => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32) * below);
  };
};

const titles = [
  "Plan",
  "Plan B",
  "plan",
  "Fix (WIP) now",
  "خطة الإطلاق",
  "תוכנית",
  "🚀",
  "Ship 🚀 it",
  "👩‍👩‍👧 family",
  "_draft_",
  "a*b*",
  "计划",
  "C:/x",
  "2",
];
const words = [
  ..."` `` * _ ** ~~ \\ [ ] ( ) < > @ s x é 1 🚀 خ 计".split(" "),
  " ",
  " ",
  " ",
  "\n",
  "\n\n",
  "\n```\n",
  "\n```ts\n",
  "\n> ",
  "\n- ",
  "foo",
  " and ",
  "@Plan",
  " @Plan B ",
  "\u200F",
  "\u202B",
  "https://example.com/",
  "\r\n",
];

describe("any draft at all", () => {
  it("is saved as it was opened, and an edit elsewhere changes no link", () => {
    const random = randomFrom(20_261_225);
    const pick = (from: ReadonlyArray<string>): string => from[random(from.length)]!;
    let chips = 0;
    let kept = 0;
    for (let round = 0; round < 5_000; round += 1) {
      const draft = Array.from({ length: 1 + random(9) }, () => {
        const kind = random(10);
        if (kind < 4) return mention(random(4), pick(titles));
        if (kind === 4) return `[Fix [WIP] ${pick(titles)}](${linkTo(random(4))})`;
        return pick(words);
      }).join("");
      const box = reopened(draft);
      chips += box.chips.length;
      kept += studioMentionsIn(box.text).length;
      const middle = box.text.indexOf(" and ") + 1;
      const saved = {
        untouched: box.saved,
        // Lines of their own, so that they change nothing about what is code.
        before: box.typing("First\n", 0),
        after: box.typing("\nlast", box.text.length),
        between: middle === 0 ? draft : box.typing("so ", middle),
      };
      expect(saved).toEqual({
        untouched: draft,
        before: `First\n${draft}`,
        after: `${draft}\nlast`,
        between: draft.replace(" and ", " so and "),
      });
    }
    // It tried both.
    expect(chips).toBeGreaterThan(2_500);
    expect(kept).toBeGreaterThan(2_500);
  });
});
