/** What agents read of, and change in, a private prose doc: for the desktop's main process. */
export {
  docPageLength,
  readStudioDocBlocks,
  type StudioDocBlock,
  type StudioDocBlocks,
  type StudioDocState,
} from "./studioDocBlocks.ts";
export {
  applyStudioDocOps,
  docCapacityBytes,
  maxDocOps,
  type StudioDocOp,
  type StudioDocOpProblem,
  type StudioDocOpsAnswer,
  type StudioDocSeen,
} from "./studioDocOps.ts";
export {
  type StudioDocBlockChange,
  type StudioDocChanges,
  type StudioDocPlace,
  type StudioDocTakenBack,
  takeBackStudioDocChanges,
} from "./studioDocRunChanges.ts";
export { mergeDocState } from "./docStateMerge.ts";
