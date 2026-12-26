import {
  applyStudioDocOps,
  readDocBlockMarks,
  readStudioDocBlocks,
  type StudioDocBlock,
  type StudioDocChanges,
  type StudioDocOpsAnswer,
  type StudioDocSeen,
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

/** What a chat last saw of a doc. */
type View = Required<StudioDocSeen>;
const nothing: View = { title: null, blocks: new Map(), outline: null };

/** What each chat had seen of each doc at one moment. */
export type StudioDocsSeen = AgentViewOf<View>;

/** What a call made of a doc, for the agent to hear once it is saved. */
export interface StudioDocAgentWork {
  readonly written: ReadonlyArray<StudioDocWrittenBlock>;
  /** What went otherwise than it may think. */
  readonly notes: ReadonlyArray<string>;
  /** The doc's `outline` before it, `null` for a new doc, and after it. */
  readonly outline: { readonly before: string | null; readonly after: string };
}

/** One call of a run. */
export interface StudioDocAgentCall {
  readonly runId: string;
  /** What tells it when it is sent again (`callKeyOf`). */
  readonly key: string;
  readonly isRunActive: () => boolean;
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
  /** The blocks it took away. Once one is back, sending it again is meant. */
  readonly removedIds: ReadonlyArray<string>;
}

/** The saved calls of a run that is at work. */
interface RunCalls {
  readonly isRunActive: () => boolean;
  /** By their keys, oldest first; `null` once only that it was saved is still known. */
  readonly calls: ReadonlyMap<string, SavedCall | null>;
}

/** Of how many blocks one run's saved calls are remembered in full, each call counting as one more. */
const maxSavedBlocks = 20_000;
const savedBlocks = (call: SavedCall | null): number =>
  call === null ? 0 : 1 + call.work.written.length + call.removedIds.length;
/** How many blocks one answer names. */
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
const repeatedLongAgo =
  "This same call was saved before, too many changes ago to tell what became of it, so nothing was done again. Read the doc, and to do it once more, change something in the call.";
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
  ...(leftOut.pictures > 0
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
  /** By run. Those of a run that ended go as soon as another call is saved. */
  const savedCalls = new Map<string, RunCalls>();

  /**
   * `known` is the outline up to which what the chat was shown still counts:
   * of a read the doc's own, of its own change the one before that. Any other
   * means that something else came, went or moved, so it has to see all again.
   */
  const see = (
    agent: StudioDocumentAgent,
    fileId: string,
    title: string | null,
    blocks: ReadonlyArray<{ readonly id: string; readonly mark: string | null }>,
    { known, now }: { readonly known: string | null; readonly now: string },
    isRead: boolean,
  ) => {
    const view = views.get(agent, fileId) ?? nothing;
    const marks = new Map(view.blocks);
    for (const { id, mark } of blocks) if (mark !== null) marks.set(id, mark);
    const isKnown = (view.outline?.mark ?? null) === known;
    const outline =
      isKnown || isRead
        ? {
            mark: now,
            shownIds: new Set([
              ...(isKnown ? (view.outline?.shownIds ?? []) : []),
              ...blocks.map(({ id }) => id),
            ]),
          }
        : view.outline;
    views.remember(agent, fileId, { title: title ?? view.title, blocks: marks, outline });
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
        const { blocks, missingIds, outline, ...pageOf } = readStudioDocBlocks(
          { title: document.title, update },
          {
            ...(page === undefined ? {} : { page }),
            ...(itemIds === undefined ? {} : { ids: itemIds }),
          },
        );
        if (counts) {
          see(agent, fileId, document.title, blocks, { known: outline, now: outline }, true);
        }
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
        const { blocks, outline } = readStudioDocBlocks(blank);
        const marks = blocks.flatMap(({ id, mark }) => (mark === null ? [] : [{ id, mark }]));
        const text = withoutTitle(markdown, title);
        if (text.trim() === "") {
          return made(blank.update, {
            written: marks.map((block) => ({ ...block, start: "" })),
            notes: [],
            outline: { before: null, after: outline },
          });
        }
        const answer = applyStudioDocOps(
          blank,
          [{ op: "replace_blocks", blocks: marks.map(({ id }) => id), markdown: text }],
          { title, blocks: new Map(marks.map(({ id, mark }) => [id, mark])) },
        );
        if (answer.ok) {
          return made(answer.doc.update, {
            written: writtenDocBlocks(answer.changes),
            notes: notesOf(answer),
            outline: { before: null, after: answer.outline.after },
          });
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
      {
        call,
        ops,
        seen,
      }: {
        /** `null` for one that no run made, which is never told again. */
        readonly call: StudioDocAgentCall | null;
        readonly ops: unknown;
        /** From when it arrived. */
        readonly seen: StudioDocsSeen;
      },
    ): StudioDocAgentEdit =>
      reading((): StudioDocAgentEdit => {
        const doc: StudioDocState = { title: document.title, update };
        const before = call === null ? undefined : savedCalls.get(call.runId)?.calls.get(call.key);
        if (before === null) return failDocOp("version_conflict", repeatedLongAgo);
        if (before !== undefined) {
          const { work, madeIds, removedIds } = before;
          const marks = readDocBlockMarks(doc, [
            ...work.written.map(({ id }) => id),
            ...removedIds,
          ]);
          const isGone = removedIds.every((id) => !marks.has(id));
          const isAsLeft =
            (before.title === null || before.title === doc.title) &&
            isGone &&
            work.written.every(({ id, mark }) => marks.get(id) === mark);
          // What a call only rewrote may be meant once more after somebody changed it.
          const isRepeat =
            isAsLeft ||
            (madeIds.length > 0
              ? madeIds.some((id) => marks.has(id))
              : removedIds.length > 0 && isGone);
          if (isRepeat) {
            const written = work.written.filter(({ id }) => marks.has(id));
            const notes = [repeated, ...(isAsLeft ? [] : [changedSince]), ...work.notes];
            return { ok: true, update, again: { ...work, written, notes } };
          }
        }
        const answer = applyStudioDocOps(doc, ops, seen(agent, fileId) ?? nothing);
        if (answer.ok) {
          const { changes, outline } = answer;
          const work = { written: writtenDocBlocks(changes), notes: notesOf(answer), outline };
          return { ok: true, update: answer.change, title: answer.doc.title, changes, work };
        }
        return refusalOf(answer.problems, answer.blocks, before !== undefined);
      }),

    /**
     * Why an agent may not bring back `earlier` in place of `now`: all that is
     * there goes, and all that was deleted comes back, so it must have seen the
     * doc just as it is. `null` when it may, when nothing would change, as for
     * the same call sent again, and for a doc that does not read, which nobody
     * can see or write in here.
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
        const { blocks, isOutlineSeen, isSame } = unseenStudioDocBlocks(
          { title: document.title, update },
          seen,
          new Uint8Array(Buffer.from(body.snapshot, "base64")),
        );
        const isTitleSeen = seen.title === document.title;
        if (blocks.length === 0 && isOutlineSeen && isTitleSeen) return null;
        const files = new Map(document.assets.map((asset) => [asset.assetId, asset.libraryFileId]));
        const hasSameFiles = earlier.assets.every(
          ({ assetId, libraryFileId }) => (files.get(assetId) ?? libraryFileId) === libraryFileId,
        );
        if (isSame && hasSameFiles && earlier.title === document.title) return null;
        const isTooLarge = blocks.some(
          ({ fullLength = 0 }) => fullLength > studioMaxDocBlockLength,
        );
        const message = [
          "Nothing was restored: it would undo what there is no record of you reading, or what was changed since you did.",
          ...(isTitleSeen ? [] : [`The title is now ${JSON.stringify(document.title)}.`]),
          ...(blocks.length === 0 ? [] : ["The blocks shown here are among it."]),
          ...(isOutlineSeen
            ? []
            : ["Blocks were added, deleted or moved since, or you were not shown all there are."]),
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
      { written, notes }: Pick<StudioDocAgentWork, "written" | "notes">,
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
      { written, outline: { before, after } }: StudioDocAgentWork,
      title: string | null,
    ): void => see(agent, fileId, title, written, { known: before, now: after }, false),

    /** Remembers a saved patch for as long as its run may send it again. */
    remember: (
      { runId, key, isRunActive }: StudioDocAgentCall,
      work: StudioDocAgentWork,
      { blocks, title }: StudioDocChanges,
    ): void => {
      for (const [id, run] of savedCalls) if (!run.isRunActive()) savedCalls.delete(id);
      // One that left the doc as it was has nothing to tell it by.
      if (!isRunActive() || (blocks.length === 0 && title === null)) return;
      const madeIds = blocks.flatMap((change) =>
        change.kind === "added" || (change.kind !== "removed" && change.id !== change.wasId)
          ? [change.id]
          : [],
      );
      const removedIds = blocks.flatMap((change) =>
        change.kind === "removed" ? [change.wasId] : [],
      );
      const calls = new Map(savedCalls.get(runId)?.calls);
      calls.delete(key);
      calls.set(key, { work, title: title?.after ?? null, madeIds, removedIds });
      let count = [...calls.values()].reduce((sum, call) => sum + savedBlocks(call), 0);
      for (const [oldKey, call] of calls) {
        if (count <= maxSavedBlocks) break;
        if (oldKey === key) continue;
        count -= savedBlocks(call);
        calls.set(oldKey, null);
      }
      savedCalls.set(runId, { isRunActive, calls });
    },

    /** What an agent is told when its call left the doc as it was. */
    unchanged: ({ notes }: StudioDocAgentWork): Pick<StudioDocAgentWork, "written" | "notes"> => ({
      written: [],
      notes: [alreadySo, ...notes],
    }),
  };
};
