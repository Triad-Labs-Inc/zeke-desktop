import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { prosemirrorToYXmlFragment } from "@tiptap/y-tiptap";
import * as Y from "yjs";
import {
  buildDocSchema,
  decodeYDocFromUpdate,
  docYjsFragmentName,
  readProseMirrorDocFromYDoc,
} from "../src/index.ts";
import {
  applyStudioDocOps,
  readStudioDocBlocks,
  type StudioDocBlock,
  type StudioDocOp,
  type StudioDocOpsAnswer,
  type StudioDocSeen,
  type StudioDocState,
} from "../src/studioDocAgents.ts";
import { describeDocBlock } from "../src/studioDocBlocks.ts";
import { readDocModel } from "../src/studioDocModel.ts";

export const schema = buildDocSchema();

export const text = (value: string, ...marks: unknown[]) => ({ type: "text", text: value, marks });
export const node = (type: string, attrs: object, ...content: unknown[]) => ({
  type,
  attrs,
  content,
});
export const paragraph = (...content: unknown[]) => node("paragraph", {}, ...content);
export const words = (value: string) => paragraph(text(value));
export const commented = (value: string, commentId: string, ...marks: unknown[]) =>
  text(value, { type: "comment", attrs: { commentId } }, ...marks);
export const list = (...items: unknown[][]) =>
  node("bulletList", {}, ...items.map((item) => node("listItem", {}, ...item)));
export const picture = (alt: string) =>
  node("docImage", { imageId: `image-${alt}`, blockId: `picture-${alt}`, alt, widthPercent: 40 });

export const docOf = (content: ReadonlyArray<unknown>, title = "Plan"): StudioDocState => {
  const doc = schema.nodeFromJSON({ type: "doc", content });
  doc.check();
  const ydoc = new Y.Doc();
  prosemirrorToYXmlFragment(doc, ydoc.getXmlFragment(docYjsFragmentName));
  return { title, update: Y.encodeStateAsUpdate(ydoc) };
};

export const nodeOf = (doc: StudioDocState): ProseMirrorNode => {
  const ydoc = decodeYDocFromUpdate(doc.update);
  try {
    return readProseMirrorDocFromYDoc(ydoc);
  } finally {
    ydoc.destroy();
  }
};

/** Each block of the doc as JSON, by its id. */
export const jsonById = (doc: StudioDocState): Map<string, string> => {
  const root = nodeOf(doc);
  return new Map(allBlocks(doc).map(({ id }, at) => [id, JSON.stringify(root.child(at).toJSON())]));
};

/** Every block of the doc, each read in full. */
export const allBlocks = (doc: StudioDocState): ReadonlyArray<StudioDocBlock> => {
  const ydoc = decodeYDocFromUpdate(doc.update);
  try {
    return readDocModel(ydoc).blocks.map((block) => describeDocBlock(block, Infinity));
  } finally {
    ydoc.destroy();
  }
};

export const markdownOf = (doc: StudioDocState) => allBlocks(doc).map(({ markdown }) => markdown);

export const seenOf = (doc: StudioDocState): StudioDocSeen => ({
  title: doc.title,
  blocks: new Map(allBlocks(doc).map(({ id, mark }) => [id, mark ?? ""])),
  outline: {
    mark: readStudioDocBlocks(doc).outline,
    shownIds: new Set(allBlocks(doc).map(({ id }) => id)),
  },
});

export const applied = (doc: StudioDocState, ...ops: ReadonlyArray<unknown>) => {
  const answer = applyStudioDocOps(doc, ops, seenOf(doc));
  if (!answer.ok) throw new Error(answer.problems.map(({ message }) => message).join("\n"));
  return answer;
};

export const refused = (
  doc: StudioDocState,
  ops: unknown,
  seen = seenOf(doc),
): Extract<StudioDocOpsAnswer, { ok: false }> => {
  const answer = applyStudioDocOps(doc, ops, seen);
  if (answer.ok) throw new Error("It was not refused.");
  return answer;
};

/** The text of the text block at `path`: a block's place, then its child's place in it, and so on. */
export const textAt = (fragment: Y.XmlFragment, ...path: ReadonlyArray<number>): Y.XmlText => {
  let at: unknown = fragment;
  for (const step of path) at = at instanceof Y.XmlFragment ? at.get(step) : undefined;
  if (at instanceof Y.XmlElement) at = at.get(0);
  if (!(at instanceof Y.XmlText)) throw new Error("There is no text there.");
  return at;
};

/** `doc` after someone's edit of its open copy. */
export const edited = (
  doc: StudioDocState,
  edit: (fragment: Y.XmlFragment) => void,
): StudioDocState => {
  const ydoc = decodeYDocFromUpdate(doc.update);
  try {
    edit(ydoc.getXmlFragment(docYjsFragmentName));
    return { ...doc, update: Y.encodeStateAsUpdate(ydoc) };
  } finally {
    ydoc.destroy();
  }
};

/** The runs of a text, each with the names of its marks. */
export const runsOf = (value: Y.XmlText): ReadonlyArray<{ text: string; marks: string[] }> => {
  const delta: unknown = value.toDelta();
  return (Array.isArray(delta) ? delta : []).map(
    (run: { insert?: unknown; attributes?: object }) => ({
      text: typeof run.insert === "string" ? run.insert : "",
      marks: Object.keys(run.attributes ?? {}).map((name) => name.replace(/--.*$/, "")),
    }),
  );
};

/** The same numbers for the same seed. */
export class Dice {
  #state: number;
  constructor(seed: number) {
    this.#state = seed + 0x9e3779b9;
  }
  next(): number {
    this.#state = Math.trunc(this.#state + 0x6d2b79f5);
    let mixed = Math.imul(this.#state ^ (this.#state >>> 15), 1 | this.#state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  }
  below(count: number): number {
    return Math.floor(this.next() * count);
  }
  chance(share: number): boolean {
    return this.next() < share;
  }
  pick<T>(from: ReadonlyArray<T>): T {
    return from[this.below(from.length)]!;
  }
  list<T>(least: number, most: number, make: () => T): Array<T> {
    return Array.from({ length: least + this.below(most - least + 1) }, make);
  }
}

const vocabulary = [
  ..."plan week budget launch team notes draft review north harbour".split(" "),
  ..."*star* _under_ a|b # 1. - > [x] `tick` <b> &amp; ~~no~~ C# (so) Ünïcödé 日本 🙂 \\".split(
    " ",
  ),
  "https://zeke.example/a_b",
];
const plainMarks = ["bold", "italic", "strike"].map((type) => ({ type }));

const randomInline = (dice: Dice): Array<unknown> => {
  const parts: Array<unknown> = [];
  for (const run of dice.list(1, 5, () => dice.list(1, 4, () => dice.pick(vocabulary)).join(" "))) {
    const marks: Array<unknown> = dice.chance(0.15)
      ? [{ type: "code" }]
      : [
          ...plainMarks.filter(() => dice.chance(0.2)),
          ...(dice.chance(0.15)
            ? [
                {
                  type: "link",
                  attrs: { href: dice.pick(["https://zeke.example/p", "mailto:a@zeke.example"]) },
                },
              ]
            : []),
          ...(dice.chance(0.15)
            ? [{ type: "comment", attrs: { commentId: `c${dice.below(1_000)}` } }]
            : []),
        ];
    parts.push(text(run, ...marks));
    if (dice.chance(0.7)) parts.push(text(" "));
    if (dice.chance(0.08)) parts.push({ type: "hardBreak" });
  }
  return parts;
};

const withId = (dice: Dice, attrs: object = {}) =>
  dice.chance(0.8) ? { ...attrs, blockId: `b${dice.next()}` } : attrs;

const randomParagraph = (dice: Dice) =>
  dice.chance(0.06)
    ? node("paragraph", withId(dice))
    : node("paragraph", withId(dice), ...randomInline(dice));

const randomTable = (dice: Dice) => {
  const columns = 1 + dice.below(4);
  const hasHeading = dice.chance(0.8);
  const isMerged = columns > 1 && dice.chance(0.25);
  const widths = Array.from({ length: columns }, () => (dice.chance(0.4) ? [120] : null));
  const align = Array.from({ length: columns }, () => dice.pick([null, "center", "right"]));
  const row = (type: string, spans: boolean) =>
    node(
      "tableRow",
      {},
      ...Array.from({ length: spans ? columns - 1 : columns }, (_, at) =>
        node(
          type,
          {
            align: align[at],
            colwidth: spans && at === 0 ? null : widths[at],
            colspan: spans && at === 0 ? 2 : 1,
          },
          ...dice.list(1, dice.chance(0.2) ? 2 : 1, () => paragraph(...randomInline(dice))),
        ),
      ),
    );
  return node(
    "table",
    withId(dice),
    ...(hasHeading ? [row("tableHeader", false)] : []),
    ...dice.list(1, 4, () => row("tableCell", false)),
    ...(isMerged ? [row("tableCell", true)] : []),
  );
};

const randomBlock = (dice: Dice, depth: number): unknown => {
  const inner = () => dice.list(0, 2, () => randomBlock(dice, depth + 1));
  const kind = dice.below(depth > 2 ? 9 : 14);
  switch (kind) {
    case 0:
      return node(
        "codeBlock",
        withId(dice, { language: dice.pick([null, "ts", "c++"]) }),
        text("a = `1`;\n\n  ```\n# no"),
      );
    case 1:
      return node("horizontalRule", withId(dice));
    case 2:
      return node("docImage", {
        ...withId(dice),
        imageId: `i${dice.next()}`,
        alt: dice.pick(["", "A [map]", "Sales"]),
        caption: dice.pick(["", "Figure 1"]),
        widthPercent: dice.pick([null, 40]),
      });
    case 3:
      return node("docLinkPreview", withId(dice, { url: "https://zeke.example/page" }));
    case 4:
      return randomTable(dice);
    case 5:
      return node("heading", withId(dice, { level: 1 + dice.below(3) }), ...randomInline(dice));
    case 9:
    case 10:
      return node(
        dice.pick(["bulletList", "orderedList"]),
        {},
        ...dice.list(1, 4, () => node("listItem", {}, randomParagraph(dice), ...inner())),
      );
    case 11:
      return node(
        "taskList",
        {},
        ...dice.list(1, 4, () =>
          node("taskItem", { checked: dice.chance(0.5) }, randomParagraph(dice), ...inner()),
        ),
      );
    case 12:
      return node("blockquote", {}, randomParagraph(dice), ...inner());
    default:
      return randomParagraph(dice);
  }
};

export const randomBlocks = (dice: Dice, least: number, most: number) =>
  dice.list(least, most, () => randomBlock(dice, 0));

const markdownSamples = [
  "A new line.",
  "## New heading",
  "- first\n- second\n  - nested\n\n    more",
  "1. one\n2. two",
  "- [x] done\n- [ ] to do",
  "> said\n>\n> more",
  "```ts\nlet a = 1;\n```",
  "| A | B |\n| --- | :-: |\n| 1 | **2** |",
  "One\n\n---\n\nTwo with [a link](https://zeke.example)",
];

/** `markdown` with one of its words, or a line, changed. */
const reworded = (dice: Dice, markdown: string): string => {
  const found = [...markdown.matchAll(/\b(?!https|mailto|zeke)[a-z]{4,}\b/g)].filter(
    // Never in an address, nor in the line that stands for a picture.
    ({ index }) => !/(?:https?|mailto|zeke):\S*$|\($|!\[.*$/.test(markdown.slice(0, index)),
  );
  if (found.length === 0) return `${markdown}\n\nadded`;
  const { 0: word, index } = dice.pick(found);
  return `${markdown.slice(0, index)}${dice.pick(["it", "changed", "two words"])}${markdown.slice(index + word.length)}`;
};

/** Operations an agent could send on `doc`, and the ids of the blocks they change. */
export const randomOps = (dice: Dice, doc: StudioDocState) => {
  const blocks = allBlocks(doc);
  const ops: Array<StudioDocOp> = [];
  const named = new Set<string>();
  for (let at = 0; at < blocks.length; at += 1) {
    const block = blocks[at]!;
    const chance = dice.next();
    if (chance < 0.12) {
      ops.push({ op: "insert_blocks", after: block.id, markdown: dice.pick(markdownSamples) });
    } else if (chance < 0.22) {
      ops.push({ op: "delete_blocks", blocks: [block.id] });
      named.add(block.id);
    } else if (chance < 0.5) {
      const run = blocks.slice(at, at + 1 + dice.below(3));
      const texts = run.map(({ id, markdown, isPart }) => {
        if (isPart || dice.chance(0.3)) return markdown;
        return dice.chance(0.15) ? `![](zeke:${id})` : reworded(dice, markdown);
      });
      if (dice.chance(0.3))
        texts.splice(dice.below(texts.length + 1), 0, dice.pick(markdownSamples));
      if (dice.chance(0.2)) texts.reverse();
      if (texts.some((each) => each.trim() !== "")) {
        ops.push({
          op: "replace_blocks",
          blocks: run.map(({ id }) => id),
          markdown: texts.join("\n\n"),
        });
        for (const { id } of run) named.add(id);
        at += run.length - 1;
      }
    } else if (chance < 0.55 && blocks.length > 1) {
      // The one moved must not be named by another operation: only what is behind us is settled.
      ops.push({ op: "insert_blocks", after: null, markdown: `![](zeke:${block.id})` });
      named.add(block.id);
    }
  }
  return { ops, named };
};
