import type { Node as ProseMirrorNode, Schema } from "@tiptap/pm/model";
import { prosemirrorToYDoc } from "@tiptap/y-tiptap";
import { studioMaxDocumentTitleLength } from "@zeke/shared/studioDocumentContracts";
import * as Y from "yjs";
import { buildDocSchema, docYjsFragmentName } from "./docSchema.ts";
import { type MarkdownLeftOut, parseMarkdownFile } from "./markdownParse.ts";

/**
 * A Markdown file as a prose doc. One way only: some of Markdown has no
 * place in a doc (deeper headings, pictures, links to local files), so a doc
 * made here never says what the file held, and nothing may write it back.
 */
export interface MarkdownDoc {
  /** The file's only top heading when it opens with it, taken out of the body; `null` without one. */
  readonly title: string | null;
  /** The body's Yjs state: the same blocks for the same text, under a new client id each time. */
  readonly update: Uint8Array;
  readonly leftOut: Readonly<MarkdownLeftOut>;
}

/** The longest file read: the doc is built at once, and a longer one would hold up its thread. */
export const maxMarkdownFileChars = 500_000;

let sharedSchema: Schema | undefined;

/** `text` without a byte order mark or front matter, and that front matter, if it has any. */
const splitFrontMatter = (text: string) => {
  const source = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  // A `---` line may also be a rule: only one followed by a `key:` line opens front matter.
  const opening = /^---[ \t]*\n(?=[\w-]+[ \t]*:)/.exec(source);
  if (opening === null) {
    return { frontMatter: null, body: source };
  }
  const closing = /^(?:---|\.\.\.)[ \t]*$/m.exec(source.slice(opening[0].length));
  if (closing === null) {
    return { frontMatter: null, body: source };
  }
  const start = opening[0].length;
  return {
    frontMatter: source.slice(start, start + closing.index).trimEnd(),
    body: source.slice(start + closing.index + closing[0].length),
  };
};

const isTopHeading = (node: ProseMirrorNode | undefined): node is ProseMirrorNode =>
  node?.type.name === "heading" && node.attrs["level"] === 1;

/** The blocks after the title, and the title: a doc shows its own above its body. */
const splitTitle = (blocks: ReadonlyArray<ProseMirrorNode>) => {
  const [first, ...rest] = blocks;
  if (!isTopHeading(first) || rest.some(isTopHeading)) {
    return { title: null, body: blocks };
  }
  const title = first.textContent.replace(/\s+/g, " ").trim();
  return title === "" || title.length > studioMaxDocumentTitleLength
    ? { title: null, body: blocks }
    : { title, body: rest };
};

/** `text` as a doc, or `null` when it is longer than {@link maxMarkdownFileChars} or makes no valid doc. */
export const markdownToDoc = (text: string): MarkdownDoc | null => {
  if (text.length > maxMarkdownFileChars) {
    return null;
  }
  const schema = (sharedSchema ??= buildDocSchema());
  const { frontMatter, body } = splitFrontMatter(text);
  const { blocks, leftOut } = parseMarkdownFile(body, schema);
  const split = splitTitle(blocks);
  const all = [
    ...(frontMatter === null || frontMatter === ""
      ? []
      : [schema.node("codeBlock", { language: "yaml" }, schema.text(frontMatter))]),
    ...split.body,
  ];
  const doc = schema.node("doc", null, all.length === 0 ? [schema.node("paragraph")] : all);
  try {
    doc.check();
  } catch {
    return null;
  }
  const ydoc = prosemirrorToYDoc(doc, docYjsFragmentName);
  try {
    return { title: split.title, update: Y.encodeStateAsUpdate(ydoc), leftOut };
  } finally {
    ydoc.destroy();
  }
};
