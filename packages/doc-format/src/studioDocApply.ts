import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import * as Y from "yjs";
import { readProseMirrorNodeOf } from "./docReading.ts";
import { docYjsFragmentName } from "./docSchema.ts";
import type { MarkdownLeftOut } from "./markdownParse.ts";
import { randomUuid } from "./randomUuid.ts";
import { placeBlocks, type Placed } from "./studioDocCarry.ts";
import {
  agentDocSchema,
  commentIdsIn,
  type DocModel,
  type DocModelBlock,
  elementId,
} from "./studioDocModel.ts";
import type { StudioDocBlockChange } from "./studioDocRunChanges.ts";
import { DocWriter } from "./studioDocWriter.ts";

/** What an agent's operations make of a doc's blocks, each named by its place, before anything is written. */
export interface DocPlan {
  title: string | null;
  /** What replaces the blocks from the key on, `count` of them. */
  readonly runs: Map<
    number,
    { readonly count: number; readonly nodes: ReadonlyArray<ProseMirrorNode> }
  >;
  /** What goes after the block at the key; -1 for the start. */
  readonly inserts: Map<number, Array<ProseMirrorNode>>;
  /** Blocks deleted, or moved elsewhere. */
  readonly gone: Set<number>;
  /** The doc's own blocks and parts among the new ones. */
  readonly kept: Set<ProseMirrorNode>;
  readonly leftOut: MarkdownLeftOut;
}

/** Blocks standing together that change, and what becomes of them. */
interface Segment {
  readonly olds: ReadonlyArray<DocModelBlock>;
  readonly placed: ReadonlyArray<Placed>;
}

/** The blocks that stay as they are, and between them what changes, in order. */
const segmentsOf = (
  { blocks, standIn }: DocModel,
  { runs, inserts, gone, kept }: DocPlan,
): ReadonlyArray<DocModelBlock | Segment> => {
  const all: Array<DocModelBlock | Segment> = [];
  const insertAfter = (at: number) => {
    const nodes = inserts.get(at);
    if (nodes !== undefined) {
      all.push({ olds: [], placed: placeBlocks([], nodes, { standIn, kept }) });
    }
  };
  insertAfter(-1);
  for (let at = 0; at < blocks.length;) {
    const run = runs.get(at);
    const count = run?.count ?? 1;
    const olds = blocks.slice(at, at + count);
    if (run !== undefined) {
      const was = olds.map(({ node }) => node);
      all.push({ olds, placed: placeBlocks(was, run.nodes, { standIn, kept }) });
    } else {
      all.push(gone.has(at) ? { olds, placed: [] } : olds[0]!);
    }
    for (let step = 0; step < count; step += 1) insertAfter(at + step);
    at += count;
  }
  if (all.length > 0 && all.every((each) => "placed" in each && each.placed.length === 0)) {
    // A doc is never without a block.
    const node = agentDocSchema().node("paragraph", { blockId: randomUuid() });
    all.push({ olds: [], placed: [{ node, from: null, children: null }] });
  }
  return all;
};

/** A block of the doc after the change; `placed` is `null` for one that was not touched. */
interface Row {
  readonly id: string;
  readonly element: Y.XmlElement;
  readonly placed: Placed | null;
}

/** The doc's own blocks and parts in `placed` that were not in the block it takes the place of. */
const takenBy = (
  { node, from }: Placed,
  isOwn: (node: ProseMirrorNode) => boolean,
): ReadonlyArray<ProseMirrorNode> => {
  const taken: Array<ProseMirrorNode> = [];
  const before = new Set<ProseMirrorNode>();
  from?.descendants((child) => {
    before.add(child);
  });
  const visit = (child: ProseMirrorNode) => {
    if (child === from || before.has(child)) return;
    if (isOwn(child)) taken.push(child);
    else if (!child.isTextblock) child.forEach(visit);
  };
  visit(node);
  return taken;
};

/**
 * What changed, for the record: `rows` is the doc as it is now, and `gone`
 * holds each block that is no longer where it was, by the row it stood before.
 * `touched` are the blocks that were changed, moved or deleted.
 */
const recordOf = (
  touched: ReadonlyArray<DocModelBlock>,
  rows: ReadonlyArray<Row>,
  gone: ReadonlyMap<number, ReadonlyArray<DocModelBlock>>,
): ReadonlyArray<StudioDocBlockChange> => {
  const ownerOf = new Map<ProseMirrorNode, DocModelBlock>();
  for (const block of touched) {
    ownerOf.set(block.node, block);
    block.node.descendants((child) => {
      ownerOf.set(child, block);
    });
  }
  const jsonOf = ({ element }: Row): unknown => readProseMirrorNodeOf(element).toJSON();

  const left = new Set([...gone.values()].flat());
  const moved = new Map<DocModelBlock, Row>();
  const tied = new Set<string>();
  for (const row of rows) {
    const { id, placed } = row;
    if (placed === null) continue;
    const owner = placed.from === null ? ownerOf.get(placed.node) : undefined;
    if (owner !== undefined && owner.node === placed.node && left.has(owner)) {
      moved.set(owner, row);
      continue;
    }
    for (const node of takenBy(placed, (own) => ownerOf.has(own))) {
      tied.add(id);
      tied.add(ownerOf.get(node)!.id);
    }
  }
  const tie = (...ids: ReadonlyArray<string>) =>
    ids.some((id) => tied.has(id)) ? ({ isTied: true } as const) : {};

  const movedRows = new Set(moved.values());
  /** What is above and below, but for moved blocks: taken back, those are elsewhere. */
  const placeBetween = (aboveAt: number, belowAt: number) => {
    let [above, below] = [aboveAt, belowAt];
    while (above >= 0 && movedRows.has(rows[above]!)) above -= 1;
    while (below < rows.length && movedRows.has(rows[below]!)) below += 1;
    return { above: rows[above]?.id ?? null, below: rows[below]?.id ?? null };
  };

  const changes: Array<StudioDocBlockChange> = [];
  for (let at = 0; at <= rows.length; at += 1) {
    for (const block of gone.get(at) ?? []) {
      const { id: wasId } = block;
      const before: unknown = block.node.toJSON();
      const place = placeBetween(at - 1, at);
      const row = moved.get(block);
      changes.push(
        row === undefined
          ? { kind: "removed", wasId, before, place, ...tie(wasId) }
          : { kind: "moved", id: row.id, wasId, before, after: jsonOf(row), place },
      );
    }
    const row = rows[at];
    if (row === undefined || row.placed === null || movedRows.has(row)) continue;
    const { id, placed } = row;
    if (placed.from === placed.node) continue;
    const place = placeBetween(at - 1, at + 1);
    if (placed.from === null) {
      changes.push({ kind: "added", id, after: jsonOf(row), place, ...tie(id) });
    } else {
      const { id: wasId } = ownerOf.get(placed.from)!;
      const before: unknown = placed.from.toJSON();
      changes.push({
        kind: "changed",
        id,
        wasId,
        before,
        after: jsonOf(row),
        place,
        ...tie(id, wasId),
      });
    }
  }
  return changes;
};

/** Writes `plan` into `ydoc`, which `model` was read from, and says what that changed. */
export const applyDocPlan = (
  ydoc: Y.Doc,
  model: DocModel,
  plan: DocPlan,
): {
  readonly blocks: ReadonlyArray<StudioDocBlockChange>;
  readonly lostCommentIds: ReadonlyArray<string>;
} => {
  const segments = segmentsOf(model, plan);
  const fragment = ydoc.getXmlFragment(docYjsFragmentName);
  const writer = new DocWriter(ydoc, model.elementOf);
  const rows: Array<Row> = [];
  const gone = new Map<number, Array<DocModelBlock>>();
  ydoc.transact(() => {
    for (const segment of segments) {
      if ("id" in segment) {
        rows.push({ id: segment.id, element: segment.element, placed: null });
        continue;
      }
      const { olds, placed } = segment;
      const start = rows.length;
      const elements = writer.place(
        fragment,
        start,
        olds.map(({ element }) => element),
        placed,
      );
      for (const [step, element] of elements.entries()) {
        rows.push({ id: elementId(element), element, placed: placed[step]! });
      }
      const stepOf = new Map(placed.map(({ from }, step) => [from, step]));
      let at = start;
      for (const block of olds) {
        const step = stepOf.get(block.node);
        if (step === undefined) gone.set(at, [...(gone.get(at) ?? []), block]);
        else at = start + step + 1;
      }
    }
  });

  const changed = segments.filter((segment) => "placed" in segment);
  const touched = changed.flatMap(({ olds }) => olds);
  const lost = new Set(touched.flatMap(({ node }) => [...commentIdsIn(node)]));
  const keep = (node: ProseMirrorNode) => {
    for (const id of commentIdsIn(node)) lost.delete(id);
  };
  for (const { placed } of changed) for (const { node } of placed) keep(node);
  // A comment may stand on several blocks, which are only read to look for one.
  for (const segment of segments) if (lost.size > 0 && "id" in segment) keep(segment.node);
  return { blocks: recordOf(touched, rows, gone), lostCommentIds: [...lost] };
};
