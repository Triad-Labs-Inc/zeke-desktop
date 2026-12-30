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
import { docOrderOf, type DocSpot, isTakenAway, stoodBy } from "./studioDocOrder.ts";
import { DocWriter } from "./studioDocWriter.ts";

/**
 * What an agent changed in a private doc, and taking it back. The record is
 * plain JSON, to be kept beside the doc and never in it. A block the agent
 * wrote is taken back only while it is still as the agent left it; what it
 * removed comes back, unless its words went to a block that stays.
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

/**
 * Why a change stays:
 * - `edited`: someone edited or deleted the block since.
 * - `tied`: it shares a picture or such with a block that stays.
 * - `onlyCopy`: it alone has a sentence of a block that stays.
 * - `stillThere`: all it took out of the block is in one that stays, so nothing is missing.
 */
export type StudioDocKeptReason = "edited" | "tied" | "onlyCopy" | "stillThere";

export interface StudioDocTakenBack {
  readonly doc: StudioDocState;
  /** Only what this changed, for a doc that is open elsewhere. */
  readonly change: Uint8Array;
  /** How many changes of a block were taken back. */
  readonly restored: number;
  /** Those that stay, the very ones given. */
  readonly kept: ReadonlyArray<StudioDocBlockChange>;
  /** Why, for each of `kept`. */
  readonly keptReasons: ReadonlyMap<StudioDocBlockChange, StudioDocKeptReason>;
  /**
   * The ids of blocks put back as new elements, each with the one it has now.
   * What is on record of other runs has to follow: {@link renameStudioDocChanges}.
   */
  readonly renamed: ReadonlyMap<string, string>;
  /**
   * Where blocks that the other runs took away were, by the id they had then,
   * as far as that is no longer what is on record: something is back between
   * one and its neighbour, or the neighbour is gone again.
   */
  readonly places: ReadonlyMap<string, StudioDocPlace>;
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

/** This many words in a row are the person's own wherever they stand; fewer may be the agent's. */
const ownWords = 8;

/** A sentence of fewer words, such as a cell that says "Done", may stand in two blocks by chance. */
const tellingWords = 3;

/** The words of each sentence in `nodes`. A line or a whole block without a full stop is one too. */
const wordsOfSentences = (
  nodes: ReadonlyArray<ProseMirrorNode>,
): ReadonlyArray<ReadonlyArray<string>> =>
  nodes.flatMap((node) =>
    node.isTextblock
      ? node
          .textBetween(0, node.content.size, "\n", "\n")
          .toLowerCase()
          .split(/[.!?]+["'”’)\]]*(?=\s|$)|[。！？]+|\n/)
          .map((sentence) => sentence.match(/[\p{L}\p{N}]+/gu) ?? [])
      : wordsOfSentences(childrenOf(node)),
  );

/**
 * What must not vanish from the doc: each sentence of `nodes`, told by its
 * words, and of a long one every run of `ownWords`. A sentence is only found
 * again where it is one still: inside a longer one the agent wrote, its words
 * are the agent's.
 */
const sentencesIn = (nodes: ReadonlyArray<ProseMirrorNode>): Set<string> => {
  const found = new Set<string>();
  for (const words of wordsOfSentences(nodes)) {
    const starts = words.slice(0, Math.max(1, words.length - ownWords + 1));
    for (const at of starts.keys()) found.add(words.slice(at, at + ownWords).join(" "));
  }
  return found;
};

/** What tells the pictures and link previews in `nodes`, which have no sentences: one that moved keeps its `blockId`. */
const mediaIn = (nodes: ReadonlyArray<ProseMirrorNode>): Set<string> => {
  const found = new Set<string>();
  const visit = (node: ProseMirrorNode) => {
    const { blockId, imageId, url } = node.attrs;
    if (node.type.name === "docImage" || node.type.name === "docLinkPreview") {
      found.add(JSON.stringify([blockId, imageId, url]));
    } else if (!node.isTextblock) node.forEach(visit);
  };
  nodes.forEach(visit);
  return found;
};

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
 * edited it since. `others` is what every other run on record changed, which
 * may have taken away what a block stood next to. Throws on a doc the schema
 * cannot read.
 */
export const takeBackStudioDocChanges = (
  doc: StudioDocState,
  calls: ReadonlyArray<StudioDocChanges>,
  others: ReadonlyArray<ReadonlyArray<StudioDocChanges>> = [],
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
    /** The id a block got from a change that stays: an older call knows it by the one before. */
    const stayedAs = new Map<string, string>();
    const nextId = (id: string) => renamed.get(id) ?? stayedAs.get(id);
    const idNow = (id: string): string => {
      let now = id;
      for (let next = nextId(now); next !== undefined; next = nextId(now)) now = next;
      return now;
    };
    const rowOf = (id: string) => {
      const now = idNow(id);
      return rows.findIndex((row) => row.id === now);
    };
    const order = docOrderOf(
      rows.map(({ id }) => id),
      [calls, ...others],
    );
    /** Where a block that was taken away goes: below the nearest one above it that is there. */
    const placeFor = (wasId: string): number => {
      let spot = order.spotOf(wasId)?.above;
      if (spot === undefined) return rows.length;
      for (; spot !== null; spot = spot.above) {
        const at = rowOf(spot.id);
        if (at !== -1) return at + 1;
      }
      return 0;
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
    const keptReasons = new Map<StudioDocBlockChange, StudioDocKeptReason>();

    /**
     * The blocks that a later one of `calls` left something in that stays, by the ids they had
     * before it. What an older call did there stays too: whoever then put its very words back
     * wrote them, though they read as the agent's.
     */
    const stayed = new Set<string>();
    const isUntouched = (change: StudioDocBlockChange): boolean => {
      if (change.kind === "removed") return true;
      if (stayed.has(change.id)) return false;
      const row = rows[rowOf(change.id)];
      return row !== undefined && isSameBlock(row.node, nodeOf(change.after));
    };

    const beforeOf = (changes: ReadonlyArray<StudioDocBlockChange>) =>
      changes.flatMap((change) => ("before" in change ? [nodeOf(change.before)] : []));

    /**
     * What the agent brought into the blocks of `staying` from elsewhere, and
     * is there: maybe with words the person wrote around it since.
     */
    const broughtInto = (staying: ReadonlyArray<StudioDocBlockChange>): ReadonlySet<string> => {
      const brought = new Set<string>();
      for (const change of staying) {
        const row = "id" in change ? rows[rowOf(change.id)] : undefined;
        if (row === undefined || !("after" in change)) continue;
        const own = sentencesIn(beforeOf([change]));
        const now = ` ${wordsOfSentences([row.node])
          .map((words) => words.join(" "))
          .join(" ")} `;
        for (const sentence of sentencesIn([nodeOf(change.after)])) {
          if (!own.has(sentence) && now.includes(` ${sentence} `)) brought.add(sentence);
        }
      }
      return brought;
    };

    /**
     * Takes out of `going` what has to stay because another block of `blocks`,
     * or of a later call, does. Each that stays may hold back more, so all is
     * looked at again until nothing else has to.
     *
     * Tied changes stay together. And the agent may have moved a sentence from
     * one block to another: where one of the two stays as it is, taking the
     * other back would lose the sentence, or have it there twice.
     */
    const holdBack = (
      blocks: ReadonlyArray<StudioDocBlockChange>,
      going: Set<StudioDocBlockChange>,
    ) => {
      for (let count = -1; count !== going.size;) {
        count = going.size;
        if (blocks.some((change) => change.isTied === true && !going.has(change))) {
          for (const change of going) {
            if (change.isTied !== true) continue;
            going.delete(change);
            keptReasons.set(change, "tied");
          }
        }
        const staying = [...kept, ...blocks.filter((change) => !going.has(change))];
        if (staying.length === 0) return;

        const written = [...going].flatMap((change) => ("id" in change ? [change] : []));
        const ids = new Set(written.map(({ id }) => idNow(id)));
        const left = sentencesIn([
          ...rows.flatMap(({ id, node }) => (ids.has(id) ? [] : [node])),
          ...beforeOf([...going]),
        ]);
        const moved = [...sentencesIn(beforeOf(staying))].filter((sentence) => !left.has(sentence));
        for (const change of written) {
          const sentences = sentencesIn([nodeOf(change.after)]);
          if (!moved.some((sentence) => sentences.has(sentence))) continue;
          going.delete(change);
          keptReasons.set(change, "onlyCopy");
        }

        const brought = broughtInto(staying);
        const media = mediaIn(rows.map(({ node }) => node));
        for (const change of going) {
          if (change.kind !== "removed" && change.kind !== "changed") continue;
          const before = nodeOf(change.before);
          const own = sentencesIn("after" in change ? [nodeOf(change.after)] : []);
          const gone = [...sentencesIn([before])].filter((sentence) => !own.has(sentence));
          const isTelling =
            change.kind === "removed" ||
            gone.some((sentence) => sentence.split(" ").length >= tellingWords);
          const isThere =
            gone.length > 0 && isTelling && gone.every((sentence) => brought.has(sentence));
          if (!isThere || [...mediaIn([before])].some((each) => !media.has(each))) continue;
          going.delete(change);
          keptReasons.set(change, "stillThere");
        }
      }
    };

    const takeBack = ({ blocks }: StudioDocChanges) => {
      const going = new Set(blocks.filter(isUntouched));
      for (const change of blocks) if (!going.has(change)) keptReasons.set(change, "edited");
      holdBack(blocks, going);
      const back = blocks.filter((change) => {
        const isBack = going.has(change);
        if (isBack) restored += 1;
        else if (change.kind !== "added" || rowOf(change.id) !== -1) kept.push(change);
        // What the agent added and someone deleted is gone: nothing is left to say of it.
        else keptReasons.delete(change);
        if (!isBack && change.kind !== "added") stayed.add(change.wasId);
        if (!isBack && (change.kind === "changed" || change.kind === "moved")) {
          if (change.id !== change.wasId) stayedAs.set(change.wasId, change.id);
        }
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
      for (const change of back) {
        if (!isTakenAway(change)) continue;
        putIn(placeFor(change.wasId), nodeOf(change.before), change.wasId, leaving);
      }
      for (const change of back) if (change.kind === "added") takeOut(rowOf(change.id));
    };

    ydoc.transact(() => {
      for (const call of [...calls].reverse()) {
        takeBack(call);
        if (call.title === null) continue;
        // As with a block: under a title that stays, no older one is taken back.
        if (!keepsTitle && title === call.title.after) title = call.title.before;
        else keepsTitle = true;
      }
      if (rows.length === 0 && model.blocks.length > 0) {
        writer.insert(fragment, 0, agentDocSchema().node("paragraph", { blockId: randomUuid() }));
      }
    });
    const there = new Set(rows.map(({ id }) => id));
    const isThere = ({ id }: DocSpot) => there.has(idNow(id));
    /** The neighbour of a block that another run took away, had this one never been. */
    const neighbourOf = (spot: DocSpot, side: keyof StudioDocPlace, was: string | null) => {
      const same = was === null ? null : idNow(was);
      const edge = side === "above" ? order.top : order.bottom;
      const known = was === null ? edge : order.find(was);
      if (known === undefined) return same;
      let isPast = false;
      for (let next = spot[side]; next !== null; next = next[side]) {
        if (next === known) {
          // One that this run had added or moved there is gone again: what stood behind it counts.
          if (next === edge || !next.isBlock || isThere(next)) return same;
          isPast = true;
        } else if (next === edge) return isPast ? null : same;
        else if (isThere(next) ? isPast || !next.isBlock : isPast && stoodBy(next, spot)) {
          return idNow(next.id);
        }
      }
      return same;
    };
    const places = new Map<string, StudioDocPlace>();
    for (const { blocks } of others.flat()) {
      for (const change of blocks) {
        if (!isTakenAway(change)) continue;
        const spot = order.spotOf(change.wasId);
        if (spot === undefined) continue;
        const { above, below } = change.place;
        const place = {
          above: neighbourOf(spot, "above", above),
          below: neighbourOf(spot, "below", below),
        };
        if (place.above !== above || place.below !== below) {
          places.set(change.wasId, place);
        }
      }
    }
    return {
      doc: { title, update: Y.encodeStateAsUpdate(ydoc) },
      change: Y.encodeStateAsUpdate(ydoc, since),
      restored,
      kept: [...kept].reverse(),
      keptReasons,
      renamed: new Map(Array.from(renamed.keys(), (id) => [id, idNow(id)] as const)),
      places,
      keepsTitle,
    };
  } finally {
    ydoc.destroy();
  }
};

/**
 * `calls`, on record of a doc some of whose blocks now have the ids `renamed`
 * says, and had the `places` given. A call that names none of them is the very
 * one given.
 */
export const renameStudioDocChanges = (
  calls: ReadonlyArray<StudioDocChanges>,
  renamed: ReadonlyMap<string, string>,
  places: ReadonlyMap<string, StudioDocPlace> = new Map(),
): ReadonlyArray<StudioDocChanges> => {
  let isChanged = false;
  const idNow = <Id extends string | null>(id: Id): Id | string => {
    const now = id === null ? undefined : renamed.get(id);
    isChanged ||= now !== undefined;
    return now ?? id;
  };
  return calls.map((call) => {
    isChanged = false;
    const blocks = call.blocks.map((change): StudioDocBlockChange => {
      const placeNow = isTakenAway(change) ? places.get(change.wasId) : undefined;
      isChanged ||= placeNow !== undefined;
      const place = placeNow ?? {
        above: idNow(change.place.above),
        below: idNow(change.place.below),
      };
      if (change.kind === "added") return { ...change, place, id: idNow(change.id) };
      if (change.kind === "removed") return { ...change, place, wasId: idNow(change.wasId) };
      return { ...change, place, id: idNow(change.id), wasId: idNow(change.wasId) };
    });
    return isChanged ? { ...call, blocks } : call;
  });
};
