import { Extension } from "@tiptap/core";
import type { Mark, Slice } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { ReplaceStep } from "@tiptap/pm/transform";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import type { DocAccessRole } from "@zeke/shared/docRules";

/**
 * How comments show in the body. The doc holds a `comment` mark with an
 * id on each commented run; whether that comment is open, selected or
 * resolved lives in Postgres, so the caller says it here and this plugin
 * draws it as decorations: a resolved comment loses its underline without
 * anyone touching the doc. A viewer sees no comments at all: nothing is
 * drawn and clicks on commented text do nothing.
 *
 * Kept out of React like the others' cursors (`remoteCursors.ts`): the
 * caller writes what to draw into a box and dispatches
 * {@link commentHighlightsKey}, so neither typing nor a new comment list
 * renders the editor.
 */

export interface CommentHighlightsInput {
  readonly mode: DocAccessRole;
  /** The comments to draw: open ones only. */
  readonly openCommentIds: ReadonlySet<string>;
  readonly activeCommentId: string | null;
  /** The text a new comment is being written about, kept highlighted meanwhile. */
  readonly draftRange: { readonly from: number; readonly to: number } | null;
}

export interface CommentHighlightsOptions {
  /** Read at draw time, so new values need no new editor. */
  readonly read: () => CommentHighlightsInput;
  /** Read at click time. */
  readonly onSelectComment: () => ((commentId: string) => void) | undefined;
}

export const noCommentHighlights: CommentHighlightsInput = {
  mode: "view",
  openCommentIds: new Set(),
  activeCommentId: null,
  draftRange: null,
};

export const commentHighlightsKey = new PluginKey<HighlightState>("zekeDocCommentHighlights");

interface HighlightState {
  readonly comments: DecorationSet;
  readonly draft: DecorationSet;
  /** The draft range the `draft` decorations were built from, to map rather than rebuild. */
  readonly draftFrom: CommentHighlightsInput["draftRange"];
}

const commentIdsAt = (marks: ReadonlyArray<Mark>) =>
  marks.flatMap((mark) => {
    if (mark.type.name !== "comment") return [];
    const id: unknown = mark.attrs["commentId"];
    return typeof id === "string" ? [id] : [];
  });

const commentDecorations = (state: EditorState, input: CommentHighlightsInput) => {
  if (input.mode === "view" || input.openCommentIds.size === 0) return DecorationSet.empty;
  const decorations: Array<Decoration> = [];
  state.doc.descendants((node, pos) => {
    if (!node.isText) return true;
    const open = commentIdsAt(node.marks).filter((id) => input.openCommentIds.has(id));
    if (open.length === 0) return false;
    const active = input.activeCommentId !== null && open.includes(input.activeCommentId);
    decorations.push(
      Decoration.inline(pos, pos + node.nodeSize, {
        class: active
          ? "zeke-doc-comment--open zeke-doc-comment--active"
          : "zeke-doc-comment--open",
      }),
    );
    return false;
  });
  return DecorationSet.create(state.doc, decorations);
};

const draftDecorations = (state: EditorState, input: CommentHighlightsInput) => {
  const range = input.draftRange;
  if (input.mode === "view" || range === null) return DecorationSet.empty;
  const size = state.doc.content.size;
  const from = Math.max(0, Math.min(range.from, size));
  const to = Math.max(0, Math.min(range.to, size));
  if (from >= to) return DecorationSet.empty;
  return DecorationSet.create(state.doc, [
    Decoration.inline(from, to, { class: "zeke-doc-comment--draft" }),
  ]);
};

const build = (state: EditorState, input: CommentHighlightsInput): HighlightState => ({
  comments: commentDecorations(state, input),
  draft: draftDecorations(state, input),
  draftFrom: input.mode === "view" ? null : input.draftRange,
});

/** Inline content only, none of it carrying a comment mark. */
const isUncommentedInline = (slice: Slice) => {
  let plain = true;
  slice.content.forEach((node) => {
    if (!node.isInline || commentIdsAt(node.marks).length > 0) plain = false;
  });
  return plain;
};

/**
 * Whether the doc's comment marks may have changed in a way mapping cannot
 * follow. Only plain typing and deleting inside one textblock maps the old
 * decorations; anything else walks the doc again: the room added a mark (a
 * Yjs change, undo included), a paste or drop brought marked text in, a
 * mark was added or removed (inline `code` drops a comment), or a block
 * changed type or split (a code block holds no marks).
 */
export const marksMayHaveChanged = (transaction: Transaction) => {
  const meta: unknown = transaction.getMeta(ySyncPluginKey);
  const remote = typeof meta === "object" && meta !== null && "isChangeOrigin" in meta;
  const uiEvent: unknown = transaction.getMeta("uiEvent");
  if (
    remote ||
    uiEvent === "paste" ||
    uiEvent === "drop" ||
    transaction.getMeta("paste") === true
  ) {
    return true;
  }
  return transaction.steps.some((step, index) => {
    if (!(step instanceof ReplaceStep) || !isUncommentedInline(step.slice)) return true;
    const before = transaction.docs[index];
    if (before === undefined) return true;
    return !before.resolve(step.from).sameParent(before.resolve(step.to));
  });
};

/** The open comment the clicked element belongs to, innermost first. */
const openCommentAt = (
  target: EventTarget | null,
  root: HTMLElement,
  open: ReadonlySet<string>,
): string | null => {
  let element = target instanceof Element ? target.closest("[data-comment-id]") : null;
  while (element !== null && root.contains(element)) {
    const id = element.getAttribute("data-comment-id");
    if (id !== null && open.has(id)) return id;
    element = element.parentElement?.closest("[data-comment-id]") ?? null;
  }
  return null;
};

const commentHighlightsPlugin = (options: CommentHighlightsOptions) =>
  new Plugin<HighlightState>({
    key: commentHighlightsKey,
    state: {
      init: (_, state) => build(state, options.read()),
      apply: (transaction, previous, _old, state) => {
        const input = options.read();
        if (transaction.getMeta(commentHighlightsKey) === true) {
          // The draft is rebuilt only when it is a new one: one that is
          // already drawn keeps following its text.
          return input.draftRange === previous.draftFrom && input.mode !== "view"
            ? {
                comments: commentDecorations(state, input),
                draft: previous.draft,
                draftFrom: previous.draftFrom,
              }
            : build(state, input);
        }
        if (!transaction.docChanged) return previous;
        const draft = previous.draft.map(transaction.mapping, transaction.doc);
        return {
          comments: marksMayHaveChanged(transaction)
            ? commentDecorations(state, input)
            : previous.comments.map(transaction.mapping, transaction.doc),
          draft,
          draftFrom: previous.draftFrom,
        };
      },
    },
    props: {
      decorations: (state) => {
        const current = commentHighlightsKey.getState(state);
        if (current === undefined) return DecorationSet.empty;
        const draft = current.draft.find();
        return draft.length === 0 ? current.comments : current.comments.add(state.doc, draft);
      },
      handleDOMEvents: {
        click: (view, event) => {
          const input = options.read();
          const onSelect = options.onSelectComment();
          if (input.mode === "view" || onSelect === undefined) return false;
          const id = openCommentAt(event.target, view.dom, input.openCommentIds);
          if (id !== null) onSelect(id);
          // The caret still moves for who may edit.
          return false;
        },
      },
    },
  });

/** The Tiptap extension around {@link commentHighlightsPlugin}. */
export const CommentHighlights = Extension.create<CommentHighlightsOptions>({
  name: "zekeDocCommentHighlights",
  addOptions: () => ({
    read: () => noCommentHighlights,
    onSelectComment: () => undefined,
  }),
  addProseMirrorPlugins() {
    return [commentHighlightsPlugin(this.options)];
  },
});
