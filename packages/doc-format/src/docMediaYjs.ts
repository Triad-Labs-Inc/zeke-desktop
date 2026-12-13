import * as Y from "yjs";
import { docYjsFragmentName } from "./docSchema.ts";

/**
 * The media blocks of a doc's Yjs state, read and rewritten straight in
 * Yjs, as `docCommentMarks.ts` does: never through a ProseMirror schema,
 * so a doc holding content this schema does not know keeps it. The server
 * uses them to copy a kept version's images into the new doc.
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

/** The string attribute `name` of every `nodeName` element of `update`, each once, in document order. */
const collectAttribute = (update: Uint8Array, nodeName: string, name: string) => {
  const ydoc = new Y.Doc();
  try {
    Y.applyUpdate(ydoc, update);
    const values = new Set<string>();
    for (const element of elementsOf(ydoc.getXmlFragment(docYjsFragmentName))) {
      if (element.nodeName !== nodeName) {
        continue;
      }
      const value: unknown = element.getAttribute(name);
      if (typeof value === "string" && value !== "") {
        values.add(value);
      }
    }
    return [...values];
  } finally {
    ydoc.destroy();
  }
};

/**
 * The `imageId` of every image block in a doc's whole state, each once, in
 * document order. They are the ids as the doc holds them: the server
 * still checks each is an image of the doc. Throws on bytes a `Y.Doc`
 * cannot apply.
 */
export const collectDocImageIdsFromYjsUpdate = (update: Uint8Array): ReadonlyArray<string> =>
  collectAttribute(update, "docImage", "imageId");

/**
 * The `url` of every link preview block in a doc's whole state, each
 * once, in document order. Throws on bytes a `Y.Doc` cannot apply.
 */
export const collectDocLinkPreviewUrlsFromYjsUpdate = (update: Uint8Array): ReadonlyArray<string> =>
  collectAttribute(update, "docLinkPreview", "url");

/**
 * A doc's whole state with each image block's `imageId` replaced by the
 * id `idMap` gives it, for a copy whose images were copied under new ids.
 * An image block whose id `idMap` lacks loses its `imageId` (the editor
 * and the public page then draw no picture for it): its image is not one
 * of the copy's, so the copy must not name it. The block itself stays,
 * so the doc's structure stays one the schema reads. Every other node,
 * mark and attribute is kept. Answers the whole state
 * (`Y.encodeStateAsUpdate`); throws on bytes a `Y.Doc` cannot apply.
 */
export const rewriteDocImageIdsInYjsUpdate = (
  update: Uint8Array,
  idMap: ReadonlyMap<string, string>,
): Uint8Array => {
  const ydoc = new Y.Doc();
  try {
    Y.applyUpdate(ydoc, update);
    const images = elementsOf(ydoc.getXmlFragment(docYjsFragmentName)).filter(
      (element) => element.nodeName === "docImage",
    );
    if (images.length > 0) {
      ydoc.transact(() => {
        for (const image of images) {
          const imageId: unknown = image.getAttribute("imageId");
          const next = typeof imageId === "string" ? idMap.get(imageId) : undefined;
          if (next !== undefined) {
            image.setAttribute("imageId", next);
          } else if (imageId !== undefined && imageId !== null) {
            image.removeAttribute("imageId");
          }
        }
      });
    }
    return Y.encodeStateAsUpdate(ydoc);
  } finally {
    ydoc.destroy();
  }
};
