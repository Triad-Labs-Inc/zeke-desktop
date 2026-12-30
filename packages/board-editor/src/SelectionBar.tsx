import type { Ref } from "react";
import { askKey, type BoardAsk } from "./ask.ts";
import type { BoardController, BoardSnapshot } from "./boardController.ts";
import type { BoardThemeName } from "./boardTheme.ts";
import { CardChoice, OpenCardButton } from "./CardControls.tsx";
import { ColorButton } from "./ColorButton.tsx";
import type { BoardComments } from "./comments.ts";
import {
  AgentIcon,
  CommentIcon,
  DeleteIcon,
  LargerIcon,
  SmallerIcon,
  ToBackIcon,
  ToFrontIcon,
} from "./icons.tsx";
import { fillColors, fontSizes, lineColors } from "./tools.ts";

/** The small bar over the selection. The board places it (`placeSelectionBar`). */
export function SelectionBar({
  ref,
  controller,
  snapshot,
  theme,
  commentKeys,
  ask,
  onUsed,
}: {
  readonly ref: Ref<HTMLDivElement>;
  readonly controller: BoardController;
  readonly snapshot: BoardSnapshot;
  readonly theme: BoardThemeName;
  readonly commentKeys: BoardComments["keys"];
  readonly ask?: BoardAsk | undefined;
  readonly onUsed: () => void;
}) {
  const { selection } = snapshot;
  if (selection === null) return null;
  const { colors, fontSize } = selection;
  const actions = [
    {
      name: "Bring to front",
      icon: <ToFrontIcon />,
      run: () => controller.reorderSelected("front"),
    },
    { name: "Send to back", icon: <ToBackIcon />, run: () => controller.reorderSelected("back") },
    { name: "Delete", icon: <DeleteIcon />, run: () => controller.deleteSelected() },
  ];
  return (
    <div
      ref={ref}
      className="zeke-board-selection-bar"
      role="toolbar"
      aria-label="Selection"
      data-board-popup=""
      // The text field stays open while its item's colour changes.
      onPointerDown={keepFocus}
      onMouseDown={keepFocus}
    >
      {ask !== undefined && (
        <>
          <button
            type="button"
            className="zeke-board-labelled"
            aria-label="Ask an agent about this"
            aria-haspopup="dialog"
            aria-expanded={ask.isOpen}
            title={`Ask an agent (${askKey})`}
            onClick={ask.onToggle}
          >
            <AgentIcon size={18} />
            Ask
          </button>
          <span className="zeke-board-divider" />
        </>
      )}
      {snapshot.card?.status === "ready" && (
        <>
          <OpenCardButton controller={controller} card={snapshot.card.item} />
          {/* Another card's list starts closed. */}
          <CardChoice
            key={snapshot.card.item.id}
            controller={controller}
            card={snapshot.card.item}
            onUsed={onUsed}
          />
          <span className="zeke-board-divider" />
        </>
      )}
      {colors !== null && (
        <>
          {(colors === "fills" ? fillColors : lineColors).map((color) => (
            <ColorButton
              key={color}
              color={color}
              kind={colors}
              theme={theme}
              isChosen={selection.color === color}
              onChoose={() => controller.colorSelected(color)}
              onUsed={onUsed}
            />
          ))}
          <span className="zeke-board-divider" />
        </>
      )}
      {selection.hasText && (
        <>
          <button
            type="button"
            className="zeke-board-action"
            aria-label="Smaller text"
            title="Smaller text"
            disabled={fontSize === null || fontSize <= fontSizes[0]!}
            onClick={() => controller.stepFontSize(-1)}
          >
            <SmallerIcon />
          </button>
          <span className="zeke-board-size">{fontSize ?? "–"}</span>
          <button
            type="button"
            className="zeke-board-action"
            aria-label="Larger text"
            title="Larger text"
            disabled={fontSize === null || fontSize >= fontSizes.at(-1)!}
            onClick={() => controller.stepFontSize(1)}
          >
            <LargerIcon />
          </button>
          <span className="zeke-board-divider" />
        </>
      )}
      {snapshot.canComment && <CommentButton controller={controller} keys={commentKeys} />}
      {actions.map(({ name, icon, run }) => (
        <button
          key={name}
          type="button"
          className="zeke-board-action"
          aria-label={name}
          title={name}
          onClick={(event) => {
            run();
            if (event.detail > 0) onUsed();
          }}
        >
          {icon}
        </button>
      ))}
    </div>
  );
}

/** Starts a comment on what is selected. The new comment takes the focus. */
function CommentButton({
  controller,
  keys,
  isNamed = false,
}: {
  readonly controller: BoardController;
  readonly keys: BoardComments["keys"];
  readonly isNamed?: boolean;
}) {
  return (
    <button
      type="button"
      className={isNamed ? "zeke-board-labelled" : "zeke-board-action"}
      aria-label="Comment"
      aria-keyshortcuts={keys?.aria}
      title={keys === undefined ? "Comment" : `Comment (${keys.label})`}
      onClick={() => controller.startComment()}
    >
      <CommentIcon />
      {isNamed && "Comment"}
    </button>
  );
}

/** The bar for someone who may not edit: opens a card, and comments where they may. */
export function ReadOnlySelectionBar({
  ref,
  controller,
  snapshot,
  commentKeys,
}: {
  readonly ref: Ref<HTMLDivElement>;
  readonly controller: BoardController;
  readonly snapshot: BoardSnapshot;
  readonly commentKeys: BoardComments["keys"];
}) {
  const { card, canComment } = snapshot;
  const opens = card?.status === "ready";
  if (snapshot.selection === null || !(opens || canComment)) return null;
  return (
    <div
      ref={ref}
      className="zeke-board-selection-bar"
      role="toolbar"
      aria-label="Selection"
      data-board-popup=""
      onMouseDown={(event) => event.preventDefault()}
    >
      {opens && <OpenCardButton controller={controller} card={card.item} />}
      {canComment && <CommentButton controller={controller} keys={commentKeys} isNamed />}
    </div>
  );
}

/** Pressing the bar must not take the focus from the board, but its own fields need it. */
const keepFocus = (event: {
  readonly target: EventTarget;
  readonly preventDefault: () => void;
}) => {
  if (!(event.target instanceof Element && event.target.closest("input") !== null)) {
    event.preventDefault();
  }
};

const edgeRoom = 10;
const overSelection = 14;

/**
 * Puts the bar over the middle of the selection, or under it when there is
 * no room above, always whole within the board.
 */
export const placeSelectionBar = (bar: HTMLElement, controller: BoardController): void => {
  const { view, size } = controller;
  const highest = edgeRoom + controller.coveredTop;
  const bounds = controller.model.boundsOf(controller.selected);
  if (bounds === null) return;
  const half = bar.offsetWidth / 2;
  const { offsetHeight: height } = bar;
  const middle = ((bounds.left + bounds.right) / 2 - view.x) * view.zoom;
  const top = (bounds.top - view.y) * view.zoom;
  const bottom = (bounds.bottom - view.y) * view.zoom;
  const lowest = size.height - height - 84;
  const above = top - overSelection - height;
  const y = above >= highest ? above : bottom + overSelection;
  const x = Math.max(half + edgeRoom, Math.min(size.width - half - edgeRoom, middle)) - half;
  bar.style.transform = `translate(${Math.round(x)}px, ${Math.round(Math.max(highest, Math.min(lowest, y)))}px)`;
};
