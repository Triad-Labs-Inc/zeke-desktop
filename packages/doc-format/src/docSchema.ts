import { getSchema, type AnyExtension } from "@tiptap/core";
import { Blockquote } from "@tiptap/extension-blockquote";
import { Bold } from "@tiptap/extension-bold";
import { Code } from "@tiptap/extension-code";
import { CodeBlock } from "@tiptap/extension-code-block";
import { Collaboration } from "@tiptap/extension-collaboration";
import { Document } from "@tiptap/extension-document";
import { HardBreak } from "@tiptap/extension-hard-break";
import { Heading } from "@tiptap/extension-heading";
import { HorizontalRule } from "@tiptap/extension-horizontal-rule";
import { Italic } from "@tiptap/extension-italic";
import { Link } from "@tiptap/extension-link";
import { BulletList, ListItem, OrderedList, TaskItem, TaskList } from "@tiptap/extension-list";
import { Paragraph } from "@tiptap/extension-paragraph";
import { Strike } from "@tiptap/extension-strike";
import { Text } from "@tiptap/extension-text";
import type { Schema } from "@tiptap/pm/model";
import { docFormatVersion } from "@zeke/shared/docRules";
import type * as Y from "yjs";
import { BlockId } from "./blockIds.ts";
import { CommentMark } from "./commentMark.ts";
import { isSafeDocLinkUrl } from "./docLinks.ts";
import { DocImage, DocLinkPreview } from "./docMediaNodes.ts";
import { Table, TableCell, TableHeader, TableRow } from "./docTableNodes.ts";

export { docFormatVersion };

/**
 * The `Y.XmlFragment` that holds a doc's text. "default" is what Tiptap's
 * `Collaboration` reads when given no `field`; naming it here keeps the
 * editor and the server's reader on the same fragment.
 */
export const docYjsFragmentName = "default";

/** The heading levels a doc offers. */
export const docHeadingLevels = [1, 2, 3] as const;

/**
 * The extensions that make the doc schema of `docFormatVersion`, in order
 * (version 2 added `DocImage` and `DocLinkPreview`; version 3 added
 * `Table`, `TableRow`, `TableHeader`, and `TableCell`). No undo
 * history: with Yjs, undo comes from `Collaboration`'s own Yjs undo.
 *
 * Every node or mark added here changes what a stored doc may hold: raise
 * `docFormatVersion` in `@zeke/shared/docRules` with it, since a client
 * whose schema lacks a node drops the text inside it.
 */
export const createDocExtensions = (): AnyExtension[] => [
  Document,
  Paragraph,
  Text,
  Heading.configure({ levels: [...docHeadingLevels] }),
  BulletList,
  OrderedList,
  ListItem,
  TaskList,
  TaskItem.configure({ nested: true }),
  Blockquote,
  CodeBlock,
  HorizontalRule,
  DocImage,
  DocLinkPreview,
  Table,
  TableRow,
  TableHeader,
  TableCell,
  HardBreak,
  Bold,
  Italic,
  Strike,
  Code,
  Link.configure({
    // The app opens links itself, after asking; never on a bare click.
    openOnClick: false,
    defaultProtocol: "https",
    isAllowedUri: (url) => isSafeDocLinkUrl(url),
    // Autolink runs `isAllowedUri` on the typed text before this, so a bare
    // `fernhill.example` is never linked by itself.
    shouldAutoLink: (url) => isSafeDocLinkUrl(url),
  }),
  CommentMark,
  BlockId,
];

/**
 * {@link createDocExtensions} bound to `ydoc` for live editing. Adds only
 * `Collaboration`, which brings plugins and no node or mark, so the
 * schema stays the one {@link buildDocSchema} builds.
 */
export const createCollaborativeDocExtensions = (ydoc: Y.Doc): AnyExtension[] => [
  ...createDocExtensions(),
  Collaboration.configure({ document: ydoc, field: docYjsFragmentName }),
];

/**
 * The ProseMirror schema of a doc, built without an editor or a DOM, so
 * the Worker can read docs with the same schema the editor writes them in.
 */
export const buildDocSchema = (): Schema => getSchema(createDocExtensions());
