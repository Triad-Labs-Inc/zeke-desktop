import { applySpaceBoardOps, isEmptySpaceBoardChange } from "@zeke/doc-format/studioBoardAgents";
import { applyStudioDocOps } from "@zeke/doc-format/studioDocAgents";
import type {
  BoardAgentEdited,
  DocAgentEdited,
  DocAgentEditRefused,
  DocAgentOp,
  EditDocWithAgentRequest,
  StudioScope,
  ZekeToolResponse,
} from "@zeke/shared";
import { docEditorNames } from "@zeke/shared/docAgentRunWords";
import { newestDocFormatVersionOf } from "@zeke/shared/docRules";
import type { StudioSpaceEditKind } from "@zeke/shared/studioSpaceEdits";
import { Effect } from "effect";
import type {
  SpaceBoardEditWork,
  SpaceDocEditWork,
  SpaceEditWork,
} from "./store/studioSpaceEditOps.ts";
import { cleanAgentText } from "./studioAgentText.ts";
import type { SpaceDocView, SpaceDocWritten } from "./studioSpaceDocViews.ts";
import type { SpaceWriteFailed, StudioSpaceWriting } from "./StudioSpaceWriting.ts";
import { cleanThreadLabel } from "./studioThreadReading.ts";

/**
 * What is its own about changing a doc and a whiteboard in a Space: what an agent has to have
 * read, how the change is sent, and what the server's answer means. Who may change one, and
 * whether the person is asked, is the same for both (`studioSpaceEditing.ts`).
 */

type Failure = Extract<ZekeToolResponse, { readonly ok: false }>;

export const refuse = (error: Failure["error"], message: string): Failure => ({
  ok: false,
  error,
  message: `Nothing was changed. ${message}`,
});

export const readToolOf = {
  doc: "zeke_read_space_doc",
  whiteboard: "zeke_read_space_whiteboard",
} as const satisfies Record<StudioSpaceEditKind, string>;

/** Who changed something first, `"you"` for the person, and empty when nobody can say. */
export type Names = ReadonlyArray<string>;

export const whoFirst = (names: Names): string =>
  names[0] === "you"
    ? "The person changed it first."
    : `${names.length === 0 ? "Someone" : docEditorNames(names)} changed it first.`;

/** Why nothing was changed; `changedBy` is `null` when it is not that someone changed it first. */
export interface WorkRefused {
  readonly changedBy: Names | null;
  readonly agent: Failure;
}

export interface WorkDone {
  /** What it is called now. */
  readonly title: string;
  /** It was like this already, so there is nothing to see, or to undo. */
  readonly isSame: boolean;
  /** What the agent is told of it, beside its id and title. */
  readonly told: Readonly<Record<string, unknown>>;
  /** What the agent wrote itself, it has seen. */
  readonly learnt: SpaceDocWritten;
}

export type WorkAnswer =
  ({ readonly kind: "edited" } & WorkDone) | ({ readonly kind: "refused" } & WorkRefused);

type CallOf = Pick<EditDocWithAgentRequest, "callId" | "runKey" | "agent" | "spaceId">;

/** What a request has room for beside the operations, in bytes. */
const maxSeenBytes = 480 * 1024;
const maxSeenMarks = 20_000;
const maxStateVectorLength = 256 * 1024;
/** How many blocks or items an answer names. */
const maxNamed = 200;
const maxReadAgain = 20;
const maxProblems = 5;

/** What the room compares: the marks of what is `named` first, then the latest read, while there is room. */
const seenMarks = (view: SpaceDocView, named: ReadonlyArray<string>) => {
  const ids = new Set([...named, ...[...view.marks.keys()].toReversed()]);
  const marks: Array<{ readonly id: string; readonly mark: string }> = [];
  let left = maxSeenBytes;
  for (const id of ids) {
    const mark = view.marks.get(id);
    if (mark === undefined) continue;
    // Both are plain letters and digits; the rest is what JSON writes around them.
    left -= id.length + mark.length + 20;
    if (left < 0 || marks.length >= maxSeenMarks) break;
    marks.push({ id, mark });
  }
  return marks;
};

const vectorOf = ({ stateVector }: SpaceDocView) =>
  stateVector.length > maxStateVectorLength ? {} : { stateVector };

const byId = (marks: ReadonlyArray<{ readonly id: string; readonly mark: string }>) =>
  new Map(marks.map(({ id, mark }) => [id, mark]));

const namedIn = (op: DocAgentOp): ReadonlyArray<string> =>
  "blocks" in op ? op.blocks : op.op === "insert_blocks" && op.after !== null ? [op.after] : [];

export const docWorkOf = (view: SpaceDocView, ops: SpaceDocEditWork["ops"]): SpaceDocEditWork => ({
  ops,
  seen: {
    title: view.title,
    blocks: seenMarks(view, ops.flatMap(namedIn)),
    ...vectorOf(view),
  },
});

export const boardWorkOf = (
  view: SpaceDocView,
  { boardOps, title }: Omit<SpaceBoardEditWork, "seen">,
): SpaceBoardEditWork => ({
  boardOps,
  ...(title === undefined ? {} : { title }),
  seen: {
    title: view.title,
    // An operation names items under several keys, and what else it says in words is no item's id.
    items: seenMarks(
      view,
      boardOps
        .flatMap((op) => Object.values(op).flat())
        .filter((value) => typeof value === "string"),
    ),
    ...vectorOf(view),
  },
});

/** The person is named only when nobody else is. */
const namesOf = (changedBy: DocAgentEditRefused["changedBy"], viewerId: string): Names => {
  const others = changedBy.filter(({ userId }) => userId !== viewerId);
  return others.length > 0
    ? others.map(({ name }) => cleanThreadLabel(name, "Someone"))
    : changedBy.length > 0
      ? ["you"]
      : [];
};

type Refused = Pick<DocAgentEditRefused, "problems" | "blocks" | "changedBy">;

/** Whether what the agent had read of the doc is no longer so. */
const isDocChangedFirst = (
  { problems, blocks }: Refused,
  { ops, seen }: SpaceDocEditWork,
): boolean => {
  const marks = byId(seen.blocks);
  const isChanged = blocks.some(({ id, mark }) => {
    const before = marks.get(id);
    return before !== undefined && before !== mark;
  });
  return problems.some(({ index, code }) => {
    const op = index === null ? undefined : ops[index];
    if (op === undefined) return false;
    if (code === "not_found") {
      const ids = namedIn(op);
      return ids.length > 0 && ids.every((id) => marks.has(id));
    }
    return code === "version_conflict" && (op.op === "set_title" || isChanged);
  });
};

/** The same of a whiteboard, whose title is no operation. */
const isBoardChangedFirst = ({ problems }: Refused): boolean =>
  problems.some(
    ({ index, code, changedIds = [] }) =>
      code === "version_conflict" && (index === null || changedIds.length > 0),
  );

const whyRefused = (
  { problems }: Refused,
  changedBy: Names | null,
  { opsKey, readAgain }: { readonly opsKey: "ops" | "boardOps"; readonly readAgain: string },
): WorkRefused => ({
  changedBy,
  agent: refuse(
    problems[0]?.code === "version_conflict"
      ? "invalid_payload"
      : (problems[0]?.code ?? "invalid_payload"),
    [
      ...(changedBy === null ? [] : [whoFirst(changedBy)]),
      ...problems.slice(0, maxProblems).map(({ index, op, message }) => {
        const where = index === null ? "" : `${opsKey}[${index}]${op === null ? "" : ` (${op})`}: `;
        // What the server shows with it is left out here: reading it is what counts.
        return cleanAgentText(`${where}${message.replace(/ It is shown here.*$/su, "")}`);
      }),
      ...(problems.length > maxProblems ? [`${problems.length - maxProblems} more.`] : []),
      ...(changedBy === null && problems.every(({ code }) => code !== "version_conflict")
        ? []
        : [
            readAgain,
            "If your change still makes sense then, send it anew, and keep what others did.",
          ]),
    ].join(" "),
  ),
});

const docRefused = (refused: Refused, work: SpaceDocEditWork, viewerId: string): WorkRefused => {
  const again = refused.blocks.map(({ id }) => cleanAgentText(id));
  return whyRefused(
    refused,
    isDocChangedFirst(refused, work) ? namesOf(refused.changedBy, viewerId) : null,
    {
      opsKey: "ops",
      readAgain:
        again.length === 0
          ? "Read the doc again with zeke_read_space_doc."
          : `Read again with zeke_read_space_doc and \`blocks\`: ${again.slice(0, maxReadAgain).join(", ")}${again.length > maxReadAgain ? ", and all pages of the doc" : ""}.`,
    },
  );
};

const boardRefused = (refused: Refused, viewerId: string): WorkRefused =>
  whyRefused(refused, isBoardChangedFirst(refused) ? namesOf(refused.changedBy, viewerId) : null, {
    opsKey: "boardOps",
    readAgain: "Read what you change with zeke_read_space_whiteboard and `itemIds`.",
  });

export const sameAsBefore = {
  doc: "The doc read like this already, so nothing was changed.",
  whiteboard: "The whiteboard looked like this already, so nothing was changed.",
} as const satisfies Record<StudioSpaceEditKind, string>;

const withNotes = (notes: ReadonlyArray<string>) => (notes.length === 0 ? {} : { notes });

const docDone = (
  { runId, title, written, leftOut, lostComments }: DocAgentEdited,
  { ops }: SpaceDocEditWork,
): WorkDone => ({
  title,
  isSame: runId === null,
  told: {
    changed: written.slice(0, maxNamed).map(({ id, wasId, start }) => ({
      id: cleanAgentText(id),
      ...(wasId === undefined ? {} : { wasId: cleanAgentText(wasId) }),
      start: cleanAgentText(start),
    })),
    ...withNotes([
      ...(runId === null ? [sameAsBefore.doc] : []),
      ...(leftOut.pictures > 0
        ? [
            "Pictures in the markdown were left out, but for their words: agents can't add pictures.",
          ]
        : []),
      ...(leftOut.links
        ? [
            "Links that are not to a web page or an email address were left out, but for their words.",
          ]
        : []),
      ...(leftOut.tables ? ["A table too large for a doc went in as plain text."] : []),
      ...(lostComments === 0 ? [] : [`${lostComments} comments went with the words they were on.`]),
      ...(written.length > maxNamed
        ? [`${written.length} blocks changed; these are the first ${maxNamed}.`]
        : []),
    ]),
  },
  learnt: {
    title: ops.some(({ op }) => op === "set_title") ? title : null,
    written,
    goneIds: ops.flatMap((op) => ("blocks" in op ? op.blocks : [])),
  },
});

const boardDone = (
  { runId, title, ids, written }: BoardAgentEdited,
  { boardOps, title: asked }: SpaceBoardEditWork,
): WorkDone => ({
  title,
  isSame: runId === null,
  told: {
    changed: written.slice(0, maxNamed).map(({ id }) => cleanAgentText(id)),
    // The names are the agent's own.
    ...(Object.keys(ids).length === 0 ? {} : { ids }),
    ...withNotes([
      ...(runId === null ? [sameAsBefore.whiteboard] : []),
      ...(written.length > maxNamed
        ? [`${written.length} items changed; these are the first ${maxNamed}.`]
        : []),
    ]),
  },
  learnt: {
    title: asked === undefined ? null : title,
    written,
    goneIds: boardOps
      .filter(({ op }) => op === "delete")
      .flatMap(({ items }): ReadonlyArray<unknown> => (Array.isArray(items) ? items : []))
      .filter((id) => typeof id === "string"),
  },
});

/** Hands `work` to the server, which does a call once however often it is sent. */
export const sendWork = (
  writing: StudioSpaceWriting["Service"],
  scope: StudioScope,
  docId: string,
  call: CallOf,
  work: SpaceEditWork,
): Effect.Effect<WorkAnswer, SpaceWriteFailed> =>
  "boardOps" in work
    ? writing
        .editBoard(scope, docId, { ...call, ...work })
        .pipe(
          Effect.map((answer) =>
            "problems" in answer
              ? { kind: "refused", ...boardRefused(answer, scope.accountId) }
              : { kind: "edited", ...boardDone(answer, work) },
          ),
        )
    : writing
        .edit(scope, docId, { ...call, ...work })
        .pipe(
          Effect.map((answer) =>
            "problems" in answer
              ? { kind: "refused", ...docRefused(answer, work, scope.accountId) }
              : { kind: "edited", ...docDone(answer, work) },
          ),
        );

/**
 * What the server would say of `work` on `doc` as it is: a refusal, `"same"` when it changes
 * nothing, or `null` for a change to make. Throws on one this version can't read.
 */
export const tryWork = (
  doc: { readonly title: string; readonly update: Uint8Array },
  work: SpaceEditWork,
  viewerId: string,
): WorkRefused | "same" | null => {
  if ("boardOps" in work) {
    const answer = applySpaceBoardOps(doc, work, {
      title: work.seen.title,
      items: byId(work.seen.items),
    });
    if (!answer.ok) {
      return boardRefused({ problems: answer.problems, blocks: [], changedBy: [] }, viewerId);
    }
    return isEmptySpaceBoardChange(answer.changes) ? "same" : null;
  }
  const answer = applyStudioDocOps(
    doc,
    work.ops,
    { title: work.seen.title, blocks: byId(work.seen.blocks) },
    { isInSpace: true },
  );
  if (!answer.ok) {
    return docRefused(
      { problems: answer.problems, blocks: answer.blocks, changedBy: [] },
      work,
      viewerId,
    );
  }
  const { blocks, title } = answer.changes;
  return blocks.length === 0 && title === null ? "same" : null;
};

/** Whether this version of Zeke knows the format of a doc or whiteboard. */
export const isKnownFormat = (kind: StudioSpaceEditKind, formatVersion: number): boolean =>
  formatVersion <= newestDocFormatVersionOf(kind);
