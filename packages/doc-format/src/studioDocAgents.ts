/** What agents read of, and change in, a private prose doc: for the desktop's main process. */
export {
  docPageLength,
  readDocBlockMarks,
  readStudioDocBlocks,
  type StudioDocBlock,
  type StudioDocBlocks,
  type StudioDocState,
  type StudioDocWrittenBlock,
  writtenDocBlocks,
} from "./studioDocBlocks.ts";
export {
  applyStudioDocOps,
  docCapacityBytes,
  maxDocOps,
  type StudioDocOp,
  type StudioDocOpProblem,
  type StudioDocOpsAnswer,
  type StudioDocSeen,
  type StudioDocUnseen,
  unseenStudioDocBlocks,
} from "./studioDocOps.ts";
export {
  renameStudioDocChanges,
  type StudioDocBlockChange,
  type StudioDocChanges,
  type StudioDocKeptReason,
  type StudioDocPlace,
  type StudioDocTakenBack,
  takeBackStudioDocChanges,
} from "./studioDocRunChanges.ts";
