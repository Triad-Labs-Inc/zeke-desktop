import { cleanAgentText, cleanStrings } from "@zeke/shared/agentText";
import { studioMaxDocBlockLength } from "@zeke/shared/studioDocumentContracts";
import { readSpaceDeck, spaceDeckPage } from "./spaceDeckAgents.ts";
import { plainId, sheetPageVersion, versionedId } from "./spaceVersions.ts";
import {
  readSpaceWorkbook,
  spaceWorkbookPage,
  wholeSheetMark,
  workbookPart,
  workbookPartMark,
} from "./spaceWorkbookAgents.ts";
import { readSpaceBoard, studioBoardItemMark, studioBoardText } from "./studioBoardAgents.ts";
import {
  readStudioDocBlocks,
  type StudioDocBlock,
  type StudioDocState,
} from "./studioDocAgents.ts";

/**
 * What an agent gets of a doc of each kind in a Space, from the doc's bytes and the part asked
 * for: Studio's agents, and outside ones through the server, whose IDs say the version they are of
 * (`spaceVersions.ts`) with `isVersioned`. Every word in an answer is cleaned.
 * All of these throw on content this version can't read.
 */

/** A part an answer shows, with its mark; `null` when it is not shown in full. */
export interface SpacePartShown {
  readonly id: string;
  readonly mark: string | null;
  /** Of an object in a deck, the slide it is on. */
  readonly slideId?: string | undefined;
}

/** What an answer tells whoever remembers what an agent saw. It is not for the agent. */
export interface SpacePartsShown {
  readonly parts: ReadonlyArray<SpacePartShown>;
  /** Which page of all of a sheet it was, and the whole sheet's mark. */
  readonly sheetPage?:
    { readonly sheetId: string; readonly mark: string; readonly page: number } | undefined;
  /**
   * Whether the read showed that a part read before is there no more. A cell someone emptied
   * is not among the parts shown, so its old mark would have the agent read it again for
   * ever. One the read says nothing of must stay, or the agent writes over what became of it.
   */
  readonly isGone?: (
    id: string,
    known: {
      readonly slideId: string | undefined;
      /** The pages read of the sheet that `sheetPage` names, with that one. */
      readonly pages: ReadonlySet<number> | undefined;
    },
  ) => boolean;
  /** What the agent has seen by now that no single read showed. */
  readonly alsoSeen?: (marks: ReadonlyMap<string, string>) => ReadonlyArray<SpacePartShown>;
}

/** `data` is for the agent, beside what the caller says of the doc itself. */
export interface SpaceReading {
  readonly data: Readonly<Record<string, unknown>>;
  readonly shown: SpacePartsShown;
}

const partsOf = (marks: ReadonlyMap<string, string>) =>
  Array.from(marks, ([id, mark]) => ({ id, mark }));

const blockRow = (
  { id, markdown, mark, parts, comments, fullLength }: StudioDocBlock,
  isVersioned: boolean,
): Readonly<Record<string, unknown>> => ({
  id: cleanAgentText(isVersioned ? versionedId(id, mark) : id),
  markdown: cleanAgentText(markdown),
  ...(parts.length === 0
    ? {}
    : {
        standsFor: parts.map((part) => ({
          id: cleanAgentText(part.id),
          kind: part.kind,
          text: cleanAgentText(part.text),
        })),
      }),
  ...(comments === 0 ? {} : { comments }),
  ...(fullLength === undefined
    ? {}
    : {
        cutOff:
          fullLength > studioMaxDocBlockLength
            ? `This is only its start: with ${fullLength} characters it is too large to read in full.`
            : `This is only its start, of ${fullLength} characters: read it whole by giving its id in \`blocks\`.`,
      }),
});

/** A page of a doc's blocks, or of those whose ids are `blocks`; without how many comments each has if asked. */
export const readSpaceDocPage = (
  state: StudioDocState,
  {
    page,
    blocks: ids,
    hidesComments = false,
    isVersioned = false,
  }: {
    readonly page?: number | undefined;
    readonly blocks?: ReadonlyArray<string> | undefined;
    readonly hidesComments?: boolean;
    readonly isVersioned?: boolean;
  },
): SpaceReading => {
  const read = readStudioDocBlocks(state, {
    ...(page === undefined ? {} : { page }),
    ...(ids === undefined ? {} : { ids: ids.map(plainId) }),
  });
  const { blocks, missingIds } = read;
  return {
    data: {
      page: read.page,
      pages: read.pages,
      blocks: blocks.map((block) =>
        blockRow(hidesComments ? { ...block, comments: 0 } : block, isVersioned),
      ),
      ...(missingIds.length === 0
        ? {}
        : { notInTheDoc: missingIds.map((id) => cleanAgentText(id)) }),
    },
    shown: { parts: blocks.map(({ id, mark }) => ({ id, mark })) },
  };
};

/** A page of a whiteboard's items, or of those whose ids are `itemIds`. */
export const readSpaceWhiteboardPage = (
  { title, update }: StudioDocState,
  {
    page,
    itemIds,
    isVersioned = false,
  }: {
    readonly page?: number | undefined;
    readonly itemIds?: ReadonlyArray<string> | undefined;
    readonly isVersioned?: boolean;
  },
): SpaceReading => {
  const board = readSpaceBoard(update);
  const { text, missingIds, shownIds, ...pages } = studioBoardText(board, {
    title,
    // Not everyone who reads a board may open what its cards show.
    isInSpace: true,
    ...(page === undefined ? {} : { page }),
    ...(itemIds === undefined ? {} : { itemIds: itemIds.map(plainId) }),
    ...(isVersioned ? { nameOf: (item) => versionedId(item.id, studioBoardItemMark(item)) } : {}),
  });
  const shown = new Set(shownIds);
  return {
    data: {
      page: pages.page,
      pages: pages.pages,
      text: cleanAgentText(text),
      ...(missingIds.length === 0
        ? {}
        : { notOnTheBoard: missingIds.map((id) => cleanAgentText(id)) }),
    },
    shown: {
      parts: board.items
        .filter(({ id }) => shown.has(id))
        .map((item) => ({ id: item.id, mark: studioBoardItemMark(item) })),
    },
  };
};

/** A page of a deck, or of the slides asked for by number, from 1, or id. */
export const readSpaceSlidesPage = (
  update: Uint8Array,
  {
    page,
    slides: asked,
    isVersioned = false,
  }: {
    readonly page?: number | undefined;
    readonly slides?: ReadonlyArray<string | number> | undefined;
    readonly isVersioned?: boolean;
  },
): SpaceReading => {
  const read = spaceDeckPage(readSpaceDeck(update), {
    ...(page === undefined ? {} : { page }),
    ...(asked === undefined
      ? {}
      : { slides: asked.map((each) => (typeof each === "string" ? plainId(each) : each)) }),
  });
  const { marks, slideOf, isGone, missing } = read;
  const named = <Part extends { readonly id?: unknown }>(part: Part): Part =>
    isVersioned && typeof part.id === "string"
      ? { ...part, id: versionedId(part.id, marks.get(part.id)) }
      : part;
  return {
    data: {
      slideCount: read.slideCount,
      page: read.page,
      pages: read.pageCount,
      slides: cleanStrings(
        read.slides.map((slide) => ({ ...named(slide), elements: slide.elements.map(named) })),
      ),
      ...(missing.length === 0 ? {} : { notInTheDeck: cleanStrings(missing) }),
    },
    shown: {
      parts: partsOf(marks).map((part) => ({ ...part, slideId: slideOf.get(part.id) })),
      isGone: (id, { slideId }) => isGone(id, slideId),
    },
  };
};

/**
 * A page of a sheet's cells, or of those in `range`, which the caller has checked to be one;
 * `null` when `sheet` is no sheet's id or name.
 */
export const readSpaceSheetsPage = (
  update: Uint8Array,
  asked: {
    readonly sheet?: string | undefined;
    readonly range?: string | undefined;
    readonly page?: number;
    readonly isVersioned?: boolean;
  },
): SpaceReading | null => {
  const workbook = readSpaceWorkbook(update);
  const { entries } = workbook;
  const shownPage = spaceWorkbookPage(workbook, asked);
  const { marks, isGone, sheets, sheetId, page, pageCount, ...cells } = shownPage;
  if (sheetId === null && asked.sheet !== undefined) return null;
  const wholeMark =
    sheetId === null ? null : workbookPartMark(entries, workbookPart.wholeSheet(sheetId));
  return {
    data: {
      sheets: cleanStrings(sheets),
      sheetId: cleanStrings(sheetId),
      page,
      pages: pageCount,
      ...(asked.isVersioned === true ? { version: sheetPageVersion(shownPage, asked.range) } : {}),
      ...cleanStrings(cells),
    },
    shown: {
      parts: partsOf(marks),
      sheetPage:
        sheetId === null || wholeMark === null || asked.range !== undefined
          ? undefined
          : { sheetId, mark: wholeMark, page },
      isGone: (part, { pages }) => isGone(part, pages),
      alsoSeen: (seen) =>
        sheetId === null
          ? []
          : [
              {
                id: workbookPart.wholeSheet(sheetId),
                mark: wholeSheetMark(entries, sheetId, seen),
              },
            ],
    },
  };
};
