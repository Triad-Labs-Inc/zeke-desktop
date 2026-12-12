import type { MarkType, Schema } from "@tiptap/pm/model";
import { encodeAny, toBase64 } from "lib0/buffer";
import { digest } from "lib0/hash/sha256";
import * as Y from "yjs";
import { buildDocSchema, docYjsFragmentName } from "./docSchema.ts";

/**
 * Adds a comment's mark to the text it is about, straight in the Yjs doc:
 * the doc room does this for a commenter, who may not send updates of
 * their own (`docRoomCore.ts`). It only formats `Y.XmlText` runs, so it
 * never reads the doc through a ProseMirror schema and never rewrites a
 * node, an attribute or another mark: a doc holding content this schema
 * does not know keeps it.
 *
 * It still asks the schema where a comment may go. y-tiptap deletes a
 * whole Yjs element whose content the schema refuses, for every client:
 * a comment mark inside a `codeBlock` (`marks: ""`) or over inline `code`
 * (`excludes: "_"`) would erase that block. So text in a node that does
 * not allow the mark, in a node or beside a mark the schema does not
 * know, or under a mark that excludes it, is left unmarked.
 */

let sharedSchema: Schema | undefined;
const docSchema = (): Schema => (sharedSchema ??= buildDocSchema());

/** Bytes kept from the SHA-256 digest, as y-tiptap's `hashOfJSON` keeps. */
const hashBytes = 6;

/**
 * The Yjs attribute key y-tiptap writes for a comment mark. `CommentMark`
 * has `excludes: ""`, so y-tiptap treats it as an overlapping mark and
 * keys each one `comment--<hash>`, the hash of the mark's JSON
 * (`hashOfJSON` in y-tiptap). Writing the same key the editor would means
 * the editor reads the mark back as its own and never rewrites the run.
 */
export const commentMarkAttrKey = (commentId: string): string => {
  // Key order matters: ProseMirror's `Mark.toJSON` writes `type` first.
  const hash = digest(encodeAny({ type: "comment", attrs: { commentId } }));
  for (let index = hashBytes; index < hash.length; index += 1) {
    hash[index % hashBytes] = (hash[index % hashBytes] ?? 0) ^ (hash[index] ?? 0);
  }
  return `comment--${toBase64(hash.slice(0, hashBytes))}`;
};

/** Where a comment's text starts and ends, as encoded Yjs relative positions. */
export interface DocCommentAnchorBytes {
  readonly start: Uint8Array;
  readonly end: Uint8Array;
}

/** A text run and where its first character falls in the fragment's text order. */
interface TextRun {
  readonly text: Y.XmlText;
  readonly from: number;
}

/**
 * The fragment's text in document order: every `Y.XmlText` with the place
 * of its first character, and the place of each gap between an element's
 * children (a position Yjs gives as `type` and child `index`).
 */
const readTextOrder = (fragment: Y.XmlFragment) => {
  const runs: Array<TextRun> = [];
  const gaps = new Map<unknown, Array<number>>();
  let place = 0;
  const visit = (parent: Y.XmlFragment | Y.XmlElement) => {
    const before: Array<number> = [];
    gaps.set(parent, before);
    parent.toArray().forEach((child) => {
      before.push(place);
      if (child instanceof Y.XmlText) {
        runs.push({ text: child, from: place });
        place += child.length;
      } else if (child instanceof Y.XmlElement) {
        visit(child);
      }
      // `Y.XmlHook` holds no text: skipped.
    });
    before.push(place);
  };
  visit(fragment);
  return { runs, gaps, runStarts: new Map(runs.map((run) => [run.text, run.from])) };
};

const decodePosition = (bytes: Uint8Array): Y.RelativePosition | null => {
  if (bytes.length === 0) {
    return null;
  }
  try {
    return Y.decodeRelativePosition(bytes);
  } catch {
    return null;
  }
};

/** True when the node holding `text` is one the schema knows and lets carry a comment. */
const allowsCommentIn = (text: Y.XmlText, schema: Schema, commentType: MarkType): boolean => {
  const parent = text.parent;
  if (!(parent instanceof Y.XmlElement)) {
    return false;
  }
  const nodeType = schema.nodes[parent.nodeName];
  return nodeType !== undefined && nodeType.allowsMarkType(commentType);
};

/** y-tiptap keys an overlapping mark `<name>--<8 base64 chars>`; any other mark by its name. */
const markNameOf = (attrKey: string): string => attrKey.replace(/--[a-zA-Z0-9+/=]{8}$/, "");

interface TextSegment {
  readonly text: Y.XmlText;
  readonly offset: number;
  readonly length: number;
}

/**
 * The parts of `text` between `from` and `to` a comment mark may cover:
 * string runs whose every mark the schema knows and none of which
 * excludes a comment (inline `code` excludes every other mark).
 */
const markableSegments = (
  text: Y.XmlText,
  from: number,
  to: number,
  schema: Schema,
  commentType: MarkType,
): Array<TextSegment> => {
  const segments: Array<TextSegment> = [];
  let place = 0;
  // `toDelta` is typed `any`: each op is `{ insert, attributes? }`.
  const delta: unknown = text.toDelta();
  const ops: ReadonlyArray<unknown> = Array.isArray(delta) ? delta : [];
  for (const op of ops) {
    const insert: unknown = typeof op === "object" && op !== null ? Reflect.get(op, "insert") : "";
    const attributes: unknown =
      typeof op === "object" && op !== null ? Reflect.get(op, "attributes") : undefined;
    const length = typeof insert === "string" ? insert.length : 1;
    const segFrom = Math.max(from, place);
    const segTo = Math.min(to, place + length);
    place += length;
    if (segTo <= segFrom || typeof insert !== "string") {
      continue;
    }
    const markKeys =
      typeof attributes === "object" && attributes !== null ? Object.keys(attributes) : [];
    const allowed = markKeys.every((attrKey) => {
      const markType = schema.marks[markNameOf(attrKey)];
      return markType !== undefined && !markType.excludes(commentType);
    });
    if (allowed) {
      segments.push({ text, offset: segFrom, length: segTo - segFrom });
    }
  }
  return segments;
};

/**
 * Formats the text between `anchor.start` and `anchor.end` with the mark
 * of `commentId`, in one transaction, and returns just the update that
 * made (what the room stores and relays). `null`, with the doc untouched,
 * when either position cannot be read, falls outside the doc's fragment,
 * the range is empty or reversed, or it covers no character a comment
 * may mark.
 */
export const applyCommentMarkToYDoc = (
  ydoc: Y.Doc,
  anchor: DocCommentAnchorBytes,
  commentId: string,
): Uint8Array | null => {
  const startPosition = decodePosition(anchor.start);
  const endPosition = decodePosition(anchor.end);
  if (startPosition === null || endPosition === null) {
    return null;
  }
  const fragment = ydoc.getXmlFragment(docYjsFragmentName);
  let start: Y.AbsolutePosition | null;
  let end: Y.AbsolutePosition | null;
  try {
    start = Y.createAbsolutePositionFromRelativePosition(startPosition, ydoc);
    end = Y.createAbsolutePositionFromRelativePosition(endPosition, ydoc);
  } catch {
    return null;
  }
  if (start === null || end === null) {
    return null;
  }
  const order = readTextOrder(fragment);
  const placeOf = (position: Y.AbsolutePosition): number | null => {
    if (position.type instanceof Y.XmlText) {
      const runFrom = order.runStarts.get(position.type);
      return runFrom === undefined
        ? null
        : runFrom + Math.min(position.index, position.type.length);
    }
    return order.gaps.get(position.type)?.[position.index] ?? null;
  };
  const from = placeOf(start);
  const to = placeOf(end);
  if (from === null || to === null || from >= to) {
    return null;
  }
  const schema = docSchema();
  const commentType = schema.marks["comment"];
  if (commentType === undefined) {
    return null;
  }
  const segments = order.runs.flatMap((run) => {
    const sliceFrom = Math.max(from, run.from);
    const sliceTo = Math.min(to, run.from + run.text.length);
    if (sliceTo <= sliceFrom || !allowsCommentIn(run.text, schema, commentType)) {
      return [];
    }
    return markableSegments(
      run.text,
      sliceFrom - run.from,
      sliceTo - run.from,
      schema,
      commentType,
    );
  });
  if (segments.length === 0) {
    return null;
  }
  const key = commentMarkAttrKey(commentId);
  const updates: Array<Uint8Array> = [];
  const keep = (update: Uint8Array) => updates.push(update);
  ydoc.on("update", keep);
  try {
    ydoc.transact(() => {
      for (const segment of segments) {
        segment.text.format(segment.offset, segment.length, { [key]: { commentId } });
      }
    });
  } finally {
    ydoc.off("update", keep);
  }
  if (updates.length === 0) {
    return null;
  }
  return updates.length === 1 && updates[0] !== undefined ? updates[0] : Y.mergeUpdates(updates);
};

/**
 * A doc's Yjs state with every comment mark taken off, for a copy of a
 * kept version opened as a new doc: the copy has none of the original's
 * comments, so it should show no comment highlight either.
 *
 * It formats each `comment` mark's key to `null` on a fresh local
 * `Y.Doc`, as `applyCommentMarkToYDoc` adds them, and never reads the doc
 * through a ProseMirror schema: every other mark, every block id and
 * every node or attribute the schema does not know is kept as it was.
 * Answers the whole state (`Y.encodeStateAsUpdate`); `update` must be
 * one a `Y.Doc` can apply.
 */
export const stripCommentMarksFromYjsUpdate = (update: Uint8Array): Uint8Array => {
  const ydoc = new Y.Doc();
  try {
    Y.applyUpdate(ydoc, update);
    const marked: Array<{ text: Y.XmlText; offset: number; length: number; key: string }> = [];
    const visit = (parent: Y.XmlFragment | Y.XmlElement) => {
      for (const child of parent.toArray()) {
        if (child instanceof Y.XmlText) {
          let place = 0;
          // `toDelta` is typed `any`: each op is `{ insert, attributes? }`.
          const delta: unknown = child.toDelta();
          const ops: ReadonlyArray<unknown> = Array.isArray(delta) ? delta : [];
          for (const op of ops) {
            const insert: unknown =
              typeof op === "object" && op !== null ? Reflect.get(op, "insert") : "";
            const attributes: unknown =
              typeof op === "object" && op !== null ? Reflect.get(op, "attributes") : undefined;
            const length = typeof insert === "string" ? insert.length : 1;
            if (typeof attributes === "object" && attributes !== null) {
              for (const key of Object.keys(attributes)) {
                if (markNameOf(key) === "comment") {
                  marked.push({ text: child, offset: place, length, key });
                }
              }
            }
            place += length;
          }
        } else if (child instanceof Y.XmlElement) {
          visit(child);
        }
      }
    };
    visit(ydoc.getXmlFragment(docYjsFragmentName));
    if (marked.length > 0) {
      ydoc.transact(() => {
        for (const run of marked) {
          run.text.format(run.offset, run.length, { [run.key]: null });
        }
      });
    }
    return Y.encodeStateAsUpdate(ydoc);
  } finally {
    ydoc.destroy();
  }
};
