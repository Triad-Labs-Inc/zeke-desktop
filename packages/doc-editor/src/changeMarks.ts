import { Extension } from "@tiptap/core";
import { DOMSerializer, type Node as ProseMirrorNode, type Schema } from "@tiptap/pm/model";
import { type EditorState, Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import { AddMarkStep, RemoveMarkStep, ReplaceStep } from "@tiptap/pm/transform";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import { elementId } from "@zeke/doc-format/docElementIds";
import { studioDocRemovedWords } from "@zeke/shared/studioDocRuns";
import * as Y from "yjs";

/**
 * What an agent changed, drawn over the body: a line beside each block it
 * wrote, a note where it removed one, and on request the earlier wording
 * above the new. All of it is decorations, so no copy, export or other
 * reader of the doc ever holds it.
 *
 * A mark names its block by its Yjs id, which the agent's side knows it by.
 * A change that comes in through Yjs redraws the whole body, so the marks are
 * then found again by id; through the person's own typing they are mapped,
 * since Yjs hears of that only afterwards. A mark whose block that replaced,
 * as a new heading level does, is looked for by id once Yjs has heard.
 */
export interface DocChangeMark {
  /** The same as long as the change is shown. */
  readonly key: string;
  readonly kind: "added" | "changed" | "moved" | "removed";
  /** The block's Yjs id (`docElementIds.ts`); `null` for one that is gone. */
  readonly blockId: string | null;
  /** The block as it was, as ProseMirror JSON; `null` when it was not there. */
  readonly before: unknown;
  /** Of one that is gone: the ids that stood above it, nearest first (none at the start), and below. */
  readonly above: ReadonlyArray<string>;
  readonly below: ReadonlyArray<string>;
  /** Changes made together: those removed side by side share one note. */
  readonly group: string;
  /** Who made it, such as "Claude Code". */
  readonly by: string;
  /** Whether the earlier wording shows. */
  readonly isOpen: boolean;
  /** Whether the earlier wording comes with a Copy button. */
  readonly canCopy: boolean;
}

export type CopyText = (text: string) => Promise<void>;

export const copyInBrowser: CopyText = (text) => navigator.clipboard.writeText(text);

export const noChangeMarks: ReadonlyArray<DocChangeMark> = [];

export const changeMarksKey = new PluginKey<ChangeMarksState>("zekeDocChangeMarks");

interface PlacedMark {
  readonly mark: DocChangeMark;
  /** Where its block starts, or where one that is gone was. */
  readonly pos: number;
}

interface ChangeMarksState {
  readonly placed: ReadonlyArray<PlacedMark>;
  readonly drawn: DecorationSet;
  /** Whether mapping lost a mark since they were last found by id. */
  readonly hasLost: boolean;
}

/** Where each mark belongs in `doc`, found by the Yjs ids; none while the two do not hold the same blocks. */
const placeMarks = (
  doc: ProseMirrorNode,
  fragment: Y.XmlFragment,
  marks: ReadonlyArray<DocChangeMark>,
): ReadonlyArray<PlacedMark> => {
  if (marks.length === 0 || fragment.length !== doc.childCount) return [];
  const elements = fragment.toArray();
  const places = new Map<string, { readonly start: number; readonly end: number }>();
  doc.forEach((node, start, at) => {
    const element = elements[at];
    if (element instanceof Y.XmlElement) {
      places.set(elementId(element), { start, end: start + node.nodeSize });
    }
  });
  const placeOf = (ids: ReadonlyArray<string>) => {
    const id = ids.find((each) => places.has(each));
    return id === undefined ? undefined : places.get(id);
  };
  return marks.flatMap((mark) => {
    if (mark.blockId !== null) {
      const place = places.get(mark.blockId);
      return place === undefined ? [] : [{ mark, pos: place.start }];
    }
    const pos =
      placeOf(mark.above)?.end ??
      placeOf(mark.below)?.start ??
      (mark.above.length === 0 ? 0 : doc.content.size);
    return [{ mark, pos }];
  });
};

/**
 * Whether the doc still holds the same blocks after `transaction`, so nothing
 * has to be drawn anew: words typed, deleted or styled within one of them.
 */
const keepsBlocks = ({ steps, docs }: Transaction): boolean =>
  steps.every((step, index) => {
    if (step instanceof AddMarkStep || step instanceof RemoveMarkStep) return true;
    const before = docs[index];
    if (!(step instanceof ReplaceStep) || before === undefined) return false;
    const { content } = step.slice;
    const isInline = content.firstChild === null || content.firstChild.isInline;
    const $from = before.resolve(step.from);
    return isInline && $from.parent.isTextblock && $from.sameParent(before.resolve(step.to));
  });

/** The marks after the person's own edit, each still at its block. */
const mapMarks = (
  placed: ReadonlyArray<PlacedMark>,
  { mapping, doc }: Transaction,
): ReadonlyArray<PlacedMark> =>
  placed.flatMap(({ mark, pos }) => {
    if (mark.blockId !== null) {
      const { pos: next, deletedAfter } = mapping.mapResult(pos, 1);
      return deletedAfter || doc.resolve(next).depth > 0 ? [] : [{ mark, pos: next }];
    }
    const $pos = doc.resolve(mapping.map(pos, -1));
    // The blocks around it were joined to one.
    return [{ mark, pos: $pos.depth > 0 ? $pos.after(1) : $pos.pos }];
  });

const hiddenWords = (text: string): HTMLElement => {
  const span = document.createElement("span");
  span.className = "zeke-doc-change__hidden";
  span.textContent = text;
  return span;
};

const widgetBox = (className: string, { group }: DocChangeMark): HTMLElement => {
  const box = document.createElement("div");
  box.className = className;
  box.contentEditable = "false";
  box.dataset["changeGroup"] = group;
  return box;
};

const readBlock = (schema: Schema, json: unknown): ProseMirrorNode | null => {
  try {
    return json === null ? null : schema.nodeFromJSON(json);
  } catch {
    // Kept by an app that knows blocks this one does not.
    return null;
  }
};

/** What `block` says, as plain text. */
const wordsOf = (block: ProseMirrorNode): string =>
  block.isAtom
    ? [block.attrs["caption"], block.attrs["alt"], block.attrs["url"]].filter(Boolean).join("\n")
    : block.textBetween(0, block.content.size, "\n", "\n");

const copyButton = (words: string, copyText: CopyText): HTMLElement => {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "zeke-doc-earlier__copy";
  button.textContent = "Copy";
  button.setAttribute("aria-label", "Copy the earlier wording");
  button.addEventListener("click", () => {
    copyText(words).then(
      () => {
        button.textContent = "Copied";
      },
      () => {
        button.textContent = "Not copied";
      },
    );
  });
  return button;
};

/** The block as it was, struck through and only to be read. */
const drawEarlier = (
  schema: Schema,
  block: ProseMirrorNode,
  mark: DocChangeMark,
  copyText: CopyText,
): HTMLElement => {
  const box = widgetBox("zeke-doc-earlier", mark);
  box.append(hiddenWords("Earlier wording: "));
  const words = document.createElement("div");
  words.className = "zeke-doc-earlier__words";
  words.append(DOMSerializer.fromSchema(schema).serializeNode(block));
  // It is no block of the doc: nothing may find it as one, follow its links or tick its boxes.
  for (const element of words.querySelectorAll("*")) {
    for (const name of ["id", "data-block-id", "data-comment-id", "href"]) {
      element.removeAttribute(name);
    }
    if (element instanceof HTMLInputElement) element.disabled = true;
  }
  box.append(words);
  const plain = wordsOf(block);
  if (mark.canCopy && plain !== "") box.append(copyButton(plain, copyText));
  return box;
};

const drawRemoved = (mark: DocChangeMark, names: ReadonlyArray<string>): HTMLElement => {
  const box = widgetBox("zeke-doc-removed", mark);
  box.append(studioDocRemovedWords(names), hiddenWords(` by ${mark.by}`));
  return box;
};

const nodeNameOf = (json: unknown): string => {
  const name: unknown =
    typeof json === "object" && json !== null ? Reflect.get(json, "type") : undefined;
  return typeof name === "string" ? name : "";
};

const drawMarks = (
  doc: ProseMirrorNode,
  schema: Schema,
  placed: ReadonlyArray<PlacedMark>,
  copyText: CopyText,
): DecorationSet => {
  const decorations: Array<Decoration> = [];
  const widget = (pos: number, key: string, side: number, draw: () => HTMLElement) => {
    const spec = { key, side, ignoreSelection: true, stopEvent: () => true };
    decorations.push(Decoration.widget(pos, draw, spec));
  };
  const lined = new Set<number>();
  const notes = new Map<string, { readonly first: PlacedMark; readonly names: Array<string> }>();
  for (const each of placed) {
    const { mark, pos } = each;
    const block = mark.isOpen ? readBlock(schema, mark.before) : null;
    if (block !== null) {
      // Above the block, and what was removed there above both.
      const side = mark.blockId === null ? -2 : -1;
      const key = `earlier ${mark.group} ${mark.key} ${mark.canCopy}`;
      widget(pos, key, side, () => drawEarlier(schema, block, mark, copyText));
    }
    if (mark.blockId === null) {
      if (block !== null) continue;
      const place = `${mark.group} ${pos}`;
      const note = notes.get(place) ?? { first: each, names: [] };
      note.names.push(nodeNameOf(mark.before));
      notes.set(place, note);
      continue;
    }
    const node = doc.nodeAt(pos);
    // Of two for one block, the newest comes first.
    if (node === null || lined.has(pos)) continue;
    lined.add(pos);
    const verb = { added: "Added", changed: "Changed", moved: "Moved", removed: "" }[mark.kind];
    decorations.push(
      Decoration.node(pos, pos + node.nodeSize, {
        class: `zeke-doc-change${block === null ? "" : " zeke-doc-change--below-earlier"}`,
        "aria-description": `${verb} by ${mark.by}`,
        "data-change-group": mark.group,
      }),
    );
  }
  for (const { first, names } of notes.values()) {
    const { mark, pos } = first;
    const key = `removed ${mark.group} ${mark.key} ${names.join()}`;
    widget(pos, key, -2, () => drawRemoved(mark, names));
  }
  return DecorationSet.create(doc, decorations);
};

const comesThroughYjs = (transaction: Transaction): boolean => {
  const meta: unknown = transaction.getMeta(ySyncPluginKey);
  return typeof meta === "object" && meta !== null && "isChangeOrigin" in meta;
};

export interface ChangeMarksOptions {
  readonly fragment: Y.XmlFragment | null;
  /** Read at draw time, so new marks need no new editor. */
  readonly read: () => ReadonlyArray<DocChangeMark>;
  readonly copyText: CopyText;
}

const stateOf = (
  { doc, schema }: EditorState,
  placed: ReadonlyArray<PlacedMark>,
  copyText: CopyText,
  hasLost = false,
): ChangeMarksState => ({
  placed,
  hasLost,
  drawn: placed.length === 0 ? DecorationSet.empty : drawMarks(doc, schema, placed, copyText),
});

const changeMarksPlugin = ({ fragment, read, copyText }: ChangeMarksOptions) => {
  const found = (state: EditorState) =>
    stateOf(state, fragment === null ? [] : placeMarks(state.doc, fragment, read()), copyText);
  return new Plugin<ChangeMarksState>({
    key: changeMarksKey,
    state: {
      init: (_, state) => found(state),
      apply: (transaction, previous, _old, state) => {
        if (transaction.getMeta(changeMarksKey) === true || comesThroughYjs(transaction)) {
          return found(state);
        }
        if (!transaction.docChanged || previous.placed.length === 0) return previous;
        const { mapping, doc } = transaction;
        if (keepsBlocks(transaction)) {
          return {
            ...previous,
            placed: previous.placed.map(({ mark, pos }) => ({ mark, pos: mapping.map(pos) })),
            drawn: previous.drawn.map(mapping, doc),
          };
        }
        const placed = mapMarks(previous.placed, transaction);
        return stateOf(
          state,
          placed,
          copyText,
          previous.hasLost || placed.length < previous.placed.length,
        );
      },
    },
    // Runs after the sync plugin's own, whose extension has a higher priority: Yjs has the edit by now.
    view: () => ({
      update: (view) => {
        if (changeMarksKey.getState(view.state)?.hasLost !== true) return;
        view.dispatch(view.state.tr.setMeta(changeMarksKey, true));
      },
    }),
    props: {
      decorations: (state) => changeMarksKey.getState(state)?.drawn,
    },
  });
};

/** The Tiptap extension around {@link changeMarksPlugin}. */
export const ChangeMarks = Extension.create<ChangeMarksOptions>({
  name: "zekeDocChangeMarks",
  addOptions: () => ({ fragment: null, read: () => noChangeMarks, copyText: copyInBrowser }),
  addProseMirrorPlugins() {
    return [changeMarksPlugin(this.options)];
  },
});
