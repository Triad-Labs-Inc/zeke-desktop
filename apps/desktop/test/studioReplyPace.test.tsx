import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  type MarkdownBlock,
  MarkdownContent,
  type MarkdownListItem,
  parseMarkdownBlocks,
} from "../src/renderer/components/file-preview/markdown-content.tsx";
import { studioLiveLine } from "../src/renderer/lib/studioLiveLine.ts";
import { studioReplyParts } from "../src/renderer/lib/studioReplyBlocks.ts";
import { paceStudioReply, startStudioReplyPace } from "../src/renderer/lib/studioReplyPace.ts";

/** A reply that is being written shows by finished blocks, and never changes what it showed. */

const blocksOf = (text: string) => text.slice(0, studioReplyParts(text).blocksEnd);
const sentencesOf = (text: string, isAtRest = false) =>
  text.slice(0, studioReplyParts(text, isAtRest).sentencesEnd);

const code = (count: number) =>
  `\`\`\`\n${Array.from({ length: count }, (__, line) => `line ${line}\n`).join("")}`;

describe("what of a reply is finished", () => {
  it.each([
    ["nothing yet", "Lead with the", ""],
    ["a paragraph, once a blank line ends it", "One.\n\nTwo", "One.\n"],
    ["a paragraph that a list ends", "One:\n- a", "One:\n"],
    ["a heading only with what is under it", "## Plan\n\nLead", ""],
    ["a heading with its paragraph", "## Plan\n\nLead.\n\n", "## Plan\n\nLead.\n"],
    ["a list, an item at a time", "- a\n- b\n- c", "- a\n- b\n"],
    ["a table only whole", "| a | b |\n| --- | --- |\n| 1 | 2 |\n| 3", ""],
    [
      "a whole table",
      "| a | b |\n| --- | --- |\n| 1 | 2 |\n\nSo",
      "| a | b |\n| --- | --- |\n| 1 | 2 |\n",
    ],
    ["short code only whole", "```ts\na\nb\n", ""],
    ["whole code, blank lines and all", "```ts\na\n\nb\n```\nSo", "```ts\na\n\nb\n```\n"],
  ])("is %s", (_, text, finished) => {
    expect(blocksOf(text)).toBe(finished);
  });

  it("is long code twelve lines at a time", () => {
    expect(blocksOf(code(11))).toBe("");
    expect(blocksOf(code(12))).toBe(code(12));
    expect(blocksOf(code(23))).toBe(code(12));
    expect(blocksOf(code(24))).toBe(code(24));
  });

  it.each([
    ["Lead with it. Show one", "Lead with it."],
    ["## Plan\n\nLead with it. Show", "## Plan\n\nLead with it."],
    ["It costs 3.5 dollars", ""],
    ["Is it? “Yes.” Then", "Is it? “Yes.”"],
    ["This is **bold. And more", ""],
    ["See [the notes. Part two", ""],
    ["1. First", ""],
    ["- One. Two", "- One."],
    ["| a. | b", ""],
    ["先做这个。然后", "先做这个。"],
    ["यह करो। फिर", "यह करो।"],
    ["Use it, e.g. a page. So", "Use it, e.g. a page."],
    ["This is _very important. Please", ""],
    ["Good. __Very. Good", "Good."],
    ["Run ``a. B", ""],
    ["Take 2 * 3. And *this. Is", "Take 2 * 3."],
    // What only looks like a mark holds nothing back.
    ["It is 5 * 3 wide. So", "It is 5 * 3 wide."],
    ["Take x in [0, 1) now. So", "Take x in [0, 1) now."],
    ["Run `ps aux | grep node` first. So", "Run `ps aux | grep node` first."],
    // A mark that opened, and one in a link's title, may still be closed.
    ["Basic is $5*. Pro", ""],
    ["So 2*3 is 6. Then", ""],
    ["See [Fix [nav] bug. Part", ""],
    ["See snake_case. So", "See snake_case."],
    ['See [a](https://x.y "t"). So', 'See [a](https://x.y "t").'],
    [
      "| a | b |\n| --- | --- |\n| 1 | 2 |\nSo it is. And",
      "| a | b |\n| --- | --- |\n| 1 | 2 |\nSo it is.",
    ],
  ])("tells the finished sentences of %j", (text, finished) => {
    expect(sentencesOf(text)).toBe(finished);
  });

  it.each([
    ["I will write the page now.", true],
    ["Two things.\n\nHere is the last one.", true],
    ["- One item.", true],
    ["Here is the plan:", true],
    ["```\na\n```", true],
    // An address may come yet, a word may go on, a table may get a row, a name may head one.
    ["| a | b |\n| --- | --- |\n| 1 | 2 |", false],
    ["See [the notes.]", false],
    ["I will write the pa", false],
    ["Name | Value.", false],
  ])("takes the end of %j for finished once the agent pauses: %s", (text, isFinished) => {
    expect(sentencesOf(text)).not.toBe(text);
    expect(sentencesOf(text, true) === text).toBe(isFinished);
  });

  it("holds a line back that may yet head a table", () => {
    expect(sentencesOf("Name | Value\n---", true)).toBe("");
    expect(sentencesOf("- Name | Value\n", true)).toBe("");
    expect(sentencesOf("- Name | Value\n- b", true)).toBe("- Name | Value\n");
  });

  it.each([".", "*a. B ", "[a. B ", "_a. B ", "*.ts files. ", "`a. B ", "[a](b. "])(
    "takes no time over a long line of %j",
    (part) => {
      const startedAt = performance.now();
      studioReplyParts(`${part.repeat(Math.ceil(20_000 / part.length))}a`, true);
      expect(performance.now() - startedAt).toBeLessThan(300);
    },
  );

  it.each([
    ["Lea", "start"],
    ["One.\n\nTwo", "paragraph"],
    ["One.\n\n- a", "list"],
    ["One.\n\n- a\n", "list"],
    ["One.\n\n| a | b", "table"],
    ["One.\n\n```ts\n", "code"],
  ])("says what comes after %j", (text, coming) => {
    expect(studioReplyParts(text).coming).toBe(coming);
  });
});

const messy = `## One page, one promise

Lead with the **shared workspace. Really.** Show one real thread, e.g. \`a | b\`, and ask for an email. See [the notes (v2). Part 1](https://example.com/a_(b)).
A second line of it. And more:
1. The page opens with the thread. It is short.
   - It has *one. Only one* picture.
   - And a link.
2. The email follows.

> Quoted. Twice.
> And again.
After the quote.

| Who | What |
| --- | ---: |
| Small teams. Really | 2 |
- x | y
No row. Of it

- [x] done. Yes
- [ ] not

---

### Code
\`\`\`ts
${Array.from({ length: 30 }, (_, line) => `const a${line} = "x. y";`).join("\n")}

# not a heading
\`\`\`
Name | Value
--- | ---
Plain. One | 2

- Not | one
- Take 2 * 3. And *this. Is* it, and _that. Too_ or __those. Two__ now.

Basic is $5*. Pro is $9*. Both. So 2*3 is 6. And 4*5 is 20. Or a**b. Not c**d. Done.

Run \`\`a. b\`\` in [0, 1) or 5*. See [it](https://x.y "t. u"). Then the end. Bye`;

/** The words as they are drawn, without what opens or closes a mark. */
const drawn = (text: string) =>
  renderToStaticMarkup(<MarkdownContent text={text} onOpenLink={() => undefined} />)
    .replaceAll(/<[^>]*>/g, " ")
    .replaceAll(/\s+/g, "");

const wordsOf = ({ items }: { readonly items: ReadonlyArray<MarkdownListItem> }) =>
  items.map(({ text, depth }) => `${depth} ${text}`).join("\n");

/** Whether `now` is how `later` began: the same blocks, of which only the last may still grow. */
const isStartOf = (
  now: ReadonlyArray<MarkdownBlock>,
  later: ReadonlyArray<MarkdownBlock>,
): boolean =>
  now.every((block, index) => {
    const other = later[index];
    if (JSON.stringify({ ...block, endLine: 0 }) === JSON.stringify({ ...other, endLine: 0 })) {
      return true;
    }
    if (index !== now.length - 1 || other === undefined) return false;
    if (block.kind === "code" && other.kind === "code") return other.code.startsWith(block.code);
    if (block.kind === "table" && other.kind === "table") {
      return JSON.stringify(other.rows.slice(0, block.rows.length)) === JSON.stringify(block.rows);
    }
    if (block.kind === "list" && other.kind === "list") {
      return wordsOf(other).startsWith(wordsOf(block));
    }
    if (block.kind === "paragraph" || block.kind === "quote") {
      return block.kind === other.kind && other.lines.join("\n").startsWith(block.lines.join("\n"));
    }
    return false;
  });

describe("what is shown of a reply", () => {
  it("never changes, wherever the text breaks off", () => {
    const whole = parseMarkdownBlocks(messy);
    const allWords = drawn(messy);
    let shown = 0;
    for (let length = 0; length <= messy.length; length += 1) {
      const text = messy.slice(0, length);
      const { blocksEnd, sentencesEnd } = studioReplyParts(text);
      expect(sentencesEnd).toBeGreaterThanOrEqual(blocksEnd);
      const shows = new Set([blocksEnd, sentencesEnd, studioReplyParts(text, true).sentencesEnd]);
      const changing = [...shows]
        .map((end) => text.slice(0, end))
        .filter(
          (now) => !isStartOf(parseMarkdownBlocks(now), whole) || !allWords.startsWith(drawn(now)),
        );
      expect(changing).toEqual([]);
      expect(blocksEnd).toBeGreaterThanOrEqual(shown);
      shown = blocksEnd;
    }
    expect(shown).toBe(messy.lastIndexOf("\n\n") + 1);
  });
});

/** A reply's pace after each of `texts`, which came at the time beside it. */
const paced = (...texts: ReadonlyArray<readonly [at: number, text: string]>) => {
  let pace = startStudioReplyPace("", 0);
  return texts.map(([at, text]) => {
    const answer = paceStudioReply(pace, text, at);
    pace = answer.pace;
    return { ...pace, lookAgainAt: answer.lookAgainAt };
  });
};

describe("when a reply shows more", () => {
  it("shows a finished block at once, and the next no sooner than 0.4 seconds later", () => {
    const [first, second, third] = paced(
      [1_000, "One.\n\nTw"],
      [1_100, "One.\n\nTwo.\n\nThree"],
      [1_400, "One.\n\nTwo.\n\nThree"],
    );
    expect(first?.shown).toBe("One.\n".length);
    expect(second?.shown).toBe("One.\n".length);
    expect(second?.lookAgainAt).toBe(1_400);
    expect(third?.shown).toBe("One.\n\nTwo.\n".length);
  });

  it("shows finished sentences after a pause of 0.8 seconds", () => {
    const text = "Lead with it. Show one real";
    const [first, second] = paced([500, text], [1_300, text]);
    expect(first?.shown).toBe(0);
    expect(first?.lookAgainAt).toBe(1_300);
    expect(second?.shown).toBe("Lead with it.".length);
  });

  it("shows a last sentence too once nothing follows it, as before a long step", () => {
    const text = "I will write the page now.";
    const [first, second] = paced([500, text], [1_300, text]);
    expect(first?.shown).toBe(0);
    expect(first?.lookAgainAt).toBe(1_300);
    expect(second?.shown).toBe(text.length);
  });

  it("shows them after 2 seconds with nothing new when the writing never stops", () => {
    const all = paced(
      ...Array.from(
        { length: 20 },
        (_, step) => [(step + 1) * 100, `Lead with it. More ${"and more ".repeat(step)}`] as const,
      ),
    );
    expect(all.findIndex(({ shown }) => shown > 0)).toBe(19);
    expect(all.at(-1)?.shown).toBe("Lead with it.".length);
  });
});

describe("the live line", () => {
  it("stays a second at least, however fast the blocks come", () => {
    const text = Array.from({ length: 40 }, (_, item) => `- Item ${item}\n`);
    const all = paced(...text.map((__, i) => [i * 100, text.slice(0, i + 1).join("")] as const));
    const changes = all.flatMap(({ line }, index) =>
      line.turn === all[index - 1]?.line.turn ? [] : [line.at],
    );
    expect(changes).toEqual([0, 1_000, 2_000, 3_000]);
  });

  it("says so once a block takes 10 seconds, and then holds still", () => {
    const text = "One.\n\nTwo is";
    const [first, , slow, later] = paced(
      [2_000, text],
      [11_999, text],
      [12_000, text],
      [30_000, text],
    );
    expect(first?.line.coming).toBe("paragraph");
    expect(slow?.line.coming).toBe("slow");
    expect(later?.line).toEqual(slow?.line);
  });
});

describe("what the live line says", () => {
  it("is never the same twice in a row, and never that the agent is writing", () => {
    for (const coming of ["start", "paragraph", "list", "table", "code", "slow"] as const) {
      const said = Array.from({ length: 9 }, (_, turn) => studioLiveLine("reply", turn, coming));
      expect(new Set(said).size).toBe(4);
      expect(said.some((line, index) => line === said[index + 1])).toBe(false);
      expect(said.join(" ")).not.toMatch(/writing/i);
    }
  });
});
