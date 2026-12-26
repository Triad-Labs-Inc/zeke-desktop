import {
  decodeYDocFromUpdate,
  docYjsFragmentName,
  extractDocBlocks,
  inspectYjsUpdateFormat,
  isSafeDocLinkUrl,
  readProseMirrorDocFromYDoc,
  stripCommentMarksFromYjsUpdate,
} from "@zeke/doc-format";
import { mergeDocStates } from "@zeke/doc-format/docMerge";
import { docStartFormatVersion } from "@zeke/shared/docRules";
import { docMaxEncodedBytes } from "@zeke/shared/docSyncProtocol";
import * as Y from "yjs";

/**
 * A Studio prose doc's Yjs state, read and rewritten in Main. A private doc
 * never holds what belongs to a shared one: comment marks (its comments are
 * a Space's) and link preview blocks (their cards come from the server).
 * {@link normalizePrivateDocUpdate} takes them off, a link preview becoming
 * a paragraph holding its link, so a copy from a Space opens without a
 * broken card and publishes again without being refused.
 */

/** Every element of `fragment` in document order, nested ones after their parent. */
const elementsOf = (fragment: Y.XmlFragment): Array<Y.XmlElement> => {
  const found: Array<Y.XmlElement> = [];
  const visit = (parent: Y.XmlFragment | Y.XmlElement) => {
    for (const child of parent.toArray()) {
      if (child instanceof Y.XmlElement) {
        found.push(child);
        visit(child);
      }
    }
  };
  visit(fragment);
  return found;
};

/** y-tiptap keys a comment mark `comment--<hash>` (`docCommentMarks.ts`). */
const isCommentMarkKey = (key: string) => key === "comment" || key.startsWith("comment--");

const hasCommentMark = (fragment: Y.XmlFragment): boolean => {
  const visit = (parent: Y.XmlFragment | Y.XmlElement): boolean => {
    for (const child of parent.toArray()) {
      if (child instanceof Y.XmlText) {
        // `toDelta` is typed `any`: each op is `{ insert, attributes? }`.
        const delta: unknown = child.toDelta();
        const ops: ReadonlyArray<unknown> = Array.isArray(delta) ? delta : [];
        for (const op of ops) {
          const attributes: unknown =
            typeof op === "object" && op !== null ? Reflect.get(op, "attributes") : undefined;
          if (
            typeof attributes === "object" &&
            attributes !== null &&
            Object.keys(attributes).some(isCommentMarkKey)
          ) {
            return true;
          }
        }
      } else if (child instanceof Y.XmlElement && visit(child)) {
        return true;
      }
    }
    return false;
  };
  return visit(fragment);
};

/** Whether a doc's state holds any block. Throws on bytes Yjs cannot apply. */
export const hasDocBlocks = (update: Uint8Array): boolean => {
  const ydoc = decodeYDocFromUpdate(update);
  try {
    return ydoc.getXmlFragment(docYjsFragmentName).length > 0;
  } finally {
    ydoc.destroy();
  }
};

/** A brand-new doc's state: one empty paragraph, the doc the editor shows. */
export const emptyPrivateDocUpdate = (): Uint8Array => {
  const ydoc = new Y.Doc();
  try {
    ydoc.getXmlFragment(docYjsFragmentName).insert(0, [new Y.XmlElement("paragraph")]);
    return Y.encodeStateAsUpdate(ydoc);
  } finally {
    ydoc.destroy();
  }
};

/**
 * Each link preview block of `ydoc` replaced, in place, by a paragraph
 * holding its address as a link (plain text when it is not a safe link,
 * nothing when it has none), keeping the block's id.
 */
const replaceLinkPreviews = (ydoc: Y.Doc) => {
  const previews = elementsOf(ydoc.getXmlFragment(docYjsFragmentName)).filter(
    (element) => element.nodeName === "docLinkPreview",
  );
  if (previews.length === 0) {
    return;
  }
  ydoc.transact(() => {
    for (const preview of previews) {
      const parent = preview.parent;
      if (!(parent instanceof Y.XmlElement || parent instanceof Y.XmlFragment)) {
        continue;
      }
      const index = parent.toArray().indexOf(preview);
      if (index < 0) {
        continue;
      }
      const rawUrl: unknown = preview.getAttribute("url");
      const url = typeof rawUrl === "string" ? rawUrl.trim() : "";
      const blockId: unknown = preview.getAttribute("blockId");
      parent.delete(index, 1);
      if (url === "") {
        continue;
      }
      const paragraph = new Y.XmlElement("paragraph");
      if (typeof blockId === "string" && blockId !== "") {
        paragraph.setAttribute("blockId", blockId);
      }
      const text = new Y.XmlText();
      paragraph.insert(0, [text]);
      parent.insert(index, [paragraph]);
      // y-tiptap keeps a mark as an attribute named for it, holding its attrs.
      text.insert(0, url, isSafeDocLinkUrl(url) ? { link: { href: url } } : {});
    }
  });
};

/**
 * `update` as a private doc holds it: without comment marks, with each link
 * preview a paragraph link, and one empty paragraph when it holds no block.
 * The same bytes when nothing changes. Throws on bytes Yjs cannot apply.
 */
export const normalizePrivateDocUpdate = (update: Uint8Array): Uint8Array => {
  const ydoc = decodeYDocFromUpdate(update);
  let commentMarks: boolean;
  let previews: boolean;
  let empty: boolean;
  try {
    const fragment = ydoc.getXmlFragment(docYjsFragmentName);
    commentMarks = hasCommentMark(fragment);
    previews = elementsOf(fragment).some((element) => element.nodeName === "docLinkPreview");
    empty = fragment.length === 0;
  } finally {
    ydoc.destroy();
  }
  if (!commentMarks && !previews && !empty) {
    return update;
  }
  const next = decodeYDocFromUpdate(commentMarks ? stripCommentMarksFromYjsUpdate(update) : update);
  try {
    replaceLinkPreviews(next);
    const fragment = next.getXmlFragment(docYjsFragmentName);
    if (fragment.length === 0) {
      fragment.insert(0, [new Y.XmlElement("paragraph")]);
    }
    return Y.encodeStateAsUpdate(next);
  } finally {
    next.destroy();
  }
};

/**
 * `current` with the state `update` merged in (`docMerge.ts`): the same bytes
 * when it holds nothing new, `null` when it does not read or builds on
 * something `current` does not hold.
 */
export const mergePrivateDocUpdate = (
  current: Uint8Array,
  update: Uint8Array,
): Uint8Array | null => {
  try {
    return mergeDocStates(current, update).state;
  } catch {
    return null;
  }
};

/** What a private doc's state holds, read once. */
export interface PrivateDocReading {
  readonly update: Uint8Array;
  /** The lowest stored format that reads it. */
  readonly requiredFormatVersion: number;
  /** Each image block's `imageId`, each once, in document order. */
  readonly imageIds: ReadonlyArray<string>;
  readonly hasLinkPreviews: boolean;
  readonly hasCommentMarks: boolean;
  /** Every block's plain text, in document order. */
  readonly blockTexts: ReadonlyArray<string>;
}

/**
 * Reads a private doc's base64 state: `null` when it is not base64 of a Yjs
 * update of at most `docMaxEncodedBytes`, or does not read as a doc.
 */
export const readPrivateDocSnapshot = (snapshot: string): PrivateDocReading | null => {
  const update = new Uint8Array(Buffer.from(snapshot, "base64"));
  if (update.byteLength === 0 || update.byteLength > docMaxEncodedBytes) {
    return null;
  }
  const format = inspectYjsUpdateFormat(update);
  if (format === null || format.empty) {
    return null;
  }
  let ydoc: Y.Doc | undefined;
  try {
    ydoc = decodeYDocFromUpdate(update);
    const fragment = ydoc.getXmlFragment(docYjsFragmentName);
    const elements = elementsOf(fragment);
    const imageIds = new Set<string>();
    for (const element of elements) {
      if (element.nodeName !== "docImage") {
        continue;
      }
      const imageId: unknown = element.getAttribute("imageId");
      if (typeof imageId === "string" && imageId !== "") {
        imageIds.add(imageId);
      }
    }
    const blocks = extractDocBlocks(readProseMirrorDocFromYDoc(ydoc));
    return {
      update,
      requiredFormatVersion: Math.max(docStartFormatVersion, format.requiredFormatVersion),
      imageIds: [...imageIds],
      hasLinkPreviews: elements.some((element) => element.nodeName === "docLinkPreview"),
      hasCommentMarks: hasCommentMark(fragment),
      blockTexts: blocks.map((block) => block.text),
    };
  } catch {
    return null;
  } finally {
    ydoc?.destroy();
  }
};

/**
 * A doc state's content as one string, the same for the same content: its
 * ProseMirror JSON with every image's id left out, since a seed names its
 * images by ids that change on each build (their bytes are hashed apart).
 */
export const privateDocContentOf = (update: Uint8Array): string => {
  const ydoc = decodeYDocFromUpdate(update);
  try {
    const withoutImageIds = (node: unknown): unknown => {
      if (Array.isArray(node)) {
        return node.map(withoutImageIds);
      }
      if (typeof node !== "object" || node === null) {
        return node;
      }
      const record: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(node)) {
        record[key] = withoutImageIds(value);
      }
      const attrs = record["attrs"];
      if (record["type"] === "docImage" && typeof attrs === "object" && attrs !== null) {
        record["attrs"] = { ...attrs, imageId: null };
      }
      return record;
    };
    const json: unknown = readProseMirrorDocFromYDoc(ydoc).toJSON();
    return JSON.stringify(withoutImageIds(json));
  } finally {
    ydoc.destroy();
  }
};
