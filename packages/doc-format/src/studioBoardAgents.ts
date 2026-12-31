/**
 * What agents read of, and change on, a whiteboard: for the desktop's main process, and the
 * server for a Space's.
 */
export {
  applySpaceBoardOps,
  isEmptySpaceBoardChange,
  readSpaceBoard,
  readSpaceBoardEditors,
  shownSpaceBoardChanges,
  type SpaceBoardAgentCopies,
  type SpaceBoardCallMade,
  type SpaceBoardChanges,
  type SpaceBoardFieldAsked,
  type SpaceBoardMark,
  type SpaceBoardOpsAnswer,
  type SpaceBoardTakenBack,
  takeBackSpaceBoardRun,
} from "./spaceBoardAgents.ts";
export {
  applyStudioBoardOps,
  type StudioBoardOpProblem,
  type StudioBoardOpsAnswer,
  studioBoardItemMark,
} from "./studioBoardOps.ts";
export {
  emptyStudioBoardRunChanges,
  isEmptyStudioBoardRun,
  mergeStudioBoardRunChanges,
  readStudioBoardRunChanges,
  type StudioBoardRunChanges,
  studioBoardRunChangesBeside,
  studioBoardRunChangesBetween,
  studioBoardRunItemIds,
  type StudioBoardState,
  summarizeStudioBoardRunChanges,
  takeBackStudioBoardRunChanges,
} from "./studioBoardRunChanges.ts";
export { outermostBoardItems, readBoard, readBoardItems } from "./studioBoardDraft.ts";
export { boardText, studioBoardText } from "./studioBoardText.ts";
