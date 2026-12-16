import { Extension } from "@tiptap/core";
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import { AddMarkStep, Mapping, RemoveMarkStep, ReplaceStep } from "@tiptap/pm/transform";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { ySyncPluginKey } from "@tiptap/y-tiptap";

/**
 * The nodes that carry a permanent `blockId`: every text block, the
 * horizontal rule, tables, and the media blocks (an image, a link preview),
 * which a comment can stand on by their id. Each one is one row of the
 * readable copy (`extractDocBlocks`). Containers (lists, list items, task
 * items, quotes) carry no id, so a row never holds another row; a paragraph
 * inside a list item takes its kind from that item instead, and paragraphs
 * inside a table stay part of the table's own block.
 */
export const blockIdNodeTypes = [
  "paragraph",
  "heading",
  "codeBlock",
  "horizontalRule",
  "docImage",
  "docLinkPreview",
  "table",
] as const;

const blockIdNodeTypeSet: ReadonlySet<string> = new Set(blockIdNodeTypes);

/** Whether `node` is one that carries a `blockId`. */
export const carriesBlockId = (node: ProseMirrorNode): boolean =>
  blockIdNodeTypeSet.has(node.type.name);

/** `node`'s `blockId`, or `null` when it has none. */
export const blockIdOf = (node: ProseMirrorNode): string | null => {
  const value: unknown = node.attrs["blockId"];
  return typeof value === "string" && value !== "" ? value : null;
};

// The plugin's state: whether the doc may hold a block with no id or a
// repeated one that this editor has not yet fixed. True at start and after
// a change from Yjs, which the plugin leaves alone.
const blockIdPluginKey = new PluginKey<boolean>("zekeBlockIds");

const checkedMeta = "checked";

/**
 * Whether every step of `transaction` only changes text or marks inside one
 * existing text block. Such a step cannot add, remove, split, join or
 * retype a block, so it cannot leave a block without an id or with a
 * repeated one.
 */
const onlyEditsTextInsideBlocks = (transaction: Transaction): boolean =>
  transaction.steps.every((step, index) => {
    if (step instanceof AddMarkStep || step instanceof RemoveMarkStep) {
      return true;
    }
    if (!(step instanceof ReplaceStep)) {
      return false;
    }
    const { slice } = step;
    if (slice.openStart !== 0 || slice.openEnd !== 0) {
      return false;
    }
    let inlineOnly = true;
    slice.content.forEach((node) => {
      inlineOnly &&= node.isInline;
    });
    const before = transaction.docs[index];
    if (!inlineOnly || before === undefined) {
      return false;
    }
    const $from = before.resolve(step.from);
    return $from.parent.inlineContent && $from.sameParent(before.resolve(step.to));
  });

/**
 * Gives every block a permanent `blockId`, and a fresh one to a block that
 * has none or repeats another's (a split with Enter, a pasted copy).
 *
 * When an id appears twice, the block that had it before the change keeps
 * it, found by mapping its old position through the change; so a copy
 * pasted above the original takes the new id, not the original.
 *
 * A block that lost its id by being rebuilt in place (`# ` turning a
 * paragraph into a heading, or a type change over several blocks) takes
 * back the id of the block that sat at its position before the change,
 * when no other block holds that id.
 *
 * Changes that came from another peer through Yjs are left alone: the peer
 * that made the block names it, and two peers renaming the same block at
 * once would fight. A block that arrives without an id gets one on this
 * editor's next own change.
 */
export const BlockId = Extension.create({
  name: "blockId",

  addGlobalAttributes() {
    return [
      {
        types: [...blockIdNodeTypes],
        attributes: {
          blockId: {
            default: null,
            // A split's new half needs its own id, not a copy.
            keepOnSplit: false,
            parseHTML: (element) => element.getAttribute("data-block-id"),
            renderHTML: (attributes: { blockId?: string | null }) =>
              attributes.blockId ? { "data-block-id": attributes.blockId } : {},
          },
        },
      },
    ];
  },

  addProseMirrorPlugins() {
    return [
      new Plugin<boolean>({
        key: blockIdPluginKey,
        state: {
          init: () => true,
          apply: (transaction, mayNeedIds) => {
            if (transaction.getMeta(blockIdPluginKey) === checkedMeta) {
              return false;
            }
            if (transaction.docChanged && transaction.getMeta(ySyncPluginKey) !== undefined) {
              return true;
            }
            return mayNeedIds;
          },
        },
        appendTransaction: (transactions, oldState, newState) => {
          if (!transactions.some((transaction) => transaction.docChanged)) {
            return null;
          }
          if (
            transactions.some((transaction) => transaction.getMeta(ySyncPluginKey) !== undefined)
          ) {
            return null;
          }
          // Typing must not walk a long doc on every key.
          if (
            blockIdPluginKey.getState(newState) === false &&
            transactions.every(onlyEditsTextInsideBlocks)
          ) {
            return null;
          }

          const mapping = new Mapping();
          for (const transaction of transactions) {
            mapping.appendMapping(transaction.mapping);
          }

          // Where each id now sits if the block that had it still exists.
          const keeperPositions = new Map<string, number>();
          oldState.doc.descendants((node, position) => {
            if (!carriesBlockId(node)) {
              return true;
            }
            const blockId = blockIdOf(node);
            if (blockId !== null && !keeperPositions.has(blockId)) {
              const mapped = mapping.mapResult(position, 1);
              if (!mapped.deleted) {
                keeperPositions.set(blockId, mapped.pos);
              }
            }
            return false;
          });

          const occurrences = new Map<string, number[]>();
          const missing: number[] = [];
          const staleNested: number[] = [];
          newState.doc.descendants((node, position) => {
            if (!carriesBlockId(node)) {
              return true;
            }
            const blockId = blockIdOf(node);
            if (blockId === null) {
              missing.push(position);
            } else {
              const positions = occurrences.get(blockId);
              if (positions === undefined) {
                occurrences.set(blockId, [position]);
              } else {
                positions.push(position);
              }
            }
            // Clear any stale `blockId` carried by paragraphs pasted inside a table
            // so `blockElementOf` / `findBlock` never match a cell instead of the original block.
            if (node.type.name === "table") {
              node.descendants((child, offset) => {
                if (carriesBlockId(child) && blockIdOf(child) !== null) {
                  staleNested.push(position + 1 + offset);
                }
                return true;
              });
            }
            return false;
          });

          // A block rebuilt in place takes back the id that sat there.
          const inverted = mapping.invert();
          const reclaimed = new Map<number, string>();
          const reclaimedIds = new Set<string>();
          for (const position of missing) {
            const oldNode = oldState.doc.nodeAt(inverted.mapResult(position, 1).pos);
            const oldId = oldNode !== null && carriesBlockId(oldNode) ? blockIdOf(oldNode) : null;
            if (oldId !== null && !occurrences.has(oldId) && !reclaimedIds.has(oldId)) {
              reclaimed.set(position, oldId);
              reclaimedIds.add(oldId);
            }
          }

          const needsId = missing.filter((position) => !reclaimed.has(position));
          for (const [blockId, positions] of occurrences) {
            if (positions.length < 2) {
              continue;
            }
            const keeperPosition = keeperPositions.get(blockId);
            const keeper = positions.includes(keeperPosition ?? -1) ? keeperPosition : positions[0];
            needsId.push(...positions.filter((position) => position !== keeper));
          }

          // Attribute changes never move positions, so the order is free.
          // No `addToHistory: false`: y-tiptap's sync plugin reads that meta
          // off every doc-changing transaction and would drop the user's
          // whole edit (Enter, paste, `# `) from the Yjs undo stack. The
          // ids instead share the user's undo step.
          const transaction = newState.tr.setMeta(blockIdPluginKey, checkedMeta);
          for (const [position, blockId] of reclaimed) {
            transaction.setNodeAttribute(position, "blockId", blockId);
          }
          for (const position of needsId) {
            transaction.setNodeAttribute(position, "blockId", crypto.randomUUID());
          }
          for (const position of staleNested) {
            transaction.setNodeAttribute(position, "blockId", null);
          }
          if (!transaction.docChanged && blockIdPluginKey.getState(newState) === false) {
            return null;
          }
          return transaction;
        },
      }),
    ];
  },
});
