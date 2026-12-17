import { isValidStudioChartHexColor } from "@zeke/shared/studioCharts";
import type { StudioSlidesCommand } from "@zeke/shared/studioSlidesCommands";
import type {
  StudioSlideElement,
  StudioSlideTextAlign,
  StudioSlideTextElement,
} from "@zeke/shared/studioSlides";
import {
  boxFormatState,
  firstParagraphCommands,
  type SlideTextFormatState,
  wholeTextRange,
} from "../../lib/slideText.ts";

/**
 * Text formatting for a whole text box, from the toolbar or the keyboard
 * while the box is selected but not being edited. Font, size, alignment and
 * line spacing always belong to the whole box, as the deck format holds them.
 */

export type SlideTextMark = "bold" | "italic" | "underline";

/** What a text shortcut does: a mark, bullets, or the next font size up or down. */
export type SlideTextShortcut = SlideTextMark | "bullets" | { readonly fontStep: 1 | -1 };

const markKeys: ReadonlyMap<string, SlideTextMark> = new Map([
  ["b", "bold"],
  ["i", "italic"],
  ["u", "underline"],
]);

/** The shortcuts `slideTextShortcut` reads, as the toolbar's `aria-keyshortcuts` names them. */
export const slideTextShortcutKeys = {
  bold: "Meta+B",
  italic: "Meta+I",
  underline: "Meta+U",
  bullets: "Shift+Meta+L",
} as const satisfies Record<SlideTextMark | "bullets", string>;

/**
 * The text shortcut a key press is, the same while a box is selected or
 * edited: ⌘B, ⌘I, ⌘U, ⇧⌘L for bullets, and ⇧⌘. or ⇧⌘, for a size larger or
 * smaller. Null for any other key.
 */
export const slideTextShortcut = (
  event: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
): SlideTextShortcut | null => {
  if (!(event.metaKey || event.ctrlKey) || event.altKey) {
    return null;
  }
  const key = event.key.toLowerCase();
  if (!event.shiftKey) {
    return markKeys.get(key) ?? null;
  }
  if (key === "l") {
    return "bullets";
  }
  // By code, as Shift turns the key into ">" or "<" on most layouts.
  if (event.code === "Period") {
    return { fontStep: 1 };
  }
  if (event.code === "Comma") {
    return { fontStep: -1 };
  }
  return null;
};

/** The one text box the text tools act on, if the selection is one. */
export const selectedTextBox = (
  selected: ReadonlyArray<StudioSlideElement>,
): StudioSlideTextElement | null => {
  const only = selected.length === 1 ? selected[0] : undefined;
  return only?.kind === "text" ? only : null;
};

/** A box drawn bold by its own weight: all its text is bold, and Bold shows on. */
export const isBoldBox = (box: StudioSlideTextElement): boolean => box.fontWeight === "bold";

/** The format the toolbar shows, with a bold box's text bold. */
export const shownTextFormat = (
  format: SlideTextFormatState,
  box: StudioSlideTextElement | null,
): SlideTextFormatState => (box !== null && isBoldBox(box) ? { ...format, bold: true } : format);

/**
 * Turns a mark on for all of the box's text, or off if all of it has it.
 * Bold off in a bold box makes the box regular.
 */
export const toggleBoxMark = (
  slideId: string,
  box: StudioSlideTextElement,
  mark: SlideTextMark,
): ReadonlyArray<StudioSlidesCommand> => {
  const range = wholeTextRange(box.paragraphs);
  if (mark === "bold" && isBoldBox(box)) {
    return [
      setBoxText(slideId, box, { fontWeight: "normal" }),
      { type: "format_text", slideId, elementId: box.id, range, format: { bold: false } },
    ];
  }
  return [
    {
      type: "format_text",
      slideId,
      elementId: box.id,
      range,
      format: { [mark]: !boxFormatState(box.paragraphs)[mark] },
    },
  ];
};

/** Makes every paragraph a bullet, or none if they all are. */
export const toggleBoxBullets = (
  slideId: string,
  box: StudioSlideTextElement,
): ReadonlyArray<StudioSlidesCommand> => [
  ...firstParagraphCommands(box.paragraphs, { slideId, elementId: box.id }),
  {
    type: "set_bullets",
    slideId,
    elementId: box.id,
    fromParagraph: 0,
    toParagraph: Math.max(0, box.paragraphs.length - 1),
    bullet: !boxFormatState(box.paragraphs).bullets,
  },
];

/** The box's own colour for all its text: runs drop their colours. */
export const setBoxColor = (
  slideId: string,
  box: StudioSlideTextElement,
  color: string,
): ReadonlyArray<StudioSlidesCommand> => [
  {
    type: "format_text",
    slideId,
    elementId: box.id,
    range: wholeTextRange(box.paragraphs),
    format: { color: null },
  },
  {
    type: "update_element",
    slideId,
    elementId: box.id,
    kind: "text",
    changes: { color },
  },
];

export type SlideBoxTextChanges = Partial<
  Pick<StudioSlideTextElement, "fontFamily" | "fontSize" | "fontWeight" | "align" | "lineHeight">
>;

export const setBoxText = (
  slideId: string,
  box: StudioSlideTextElement,
  changes: SlideBoxTextChanges,
): StudioSlidesCommand => ({
  type: "update_element",
  slideId,
  elementId: box.id,
  kind: "text",
  changes,
});

/** The sizes the size menu offers; the deck takes 8 to 160. */
export const slideFontSizes: ReadonlyArray<number> = [
  8, 10, 12, 14, 16, 18, 20, 24, 28, 32, 36, 40, 44, 48, 54, 60, 72, 96, 120, 160,
];

/** The next size up or down the menu's list from `size`. */
export const steppedFontSize = (size: number, direction: 1 | -1): number =>
  direction === 1
    ? (slideFontSizes.find((s) => s > size) ?? size)
    : (slideFontSizes.toReversed().find((s) => s < size) ?? size);

export const slideLineSpacings: ReadonlyArray<number> = [1, 1.15, 1.35, 1.5, 2];

export const slideTextAligns: ReadonlyArray<{
  readonly align: StudioSlideTextAlign;
  readonly label: string;
}> = [
  { align: "left", label: "Left" },
  { align: "center", label: "Centre" },
  { align: "right", label: "Right" },
];

/**
 * A colour typed in the Custom colour field as the deck takes it, `#rrggbb`,
 * with or without the `#`; a short `#abc` is written out. Null if it is not one.
 */
export const customTextColor = (typed: string): string | null => {
  const digits = typed.trim().replace(/^#/, "");
  const full = /^[0-9a-f]{3}$/i.test(digits) ? digits.replaceAll(/./g, "$&$&") : digits;
  const color = `#${full}`.toLowerCase();
  return isValidStudioChartHexColor(color) ? color : null;
};
