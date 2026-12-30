/** What agents read of, and change in, a prose doc: for the desktop's main process, and the server for a Space's. */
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
export {
  shownStudioDocChanges,
  type StudioDocKeptChange,
  studioDocMarkOf,
  type StudioDocRunTakenBack,
  takeBackStudioDocRun,
} from "./studioDocRunNet.ts";
export { docUpdateClientIds, readDocBlockEditors, readDocStateVector } from "./studioDocEditors.ts";
