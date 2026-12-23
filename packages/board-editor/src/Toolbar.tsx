import { whiteboardShapes } from "@zeke/shared/whiteboard";
import { useEffect, useRef, useState } from "react";
import type { BoardController, BoardSnapshot } from "./boardController.ts";
import type { BoardThemeName } from "./boardTheme.ts";
import { ColorButton } from "./ColorButton.tsx";
import { PenWidthIcon, PictureIcon, PlusIcon, ShapeIcon, ToolIcon } from "./icons.tsx";
import {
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
}: {
  readonly controller: BoardController;
  readonly snapshot: BoardSnapshot;
  readonly theme: BoardThemeName;
  /** A control was pressed with the pointer: the keys belong to the board again. */
  readonly onUsed: () => void;
  /** Opens the picture picker; absent when the host takes no pictures. */
  readonly onAddPicture?: (() => void) | undefined;
}) {
  const [isAdding, setIsAdding] = useState(false);
  const { tool } = snapshot;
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
        {boardTools.map((each) => (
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
        ))}
        {onAddPicture !== undefined && (
          <span className="zeke-board-add">
            {isAdding && (
              <AddMenu
                onClose={() => setIsAdding(false)}
                onAddPicture={() => {
                  setIsAdding(false);
                  onAddPicture();
                }}
              />
            )}
            <button
              type="button"
              className="zeke-board-tool"
              aria-label="Add"
              aria-haspopup="menu"
              aria-expanded={isAdding}
              title="Add"
              onClick={() => setIsAdding(!isAdding)}
            >
              <PlusIcon />
            </button>
          </span>
        )}
      </div>
    </div>
  );
}

function AddMenu({
  onClose,
  onAddPicture,
}: {
  readonly onClose: () => void;
  readonly onAddPicture: () => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const first = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    first.current?.focus();
  }, []);
  useEffect(() => {
    const closeOutside = (event: PointerEvent) => {
      const holder = menu.current?.parentElement;
      if (event.target instanceof Node && holder?.contains(event.target) !== true) onClose();
    };
    document.addEventListener("pointerdown", closeOutside, true);
    return () => document.removeEventListener("pointerdown", closeOutside, true);
  }, [onClose]);
  return (
    <div
      ref={menu}
      className="zeke-board-menu"
      role="menu"
      aria-label="Add"
      data-board-popup=""
      onKeyDown={(event) => {
        if (event.key !== "Escape" && event.key !== "Tab") return;
        event.stopPropagation();
        if (event.key === "Escape") {
          event.preventDefault();
          menu.current?.parentElement?.querySelector<HTMLElement>("[aria-haspopup]")?.focus();
        }
        onClose();
      }}
    >
      <button
        ref={first}
        type="button"
        role="menuitem"
        className="zeke-board-menu-item"
        aria-keyshortcuts={toolKeys.picture}
        onClick={onAddPicture}
      >
        <PictureIcon />
        Picture
        <kbd>{toolKeys.picture}</kbd>
      </button>
    </div>
  );
}
