import { Extension } from "@tiptap/core";
import { Fragment, type Node as ProseMirrorNode, Slice } from "@tiptap/pm/model";
import { Plugin, PluginKey, Selection, TextSelection, type EditorState } from "@tiptap/pm/state";
import { CellSelection, findTable, handlePaste as handleTablePaste } from "@tiptap/pm/tables";
import { yUndoPluginKey } from "@tiptap/y-tiptap";
import { filesOf } from "./imageUploads.ts";
import { maxMarkdownPasteChars, parseMarkdownToSlice } from "@zeke/doc-format/markdown";

/**
 * Automatic Markdown paste for Zeke Docs.
 *
 * When the user pastes plain-text Markdown (or plain text wrapped in styled
 * `<div>`/`<span>`/`<p>`/`<br>` HTML from editors, terminals, or Google Docs),
 * this plugin converts it directly into a ProseMirror `Slice` and dispatches it
 * without `uiEvent: "paste"` so Tiptap's inline `pasteRulesPlugin` cannot
 * corrupt code blocks or escaped punctuation.
 *
 * Ordinary plain text, standalone URLs (`LinkPreviewPaste`), genuine rich HTML,
 * internal ProseMirror copies (`data-pm-slice`), code blocks, and read-only
 * views are all left untouched; Shift+Cmd/Ctrl+V paste-as-plain-text and pastes
 * inside inline `code` stay strictly literal.
 */

const markdownPasteKey = new PluginKey("zekeDocMarkdownPaste");

const richHtmlElements: ReadonlySet<string> = new Set([
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "UL",
  "OL",
  "LI",
  "BLOCKQUOTE",
  "PRE",
  "CODE",
  "HR",
  "A",
  "STRONG",
  "EM",
  "I",
  "S",
  "DEL",
  "STRIKE",
  "U",
  "TABLE",
  "THEAD",
  "TBODY",
  "TR",
  "TD",
  "TH",
  "IMG",
  "FIGURE",
  "FIGCAPTION",
  "SVG",
  "INPUT",
  "SUB",
  "SUP",
  "MARK",
  "DL",
  "DT",
  "DD",
]);

const maxPlainWrapperHtmlChars = maxMarkdownPasteChars * 4;
const vsCodeMarkdownModes: ReadonlySet<string> = new Set(["markdown", "mdx", "plaintext"]);

/**
 * Whether `clipboardData` came from VS Code editing a non-Markdown code buffer
 * (e.g. Python, TypeScript, YAML), which `@tiptap/extension-code-block`'s
 * `codeBlockVSCodeHandler` turns into a language-tagged `codeBlock`.
 */
const isVsCodeSourceCodePaste = (clipboardData: DataTransfer | null): boolean => {
  const raw = clipboardData?.getData("vscode-editor-data") ?? "";
  if (raw === "") return false;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || !("mode" in parsed)) return false;
    const mode: unknown = parsed.mode;
    return typeof mode === "string" && mode !== "" && !vsCodeMarkdownModes.has(mode.toLowerCase());
  } catch {
    return false;
  }
};

const hasRichInlineStyle = (element: HTMLElement): boolean => {
  const fontWeight = element.style.fontWeight.trim().toLowerCase();
  if (fontWeight === "bold" || fontWeight === "bolder") return true;
  // Match `@tiptap/extension-bold`'s `parseHTML` rule (`/^(bold(er)?|[5-9]\d{2,})$/`).
  if (/^\d+$/.test(fontWeight) && Number.parseInt(fontWeight, 10) >= 500) return true;

  const fontStyle = element.style.fontStyle.trim().toLowerCase();
  if (fontStyle === "italic" || fontStyle === "oblique" || fontStyle.startsWith("oblique ")) {
    return true;
  }

  const decoration = element.style.textDecoration.toLowerCase();
  const decorationLine = element.style.textDecorationLine.toLowerCase();
  if (decoration.includes("line-through") || decorationLine.includes("line-through")) {
    return true;
  }

  return false;
};

/**
 * Whether `html` is only a plain-text wrapper (e.g. VS Code `<div>`/`<span>`,
 * browser `<p>`, or Google Docs `<b style="font-weight:normal">`) carrying the
 * same text as `plainText`, rather than genuine rich HTML or an internal
 * ProseMirror slice.
 */
export const isPlainTextHtmlWrapper = (html: string, plainText: string): boolean => {
  if (
    html === "" ||
    html.length > maxPlainWrapperHtmlChars ||
    plainText.length > maxPlainWrapperHtmlChars
  ) {
    return false;
  }
  if (typeof DOMParser === "undefined") return false;

  const normalizedPlain = plainText.replace(/\s+/g, "");
  if (normalizedPlain === "") return false;

  const doc = new DOMParser().parseFromString(html, "text/html");
  const { body } = doc;

  if (doc.querySelector("[data-pm-slice]") !== null) return false;

  for (const inert of body.querySelectorAll("style, script, noscript, template")) {
    inert.remove();
  }

  for (const element of body.querySelectorAll("*")) {
    const tag = element.tagName.toUpperCase();
    if (richHtmlElements.has(tag)) return false;
    if (element.hasAttribute("data-comment-id")) return false;

    if (element instanceof HTMLElement) {
      if (tag === "B") {
        // Match `@tiptap/extension-bold`'s `b` rule: only `font-weight: normal` is non-bold.
        const weight = element.style.fontWeight.trim().toLowerCase();
        if (weight !== "normal") return false;
      }
      if (hasRichInlineStyle(element)) return false;
    } else if (tag === "B") {
      return false;
    }
  }

  const normalizedBody = (body.textContent ?? "").replace(/\s+/g, "");
  return normalizedBody === normalizedPlain;
};

/** Whether the caret or the entire non-empty text selection sits inside an inline `code` mark. */
export const isInsideInlineCode = (state: EditorState): boolean => {
  const codeType = state.schema.marks["code"];
  if (codeType === undefined) return false;
  const { selection } = state;
  if (!(selection instanceof TextSelection)) return false;
  const { from, to, empty, $from, $to } = selection;
  if (!$from.parent.inlineContent) return false;
  if (empty) {
    const marks = state.storedMarks ?? $from.marks();
    return codeType.isInSet(marks) !== undefined;
  }
  if (!$from.sameParent($to)) return false;
  let hasInline = false;
  let allCode = true;
  state.doc.nodesBetween(from, to, (node) => {
    if (!allCode) return false;
    if (node.isInline) {
      hasInline = true;
      if (codeType.isInSet(node.marks) === undefined) {
        allCode = false;
        return false;
      }
    }
    return true;
  });
  return hasInline && allCode;
};

/** Builds inline `code`-marked nodes for literal text, turning newlines into `hardBreak`s. */
const inlineCodeSliceOf = (text: string, state: EditorState): Slice | null => {
  const codeType = state.schema.marks["code"];
  if (codeType === undefined) return null;
  const mark = [codeType.create()];
  const normalized = text.replace(/\r\n?/g, "\n");
  const hardBreakType = state.schema.nodes["hardBreak"];
  if (!normalized.includes("\n") || hardBreakType === undefined) {
    return new Slice(Fragment.from(state.schema.text(normalized, mark)), 0, 0);
  }
  const nodes: ProseMirrorNode[] = [];
  const lines = normalized.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line !== "") {
      nodes.push(state.schema.text(line, mark));
    }
    if (i < lines.length - 1) {
      nodes.push(hardBreakType.create());
    }
  }
  if (nodes.length === 0) return null;
  return new Slice(Fragment.from(nodes), 0, 0);
};

/** Matches ProseMirror's internal `sliceSingleNode` check used in `doPaste`. */
const sliceSingleNode = (slice: Slice): ProseMirrorNode | null =>
  slice.openStart === 0 && slice.openEnd === 0 && slice.content.childCount === 1
    ? slice.content.firstChild
    : null;

const sliceHasNonParagraphBlock = (slice: Slice): boolean => {
  let found = false;
  slice.content.forEach((child) => {
    if (child.type.name !== "paragraph") {
      found = true;
    }
  });
  return found;
};

/** Appends a trailing empty paragraph if the doc ends with a table (prevents touch traps on mobile). */
const appendTrailingParagraphIfEndingWithTable = (
  tr: EditorState["tr"],
  schema: EditorState["schema"],
) => {
  const paragraphType = schema.nodes["paragraph"];
  if (paragraphType !== undefined && tr.doc.lastChild?.type.name === "table") {
    tr.insert(tr.doc.content.size, paragraphType.create());
  }
};

export const MarkdownPaste = Extension.create({
  name: "zekeDocMarkdownPaste",
  // Run before `Link` (`priority: 1000`, `handlePasteLink`) and `LinkPreviewPaste`
  // (`priority: 100`) so Shift+paste and inline-code pastes stay strictly literal
  // instead of linking selections or queueing link previews. Standalone URLs, empty/file
  // pastes (`DocImageUploads`), and non-Markdown VS Code pastes (`codeBlockVSCodeHandler`)
  // still return `false` and fall through normally.
  priority: 1010,
  addProseMirrorPlugins() {
    let pendingPlainText = false;
    return [
      new Plugin({
        key: markdownPasteKey,
        props: {
          handleDOMEvents: {
            paste: () => {
              // Fires before `parseFromClipboard`/`transformPasted` so stale state
              // can never cross paste events even if another plugin intercepts.
              pendingPlainText = false;
              return false;
            },
          },
          transformPasted: (slice, _view, plainText) => {
            pendingPlainText = plainText;
            return slice;
          },
          handleDrop: () => {
            pendingPlainText = false;
            return false;
          },
          handlePaste: (view, event, slice) => {
            const isPlainText = pendingPlainText;
            pendingPlainText = false;

            if (!view.editable) return false;
            if (view.state.selection.$from.parent.type.spec.code === true) return false;

            if (isPlainText) {
              if (slice.size === 0) {
                return filesOf(event.clipboardData).length === 0;
              }
              yUndoPluginKey.getState(view.state)?.undoManager.stopCapturing();
              const singleNode = sliceSingleNode(slice);
              const tr =
                singleNode !== null
                  ? view.state.tr.replaceSelectionWith(singleNode, true)
                  : view.state.tr.replaceSelection(slice);
              view.dispatch(
                tr.scrollIntoView().setMeta("paste", true).setMeta("preventAutolink", true),
              );
              return true;
            }

            const text = event.clipboardData?.getData("text/plain") ?? "";
            const html = event.clipboardData?.getData("text/html") ?? "";

            if (isInsideInlineCode(view.state)) {
              if (text === "") return false;
              if (html !== "" && !isPlainTextHtmlWrapper(html, text)) return false;
              const codeSlice = inlineCodeSliceOf(text, view.state);
              if (codeSlice === null) return false;
              yUndoPluginKey.getState(view.state)?.undoManager.stopCapturing();
              view.dispatch(
                view.state.tr
                  .replaceSelection(codeSlice)
                  .scrollIntoView()
                  .setMeta("paste", true)
                  .setMeta("preventAutolink", true),
              );
              return true;
            }

            if (text.trim() === "" || text.length > maxMarkdownPasteChars) return false;
            if (isVsCodeSourceCodePaste(event.clipboardData)) return false;
            if (html !== "" && !isPlainTextHtmlWrapper(html, text)) return false;

            const markdownSlice = parseMarkdownToSlice(text, view.state.schema);
            if (markdownSlice === null) return false;

            yUndoPluginKey.getState(view.state)?.undoManager.stopCapturing();
            const enclosing =
              findTable(view.state.selection.$head) ?? findTable(view.state.selection.$from);
            const hasNonParagraph = sliceHasNonParagraphBlock(markdownSlice);
            if (enclosing !== null) {
              const singleTable = sliceSingleNode(markdownSlice);
              if (
                ((singleTable !== null && singleTable.type.name === "table") ||
                  (view.state.selection instanceof CellSelection && !hasNonParagraph)) &&
                handleTablePaste(view, event, markdownSlice)
              ) {
                return true;
              }
              if (hasNonParagraph) {
                // Table cells only accept `paragraph+`, so inserting non-paragraph blocks
                // (headings, lists, quotes, code blocks, dividers, or mixed tables) via
                // `replaceSelection` would shatter the table. Insert cleanly after it instead.
                const insertPos = enclosing.pos + enclosing.node.nodeSize;
                const tr = view.state.tr.insert(insertPos, markdownSlice.content);
                const insertedEnd = insertPos + markdownSlice.content.size;
                appendTrailingParagraphIfEndingWithTable(tr, view.state.schema);
                tr.setSelection(Selection.near(tr.doc.resolve(insertedEnd), -1));
                view.dispatch(
                  tr.scrollIntoView().setMeta("paste", true).setMeta("preventAutolink", true),
                );
                return true;
              }
            }
            const tr = view.state.tr.replaceSelection(markdownSlice);
            if (hasNonParagraph) {
              appendTrailingParagraphIfEndingWithTable(tr, view.state.schema);
            }
            view.dispatch(
              tr.scrollIntoView().setMeta("paste", true).setMeta("preventAutolink", true),
            );
            return true;
          },
        },
      }),
    ];
  },
});
