import { Fragment, type Node as ProseMirrorNode, type Schema } from "@tiptap/pm/model";
import { prosemirrorToYDoc } from "@tiptap/y-tiptap";
import * as Y from "yjs";
import { buildDocSchema, docYjsFragmentName } from "./docSchema.ts";

/**
 * A new doc's first state, made outside an editor from a file of the
 * person's. A create takes no images (they are rows of a doc that is not
 * there yet), so the doc starts as its text alone ({@link docWithoutImages}),
 * and its images are put in once they are the doc's own
 * ({@link insertDocImages}).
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

/**
 * The whole state of a doc that started as {@link docWithoutImages} of
 * `doc` (`update`), with each of `doc`'s images put where it is there;
 * `ownImageOf` answers the doc's own by the id `doc` has, and one without
 * is left out. Only inserts, so what someone wrote meanwhile stays.
 */
export const insertDocImages = (
  update: Uint8Array,
  doc: ProseMirrorNode,
  ownImageOf: (imageId: string) => OwnDocImage | undefined,
): Uint8Array => {
  const ydoc = new Y.Doc();
  try {
    Y.applyUpdate(ydoc, update);
    ydoc.transact(() => insertInto(ydoc.getXmlFragment(docYjsFragmentName), doc, ownImageOf));
    return Y.encodeStateAsUpdate(ydoc);
  } finally {
    ydoc.destroy();
  }
};

const insertInto = (
  target: Y.XmlFragment,
  parent: ProseMirrorNode,
  ownImageOf: (imageId: string) => OwnDocImage | undefined,
) => {
  let at = 0;
  parent.forEach((child) => {
    if (!isImage(child)) {
      const same = target.get(at);
      if (!child.isTextblock && !child.isLeaf && same instanceof Y.XmlElement) {
        insertInto(same, child, ownImageOf);
      }
      at += 1;
      return;
    }
    const own = ownImageOf(String(child.attrs["imageId"]));
    if (own === undefined) return;
    // y-tiptap stores an attribute as it is, though an element's are typed as text.
    const image = new Y.XmlElement<Record<string, string | number>>("docImage");
    for (const [name, value] of Object.entries({ ...child.attrs, ...own })) {
      if (typeof value === "string" || typeof value === "number") image.setAttribute(name, value);
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the same element, as Yjs types one
    target.insert(at, [image as unknown as Y.XmlElement]);
    at += 1;
  });
};
