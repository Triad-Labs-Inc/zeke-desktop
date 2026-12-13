import type { Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { EditorState } from "@tiptap/pm/state";
import { blockIdOf } from "@zeke/doc-format";
import {
  clampDocImageWidthPercent,
  normalizeDocImageAlignment,
  normalizeDocImageAlt,
  normalizeDocImageCaption,
  type DocImageAlignment,
} from "@zeke/shared/docImageRules";
import type { DocImageEditableAttrs, DocImageViewInfo } from "./mediaTypes.ts";

/**
 * Changes to one block, found by its permanent `blockId` rather than a
 * position, so a call from the app (the iPhone's sheets) or from a node
 * view lands on the right block whatever changed around it meanwhile.
 * Each is one transaction, and so one undo step.
 */

export interface FoundBlock {
  readonly pos: number;
  readonly node: ProseMirrorNode;
}

/** The block whose `blockId` is `blockId`, or `null`. */
export const findBlock = (state: EditorState, blockId: string): FoundBlock | null => {
  let found: FoundBlock | null = null;
  state.doc.descendants((node, pos) => {
    if (found !== null) return false;
    if (blockIdOf(node) === blockId) {
      found = { pos, node };
      return false;
    }
    return true;
  });
  return found;
};

/** An image block's attributes as drawn, read one way for the node view and the app alike. */
export interface DocImageAttrs {
  readonly blockId: string | null;
  /** `""` when the block has none. */
  readonly imageId: string;
  readonly width: number | null;
  readonly height: number | null;
  /** Clamped to the doc's range, or `null` for the natural width. */
  readonly widthPercent: number | null;
  readonly align: DocImageAlignment;
  readonly caption: string;
  readonly alt: string;
}

const textAttr = (value: unknown): string => (typeof value === "string" ? value : "");

// Zero, negative or non-finite sizes are treated as absent.
const sizeAttr = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;

/** The attributes of the image block `node`, each checked by the doc's rules. */
export const readDocImage = (node: ProseMirrorNode): DocImageAttrs => {
  const widthPercent = sizeAttr(node.attrs["widthPercent"]);
  return {
    blockId: blockIdOf(node),
    imageId: textAttr(node.attrs["imageId"]),
    width: sizeAttr(node.attrs["width"]),
    height: sizeAttr(node.attrs["height"]),
    widthPercent: widthPercent === null ? null : clampDocImageWidthPercent(widthPercent),
    align: normalizeDocImageAlignment(node.attrs["align"]),
    caption: textAttr(node.attrs["caption"]),
    alt: textAttr(node.attrs["alt"]),
  };
};

/** How an image block is drawn now; `null` for a block that is not an image with an id. */
export const imageInfoOf = (
  node: ProseMirrorNode,
  openCommentCount: number,
): DocImageViewInfo | null => {
  if (node.type.name !== "docImage") return null;
  const { blockId, ...image } = readDocImage(node);
  if (blockId === null || image.imageId === "") return null;
  return { blockId, ...image, openCommentCount };
};

/**
 * `patch` as stored, each field checked by the doc's rules. A caption or
 * alternative text the rules refuse (too long) is left out, so the stored
 * one stays.
 */
export const normalizeImagePatch = (
  patch: Partial<DocImageEditableAttrs>,
): Record<string, unknown> => {
  const attrs: Record<string, unknown> = {};
  if (patch.widthPercent !== undefined) {
    attrs["widthPercent"] =
      patch.widthPercent === null ? null : clampDocImageWidthPercent(patch.widthPercent);
  }
  if (patch.align !== undefined) attrs["align"] = normalizeDocImageAlignment(patch.align);
  if (patch.caption !== undefined) {
    const caption = normalizeDocImageCaption(patch.caption);
    if (caption !== null) attrs["caption"] = caption;
  }
  if (patch.alt !== undefined) {
    const alt = normalizeDocImageAlt(patch.alt);
    if (alt !== null) attrs["alt"] = alt;
  }
  return attrs;
};

/** Sets `attrs` on the `typeName` node at `pos`. False when there is none or nothing changes. */
export const setNodeAttrsAt = (
  editor: Editor,
  pos: number,
  typeName: string,
  attrs: Record<string, unknown>,
): boolean => {
  const node = editor.state.doc.nodeAt(pos);
  if (node === null || node.type.name !== typeName) return false;
  if (!Object.entries(attrs).some(([key, value]) => node.attrs[key] !== value)) return false;
  editor.view.dispatch(editor.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, ...attrs }));
  return true;
};

/** Removes the node at `pos`. */
export const deleteNodeAt = (editor: Editor, pos: number): boolean => {
  const node = editor.state.doc.nodeAt(pos);
  if (node === null) return false;
  editor.view.dispatch(editor.state.tr.delete(pos, pos + node.nodeSize));
  return true;
};

/**
 * Puts a copy of the node at `pos` right below it. The copy carries no
 * `blockId`, so the doc gives it a fresh one and the original keeps its
 * own, with its comments.
 */
export const duplicateNodeAt = (editor: Editor, pos: number): boolean => {
  const node = editor.state.doc.nodeAt(pos);
  if (node === null) return false;
  const copy = node.type.create({ ...node.attrs, blockId: null }, node.content, node.marks);
  editor.view.dispatch(editor.state.tr.insert(pos + node.nodeSize, copy));
  return true;
};

/** Updates an image block's drawing: width, alignment, caption, alternative text. */
export const updateImageAttrs = (
  editor: Editor,
  blockId: string,
  patch: Partial<DocImageEditableAttrs>,
): boolean => {
  const found = findBlock(editor.state, blockId);
  return (
    found !== null && setNodeAttrsAt(editor, found.pos, "docImage", normalizeImagePatch(patch))
  );
};

/** Removes the block `blockId`, whatever its kind. */
export const deleteBlock = (editor: Editor, blockId: string): boolean => {
  const found = findBlock(editor.state, blockId);
  return found !== null && deleteNodeAt(editor, found.pos);
};
