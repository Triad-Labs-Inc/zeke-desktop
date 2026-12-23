import type { ChainedCommands, Editor } from "@tiptap/core";
import { isInTable } from "@tiptap/pm/tables";
import { insertTable } from "./docTables.ts";

/** The kinds a text block can be switched to from the toolbar or the slash menu. */
export type BlockKind =
  | "paragraph"
  | "heading1"
  | "heading2"
  | "heading3"
  | "bulletList"
  | "orderedList"
  | "taskList"
  | "blockquote"
  | "codeBlock";

type BlockSpec = {
  readonly label: string;
  readonly hint: string;
  readonly keywords: readonly string[];
  /** Adds the commands that make plain paragraphs into this kind. */
  readonly apply: (chain: ChainedCommands) => ChainedCommands;
};

const blockSpecs: Record<BlockKind, BlockSpec> = {
  paragraph: {
    label: "Text",
    hint: "Plain writing",
    keywords: ["text", "paragraph", "plain"],
    apply: (chain) => chain.setParagraph(),
  },
  heading1: {
    label: "Heading 1",
    hint: "Big section title",
    keywords: ["heading", "h1", "title"],
    apply: (chain) => chain.setHeading({ level: 1 }),
  },
  heading2: {
    label: "Heading 2",
    hint: "Medium section title",
    keywords: ["heading", "h2", "subtitle"],
    apply: (chain) => chain.setHeading({ level: 2 }),
  },
  heading3: {
    label: "Heading 3",
    hint: "Small section title",
    keywords: ["heading", "h3"],
    apply: (chain) => chain.setHeading({ level: 3 }),
  },
  bulletList: {
    label: "Bulleted list",
    hint: "A simple list",
    keywords: ["bulleted", "list", "bullet", "ul"],
    apply: (chain) => chain.toggleBulletList(),
  },
  orderedList: {
    label: "Numbered list",
    hint: "A list with numbers",
    keywords: ["numbered", "list", "ordered", "ol"],
    apply: (chain) => chain.toggleOrderedList(),
  },
  taskList: {
    label: "To-do list",
    hint: "Things to tick off",
    keywords: ["todo", "to-do", "task", "checkbox", "check"],
    apply: (chain) => chain.toggleTaskList(),
  },
  blockquote: {
    label: "Quote",
    hint: "Set a passage apart",
    keywords: ["quote", "blockquote", "citation"],
    apply: (chain) => chain.setBlockquote(),
  },
  codeBlock: {
    label: "Code block",
    hint: "Code in a fixed-width box",
    keywords: ["code", "snippet", "pre"],
    apply: (chain) => chain.setCodeBlock(),
  },
};

const isBlockKind = (key: string): key is BlockKind => Object.hasOwn(blockSpecs, key);

const blockKinds: readonly BlockKind[] = Object.keys(blockSpecs).filter(isBlockKind);

export type BlockOption = { readonly kind: BlockKind; readonly label: string };

export const blockOptions: readonly BlockOption[] = blockKinds.map((kind) => ({
  kind,
  label: blockSpecs[kind].label,
}));

export const blockLabel = (kind: BlockKind): string => blockSpecs[kind].label;

/** The kind of the block around the selection; the innermost list wins over its paragraph. */
export const activeBlockKind = (editor: Editor): BlockKind => {
  if (editor.isActive("codeBlock")) return "codeBlock";
  for (const level of [1, 2, 3] as const) {
    if (editor.isActive("heading", { level })) return `heading${level}`;
  }
  if (editor.isActive("taskList")) return "taskList";
  if (editor.isActive("orderedList")) return "orderedList";
  if (editor.isActive("bulletList")) return "bulletList";
  if (editor.isActive("blockquote")) return "blockquote";
  return "paragraph";
};

/**
 * Adds the commands that turn the selected blocks into `kind` to `chain`.
 * `clearNodes` first lifts the blocks out of any list or quote and makes
 * them paragraphs, so every switch starts from plain text: a list item
 * cannot hold a heading as its first child, and a code block cannot sit
 * in a list item.
 */
const applyBlockKind = (chain: ChainedCommands, kind: BlockKind): ChainedCommands =>
  blockSpecs[kind].apply(chain.clearNodes());

/**
 * Switches the selected blocks to `kind`. Does nothing when they already
 * are: lifting and rewrapping would split the selected items out of the
 * list or quote around them. "Text" always applies, since a selection over
 * mixed blocks also reads as "paragraph".
 */
export const setBlockKind = (editor: Editor, kind: BlockKind): void => {
  if (isInTable(editor.state)) {
    editor.commands.focus();
    return;
  }
  if (kind !== "paragraph" && activeBlockKind(editor) === kind) {
    editor.commands.focus();
    return;
  }
  applyBlockKind(editor.chain().focus(), kind).run();
};

export type SlashCommand = {
  readonly id: BlockKind | "divider" | "table" | "image" | "template" | "import";
  readonly label: string;
  readonly hint: string;
  readonly keywords: readonly string[];
};

export const slashCommands: readonly SlashCommand[] = [
  ...blockKinds.map((kind): SlashCommand => {
    const { label, hint, keywords } = blockSpecs[kind];
    return { id: kind, label, hint, keywords };
  }),
  {
    id: "table",
    label: "Table",
    hint: "Rows and columns",
    keywords: ["table", "grid", "columns", "rows"],
  },
  {
    id: "divider",
    label: "Divider",
    hint: "A line between sections",
    keywords: ["divider", "line", "rule", "hr", "separator"],
  },
];

/** `/image`, offered only when the app can upload images (board b212F). */
export const imageSlashCommand: SlashCommand = {
  id: "image",
  label: "Image",
  hint: "Or paste or drag an image in",
  keywords: ["image", "picture", "photo", "upload", "img"],
};

/** `/template`, offered when the host provides starter templates. */
export const templateSlashCommand: SlashCommand = {
  id: "template",
  label: "Template",
  hint: "Insert a starter template",
  keywords: ["template", "starter", "meeting", "brief", "spec", "runbook"],
};

/** `/import`, offered when the host can import local documents. */
export const importSlashCommand: SlashCommand = {
  id: "import",
  label: "Import file",
  hint: "Import .md, .html, or .txt",
  keywords: ["import", "file", "markdown", "html", "text", "upload", "md"],
};

export type SlashCommandOptions = {
  readonly withImage?: boolean;
  readonly withTemplate?: boolean;
  readonly withImport?: boolean;
};

/**
 * The slash commands whose label or keywords have a word starting with
 * `query`; `/image`, `/template`, and `/import` are included when enabled.
 */
export const filterSlashCommands = (
  query: string,
  options: boolean | SlashCommandOptions = false,
): readonly SlashCommand[] => {
  const opts: SlashCommandOptions = typeof options === "boolean" ? { withImage: options } : options;
  const extra: SlashCommand[] = [];
  if (opts.withImage) extra.push(imageSlashCommand);
  if (opts.withTemplate) extra.push(templateSlashCommand);
  if (opts.withImport) extra.push(importSlashCommand);
  const commands = extra.length === 0 ? slashCommands : [...slashCommands, ...extra];
  const needle = query.trim().toLowerCase();
  if (needle === "") return commands;
  return commands.filter((command) =>
    [
      ...command.label.toLowerCase().split(/[\s-]+/),
      command.label.toLowerCase(),
      ...command.keywords,
    ].some((word) => word.startsWith(needle)),
  );
};

export type SlashCommandHandlers = {
  readonly onPickImages?: () => void;
  readonly onPickTemplate?: () => void;
  readonly onImportFiles?: () => void;
};

/**
 * Removes the typed `/query` and applies `command`, in one transaction.
 * Host-backed commands (`/image`, `/template`, `/import`) remove the query
 * and invoke their callback.
 */
export const runSlashCommand = (
  editor: Editor,
  command: SlashCommand,
  range: { readonly from: number; readonly to: number },
  handlers?: (() => void) | SlashCommandHandlers,
): void => {
  const resolved: SlashCommandHandlers =
    typeof handlers === "function" ? { onPickImages: handlers } : (handlers ?? {});
  const chain = editor.chain().focus().deleteRange(range);
  if (command.id === "image") {
    chain.run();
    resolved.onPickImages?.();
    return;
  }
  if (command.id === "template") {
    chain.run();
    resolved.onPickTemplate?.();
    return;
  }
  if (command.id === "import") {
    chain.run();
    resolved.onImportFiles?.();
    return;
  }
  if (command.id === "table") {
    insertTable(editor, { replaceRange: range });
    return;
  }
  if (command.id === "divider") {
    chain.setHorizontalRule().run();
    return;
  }
  applyBlockKind(chain, command.id).run();
};
