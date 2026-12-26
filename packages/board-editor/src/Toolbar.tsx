import { whiteboardShapes } from "@zeke/shared/whiteboard";
import { useState } from "react";
import { AddCard } from "./AddCard.tsx";
import { askKey, type BoardAsk } from "./ask.ts";
import type { BoardController, BoardSnapshot } from "./boardController.ts";
import type { BoardThemeName } from "./boardTheme.ts";
import type { BoardCardHost } from "./cards.ts";
import { ColorButton } from "./ColorButton.tsx";
import { AgentIcon, PenWidthIcon, PlusIcon, ShapeIcon, ToolIcon } from "./icons.tsx";
import {
  type BoardTool,
  boardTools,
  penColors,
  penWidthNames,
  penWidths,
  shapeNames,
  toolKeys,
  toolNames,
} from "./tools.ts";

export function Toolbar({
  controller,
  snapshot,
  theme,
  onUsed,
  onAddPicture,
  cards,
  ask,
  isCommenting,
}: {
  readonly controller: BoardController;
  readonly snapshot: BoardSnapshot;
  readonly theme: BoardThemeName;
  /** A control was pressed with the pointer: the keys belong to the board again. */
  readonly onUsed: () => void;
  /** Opens the picture picker; absent when the host takes no pictures. */
  readonly onAddPicture?: (() => void) | undefined;
  readonly cards?: BoardCardHost | undefined;
  readonly ask?: BoardAsk | undefined;
  /** A comment is being written: its tool has done its part, and is shown as the one in use. */
  readonly isCommenting: boolean;
}) {
  const [isAdding, setIsAdding] = useState(false);
  const { canEdit, canComment } = snapshot;
  const tool = isCommenting ? "comment" : snapshot.tool;
  const toolButton = (each: BoardTool) => (
    <button
      key={each}
      type="button"
      className="zeke-board-tool"
      aria-label={toolNames[each]}
      aria-keyshortcuts={toolKeys[each]}
      aria-pressed={tool === each}
      title={`${toolNames[each]} (${toolKeys[each]})`}
      onClick={(event) => {
        controller.setTool(each);
        if (event.detail > 0) onUsed();
      }}
    >
      <ToolIcon tool={each} />
    </button>
  );
  return (
    <div className="zeke-board-tools">
      {tool === "pen" && (
        <div className="zeke-board-popup" role="group" aria-label="Pen" data-board-popup="">
          {penColors.map((color) => (
            <ColorButton
              key={color}
              color={color}
              kind="lines"
              theme={theme}
              isChosen={snapshot.penColor === color}
              onChoose={() => controller.setPen({ color })}
              onUsed={onUsed}
            />
          ))}
          <span className="zeke-board-divider" />
          {penWidths.map((width) => (
            <button
              key={width}
              type="button"
              className="zeke-board-button"
              aria-label={penWidthNames[width]}
              title={penWidthNames[width]}
              aria-pressed={snapshot.penWidth === width}
              onClick={(event) => {
                controller.setPen({ width });
                if (event.detail > 0) onUsed();
              }}
            >
              <PenWidthIcon width={width} />
            </button>
          ))}
        </div>
      )}
      {tool === "shape" && (
        <div className="zeke-board-popup" role="group" aria-label="Shape" data-board-popup="">
          {whiteboardShapes.map((shape) => (
            <button
              key={shape}
              type="button"
              className="zeke-board-button"
              aria-label={shapeNames[shape]}
              title={shapeNames[shape]}
              aria-pressed={snapshot.shape === shape}
              onClick={(event) => {
                controller.setShape(shape);
                if (event.detail > 0) onUsed();
              }}
            >
              <ShapeIcon shape={shape} />
            </button>
          ))}
        </div>
      )}
      <div className="zeke-board-toolbar" role="toolbar" aria-label="Tools">
        {(canEdit ? boardTools : (["select"] as const)).map(toolButton)}
        {canEdit && (onAddPicture !== undefined || cards !== undefined) && (
          <span className="zeke-board-add">
            {isAdding && (
              <AddCard
                cards={cards}
                onClose={() => setIsAdding(false)}
                onAddPicture={onAddPicture}
                onPick={(target) => {
                  controller.addCard(target);
                  onUsed();
                }}
              />
            )}
            <button
              type="button"
              className="zeke-board-tool"
              aria-label="Add"
              aria-haspopup="dialog"
              aria-expanded={isAdding}
              title="Add"
              onClick={() => setIsAdding(!isAdding)}
            >
              <PlusIcon />
            </button>
          </span>
        )}
        {canComment && toolButton("comment")}
        {canEdit && ask !== undefined && (
          <>
            <span className="zeke-board-divider" />
            <button
              type="button"
              className="zeke-board-labelled zeke-board-ask"
              aria-label="Ask an agent"
              aria-keyshortcuts={askKey}
              aria-haspopup="dialog"
              aria-expanded={ask.isOpen}
              title={`Ask an agent (${askKey})`}
              onClick={ask.onToggle}
            >
              <AgentIcon />
              <span>Ask an agent</span>
            </button>
          </>
        )}
      </div>
    </div>
  );
}
