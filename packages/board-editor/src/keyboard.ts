import type { BoardController } from "./boardController.ts";
import { toolForKey } from "./tools.ts";

/** Whether a key pressed on `target` is that control's own. */
export const isOwnKey = (target: EventTarget | null, key: string): boolean => {
  if (!(target instanceof HTMLElement)) return false;
  if (target.matches("input, textarea, select, [contenteditable]")) return true;
  if (target.closest("[data-board-keys='all']") !== null) return true;
  if (target.closest("[data-board-keys='own']") !== null && !/^[a-z[\]]$/i.test(key)) {
    return key !== "Delete" && key !== "Backspace" && key !== "Escape";
  }
  return target.matches("button, [role='menuitem']") && (key === " " || key === "Enter");
};

/** What {@link keyCommand} needs of a key press. */
export interface KeyPress {
  readonly key: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
}

const arrowSteps: ReadonlyMap<string, readonly [-1 | 0 | 1, -1 | 0 | 1]> = new Map([
  ["ArrowLeft", [-1, 0]],
  ["ArrowRight", [1, 0]],
  ["ArrowUp", [0, -1]],
  ["ArrowDown", [0, 1]],
]);

/** How far the arrow keys move the view when nothing is selected, in screen pixels. */
const panStep = 60;

const commandWithModifier = (controller: BoardController, press: KeyPress): boolean => {
  switch (press.key.toLowerCase()) {
    case "z":
      if (press.shiftKey) controller.redo();
      else controller.undo();
      return true;
    case "y":
      controller.redo();
      return true;
    case "a":
      controller.selectAll();
      return true;
    case "d":
      controller.duplicate(controller.selected);
      return true;
    case "=":
    case "+":
      controller.zoomBy(1.25);
      return true;
    case "-":
      controller.zoomBy(0.8);
      return true;
    case "0":
      controller.zoomTo(1);
      return true;
    default:
      return false;
  }
};

/** Does what a key means on the board; `false` when it means nothing here. */
export const keyCommand = (controller: BoardController, press: KeyPress): boolean => {
  const step = arrowSteps.get(press.key);
  if (step === undefined) controller.settleNudge();
  if (press.metaKey || press.ctrlKey) {
    return step === undefined && !press.altKey && commandWithModifier(controller, press);
  }
  if (press.altKey) return false;
  if (step !== undefined) {
    if (controller.selected.size > 0 && controller.canEdit) {
      controller.nudge(...step, press.shiftKey);
    } else {
      controller.panBy(step[0] * panStep, step[1] * panStep);
    }
    return true;
  }
  switch (press.key) {
    case "Delete":
    case "Backspace":
      controller.deleteSelected();
      return true;
    case "Escape":
      if (controller.gestureKind !== null) controller.cancelGesture();
      else if (controller.snapshot().tool !== "select") controller.setTool("select");
      else if (controller.selected.size > 0) controller.select([]);
      else return false;
      return true;
    case "Enter": {
      if (controller.snapshot().tool !== "select") {
        controller.placeWithKeyboard();
        return true;
      }
      const [only] = controller.selected;
      if (controller.selected.size !== 1 || only === undefined) return false;
      controller.activate(only);
      return true;
    }
    case "1":
    case "!":
      controller.showEverything();
      return true;
    // Without Command, which the app's Back and Forward take.
    case "]":
      controller.reorderSelected("front");
      return true;
    case "[":
      controller.reorderSelected("back");
      return true;
    default: {
      const tool = toolForKey(press.key);
      if (tool === null || !controller.canUse(tool)) return false;
      controller.setTool(tool);
      return true;
    }
  }
};
