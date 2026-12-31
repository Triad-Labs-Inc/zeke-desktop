import { Schema } from "effect";
import { DocEditor, docPath } from "./Docs.ts";
import { SentByAgent } from "./Messages.ts";
import { studioDocBlockNouns } from "./studioDocRuns.ts";
import { isWellFormedText } from "./wellFormedText.ts";
import { isWhiteboardItemId } from "./whiteboard.ts";

/**
 * The wire contracts of agents' changes to a doc of any kind, in a Space or in the person's
 * Personal: a prose doc, a whiteboard, a deck or a workbook. A person's agent sends its operations here, and the
 * doc's room applies them to the doc as it is and records what they changed,
 * so nothing of an agent goes live that nobody can undo. A run is one turn of
 * the agent: its calls are listed, and undone, as one.
 *
 * Everyone who has the doc sees its runs; whoever may edit it may undo one,
 * whoever's agent it was. Outside a Space only the doc's owner may change it with an agent:
 * anyone else it is shared with gets `DocNotFound` for that.
 */

/**
 * `GET` lists the runs ({@link DocAgentRunList}); `POST` {@link EditDocWithAgentRequest} changes a
 * prose doc, {@link EditBoardWithAgentRequest} a whiteboard, {@link EditDeckWithAgentRequest} a
 * deck and {@link EditWorkbookWithAgentRequest} a workbook.
 */
export const docAgentRunsPath = (workspaceId: string, docId: string) =>
  `${docPath(workspaceId, docId)}/agent-runs`;

/** `GET` reads one run with where its changes are ({@link DocAgentRunDetail}). */
export const docAgentRunPath = (workspaceId: string, docId: string, runId: string) =>
  `${docAgentRunsPath(workspaceId, docId)}/${encodeURIComponent(runId)}`;

/** `POST` with `{}` takes back what nobody edited since; answers the {@link DocAgentRunDetail}. */
export const docAgentRunUndoPath = (workspaceId: string, docId: string, runId: string) =>
  `${docAgentRunPath(workspaceId, docId, runId)}/undo`;

/**
 * `GET` says what became of a call of the person's own whose answer never came
 * ({@link DocAgentCallCheck}); somebody else's reads like one that never was.
 */
export const docAgentCallPath = (workspaceId: string, docId: string, callId: string) =>
  `${docAgentRunsPath(workspaceId, docId)}/calls/${encodeURIComponent(callId)}`;

/** Most operations in one call: `maxDocOps` in `@zeke/doc-format`. */
export const docAgentMaxOps = 200;

/** The body of a `POST` to {@link docAgentRunsPath}, in bytes. */
export const docAgentEditMaxBytes = 1024 * 1024;

const maxNamedBlocks = 2_000;
const maxSeenBlocks = 20_000;

const BlockId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));
const BlockIds = Schema.Array(BlockId).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(maxNamedBlocks),
);

/** An operation on a doc's blocks: `StudioDocOp` in `@zeke/doc-format` says what each does. */
export const DocAgentOp = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("replace_blocks"),
    blocks: BlockIds,
    markdown: Schema.String,
  }),
  Schema.Struct({
    op: Schema.Literal("insert_blocks"),
    after: Schema.NullOr(BlockId),
    markdown: Schema.String,
  }),
  Schema.Struct({ op: Schema.Literal("delete_blocks"), blocks: BlockIds }),
  Schema.Struct({ op: Schema.Literal("set_title"), title: Schema.String }),
]);

export type DocAgentOp = typeof DocAgentOp.Type;

/** Kept as text in Postgres, which takes no NUL. */
const RunKey = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(200),
  Schema.makeFilter(
    (key: string) => (isWellFormedText(key) && !/\p{Cc}/u.test(key)) || "text on one line",
  ),
);

const requestFields = {
  /** The same call sent again, because its answer never came, has the same id and is done once. */
  callId: Schema.String.check(Schema.isUUID()),
  /** Which of the person's runs the call is of, by a key of their app's own. */
  runKey: RunKey,
  /** The agent, by a name to show. */
  agent: SentByAgent,
  /**
   * The Space the person let the agent change the doc in, or `null` for their Personal. Who reads
   * a doc goes by its place, so once it is in another this is refused with `DocPlaceChanged`.
   */
  spaceId: Schema.NullOr(Schema.String.check(Schema.isUUID())),
};

/** The Yjs state vector of the doc an agent read, in base64: names who changed something since. */
const StateVector = Schema.String.check(Schema.isMaxLength(256 * 1024));

export const EditDocWithAgentRequest = Schema.Struct({
  ...requestFields,
  ops: Schema.Array(DocAgentOp).check(Schema.isMinLength(1), Schema.isMaxLength(docAgentMaxOps)),
  /** What the agent last read: an operation on something that is no longer so is refused. */
  seen: Schema.Struct({
    title: Schema.NullOr(Schema.String),
    /** The `mark` of each block, as `readStudioDocBlocks` in `@zeke/doc-format` gives it. */
    blocks: Schema.Array(
      Schema.Struct({
        id: BlockId,
        mark: Schema.String.check(Schema.isMaxLength(128)),
      }),
    ).check(Schema.isMaxLength(maxSeenBlocks)),
    stateVector: Schema.optionalKey(StateVector),
  }),
});

export type EditDocWithAgentRequest = typeof EditDocWithAgentRequest.Type;

const ItemId = Schema.String.check(
  Schema.makeFilter((id: string) => isWhiteboardItemId(id) || "a whiteboard item's id"),
);
const ItemMark = Schema.Struct({
  id: ItemId,
  mark: Schema.String.check(Schema.isMaxLength(128)),
});

/** An agent's operations on a whiteboard, its new title, or both. */
export const EditBoardWithAgentRequest = Schema.Struct({
  ...requestFields,
  /**
   * `studioBoardOpFields` says what each takes. The server refuses a wrong one in words an agent
   * can act on, so only their outline is checked here.
   */
  boardOps: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)).check(
    Schema.isMaxLength(docAgentMaxOps),
  ),
  title: Schema.optionalKey(Schema.String),
  /** What the agent last read: an operation on something that is no longer so is refused. */
  seen: Schema.Struct({
    title: Schema.NullOr(Schema.String),
    /** The `studioBoardItemMark` in `@zeke/doc-format` of each item. */
    items: Schema.Array(ItemMark).check(Schema.isMaxLength(maxSeenBlocks)),
    stateVector: Schema.optionalKey(StateVector),
  }),
}).check(
  Schema.makeFilter(
    ({ boardOps, title }) => boardOps.length > 0 || title !== undefined || "something to change",
  ),
);

export type EditBoardWithAgentRequest = typeof EditBoardWithAgentRequest.Type;

const PartId = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(300),
  Schema.makeFilter((id: string) => isWellFormedText(id) || "well-formed text"),
);
const PartMark = Schema.Struct({
  id: PartId,
  mark: Schema.String.check(Schema.isMaxLength(128)),
});

/** What the agent last read of a deck or a workbook: writing over what is no longer so is refused. */
const PartsSeen = Schema.Struct({
  title: Schema.NullOr(Schema.String),
  /** The `mark` of each slide, object, cell and so on, as `@zeke/doc-format`'s reader gives it. */
  parts: Schema.Array(PartMark).check(Schema.isMaxLength(maxSeenBlocks)),
  stateVector: Schema.optionalKey(StateVector),
});

/** Checked only in outline here, as a whiteboard's. */
const PlainOps = Schema.Array(Schema.Record(Schema.String, Schema.Unknown)).check(
  Schema.isMaxLength(docAgentMaxOps),
);

/** An agent's operations on a deck, its new title, or both. */
export const EditDeckWithAgentRequest = Schema.Struct({
  ...requestFields,
  /** `applyDeckOps` in `@zeke/doc-format` says what each takes. */
  slideOps: PlainOps,
  title: Schema.optionalKey(Schema.String),
  seen: PartsSeen,
}).check(
  Schema.makeFilter(
    ({ slideOps, title }) => slideOps.length > 0 || title !== undefined || "something to change",
  ),
);

export type EditDeckWithAgentRequest = typeof EditDeckWithAgentRequest.Type;

/** An agent's operations on a workbook, its new title, or both. */
export const EditWorkbookWithAgentRequest = Schema.Struct({
  ...requestFields,
  /** `StudioSheetPatchOp` in `studioSheetsTypes.ts`: none inserts or deletes rows or columns. */
  sheetOps: PlainOps,
  title: Schema.optionalKey(Schema.String),
  seen: PartsSeen,
}).check(
  Schema.makeFilter(
    ({ sheetOps, title }) => sheetOps.length > 0 || title !== undefined || "something to change",
  ),
);

export type EditWorkbookWithAgentRequest = typeof EditWorkbookWithAgentRequest.Type;

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** What a run changed all in all: a block written three times changed once. */
export const DocAgentRunSummary = Schema.Struct({
  added: Count,
  changed: Count,
  moved: Count,
  removed: Count,
  noun: Schema.Literals(studioDocBlockNouns),
  renamed: Schema.Boolean,
});

const ItemCounts = Schema.Struct({
  sticky: Schema.optionalKey(Count),
  text: Schema.optionalKey(Count),
  shape: Schema.optionalKey(Count),
  arrow: Schema.optionalKey(Count),
  pen: Schema.optionalKey(Count),
  picture: Schema.optionalKey(Count),
  frame: Schema.optionalKey(Count),
  card: Schema.optionalKey(Count),
  /** Of a kind this server does not know. */
  item: Schema.optionalKey(Count),
});

/** The same of a whiteboard: how many items of each kind (`SpaceBoardRunSummary`). */
export const BoardAgentRunSummary = Schema.Struct({
  kind: Schema.Literal("whiteboard"),
  added: ItemCounts,
  moved: ItemCounts,
  changed: ItemCounts,
  deleted: ItemCounts,
  renamed: Schema.Boolean,
});

/** The same of a deck: how many slides (`SpaceDeckRunSummary`). */
export const DeckAgentRunSummary = Schema.Struct({
  kind: Schema.Literal("slides"),
  added: Count,
  changed: Count,
  moved: Count,
  removed: Count,
  renamed: Schema.Boolean,
});

/** The same of a workbook (`SpaceWorkbookRunSummary`). */
export const WorkbookAgentRunSummary = Schema.Struct({
  kind: Schema.Literal("sheets"),
  cells: Count,
  added: Count,
  changed: Count,
  moved: Count,
  removed: Count,
  charts: Count,
  namedRanges: Count,
  renamed: Schema.Boolean,
});

/** What an Undo did: the words for it are in `docAgentRunWords.ts`. */
export const DocAgentRunUndone = Schema.Struct({
  restored: Count,
  removed: Count,
  edited: Count,
  tied: Count,
  onlyCopy: Count,
  stillThere: Count,
  /** Of a whiteboard's, a deck's or a workbook's `edited`, those with nothing to show for them. */
  gone: Schema.optionalKey(Count),
  /** Of a prose doc's blocks. */
  noun: Schema.optionalKey(Schema.Literals(studioDocBlockNouns)),
  title: Schema.NullOr(Schema.Literals(["restored", "kept"])),
  /** Who edited what stays, as far as the server can tell. */
  editors: Schema.Array(DocEditor),
  /** Whether something was edited or deleted by someone it cannot name. */
  isEditorUnknown: Schema.Boolean,
  /** `null` once their account is gone. */
  by: Schema.NullOr(DocEditor),
  at: Schema.DateTimeUtcFromString,
});

export type DocAgentRunUndone = typeof DocAgentRunUndone.Type;

const runFields = {
  id: Schema.String.check(Schema.isUUID()),
  /** The app's own key of the run, for the person whose it is; `null` for everyone else. */
  runKey: Schema.NullOr(Schema.String),
  agent: Schema.String,
  /** Whose agent it was; `null` once their account is gone. */
  person: Schema.NullOr(DocEditor),
  summary: Schema.Union([
    DocAgentRunSummary,
    BoardAgentRunSummary,
    DeckAgentRunSummary,
    WorkbookAgentRunSummary,
  ]),
  changedAt: Schema.DateTimeUtcFromString,
  undone: Schema.NullOr(DocAgentRunUndone),
};

export const DocAgentRun = Schema.TaggedStruct("DocAgentRun", runFields);

export type DocAgentRun = typeof DocAgentRun.Type;

/** `GET` {@link docAgentRunsPath}: the runs the server keeps, the latest first, without a word of the doc. */
export const DocAgentRunList = Schema.TaggedStruct("DocAgentRunList", {
  runs: Schema.Array(DocAgentRun),
});

export type DocAgentRunList = typeof DocAgentRunList.Type;

/**
 * `StudioDocMark` in `studioDocRuns.ts`, as the wire carries it. On a
 * whiteboard `blockId` is the id of an item the run left there; nothing is
 * said of what it was before, or of one the run deleted. In a deck `blockId`
 * is a slide's id and `elementId` an object's on it; in a workbook it is a
 * sheet's, with the `cell` or `chartId` on it.
 */
export const DocAgentRunMark = Schema.Struct({
  key: Schema.String,
  kind: Schema.Literals(["added", "changed", "moved", "removed"]),
  blockId: Schema.NullOr(Schema.String),
  elementId: Schema.optionalKey(Schema.String),
  cell: Schema.optionalKey(Schema.String),
  chartId: Schema.optionalKey(Schema.String),
  /**
   * What the block said before, as ProseMirror JSON; in a deck a
   * `SpaceDeckBefore`, in a workbook a `SpaceWorkbookBefore`. Always `null`
   * for someone who may not edit the doc: like its older versions, it can
   * hold words that were taken out before they could see them.
   */
  before: Schema.Unknown,
  /** The ProseMirror kind the block was; `null` for one the run added. */
  wasKind: Schema.NullOr(Schema.String),
  above: Schema.Array(Schema.String),
  below: Schema.Array(Schema.String),
});

export type DocAgentRunMark = typeof DocAgentRunMark.Type;

/** One run with its changes; of one that was undone, those that stay. */
export const DocAgentRunDetail = Schema.TaggedStruct("DocAgentRunDetail", {
  run: DocAgentRun,
  marks: Schema.Array(DocAgentRunMark),
});

export type DocAgentRunDetail = typeof DocAgentRunDetail.Type;

/** The agent's operations are in the doc. */
export const DocAgentEdited = Schema.TaggedStruct("DocAgentEdited", {
  /** `null` when the doc read like this already, or it was done so long ago that its run is gone. */
  runId: Schema.NullOr(Schema.String),
  /** The doc's title now. */
  title: Schema.String,
  /** The blocks it wrote or moved, to go on with (`StudioDocWrittenBlock` in `@zeke/doc-format`). */
  written: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      wasId: Schema.optionalKey(Schema.String),
      mark: Schema.String,
      start: Schema.String,
    }),
  ),
  /** What the Markdown held that a doc shows only the words of. */
  leftOut: Schema.Struct({ pictures: Count, links: Schema.Boolean, tables: Schema.Boolean }),
  /** How many comments went with the words they were on. */
  lostComments: Count,
});

export type DocAgentEdited = typeof DocAgentEdited.Type;

/** The agent's operations are on the whiteboard. */
export const BoardAgentEdited = Schema.TaggedStruct("BoardAgentEdited", {
  /** `null` as in {@link DocAgentEdited}. */
  runId: Schema.NullOr(Schema.String),
  /** The board's title now. */
  title: Schema.String,
  /** The id each item an operation named got on the board. */
  ids: Schema.Record(Schema.String, Schema.String),
  /**
   * The items it made, and those it changed that the agent had read, as they were then: it may go
   * on with these without reading them again.
   */
  written: Schema.Array(ItemMark),
});

export type BoardAgentEdited = typeof BoardAgentEdited.Type;

const partsEdited = {
  /** `null` as in {@link DocAgentEdited}. */
  runId: Schema.NullOr(Schema.String),
  title: Schema.String,
  /** The id each thing an operation made up an id for got. */
  ids: Schema.Record(Schema.String, Schema.String),
  /** What it made, and what it changed that the agent had read, as they were then. */
  written: Schema.Array(PartMark),
};

/** The agent's operations are in the deck. */
export const DeckAgentEdited = Schema.TaggedStruct("DeckAgentEdited", partsEdited);

export type DeckAgentEdited = typeof DeckAgentEdited.Type;

/** The agent's operations are in the workbook. */
export const WorkbookAgentEdited = Schema.TaggedStruct("WorkbookAgentEdited", partsEdited);

export type WorkbookAgentEdited = typeof WorkbookAgentEdited.Type;

/** Nothing was changed, and why, for the agent to think again. */
export const DocAgentEditRefused = Schema.TaggedStruct("DocAgentEditRefused", {
  problems: Schema.Array(
    Schema.Struct({
      /** Which operation, from 0; `null` for the call or the doc as a whole. */
      index: Schema.NullOr(Schema.Int),
      op: Schema.NullOr(Schema.String),
      code: Schema.Literals(["invalid_payload", "limit_exceeded", "not_found", "version_conflict"]),
      message: Schema.String,
      /** The items or parts it is about that the agent had read, and are not so any more. */
      changedIds: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  ),
  /**
   * The blocks the problems are about as they are now (`StudioDocBlock` in `@zeke/doc-format`).
   * Of any other kind none.
   */
  blocks: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      markdown: Schema.String,
      mark: Schema.NullOr(Schema.String),
      fullLength: Schema.optionalKey(Schema.Int),
      isPart: Schema.Boolean,
      parts: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          kind: Schema.Literals(["picture", "link preview", "table", "other"]),
          text: Schema.String,
        }),
      ),
      comments: Count,
    }),
  ),
  /** Who changed those blocks or items since the agent read them; empty when it is not known. */
  changedBy: Schema.Array(DocEditor),
});

export type DocAgentEditRefused = typeof DocAgentEditRefused.Type;

/** The answer to an {@link EditDocWithAgentRequest}. */
export const DocAgentEditAnswer = Schema.Union([DocAgentEdited, DocAgentEditRefused]);

export type DocAgentEditAnswer = typeof DocAgentEditAnswer.Type;

/** The answer to an {@link EditBoardWithAgentRequest}. */
export const BoardAgentEditAnswer = Schema.Union([BoardAgentEdited, DocAgentEditRefused]);

export type BoardAgentEditAnswer = typeof BoardAgentEditAnswer.Type;

/** The answer to an {@link EditDeckWithAgentRequest}. */
export const DeckAgentEditAnswer = Schema.Union([DeckAgentEdited, DocAgentEditRefused]);

export type DeckAgentEditAnswer = typeof DeckAgentEditAnswer.Type;

/** The answer to an {@link EditWorkbookWithAgentRequest}. */
export const WorkbookAgentEditAnswer = Schema.Union([WorkbookAgentEdited, DocAgentEditRefused]);

export type WorkbookAgentEditAnswer = typeof WorkbookAgentEditAnswer.Type;

/** What became of a call, for the {@link docAgentCallPath} it is asked at. */
export const DocAgentCallCheck = Schema.TaggedStruct("DocAgentCallCheck", {
  /**
   * `applied`: it was done, also if it was undone since. `never`: it was not, and nothing of it
   * is on its way. `unknown`: neither can be said now.
   */
  state: Schema.Literals(["applied", "never", "unknown"]),
});

export type DocAgentCallCheck = typeof DocAgentCallCheck.Type;

/** The run is not on this doc, or no longer kept: one answer for every case. */
export class DocAgentRunNotFound extends Schema.TaggedError<
  DocAgentRunNotFound,
  { readonly brand: unique symbol }
>()("DocAgentRunNotFound", { message: Schema.String }) {}

/** The doc or the run has no room for this change, and nothing was changed. */
export class DocAgentChangeTooLarge extends Schema.TaggedError<
  DocAgentChangeTooLarge,
  { readonly brand: unique symbol }
>()("DocAgentChangeTooLarge", { message: Schema.String }) {}
