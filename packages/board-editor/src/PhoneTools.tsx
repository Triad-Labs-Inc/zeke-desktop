import { type WhiteboardColor, whiteboardShapes } from "@zeke/shared/whiteboard";
import { type ReactNode, useEffect, useState } from "react";
import type { BoardController, BoardSnapshot, PhoneRoom } from "./boardController.ts";
import { type BoardThemeName, boardThemes } from "./boardTheme.ts";
import { ColorButton } from "./ColorButton.tsx";
import {
  CardIcon,
  DeleteIcon,
  DuplicateIcon,
  OpenIcon,
  PictureIcon,
  PlusIcon,
  RedoIcon,
  ShapeIcon,
  ToBackIcon,
  ToFrontIcon,
  ToolIcon,
  UndoIcon,
} from "./icons.tsx";
import {
  type BoardTool,
  colorNames,
  fillColors,
  lineColors,
  penWidthNames,
  penWidths,
  shapeNames,
  toolNames,
} from "./tools.ts";

/** What the host knows of the phone the board is on. */
export interface BoardPhone {
  /** What the screen's rounded corners and home bar take of the board's edges; no bottom while the keyboard is up. */
  readonly insets: { readonly bottom: number; readonly left: number; readonly right: number };
  /** Picks a picture for the board, or something in Zeke for a card; `+` offers what the host can. */
  readonly onAddPicture?: () => void;
  readonly onAddCard?: () => void;
}

const phoneTools = ["select", "sticky", "pen", "text"] as const;
/** What the "+" holds. */
const moreTools: ReadonlySet<BoardTool> = new Set(["shape", "arrow", "frame"]);

const penColors: ReadonlyArray<WhiteboardColor> = ["clay", "ink", "blue", "green"];
/** The dots that stand for {@link penWidths}. */
const penDots = { 3: 5, 5: 9, 11: 14 } as const;

/** As many as fit beside Done. */
const writingColors = 5;
const writingBar = 56;

/** The room the tools take, for a phone whose home bar takes `bottomInset`. */
export const phoneRoomOf = (bottomInset: number): PhoneRoom => {
  const tools = 60 + Math.max(16, bottomInset) + 20;
  const top = 24;
  return { around: { across: 40, down: tools + top, lift: (tools - top) / 2 }, writingBar };
};

/** The board's controls on a phone: the tools at the bottom, and over them what goes with the one in use. */
export function PhoneTools({
  controller,
  snapshot,
  theme,
  phone: { insets, onAddPicture, onAddCard },
  onDone,
  takesPicture,
}: {
  readonly controller: BoardController;
  readonly snapshot: BoardSnapshot;
  readonly theme: BoardThemeName;
  readonly phone: BoardPhone;
  readonly onDone: () => void;
  readonly takesPicture: () => boolean;
}) {
  const [isAdding, setIsAdding] = useState(false);
  useEffect(() => {
    if (!isAdding) return undefined;
    const close = (event: Event) => {
      const isHere =
        event.target instanceof Element && event.target.closest(".zeke-board-phone") !== null;
      if (!isHere) setIsAdding(false);
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [isAdding]);
  const { tool, selection, isGesturing, canEdit, canComment } = snapshot;
  // What the plus opened closes for good when the person may no longer edit.
  if (!canEdit && isAdding) setIsAdding(false);
  if (!canEdit && !canComment && snapshot.card?.status !== "ready") return null;
  if (snapshot.editing !== null) {
    const colors = selection?.colors ?? null;
    const all = colors === "fills" ? fillColors : lineColors;
    return (
      <div
        className="zeke-board-writing"
        role="toolbar"
        aria-label="Text"
        style={{
          paddingBottom: insets.bottom,
          paddingLeft: insets.left + 8,
          paddingRight: insets.right + 16,
        }}
        {...keepsKeyboard}
      >
        {colors !== null &&
          all
            .slice(0, writingColors)
            .map((color) => (
              <ColorButton
                key={color}
                color={color}
                kind={colors}
                theme={theme}
                isChosen={selection?.color === color}
                onChoose={() => controller.colorSelected(color)}
                onUsed={nothing}
              />
            ))}
        <button type="button" className="zeke-board-done" onClick={onDone}>
          Done
        </button>
      </div>
    );
  }
  const pick = (next: BoardTool) => {
    setIsAdding(false);
    controller.setTool(next);
  };
  return (
    <div
      className="zeke-board-phone"
      style={{
        paddingBottom: Math.max(16, insets.bottom),
        paddingLeft: insets.left + 20,
        paddingRight: insets.right + 20,
      }}
    >
      {(snapshot.canUndo || snapshot.canRedo) && !isGesturing && (
        <div className="zeke-board-history" role="group" aria-label="History">
          <PhoneButton name="Undo" isDisabled={!snapshot.canUndo} onPress={() => controller.undo()}>
            <UndoIcon />
          </PhoneButton>
          <PhoneButton name="Redo" isDisabled={!snapshot.canRedo} onPress={() => controller.redo()}>
            <RedoIcon />
          </PhoneButton>
        </div>
      )}
      {isAdding && (onAddPicture !== undefined || onAddCard !== undefined) && (
        <div className="zeke-board-tray" role="group" aria-label="Add from elsewhere">
          {onAddPicture !== undefined && (
            <button
              type="button"
              className="zeke-board-named"
              onClick={() => {
                setIsAdding(false);
                if (takesPicture()) onAddPicture();
              }}
            >
              <PictureIcon />
              Picture
            </button>
          )}
          {onAddCard !== undefined && (
            <button
              type="button"
              className="zeke-board-named"
              aria-label="From Zeke: a doc, slides, sheet or message"
              onClick={() => {
                setIsAdding(false);
                onAddCard();
              }}
            >
              <CardIcon />
              From Zeke
            </button>
          )}
        </div>
      )}
      {isAdding ? (
        <div className="zeke-board-tray" role="group" aria-label="Shapes, arrow and frame">
          {whiteboardShapes.map((shape) => (
            <PhoneButton
              key={shape}
              name={shapeNames[shape]}
              isPressed={tool === "shape" && snapshot.shape === shape}
              onPress={() => {
                controller.setShape(shape);
                pick("shape");
              }}
            >
              <ShapeIcon shape={shape} />
            </PhoneButton>
          ))}
          {(["arrow", "frame"] as const).map((each) => (
            <PhoneButton
              key={each}
              name={toolNames[each]}
              isPressed={tool === each}
              onPress={() => pick(each)}
            >
              <ToolIcon tool={each} />
            </PhoneButton>
          ))}
        </div>
      ) : tool === "pen" ? (
        <PenTray controller={controller} snapshot={snapshot} theme={theme} />
      ) : selection !== null && !isGesturing && canEdit ? (
        // Another selection's colours start closed.
        <SelectionTray
          key={[...snapshot.selected].join()}
          controller={controller}
          snapshot={snapshot}
          selection={selection}
          theme={theme}
        />
      ) : snapshot.card?.status === "ready" ? (
        <div className="zeke-board-tray" role="toolbar" aria-label="Selection">
          <OpenCard controller={controller} snapshot={snapshot} />
        </div>
      ) : null}
      {!canEdit && !canComment ? null : (
        <div
          className="zeke-board-dock"
          role="toolbar"
          aria-label="Tools"
          data-few={canEdit ? undefined : ""}
        >
          {(canEdit ? phoneTools : (["select"] as const)).map((each) => (
            <PhoneButton
              key={each}
              name={toolNames[each]}
              isPressed={tool === each && !isAdding}
              onPress={() => pick(each)}
            >
              <ToolIcon tool={each} size={22} />
            </PhoneButton>
          ))}
          {canEdit && (
            <button
              type="button"
              className="zeke-board-touch"
              aria-label="Add"
              aria-expanded={isAdding}
              aria-pressed={isAdding || moreTools.has(tool)}
              onClick={() => setIsAdding(!isAdding)}
            >
              <PlusIcon size={22} />
            </button>
          )}
          {canComment && (
            <PhoneButton
              name={toolNames.comment}
              isPressed={tool === "comment" && !isAdding}
              onPress={() => pick("comment")}
            >
              <ToolIcon tool="comment" size={22} />
            </PhoneButton>
          )}
        </div>
      )}
    </div>
  );
}

function PenTray({
  controller,
  snapshot,
  theme,
}: {
  readonly controller: BoardController;
  readonly snapshot: BoardSnapshot;
  readonly theme: BoardThemeName;
}) {
  return (
    <div className="zeke-board-tray" role="group" aria-label="Pen">
      {penColors.map((color) => (
        <ColorButton
          key={color}
          color={color}
          kind="lines"
          theme={theme}
          isChosen={snapshot.penColor === color}
          onChoose={() => controller.setPen({ color })}
          onUsed={nothing}
        />
      ))}
      <span className="zeke-board-gap" />
      {penWidths.map((width) => (
        <PhoneButton
          key={width}
          name={penWidthNames[width]}
          isPressed={snapshot.penWidth === width}
          onPress={() => controller.setPen({ width })}
        >
          <span
            className="zeke-board-dot"
            style={{ width: penDots[width], height: penDots[width] }}
          />
        </PhoneButton>
      ))}
    </div>
  );
}

/** Goes to what the one card selected shows, for who may open it. */
function OpenCard({
  controller,
  snapshot: { card },
}: {
  readonly controller: BoardController;
  readonly snapshot: BoardSnapshot;
}) {
  if (card?.status !== "ready") return null;
  return (
    <button
      type="button"
      className="zeke-board-named"
      onClick={() => controller.openCard(card.item)}
    >
      <OpenIcon />
      Open
    </button>
  );
}

function SelectionTray({
  controller,
  snapshot,
  selection: { colors, color: chosen },
  theme,
}: {
  readonly controller: BoardController;
  readonly snapshot: BoardSnapshot;
  readonly selection: NonNullable<BoardSnapshot["selection"]>;
  readonly theme: BoardThemeName;
}) {
  const [showsColors, setShowsColors] = useState(false);
  const { fills, strokes } = boardThemes[theme];
  return (
    <>
      {colors !== null && showsColors && (
        <div className="zeke-board-tray" role="group" aria-label="Color">
          {(colors === "fills" ? fillColors : lineColors).map((color) => (
            <ColorButton
              key={color}
              color={color}
              kind={colors}
              theme={theme}
              isChosen={chosen === color}
              onChoose={() => controller.colorSelected(color)}
              onUsed={nothing}
            />
          ))}
        </div>
      )}
      <div className="zeke-board-tray" role="toolbar" aria-label="Selection">
        <OpenCard controller={controller} snapshot={snapshot} />
        {colors !== null && (
          <button
            type="button"
            className="zeke-board-touch zeke-board-color"
            aria-label={chosen === null ? "Color" : `Color, ${colorNames[chosen]}`}
            aria-expanded={showsColors}
            onClick={() => setShowsColors(!showsColors)}
          >
            <span
              style={
                chosen === null
                  ? { background: "var(--board-surface)" }
                  : { background: (colors === "fills" ? fills : strokes)[chosen] }
              }
            />
          </button>
        )}
        <PhoneButton name="Bring to front" onPress={() => controller.reorderSelected("front")}>
          <ToFrontIcon />
        </PhoneButton>
        <PhoneButton name="Send to back" onPress={() => controller.reorderSelected("back")}>
          <ToBackIcon />
        </PhoneButton>
        <PhoneButton name="Duplicate" onPress={() => controller.duplicate(controller.selected)}>
          <DuplicateIcon />
        </PhoneButton>
        <PhoneButton name="Delete" onPress={() => controller.deleteSelected()}>
          <DeleteIcon />
        </PhoneButton>
      </div>
    </>
  );
}

function PhoneButton({
  name,
  isPressed,
  isDisabled = false,
  onPress,
  children,
}: {
  readonly name: string;
  readonly isPressed?: boolean;
  readonly isDisabled?: boolean;
  readonly onPress: () => void;
  readonly children: ReactNode;
}) {
  return (
    <button
      type="button"
      className="zeke-board-touch"
      aria-label={name}
      aria-pressed={isPressed}
      disabled={isDisabled}
      onClick={onPress}
    >
      {children}
    </button>
  );
}

const nothing = () => undefined;

/** A press on the bar over the keyboard must not take the focus from the text: that would close it. */
const keepsKeyboard = {
  onPointerDown: (event: { readonly preventDefault: () => void }) => event.preventDefault(),
  onMouseDown: (event: { readonly preventDefault: () => void }) => event.preventDefault(),
};
