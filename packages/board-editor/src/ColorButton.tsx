import type { WhiteboardColor } from "@zeke/shared/whiteboard";
import { type BoardThemeName, boardThemes } from "./boardTheme.ts";
import { colorNames } from "./tools.ts";

export function ColorButton({
  color,
  kind,
  theme,
  isChosen,
  onChoose,
  onUsed,
}: {
  readonly color: WhiteboardColor;
  readonly kind: "fills" | "lines";
  readonly theme: BoardThemeName;
  readonly isChosen: boolean;
  readonly onChoose: () => void;
  readonly onUsed: () => void;
}) {
  const { fills, strokes } = boardThemes[theme];
  return (
    <button
      type="button"
      className="zeke-board-color"
      aria-label={colorNames[color]}
      title={colorNames[color]}
      aria-pressed={isChosen}
      onClick={(event) => {
        onChoose();
        if (event.detail > 0) onUsed();
      }}
    >
      <span style={{ background: (kind === "fills" ? fills : strokes)[color] }} />
    </button>
  );
}
