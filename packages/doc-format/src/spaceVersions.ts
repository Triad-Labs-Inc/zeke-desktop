import type { DocKind } from "@zeke/shared/docRules";
import { parseA1Range } from "@zeke/shared/studioSheets";
import { contentMark } from "./contentMark.ts";
import { deckElementMark, deckSlideMark, readSpaceDeck } from "./spaceDeckAgents.ts";
import { workbookPartsOf } from "./spaceWorkbookOps.ts";
import {
  readSpaceWorkbook,
  readWorkbookPart,
  type SheetEntries,
  type SheetLayout,
  spaceWorkbookLayouts,
  type SpaceWorkbookPage,
  wholeSheetMark,
  workbookPart,
  workbookPartMarks,
} from "./spaceWorkbookState.ts";
import { readSpaceBoard, studioBoardItemMark } from "./studioBoardAgents.ts";
import { readDocBlockMarks, type StudioDocState } from "./studioDocAgents.ts";
import { partsOfId, versionOf } from "./versionedIds.ts";

export { plainId, versionedId } from "./versionedIds.ts";

/**
 * How an outside agent shows what it had read when it changes a doc in a
 * Space. Studio keeps the mark of each part its agents read; nothing is kept
 * of an outside agent between two calls. So a read gives each part's ID with
 * a short version of its mark, and the edit hands the ID back as it got it.
 * Only a part that still has that version counts as read. A version says
 * nothing of who may do what: one made up can at most hide from its own maker
 * that someone was first.
 */

/** What is there now and is not what the agent read. No mark is like it. */
const changedSince = "changed";

/** The fields of an operation that name parts, which no other text may be taken for. */
const idFields = {
  doc: ["blocks", "after"],
  slides: ["slide", "after", "element"],
  whiteboard: ["items", "item", "from", "to", "beside", "below", "frame"],
} as const satisfies Partial<Record<DocKind, ReadonlyArray<string>>>;

type Op = Readonly<Record<string, unknown>>;

/** What can stand for a block in Markdown. One in code only says once more what was read. */
const versionedAddress = /\(zeke:([^\s()~]+~[0-9a-z]{1,7})\)/gu;

const marksNow = (
  kind: keyof typeof idFields,
  doc: StudioDocState,
  ids: ReadonlyArray<string>,
): ReadonlyMap<string, string> => {
  switch (kind) {
    case "doc":
      return readDocBlockMarks(doc, ids);
    case "slides":
      return new Map(
        readSpaceDeck(doc.update).deck.slides.flatMap((slide) => [
          [slide.id, deckSlideMark(slide)] as const,
          ...slide.elements.map((element) => [element.id, deckElementMark(element)] as const),
        ]),
      );
    default: {
      const named = new Set(ids);
      return new Map(
        readSpaceBoard(doc.update)
          .items.filter(({ id }) => named.has(id))
          .map((item) => [item.id, studioBoardItemMark(item)]),
      );
    }
  }
};

export interface MarksSeen {
  readonly id: string;
  readonly mark: string;
}

/**
 * `ops` with plain IDs, and the marks of the parts the agent had read, by the
 * IDs in them and in `alsoRead`: as they are now where the version still
 * fits, else one that fits nothing. Throws on a doc that does not read.
 */
export const readVersionedOps = <Given extends Op>(
  kind: keyof typeof idFields,
  doc: StudioDocState,
  ops: ReadonlyArray<Given>,
  alsoRead: ReadonlyArray<string> = [],
): { readonly ops: ReadonlyArray<Given>; readonly seen: ReadonlyArray<MarksSeen> } => {
  const versions = new Map<string, string>();
  /** Of what only Markdown names: which of its lines stand for a block is not known here. */
  const mentioned = new Map<string, Set<string>>();
  const take = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(take);
    if (typeof value !== "string") return value;
    const { id, version } = partsOfId(value);
    if (version !== undefined) versions.set(id, version);
    return id;
  };
  const plain = ops.map((op): Given => {
    const next: Record<string, unknown> = {};
    const { markdown } = op;
    // The Markdown stays as it is: who reads it knows a line that stands for a block from code.
    if (kind === "doc" && typeof markdown === "string") {
      for (const [, address = ""] of markdown.matchAll(versionedAddress)) {
        const { id, version = "" } = partsOfId(address);
        mentioned.set(id, (mentioned.get(id) ?? new Set()).add(version));
      }
    }
    for (const key of idFields[kind]) if (Object.hasOwn(op, key)) next[key] = take(op[key]);
    return { ...op, ...next };
  });
  take(alsoRead);
  const ids = [...new Set([...versions.keys(), ...mentioned.keys()])];
  if (ids.length === 0) return { ops: plain, seen: [] };
  const now = marksNow(kind, doc, ids);
  return {
    ops: plain,
    seen: ids.map((id) => {
      const mark = now.get(id);
      if (mark === undefined) return { id, mark: changedSince };
      const [is, named] = [versionOf(mark), versions.get(id)];
      const isRead = named === undefined ? mentioned.get(id)?.has(is) === true : named === is;
      return { id, mark: isRead ? mark : changedSince };
    }),
  };
};

/**
 * What a page's version is of: the cells it shows, and all else on it, so who types beside a chart
 * does not change that. The mark of a whole sheet is of both, so it is of neither.
 */
const isCell = (part: string) => part.startsWith("cell#");
const isBeside = (part: string) => !isCell(part) && !part.startsWith("all#");

const pageVersions = ({ marks, columnWidths, rowHeights }: SpaceWorkbookPage) => {
  let cells = "";
  const beside: Record<string, string> = {};
  for (const [part, mark] of marks) {
    // They come in the order of the page, and there can be a great many.
    if (isCell(part)) cells += `${part} ${mark}\n`;
    else if (isBeside(part)) beside[part] = mark;
  }
  return [
    versionOf(contentMark(cells)),
    // A page that shows some of the sizes has no mark for them.
    versionOf(contentMark([beside, columnWidths ?? null, rowHeights ?? null])),
  ] as const;
};

/**
 * The version of one page of a sheet. A cell has no ID to carry one, and one
 * for each would double what an agent reads, so this names the page, and the
 * page is read again when it comes back.
 */
export const sheetPageVersion = (
  shown: SpaceWorkbookPage,
  range: string | undefined,
): string | undefined => {
  if (shown.sheetId === null) return undefined;
  const cells = range === undefined ? "" : (parseA1Range(range)?.canonical ?? "");
  return [shown.page, cells, ...pageVersions(shown), shown.sheetId].join("~");
};

const sheetVersion =
  /^([1-9]\d{0,5})~([A-Z]{1,3}\d{1,7}(?::[A-Z]{1,3}\d{1,7})?|)~([0-9a-z]{1,7})~([0-9a-z]{1,7})~(.{1,200})$/su;

/** How many ranges the versions of one edit can be of. Each takes going over its whole sheet. */
export const maxSheetRangesRead = 20;

interface GivenVersion {
  readonly cells: string;
  readonly beside: string;
}
type GivenPages = Map<number, ReadonlyArray<GivenVersion>>;

/** The pages an agent gives versions of, by sheet and range (`""` for all of the sheet). */
const pagesGiven = (versions: ReadonlyArray<string>, isNeeded: (sheetId: string) => boolean) => {
  const given = new Map<string, Map<string, GivenPages>>();
  for (const version of new Set(versions)) {
    const [whole, page = "", range = "", cells = "", beside = "", sheetId = ""] =
      sheetVersion.exec(version.trim()) ?? [];
    if (whole === undefined || !isNeeded(sheetId)) continue;
    const ranges = given.get(sheetId) ?? new Map<string, GivenPages>();
    const pages: GivenPages = ranges.get(range) ?? new Map<number, ReadonlyArray<GivenVersion>>();
    const known = pages.get(Number(page)) ?? [];
    pages.set(Number(page), [...known, { cells, beside }]);
    given.set(sheetId, ranges.set(range, pages));
  }
  return given;
};

/** The pages of one sheet or range that an agent gave, as they are now. */
interface PagesRead {
  readonly sheetId: string;
  readonly isRange: boolean;
  readonly layout: SheetLayout;
  /** Whose cells are as the agent read them, and whose are not. */
  readonly same: ReadonlySet<number>;
  readonly changed: ReadonlySet<number>;
  /** The last of `changed`, 0 for none. */
  readonly lastChanged: number;
  /** Whether something else on one of them is not. */
  readonly hasOtherBeside: boolean;
}

/** How many columns or rows `runs`, such as "2:40", are of. */
const sizesIn = (runs: ReadonlySet<string>) =>
  [...runs].reduce((sum, run) => {
    const [from = 0, to = from] = run.split(":").map(Number);
    return sum + to - from + 1;
  }, 0);

/**
 * The marks of what `ops` write over that the agent had read, by the `versions` of its reads;
 * `null` when those are of more ranges than {@link maxSheetRangesRead}.
 */
export const readSheetVersions = (
  update: Uint8Array,
  ops: ReadonlyArray<Op>,
  versions: ReadonlyArray<string>,
): ReadonlyArray<MarksSeen> | null => {
  const named = [...new Set(workbookPartsOf(ops).named)];
  const kinds = named.map(readWorkbookPart);
  // The order and the names of the sheets, the charts and the named ranges are on any sheet's pages.
  const isOfAny = kinds.some(({ kind }) => ["order", "sheet", "chart", "range"].includes(kind));
  const sheetIds = new Set(kinds.map(({ id }) => id));
  const given = pagesGiven(versions, (sheetId) => isOfAny || sheetIds.has(sheetId));
  if (named.length === 0 || given.size === 0) return [];
  const ranges = [...given.values()].flatMap((each) => [...each.keys()].filter((range) => range));
  if (ranges.length > maxSheetRangesRead) return null;

  const workbook = readSpaceWorkbook(update);
  const { entries } = workbook;
  // The same parts are on the pages of many ranges, and any number of pages can be made up.
  const markOf = workbookPartMarks(entries);
  const layoutOf = spaceWorkbookLayouts(workbook, markOf);
  const seen = new Map<string, string>();
  const reads: Array<PagesRead> = [];
  for (const [sheetId, byRange] of given) {
    if (!entries.sheets.has(sheetId)) {
      seen.set(workbookPart.sheet(sheetId), changedSince);
      continue;
    }
    for (const [range, pages] of byRange) {
      const layout = layoutOf({
        sheet: sheetId,
        pagesAll: true,
        ...(range === "" ? {} : { range }),
      });
      const [same, changed] = [new Set<number>(), new Set<number>()];
      const [widths, heights] = [new Set<string>(), new Set<string>()];
      let hasOtherBeside = false;
      const readPage = (page: number) => {
        const shown = layout.page(page);
        return { shown, now: pageVersions(shown) };
      };
      let pastTheEnd: ReturnType<typeof readPage> | undefined;
      for (const [page, before] of pages) {
        const { shown, now } =
          page <= layout.pageCount ? readPage(page) : (pastTheEnd ??= readPage(page));
        const [cellsNow, besideNow] = now;
        // Of a page read more than once, one version is of how it is now, or none is.
        const hasCells = before.some(({ cells }) => cells === cellsNow);
        const hasBeside = before.some(({ beside }) => beside === besideNow);
        (hasCells ? same : changed).add(page);
        hasOtherBeside ||= !hasBeside;
        for (const [part, mark] of shown.marks) {
          if (isCell(part) ? hasCells : hasBeside && isBeside(part)) seen.set(part, mark);
          else if (isBeside(part) && !seen.has(part)) seen.set(part, changedSince);
        }
        if (!hasBeside || range !== "") continue;
        for (const run of Object.keys(shown.columnWidths ?? {})) widths.add(run);
        for (const run of Object.keys(shown.rowHeights ?? {})) heights.add(run);
      }
      reads.push({
        sheetId,
        isRange: range !== "",
        layout,
        same,
        changed,
        lastChanged: [...changed].reduce((last, page) => Math.max(last, page), 0),
        hasOtherBeside,
      });
      // Sizes that take several pages, once the agent read them all.
      const sheet = workbook.workbook.sheets.find((each) => each.sheetId === sheetId);
      for (const [part, runs, sizes] of [
        [workbookPart.widths(sheetId), widths, sheet?.columnWidths],
        [workbookPart.heights(sheetId), heights, sheet?.rowHeights],
      ] as const) {
        const count = Object.keys(sizes ?? {}).length;
        const mark = markOf(part);
        if (hasOtherBeside) {
          // The others may be all that is left: those of a page that changed can be gone.
          if (!seen.has(part)) seen.set(part, changedSince);
        } else if (count > 0 && mark !== null && sizesIn(runs) === count) seen.set(part, mark);
      }
    }
  }

  for (const part of named) {
    if (seen.has(part)) continue;
    const { kind, id, address } = readWorkbookPart(part);
    const own = reads.filter(({ sheetId }) => sheetId === id);
    if (kind === "all") {
      // First, for the other pages can prove all that is left: what is gone went with its page.
      const isChanged = own.some((each) => each.changed.size > 0 || each.hasOtherBeside);
      const mark = isChanged ? changedSince : wholeSheetMark(entries, id, seen, markOf);
      if (mark !== null) seen.set(part, mark);
    } else if (kind === "cell" && isCellChanged(own, address ?? "", entries.sheets.get(id))) {
      seen.set(part, changedSince);
    } else if (
      // One that is gone was on a page nobody can name.
      (kind === "chart" || kind === "range") &&
      markOf(part) === null &&
      reads.some(({ isRange, hasOtherBeside }) => !isRange && hasOtherBeside)
    ) {
      seen.set(part, changedSince);
    }
  }
  return Array.from(seen, ([id, mark]) => ({ id, mark }));
};

/**
 * Whether a cell the agent has no mark of may have changed since it read `reads`. A blank cell has
 * none: only the pages around it, as they were, say that it was blank. When they do not, any page
 * that changed can be the one it was on, for a page starts where the one before is full.
 */
const isCellChanged = (
  reads: ReadonlyArray<PagesRead>,
  address: string,
  sheet: SheetEntries | undefined,
): boolean => {
  const around = reads.flatMap((read) => {
    const pages = read.layout.pagesOfCell(address);
    return pages === null ? [] : [{ ...read, pages }];
  });
  if (sheet?.cells.has(address) === true) {
    return around.some(({ pages, changed }) => pages.some((page) => changed.has(page)));
  }
  const isKnownBlank = around.some(({ pages, same, lastChanged, layout }) =>
    pages.every(
      (page) =>
        same.has(page) ||
        // There is no such page. There was one if the agent read it.
        (page > layout.pageCount && lastChanged < page),
    ),
  );
  return !isKnownBlank && around.some(({ changed }) => changed.size > 0);
};
