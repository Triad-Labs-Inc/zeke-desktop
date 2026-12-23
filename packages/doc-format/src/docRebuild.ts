import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { prosemirrorToYDoc } from "@tiptap/y-tiptap";
import * as Y from "yjs";
import { decodeYDocFromUpdate, readProseMirrorDocFromYDoc } from "./docReading.ts";
import { docYjsFragmentName } from "./docSchema.ts";

/**
 * Encodes a ProseMirror document node into a fresh Yjs update on
 * {@link docYjsFragmentName}, destroying the temporary `Y.Doc` immediately.
 */
export const prosemirrorDocToYjsUpdate = (doc: ProseMirrorNode): Uint8Array => {
  const fresh = prosemirrorToYDoc(doc, docYjsFragmentName);
  try {
    return Y.encodeStateAsUpdate(fresh);
  } finally {
    fresh.destroy();
  }
};

/**
 * A doc's whole state written afresh from what it reads as: the same
 * blocks, marks and attributes, with none of the history its update
 * carries (deleted text, other writers' client ids). For a copy that
 * leaves the place it was written: a Studio doc published to a Space, or
 * a Space doc copied into Studio. Throws when the state does not read
 * with this schema (`readProseMirrorDocFromYDoc`).
 */
export const rebuildDocYjsUpdate = (update: Uint8Array): Uint8Array => {
  const source = decodeYDocFromUpdate(update);
  let doc;
  try {
    doc = readProseMirrorDocFromYDoc(source);
  } finally {
    source.destroy();
  }
  return prosemirrorDocToYjsUpdate(doc);
};
