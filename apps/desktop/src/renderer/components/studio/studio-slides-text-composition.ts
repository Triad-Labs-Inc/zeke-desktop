import type { Node } from "@tiptap/pm/model";
import type { EditorState, Transaction } from "@tiptap/pm/state";
import type { DecorationSet, EditorView } from "@tiptap/pm/view";

export interface SlideTextComposition {
  /** compositionstart. */
  readonly start: () => void;
  /** compositionend: finishes once ProseMirror has read the composition's last change. */
  readonly end: (view: EditorView) => void;
  /** Before the view shows a transaction: keeps the held line layout in step with it. */
  readonly beforeUpdate: (view: EditorView, tr: Transaction, next: EditorState) => void;
  /**
   * After the view shows a change of the person's: holds it while a
   * composition runs, or sends the held composition with it when this is
   * its last change. False for a change to send at once.
   */
  readonly holdOrSendChange: (view: EditorView, tr: Transaction) => boolean;
  /** The line layout to draw. */
  readonly decorations: (state: EditorState) => DecorationSet;
  /** Sends a composition not yet sent, before the view goes as editing ends. */
  readonly flush: (view: EditorView) => void;
}

/**
 * An input method's composition, as for Chinese or Japanese, is one step in
 * the deck: nothing reaches the deck while it runs, and the editor never
 * takes the deck's text then. Its text is sent once, as the change from the
 * document before it began, when it ends or when editing ends first.
 */
export const createSlideTextComposition = ({
  layout,
  sendChange,
  showDeckText,
}: {
  /** The slide's line breaks and spacing for a document. */
  readonly layout: (doc: Node) => DecorationSet;
  /** Applies the change from `start` to `composed` to the deck as typing; whether it sent any. */
  readonly sendChange: (start: Node, composed: Node) => boolean;
  /** Shows the deck's text if the editor's differs. */
  readonly showDeckText: () => void;
}): SlideTextComposition => {
  // The document before the composition's first change, until it is sent.
  let startDoc: Node | null = null;
  // Whether the composition sent a change: the deck's next render shows it.
  let sent = false;
  // The line layout held while composing: a line break drawn into the text
  // being composed ends or repeats the composition in Chromium.
  let heldLayout: DecorationSet | null = null;

  const sendPending = (view: EditorView) => {
    if (startDoc !== null) {
      const start = startDoc;
      startDoc = null;
      sent = sendChange(start, view.state.doc);
    }
  };

  /**
   * Sends the text if ProseMirror's last read had none to add, lays the
   * lines out again, and takes a deck version that came while it ran.
   */
  const finish = (view: EditorView) => {
    if (view.isDestroyed || view.composing) {
      return;
    }
    sendPending(view);
    if (heldLayout !== null) {
      heldLayout = null;
      view.setProps({});
    }
    if (!sent) {
      showDeckText();
    }
  };

  return {
    start: () => {
      sent = false;
    },
    end: (view) => {
      // compositionend comes before ProseMirror reads the composition's last change.
      setTimeout(() => finish(view), 0);
    },
    beforeUpdate: (view, tr, next) => {
      heldLayout = view.composing
        ? (heldLayout ?? layout(view.state.doc)).map(tr.mapping, next.doc)
        : null;
    },
    holdOrSendChange: (view, tr) => {
      if (view.composing) {
        startDoc ??= tr.before;
        return true;
      }
      if (startDoc !== null) {
        sendPending(view);
        return true;
      }
      return false;
    },
    decorations: (state) => heldLayout ?? layout(state.doc),
    flush: sendPending,
  };
};
