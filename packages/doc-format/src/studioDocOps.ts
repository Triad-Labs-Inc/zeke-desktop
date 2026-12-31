import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { normalizeDocTitle } from "@zeke/shared/docRules";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import {
  studioMaxDocBlockLength,
  studioMaxDocMarkdownLength,
} from "@zeke/shared/studioDocumentContracts";
import { isWellFormedText } from "@zeke/shared/wellFormedText";
import * as Y from "yjs";
import { agentTitleConflict } from "./agentTitle.ts";
import { decodeYDocFromUpdate } from "./docReading.ts";
import { docYjsFragmentName } from "./docSchema.ts";
import { docBlockAddress, type MarkdownLeftOut, parseAgentMarkdown } from "./markdownParse.ts";
import type { SeenByVersions } from "./spaceAgentCalls.ts";
import { applyDocPlan, type DocPlan } from "./studioDocApply.ts";
import {
  describeDocBlock,
  docBlockLength,
  docPageLength,
  type StudioDocBlock,
  type StudioDocState,
} from "./studioDocBlocks.ts";
import {
  agentDocSchema,
  docBlockMark,
  type DocModel,
  type DocModelBlock,
  docOutlineMark,
  type DocPart,
  elementId,
  elementsOf,
  readDocModel,
} from "./studioDocModel.ts";
import type { StudioDocChanges } from "./studioDocRunChanges.ts";
import { plainId } from "./versionedIds.ts";

/**
 * An agent's edits of a private doc: a list of plain operations applied to
 * the doc as it is now, all of them or none. A block no operation names is
 * never written to, so nothing Markdown cannot say is lost there.
 */

export type StudioDocOp =
  /** `blocks` stand one after another; `markdown` takes their place. */
  | {
      readonly op: "replace_blocks";
      readonly blocks: ReadonlyArray<string>;
      readonly markdown: string;
    }
  /**
   * After the block `after`, or before all others when it is `null`. After
   * one that the same call deletes or replaces: where it was, or after all
   * that takes its place.
   */
  | { readonly op: "insert_blocks"; readonly after: string | null; readonly markdown: string }
  /** Blocks; or parts of blocks that the same call replaces, which then need not be written back. */
  | { readonly op: "delete_blocks"; readonly blocks: ReadonlyArray<string> }
  | { readonly op: "set_title"; readonly title: string };

export const maxDocOps = 200;
const maxBlocksNamed = 2_000;
const maxProblems = 20;
/** The blocks one refusal shows, and the lines it repeats for one block. */
const maxBlocksShown = 60;
const maxLinesShown = 3;
/** Each new block is an element of its own: many thousands at once hold up the thread that writes them. */
export const maxNewDocBlocks = 5_000;
/** Kept free for the person: past it their window takes no more either. */
export const docCapacityBytes = docMaxEncodedBytes - 30_000;

/** What the agent last saw. */
export interface StudioDocSeen {
  /** `null` while it has not seen it. */
  readonly title: string | null;
  /** Each block's `mark`, by its id. One that is gone since may still be among them. */
  readonly blocks: ReadonlyMap<string, string>;
  /** The doc's `outline`, and the ids of the blocks it was shown while that was the outline. */
  readonly outline?: { readonly mark: string; readonly shownIds: ReadonlySet<string> } | null;
}

export interface StudioDocOpProblem {
  /** Which operation, counted from 0; `null` for the list itself or the doc as a whole. */
  readonly index: number | null;
  readonly op: string | null;
  readonly code: "invalid_payload" | "limit_exceeded" | "not_found" | "version_conflict";
  readonly message: string;
}

export type StudioDocOpsAnswer =
  | {
      readonly ok: true;
      /** The doc after the change, in full. */
      readonly doc: StudioDocState;
      /** Only what changed, for a doc that is open elsewhere. */
      readonly change: Uint8Array;
      readonly changes: StudioDocChanges;
      /** What the Markdown held that a doc shows only the words of. */
      readonly leftOut: Readonly<MarkdownLeftOut>;
      /** The comments whose words are gone. */
      readonly lostCommentIds: ReadonlyArray<string>;
      /** The doc's `outline` before the change and after it. */
      readonly outline: { readonly before: string; readonly after: string };
    }
  | {
      readonly ok: false;
      readonly problems: ReadonlyArray<StudioDocOpProblem>;
      /** The blocks the problems are about, as they are now. */
      readonly blocks: ReadonlyArray<StudioDocBlock>;
    };

class OpProblem extends Error {
  readonly code: StudioDocOpProblem["code"];
  readonly blocks: ReadonlyArray<DocModelBlock>;
  constructor(
    code: StudioDocOpProblem["code"],
    message: string,
    blocks: ReadonlyArray<DocModelBlock> = [],
  ) {
    super(message);
    this.code = code;
    this.blocks = blocks;
  }
}
const wrong = (message: string, blocks: ReadonlyArray<DocModelBlock> = []) =>
  new OpProblem("invalid_payload", message, blocks);

const opFields: Readonly<Record<StudioDocOp["op"], ReadonlyArray<string>>> = {
  replace_blocks: ["blocks", "markdown"],
  insert_blocks: ["after", "markdown"],
  delete_blocks: ["blocks"],
  set_title: ["title"],
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readOp = (raw: unknown): StudioDocOp => {
  const name = isRecord(raw) ? raw["op"] : undefined;
  if (!isRecord(raw) || typeof name !== "string" || !Object.hasOwn(opFields, name)) {
    throw wrong(
      `An operation is an object whose op is one of ${Object.keys(opFields).join(", ")}.`,
    );
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- checked just above
  const op = name as StudioDocOp["op"];
  const unknown = Object.keys(raw).find((key) => key !== "op" && !opFields[op].includes(key));
  if (unknown !== undefined) {
    throw wrong(
      `${op} has no ${JSON.stringify(unknown.slice(0, 40))}. It takes ${opFields[op].join(", ")}.`,
    );
  }
  const textOf = (key: string): string => {
    const value = raw[key];
    if (typeof value !== "string" || !isWellFormedText(value) || value.includes("\0")) {
      throw wrong(`${op} needs ${key}, a text.`);
    }
    return value;
  };
  const markdownOf = (): string => {
    const markdown = textOf("markdown");
    if (markdown.trim() === "") throw wrong(`${op} needs markdown that says something.`);
    return markdown;
  };
  const blocksOf = (): ReadonlyArray<string> => {
    const ids = raw["blocks"];
    if (
      !Array.isArray(ids) ||
      ids.length === 0 ||
      ids.length > maxBlocksNamed ||
      !ids.every((id): id is string => typeof id === "string")
    ) {
      throw wrong(`${op} needs blocks, a list of 1 to ${maxBlocksNamed} block ids.`);
    }
    return ids;
  };
  switch (op) {
    case "replace_blocks":
      return { op, blocks: blocksOf(), markdown: markdownOf() };
    case "insert_blocks": {
      const after = raw["after"];
      if (after !== null && typeof after !== "string") {
        throw wrong("insert_blocks needs after: a block's id, or null for the start of the doc.");
      }
      return { op, after, markdown: markdownOf() };
    }
    case "delete_blocks":
      return { op, blocks: blocksOf() };
    default: {
      const title = normalizeDocTitle(textOf("title"));
      if (title === null || title === "") {
        throw wrong("set_title needs a title of 1 to 200 characters.");
      }
      return { op, title };
    }
  }
};

const linesOf = (parts: ReadonlyArray<DocPart>): string => {
  const lines = parts.slice(0, maxLinesShown).map(({ line }) => line);
  const others = parts.length - lines.length;
  return [...lines, ...(others === 0 ? [] : [`${others} more`])].join(" and ");
};

/** `blocks` as they are now, in full while `room` lasts and then by their ids alone. */
const describeWithin = (
  room: number,
  blocks: ReadonlyArray<DocModelBlock>,
): ReadonlyArray<StudioDocBlock> => {
  let left = room;
  return blocks.map((block) => {
    const described = describeDocBlock(block, left);
    left -= described.parts.reduce((sum, { text }) => sum + text.length, described.markdown.length);
    return described;
  });
};

/** How many text blocks and the like `node` brings; what is the doc's own already is one. */
const countBlocks = (node: ProseMirrorNode, own: ReadonlyMap<ProseMirrorNode, string>): number => {
  if (node.isTextblock || node.isLeaf || own.has(node)) return 1;
  let count = 0;
  node.forEach((child) => {
    count += countBlocks(child, own);
  });
  return count;
};

/** Checks `ops` against the doc and works out what they make of it; writes nothing. */
const planOps = (
  model: DocModel,
  title: string,
  ops: ReadonlyArray<readonly [index: number, op: StudioDocOp]>,
  seen: StudioDocSeen,
  { isInSpace, isVersioned }: { readonly isInSpace: boolean; readonly isVersioned: boolean },
  attempt: (index: number, op: StudioDocOp, work: () => void) => void,
): DocPlan => {
  const { blocks, find } = model;
  /** The block a line of Markdown says it stands for. */
  const namedIn = (id: string) => (isVersioned ? plainId(id) : id);
  const plan: DocPlan = {
    title: null,
    runs: new Map(),
    inserts: new Map(),
    gone: new Set(),
    kept: new Set(),
    leftOut: { pictures: 0, links: false, tables: false },
  };
  const checkSeen = (at: number) => {
    const block = blocks[at]!;
    const mark = seen.blocks.get(block.id);
    if (mark === docBlockMark(block.node)) return;
    const length = docBlockLength(block);
    if (length > studioMaxDocBlockLength) {
      throw new OpProblem(
        "limit_exceeded",
        `Block ${block.id} has ${length} characters, too many to read in full, so it can't be rewritten, moved or deleted here. New text can go before or after it with insert_blocks.`,
      );
    }
    const what =
      mark === undefined
        ? `There is no record of you reading block ${block.id} in full.`
        : `Block ${block.id} changed since you read it.`;
    throw new OpProblem(
      "version_conflict",
      `${what} It is shown here as it is now, but that does not count as reading it: read it by its id, and if the operation still makes sense, send it again.`,
      [block],
    );
  };
  const need = (id: string) => {
    const found = find(id);
    if (found !== null) return found;
    throw new OpProblem(
      "not_found",
      `The doc has no block ${JSON.stringify(id.slice(0, 40))}. One you read before was deleted, moved or turned into another kind since. Read the doc again.`,
    );
  };
  const isWhole = ({ node, at }: { readonly node: ProseMirrorNode; readonly at: number }) =>
    blocks[at]!.node === node;

  // First which blocks are replaced and deleted, since what the Markdown may leave out hangs on it.
  /** The first and last of the blocks each is replaced together with. */
  const replaced = new Map<number, { readonly first: number; readonly last: number }>();
  const deleted = new Set<string>();
  for (const [index, op] of ops) {
    attempt(index, op, () => {
      if (op.op === "set_title") {
        if (plan.title !== null) throw wrong("Only one set_title at once.");
        const conflict = agentTitleConflict(title, op.title, seen.title, "doc", { isInSpace });
        if (conflict !== null) throw new OpProblem("version_conflict", conflict);
        plan.title = op.title;
      } else if (op.op === "replace_blocks") {
        const places = op.blocks.map((id) => {
          const found = need(id);
          if (!isWhole(found)) {
            throw wrong(`${id} is a part of block ${blocks[found.at]!.id}: replace that one.`);
          }
          return found.at;
        });
        const between = blocks
          .slice(places[0], places.at(-1)! + 1)
          .filter(({ id }) => !op.blocks.includes(id) && !seen.blocks.has(id));
        if (between.length > 0) {
          throw new OpProblem(
            "version_conflict",
            "Something stands between these blocks that there is no record of you reading. It is shown here: read it by its id and name it too, or change the blocks around it one by one.",
            between.slice(0, maxProblems),
          );
        }
        if (places.some((at, step) => at !== places[0]! + step)) {
          throw wrong(
            "The blocks of one replace_blocks must stand one after another, in the order of the doc.",
          );
        }
        for (const at of places) {
          if (replaced.has(at)) throw wrong(`Block ${blocks[at]!.id} is replaced twice.`);
          replaced.set(at, { first: places[0]!, last: places.at(-1)! });
          checkSeen(at);
        }
      } else if (op.op === "delete_blocks") {
        for (const id of op.blocks) {
          const found = need(id);
          if (deleted.has(id)) throw wrong(`${id} is deleted twice.`);
          deleted.add(id);
          checkSeen(found.at);
          if (isWhole(found)) plan.gone.add(found.at);
        }
      } else if (op.after !== null) {
        const found = need(op.after);
        if (!isWhole(found)) {
          throw wrong(`${op.after} is a part of block ${blocks[found.at]!.id}: name that one.`);
        }
      }
    });
  }

  /** The ids of the blocks and parts the Markdown puts somewhere, each with the operation that does. */
  const used = new Map<string, number>();
  let newBlocks = 0;
  const parse = (index: number, markdown: string): ReadonlyArray<ProseMirrorNode> => {
    const named = new Map<ProseMirrorNode, string>();
    const {
      blocks: nodes,
      leftOut,
      misplaced,
      wideRows,
    } = parseAgentMarkdown(markdown, agentDocSchema(), (given) => {
      const id = namedIn(given);
      const node = find(id)?.node ?? null;
      if (node !== null) {
        if (named.has(node) || used.has(id)) throw wrong(`${id} is put in two places.`);
        named.set(node, id);
      }
      return node;
    });
    const [address] = misplaced;
    if (address !== undefined) {
      need(namedIn(address.slice(docBlockAddress("").length)));
      throw wrong(`![](${address}) must be the whole of a line of its own.`);
    }
    const [row] = wideRows;
    if (row !== undefined) {
      throw wrong(
        `The table row ${JSON.stringify(row.trim().slice(0, 120))} has more cells than its heading. Write a bar inside a cell as \\|, or give the column a heading.`,
      );
    }
    newBlocks += nodes.reduce((sum, node) => sum + countBlocks(node, named), 0);
    if (newBlocks > maxNewDocBlocks) {
      throw new OpProblem(
        "limit_exceeded",
        `At most ${maxNewDocBlocks} new blocks at once: send the rest after.`,
      );
    }
    for (const id of named.values()) used.set(id, index);
    for (const [node, id] of named) {
      const found = need(id);
      const block = blocks[found.at]!;
      const other = isWhole(found)
        ? block.shown.parts.find(
            (part) => part.id !== id && (used.has(part.id) || deleted.has(part.id)),
          )
        : used.has(block.id)
          ? block
          : undefined;
      if (other !== undefined) {
        const [whole, part] = isWhole(found) ? [id, other.id] : [other.id, id];
        throw wrong(
          `${whole} goes in whole by its own line, with ${part} in it: leave ${part} out of this call, or write the block out.`,
        );
      }
      plan.kept.add(node);
      if (!replaced.has(found.at)) {
        if (!isWhole(found)) {
          throw wrong(
            `${id} is a part of block ${blocks[found.at]!.id}: to move it out, replace that block in the same call.`,
          );
        }
        checkSeen(found.at);
        plan.gone.add(found.at);
      }
    }
    plan.leftOut.links ||= leftOut.links;
    plan.leftOut.pictures += leftOut.pictures;
    plan.leftOut.tables ||= leftOut.tables;
    if (nodes.length === 0) throw wrong("The markdown holds nothing a doc can show.");
    return nodes;
  };

  for (const [index, op] of ops) {
    if (op.op !== "replace_blocks" && op.op !== "insert_blocks") continue;
    attempt(index, op, () => {
      const nodes = parse(index, op.markdown);
      if (op.op === "replace_blocks") {
        plan.runs.set(need(op.blocks[0]!).at, { count: op.blocks.length, nodes });
      } else {
        const at = op.after === null ? -1 : need(op.after).at;
        plan.inserts.set(at, [...(plan.inserts.get(at) ?? []), ...nodes]);
      }
    });
  }

  for (const [index, op] of ops) {
    attempt(index, op, () => {
      if (op.op === "replace_blocks") {
        for (const id of op.blocks) {
          const block = blocks[need(id).at]!;
          if (used.has(id)) continue;
          if (deleted.has(id)) throw wrong(`Block ${id} is both replaced and deleted.`);
          const { shown } = block;
          const left = shown.parts.filter((part) => !used.has(part.id) && !deleted.has(part.id));
          if (left.length > 0) {
            throw wrong(
              shown.isPart
                ? `Block ${id} is a ${shown.parts[0]!.kind} and cannot be rewritten: keep its line ${shown.markdown} in the markdown, or use delete_blocks.`
                : `The markdown leaves out ${linesOf(left)}: keep that line, or name it in delete_blocks.`,
              [block],
            );
          }
        }
      } else if (op.op === "insert_blocks" && op.after !== null) {
        const { node, at } = need(op.after);
        const run = replaced.get(at);
        if (run !== undefined && at !== run.last) {
          throw wrong(
            `Block ${op.after} is replaced together with the blocks after it: put this text into the markdown of that replace_blocks, or insert it after ${blocks[run.last]!.id}.`,
          );
        }
        // Its own line may be in this very text, or the last of what replaces it.
        if (
          (used.get(op.after) ?? index) !== index &&
          (run === undefined || plan.runs.get(run.first)?.nodes.at(-1) !== node)
        ) {
          throw wrong(
            `Block ${op.after} is put elsewhere by its own line: put this text after that line, in the same markdown.`,
          );
        }
      } else if (op.op === "delete_blocks") {
        for (const id of op.blocks) {
          const found = need(id);
          if (!isWhole(found) && !replaced.has(found.at)) {
            throw wrong(
              `${id} is a part of block ${blocks[found.at]!.id}: to delete it, replace that block without it in the same call.`,
            );
          }
        }
      }
    });
  }
  return plan;
};

/**
 * Applies `ops`, from an agent, to `doc`: all of them, or none and why.
 * Every id is of the doc as it is before the first of them. `seen` is what
 * the agent last read: an operation on a block that is no longer so is
 * refused, with the block as it is now. Text may go in after any block that
 * is still there. With `isInSpace` no answer tells a title it did not read, and
 * with `isVersioned` the lines of Markdown may name a block with its version.
 * Throws on a doc the schema cannot read.
 */
export const applyStudioDocOps = (
  doc: StudioDocState,
  ops: unknown,
  seen: StudioDocSeen,
  {
    isInSpace = false,
    isVersioned = false,
  }: { readonly isInSpace?: boolean; readonly isVersioned?: SeenByVersions } = {},
): StudioDocOpsAnswer => {
  const whole = (code: StudioDocOpProblem["code"], message: string): StudioDocOpsAnswer => ({
    ok: false,
    problems: [{ index: null, op: null, code, message }],
    blocks: [],
  });
  if (!Array.isArray(ops) || ops.length === 0) {
    return whole("invalid_payload", "The operations must be a list with at least one of them.");
  }
  if (ops.length > maxDocOps) {
    return whole("limit_exceeded", `At most ${maxDocOps} operations at once; send the rest after.`);
  }

  const problems: Array<StudioDocOpProblem> = [];
  const shown = new Map<string, DocModelBlock>();
  const attempt = (index: number, op: string | null, work: () => void) => {
    if (problems.length >= maxProblems || problems.some((problem) => problem.index === index)) {
      return;
    }
    try {
      work();
    } catch (error) {
      if (!(error instanceof OpProblem)) throw error;
      problems.push({ index, op, code: error.code, message: error.message });
      for (const block of error.blocks) shown.set(block.id, block);
    }
  };
  const refusal = (): StudioDocOpsAnswer => ({
    ok: false,
    problems: [...problems].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)),
    blocks: describeWithin(docPageLength, [...shown.values()].slice(0, maxBlocksShown)),
  });

  const read: Array<readonly [number, StudioDocOp]> = [];
  for (const [index, raw] of (ops as ReadonlyArray<unknown>).entries()) {
    const name = isRecord(raw) && typeof raw["op"] === "string" ? raw["op"].slice(0, 40) : null;
    attempt(index, name, () => read.push([index, readOp(raw)]));
  }
  if (problems.length > 0) return refusal();
  const length = read.reduce((sum, [, op]) => sum + ("markdown" in op ? op.markdown.length : 0), 0);
  if (length > studioMaxDocMarkdownLength) {
    return whole(
      "limit_exceeded",
      `One call takes at most ${studioMaxDocMarkdownLength} characters of markdown, and this has ${length}. Send it in parts, each inserted after the last block of the one before.`,
    );
  }

  const ydoc = decodeYDocFromUpdate(doc.update);
  try {
    const model = readDocModel(ydoc);
    const plan = planOps(
      model,
      doc.title,
      read,
      seen,
      { isInSpace, isVersioned },
      (index, op, work) => attempt(index, op.op, work),
    );
    if (problems.length > 0) return refusal();

    const before = Y.encodeStateVector(ydoc);
    const { blocks, lostCommentIds } = applyDocPlan(ydoc, model, plan);
    const update = Y.encodeStateAsUpdate(ydoc);
    if (update.byteLength > docCapacityBytes && update.byteLength > doc.update.byteLength) {
      return whole(
        "limit_exceeded",
        "The doc has no room for this. Delete something first, or use a new doc.",
      );
    }
    const title = plan.title ?? doc.title;
    return {
      ok: true,
      doc: { title, update },
      change: Y.encodeStateAsUpdate(ydoc, before),
      changes: {
        version: 1,
        title: title === doc.title ? null : { before: doc.title, after: title },
        blocks,
      },
      leftOut: plan.leftOut,
      lostCommentIds,
      outline: {
        before: docOutlineMark(model.blocks.map(({ id }) => id)),
        after: docOutlineMark(elementsOf(ydoc.getXmlFragment(docYjsFragmentName)).map(elementId)),
      },
    };
  } catch (error) {
    // Yjs overflows the stack on a block of some hundred thousand parts.
    if (!(error instanceof RangeError)) throw error;
    return whole("limit_exceeded", "This is too much for one doc. Send less at once.");
  } finally {
    ydoc.destroy();
  }
};

/** What an agent has not seen of a doc that is to give way to an earlier state of it. */
export interface StudioDocUnseen {
  /** The first blocks that are not as it saw them. */
  readonly blocks: ReadonlyArray<StudioDocBlock>;
  /** Whether it was shown every block there is, with none gone, new or moved since. */
  readonly isOutlineSeen: boolean;
  /**
   * Whether the doc holds just what the earlier state does, so that nothing
   * would change: its comments and the ids of its blocks too, which a block's
   * mark leaves out and going back would replace.
   */
  readonly isSame: boolean;
}

/**
 * What of `doc` is not as `seen` has it, which bringing back `earlier` would
 * undo unread: a block written since, and also one deleted or moved since. A
 * block too large to be read does not count when `earlier` holds the same.
 * Throws on a doc the schema cannot read.
 */
export const unseenStudioDocBlocks = (
  doc: StudioDocState,
  seen: StudioDocSeen,
  earlier: Uint8Array,
): StudioDocUnseen => {
  const ydoc = decodeYDocFromUpdate(doc.update);
  const before = decodeYDocFromUpdate(earlier);
  try {
    const { blocks } = readDocModel(ydoc);
    const marks = blocks.map(({ node }) => docBlockMark(node));
    const earlierNodes = readDocModel(before).blocks.map(({ node }) => node);
    const kept = new Set(earlierNodes.map(docBlockMark));
    const unseen = blocks.filter(
      (block, at) =>
        seen.blocks.get(block.id) !== marks[at] &&
        !(kept.has(marks[at]!) && docBlockLength(block) > studioMaxDocBlockLength),
    );
    const { outline } = seen;
    return {
      blocks: describeWithin(docPageLength, unseen.slice(0, maxBlocksShown)),
      isOutlineSeen:
        outline?.mark === docOutlineMark(blocks.map(({ id }) => id)) &&
        blocks.every(({ id }) => outline.shownIds.has(id)),
      isSame:
        blocks.length === earlierNodes.length &&
        blocks.every(({ node }, at) => node.eq(earlierNodes[at]!)),
    };
  } finally {
    ydoc.destroy();
    before.destroy();
  }
};
