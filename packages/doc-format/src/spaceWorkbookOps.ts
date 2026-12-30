import {
  isPlainSheetRecord,
  isSafeSheetId,
  parseA1Ref,
  type StudioSheetPatchApplyResult,
} from "@zeke/shared/studioSheets";
import type * as Y from "yjs";
import { randomUuid } from "./randomUuid.ts";
import type { SpaceOpProblem } from "./spaceAgentCalls.ts";
import {
  readWorkbookPart,
  type WorkbookEntries,
  workbookPart,
  workbookPartMark,
} from "./spaceWorkbookState.ts";
import { applyUntrustedWorkbookPatchOpsToYDoc } from "./workbookYjs.ts";

/**
 * An agent's edits of a Space's workbook: a private workbook's patch
 * operations, with what others wrote kept safe from them. What an operation
 * writes over must be as the agent read it, new sheets and charts get random
 * ids, and a refusal never says what is in the workbook.
 */

const maxProblems = 20;
const maxNamed = 8;
const maxChangedIds = 200;

type Op = Readonly<Record<string, unknown>>;

const shown = (value: unknown): string => {
  const text = JSON.stringify(value) ?? "nothing";
  return text.length > 60 ? `${text.slice(0, 60)}…` : text;
};

/** A part in words an agent knows it by. */
const said = (part: string): string => {
  const { kind, id, address } = readWorkbookPart(part);
  if (address !== null) return `${address} of sheet ${shown(id)}`;
  if (kind === "range") return `the named range ${shown(id.slice(id.indexOf(":") + 1))}`;
  if (kind === "order") return "the order of the sheets";
  const what = {
    chart: "chart",
    freeze: "the frozen rows and columns of sheet",
    widths: "the column widths of sheet",
    heights: "the row heights of sheet",
  }[kind];
  return `${what ?? "sheet"} ${shown(id)}`;
};

const rangeKeyOf = (op: Op): string =>
  `${typeof op["scopeSheetId"] === "string" ? op["scopeSheetId"] : "*"}:${String(op["name"]).toLowerCase()}`;

/** What of the workbook as it was an operation writes over or deletes. */
const partsWritten = (op: Op): ReadonlyArray<string> => {
  const { sheetId, chartId, chart } = op;
  const ofSheet = (partOf: (id: string) => string) =>
    typeof sheetId === "string" ? [partOf(sheetId)] : [];
  const cell = (address: unknown) => {
    const at = typeof address === "string" ? parseA1Ref(address) : null;
    return at === null || typeof sheetId !== "string"
      ? []
      : [workbookPart.cell(sheetId, at.canonical)];
  };
  switch (op["op"]) {
    case "set_cell":
      return cell(op["cell"]);
    case "set_cells":
      return isPlainSheetRecord(op["cells"]) ? Object.keys(op["cells"]).flatMap(cell) : [];
    case "rename_sheet":
      return ofSheet(workbookPart.sheet);
    case "delete_sheet":
      return ofSheet(workbookPart.wholeSheet);
    case "set_freeze":
      return ofSheet(workbookPart.freeze);
    case "set_column_width":
      return ofSheet(workbookPart.widths);
    case "set_row_height":
      return ofSheet(workbookPart.heights);
    case "reorder_sheets":
      return [workbookPart.order()];
    case "set_named_range":
    case "remove_named_range":
      return [workbookPart.namedRange(rangeKeyOf(op))];
    case "upsert_sheet_chart":
      return isPlainSheetRecord(chart) && typeof chart["id"] === "string"
        ? [workbookPart.chart(chart["id"])]
        : [];
    case "remove_sheet_chart":
      return typeof chartId === "string" ? [workbookPart.chart(chartId)] : [];
    default:
      return [];
  }
};

/** Whether a cell may be blank after it, by the rules of `applySingleCellPatch`. */
const isEmpty = (cell: unknown) => !isPlainSheetRecord(cell) || (cell["input"] ?? "") === "";

const partsOfSheet = (sheetId: string): ReadonlyArray<string> => [
  workbookPart.sheet(sheetId),
  workbookPart.freeze(sheetId),
  workbookPart.widths(sheetId),
  workbookPart.heights(sheetId),
];

/**
 * What operations an agent sent are of, by the ids it sent: the parts they write over, and of
 * those the ones that may be there no more after it.
 */
export const workbookPartsOf = (
  ops: ReadonlyArray<Op>,
): { readonly named: ReadonlyArray<string>; readonly emptied: ReadonlyArray<string> } => {
  const emptied = ops.flatMap((op) => {
    switch (op["op"]) {
      case "set_cell":
        return isEmpty(op) ? partsWritten(op) : [];
      case "set_cells": {
        const cells = isPlainSheetRecord(op["cells"]) ? op["cells"] : {};
        const empty = Object.entries(cells).filter(([, cell]) => isEmpty(cell));
        return partsWritten({ ...op, cells: Object.fromEntries(empty) });
      }
      case "delete_sheet":
        return [
          ...partsWritten(op),
          ...(typeof op["sheetId"] === "string" ? partsOfSheet(op["sheetId"]) : []),
        ];
      case "remove_named_range":
      case "remove_sheet_chart":
        return partsWritten(op);
      default:
        return [];
    }
  });
  return { named: ops.flatMap(partsWritten), emptied };
};

/**
 * `ops` with a random id for each sheet and chart they add, and `ids` from those the agent made up.
 * A chart it read is never one it adds: if that is gone, someone deleted it since.
 */
const withOwnIds = (
  ops: ReadonlyArray<unknown>,
  { sheets, charts }: WorkbookEntries,
  seen: ReadonlyMap<string, string>,
): {
  readonly ops: ReadonlyArray<unknown>;
  readonly ids: ReadonlyMap<string, string>;
  readonly problems: ReadonlyArray<SpaceOpProblem>;
} => {
  const ids = new Map<string, string>();
  const problems: Array<SpaceOpProblem> = [];
  const real = (id: unknown): unknown => (typeof id === "string" ? (ids.get(id) ?? id) : id);
  const mapped = ops.map((op, index): unknown => {
    if (!isPlainSheetRecord(op)) return op;
    const next: Record<string, unknown> = { ...op };
    if (op["op"] === "add_sheet") {
      const given = op["sheetId"];
      const id = randomUuid();
      if (given !== undefined) {
        if (!isSafeSheetId(given) || ids.has(given) || sheets.has(given)) {
          const message = `sheetId ${shown(given)} is taken or not a plain id. Leave it out, or make up another.`;
          problems.push({ index, op: "add_sheet", code: "invalid_payload", message });
        } else {
          ids.set(given, id);
        }
      }
      next["sheetId"] = id;
      return next;
    }
    for (const name of ["sheetId", "scopeSheetId", "chartId"]) {
      if (name in op) next[name] = real(op[name]);
    }
    if (Array.isArray(op["sheetIds"])) next["sheetIds"] = op["sheetIds"].map(real);
    const { chart } = op;
    if (op["op"] === "upsert_sheet_chart" && isPlainSheetRecord(chart)) {
      const given = chart["id"];
      if (
        typeof given === "string" &&
        !ids.has(given) &&
        !charts.has(given) &&
        !seen.has(workbookPart.chart(given))
      ) {
        ids.set(given, `chart-${randomUuid()}`);
      }
      next["chart"] = {
        ...chart,
        id: given === undefined ? `chart-${randomUuid()}` : real(given),
        sheetId: real(chart["sheetId"]),
      };
    }
    return next;
  });
  return { ops: mapped, ids, problems };
};

const names = (parts: ReadonlyArray<string>) => {
  const more = parts.length - maxNamed;
  return `${parts.slice(0, maxNamed).map(said).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
};
const again = (count: number) =>
  `Read ${count === 1 ? "it" : "them"} again, keep what others wrote, and if your change still makes sense, send it again.`;

/** Why `op` may not write over what it does: someone changed that, or the agent never read it. */
const conflictOf = (
  op: Op,
  entries: WorkbookEntries,
  seen: ReadonlyMap<string, string>,
): Pick<SpaceOpProblem, "code" | "message" | "changedIds"> | null => {
  const changed: Array<string> = [];
  const unread: Array<string> = [];
  for (const part of partsWritten(op)) {
    const is = workbookPartMark(entries, part);
    const was = seen.get(part);
    if (was === undefined ? is === null : was === is) continue;
    (was === undefined ? unread : changed).push(part);
  }
  if (changed.length > 0) {
    return {
      code: "version_conflict",
      message: `${names(changed)} changed since you read ${changed.length === 1 ? "it" : "them"}. ${again(changed.length)}`,
      changedIds: changed.slice(0, maxChangedIds),
    };
  }
  if (unread.length > 0) {
    return {
      code: "version_conflict",
      message: `There is no record of you reading ${names(unread)}. ${again(unread.length)}`,
    };
  }
  return null;
};

/** A refusal of Studio's own rules, without what it may say of cells and sheets nobody asked about. */
const refusalOf = (
  { code, message }: Extract<StudioSheetPatchApplyResult, { ok: false }>,
  ops: ReadonlyArray<unknown>,
): SpaceOpProblem => {
  const at = /^sheetOps\[(\d+)\]/.exec(message)?.[1];
  const index = at === undefined ? null : Number(at);
  const op = index === null ? undefined : ops[index];
  const name =
    isPlainSheetRecord(op) && typeof op["op"] === "string" ? op["op"].slice(0, 60) : null;
  return {
    index,
    op: name,
    code,
    message: message.includes(" caused ")
      ? "A formula that names this sheet would get too long. Nothing was changed."
      : message.slice(0, 500),
  };
};

export type WorkbookOpsAnswer =
  | {
      readonly ok: true;
      readonly ids: Readonly<Record<string, string>>;
      /** The operations as they were applied, with the ids of the workbook. */
      readonly ops: ReadonlyArray<unknown>;
    }
  | { readonly ok: false; readonly problems: ReadonlyArray<SpaceOpProblem> };

/** Applies `ops` to the workbook `ydoc` holds: all of them, or none and why. */
export const applyWorkbookOps = (
  ydoc: Y.Doc,
  entries: WorkbookEntries,
  ops: ReadonlyArray<unknown>,
  seen: ReadonlyMap<string, string>,
): WorkbookOpsAnswer => {
  const own = withOwnIds(ops, entries, seen);
  const problems = [...own.problems];
  const added = new Set(own.ids.values());
  for (const [index, op] of own.ops.entries()) {
    if (problems.length >= maxProblems) break;
    if (!isPlainSheetRecord(op)) continue;
    const name = typeof op["op"] === "string" ? op["op"].slice(0, 60) : null;
    const { sheetId } = op;
    if (
      typeof sheetId === "string" &&
      !entries.sheets.has(sheetId) &&
      seen.has(workbookPart.sheet(sheetId))
    ) {
      const part = workbookPart.wholeSheet(sheetId);
      const message = `Sheet ${shown(sheetId)} is not in the workbook any more. Read the workbook again.`;
      problems.push({ index, op: name, code: "version_conflict", message, changedIds: [part] });
      continue;
    }
    const conflict = conflictOf(op, entries, seen);
    if (conflict !== null) {
      problems.push({ index, op: name, ...conflict });
    } else if (
      typeof sheetId === "string" &&
      name !== "add_sheet" &&
      !entries.sheets.has(sheetId) &&
      !added.has(sheetId)
    ) {
      const message = `There is no sheet ${shown(sheetId)}. Use a sheetId from the workbook as you read it, or the one an add_sheet of this call made up.`;
      problems.push({ index, op: name, code: "not_found", message });
    }
  }
  if (problems.length > 0) return { ok: false, problems };
  if (own.ops.length > 0) {
    const applied = applyUntrustedWorkbookPatchOpsToYDoc(ydoc, own.ops);
    if (!applied.ok) return { ok: false, problems: [refusalOf(applied, own.ops)] };
  }
  return { ok: true, ids: Object.fromEntries(own.ids), ops: own.ops };
};
