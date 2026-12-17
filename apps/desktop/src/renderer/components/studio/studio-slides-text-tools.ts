import type { StudioSlidesCommand } from "@zeke/shared/studioSlidesCommands";
import type {
  StudioSlide,
  StudioSlideElement,
  StudioSlideTextElement,
} from "@zeke/shared/studioSlides";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { boxFormatState, type SlideTextFormatState } from "../../lib/slideText.ts";
import type { SlideTextEditing } from "./studio-slides-stage.tsx";
import {
  isBoldBox,
  selectedTextBox,
  setBoxColor,
  setBoxText,
  type SlideBoxTextChanges,
  type SlideTextMark,
  type SlideTextShortcut,
  shownTextFormat,
  steppedFontSize,
  toggleBoxBullets,
  toggleBoxMark,
} from "./studio-slides-text-actions.ts";
import type { SlideTextControls } from "./studio-slides-text-editor.tsx";

export interface SlideTextTools {
  /** The text box being edited in place, if any. */
  readonly editing: SlideTextEditing | null;
  readonly setEditing: (editing: SlideTextEditing | null) => void;
  /** The box the text tools act on: the one being edited, else one selected text box. */
  readonly box: StudioSlideTextElement | null;
  /** What the toolbar shows: the edited text's format, else the whole box's. */
  readonly format: SlideTextFormatState;
  readonly onFormatChange: (state: SlideTextFormatState) => void;
  readonly onControls: (controls: SlideTextControls | null) => void;
  readonly toggleMark: (mark: SlideTextMark) => void;
  readonly setColor: (color: string) => void;
  readonly toggleBullets: () => void;
  readonly setBoxText: (changes: SlideBoxTextChanges) => void;
  /** The same for a key press as for the toolbar; stable, so it can pass to memoised children. */
  readonly runShortcut: (shortcut: SlideTextShortcut) => void;
}

/**
 * The text tools of the Slides editor, from the toolbar or the keyboard.
 * While a box is edited they act on its selected text through the editor's
 * controls; otherwise on all the text of the one selected box. A bold box is
 * bold throughout, so Bold off is for the whole box, even while editing.
 */
export const useSlideTextTools = ({
  slide,
  selected,
  apply,
}: {
  readonly slide: StudioSlide | undefined;
  readonly selected: ReadonlyArray<StudioSlideElement>;
  readonly apply: (commands: ReadonlyArray<StudioSlidesCommand>) => boolean;
}): SlideTextTools => {
  const [editing, setEditingState] = useState<SlideTextEditing | null>(null);
  const [editedFormat, setEditedFormat] = useState<SlideTextFormatState | null>(null);
  // What the toolbar does to the edited text; set by the editor while it is open.
  const controlsRef = useRef<SlideTextControls | null>(null);

  const setEditing = useCallback((next: SlideTextEditing | null) => {
    setEditingState(next);
    setEditedFormat(null);
  }, []);
  const onControls = useCallback((controls: SlideTextControls | null) => {
    controlsRef.current = controls;
  }, []);

  const edited =
    editing === null ? undefined : slide?.elements.find((el) => el.id === editing.elementId);
  const editedBox = edited?.kind === "text" ? edited : null;
  const box = editedBox ?? selectedTextBox(selected);
  const format = shownTextFormat(
    editedBox !== null && editedFormat !== null
      ? editedFormat
      : boxFormatState(box?.paragraphs ?? []),
    box,
  );

  /** The editor's controls while the box the tools act on is being edited. */
  const editedControls = () => (editedBox !== null ? controlsRef.current : null);

  const toggleMark = (mark: SlideTextMark) => {
    if (box === null || slide === undefined) {
      return;
    }
    const controls = editedControls();
    const wholeBox = mark === "bold" && isBoldBox(box);
    if (controls !== null && !wholeBox) {
      controls.toggleMark(mark);
      return;
    }
    apply(toggleBoxMark(slide.id, box, mark));
    controls?.focus();
  };

  const setColor = (color: string) => {
    const controls = editedControls();
    if (controls !== null) {
      controls.setColor(color);
    } else if (box !== null && slide !== undefined) {
      apply(setBoxColor(slide.id, box, color));
    }
  };

  const toggleBullets = () => {
    const controls = editedControls();
    if (controls !== null) {
      controls.toggleBullets();
    } else if (box !== null && slide !== undefined) {
      apply([toggleBoxBullets(slide.id, box)]);
    }
  };

  const changeBoxText = (changes: SlideBoxTextChanges) => {
    if (box !== null && slide !== undefined) {
      apply([setBoxText(slide.id, box, changes)]);
    }
    editedControls()?.focus();
  };

  const stepFontSize = (direction: 1 | -1) => {
    const size = box?.fontSize ?? 20;
    const next = steppedFontSize(size, direction);
    if (next !== size) {
      changeBoxText({ fontSize: next });
    }
  };

  const runShortcutNow = (shortcut: SlideTextShortcut) => {
    if (shortcut === "bullets") {
      toggleBullets();
    } else if (typeof shortcut === "object") {
      stepFontSize(shortcut.fontStep);
    } else {
      toggleMark(shortcut);
    }
  };
  const latestRunShortcut = useRef(runShortcutNow);
  useLayoutEffect(() => {
    latestRunShortcut.current = runShortcutNow;
  });
  const runShortcut = useCallback(
    (shortcut: SlideTextShortcut) => latestRunShortcut.current(shortcut),
    [],
  );

  return {
    editing,
    setEditing,
    box,
    format,
    onFormatChange: setEditedFormat,
    onControls,
    toggleMark,
    setColor,
    toggleBullets,
    setBoxText: changeBoxText,
    runShortcut,
  };
};
