import {
  type BlockChoice,
  type BlockKind,
  type CommentRefusal,
  type FormatCommand,
  type InlineMark,
  inlineMarks,
  type ToolbarState,
} from "./docEditorBridge.ts";

/**
 * What the bar above the keyboard shows while an editor writes in a
 * doc's body (Paper M3, M4): which buttons, which are on, and what each
 * press sends to the editor's page. Plain TypeScript: the page computes
 * `ToolbarState`, and `DocKeyboardBar.tsx` only draws what this says.
 */

/** Nothing selected yet: plain text with a caret. */
export const initialToolbarState: ToolbarState = {
  block: "paragraph",
  inCode: false,
  inTable: false,
  bold: false,
  italic: false,
  strike: false,
  code: false,
  link: null,
  canComment: false,
};

/** Whether two states would draw the same bar: the page posts only a changed one. */
export const sameToolbarState = (left: ToolbarState, right: ToolbarState): boolean =>
  left.block === right.block &&
  left.inCode === right.inCode &&
  left.inTable === right.inTable &&
  left.bold === right.bold &&
  left.italic === right.italic &&
  left.strike === right.strike &&
  left.code === right.code &&
  left.link === right.link &&
  left.canComment === right.canComment;

/** The block menu's choices, named as the desktop's (`@zeke/doc-editor`'s `blocks.ts`). */
export const blockChoiceLabels: Readonly<Record<BlockChoice, string>> = {
  paragraph: "Text",
  heading1: "Heading 1",
  heading2: "Heading 2",
  heading3: "Heading 3",
  bulletList: "Bulleted list",
  orderedList: "Numbered list",
  taskList: "To-do list",
  blockquote: "Quote",
  codeBlock: "Code block",
  table: "Table",
  divider: "Divider",
};

/**
 * The blocks with a button of their own on the bar; the rest (Quote and
 * Code block among them) are in the tray's block menu (Paper I3, Option A).
 */
export type BarBlock = Extract<BlockKind, "bulletList" | "taskList">;

export type KeyboardBarButton =
  /** Opens the tray over the bar: the other inline controls and every block kind. */
  | { readonly id: "blocks"; readonly label: string }
  | { readonly id: InlineMark; readonly label: string }
  /** Opens the link prompt. */
  | { readonly id: "link"; readonly label: string }
  | { readonly id: "divider" }
  /** Turns the block into this kind, or back into text when it already is. */
  | { readonly id: BarBlock; readonly label: string }
  /** Opens the phone's picker for an image to add near the caret (Paper I3). */
  | { readonly id: "image"; readonly label: string };

/**
 * The bar's buttons, in order (Paper I3, Option A): the tray, bold and
 * italic, a hairline, the two lists a phone reaches for most, and Image.
 * Comment stands apart, at the bar's end. They fit one row of a 375-point
 * iPhone, so the bar never scrolls; Quote and Code block are in the tray.
 */
export const keyboardBarButtons: ReadonlyArray<KeyboardBarButton> = [
  { id: "blocks", label: "More formatting" },
  { id: "bold", label: "Bold" },
  { id: "italic", label: "Italic" },
  { id: "divider" },
  { id: "bulletList", label: "Bulleted list" },
  { id: "taskList", label: "To-do list" },
  { id: "image", label: "Image" },
];

/** The rest of the desktop's inline controls, in the tray above the block kinds (Paper M4). */
export const trayButtons: ReadonlyArray<KeyboardBarButton> = [
  { id: "strike", label: "Strikethrough" },
  { id: "code", label: "Inline code" },
  { id: "link", label: "Link" },
];

/** Whether the button shows as on. */
export const isButtonActive = (
  button: KeyboardBarButton,
  state: ToolbarState,
  blocksOpen: boolean,
): boolean => {
  switch (button.id) {
    case "divider":
    case "image":
      return false;
    case "blocks":
      return blocksOpen;
    case "link":
      return state.link !== null;
    case "bold":
    case "italic":
    case "strike":
    case "code":
      return state[button.id];
    default:
      return state.block === button.id;
  }
};

/** Whether the button can be pressed: no inline formatting in code blocks, and no block conversions inside table cells. */
export const isButtonEnabled = (button: KeyboardBarButton, state: ToolbarState): boolean => {
  if (
    state.inCode &&
    ((inlineMarks as ReadonlyArray<string>).includes(button.id) || button.id === "link")
  ) {
    return false;
  }
  if (state.inTable && (button.id === "bulletList" || button.id === "taskList")) {
    return false;
  }
  return true;
};

/** What pressing the button does. */
export type ButtonAction =
  | { readonly kind: "command"; readonly command: FormatCommand }
  | { readonly kind: "toggleBlocks" }
  | { readonly kind: "editLink" }
  | { readonly kind: "pickImage" }
  | { readonly kind: "none" };

/** Choosing a block: the kind it already is turns it back into text, as a toggle. */
const blockCommand = (choice: BlockChoice, state: ToolbarState): FormatCommand => ({
  kind: "block",
  block:
    choice !== "divider" && choice !== "table" && choice === state.block ? "paragraph" : choice,
});

export const buttonAction = (button: KeyboardBarButton, state: ToolbarState): ButtonAction => {
  if (!isButtonEnabled(button, state)) return { kind: "none" };
  switch (button.id) {
    case "divider":
      return { kind: "none" };
    case "blocks":
      return { kind: "toggleBlocks" };
    case "link":
      return { kind: "editLink" };
    case "image":
      return { kind: "pickImage" };
    case "bold":
    case "italic":
    case "strike":
    case "code":
      return { kind: "command", command: { kind: "mark", mark: button.id } };
    default:
      return { kind: "command", command: blockCommand(button.id, state) };
  }
};

/** The link prompt for the selection: a new link, or the one under it to change or remove. */
export interface LinkPrompt {
  readonly title: string;
  /** What the field holds when it opens. */
  readonly value: string;
  readonly canRemove: boolean;
  /** Why the last address was refused, or `null`. */
  readonly problem: string | null;
}

export const linkPromptFor = (state: ToolbarState): LinkPrompt => ({
  title: state.link === null ? "Add link" : "Edit link",
  value: state.link ?? "",
  canRemove: state.link !== null,
  problem: null,
});

/** Why Comment did nothing, said calmly. */
export const commentUnavailableCopy: Readonly<Record<CommentRefusal, string>> = {
  empty: "Select some text to comment on it.",
  code: "Comments can't go on code. Select other text.",
};
