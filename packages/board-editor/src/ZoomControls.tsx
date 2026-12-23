import type { BoardController } from "./boardController.ts";
import { LargerIcon, SmallerIcon } from "./icons.tsx";

export function ZoomControls({
  controller,
  zoom,
  onUsed,
}: {
  readonly controller: BoardController;
  readonly zoom: number;
  readonly onUsed: () => void;
}) {
  const buttons = [
    { name: "Zoom out", show: <SmallerIcon />, run: () => controller.zoomBy(0.8) },
    { name: "Show everything", show: `${zoom}%`, run: () => controller.showEverything() },
    { name: "Zoom in", show: <LargerIcon />, run: () => controller.zoomBy(1.25) },
  ];
  return (
    <div className="zeke-board-zoom" role="group" aria-label="Zoom">
      {buttons.map(({ name, show, run }) => (
        <button
          key={name}
          type="button"
          aria-label={name === "Show everything" ? `${name}, zoom is ${zoom}%` : name}
          title={name}
          onClick={(event) => {
            run();
            if (event.detail > 0) onUsed();
          }}
        >
          {show}
        </button>
      ))}
    </div>
  );
}
