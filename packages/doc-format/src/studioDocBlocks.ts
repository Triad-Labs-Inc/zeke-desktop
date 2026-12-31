import { studioMaxDocBlockLength } from "@zeke/shared/studioDocumentContracts";
import { keepWholeCharacters } from "@zeke/shared/studioSlidesPlainText";
import { renderDocBlockMarkdown } from "./docMarkdown.ts";
import { decodeYDocFromUpdate } from "./docReading.ts";
import {
  agentDocSchema,
  commentIdsIn,
  docBlockMark,
  type DocModelBlock,
  docOutlineMark,
  type DocPart,
  readDocModel,
  roughLength,
  type StudioDocPartKind,
} from "./studioDocModel.ts";
import type { StudioDocChanges } from "./studioDocRunChanges.ts";

/** A private doc: its title, and its whole Yjs state as one update. */
export interface StudioDocState {
  readonly title: string;
  readonly update: Uint8Array;
}

/** About how long one page gets, in characters: some 6,000 tokens. */
export const docPageLength = 24_000;

/** One top-level block of a doc, as an agent reads it. */
export interface StudioDocBlock {
  readonly id: string;
  /**
   * The block as Markdown. What Markdown cannot say is a line
   * `![Picture: …](zeke:id)`: written in new Markdown, on a line of its own,
   * it moves that part there as it is.
   */
  readonly markdown: string;
  /** Tells whether the block changed since; `null` when only its start is shown. */
  readonly mark: string | null;
  /** How long it is in full, when only its start is shown. */
  readonly fullLength?: number;
  /** The whole block is a part: it can be moved or deleted, never rewritten. */
  readonly isPart: boolean;
  readonly parts: ReadonlyArray<{
    readonly id: string;
    readonly kind: StudioDocPartKind;
    readonly text: string;
  }>;
  /** How many comments its text carries, of those asked for. */
  readonly comments: number;
}

export interface StudioDocBlocks {
  readonly title: string;
  readonly page: number;
  readonly pages: number;
  readonly blocks: ReadonlyArray<StudioDocBlock>;
  /** Of the ids asked for, those the doc does not hold. */
  readonly missingIds: ReadonlyArray<string>;
  /** Tells whether a block of the doc, shown here or not, came, went or moved since. */
  readonly outline: string;
}

/** How many characters an agent reads of `block`. */
export const docBlockLength = ({ shown }: DocModelBlock): number =>
  shown.parts.reduce((sum, { text }) => sum + text.length, shown.markdown.length);

/** `block` as an agent reads it: in full, or its start when it is longer than `room`. */
export const describeDocBlock = (
  block: DocModelBlock,
  room: number,
  countedComments?: ReadonlySet<string>,
): StudioDocBlock => {
  const { id, node } = block;
  const { markdown, isPart } = block.shown;
  const parts = block.shown.parts.map(({ id: partId, kind, text }: DocPart) => ({
    id: partId,
    kind,
    text,
  }));
  const comments = [...commentIdsIn(node)].filter((each) => countedComments?.has(each) ?? true);
  const whole = { id, isPart, comments: comments.length };
  const length = docBlockLength(block);
  if (length <= room) {
    return { ...whole, markdown, parts, mark: docBlockMark(node) };
  }
  let left = Math.min(room, docPageLength);
  const take = (text: string) => {
    const start = keepWholeCharacters(text, left);
    left -= start.length;
    return start;
  };
  return {
    ...whole,
    markdown: take(markdown),
    parts: parts.flatMap((part) => (left === 0 ? [] : [{ ...part, text: take(part.text) }])),
    mark: null,
    fullLength: length,
  };
};

/**
 * The blocks of a doc in pages, or those named by `ids`, each in full up to
 * {@link studioMaxDocBlockLength} (a part's id brings the block it is in). Throws on content the schema cannot
 * read.
 */
export const readStudioDocBlocks = (
  { title, update }: StudioDocState,
  {
    page: wanted = 1,
    ids,
    countedComments,
  }: {
    readonly page?: number;
    readonly ids?: ReadonlyArray<string>;
    /** The only comments that count, by their ids: all unless given. */
    readonly countedComments?: ReadonlySet<string>;
  } = {},
): StudioDocBlocks => {
  const ydoc = decodeYDocFromUpdate(update);
  try {
    const model = readDocModel(ydoc);
    const asked = ids?.map((id) => ({ id, at: model.find(id)?.at }));
    const chosen = asked === undefined ? null : new Set(asked.map(({ at }) => at));
    const pages: Array<Array<DocModelBlock>> = [];
    let length = Infinity;
    for (const [at, block] of model.blocks.entries()) {
      if (chosen !== null && !chosen.has(at)) continue;
      const rough = roughLength(block.element);
      const shown = chosen === null ? Math.min(rough, docPageLength) : rough;
      if (length + shown > docPageLength) {
        pages.push([]);
        length = 0;
      }
      pages[pages.length - 1]!.push(block);
      length += shown + block.id.length;
    }
    const page = Math.min(Math.max(1, wanted), Math.max(1, pages.length));
    return {
      title,
      page,
      pages: Math.max(1, pages.length),
      blocks: (pages[page - 1] ?? []).map((block) =>
        describeDocBlock(
          block,
          chosen === null ? docPageLength : studioMaxDocBlockLength,
          countedComments,
        ),
      ),
      missingIds: (asked ?? []).flatMap(({ id, at }) => (at === undefined ? [id] : [])),
      outline: docOutlineMark(model.blocks.map(({ id }) => id)),
    };
  } finally {
    ydoc.destroy();
  }
};

/** The marks of those of the blocks `ids` that the doc holds. Throws as {@link readStudioDocBlocks} does. */
export const readDocBlockMarks = (
  { update }: StudioDocState,
  ids: ReadonlyArray<string>,
): ReadonlyMap<string, string> => {
  const wanted = new Set(ids);
  const ydoc = decodeYDocFromUpdate(update);
  try {
    return new Map(
      readDocModel(ydoc).blocks.flatMap(({ id, node }) =>
        wanted.has(id) ? [[id, docBlockMark(node)] as const] : [],
      ),
    );
  } finally {
    ydoc.destroy();
  }
};

/** A block an agent's own call wrote or moved: what it needs to go on with it. */
export interface StudioDocWrittenBlock {
  readonly id: string;
  /** Its id before the call, when that is another. */
  readonly wasId?: string;
  readonly mark: string;
  /** How its Markdown starts, to tell it by. */
  readonly start: string;
}

const maxStart = 80;

/** The blocks that `changes` left in the doc, read from the record alone. */
export const writtenDocBlocks = (changes: StudioDocChanges): ReadonlyArray<StudioDocWrittenBlock> =>
  changes.blocks.flatMap((change) => {
    if (change.kind === "removed") return [];
    const node = agentDocSchema().nodeFromJSON(change.after);
    const [line = ""] = renderDocBlockMarkdown(node, () => null).split("\n", 1);
    return [
      {
        id: change.id,
        ...(change.kind === "added" || change.wasId === change.id ? {} : { wasId: change.wasId }),
        mark: docBlockMark(node),
        start: keepWholeCharacters(line, maxStart),
      },
    ];
  });
