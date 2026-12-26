import { type Mark, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { carriesBlockId } from "./blockIds.ts";
import {
  type DocStandIn,
  type DocTableTexts,
  docTableTexts,
  renderDocBlockMarkdown,
} from "./docMarkdown.ts";
import { parseAgentMarkdown } from "./markdownParse.ts";
import { randomUuid } from "./randomUuid.ts";
import { agentDocSchema, childrenOf } from "./studioDocModel.ts";

/**
 * Puts what an agent wrote in the place of what was there. Markdown says
 * less than a doc holds: comments, a table's column widths, empty lines in a
 * quote. So the new blocks are laid beside the old ones, and wherever the
 * Markdown of the two is the same the old block stays as it is; where it
 * differs, what Markdown cannot say is carried over.
 */

/** A block as it is to be, and the one it takes the place of. */
export interface Placed {
  readonly node: ProseMirrorNode;
  readonly from: ProseMirrorNode | null;
  /** How its children come about; `null` when `node` says it all. */
  readonly children: ReadonlyArray<Placed> | null;
}

/** The key of a paragraph that says nothing. */
const emptyLine = "paragraph \n";

/** The most pairs compared at once; past it, only what stands in the same order is matched. */
const maxCompared = 1_000_000;
const maxGapCompared = 400;

type Pair = readonly [was: number, is: number];

/** Which texts of `was` and `is` are the same, in order: as many as there can be. */
const samePairs = (was: ReadonlyArray<string>, is: ReadonlyArray<string>): Array<Pair> => {
  const pairs: Array<Pair> = [];
  let start = 0;
  let wasEnd = was.length;
  let isEnd = is.length;
  while (start < wasEnd && start < isEnd && was[start] === is[start]) {
    pairs.push([start, start]);
    start += 1;
  }
  const tail: Array<Pair> = [];
  while (wasEnd > start && isEnd > start && was[wasEnd - 1] === is[isEnd - 1]) {
    wasEnd -= 1;
    isEnd -= 1;
    tail.push([wasEnd, isEnd]);
  }
  const rows = wasEnd - start;
  const columns = isEnd - start;
  if (rows * columns > maxCompared) {
    const places = new Map<string, Array<number>>();
    for (let at = wasEnd - 1; at >= start; at -= 1) {
      const text = was[at]!;
      const known = places.get(text);
      if (known === undefined) places.set(text, [at]);
      else known.push(at);
    }
    let next = start;
    for (let at = start; at < isEnd; at += 1) {
      const known = places.get(is[at]!);
      let place = known?.pop();
      while (place !== undefined && place < next) place = known?.pop();
      if (place === undefined) continue;
      pairs.push([place, at]);
      next = place + 1;
    }
  } else if (rows > 0 && columns > 0) {
    // `longest[r][c]`: how many can be matched from row r and column c on.
    const width = columns + 1;
    const longest = new Uint32Array((rows + 1) * width);
    for (let row = rows - 1; row >= 0; row -= 1) {
      for (let column = columns - 1; column >= 0; column -= 1) {
        const at = row * width + column;
        longest[at] =
          was[start + row] === is[start + column]
            ? longest[at + width + 1]! + 1
            : Math.max(longest[at + width]!, longest[at + 1]!);
      }
    }
    let row = 0;
    let column = 0;
    while (row < rows && column < columns) {
      const at = row * width + column;
      if (was[start + row] === is[start + column]) {
        pairs.push([start + row, start + column]);
        row += 1;
        column += 1;
      } else if (longest[at + width]! >= longest[at + 1]!) row += 1;
      else column += 1;
    }
  }
  return [...pairs, ...tail.reverse()];
};

/**
 * The place in `was` each of `is` takes, or -1, in order. The same texts go
 * together; between them, those `closeness` finds most alike (0 for none).
 */
const alignTexts = (
  was: ReadonlyArray<string>,
  is: ReadonlyArray<string>,
  closeness: (wasAt: number, isAt: number) => number,
): Array<number> => {
  const partners = Array.from(is, () => -1);
  let wasFrom = 0;
  let isFrom = 0;
  const pairGap = (wasTo: number, isTo: number) => {
    const rows = wasTo - wasFrom;
    const columns = isTo - isFrom;
    if (rows * columns > maxGapCompared) {
      let next = wasFrom;
      for (let at = isFrom; at < isTo && next < wasTo; at += 1) {
        if (closeness(next, at) === 0) continue;
        partners[at] = next;
        next += 1;
      }
      return;
    }
    const best = Array.from({ length: rows + 1 }, () =>
      Array.from({ length: columns + 1 }, () => 0),
    );
    const close = Array.from({ length: rows }, (_, row) =>
      Array.from({ length: columns }, (_each, column) => closeness(wasFrom + row, isFrom + column)),
    );
    for (let row = rows - 1; row >= 0; row -= 1) {
      for (let column = columns - 1; column >= 0; column -= 1) {
        const value = close[row]![column]!;
        best[row]![column] = Math.max(
          value === 0 ? 0 : value + best[row + 1]![column + 1]!,
          best[row + 1]![column]!,
          best[row]![column + 1]!,
        );
      }
    }
    let row = 0;
    let column = 0;
    while (row < rows && column < columns) {
      const value = close[row]![column]!;
      const most = best[row]![column]!;
      if (value > 0 && most === value + best[row + 1]![column + 1]!) {
        partners[isFrom + column] = wasFrom + row;
        row += 1;
        column += 1;
      } else if (most === best[row + 1]![column]!) row += 1;
      else column += 1;
    }
  };
  for (const [wasAt, isAt] of samePairs(was, is)) {
    pairGap(wasAt, isAt);
    partners[isAt] = wasAt;
    wasFrom = wasAt + 1;
    isFrom = isAt + 1;
  }
  pairGap(was.length, is.length);
  return partners;
};

const countWords = (text: string): ReadonlyMap<string, number> => {
  const counts = new Map<string, number>();
  for (const [word] of text.slice(0, 2_000).matchAll(/[\p{L}\p{N}]+/gu)) {
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  return counts;
};

/** The share of their words two texts have in common, from 0 to 1. */
const likeness = (a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): number => {
  let common = 0;
  let all = 0;
  for (const [word, count] of a) {
    common += Math.min(count, b.get(word) ?? 0);
    all += count;
  }
  for (const count of b.values()) all += count;
  return all === 0 ? 0 : (2 * common) / all;
};

/** This alike, two columns are the same one, wherever they stand. */
const sameColumn = 0.5;

/** A table's columns: each one's heading, and the words and whole cells below it (a sign has no words). */
const readColumns = ({ rows, hasHeading }: DocTableTexts) =>
  rows[0]!.map((first, column) => {
    const heading = hasHeading ? first : "";
    const cells = rows.slice(hasHeading ? 1 : 0).flatMap((row) => row[column] || []);
    const body = new Map(countWords(cells.join(" ")));
    for (const cell of cells) body.set(`| ${cell}`, (body.get(`| ${cell}`) ?? 0) + 1);
    return { heading, headingWords: countWords(heading), body };
  });

/**
 * The column of `was` each column of `is` is, or -1 for a new one. Told by
 * heading and cells together, as any may be renamed, moved, added and removed
 * at once; one unlike all others is what stood between the same neighbours.
 */
const pairColumns = (was: DocTableTexts, is: DocTableTexts): ReadonlyArray<number> => {
  const olds = readColumns(was);
  const nexts = readColumns(is);
  const pairs = nexts.flatMap((next, isAt) =>
    olds.map((old, wasAt) => {
      const isNamedSo = old.heading !== "" && old.heading === next.heading;
      const heading = isNamedSo ? 1 : likeness(old.headingWords, next.headingWords) / 2;
      return { wasAt, isAt, value: heading + likeness(old.body, next.body) };
    }),
  );
  const partners = nexts.map(() => -1);
  const taken = new Set<number>();
  const pair = (wasAt: number, isAt: number) => {
    if (partners[isAt] !== -1 || taken.has(wasAt) || olds[wasAt] === undefined) return;
    partners[isAt] = wasAt;
    taken.add(wasAt);
  };
  pairs.sort(
    (a, b) => b.value - a.value || Math.abs(a.wasAt - a.isAt) - Math.abs(b.wasAt - b.isAt),
  );
  for (const { wasAt, isAt, value } of pairs) if (value >= sameColumn) pair(wasAt, isAt);
  for (const isAt of nexts.keys()) {
    const [left, right] = [partners[isAt - 1], partners[isAt + 1]];
    if (left !== -1) pair(left === undefined ? 0 : left + 1, isAt);
    if (right !== -1) pair((right ?? olds.length) - 1, isAt);
  }
  return partners;
};

/**
 * The row of `was` each row of `is` is, or -1 for a new one, by their texts:
 * one that says the same wherever it stands, the others in their order.
 */
const pairRows = (was: ReadonlyArray<string>, is: ReadonlyArray<string>): ReadonlyArray<number> => {
  const same = samePairs(was, is);
  const wasSame = new Set(same.map(([wasAt]) => wasAt));
  const isSame = new Set(same.map(([, isAt]) => isAt));
  const left = new Map<string, Array<number>>();
  for (const [at, text] of was.entries()) {
    if (!wasSame.has(at) && text.trim() !== "") left.set(text, [...(left.get(text) ?? []), at]);
  }
  const partners = is.map((text, at) => (isSame.has(at) ? -1 : (left.get(text)?.shift() ?? -1)));
  const moved = new Set(partners);
  const wasRest = [...was.keys()].filter((at) => !moved.has(at));
  const isRest = [...is.keys()].filter((at) => partners[at] === -1);
  const wasWords = wasRest.map((at) => countWords(was[at]!));
  const isWords = isRest.map((at) => countWords(is[at]!));
  const rest = alignTexts(
    wasRest.map((at) => was[at]!),
    isRest.map((at) => is[at]!),
    (wasAt, isAt) => 0.2 + likeness(wasWords[wasAt]!, isWords[isAt]!),
  );
  for (const [step, at] of isRest.entries()) partners[at] = wasRest[rest[step]!] ?? -1;
  return partners;
};

/** Which of `partners`, places in a list of `count`, stand in their old order: as many as can. */
const placesInOrder = (count: number, partners: ReadonlyArray<number>): ReadonlySet<number> =>
  new Set(
    samePairs(
      Array.from({ length: count }, (_, at) => String(at)),
      partners.map(String),
    ).map(([, isAt]) => isAt),
  );

/** A text block's characters, each with its marks. A break is one character. */
interface Characters {
  readonly text: string;
  readonly marks: Array<ReadonlyArray<Mark>>;
  readonly breaks: ReadonlyMap<number, ProseMirrorNode>;
}

const charactersOf = (block: ProseMirrorNode): Characters => {
  let text = "";
  const marks: Array<ReadonlyArray<Mark>> = [];
  const breaks = new Map<number, ProseMirrorNode>();
  block.forEach((child) => {
    if (!child.isText) breaks.set(text.length, child);
    const own = child.isText ? (child.text ?? "") : "\n";
    for (let at = 0; at < own.length; at += 1) marks.push(child.marks);
    text += own;
  });
  return { text, marks, breaks };
};

const placesOfText = (text: string): Array<number> => {
  const places: Array<number> = [];
  for (let at = 0; at < text.length; at += 1) if (!/\s/.test(text[at]!)) places.push(at);
  return places;
};

const isComment = ({ type }: Mark) => type.name === "comment";
const addMarks = (marks: ReadonlyArray<Mark>, more: Iterable<Mark>): ReadonlyArray<Mark> => {
  let all = marks;
  for (const mark of more) all = mark.addToSet(all);
  return all;
};

/** The words and signs of `text`, white space left out. */
const tokensOf = (text: string) =>
  Array.from(text.matchAll(/[\p{L}\p{N}_]+|[^\s]/gu), ({ 0: token, index }) => ({
    text: token,
    at: index,
  }));

const isTable = (node: ProseMirrorNode) => node.type.name === "table";
const isItem = ({ type }: ProseMirrorNode) => type.name === "listItem" || type.name === "taskItem";
const holdsEmptyLines = (node: ProseMirrorNode) => isItem(node) || node.type.name === "blockquote";

/**
 * How `nexts` take the place of `olds`. The blocks in `kept` are the doc's own,
 * named by the agent: they go in as they are.
 */
export const placeBlocks = (
  olds: ReadonlyArray<ProseMirrorNode>,
  nexts: ReadonlyArray<ProseMirrorNode>,
  { standIn, kept }: { readonly standIn: DocStandIn; readonly kept: ReadonlySet<ProseMirrorNode> },
): ReadonlyArray<Placed> => {
  const keys = new Map<ProseMirrorNode, string>();
  /** What Markdown says of a block; for a kept one, that it is that very block. */
  const keyOf = (node: ProseMirrorNode): string => {
    let key = keys.get(node);
    if (key === undefined) {
      if (holdsKept(node)) {
        key = `kept ${keys.size}`;
      } else {
        const box = node.type.name === "taskItem" ? String(node.attrs["checked"]) : "";
        key = `${node.type.name} ${box}\n${renderDocBlockMarkdown(node, standIn)}`;
      }
      keys.set(node, key);
    }
    return key;
  };
  const holdsKept = (node: ProseMirrorNode): boolean => {
    if (kept.size === 0) return false;
    if (kept.has(node)) return true;
    let holds = false;
    // The line that stands for a part tells it from all others already.
    node.descendants((child) => {
      holds ||= kept.has(child) && standIn(child) === null;
      return !holds && !child.isTextblock;
    });
    return holds;
  };
  const words = new Map<ProseMirrorNode, ReadonlyMap<string, number>>();
  const wordsOf = (node: ProseMirrorNode) => {
    let counts = words.get(node);
    if (counts === undefined) {
      counts = countWords(node.textBetween(0, node.content.size, " ", " "));
      words.set(node, counts);
    }
    return counts;
  };
  const closeness = (old: ProseMirrorNode, next: ProseMirrorNode): number => {
    if (kept.has(old) || kept.has(next) || standIn(old) !== null) return 0;
    if (old.isTextblock !== next.isTextblock) return 0.01;
    if (wordsOf(old).size === 0 && wordsOf(next).size > 0) return 0.02;
    return (old.type === next.type ? 0.2 : 0.05) + likeness(wordsOf(old), wordsOf(next));
  };

  /** `node` with an id for every block in it that carries one, as the editor gives them. */
  const withNewIds = (node: ProseMirrorNode): ProseMirrorNode => {
    if (kept.has(node)) return node;
    // What a table's cells hold is part of the table and carries none.
    return carriesBlockId(node)
      ? node.type.create({ ...node.attrs, blockId: randomUuid() }, node.content)
      : node.type.create(node.attrs, childrenOf(node).map(withNewIds));
  };

  const place = (node: ProseMirrorNode): Placed => ({
    node: withNewIds(node),
    from: null,
    children: null,
  });

  const placeAll = (
    from: ReadonlyArray<ProseMirrorNode>,
    to: ReadonlyArray<ProseMirrorNode>,
    keepsEmptyLines: boolean,
  ): ReadonlyArray<Placed> => {
    const partners = alignTexts(from.map(keyOf), to.map(keyOf), (fromAt, toAt) =>
      closeness(from[fromAt]!, to[toAt]!),
    );
    const taken = new Set(partners);
    const placed: Array<Placed> = [];
    /** Empty lines, which Markdown leaves out, stay with the block before them. */
    const keepEmptyLines = (first: number) => {
      if (!keepsEmptyLines) return;
      for (const [step, old] of from.slice(first).entries()) {
        if (taken.has(first + step) || keyOf(old) !== emptyLine) return;
        placed.push({ node: old, from: old, children: null });
      }
    };
    if (to[0] !== undefined && keyOf(to[0]) !== emptyLine) keepEmptyLines(0);
    for (const [at, next] of to.entries()) {
      const partner = partners[at]!;
      if (partner === -1) {
        placed.push(place(next));
      } else {
        placed.push(merge(from[partner]!, next));
        keepEmptyLines(partner + 1);
      }
    }
    return placed;
  };

  const merge = (old: ProseMirrorNode, next: ProseMirrorNode): Placed => {
    if (keyOf(old) === keyOf(next)) return { node: old, from: old, children: null };
    let placed: Placed;
    if (old.isTextblock && next.isTextblock) placed = mergeText(old, next);
    else if (isTable(old) && isTable(next)) placed = mergeTable(old, next);
    else if (next.isTextblock || next.isLeaf || isTable(old) || isTable(next)) {
      placed = { ...place(next), from: old };
    } else {
      const children = placeAll(childrenOf(old), childrenOf(next), holdsEmptyLines(next));
      const attrs = old.type === next.type ? { ...old.attrs, ...saidAttrs(next) } : next.attrs;
      const node = next.type.create(
        attrs,
        children.map((child) => child.node),
      );
      placed = { node, from: old, children };
    }
    return placed.node.eq(old) ? { node: old, from: old, children: null } : placed;
  };

  /** A text block's words as the agent wrote them, with what Markdown did not say of the old ones. */
  const mergeText = (old: ProseMirrorNode, next: ProseMirrorNode): Placed => {
    const was = charactersOf(old);
    const wasPlaces = placesOfText(was.text);
    // What the agent was shown: the marks it left alone are the old ones, whatever they were.
    const [read] = parseAgentMarkdown(
      keyOf(old).replace(/^.*\n/, ""),
      agentDocSchema(),
      () => null,
    ).blocks;
    let shownBlock = read?.type === old.type ? read : old;
    let shown = charactersOf(shownBlock);
    let shownPlaces = placesOfText(shown.text);
    if (
      shownPlaces.length !== wasPlaces.length ||
      shownPlaces.some((shownAt, at) => shown.text[shownAt] !== was.text[wasPlaces[at]!])
    ) {
      [shownBlock, shown, shownPlaces] = [old, was, wasPlaces];
    }
    const wasAt = new Map(shownPlaces.map((shownAt, at) => [shownAt, wasPlaces[at]!]));

    const is = charactersOf(next);
    const marks = [...is.marks];
    const shownTokens = tokensOf(shown.text);
    const isTokens = tokensOf(is.text);
    const same = samePairs(
      shownTokens.map(({ text }) => text),
      isTokens.map(({ text }) => text),
    );
    let previous: Pair | null = null;
    let gapFrom = 0;
    for (const [shownIndex, isIndex] of same) {
      const token = shownTokens[shownIndex]!;
      const { at: isAt } = isTokens[isIndex]!;
      if (previous?.[0] === shownIndex - 1 && previous[1] === isIndex - 1) {
        // Two words that stayed side by side: a comment on both is on the space between them.
        const after = was.marks[wasAt.get(token.at)!]!;
        const both = marks[gapFrom - 1]!.filter((mark) => isComment(mark) && mark.isInSet(after));
        for (let at = gapFrom; at < isAt; at += 1) marks[at] = addMarks(marks[at]!, both);
      }
      for (let step = 0; step < token.text.length; step += 1) {
        const before = was.marks[wasAt.get(token.at + step)!]!;
        const own = is.marks[isAt + step]!;
        marks[isAt + step] = sameMarks(shown.marks[token.at + step]!, own)
          ? before
          : addMarks(own, before.filter(isComment));
      }
      previous = [shownIndex, isIndex];
      gapFrom = isAt + token.text.length;
    }

    const content: Array<ProseMirrorNode> = [];
    let from = 0;
    const endRun = (to: number) => {
      if (to > from) {
        const own = next.type.allowedMarks(marks[from]!);
        content.push(agentDocSchema().text(is.text.slice(from, to), own));
      }
      from = to;
    };
    for (let at = 0; at < is.text.length; at += 1) {
      const lineBreak = is.breaks.get(at);
      if (lineBreak !== undefined) {
        endRun(at);
        content.push(lineBreak);
        from = at + 1;
      } else if (at > from && !sameMarks(marks[at]!, marks[from]!)) {
        endRun(at);
      }
    }
    endRun(is.text.length);

    const isSameKind = old.type === next.type;
    const attrs: Record<string, unknown> = { ...next.attrs, blockId: old.attrs["blockId"] };
    if (!isSameKind && attrs["blockId"] === null) attrs["blockId"] = randomUuid();
    if (isSameKind && shownBlock.attrs["language"] === next.attrs["language"]) {
      if ("language" in attrs) attrs["language"] = old.attrs["language"];
    }
    return { node: next.type.create(attrs, content), from: old, children: null };
  };

  const mergeTable = (old: ProseMirrorNode, next: ProseMirrorNode): Placed => {
    const was = docTableTexts(old);
    const is = docTableTexts(next);
    const oldRows = childrenOf(old);
    // A table without a heading row is shown with an empty one.
    const addsNoHeading =
      !was.hasHeading && next.childCount > 1 && is.rows[0]!.every((text) => text === "");
    const top = addsNoHeading ? 1 : 0;
    const rows = childrenOf(next).slice(top);
    const texts = is.rows.slice(top);

    const columns = pairColumns(was, is);
    const columnsInOrder = placesInOrder(was.rows[0]!.length, columns);
    const columnWidths = childrenOf(oldRows[0]!).map((cell): unknown => cell.attrs["colwidth"]);

    // The two heading rows go together, and no heading with a row below one.
    const heads = was.hasHeading ? 1 : 0;
    const nextHeads = addsNoHeading ? 0 : 1;
    // Rows are told by the columns they had before: a new one says nothing of which is which.
    const shared = [...columns.entries()].filter(([, oldColumn]) => oldColumn !== -1);
    const partners = [
      ...Array.from({ length: nextHeads }, () => heads - 1),
      ...pairRows(
        was.rows.slice(heads).map((cells) => shared.map(([, at]) => cells[at]!).join("\n")),
        texts.slice(nextHeads).map((cells) => shared.map(([at]) => cells[at]!).join("\n")),
      ).map((at) => (at === -1 ? -1 : at + heads)),
    ];
    const rowsInOrder = placesInOrder(oldRows.length, partners);

    const children = rows.map((row, rowAt): Placed => {
      const partner = partners[rowAt]!;
      const oldRow = oldRows[partner] ?? null;
      const isRowHere = rowsInOrder.has(rowAt);
      const cells = childrenOf(row).map((cell, column): Placed => {
        const oldColumn = columns[column]!;
        const oldCell = oldRow !== null && oldColumn !== -1 ? oldRow.child(oldColumn) : null;
        const align: unknown =
          oldCell !== null && was.alignments[oldColumn] === is.alignments[column]
            ? oldCell.attrs["align"]
            : is.alignments[column];
        const colwidth = columnWidths[oldColumn] ?? null;
        const type = oldCell?.type ?? cell.type;
        if (oldCell === null) {
          const node = type.create({ ...cell.attrs, align, colwidth }, cell.content);
          return { node, from: null, children: null };
        }
        const isSame = was.rows[partner]![oldColumn] === texts[rowAt]![column];
        const lines = isSame
          ? childrenOf(oldCell).map((line): Placed => ({ node: line, from: line, children: null }))
          : placeAll(childrenOf(oldCell), linesOf(cell, oldCell.childCount > 1), false).map(
              withoutNewId,
            );
        const node = type.create(
          { ...oldCell.attrs, align, colwidth },
          lines.map((line) => line.node),
        );
        // One that moved is written anew, as Yjs moves nothing.
        if (!isRowHere || !columnsInOrder.has(column)) return { node, from: null, children: null };
        return node.eq(oldCell)
          ? { node: oldCell, from: oldCell, children: null }
          : { node, from: oldCell, children: lines };
      });
      const node = row.type.create(
        oldRow?.attrs ?? row.attrs,
        cells.map((cell) => cell.node),
      );
      if (!isRowHere) return { node, from: null, children: null };
      return oldRow !== null && node.eq(oldRow)
        ? { node: oldRow, from: oldRow, children: null }
        : { node, from: oldRow, children: cells };
    });
    const node = old.type.create(
      old.attrs,
      children.map((row) => row.node),
    );
    return { node, from: old, children };
  };

  return placeAll(olds, nexts, false);
};

const sameMarks = (a: ReadonlyArray<Mark>, b: ReadonlyArray<Mark>): boolean =>
  a === b || (a.length === b.length && a.every((mark, at) => mark.eq(b[at]!)));

/** What Markdown says of a container itself. */
const saidAttrs = ({ type, attrs }: ProseMirrorNode): Readonly<Record<string, unknown>> =>
  type.name === "orderedList"
    ? { start: attrs["start"] }
    : type.name === "taskItem"
      ? { checked: attrs["checked"] }
      : {};

/** The paragraphs of a cell an agent wrote: a break stands for a new one where the cell had several. */
const linesOf = (cell: ProseMirrorNode, isSplit: boolean): ReadonlyArray<ProseMirrorNode> => {
  if (!isSplit) return childrenOf(cell);
  return childrenOf(cell).flatMap((paragraph) => {
    const lines: Array<Array<ProseMirrorNode>> = [[]];
    paragraph.forEach((child) => {
      if (child.type.name === "hardBreak") lines.push([]);
      else lines.at(-1)!.push(child);
    });
    return lines.map((line) => paragraph.type.create(null, line));
  });
};

const withoutNewId = (line: Placed): Placed =>
  line.from !== null
    ? line
    : {
        ...line,
        node: line.node.type.create({ ...line.node.attrs, blockId: null }, line.node.content),
      };

const jsonOf = (node: ProseMirrorNode) => JSON.stringify(node.toJSON());

/**
 * How `node`, a state the block once had, takes the place of `from`: the
 * result is `node` to the letter, and what the two share is left alone.
 */
export const placeExactly = (from: ProseMirrorNode, node: ProseMirrorNode): Placed => {
  if (from.eq(node)) return { node: from, from, children: null };
  if (from.type !== node.type || node.isTextblock || node.isLeaf) {
    return { node, from, children: null };
  }
  const olds = childrenOf(from);
  const nexts = childrenOf(node);
  const partners = alignTexts(olds.map(jsonOf), nexts.map(jsonOf), (oldAt, nextAt) =>
    olds[oldAt]!.type === nexts[nextAt]!.type
      ? 0.1 + likeness(countWords(olds[oldAt]!.textContent), countWords(nexts[nextAt]!.textContent))
      : 0,
  );
  const children = nexts.map((child, at) => {
    const old = olds[partners[at]!];
    return old === undefined
      ? { node: child, from: null, children: null }
      : placeExactly(old, child);
  });
  return { node, from, children };
};
