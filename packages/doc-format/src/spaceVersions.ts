import type { DocKind } from "@zeke/shared/docRules";
import { parseA1Range } from "@zeke/shared/studioSheets";
import { contentMark } from "./contentMark.ts";
import { deckElementMark, deckSlideMark, readSpaceDeck } from "./spaceDeckAgents.ts";
import { workbookPartsOf } from "./spaceWorkbookOps.ts";
import {
  readSpaceWorkbook,
  readWorkbookPart,
  spaceWorkbookPage,
  spaceWorkbookPages,
  type SpaceWorkbookPage,
  type SpaceWorkbookRead,
  wholeSheetMark,
  workbookPart,
  workbookPartMark,
} from "./spaceWorkbookState.ts";
import { readSpaceBoard, studioBoardItemMark } from "./studioBoardAgents.ts";
import { readDocBlockMarks, type StudioDocState } from "./studioDocAgents.ts";

/**
 * How an outside agent shows what it had read when it changes a doc in a
 * Space. Studio keeps the mark of each part its agents read; nothing is kept
 * of an outside agent between two calls. So a read gives each part's ID with
 * a short version of its mark, and the edit hands the ID back as it got it.
 * Only a part that still has that version counts as read. A version says
 * nothing of who may do what: one made up can at most hide from its own maker
 * that someone was first.
 */

/** Of a {@link contentMark}, enough to tell two states of one part apart. */
const versionOf = (mark: string): string => mark.slice(mark.indexOf(".") + 1);

/** `id` as a read gives it; a part not shown in full has no version. */
export const versionedId = (id: string, mark: string | null | undefined): string =>
  mark === null || mark === undefined ? id : `${id}~${versionOf(mark)}`;

// No ID of a block, slide, object or item has a "~".
const versioned = /^([^~]+)~([0-9a-z]{1,7})$/u;

const partsOfId = (given: string) => {
  const [, id = given, version] = versioned.exec(given.trim()) ?? [];
  return { id, version };
};

/** An ID an agent gives, without its version. */
export const plainId = (given: string): string => partsOfId(given).id;

/** What is there now and is not what the agent read. No mark is like it. */
const changedSince = "changed";

/** The fields of an operation that name parts, which no other text may be taken for. */
const idFields = {
  doc: ["blocks", "after"],
  slides: ["slide", "after", "element"],
  whiteboard: ["items", "item", "from", "to", "beside", "below", "frame"],
} as const satisfies Partial<Record<DocKind, ReadonlyArray<string>>>;

type Op = Readonly<Record<string, unknown>>;

/** A line of Markdown that stands for a block names it by its ID too. */
const versionedLine = /(\]\(zeke:[^\s()~]+)~[0-9a-z]{1,7}(?=\)[ \t]*$)/gmu;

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
  const take = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(take);
    if (typeof value !== "string") return value;
    const { id, version } = partsOfId(value);
    if (version !== undefined) versions.set(id, version);
    return id;
  };
  const plain = ops.map((op): Given => {
    const next: Record<string, unknown> = {};
    for (const key of idFields[kind]) if (Object.hasOwn(op, key)) next[key] = take(op[key]);
    const { markdown } = op;
    if (kind === "doc" && typeof markdown === "string") {
      for (const [line] of markdown.matchAll(versionedLine)) take(line.slice("](zeke:".length));
      next["markdown"] = markdown.replace(versionedLine, "$1");
    }
    return { ...op, ...next };
  });
  take(alsoRead);
  if (versions.size === 0) return { ops: plain, seen: [] };
  const now = marksNow(kind, doc, [...versions.keys()]);
  return {
    ops: plain,
    seen: Array.from(versions, ([id, version]) => {
      const mark = now.get(id);
      return {
        id,
        mark: mark !== undefined && versionOf(mark) === version ? mark : changedSince,
      };
    }),
  };
};

const isOfCells = (part: string) => ["cell", "all"].includes(readWorkbookPart(part).kind);

/** Of the cells a page shows, and of all else on it: who types beside a chart does not change it. */
const pageVersions = ({ marks, columnWidths, rowHeights }: SpaceWorkbookPage) => {
  const marksOf = (isCells: boolean) =>
    Object.fromEntries([...marks].filter(([part]) => isOfCells(part) === isCells));
  return [
    versionOf(contentMark(marksOf(true))),
    // A page that shows some of the sizes has no mark for them.
    versionOf(contentMark([marksOf(false), columnWidths ?? null, rowHeights ?? null])),
  ] as const;
};

const sizeParts = [
  ["columnWidths", workbookPart.widths],
  ["rowHeights", workbookPart.heights],
] as const;

/** The sizes of a sheet that `pages` show all of between them, when no one page does. */
const sizesSeen = (
  workbook: SpaceWorkbookRead,
  pages: ReadonlyArray<SpaceWorkbookPage>,
): ReadonlyArray<readonly [part: string, mark: string]> =>
  [...new Set(pages.map(({ sheetId }) => sheetId))].flatMap((sheetId) => {
    if (sheetId === null) return [];
    const own = pages.filter((page) => page.sheetId === sheetId);
    const whole = spaceWorkbookPage(workbook, { sheet: sheetId, marks: false });
    return sizeParts.flatMap(([sizes, partOf]) => {
      const shown = new Set(own.flatMap((page) => Object.keys(page[sizes] ?? {})));
      const part = partOf(sheetId);
      const mark = workbookPartMark(workbook.entries, part);
      return mark !== null && Object.keys(whole[sizes] ?? {}).every((run) => shown.has(run))
        ? [[part, mark] as const]
        : [];
    });
  });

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

type PagesOf = (sheet: string, range: string) => (page: number) => SpaceWorkbookPage;

/** The pages of each sheet and range, laid out once: a large sheet takes a while. */
const pagesOnce = (workbook: SpaceWorkbookRead): PagesOf => {
  const known = new Map<string, (page: number) => SpaceWorkbookPage>();
  return (sheet, range) => {
    const key = `${range}~${sheet}`;
    const pages =
      known.get(key) ??
      spaceWorkbookPages(workbook, { sheet, pagesAll: true, ...(range === "" ? {} : { range }) });
    known.set(key, pages);
    return pages;
  };
};

const readSheetVersion = (pagesOf: PagesOf, given: string) => {
  const found = sheetVersion.exec(given.trim());
  if (found === null) return null;
  const [, page = "1", range = "", cells, others, sheetId = ""] = found;
  const shown = pagesOf(sheetId, range)(Number(page));
  if (shown.sheetId !== sheetId) return { sheetId, shown: null };
  const [cellsNow, othersNow] = pageVersions(shown);
  const isRange = range !== "";
  return { sheetId, shown, isRange, hasCells: cells === cellsNow, hasOthers: others === othersNow };
};

/** The marks of what `ops` write over that the agent had read, by the `versions` of its reads. */
export const readSheetVersions = (
  update: Uint8Array,
  ops: ReadonlyArray<Op>,
  versions: ReadonlyArray<string>,
): ReadonlyArray<MarksSeen> => {
  if (versions.length === 0) return [];
  const workbook = readSpaceWorkbook(update);
  const pagesOf = pagesOnce(workbook);
  const seen = new Map<string, string>();
  /** The pages whose cells are as the agent read them, and those whose are not. */
  const same: Array<SpaceWorkbookPage> = [];
  const changed: Array<SpaceWorkbookPage> = [];
  /** The pages of whole sheets that show sizes as the agent read them, but not all of them. */
  const withSizes: Array<SpaceWorkbookPage> = [];
  for (const given of versions) {
    const read = readSheetVersion(pagesOf, given);
    if (read === null) continue;
    const { sheetId, shown } = read;
    if (shown === null) {
      seen.set(workbookPart.sheet(sheetId), changedSince);
      continue;
    }
    (read.hasCells ? same : changed).push(shown);
    const lacksSizes = sizeParts.some(([, partOf]) => !shown.marks.has(partOf(sheetId)));
    if (read.hasOthers && lacksSizes && !read.isRange) withSizes.push(shown);
    for (const [part, mark] of shown.marks) {
      if (isOfCells(part) ? read.hasCells : read.hasOthers) seen.set(part, mark);
      else if (!isOfCells(part) && !seen.has(part)) seen.set(part, changedSince);
    }
  }
  for (const [part, mark] of sizesSeen(workbook, withSizes)) seen.set(part, mark);
  for (const part of new Set(workbookPartsOf(ops).named)) {
    if (seen.has(part)) continue;
    const { kind, id } = readWorkbookPart(part);
    if (kind === "all") {
      const whole = wholeSheetMark(workbook.entries, id, seen);
      if (whole !== null) seen.set(part, whole);
      else if (changed.some(({ sheetId }) => sheetId === id)) seen.set(part, changedSince);
      continue;
    }
    // A blank cell has no mark. One on a page that is not as it was may have been emptied since.
    const isOn = ({ marks, isGone }: SpaceWorkbookPage) => marks.has(part) || isGone(part);
    if (!same.some(isOn) && changed.some(isOn)) seen.set(part, changedSince);
  }
  return Array.from(seen, ([id, mark]) => ({ id, mark }));
};
