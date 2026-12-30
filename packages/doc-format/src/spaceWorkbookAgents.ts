import type { SpaceWorkbookBefore, SpaceWorkbookRunSummary } from "@zeke/shared/spaceWorkbookRuns";
import {
  isPlainSheetRecord,
  studioMaxSheetCells,
  studioMaxSheets,
} from "@zeke/shared/studioSheets";
import * as Y from "yjs";
import { type AgentTitleChange, isRenamedBy, takeBackTitle } from "./agentTitle.ts";
import { contentMark } from "./contentMark.ts";
import { decodeYDocFromUpdate } from "./docReading.ts";
import {
  fullProblem,
  groupedBy,
  isOverCapacity,
  movedBy,
  nextTitle,
  type SpaceCallMade,
  type SpaceDocSeen,
  type SpaceDocState,
  type SpaceOpProblem,
  type SpaceOpsAnswer,
  type SpaceTakenBack,
} from "./spaceAgentCalls.ts";
import {
  changeBetween,
  deedOf,
  type Editors,
  editorsSinceCalls,
  type Fields,
  isByPeople,
  isOnlyOwn,
  type OrderChange,
  peopleOf,
  putBackIn,
  type RunStep,
  type SpaceAgentCopies,
  type StepMade,
  takeBackThing,
  type ThingTakenBack,
  type Wrote,
  wroteEntry,
  wroteMap,
  wrotePlace,
} from "./spaceRunSteps.ts";
import { applyWorkbookOps, type WorkbookOpsAnswer, workbookPartsOf } from "./spaceWorkbookOps.ts";
import {
  cellsByAddress,
  formulaOf,
  isScopedTo,
  namedRangesWith,
  readWorkbookPart,
  sheetEntries,
  type SheetEntries,
  sheetIdOfChart,
  type WorkbookEntries,
  workbookEntries,
  workbookPart,
  workbookPartMark,
} from "./spaceWorkbookState.ts";
import { idRefsToSheetNames, refersToSheet } from "./workbookFormulas.ts";
import {
  cellKey,
  cellProperties,
  heightPrefix,
  isWorkbookSheetMapName,
  widthPrefix,
  workbookCellsMapName,
  workbookRootNames,
  workbookSheetDeletedKey,
  workbookSheetMapName,
} from "./workbookYjsLayout.ts";
import { isPlainValue, sameValue, setEntry, updateOfTransaction } from "./yjsEntries.ts";
import { idsMovedBetween, idsPutElsewhere, writeIdOrder } from "./yjsIdOrder.ts";

/**
 * Agents' changes to a workbook in a Space, and taking back what a run did.
 * The record is of the entries the Yjs document holds, a cell's by property,
 * so whoever works on other cells, or on the same cell's color, is never in
 * the way of an Undo. A sheet the run deleted comes back under its own id, as
 * by a person's own undo: formulas and comments that name it find it again.
 */

/** A value that was not there is left out. */
interface ValueChange {
  readonly before?: unknown;
  readonly after?: unknown;
}

interface EntryChange extends ValueChange {
  readonly id: string;
  /** It only went, or came, with a sheet the same call deleted: nothing to tell of. */
  readonly isWithSheet?: true;
}

interface SheetStep {
  readonly id: string;
  /** Of the sheet's own entries: its name, sizes and frozen rows and columns. */
  readonly step: RunStep;
  /** Of a deleted sheet: its cells' entries, by their keys. */
  readonly cells?: Readonly<Record<string, unknown>>;
  /** Of an added one: the mark of its cells. */
  readonly cellsMark?: string;
}

/** What one call changed, as JSON holds it. */
export interface SpaceWorkbookChanges {
  readonly version: 1;
  readonly title: AgentTitleChange | null;
  /** The Yjs client id the call wrote as. */
  readonly copy: number;
  readonly workbook: {
    readonly sheets: ReadonlyArray<SheetStep>;
    /** Of sheets that were there before the call and after it, by sheet: address, before, after. */
    readonly cells: Readonly<
      Record<string, ReadonlyArray<readonly [address: string, before: Fields, after: Fields]>>
    >;
    readonly charts: ReadonlyArray<EntryChange>;
    readonly namedRanges: ReadonlyArray<EntryChange>;
    /** Of the sheets, when one moved or went. */
    readonly order: OrderChange | null;
  };
  /** What the sheets were called, for the formulas in it. */
  readonly names: Readonly<Record<string, string>>;
  readonly ids: Readonly<Record<string, string>>;
  readonly written: ReadonlyArray<{ readonly id: string; readonly mark: string }>;
}

/** The marks of its own cells one call hands back: an agent that goes on with more reads them again. */
export const maxCellsWritten = 2_000;
/** The most changes one run shows. */
const maxMarks = 5_000;

/** Whether a call left the workbook and its title as they were. */
export const isEmptySpaceWorkbookChange = ({ workbook, title }: SpaceWorkbookChanges): boolean =>
  title === null &&
  workbook.sheets.length === 0 &&
  Object.keys(workbook.cells).length === 0 &&
  workbook.charts.length === 0 &&
  workbook.namedRanges.length === 0 &&
  workbook.order === null;

const cellsMark = ({ cells }: SheetEntries): string => contentMark(Object.fromEntries(cells));

const cellEntries = (cells: SheetEntries["cells"]): Record<string, unknown> =>
  Object.fromEntries(
    [...cells].flatMap(([address, fields]) =>
      Object.entries(fields).map(([name, value]) => [cellKey(address, name), value] as const),
    ),
  );

const mapsOf = (ydoc: Y.Doc) => ({
  props: (sheetId: string) => ydoc.getMap<unknown>(workbookSheetMapName(sheetId)),
  cells: (sheetId: string) => ydoc.getMap<unknown>(workbookCellsMapName(sheetId)),
  charts: ydoc.getMap<unknown>(workbookRootNames.charts),
  namedRanges: ydoc.getMap<unknown>(workbookRootNames.namedRanges),
});

const wroteSheet = ({ props, cells }: ReturnType<typeof mapsOf>, sheetId: string): Wrote => [
  ...wroteMap(props(sheetId)),
  ...wroteMap(cells(sheetId)),
];

/** `wrote` with each copy once, as far as it got. */
const compact = (wrote: Wrote): Wrote => {
  const writers = new Map<number, number>();
  for (let index = 0; index < wrote.length; index += 2) {
    const [client, clock] = [wrote[index]!, wrote[index + 1]!];
    writers.set(client, Math.max(writers.get(client) ?? 0, clock));
  }
  return [...writers].flat();
};

const entryChanges = (
  before: ReadonlyMap<string, unknown>,
  after: ReadonlyMap<string, unknown>,
  isWithSheet: (id: string, value: unknown) => boolean,
): ReadonlyArray<EntryChange> =>
  [...new Set([...before.keys(), ...after.keys()])].flatMap((id): ReadonlyArray<EntryChange> => {
    const [was, is] = [before.get(id), after.get(id)];
    if (sameValue(was, is)) return [];
    const change = {
      id,
      ...(was === undefined ? {} : { before: was }),
      ...(is === undefined ? {} : { after: is }),
    };
    return [is === undefined && isWithSheet(id, was) ? { ...change, isWithSheet: true } : change];
  });

/** The changes between two states of a workbook. `wrote` says who had written on each sheet that is gone. */
const changesBetween = (
  before: WorkbookEntries,
  after: WorkbookEntries,
  wrote: ReadonlyMap<string, Wrote>,
  ops: ReadonlyArray<unknown>,
): SpaceWorkbookChanges["workbook"] => {
  const sheets: Array<SheetStep> = [];
  const cells: Record<string, ReadonlyArray<readonly [string, Fields, Fields]>> = {};
  for (const [id, sheet] of after.sheets) {
    const was = before.sheets.get(id);
    if (was === undefined) {
      const step: RunStep = { kind: "added", before: {}, after: sheet.props };
      sheets.push({ id, step, cellsMark: cellsMark(sheet) });
      continue;
    }
    const step = changeBetween(was.props, sheet.props);
    if (step !== null) sheets.push({ id, step });
    const changed = [...new Set([...was.cells.keys(), ...sheet.cells.keys()])].flatMap(
      (address) => {
        const change = changeBetween(was.cells.get(address) ?? {}, sheet.cells.get(address) ?? {});
        return change === null ? [] : [[address, change.before, change.after] as const];
      },
    );
    if (changed.length > 0) cells[id] = changed;
  }
  const deleted = new Set<string>();
  for (const [id, sheet] of before.sheets) {
    if (after.sheets.has(id)) continue;
    deleted.add(id);
    sheets.push({
      id,
      step: {
        kind: "deleted",
        before: sheet.props,
        after: {},
        wrote: { sheet: wrote.get(id) ?? [] },
      },
      cells: cellEntries(sheet.cells),
    });
  }
  const removed = new Set(
    ops.flatMap((op) =>
      isPlainSheetRecord(op) && op["op"] === "remove_named_range"
        ? [String(op["name"]).toLowerCase()]
        : [],
    ),
  );
  const order = { before: [...before.sheets.keys()], after: [...after.sheets.keys()] };
  const isOrdered = order.before.every((id, index) => order.after[index] === id);
  return {
    sheets,
    cells,
    charts: entryChanges(before.charts, after.charts, (_id, chart) =>
      deleted.has(sheetIdOfChart(chart) ?? ""),
    ),
    namedRanges: entryChanges(
      before.namedRanges,
      after.namedRanges,
      (id) => deleted.size > 0 && !removed.has(id.slice(id.indexOf(":") + 1)),
    ),
    order: isOrdered ? null : order,
  };
};

/** The parts of a sheet's own entries a step changed. */
const layoutChanged = ({ id, step }: SheetStep): ReadonlyArray<string> => {
  const names = Object.keys({ ...step.before, ...step.after });
  const has = (isOne: (name: string) => boolean) => step.kind === "added" || names.some(isOne);
  return [
    ...(has((name) => name.startsWith("frozen")) ? [workbookPart.freeze(id)] : []),
    ...(has((name) => name.startsWith(widthPrefix)) ? [workbookPart.widths(id)] : []),
    ...(has((name) => name.startsWith(heightPrefix)) ? [workbookPart.heights(id)] : []),
  ];
};

/** The parts a call's changes are of. Of a sheet it only changed, the agent must read all again. */
const partsChanged = ({
  sheets,
  charts,
  namedRanges,
}: SpaceWorkbookChanges["workbook"]): ReadonlyArray<string> => [
  ...sheets.map(({ id }) => workbookPart.sheet(id)),
  ...sheets.flatMap(layoutChanged),
  ...sheets.flatMap(({ id, step }) => (step.kind === "added" ? [workbookPart.wholeSheet(id)] : [])),
  ...charts.map(({ id }) => workbookPart.chart(id)),
  ...namedRanges.map(({ id }) => workbookPart.namedRange(id)),
];

/**
 * Applies an agent's operations and title: all of it, or nothing and why.
 * Throws on a document that does not read as a workbook.
 */
export const applySpaceWorkbookOps = (
  { title, update }: SpaceDocState,
  request: { readonly sheetOps: ReadonlyArray<unknown>; readonly title?: string | undefined },
  seen: SpaceDocSeen,
): SpaceOpsAnswer<SpaceWorkbookChanges> => {
  const problems: Array<SpaceOpProblem> = [];
  const { next, problem } = nextTitle(title, request.title, seen.title, "workbook");
  if (problem !== null) problems.push(problem);
  const ydoc = decodeYDocFromUpdate(update);
  try {
    const before = workbookEntries(ydoc);
    const maps = mapsOf(ydoc);
    // Whether anybody else wrote on a sheet tells later if deleting it is the run's own affair.
    const wrote = new Map(
      request.sheetOps.flatMap((op) => {
        const id = isPlainSheetRecord(op) && op["op"] === "delete_sheet" ? op["sheetId"] : null;
        return typeof id === "string" && before.sheets.has(id)
          ? [[id, compact(wroteSheet(maps, id))] as const]
          : [];
      }),
    );
    const answers: Array<WorkbookOpsAnswer> = [];
    const change = updateOfTransaction(ydoc, () => {
      answers.push(applyWorkbookOps(ydoc, before, request.sheetOps, seen.parts));
    });
    const [answer] = answers;
    if (answer?.ok === false) problems.push(...answer.problems);
    if (answer?.ok !== true || problems.length > 0) return { ok: false, problems };
    if (isOverCapacity(ydoc, update)) return { ok: false, problems: [fullProblem("workbook")] };

    const after = workbookEntries(ydoc);
    const workbook = changesBetween(before, after, wrote, answer.ops);
    const order = workbookPart.order();
    const isInOrder = workbookPartMark(before, order) === workbookPartMark(after, order);
    const cellParts = [
      // One it left as it was may still be there, which the agent can't tell from the operation.
      ...workbookPartsOf(answer.ops.filter(isPlainSheetRecord)).emptied.filter(
        (part) => readWorkbookPart(part).kind === "cell",
      ),
      ...Object.entries(workbook.cells).flatMap(([id, cells]) =>
        cells.map(([address]) => workbookPart.cell(id, address)),
      ),
      ...workbook.sheets.flatMap(({ id, step }) =>
        step.kind === "added"
          ? [...(after.sheets.get(id)?.cells.keys() ?? [])].map((at) => workbookPart.cell(id, at))
          : [],
      ),
    ];
    const marked = (parts: ReadonlyArray<string>) =>
      [...new Set(parts)].flatMap((part) => {
        const mark = workbookPartMark(after, part);
        const was = workbookPartMark(before, part);
        // Never one the agent had not read as it was, or it would not learn what others did.
        const isKnown = was === null || seen.parts.get(part) === was;
        return mark !== null && isKnown ? [{ id: part, mark }] : [];
      });
    return {
      ok: true,
      changes: {
        version: 1,
        title: next === title ? null : { before: title, after: next },
        copy: ydoc.clientID,
        workbook,
        names: Object.fromEntries(
          [...before.sheets, ...after.sheets].flatMap(([id, { props }]) =>
            typeof props["name"] === "string" ? [[id, props["name"]]] : [],
          ),
        ),
        ids: answer.ids,
        written: [
          ...marked([...partsChanged(workbook), ...(isInOrder ? [] : [order])]),
          // Those with a mark alone count, or cells it left blank would crowd out the ones it wrote.
          ...marked(cellParts).slice(0, maxCellsWritten),
        ],
      },
      change,
      stateVector: Y.encodeStateVector(ydoc),
    };
  } finally {
    ydoc.destroy();
  }
};

/** What a run did to a sheet, a cell or a chart, and what that was before. */
export interface SpaceWorkbookMark {
  readonly sheetId: string;
  readonly cell: string | null;
  readonly chartId: string | null;
  readonly kind: "added" | "changed" | "moved" | "removed";
  readonly before: SpaceWorkbookBefore | null;
}

const cellPartKey = (sheetId: string, address: string) => workbookPart.cell(sheetId, address);

const fieldOf = (value: unknown): Fields => (value === undefined ? {} : { value });

const entrySteps = (changes: ReadonlyArray<ReadonlyArray<EntryChange>>) => {
  const all = changes.flatMap((each, at) =>
    each.map((change) => {
      const step: RunStep = {
        kind: "changed",
        before: fieldOf(change.before),
        after: fieldOf(change.after),
      };
      return { at, step, change };
    }),
  );
  return groupedBy(all, ({ change }) => change.id);
};

/** The steps of each cell, by its part's name. */
const cellSteps = (calls: ReadonlyArray<SpaceWorkbookChanges>) => {
  const all = calls.flatMap(({ workbook }, at) =>
    Object.entries(workbook.cells).flatMap(([sheetId, cells]) =>
      cells.map(([address, before, after]) => {
        const step: RunStep = { kind: "changed", before, after };
        return { at, step, sheetId, address };
      }),
    ),
  );
  return groupedBy(all, ({ sheetId, address }) => cellPartKey(sheetId, address));
};

const sheetSteps = (calls: ReadonlyArray<SpaceWorkbookChanges>) =>
  groupedBy(
    calls.flatMap(({ workbook }, at) => workbook.sheets.map((sheet) => ({ ...sheet, at }))),
    ({ id }) => id,
  );

/** What a run's calls changed, all in all. */
export const shownSpaceWorkbookChanges = (
  calls: ReadonlyArray<SpaceWorkbookChanges>,
): {
  readonly summary: SpaceWorkbookRunSummary;
  readonly marks: ReadonlyArray<SpaceWorkbookMark>;
} => {
  const { summary, marks } = deedsOf(calls);
  return { summary, marks: marks.slice(0, maxMarks) };
};

const deedsOf = (calls: ReadonlyArray<SpaceWorkbookChanges>) => {
  const own = new Set(calls.map(({ copy }) => copy));
  const names = [...new Map(calls.flatMap((call) => Object.entries(call.names))).entries()].map(
    ([sheetId, name]) => ({ sheetId, name }),
  );
  const summary = {
    cells: 0,
    added: 0,
    changed: 0,
    moved: 0,
    removed: 0,
    charts: 0,
    namedRanges: 0,
  };
  const marks: Array<SpaceWorkbookMark> = [];
  /** The sheets whose cells are part of a larger change: all of the sheet came or went. */
  const whole = new Set<string>();
  const bySheet = sheetSteps(calls);
  const moved = movedBy(calls.map(({ workbook }) => workbook.order));
  for (const sheetId of new Set([...bySheet.keys(), ...moved])) {
    const steps = (bySheet.get(sheetId) ?? []).map(({ step }) => step);
    const deed = deedOf(steps, own);
    const mark = { sheetId, cell: null, chartId: null };
    if (steps.at(-1)?.kind === "deleted") {
      whole.add(sheetId);
      if (deed === null) continue;
      const { name } = deed.before;
      summary.removed += 1;
      const before = typeof name === "string" ? { name } : null;
      marks.push({ ...mark, kind: "removed", before });
    } else if (deed?.kind === "added") {
      whole.add(sheetId);
      summary.added += 1;
      marks.push({ ...mark, kind: "added", before: null });
    } else if (deed !== null) {
      const { name } = deed.before;
      summary.changed += 1;
      const before = typeof name === "string" ? { name } : null;
      marks.push({ ...mark, kind: "changed", before });
    } else if (moved.has(sheetId)) {
      summary.moved += 1;
      marks.push({ ...mark, kind: "moved", before: null });
    }
  }
  for (const each of cellSteps(calls).values()) {
    const { sheetId, address } = each[0]!;
    const deed = whole.has(sheetId)
      ? null
      : deedOf(
          each.map(({ step }) => step),
          own,
        );
    if (deed === null) continue;
    summary.cells += 1;
    const { input } = deed.before;
    const isTyped = "input" in deed.before;
    const text = typeof input === "string" ? idRefsToSheetNames(input, names).formula : "";
    marks.push({
      sheetId,
      cell: address,
      chartId: null,
      kind: "changed",
      before: isTyped ? { input: text } : null,
    });
  }
  for (const [chartId, each] of entrySteps(calls.map(({ workbook }) => workbook.charts))) {
    const deed = deedOf(
      each.map(({ step }) => step),
      own,
    );
    if (deed === null || each.at(-1)?.change.isWithSheet === true) continue;
    summary.charts += 1;
    const last = each.at(-1)!.change;
    const sheetId = sheetIdOfChart(last.after ?? last.before);
    const kind =
      last.after === undefined
        ? "removed"
        : each[0]?.change.before === undefined
          ? "added"
          : "changed";
    if (sheetId !== null) marks.push({ sheetId, cell: null, chartId, kind, before: null });
  }
  for (const each of entrySteps(calls.map(({ workbook }) => workbook.namedRanges)).values()) {
    const deed = deedOf(
      each.map(({ step }) => step),
      own,
    );
    if (deed !== null && each.at(-1)?.change.isWithSheet !== true) summary.namedRanges += 1;
  }
  const renamed = isRenamedBy(calls.map(({ title }) => title));
  return { summary: { kind: "sheets", ...summary, renamed } as const, marks };
};

/** What a taken back run makes of the workbook, before it is written. */
interface Rewrite {
  /** The sheets that go, and those that come back with all that was on them. */
  readonly removed: Set<string>;
  readonly restored: Map<string, { readonly props: Fields; readonly cells: Map<string, Fields> }>;
  readonly props: Map<string, Fields>;
  /** By sheet, then address. */
  readonly cells: Map<string, Map<string, Fields>>;
  readonly charts: Map<string, unknown>;
  readonly namedRanges: Map<string, unknown>;
}

const setFields = (
  map: Y.Map<unknown>,
  was: Fields,
  is: Fields,
  keyOf: (name: string) => string = (name) => name,
) => {
  for (const name of new Set([...Object.keys(was), ...Object.keys(is)])) {
    const value = is[name];
    if (!sameValue(was[name], value)) {
      setEntry(map, keyOf(name), isPlainValue(value) ? value : undefined);
    }
  }
};

const clear = (map: Y.Map<unknown>) => {
  // Deleting inside a transaction keeps the entry Yjs iterates over.
  for (const key of map.keys()) map.delete(key);
};

const cellCount = (sheets: Iterable<SheetEntries>) =>
  [...sheets].reduce((sum, { cells }) => sum + cells.size, 0);

const wasAdded = (made: ReadonlyArray<StepMade> | undefined) =>
  made?.some(({ step }) => step.kind === "added") === true;

const writeBack = (
  ydoc: Y.Doc,
  before: WorkbookEntries,
  next: Rewrite,
  order: ReadonlyArray<string>,
) => {
  const maps = mapsOf(ydoc);
  for (const id of next.removed) {
    clear(maps.props(id));
    clear(maps.cells(id));
    maps.props(id).set(workbookSheetDeletedKey, true);
  }
  for (const [id, sheet] of next.restored) {
    const there = sheetEntries(ydoc, id);
    maps.props(id).delete(workbookSheetDeletedKey);
    setFields(maps.props(id), there.props, sheet.props);
    for (const [address, fields] of sheet.cells) {
      setFields(maps.cells(id), there.cells.get(address) ?? {}, fields, (name) =>
        cellKey(address, name),
      );
    }
  }
  for (const [id, props] of next.props) {
    setFields(maps.props(id), before.sheets.get(id)?.props ?? {}, props);
  }
  for (const [id, cells] of next.cells) {
    for (const [address, fields] of cells) {
      const was = before.sheets.get(id)?.cells.get(address) ?? {};
      setFields(maps.cells(id), was, fields, (name) => cellKey(address, name));
    }
  }
  const chartOrder = ydoc.getArray<unknown>(workbookRootNames.chartOrder);
  for (const [id, chart] of next.charts) {
    setEntry(maps.charts, id, isPlainValue(chart) ? chart : undefined);
    const at = chartOrder.toArray().indexOf(id);
    if (chart === undefined && at >= 0) chartOrder.delete(at, 1);
    if (chart !== undefined && at < 0) chartOrder.push([id]);
  }
  for (const [key, range] of next.namedRanges) {
    setEntry(maps.namedRanges, key, isPlainValue(range) ? range : undefined);
  }
  writeIdOrder(ydoc.getArray<unknown>(workbookRootNames.sheetOrder), order);
};

/** The ids a Y.Array of them lists, each once. */
const listedIds = (order: Y.Array<unknown>): ReadonlyArray<string> => [
  ...new Set(order.toArray().filter((id) => typeof id === "string")),
];

/**
 * Takes back what a run's `calls` changed, oldest first, wherever nobody
 * wrote the same since, be it what the run had left there. A sheet someone
 * deleted since stays deleted. Throws on a document that does not read as a
 * workbook.
 */
export const takeBackSpaceWorkbookRun = (
  { title, update }: SpaceDocState,
  calls: ReadonlyArray<SpaceCallMade<SpaceWorkbookChanges>>,
  copies: SpaceAgentCopies,
): SpaceTakenBack<SpaceWorkbookMark> => {
  const changes = calls.map((call) => call.changes);
  const titles = changes.map((call) => call.title);
  const backTitle = takeBackTitle(title, titles);
  const editorsSince = editorsSinceCalls(
    calls.map(({ stateVector }) => stateVector),
    copies,
  );
  const people = (editors: Editors) => peopleOf(editors, copies);
  const cellsMade = cellSteps(changes);
  const sheetsMade = sheetSteps(changes);
  const chartsMade = entrySteps(changes.map(({ workbook }) => workbook.charts));
  const rangesMade = entrySteps(changes.map(({ workbook }) => workbook.namedRanges));

  const ydoc = decodeYDocFromUpdate(update);
  try {
    const before = workbookEntries(ydoc);
    const maps = mapsOf(ydoc);
    const next: Rewrite = {
      removed: new Set(),
      restored: new Map(),
      props: new Map(),
      cells: new Map(),
      charts: new Map(),
      namedRanges: new Map(),
    };
    const cellNow = (sheetId: string, address: string) =>
      next.cells.get(sheetId)?.get(address) ?? before.sheets.get(sheetId)?.cells.get(address) ?? {};

    const cellsBack = new Map<string, ThingTakenBack>();
    for (const [part, made] of cellsMade) {
      const { sheetId, address } = made[0]!;
      const sheet = before.sheets.get(sheetId);
      if (sheet === undefined) continue;
      const map = maps.cells(sheetId);
      cellsBack.set(
        part,
        takeBackThing(sheet.cells.get(address) ?? {}, made, {
          wroteNow: (name) => wroteEntry(map, cellKey(address, name)),
          editorsSince,
          copies,
        }),
      );
    }
    const entriesBack = (
      made: ReturnType<typeof entrySteps>,
      now: ReadonlyMap<string, unknown>,
      map: Y.Map<unknown>,
    ) =>
      new Map(
        [...made].map(([id, steps]) => {
          const back = takeBackThing(fieldOf(now.get(id)), steps, {
            wroteNow: () => wroteEntry(map, id),
            editorsSince,
            copies,
          });
          return [id, back] as const;
        }),
      );
    const chartsBack = entriesBack(chartsMade, before.charts, maps.charts);
    const rangesBack = entriesBack(rangesMade, before.namedRanges, maps.namedRanges);

    const isRunsSheet = (id: string) => wasAdded(sheetsMade.get(id));
    const sheetsBack = new Map<string, ThingTakenBack>();
    const isAnyBack = () =>
      [...sheetsBack].some(([id, { fields }]) => fields !== null && !before.sheets.has(id));
    /** Whose work is on a sheet the run added, or counts on it from elsewhere. */
    const editsOn = (sheetId: string, at: number): ReadonlyArray<Editors> => {
      const editors: Array<Editors> = [];
      const note = (wrote: Wrote) => {
        const since = editorsSince(wrote, at);
        if (since === null || isByPeople(since, copies)) editors.push(people(since));
      };
      const sheet = before.sheets.get(sheetId);
      const wrote = wroteSheet(maps, sheetId);
      const since = editorsSince(wrote, at);
      if (since !== null) {
        if (isByPeople(since, copies)) editors.push(people(since));
      } else if (sheet === undefined) {
        // One the run deleted again: the record of that says who had written on it.
        const last = sheetsMade.get(sheetId)?.at(-1);
        if (last !== undefined && !isOnlyOwn(last.step, copies.own)) editors.push(null);
      } else {
        // Only what is on it tells then, and that only while the run wrote nothing more there.
        const mark = sheetsMade.get(sheetId)?.find(({ step }) => step.kind === "added")?.cellsMark;
        if (cellsMark(sheet) !== mark) editors.push(null);
      }
      if (sheet === undefined) return editors;
      // A workbook keeps a sheet, also when someone deleted every other.
      if (!isAnyBack() && [...before.sheets.keys()].every(isRunsSheet)) editors.push(null);
      for (const [id, chart] of before.charts) {
        const isPutBack = chartsBack.get(id)?.fields?.["value"] === undefined && chartsBack.has(id);
        if (sheetIdOfChart(chart) === sheetId && !isPutBack) note(wroteEntry(maps.charts, id));
      }
      for (const [key, range] of before.namedRanges) {
        const isPutBack = rangesBack.has(key) && rangesBack.get(key)?.outcome !== "kept";
        if (isPutBack) continue;
        if (isScopedTo(key, sheetId) || refersToSheet(formulaOf(range), sheetId)) {
          note(wroteEntry(maps.namedRanges, key));
        }
      }
      for (const [id, { cells }] of before.sheets) {
        if (id === sheetId) continue;
        for (const [address, now] of cells) {
          const back = cellsBack.get(cellPartKey(id, address));
          const input = (back?.fields ?? now)["input"];
          if (typeof input === "string" && refersToSheet(input, sheetId)) {
            note(wroteEntry(maps.cells(id), cellKey(address, "input")));
          }
        }
      }
      return editors;
    };

    // Those that come back first: a sheet the run added may go once another one is there again.
    const isThere = ([id]: readonly [string, unknown]) => before.sheets.has(id);
    const goneFirst = [
      ...[...sheetsMade].filter((each) => !isThere(each)),
      ...[...sheetsMade].filter(isThere),
    ];
    for (const [id, made] of goneFirst) {
      const sheet = before.sheets.get(id);
      const props = maps.props(id);
      const last = made.at(-1)!;
      if (sheet === undefined && last.step.kind === "deleted") {
        const deleted = editorsSince(wroteEntry(props, workbookSheetDeletedKey), last.at);
        // Someone deleted it at the same time: it stays so.
        if (isByPeople(deleted, copies)) continue;
      }
      sheetsBack.set(
        id,
        takeBackThing(sheet?.props ?? null, made, {
          wroteNow: (name) => wroteEntry(props, name),
          editorsSince,
          copies,
          touchedSince: (at) => editsOn(id, at),
          isWhole: false,
        }),
      );
    }

    let restored = 0;
    let removed = 0;
    let kept = 0;
    let gone = 0;
    const editors: Array<Editors> = [];
    const held = new Set<string>();
    const keep = (part: string, by: ReadonlyArray<Editors>) => {
      kept += 1;
      editors.push(...by);
      held.add(part);
    };
    /** The sheets that stay all as they are, as someone's own by now. */
    const whole = new Set<string>();
    const goneSheets = new Set<string>();

    for (const [id, made] of sheetsMade) {
      const now = before.sheets.get(id);
      const back = sheetsBack.get(id);
      if (back === undefined || (now === undefined && back.fields === null)) {
        if (!wasAdded(made)) goneSheets.add(id);
      } else if (now === undefined) {
        const last = made.at(-1)!;
        // What someone typed there while it was deleted is newer than what it held.
        const there = sheetEntries(ydoc, id);
        const cells = new Map<string, Fields>(cellsByAddress(Object.entries(last.cells ?? {})));
        for (const [address, fields] of there.cells) {
          cells.set(address, { ...cells.get(address), ...fields });
        }
        next.restored.set(id, { props: { ...back.fields, ...there.props }, cells });
        restored += 1;
      } else if (back.isAddedKept) {
        whole.add(id);
        keep(workbookPart.sheet(id), back.editors);
      } else if (back.fields === null) {
        next.removed.add(id);
        removed += 1;
      } else {
        if (back.isPutBack) {
          next.props.set(id, back.fields);
          restored += 1;
        }
        if (back.outcome === "kept") keep(workbookPart.sheet(id), back.editors);
      }
    }

    for (const [part, made] of cellsMade) {
      const { sheetId, address } = made[0]!;
      if (next.removed.has(sheetId) || whole.has(sheetId)) continue;
      const comesBack = next.restored.get(sheetId);
      if (comesBack !== undefined) {
        // It comes back with the sheet, as it was before the run where only the run wrote it.
        const map = maps.cells(sheetId);
        const back = takeBackThing(comesBack.cells.get(address) ?? {}, made, {
          wroteNow: (name) => wroteEntry(map, cellKey(address, name)),
          editorsSince,
          copies,
        });
        comesBack.cells.set(address, back.fields ?? {});
        continue;
      }
      const back = cellsBack.get(part);
      if (back === undefined) {
        if (!wasAdded(sheetsMade.get(sheetId))) goneSheets.add(sheetId);
      } else if (back.outcome === "kept") {
        keep(part, back.editors);
      } else if (back.isPutBack) {
        const cells = next.cells.get(sheetId) ?? new Map<string, Fields>();
        next.cells.set(sheetId, cells.set(address, back.fields ?? {}));
        restored += 1;
      }
    }
    gone += goneSheets.size;

    const isLive = (sheetId: string | null) =>
      sheetId !== null &&
      (next.restored.has(sheetId) || (before.sheets.has(sheetId) && !next.removed.has(sheetId)));
    for (const [id, back] of chartsBack) {
      const change = chartsMade.get(id)!.at(-1)!.change;
      const value = back.fields?.["value"];
      const sheetId = sheetIdOfChart(before.charts.get(id) ?? value ?? change.before);
      if (sheetId !== null && whole.has(sheetId)) continue;
      if (back.outcome === "kept") {
        keep(workbookPart.chart(id), back.editors);
      } else if (change.isWithSheet === true) {
        // It comes back with its sheet, or not at all.
        const isBack = back.isPutBack && next.restored.has(sheetIdOfChart(value) ?? "");
        if (isBack) next.charts.set(id, value);
      } else if (back.isPutBack && (value === undefined || isLive(sheetIdOfChart(value)))) {
        next.charts.set(id, value);
        if (value === undefined) removed += 1;
        else restored += 1;
      }
    }
    for (const [key, back] of rangesBack) {
      if ([...whole].some((sheetId) => isScopedTo(key, sheetId))) continue;
      if (back.outcome === "kept") {
        keep(workbookPart.namedRange(key), back.editors);
      } else if (back.isPutBack) {
        const value = back.fields?.["value"];
        const isWithSheet = rangesMade.get(key)!.at(-1)!.change.isWithSheet === true;
        if (isWithSheet && next.restored.size === 0) continue;
        next.namedRanges.set(key, value);
        if (isWithSheet) continue;
        if (value === undefined) removed += 1;
        else restored += 1;
      }
    }

    // The sheets' order. An array of them is written whole by some moves, so who
    // wrote it says nothing by itself: a sheet must stand elsewhere than the run left it, too.
    const arrayNow = ydoc.getArray<unknown>(workbookRootNames.sheetOrder);
    const listed = listedIds(arrayNow);
    let order = listed.filter((id) => !next.removed.has(id));
    const settledPlaces = new Set<string>();
    const movedBack = new Set<string>();
    const moveHeld = new Map<string, Editors>();
    for (let at = changes.length - 1; at >= 0; at -= 1) {
      const { workbook } = changes[at]!;
      if (workbook.order === null) continue;
      const sinceMoved = idsMovedBetween(workbook.order.after, order);
      const ids = new Set<string>();
      for (const { id, step } of workbook.sheets) {
        if (step.kind === "deleted" && next.restored.has(id) && !order.includes(id)) ids.add(id);
      }
      for (const id of idsMovedBetween(workbook.order.before, workbook.order.after)) {
        if (!before.sheets.has(id) || next.removed.has(id)) continue;
        if (settledPlaces.has(id) || whole.has(id)) continue;
        const since = editorsSince(wrotePlace(arrayNow, id), at);
        if (
          sinceMoved.has(id) &&
          (movedBack.has(id) || since === null || isByPeople(since, copies))
        ) {
          settledPlaces.add(id);
          if (!movedBack.has(id)) moveHeld.set(id, people(since));
        } else {
          ids.add(id);
          movedBack.add(id);
        }
      }
      order = [...putBackIn(order, ids, workbook.order.before)];
    }
    const { summary: _summary, marks } = deedsOf(changes);
    const placesBack = idsPutElsewhere(listed, order, movedBack);
    const onlyMoved = new Set(
      marks.flatMap(({ kind, sheetId }) => (kind === "moved" ? [sheetId] : [])),
    );
    for (const id of onlyMoved) {
      const by = moveHeld.get(id);
      if (by !== undefined) keep(workbookPart.sheet(id), [by]);
      else if (placesBack.has(id)) restored += 1;
      else if (!before.sheets.has(id)) gone += 1;
    }

    const sheetCount = before.sheets.size + next.restored.size - next.removed.size;
    const cellsBefore = cellCount(before.sheets.values());
    const cellsAfter =
      cellsBefore +
      cellCount(next.restored.values()) -
      cellCount([...next.removed].map((id) => before.sheets.get(id)!)) +
      [...next.cells].reduce(
        (sum, [id, cells]) =>
          sum +
          [...cells.keys()].reduce(
            (count, address) =>
              count +
              (Object.keys(cellNow(id, address)).length > 0 ? 1 : 0) -
              (before.sheets.get(id)?.cells.has(address) === true ? 1 : 0),
            0,
          ),
        0,
      );
    const isTooLarge =
      (sheetCount > studioMaxSheets && sheetCount > before.sheets.size) ||
      (cellsAfter > studioMaxSheetCells && cellsAfter > cellsBefore);
    const isSame =
      next.removed.size + next.restored.size + next.props.size + next.cells.size === 0 &&
      next.charts.size + next.namedRanges.size === 0 &&
      sameValue(order, listed);
    const partOf = ({ sheetId, cell, chartId }: (typeof marks)[number]) =>
      cell !== null
        ? cellPartKey(sheetId, cell)
        : chartId !== null
          ? workbookPart.chart(chartId)
          : workbookPart.sheet(sheetId);
    // A chart someone deleted has no place to show, as a named range has none.
    const heldMarks = marks.filter(
      (mark) =>
        held.has(partOf(mark)) && (mark.chartId === null || before.charts.has(mark.chartId)),
    );
    return {
      change:
        isTooLarge || isSame
          ? null
          : updateOfTransaction(ydoc, () => writeBack(ydoc, before, next, order)),
      title: backTitle.title,
      renaming: !isRenamedBy(titles) ? null : backTitle.keeps ? "kept" : "restored",
      restored,
      removed,
      kept,
      editors,
      marks: heldMarks.slice(0, maxMarks),
      gone,
      unshown: held.size - new Set(heldMarks.map(partOf)).size,
      isTooLarge,
    };
  } finally {
    ydoc.destroy();
  }
};

/** The copies of the workbook that wrote in each of `parts` after `since`. */
export const readSpaceWorkbookEditors = (
  update: Uint8Array,
  parts: ReadonlyArray<string>,
  since: ReadonlyMap<number, number>,
): ReadonlyArray<ReadonlySet<number>> => {
  if (parts.length === 0) return [];
  const ydoc = decodeYDocFromUpdate(update);
  try {
    const maps = mapsOf(ydoc);
    const editorsSince = editorsSinceCalls([since], { own: new Set(), undone: new Set() });
    const wroteProps = (sheetId: string, isOne: (key: string) => boolean): Wrote => {
      const props = maps.props(sheetId);
      return [...props.keys()].filter(isOne).flatMap((key) => wroteEntry(props, key));
    };
    /** Who put each sheet where it is, and who deleted any. */
    const wroteOrder = (): Wrote => {
      const order = ydoc.getArray<unknown>(workbookRootNames.sheetOrder);
      const deleted = [...ydoc.share.keys()].filter(isWorkbookSheetMapName);
      return [
        ...listedIds(order).flatMap((id) => wrotePlace(order, id)),
        ...deleted.flatMap((name) => wroteEntry(ydoc.getMap(name), workbookSheetDeletedKey)),
      ];
    };
    const wroteWithSheet = (sheetId: string): Wrote => {
      const props = Object.fromEntries(maps.props(sheetId));
      return [
        ...[...maps.charts]
          .filter(([, chart]) => sheetIdOfChart(chart) === sheetId)
          .flatMap(([id]) => wroteEntry(maps.charts, id)),
        ...namedRangesWith(maps.namedRanges, sheetId, props).flatMap(([key]) =>
          wroteEntry(maps.namedRanges, key),
        ),
      ];
    };
    const wroteOf = (part: string): Wrote => {
      const { kind, id, address } = readWorkbookPart(part);
      switch (kind) {
        case "cell":
          return cellProperties.flatMap(({ name }) =>
            wroteEntry(maps.cells(id), cellKey(address ?? "", name)),
          );
        case "sheet":
          return wroteEntry(maps.props(id), "name");
        case "freeze":
          return wroteProps(id, (key) => key === "frozenRows" || key === "frozenCols");
        case "widths":
          return wroteProps(id, (key) => key.startsWith(widthPrefix));
        case "heights":
          return wroteProps(id, (key) => key.startsWith(heightPrefix));
        case "order":
          return wroteOrder();
        case "all":
          return [...wroteSheet(maps, id), ...wroteWithSheet(id)];
        case "chart":
          return wroteEntry(maps.charts, id);
        case "range":
          return wroteEntry(maps.namedRanges, id);
        default:
          return [];
      }
    };
    return parts.map((part) => editorsSince(wroteOf(part), 0) ?? new Set<number>());
  } finally {
    ydoc.destroy();
  }
};

export { workbookPartsOf } from "./spaceWorkbookOps.ts";
export {
  readSpaceWorkbook,
  type SpaceWorkbookPage,
  spaceWorkbookPage,
  type SpaceWorkbookRead,
  wholeSheetMark,
  workbookPart,
  workbookPartMark,
} from "./spaceWorkbookState.ts";
