import {
  applyStudioDocOps,
  readDocBlockMarks,
  readStudioDocBlocks,
  type StudioDocBlock,
  type StudioDocChanges,
  type StudioDocOpsAnswer,
  type StudioDocState,
  type StudioDocWrittenBlock,
  unseenStudioDocBlocks,
  writtenDocBlocks,
} from "@zeke/doc-format/studioDocAgents";
import type { StudioDocumentOpFailureWire, StudioDocumentReadRequest } from "@zeke/shared";
import { docStartFormatVersion } from "@zeke/shared/docRules";
import { extractStudioDocBodyFromEnvelope } from "@zeke/shared/studioDocs";
import {
  type StudioDocumentEnvelope,
  studioDocumentToolNames,
  studioMaxDocBlockLength,
  studioMaxDocMarkdownLength,
} from "@zeke/shared/studioDocumentContracts";
import { type AgentViewOf, makeAgentViews, type StudioDocumentAgent } from "./studioAgentViews.ts";
import type { StudioDocNow } from "./studioDocChanges.ts";
import { emptyPrivateDocUpdate } from "./studioDocYjs.ts";
import { failDocOp } from "./studioDocumentValidation.ts";

/**
 * What an agent gets of a private prose doc, and what it may change there. It
 * reads and writes Markdown by block and never gets or sends the doc's file.
 * No revision turns a change away, only a block or title that is not as this
 * chat last saw it. It saw what a read answered and what it wrote itself. A
 * refusal shows what a block is now without counting as such: harnesses send
 * several calls at once, and the next may have been decided before it. For the
 * same reason a call goes by what the chat had seen when it arrived.
 */

const guideHint =
  'Call studio_document_guide({ kind: "doc" }) for the operations and working examples.';

/** What a chat last saw of a doc: its title, `null` while it has not, and each block's mark. */
interface View {
  readonly title: string | null;
  readonly blocks: ReadonlyMap<string, string>;
}
const nothing: View = { title: null, blocks: new Map() };

/** What each chat had seen of each doc at one moment. */
export type StudioDocsSeen = AgentViewOf<View>;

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
  /** The same call was saved before: `update` is the doc as it is, and `again` what to tell of it. */
  | { readonly ok: true; readonly update: Uint8Array; readonly again: StudioDocAgentWork }
  | StudioDocumentOpFailureWire;

/** A call that was saved, in case it is sent again because its answer never arrived. */
interface SavedCall {
  readonly work: StudioDocAgentWork;
  /** The title it gave, if any. */
  readonly title: string | null;
  /** The blocks it made. Once all are gone, sending it again is meant. */
  readonly madeIds: ReadonlyArray<string>;
  readonly hasRemoved: boolean;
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
const changedSince =
  "Not all it wrote is as it left it: read the doc before you go on. `changed` names what is still there.";
const repeatRefused =
  "This same call was saved before, but the doc is no longer as it left it, so it was judged anew.";
const alreadySo = "The doc read like this already, so nothing was changed.";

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
    ? {
        note:
          fullLength !== undefined && fullLength > studioMaxDocBlockLength
            ? `Not all of it: with ${fullLength} characters it is too large to read in full, so it can't be changed here. New text can go before or after it.`
            : `Not all of it, which is ${fullLength} characters: read it by its id.`,
      }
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
  isRepeat: boolean,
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
    ...(isRepeat ? [repeatRefused] : []),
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
    const view = views.get(agent, fileId) ?? nothing;
    const marks = new Map(view.blocks);
    for (const { id, mark } of blocks) if (mark !== null) marks.set(id, mark);
    views.remember(agent, fileId, { title: title ?? view.title, blocks: marks });
  };

  return {
    seenNow: (): StudioDocsSeen => views.now(),

    /** The doc in blocks; what it shows counts as seen if `counts`, as of an older version it does not. */
    read: (
      agent: StudioDocumentAgent,
      fileId: string,
      document: StudioDocumentEnvelope,
      { page, itemIds }: Pick<StudioDocumentReadRequest, "page" | "itemIds">,
      counts: boolean,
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
        if (counts) see(agent, fileId, document.title, blocks);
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
      if (markdown.length > studioMaxDocMarkdownLength) {
        return failDocOp(
          "limit_exceeded",
          `No doc was made. One call takes at most ${studioMaxDocMarkdownLength} characters of markdown, and this has ${markdown.length}. Make the doc with the first part, then add each next one with ${studioDocumentToolNames.patch} and insert_blocks after the last block.`,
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
      { document, update }: StudioDocNow,
      call: {
        readonly key: string | null;
        readonly ops: unknown;
        /** From when it arrived. */
        readonly seen: StudioDocsSeen;
      },
    ): StudioDocAgentEdit =>
      reading((): StudioDocAgentEdit => {
        const doc: StudioDocState = { title: document.title, update };
        const before = call.key === null ? undefined : savedCalls.get(call.key);
        if (before !== undefined) {
          const { work, madeIds, hasRemoved } = before;
          const marks = readDocBlockMarks(
            doc,
            work.written.map(({ id }) => id),
          );
          const isAsLeft =
            (before.title === null || before.title === doc.title) &&
            work.written.every(({ id, mark }) => marks.get(id) === mark);
          // What a call only rewrote may be meant once more after somebody changed it.
          const isRepeat =
            isAsLeft || (madeIds.length > 0 ? madeIds.some((id) => marks.has(id)) : hasRemoved);
          if (isRepeat) {
            const written = work.written.filter(({ id }) => marks.has(id));
            const notes = [repeated, ...(isAsLeft ? [] : [changedSince]), ...work.notes];
            return { ok: true, update, again: { written, notes } };
          }
        }
        const answer = applyStudioDocOps(doc, call.ops, call.seen(agent, fileId) ?? nothing);
        if (answer.ok) {
          const { changes } = answer;
          const work = { written: writtenDocBlocks(changes), notes: notesOf(answer) };
          return { ok: true, update: answer.change, title: answer.doc.title, changes, work };
        }
        return refusalOf(answer.problems, answer.blocks, before !== undefined);
      }),

    /**
     * Why an agent may not bring back `earlier` in place of `now`: all that is
     * there goes, so it must have seen all of it. `null` when it may, and for a
     * doc that does not read, which nobody can see or write in here.
     */
    refuseRestore: (
      agent: StudioDocumentAgent,
      fileId: string,
      { document, update }: StudioDocNow,
      earlier: StudioDocumentEnvelope,
      seenDocs: StudioDocsSeen,
    ): StudioDocumentOpFailureWire | null => {
      const body = extractStudioDocBodyFromEnvelope(earlier);
      if (body === null) return null;
      const seen = seenDocs(agent, fileId) ?? nothing;
      try {
        const blocks = unseenStudioDocBlocks(
          { title: document.title, update },
          seen,
          new Uint8Array(Buffer.from(body.snapshot, "base64")),
        );
        const isTitleSeen = seen.title === document.title;
        if (blocks.length === 0 && isTitleSeen) return null;
        const isTooLarge = blocks.some(
          ({ fullLength = 0 }) => fullLength > studioMaxDocBlockLength,
        );
        const message = [
          "Nothing was restored: it would take away what there is no record of you reading, or what was changed since you did.",
          ...(isTitleSeen ? [] : [`The title is now ${JSON.stringify(document.title)}.`]),
          ...(blocks.length === 0 ? [] : ["The blocks shown here are among it."]),
          "Read the doc, every page of it, and ask again if it still makes sense.",
          ...(isTooLarge
            ? ["One block is too large for you to read, so tell the person it stands in the way."]
            : []),
        ].join(" ");
        return {
          ...failDocOp("version_conflict", message),
          ...(blocks.length === 0 ? {} : { blocks: blocks.map(shownBlock) }),
        };
      } catch {
        return null;
      }
    },

    /** What an agent is told of its own call: the blocks it wrote, by their ids now, and `document`'s title. */
    tell: (
      document: StudioDocumentEnvelope,
      { written, notes }: StudioDocAgentWork,
    ): StudioDocumentEnvelope => {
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

    /** Notes what an agent wrote, now that it is saved, as seen. `title` is the one it gave, if any. */
    wrote: (
      agent: StudioDocumentAgent,
      fileId: string,
      { written }: StudioDocAgentWork,
      title: string | null,
    ): void => see(agent, fileId, title, written),

    /** Remembers a saved patch, in case it is sent again. */
    remember: (callKey: string, work: StudioDocAgentWork, { blocks, title }: StudioDocChanges) => {
      const madeIds = blocks.flatMap((change) =>
        change.kind === "added" || (change.kind !== "removed" && change.id !== change.wasId)
          ? [change.id]
          : [],
      );
      const hasRemoved = blocks.some(({ kind }) => kind === "removed");
      savedCalls.delete(callKey);
      savedCalls.set(callKey, { work, title: title?.after ?? null, madeIds, hasRemoved });
      const [oldest] = savedCalls.keys();
      if (savedCalls.size > maxSavedCalls && oldest !== undefined) savedCalls.delete(oldest);
    },

    /** What an agent is told when its call left the doc as it was. */
    unchanged: ({ notes }: StudioDocAgentWork): StudioDocAgentWork => ({
      written: [],
      notes: [alreadySo, ...notes],
    }),
  };
};
