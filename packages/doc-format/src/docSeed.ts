import { Fragment, type Node as ProseMirrorNode, type Schema } from "@tiptap/pm/model";
import { prosemirrorToYDoc } from "@tiptap/y-tiptap";
import * as Y from "yjs";
import { buildDocSchema, docYjsFragmentName } from "./docSchema.ts";

/**
 * A new doc's first state, made outside an editor from a file of the
 * person's. A create takes no images (they are rows of a doc that is not
 * there yet), so the doc starts as its text alone ({@link docWithoutImages}),
 * and its images are put in once they are the doc's own
 * ({@link startDocImages}).
 */

let sharedSchema: Schema | undefined;
const schemaOnce = () => (sharedSchema ??= buildDocSchema());

/** The Yjs state of `doc`, under a new client id each time. Throws for a doc its schema refuses. */
export const docToYjsUpdate = (doc: ProseMirrorNode): Uint8Array => {
  doc.check();
  const ydoc = prosemirrorToYDoc(doc, docYjsFragmentName);
  try {
    return Y.encodeStateAsUpdate(ydoc);
  } finally {
    ydoc.destroy();
  }
};

/**
 * Plain text as a doc that reads as the text does: a blank line parts two
 * paragraphs, every other line break stays one, and nothing is Markdown.
 */
export const plainTextToDoc = (text: string): ProseMirrorNode => {
  const schema = schemaOnce();
  const paragraphs: Array<ProseMirrorNode> = [];
  let inline: Array<ProseMirrorNode> = [];
  const endParagraph = () => {
    if (inline.length > 0) paragraphs.push(schema.node("paragraph", null, inline));
    inline = [];
  };
  for (const line of text.replace(/^\uFEFF/, "").split(/\r\n?|\n/)) {
    if (line.trim() === "") {
      endParagraph();
      continue;
    }
    if (inline.length > 0) inline.push(schema.node("hardBreak"));
    inline.push(schema.text(line));
  }
  endParagraph();
  return schema.node(
    "doc",
    null,
    paragraphs.length === 0 ? [schema.node("paragraph")] : paragraphs,
  );
};

/**
 * Whether a doc whose room has `stateVector` started from `seed`: each seed
 * is written under a client id of its own, which its room keeps for good.
 */
export const holdsSeed = (stateVector: Uint8Array, seed: Uint8Array): boolean => {
  const held = Y.decodeStateVector(stateVector);
  const own = Y.decodeStateVector(Y.encodeStateVectorFromUpdate(seed));
  return own.size > 0 && [...own].every(([client, clock]) => (held.get(client) ?? 0) >= clock);
};

const isImage = (node: ProseMirrorNode) => node.type.name === "docImage";

/** `doc` with every image taken out, and an empty paragraph where nothing else was. */
export const docWithoutImages = (doc: ProseMirrorNode): ProseMirrorNode => {
  if (doc.isTextblock || doc.isLeaf) return doc;
  const kept: Array<ProseMirrorNode> = [];
  doc.forEach((child) => {
    if (!isImage(child)) kept.push(docWithoutImages(child));
  });
  return doc.copy(Fragment.from(kept.length === 0 ? doc.type.schema.node("paragraph") : kept));
};

/** An image of the doc's own, in place of the one `doc` names. */
export interface OwnDocImage {
  readonly imageId: string;
  readonly width: number;
  readonly height: number;
}

/** The images of a doc that is there already, put in one by one ({@link startDocImages}). */
export interface DocImages {
  /** Puts the image `doc` names `imageId` everywhere it is there, as the doc's own. */
  readonly put: (imageId: string, own: OwnDocImage) => void;
  /** Everything put in since the last {@link DocImages.markSent}, for the doc's room. */
  readonly unsent: () => Uint8Array;
  readonly markSent: () => void;
  /** The size of the whole doc with them. */
  readonly size: () => number;
  readonly close: () => void;
}

/**
 * A copy of the doc that started as {@link docWithoutImages} of `doc`
 * (`update`), to put `doc`'s images where they are there. Only inserts, so
 * what someone wrote meanwhile stays; what it has not sent stays unsent,
 * and goes with the next.
 */
export const startDocImages = (update: Uint8Array, doc: ProseMirrorNode): DocImages => {
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, update);
  const placed = new Set<string>();
  let sent = Y.encodeStateVector(ydoc);
  return {
    put: (imageId, own) => {
      if (placed.has(imageId)) return;
      ydoc.transact(() =>
        insertInto(ydoc.getXmlFragment(docYjsFragmentName), doc, { imageId, own, placed }),
      );
      placed.add(imageId);
    },
    unsent: () => Y.encodeStateAsUpdate(ydoc, sent),
    markSent: () => {
      sent = Y.encodeStateVector(ydoc);
    },
    size: () => Y.encodeStateAsUpdate(ydoc).byteLength,
    close: () => ydoc.destroy(),
  };
};

const insertInto = (
  target: Y.XmlFragment,
  parent: ProseMirrorNode,
  next: {
    readonly imageId: string;
    readonly own: OwnDocImage;
    /** The images in already, which stand between the others. */
    readonly placed: ReadonlySet<string>;
  },
) => {
  let at = 0;
  parent.forEach((child) => {
    if (!isImage(child)) {
      const same = target.get(at);
      if (!child.isTextblock && !child.isLeaf && same instanceof Y.XmlElement) {
        insertInto(same, child, next);
      }
      at += 1;
      return;
    }
    const imageId = String(child.attrs["imageId"]);
    if (next.placed.has(imageId)) at += 1;
    if (imageId !== next.imageId) return;
    // y-tiptap stores an attribute as it is, though an element's are typed as text.
    const image = new Y.XmlElement<Record<string, string | number>>("docImage");
    for (const [name, value] of Object.entries({ ...child.attrs, ...next.own })) {
      if (typeof value === "string" || typeof value === "number") image.setAttribute(name, value);
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the same element, as Yjs types one
    target.insert(at, [image as unknown as Y.XmlElement]);
    at += 1;
  });
};
