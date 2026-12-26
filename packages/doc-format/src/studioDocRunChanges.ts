import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { canonicalJsonStringify } from "@zeke/shared/studioState";
import * as Y from "yjs";
import { blockIdOf, carriesBlockId } from "./blockIds.ts";
import { decodeYDocFromUpdate } from "./docReading.ts";
import { docYjsFragmentName } from "./docSchema.ts";
import { randomUuid } from "./randomUuid.ts";
import type { StudioDocState } from "./studioDocBlocks.ts";
import { placeExactly } from "./studioDocCarry.ts";
import {
  agentDocSchema,
  childrenOf,
  docBlockContent,
  elementId,
  elementsOf,
  readDocModel,
} from "./studioDocModel.ts";
import { DocWriter } from "./studioDocWriter.ts";

/**
 * What an agent changed in a private doc, and taking it back. The record is
 * plain JSON, to be kept beside the doc and never in it. A block the agent
 * wrote is taken back only while it is still as the agent left it; what it
 * removed always comes back.
 */

/** The blocks just above and below, by id; `null` for the doc's edge. */
export interface StudioDocPlace {
  readonly above: string | null;
  readonly below: string | null;
}

interface BlockChange {
  /** Where the block is; for a removed or moved one, where it was. */
  readonly place: StudioDocPlace;
  /** It gave a picture or such to another block, or took one: they are taken back together or not at all. */
  readonly isTied?: true;
}

/** `before` and `after` are the block's ProseMirror JSON; `id` is its id after the change, `wasId` before. */
export type StudioDocBlockChange =
  | (BlockChange & { readonly kind: "added"; readonly id: string; readonly after: unknown })
  | (BlockChange & { readonly kind: "removed"; readonly wasId: string; readonly before: unknown })
  | (BlockChange & {
      readonly kind: "changed" | "moved";
      readonly id: string;
      readonly wasId: string;
      readonly before: unknown;
      readonly after: unknown;
    });

/** What one call of `applyStudioDocOps` did, its blocks in the order of the doc. */
export interface StudioDocChanges {
  readonly version: 1;
  readonly title: { readonly before: string; readonly after: string } | null;
  readonly blocks: ReadonlyArray<StudioDocBlockChange>;
}

export interface StudioDocTakenBack {
  readonly doc: StudioDocState;
  /** Only what this changed, for a doc that is open elsewhere. */
  readonly change: Uint8Array;
  /** How many changes of a block were taken back. */
  readonly restored: number;
  /**
   * Those that stay: someone edited or deleted the block since, or it alone
   * has words or a picture that came from such a block.
   */
  readonly kept: ReadonlyArray<StudioDocBlockChange>;
  /** The title stays, because someone changed it since. */
  readonly keepsTitle: boolean;
}

/**
 * Whether two states of a block are the same to a person. Unlike the mark an
 * agent's operation is checked against, a comment counts: taking the block
 * back would lose it.
 */
const isSameBlock = (a: ProseMirrorNode, b: ProseMirrorNode): boolean =>
  canonicalJsonStringify(docBlockContent(a, true)) ===
  canonicalJsonStringify(docBlockContent(b, true));

const blockIdsIn = (node: ProseMirrorNode, into: Set<string>) => {
  const visit = (child: ProseMirrorNode) => {
    const id = carriesBlockId(child) ? blockIdOf(child) : null;
    if (id !== null) into.add(id);
    else if (!child.isTextblock) child.forEach(visit);
  };
  visit(node);
};

const nodeOf = (json: unknown) => agentDocSchema().nodeFromJSON(json);

/** How many words in a row are taken for something somebody wrote, not for words that any text has. */
const phraseLength = 3;

/** The words of each sentence in `nodes`. */
const sentencesIn = (nodes: ReadonlyArray<ProseMirrorNode>): ReadonlyArray<ReadonlyArray<string>> =>
  nodes.flatMap((node) =>
    node.isTextblock
      ? node
          .textBetween(0, node.content.size, " ", " ")
          .toLowerCase()
          .split(/[.!?。！？]+(?=\s|$)/)
          .map((sentence) => sentence.match(/[\p{L}\p{N}]+/gu) ?? [])
      : sentencesIn(childrenOf(node)),
  );

/** The runs of words in `nodes` as long as `lengths` says for a sentence of so many words. */
const runsIn = (
  nodes: ReadonlyArray<ProseMirrorNode>,
  lengths: (count: number) => ReadonlyArray<number>,
): Set<string> => {
  const runs = new Set<string>();
  for (const words of sentencesIn(nodes)) {
    for (const length of words.length === 0 ? [] : lengths(words.length)) {
      for (let at = 0; at + length <= words.length; at += 1) {
        runs.add(words.slice(at, at + length).join(" "));
      }
    }
  }
  return runs;
};
/** What must not go: each word, and each phrase, or all of a sentence too short for one. */
const phrases = (count: number) => [1, Math.min(count, phraseLength)];
/** Where such a phrase can be found again. */
const allRuns = () => Array.from({ length: phraseLength }, (_, at) => at + 1);

/** `node` with a new id for each block whose id another block has by now. */
const withFreeIds = (node: ProseMirrorNode, taken: ReadonlySet<string>): ProseMirrorNode => {
  if (carriesBlockId(node)) {
    const id = blockIdOf(node);
    return id === null || !taken.has(id)
      ? node
      : node.type.create({ ...node.attrs, blockId: randomUuid() }, node.content, node.marks);
  }
  return node.isTextblock || node.isLeaf
    ? node
    : node.type.create(
        node.attrs,
        childrenOf(node).map((child) => withFreeIds(child, taken)),
      );
};

/**
 * Takes back what `calls` changed, given oldest first, as far as nobody
 * edited it since. Throws on a doc the schema cannot read.
 */
export const takeBackStudioDocChanges = (
  doc: StudioDocState,
  calls: ReadonlyArray<StudioDocChanges>,
): StudioDocTakenBack => {
  const ydoc = decodeYDocFromUpdate(doc.update);
  try {
    const since = Y.encodeStateVector(ydoc);
    const fragment = ydoc.getXmlFragment(docYjsFragmentName);
    const model = readDocModel(ydoc);
    const writer = new DocWriter(ydoc, model.elementOf);

    const rows: Array<{ readonly id: string; readonly node: ProseMirrorNode }> = [...model.blocks];
    /** The id a block has now that it was put back as a new element. */
    const renamed = new Map<string, string>();
    const idNow = (id: string): string => {
      let now = id;
      for (let next = renamed.get(now); next !== undefined; next = renamed.get(now)) now = next;
      return now;
    };
    const rowOf = (id: string) => {
      const now = idNow(id);
      return rows.findIndex((row) => row.id === now);
    };
    /** `leaving` are about to go, so what they hold may have its own ids back. */
    const putIn = (
      at: number,
      node: ProseMirrorNode,
      wasId: string,
      leaving: ReadonlySet<string>,
    ) => {
      const taken = new Set<string>();
      for (const row of rows) if (!leaving.has(row.id)) blockIdsIn(row.node, taken);
      const free = withFreeIds(node, taken);
      const id = elementId(writer.insert(fragment, at, free));
      rows.splice(at, 0, { id, node: free });
      renamed.set(wasId, id);
    };
    const takeOut = (at: number) => {
      fragment.delete(at, 1);
      rows.splice(at, 1);
    };

    let { title } = doc;
    let restored = 0;
    let keepsTitle = false;
    const kept: Array<StudioDocBlockChange> = [];

    const isUntouched = (change: StudioDocBlockChange): boolean => {
      if (change.kind === "removed") return true;
      const row = rows[rowOf(change.id)];
      return row !== undefined && isSameBlock(row.node, nodeOf(change.after));
    };

    /**
     * The agent may have moved a sentence, or a word, from one block to
     * another. Where the first stays as it is, the other must stay too if it
     * alone still has that. A block may have stayed in a later call.
     */
    const keepOnlyCopies = (
      blocks: ReadonlyArray<StudioDocBlockChange>,
      going: Set<StudioDocBlockChange>,
    ) => {
      const beforeOf = (changes: ReadonlyArray<StudioDocBlockChange>) =>
        changes.flatMap((change) => ("before" in change ? [nodeOf(change.before)] : []));
      for (let isSettled = false; !isSettled;) {
        const staying = beforeOf([...kept, ...blocks.filter((change) => !going.has(change))]);
        if (staying.length === 0) return;
        const written = [...going].flatMap((change) => ("id" in change ? [change] : []));
        const ids = new Set(written.map(({ id }) => idNow(id)));
        const left = runsIn(
          [...rows.flatMap(({ id, node }) => (ids.has(id) ? [] : [node])), ...beforeOf([...going])],
          allRuns,
        );
        const moved = [...runsIn(staying, phrases)].filter((phrase) => !left.has(phrase));
        const only = written.filter(({ after }) => {
          const runs = runsIn([nodeOf(after)], allRuns);
          return moved.some((phrase) => runs.has(phrase));
        });
        for (const change of only) going.delete(change);
        isSettled = only.length === 0;
      }
    };

    const takeBack = ({ blocks }: StudioDocChanges) => {
      const tiesHold = blocks.every((change) => change.isTied !== true || isUntouched(change));
      const isTakenBack = (change: StudioDocBlockChange) =>
        change.isTied === true ? tiesHold : isUntouched(change);
      const going = new Set(blocks.filter(isTakenBack));
      keepOnlyCopies(blocks, going);
      const back = blocks.filter((change) => {
        const isBack = going.has(change);
        if (isBack) restored += 1;
        // What the agent added and someone deleted is gone: nothing is left to say of it.
        else if (change.kind !== "added" || rowOf(change.id) !== -1) kept.push(change);
        return isBack;
      });

      // Moved blocks leave their new place first, so none is there twice.
      for (const change of back) if (change.kind === "moved") takeOut(rowOf(change.id));
      for (const change of back) {
        if (change.kind !== "changed") continue;
        const at = rowOf(change.id);
        const row = rows[at]!;
        const before = nodeOf(change.before);
        const placed = placeExactly(row.node, before);
        const [element] = writer.place(fragment, at, elementsOf(fragment).slice(at, at + 1), [
          placed,
        ]);
        const id = elementId(element!);
        rows[at] = { id, node: before };
        // What stood beside it knows it by the id the agent's change gave it.
        for (const known of [row.id, change.wasId]) if (known !== id) renamed.set(known, id);
      }
      const leaving = new Set(
        back.flatMap((change) => (change.kind === "added" ? [idNow(change.id)] : [])),
      );
      /** Of what goes back below one block: the last, which the next then follows. */
      const lastBelow = new Map<string | null, string>();
      for (const change of back) {
        if (change.kind !== "removed" && change.kind !== "moved") continue;
        const { above, below } = change.place;
        const over = lastBelow.get(above) ?? above;
        const overAt = over === null ? -1 : rowOf(over);
        const underAt = below === null ? -1 : rowOf(below);
        const at =
          over === null || overAt !== -1 ? overAt + 1 : underAt !== -1 ? underAt : rows.length;
        putIn(at, nodeOf(change.before), change.wasId, leaving);
        lastBelow.set(above, rows[at]!.id);
      }
      for (const change of back) if (change.kind === "added") takeOut(rowOf(change.id));
    };

    ydoc.transact(() => {
      for (const call of [...calls].reverse()) {
        takeBack(call);
        if (call.title === null) continue;
        if (title === call.title.after) title = call.title.before;
        else keepsTitle = true;
      }
      if (rows.length === 0 && model.blocks.length > 0) {
        writer.insert(fragment, 0, agentDocSchema().node("paragraph", { blockId: randomUuid() }));
      }
    });
    return {
      doc: { title, update: Y.encodeStateAsUpdate(ydoc) },
      change: Y.encodeStateAsUpdate(ydoc, since),
      restored,
      kept: [...kept].reverse(),
      keepsTitle,
    };
  } finally {
    ydoc.destroy();
  }
};
