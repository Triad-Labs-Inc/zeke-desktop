/** What agents read of, and change on, a private whiteboard: for the desktop's main process. */
export {
  applyStudioBoardOps,
  type StudioBoardOpProblem,
  type StudioBoardOpsAnswer,
  studioBoardItemMark,
} from "./studioBoardOps.ts";
export {
  emptyStudioBoardRunChanges,
  mergeStudioBoardRunChanges,
  readStudioBoardRunChanges,
  type StudioBoardRunChanges,
  studioBoardRunChangesBetween,
  summarizeStudioBoardRunChanges,
  takeBackStudioBoardRunChanges,
} from "./studioBoardRunChanges.ts";
export { outermostBoardItems, readBoardItems } from "./studioBoardDraft.ts";
export { studioBoardText } from "./studioBoardText.ts";
