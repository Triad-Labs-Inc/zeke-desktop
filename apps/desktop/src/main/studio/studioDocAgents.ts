import {
  applyStudioDocOps,
  readStudioDocBlocks,
  type StudioDocBlock,
  type StudioDocChanges,
  type StudioDocOpsAnswer,
  type StudioDocState,
  type StudioDocWrittenBlock,
  writtenDocBlocks,
} from "@zeke/doc-format/studioDocAgents";
import type {
  StudioDocumentOpFailureWire,
  StudioDocumentPatchResult,
  StudioDocumentReadRequest,
} from "@zeke/shared";
import { docStartFormatVersion } from "@zeke/shared/docRules";
import { extractStudioDocBodyFromEnvelope } from "@zeke/shared/studioDocs";
import type { StudioDocumentEnvelope } from "@zeke/shared/studioDocumentContracts";
import { makeAgentViews, type StudioDocumentAgent } from "./studioAgentViews.ts";
import type { StudioDocNow } from "./studioDocChanges.ts";
import { emptyPrivateDocUpdate } from "./studioDocYjs.ts";
import { failDocOp } from "./studioDocumentValidation.ts";

/**
 * What an agent gets of a private prose doc, and what it may change there. It
 * reads and writes Markdown by block and never gets or sends the doc's file.
 * As on a whiteboard (`studioBoardAgents.ts`), no revision turns a change
 * away, only a block or title that is not as this chat last saw it.
 */

const guideHint =
  'Call studio_document_guide({ kind: "doc" }) for the operations and working examples.';

/** What a chat last saw of a doc: its title, `null` while it has not, and each block's mark. */
interface View {
  title: string | null;
  readonly blocks: Map<string, string>;
}

/** What a call made of a doc, for the agent to hear once it is saved. */
export interface StudioDocAgentWork {
  readonly written: ReadonlyArray<StudioDocWrittenBlock>;
  /** What went otherwise than it may think. */
  readonly notes: ReadonlyArray<string>;
}

export type StudioDocAgentEdit =
  | {
      readonly ok: true;
      readonly update: Uint8Array;
      readonly title: string;
      readonly changes: StudioDocChanges;
      readonly work: StudioDocAgentWork;
    }
  /** The same call was saved before: `update` is the doc as it is. */
  | { readonly ok: true; readonly update: Uint8Array; readonly answer: StudioDocumentPatchResult }
  | StudioDocumentOpFailureWire;

/** A call that was saved, in case it is sent again because its answer never arrived. */
interface SavedCall {
  readonly answer: StudioDocumentPatchResult;
  /** The blocks it made. Once all are gone, sending it again is meant. */
  readonly madeIds: ReadonlyArray<string>;
}

/** How many saved calls are remembered, and how many blocks one answer names. */
const maxSavedCalls = 100;
const maxNamedBlocks = 200;

const notRead = failDocOp(
  "invalid_payload",
  "This doc does not read here. A newer version of Zeke may have saved it.",
);
const repeated =
  "This same call was saved before, so nothing was done again. To do it once more, change something in it.";

/** What `call` answers, or a refusal for a doc whose content the schema cannot read. */
const reading = <Answer>(call: () => Answer): Answer | typeof notRead => {
  try {
    return call();
  } catch {
    return notRead;
  }
};

/** `document` with `body` for the agent in place of its state, and without its file's parts. */
const asText = (
  document: StudioDocumentEnvelope,
  body: Readonly<Record<string, unknown>>,
): StudioDocumentEnvelope => ({ ...document, assets: [], body });

/** A block for the agent, without what goes without saying. */
const shownBlock = ({
  id,
  markdown,
  isPart,
  parts,
  comments,
  mark,
  fullLength,
}: StudioDocBlock) => ({
  id,
  markdown,
  ...(isPart ? { onlyMoveOrDelete: true } : {}),
  ...(parts.length === 0 ? {} : { standsFor: parts }),
  ...(comments === 0 ? {} : { comments }),
  ...(mark === null
    ? { note: `Not all of it, which is ${fullLength} characters: read it by its id.` }
    : {}),
});

const notesOf = ({
  leftOut,
  lostCommentIds,
}: Extract<StudioDocOpsAnswer, { ok: true }>): ReadonlyArray<string> => [
  ...(leftOut.pictures
    ? ["Pictures in the markdown were left out, but for their words: agents can't add pictures."]
    : []),
  ...(leftOut.links
    ? ["Links that are not to a web page or an email address were left out, but for their words."]
    : []),
  ...(leftOut.tables ? ["A table too large for a doc went in as plain text."] : []),
  ...(lostCommentIds.length === 0
    ? []
    : [`${lostCommentIds.length} comments went with the words they were on.`]),
];

const plainWords = (text: string): string => text.replace(/\s+/g, " ").trim().toLowerCase();

/** `markdown` without a first heading that says the title, which a doc shows above its text. */
const withoutTitle = (markdown: string, title: string): string => {
  const [first = "", ...rest] = markdown.trimStart().split("\n");
  return first.startsWith("# ") && plainWords(first.slice(2)) === plainWords(title)
    ? rest.join("\n")
    : markdown;
};

const refusalOf = (
  problems: Extract<StudioDocOpsAnswer, { ok: false }>["problems"],
  blocks: ReadonlyArray<StudioDocBlock>,
): StudioDocumentOpFailureWire => {
  const issues = problems.map(({ index, op, code, message }) => ({
    path: index === null ? "ops" : `ops[${index}]${op === null ? "" : ` (${op})`}`,
    code,
    message,
  }));
  const [first] = issues;
  const code = first?.code ?? "invalid_payload";
  const others = issues.length - 1;
  const message = [
    "Nothing was changed.",
    ...(first === undefined ? [] : [`${first.path}: ${first.message}`]),
    ...(others > 0 ? [`${others} more in validationIssues.`] : []),
    ...(code === "invalid_payload" ? [guideHint] : []),
  ].join(" ");
  return {
    ...failDocOp(code, message, undefined, others > 0 ? issues : undefined),
    ...(blocks.length === 0 ? {} : { blocks: blocks.map(shownBlock) }),
  };
};

export const makeStudioDocAgents = () => {
  const views = makeAgentViews<View>();
  const savedCalls = new Map<string, SavedCall>();

  const see = (
    agent: StudioDocumentAgent,
    fileId: string,
    title: string | null,
    blocks: ReadonlyArray<{ readonly id: string; readonly mark: string | null }>,
  ) => {
    const view = views.get(agent, fileId) ?? { title: null, blocks: new Map() };
    if (title !== null) view.title = title;
    for (const { id, mark } of blocks) if (mark !== null) view.blocks.set(id, mark);
    views.remember(agent, fileId, view);
  };

  return {
    /** The doc in blocks; what it shows counts as seen. An older version is only looked at. */
    read: (
      agent: StudioDocumentAgent,
      fileId: string,
      document: StudioDocumentEnvelope,
      { page, itemIds }: Pick<StudioDocumentReadRequest, "page" | "itemIds">,
      isLatest: boolean,
    ): { readonly ok: true; readonly document: StudioDocumentEnvelope } | typeof notRead => {
      const body = extractStudioDocBodyFromEnvelope(document);
      if (body === null) return notRead;
      return reading(() => {
        const update = new Uint8Array(Buffer.from(body.snapshot, "base64"));
        const { blocks, missingIds, ...pageOf } = readStudioDocBlocks(
          { title: document.title, update },
          {
            ...(page === undefined ? {} : { page }),
            ...(itemIds === undefined ? {} : { ids: itemIds }),
          },
        );
        if (isLatest) see(agent, fileId, document.title, blocks);
        return {
          ok: true as const,
          document: asText(document, {
            page: pageOf.page,
            pages: pageOf.pages,
            blocks: blocks.map(shownBlock),
            ...(missingIds.length === 0 ? {} : { notInTheDoc: missingIds }),
          }),
        };
      });
    },

    /** The doc a create makes of `initialBody`, `{ markdown }`. */
    create: (
      document: StudioDocumentEnvelope,
    ):
      | {
          readonly ok: true;
          readonly document: StudioDocumentEnvelope;
          readonly work: StudioDocAgentWork;
        }
      | StudioDocumentOpFailureWire => {
      const { markdown = "", ...others } = document.body ?? {};
      if (typeof markdown !== "string" || Object.keys(others).length > 0) {
        return failDocOp(
          "invalid_payload",
          `A doc's initialBody is { markdown: "..." } and nothing else. ${guideHint}`,
        );
      }
      const { title } = document;
      const made = (update: Uint8Array, work: StudioDocAgentWork) => ({
        ok: true as const,
        document: {
          ...document,
          body: {
            snapshot: Buffer.from(update).toString("base64"),
            formatVersion: docStartFormatVersion,
          },
        },
        work,
      });
      return reading(() => {
        const blank: StudioDocState = { title, update: emptyPrivateDocUpdate() };
        const { blocks } = readStudioDocBlocks(blank);
        const marks = blocks.flatMap(({ id, mark }) => (mark === null ? [] : [{ id, mark }]));
        const text = withoutTitle(markdown, title);
        if (text.trim() === "") {
          return made(blank.update, {
            written: marks.map((block) => ({ ...block, start: "" })),
            notes: [],
          });
        }
        const answer = applyStudioDocOps(
          blank,
          [{ op: "replace_blocks", blocks: marks.map(({ id }) => id), markdown: text }],
          { title, blocks: new Map(marks.map(({ id, mark }) => [id, mark])) },
        );
        if (answer.ok) {
          const written = writtenDocBlocks(answer.changes);
          return made(answer.doc.update, { written, notes: notesOf(answer) });
        }
        const [problem] = answer.problems;
        return failDocOp(
          problem?.code ?? "invalid_payload",
          `No doc was made. initialBody.markdown: ${problem?.message ?? "it does not read."}`,
        );
      });
    },

    /**
     * `now` with an agent's operations applied: all of them, or none and why.
     * The same call sent again changes nothing while what it made is there.
     */
    edit: (
      agent: StudioDocumentAgent,
      fileId: string,
      callKey: string | null,
      { document, update }: StudioDocNow,
      ops: unknown,
    ): StudioDocAgentEdit =>
      reading((): StudioDocAgentEdit => {
        const doc: StudioDocState = { title: document.title, update };
        const before = callKey === null ? undefined : savedCalls.get(callKey);
        if (before !== undefined) {
          const { answer, madeIds: ids } = before;
          const isThere =
            ids.length === 0 || readStudioDocBlocks(doc, { ids }).missingIds.length < ids.length;
          if (isThere) {
            const { document: told } = answer;
            const body = { ...told.body, notes: [repeated] };
            return { ok: true, update, answer: { ...answer, document: { ...told, body } } };
          }
        }
        const seen = views.get(agent, fileId) ?? { title: null, blocks: new Map<string, string>() };
        const answer = applyStudioDocOps(doc, ops, seen);
        if (answer.ok) {
          const { changes } = answer;
          const work = { written: writtenDocBlocks(changes), notes: notesOf(answer) };
          return { ok: true, update: answer.change, title: answer.doc.title, changes, work };
        }
        // The refusal says how these are now, so sending the operation again is a choice made knowing it.
        const isTitleShown = answer.problems.some(
          ({ op, code }) => op === "set_title" && code === "version_conflict",
        );
        see(agent, fileId, isTitleShown ? document.title : null, answer.blocks);
        return refusalOf(answer.problems, answer.blocks);
      }),

    /** What an agent is told of its own change, once it is saved: the blocks it wrote, by their ids now. */
    saved: (
      agent: StudioDocumentAgent,
      fileId: string,
      document: StudioDocumentEnvelope,
      { written, notes }: StudioDocAgentWork,
    ): StudioDocumentEnvelope => {
      see(agent, fileId, document.title, written);
      const all = [
        ...notes,
        ...(written.length > maxNamedBlocks
          ? [`${written.length} blocks changed; these are the first ${maxNamedBlocks}.`]
          : []),
      ];
      return asText(document, {
        changed: written.slice(0, maxNamedBlocks).map(({ mark: _mark, ...block }) => block),
        ...(all.length === 0 ? {} : { notes: all }),
      });
    },

    /** Remembers what a saved patch answered, unless doing it twice is the same as once. */
    remember: (
      callKey: string,
      answer: StudioDocumentPatchResult,
      { blocks }: StudioDocChanges,
    ): void => {
      const madeIds = blocks.flatMap((change) =>
        change.kind === "added" || (change.kind !== "removed" && change.id !== change.wasId)
          ? [change.id]
          : [],
      );
      if (madeIds.length === 0 && !blocks.some(({ kind }) => kind === "removed")) return;
      savedCalls.delete(callKey);
      savedCalls.set(callKey, { answer, madeIds });
      const [oldest] = savedCalls.keys();
      if (savedCalls.size > maxSavedCalls && oldest !== undefined) savedCalls.delete(oldest);
    },
  };
};
