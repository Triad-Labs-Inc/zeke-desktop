import { baseKeymap, toggleMark } from "@tiptap/pm/commands";
import { keymap } from "@tiptap/pm/keymap";
import { type Node, Slice } from "@tiptap/pm/model";
import { EditorState, Plugin, TextSelection, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet, EditorView } from "@tiptap/pm/view";
import {
  findStudioSlideElement,
  type StudioSlidesCommand,
} from "@zeke/shared/studioSlidesCommands";
import {
  layoutStudioSlideText,
  studioSlideFontCss,
  studioSlideFontWeightNumber,
  type StudioSlidesDeck,
  type StudioSlideTextElement,
  studioSlideTextLineStarts,
  studioSlideTextMetrics,
  type StudioSlideTheme,
} from "@zeke/shared/studioSlides";
import { memo, type PointerEvent, useEffect, useLayoutEffect, useRef } from "react";
import {
  docPositionOf,
  droppedSpaces,
  formatOfMarks,
  isSlideTextCopy,
  pastedTextDoc,
  rebasedChangeCommands,
  runsFormatState,
  sameSlideText,
  type SlideTextFormatState,
  slideTextDoc,
  slideTextClipboardSerializer,
  slideTextParagraphs,
  slideTextPlainCopy,
  slideTextSchema,
  slideTextTransactionCommands,
  textPositionAt,
  withoutFormatting,
} from "../../lib/slideText.ts";
import type { SlidesApplyOptions } from "../../lib/slidesSession.ts";
import { isCommentKey } from "./studio-slides-comment-draft.tsx";
import { type SlideTextShortcut, slideTextShortcut } from "./studio-slides-text-actions.ts";
import { createSlideTextComposition } from "./studio-slides-text-composition.ts";

/** What the toolbar does to the selected text while a box is edited. */
export interface SlideTextControls {
  readonly toggleMark: (mark: "bold" | "italic" | "underline") => void;
  /** `null` returns the text to the box's colour. */
  readonly setColor: (color: string | null) => void;
  readonly toggleBullets: () => void;
  /** Puts the caret back in the text, as after a toolbar menu. */
  readonly focus: () => void;
}

/**
 * The text selected in a box, as offsets in its text with its paragraphs
 * joined by one line break each (as its Yjs text keeps them), and the
 * text itself; `from === to` for a caret.
 */
export interface SlideTextRange {
  readonly from: number;
  readonly to: number;
  readonly text: string;
}

/** Where editing starts: at a point on screen, or at the end of the text. */
export type SlideTextEditStart =
  | { readonly kind: "point"; readonly clientX: number; readonly clientY: number }
  | { readonly kind: "end" };

export interface StudioSlidesTextEditorProps {
  readonly element: StudioSlideTextElement;
  readonly slideId: string;
  readonly theme: StudioSlideTheme;
  readonly start: SlideTextEditStart;
  readonly apply: (
    commands: ReadonlyArray<StudioSlidesCommand>,
    options?: SlidesApplyOptions,
  ) => boolean;
  /** The session's deck as it is now, which may be newer than the last render's. */
  readonly readDeck: () => StudioSlidesDeck;
  readonly onFormatChange: (state: SlideTextFormatState) => void;
  readonly onControls: (controls: SlideTextControls | null) => void;
  /** Escape: stop editing and select the box. */
  readonly onEnd: () => void;
  /** ⌘B, ⇧⌘L and the other text shortcuts, which act as the toolbar's tools do. */
  readonly onShortcut: (shortcut: SlideTextShortcut) => void;
  /**
   * The caret or selection as it moves, as offsets in the box's text with
   * its paragraphs joined by one line break each, for the others in a
   * shared deck; Studio has none.
   */
  readonly onCaret?: (anchor: number, head: number) => void;
  /** The selected text as it changes, such as for a comment on it. */
  readonly onRange?: (range: SlideTextRange) => void;
  /**
   * Text to select, never to change (a commenter's, C18): selected with
   * the pointer or the keyboard (arrows with Shift, Home, End, ⌘A) and
   * copied, but no typing, deleting, pasting, cutting, dropping, undoing
   * or formatting, and no toolbar controls. Escape still ends it.
   */
  readonly readOnly?: boolean;
}

/** A font's ascent and descent as fractions of its size, which place its baseline in a line. */
export interface FontExtent {
  readonly ascent: number;
  readonly descent: number;
}

/** A common sans extent, for where there is no canvas to measure the font with. */
export const fallbackFontExtent: FontExtent = { ascent: 0.97, descent: 0.21 };
const measuredExtents = new Map<string, FontExtent>();

/** Measured large, as a canvas reports the extent in whole pixels. */
const measureSize = 1_000;

const fontExtent = (weight: number, family: string): FontExtent => {
  const font = `${weight} ${measureSize}px ${family}`;
  const known = measuredExtents.get(font);
  if (known !== undefined) {
    return known;
  }
  if (typeof OffscreenCanvas === "undefined") {
    return fallbackFontExtent;
  }
  const context = new OffscreenCanvas(1, 1).getContext("2d");
  if (context === null) {
    return fallbackFontExtent;
  }
  context.font = font;
  const measured = context.measureText("Hg");
  const extent = {
    ascent: measured.fontBoundingBoxAscent / measureSize,
    descent: measured.fontBoundingBoxDescent / measureSize,
  };
  // A font still loading measures as its fallback; keep only the real one.
  if (document.fonts.check(font)) {
    measuredExtents.set(font, extent);
  }
  return extent;
};

/**
 * Where a browser line puts the baseline of text of a size, from the line's
 * top: it rounds the font's ascent and descent to whole pixels, centres
 * them in the line, and rounds the space above down.
 */
export const browserBaselineInLine = (
  lineHeight: number,
  size: number,
  extent: FontExtent,
): number => {
  const ascent = Math.round(extent.ascent * size);
  const descent = Math.round(extent.descent * size);
  return Math.floor((lineHeight - (ascent + descent)) / 2) + ascent;
};

/**
 * Where the editor's text sits so its lines match the slide's: the slide
 * puts each baseline a fixed distance down its line, while a browser line
 * centres the font's height in it, so the text moves by the difference.
 */
export const slideTextEditorStyle = (
  el: StudioSlideTextElement,
  theme: StudioSlideTheme,
  extent: FontExtent,
): string => {
  const metrics = studioSlideTextMetrics(el);
  const { fontSize, lineStep, padding } = metrics;
  const layout = layoutStudioSlideText(el);
  const room = Math.max(0, layout.availableHeight - layout.contentHeight);
  const alignOffset =
    el.verticalAlign === "middle" ? room / 2 : el.verticalAlign === "bottom" ? room : 0;
  const baselineIn = (size: number) => browserBaselineInLine(lineStep, size, extent);
  const top = padding + alignOffset + metrics.firstBaseline - baselineIn(fontSize);
  const bulletTop = baselineIn(fontSize) - metrics.bulletRaise - baselineIn(metrics.bulletSize);
  return [
    `margin-top: ${top}px`,
    `padding: 0 ${padding}px`,
    `font-family: ${studioSlideFontCss(el.fontFamily, theme)}`,
    `font-size: ${fontSize}px`,
    `font-weight: ${studioSlideFontWeightNumber[el.fontWeight ?? "normal"]}`,
    `line-height: ${lineStep}px`,
    `color: ${el.color ?? theme.foreground}`,
    `text-align: ${el.align ?? "left"}`,
    `--bullet-indent: ${metrics.bulletIndent}px`,
    `--bullet-left: ${metrics.bulletLeft}px`,
    `--bullet-top: ${bulletTop}px`,
    `--bullet-size: ${metrics.bulletSize}px`,
    `--bullet-color: ${theme.accent}`,
  ].join("; ");
};

const lineBreak = () => document.createElement("br");

/**
 * The slide's own line breaks and paragraph gaps, so the text wraps where
 * the slide wraps it, not where the browser would.
 */
const layoutDecorations = (doc: Node, box: StudioSlideTextElement): DecorationSet => {
  const shown = { ...box, paragraphs: slideTextParagraphs(doc) };
  const starts = studioSlideTextLineStarts(shown);
  const { gapPx } = studioSlideTextMetrics(shown);
  const decorations: Array<Decoration> = [];
  doc.forEach((paragraph, offset, index) => {
    // Spaces the slide does not draw take no room here either.
    for (const [from, to] of droppedSpaces(paragraph.textContent, starts[index] ?? [])) {
      decorations.push(
        Decoration.inline(offset + 1 + from, offset + 1 + to, {
          class: "slide-text-dropped-space",
        }),
      );
    }
    for (const at of starts[index] ?? []) {
      decorations.push(Decoration.widget(offset + 1 + at, lineBreak, { side: -1, key: "line" }));
    }
    const bulletNextDoor =
      paragraph.attrs["bullet"] === true || doc.maybeChild(index - 1)?.attrs["bullet"] === true;
    if (index > 0 && bulletNextDoor) {
      decorations.push(
        Decoration.node(offset, offset + paragraph.nodeSize, { style: `margin-top: ${gapPx}px` }),
      );
    }
  });
  return DecorationSet.create(doc, decorations);
};

/** The paragraphs a selection touches, by their positions in the document. */
const selectedParagraphs = (state: EditorState): ReadonlyArray<{ pos: number; node: Node }> => {
  const { from, to } = state.selection;
  const found: Array<{ pos: number; node: Node }> = [];
  state.doc.forEach((node, pos) => {
    if (pos + node.nodeSize > from && pos <= to) {
      found.push({ pos, node });
    }
  });
  return found;
};

/** The format the toolbar shows: the selected text's, or what typing at the caret makes. */
const selectionFormat = (state: EditorState): SlideTextFormatState => {
  const { from, to, empty, $from } = state.selection;
  const bullets = selectedParagraphs(state).every(({ node }) => node.attrs["bullet"] === true);
  if (empty) {
    return runsFormatState([formatOfMarks(state.storedMarks ?? $from.marks())], bullets);
  }
  const runs: Array<ReturnType<typeof formatOfMarks>> = [];
  state.doc.nodesBetween(from, to, (node) => {
    if (node.isText) {
      runs.push(formatOfMarks(node.marks));
    }
  });
  return runsFormatState(runs, bullets);
};

/** Enter starts a new paragraph that keeps the bullet; on an empty bullet it ends the list. */
const splitParagraph = (state: EditorState, dispatch?: (tr: Transaction) => void): boolean => {
  const { $from, empty } = state.selection;
  const paragraph = $from.parent;
  if (empty && paragraph.content.size === 0 && paragraph.attrs["bullet"] === true) {
    dispatch?.(state.tr.setNodeAttribute($from.before(), "bullet", false));
    return true;
  }
  if (dispatch !== undefined) {
    const marks = state.storedMarks ?? $from.marks();
    const tr = state.tr.deleteSelection();
    const at = tr.selection.$from;
    tr.split(at.pos, 1, [
      {
        type: slideTextSchema.nodes.paragraph,
        attrs: { bullet: at.parent.attrs["bullet"] === true },
      },
    ]);
    dispatch(tr.ensureMarks(marks).scrollIntoView());
  }
  return true;
};

/** Every selected paragraph a bullet, or none if they all are. */
const toggleBulletsCommand = (state: EditorState, dispatch?: (tr: Transaction) => void) => {
  const paragraphs = selectedParagraphs(state);
  const bullet = !paragraphs.every(({ node }) => node.attrs["bullet"] === true);
  if (dispatch !== undefined) {
    const tr = state.tr;
    for (const { pos } of paragraphs) {
      tr.setNodeAttribute(pos, "bullet", bullet);
    }
    dispatch(tr);
  }
  return true;
};

const setColorCommand =
  (color: string | null) => (state: EditorState, dispatch?: (tr: Transaction) => void) => {
    const type = slideTextSchema.marks.color;
    const { from, to, empty } = state.selection;
    if (dispatch === undefined) {
      return true;
    }
    if (empty) {
      const marks = (state.storedMarks ?? state.selection.$from.marks()).filter(
        (mark) => mark.type !== type,
      );
      dispatch(
        state.tr.setStoredMarks(color === null ? marks : [...marks, type.create({ color })]),
      );
      return true;
    }
    const tr = state.tr.removeMark(from, to, type);
    dispatch(color === null ? tr : tr.addMark(from, to, type.create({ color })));
    return true;
  };

const fromDeck = "slideTextFromDeck";

/**
 * A text box edited in place: a small ProseMirror editor drawn over the box,
 * in slide units, with the slide's font, line breaks and spacing. Each change
 * is applied to the deck at once as its range commands; whenever the deck's
 * text differs from the editor's (an undo, a refused change, a new version),
 * the editor takes the deck's.
 */
export const StudioSlidesTextEditor = memo(function StudioSlidesTextEditor({
  element,
  slideId,
  theme,
  start,
  apply,
  readDeck,
  onFormatChange,
  onControls,
  onEnd,
  onShortcut,
  onCaret,
  onRange,
  readOnly = false,
}: StudioSlidesTextEditorProps) {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  // The view's callbacks read the latest props through this.
  const props = {
    element,
    slideId,
    theme,
    start,
    apply,
    readDeck,
    onFormatChange,
    onControls,
    onEnd,
    onShortcut,
    onCaret,
    onRange,
    readOnly,
  };
  const latest = useRef(props);
  useLayoutEffect(() => {
    latest.current = props;
  });

  useLayoutEffect(() => {
    const mount = mountRef.current;
    if (mount === null) {
      return undefined;
    }
    // The editor is made once per box; later props reach it through `latest`.
    const first = latest.current;
    const run =
      (command: (state: EditorState, dispatch?: (tr: Transaction) => void) => boolean) => () => {
        const view = viewRef.current;
        if (view !== null) {
          command(view.state, view.dispatch);
          view.focus();
        }
      };
    // Set by each paste or drop: only a copy from a slide text box keeps its formatting.
    let pasteIsOurs = false;
    const composition = createSlideTextComposition({
      layout: (doc) => layoutDecorations(doc, latest.current.element),
      sendChange: (startDoc, composedDoc) => {
        // The deck may have taken a new version while the composition ran, and
        // when editing ends with that version the last render's box is older.
        const where = target();
        const box = findStudioSlideElement(
          latest.current.readDeck(),
          where.slideId,
          where.elementId,
        );
        if (box?.kind !== "text") {
          return false;
        }
        const commands = rebasedChangeCommands(
          slideTextParagraphs(startDoc),
          slideTextParagraphs(composedDoc),
          box.paragraphs,
          where,
        );
        send(commands, true);
        return commands.length > 0;
      },
      showDeckText: () => {
        if (
          !sameSlideText(slideTextParagraphs(view.state.doc), latest.current.element.paragraphs)
        ) {
          takeDeckText(view, latest.current.element.paragraphs);
        }
      },
    });
    const textKeymap = keymap({
      Enter: splitParagraph,
      Escape: () => {
        latest.current.onEnd();
        return true;
      },
    });
    // Fixed for the editor's life: a box opened to read is never one to type in.
    // Its text stays editable to the browser, so the keyboard moves and
    // extends the selection in it; every way in for a change is refused
    // below, and `filterTransaction` refuses whatever gets past them.
    const readOnlyView = first.readOnly;
    const view: EditorView = new EditorView(mount, {
      state: EditorState.create({
        doc: slideTextDoc(first.element.paragraphs),
        plugins: [
          // Read-only, only the deck's own text ever changes the document.
          new Plugin({
            filterTransaction: (tr) =>
              !readOnlyView || !tr.docChanged || tr.getMeta(fromDeck) === true,
          }),
          textKeymap,
          keymap(baseKeymap),
        ],
      }),
      attributes: (state) => ({
        class: "slide-text-editor",
        role: "textbox",
        "aria-multiline": "true",
        "aria-label": "Text box",
        ...(readOnlyView ? { "aria-readonly": "true" } : {}),
        style: slideTextEditorStyle(
          { ...latest.current.element, paragraphs: slideTextParagraphs(state.doc) },
          latest.current.theme,
          fontExtent(
            studioSlideFontWeightNumber[latest.current.element.fontWeight ?? "normal"],
            studioSlideFontCss(latest.current.element.fontFamily, latest.current.theme),
          ),
        ),
      }),
      decorations: composition.decorations,
      handleTextInput: () => readOnlyView,
      handlePaste: () => readOnlyView,
      handleDrop: () => readOnlyView,
      handleKeyDown: (_view, event) => {
        if (readOnlyView) {
          return readOnlyKeyDown(event, () => latest.current.onEnd());
        }
        const shortcut = slideTextShortcut(event);
        if (shortcut === null) {
          return false;
        }
        event.preventDefault();
        latest.current.onShortcut(shortcut);
        return true;
      },
      handleDOMEvents: readOnlyView
        ? {
            beforeinput: refuseEvent,
            paste: refuseEvent,
            cut: refuseEvent,
            drop: refuseEvent,
            compositionstart: refuseEvent,
          }
        : {
            paste: (_view, event) => {
              pasteIsOurs = isSlideTextCopy(event.clipboardData);
              return false;
            },
            drop: (_view, event) => {
              pasteIsOurs = isSlideTextCopy(event.dataTransfer);
              return false;
            },
            compositionstart: () => {
              composition.start();
              return false;
            },
            compositionend: (endedView) => {
              composition.end(endedView);
              return false;
            },
            blur: (leftView) => {
              // Undoing an agent's run takes the focus first, and keeps only what the deck has.
              composition.flush(leftView);
              return false;
            },
          },
      transformPasted: (slice) => (pasteIsOurs ? slice : withoutFormatting(slice)),
      clipboardSerializer: slideTextClipboardSerializer,
      // Each line of plain text is a paragraph; blank lines stay.
      clipboardTextParser: (text) => new Slice(pastedTextDoc(text), 1, 1),
      clipboardTextSerializer: slideTextPlainCopy,
      // A line break inside pasted HTML ends a paragraph, as typing Enter would.
      transformPastedHTML: (html) => html.replaceAll(/<br\b[^>]*>/gi, "</p><p>"),
      dispatchTransaction: (tr) => {
        const next = view.state.apply(tr);
        composition.beforeUpdate(view, tr, next);
        // The view shows the change first, so a deck update it causes finds them equal.
        view.updateState(next);
        if (
          !readOnlyView &&
          tr.docChanged &&
          tr.getMeta(fromDeck) !== true &&
          !composition.holdOrSendChange(view, tr)
        ) {
          const { commands, typing } = slideTextTransactionCommands(tr, target());
          // A paste, cut or drop is its own undo step, as formatting is.
          const pasted = ["paste", "drop", "cut"].includes(String(tr.getMeta("uiEvent")));
          send(commands, typing && !pasted);
        }
        if (!readOnlyView) {
          latest.current.onFormatChange(selectionFormat(view.state));
        }
        tellSelection();
      },
    });

    /** The caret or selection, to the others and to whoever comments on it. */
    const tellSelection = () => {
      const { doc, selection } = view.state;
      latest.current.onCaret?.(
        textOffsetAt(doc, selection.anchor),
        textOffsetAt(doc, selection.head),
      );
      latest.current.onRange?.({
        from: textOffsetAt(doc, selection.from),
        to: textOffsetAt(doc, selection.to),
        text: doc.textBetween(selection.from, selection.to, "\n"),
      });
    };

    const target = () => ({
      slideId: latest.current.slideId,
      elementId: latest.current.element.id,
    });

    /** Applies the commands to the deck, as typing when `typing`; a refused change shows the deck's text again. */
    const send = (commands: ReadonlyArray<StudioSlidesCommand>, typing: boolean) => {
      const applied =
        commands.length === 0 ||
        latest.current.apply(
          commands,
          typing ? { mergeKey: `text:${latest.current.element.id}` } : undefined,
        );
      if (!applied) {
        takeDeckText(view, latest.current.element.paragraphs);
      }
    };

    viewRef.current = view;

    if (first.start.kind === "point") {
      const hit = view.posAtCoords({ left: first.start.clientX, top: first.start.clientY });
      if (hit !== null) {
        view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, hit.pos)));
      }
    } else {
      view.dispatch(view.state.tr.setSelection(TextSelection.atEnd(view.state.doc)));
    }
    view.focus();
    if (!readOnlyView) {
      first.onControls({
        toggleMark: (mark) => run(toggleMark(slideTextSchema.marks[mark]))(),
        setColor: (color) => run(setColorCommand(color))(),
        toggleBullets: run(toggleBulletsCommand),
        focus: () => view.focus(),
      });
    }
    // Picks up the measured font once it has loaded.
    void document.fonts.ready.then(() => {
      if (!view.isDestroyed) {
        view.setProps({});
      }
    });
    return () => {
      if (!readOnlyView) first.onControls(null);
      viewRef.current = null;
      // Editing can end before a composition's text was sent: a press elsewhere, a slide switch.
      composition.flush(view);
      view.destroy();
    };
  }, []);

  // The deck changed without the editor: an undo, a redo, a refused change,
  // the toolbar formatting the whole box, or someone else's version.
  useEffect(() => {
    const view = viewRef.current;
    if (view === null) {
      return;
    }
    if (
      !sameSlideText(slideTextParagraphs(view.state.doc), element.paragraphs) &&
      !view.composing
    ) {
      takeDeckText(view, element.paragraphs);
    } else {
      // The box's size or font may have changed: lay the lines out again.
      view.setProps({});
    }
  }, [element]);

  const rotation = element.rotation ?? 0;
  return (
    <div
      data-testid="slides-text-editor"
      data-read-only={readOnly ? "true" : undefined}
      // Presses inside the text place the caret; they are not slide gestures.
      onPointerDown={(event: PointerEvent<HTMLDivElement>) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      className="pointer-events-auto absolute cursor-text outline-none"
      style={{
        left: element.x,
        top: element.y,
        width: element.width,
        height: element.height,
        opacity: element.opacity,
        transform: rotation !== 0 ? `rotate(${rotation}deg)` : undefined,
      }}
    >
      <div ref={mountRef} className="h-full w-full" />
    </div>
  );
});

/** Refuses a DOM event that would change a read-only box's text, before the browser acts on it. */
const refuseEvent = (_view: EditorView, event: Event): boolean => {
  event.preventDefault();
  return true;
};

/** Keys that change text with ⌘ or Ctrl: undo, redo, cut and paste. */
const textChangingModKeys: ReadonlySet<string> = new Set(["z", "y", "x", "v"]);

/** A key's name rather than a character it types, such as "ArrowLeft" or "Shift". */
const namedKey = /^[A-Z][A-Za-z0-9]+$/;

/** Keys that change text on their own, or with any modifier. */
const textChangingKeys: ReadonlySet<string> = new Set(["backspace", "delete", "enter"]);

/**
 * A key pressed in a read-only box, as ProseMirror's `handleKeyDown`:
 * Escape ends reading; a key that would change the text (typing,
 * Backspace, Delete, Enter, undo, redo, cut, paste, a formatting
 * shortcut) is refused and kept from the editor's own shortcuts. Moving
 * and extending the selection, Tab, ⌘A, ⌘C, ⌥⌘M and the window's own
 * shortcuts pass.
 */
const readOnlyKeyDown = (event: globalThis.KeyboardEvent, end: () => void): boolean => {
  if (event.key === "Escape") {
    event.stopPropagation();
    end();
    return true;
  }
  if (isCommentKey(event)) {
    return false;
  }
  const mod = event.metaKey || event.ctrlKey;
  const key = event.key.toLowerCase();
  const changesText =
    textChangingKeys.has(key) ||
    (mod && textChangingModKeys.has(key)) ||
    slideTextShortcut(event) !== null ||
    // A character typed, with no ⌘ or Ctrl: anything but a named key ("ArrowLeft", "Dead").
    (!mod && !namedKey.test(event.key));
  if (changesText) {
    event.stopPropagation();
    return true;
  }
  return false;
};

/** A document position as an offset in the box's text, its paragraphs joined by one line break each. */
const textOffsetAt = (doc: Node, pos: number): number => {
  const { paragraph, offset } = textPositionAt(doc, pos);
  let before = 0;
  for (let index = 0; index < paragraph; index += 1) {
    before += doc.child(index).content.size + 1;
  }
  return before + offset;
};

/** Shows the deck's text, keeping the caret and selection at the same text positions. */
const takeDeckText = (view: EditorView, paragraphs: StudioSlideTextElement["paragraphs"]) => {
  const { doc, selection } = view.state;
  const anchor = textPositionAt(doc, selection.anchor);
  const head = textPositionAt(doc, selection.head);
  const next = slideTextDoc(paragraphs);
  const tr = view.state.tr
    .replaceWith(0, doc.content.size, next.content)
    .setMeta(fromDeck, true)
    .setMeta("addToHistory", false);
  tr.setSelection(
    TextSelection.create(tr.doc, docPositionOf(tr.doc, anchor), docPositionOf(tr.doc, head)),
  );
  view.dispatch(tr);
};
