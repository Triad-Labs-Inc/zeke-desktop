import type { DocAgentRunDetailShown, DocAgentRunShown } from "@zeke/shared/docAgentRunsView";
import type { SpaceDeckRunSummary } from "@zeke/shared/spaceDeckRuns";
import type { SpaceWorkbookRunSummary } from "@zeke/shared/spaceWorkbookRuns";
import {
  type SpaceBoardRunSummary,
  type StudioBoardItemCounts,
  studioBoardItemKinds,
} from "@zeke/shared/studioBoardRuns";
import type { StudioDocMark } from "@zeke/shared/studioDocRuns";
import { studioDocBlockNouns } from "@zeke/shared/studioDocRuns";
import { isDateTimeText, isIntAtLeast, isRecord, isUuid, readEach } from "./wire.ts";

/**
 * What agents changed in a Space's doc of any kind (`DocAgentRuns.ts` in `@zeke/shared`,
 * copied because that module brings Effect), read by hand, as far as the
 * doc's screen shows it. `before` stays as it came: the editor's page draws
 * only what its own schema takes.
 */

const isText = (value: unknown): value is string => typeof value === "string";
const isCount = (value: unknown): value is number => isIntAtLeast(value, 0);
const readText = (value: unknown) => (isText(value) ? value : undefined);

const readPerson = (value: unknown) => {
  if (!isRecord(value)) return undefined;
  const { userId, name } = value;
  return isText(userId) && isText(name) ? { userId, name } : undefined;
};

const readItemCounts = (value: unknown): StudioBoardItemCounts | undefined => {
  if (!isRecord(value)) return undefined;
  const counts: { [Kind in keyof StudioBoardItemCounts]: number } = {};
  for (const kind of studioBoardItemKinds) {
    const count = value[kind];
    if (count === undefined) continue;
    if (!isCount(count)) return undefined;
    counts[kind] = count;
  }
  return counts;
};

const readBoardSummary = (value: Record<string, unknown>): SpaceBoardRunSummary | undefined => {
  const added = readItemCounts(value["added"]);
  const moved = readItemCounts(value["moved"]);
  const changed = readItemCounts(value["changed"]);
  const deleted = readItemCounts(value["deleted"]);
  const renamed = value["renamed"];
  return added !== undefined &&
    moved !== undefined &&
    changed !== undefined &&
    deleted !== undefined &&
    typeof renamed === "boolean"
    ? { kind: "whiteboard", added, moved, changed, deleted, renamed }
    : undefined;
};

const readDeckSummary = (value: Record<string, unknown>): SpaceDeckRunSummary | undefined => {
  const { added, changed, moved, removed, renamed } = value;
  return isCount(added) &&
    isCount(changed) &&
    isCount(moved) &&
    isCount(removed) &&
    typeof renamed === "boolean"
    ? { kind: "slides", added, changed, moved, removed, renamed }
    : undefined;
};

const readWorkbookSummary = (
  value: Record<string, unknown>,
): SpaceWorkbookRunSummary | undefined => {
  const { cells, added, changed, moved, removed, charts, namedRanges, renamed } = value;
  return isCount(cells) &&
    isCount(added) &&
    isCount(changed) &&
    isCount(moved) &&
    isCount(removed) &&
    isCount(charts) &&
    isCount(namedRanges) &&
    typeof renamed === "boolean"
    ? { kind: "sheets", cells, added, changed, moved, removed, charts, namedRanges, renamed }
    : undefined;
};

const readSummary = (value: unknown): DocAgentRunShown["summary"] | undefined => {
  if (!isRecord(value)) return undefined;
  if (value["kind"] === "whiteboard") return readBoardSummary(value);
  if (value["kind"] === "slides") return readDeckSummary(value);
  if (value["kind"] === "sheets") return readWorkbookSummary(value);
  const { added, changed, moved, removed, renamed } = value;
  const noun = studioDocBlockNouns.find((each) => each === value["noun"]);
  return isCount(added) &&
    isCount(changed) &&
    isCount(moved) &&
    isCount(removed) &&
    noun !== undefined &&
    typeof renamed === "boolean"
    ? { added, changed, moved, removed, noun, renamed }
    : undefined;
};

const readUndone = (value: unknown): DocAgentRunShown["undone"] | undefined => {
  if (value === null) return null;
  if (!isRecord(value)) return undefined;
  const { restored, removed, edited, tied, onlyCopy, stillThere, title, isEditorUnknown, at } =
    value;
  const editors = readEach(value["editors"], readPerson);
  const gone = value["gone"];
  return isCount(restored) &&
    isCount(removed) &&
    isCount(edited) &&
    (gone === undefined || isCount(gone)) &&
    isCount(tied) &&
    isCount(onlyCopy) &&
    isCount(stillThere) &&
    (title === null || title === "restored" || title === "kept") &&
    editors !== undefined &&
    typeof isEditorUnknown === "boolean" &&
    isDateTimeText(at)
    ? {
        restored,
        removed,
        edited,
        ...(gone === undefined ? {} : { gone }),
        tied,
        onlyCopy,
        stillThere,
        title,
        editors,
        isEditorUnknown,
        at,
      }
    : undefined;
};

const readRun = (value: unknown): DocAgentRunShown | undefined => {
  if (!isRecord(value) || value["_tag"] !== "DocAgentRun") return undefined;
  const { id, agent, changedAt } = value;
  const person = value["person"] === null ? null : readPerson(value["person"]);
  const summary = readSummary(value["summary"]);
  const undone = readUndone(value["undone"]);
  return isUuid(id) &&
    isText(agent) &&
    isDateTimeText(changedAt) &&
    person !== undefined &&
    summary !== undefined &&
    undone !== undefined
    ? { id, agent, person, summary, changedAt, undone }
    : undefined;
};

const markKinds = ["added", "changed", "moved", "removed"] as const;

const readMark = (value: unknown): StudioDocMark | undefined => {
  if (!isRecord(value)) return undefined;
  const { key, blockId, elementId, cell, chartId, before = null } = value;
  const kind = markKinds.find((each) => each === value["kind"]);
  const above = readEach(value["above"], readText);
  const below = readEach(value["below"], readText);
  return isText(key) &&
    kind !== undefined &&
    (blockId === null || isText(blockId)) &&
    [elementId, cell, chartId].every((each) => each === undefined || isText(each)) &&
    above !== undefined &&
    below !== undefined
    ? {
        key,
        kind,
        blockId,
        ...(isText(elementId) ? { elementId } : {}),
        ...(isText(cell) ? { cell } : {}),
        ...(isText(chartId) ? { chartId } : {}),
        before,
        above,
        below,
      }
    : undefined;
};

export const readDocAgentRunList = (
  body: unknown,
): { readonly runs: ReadonlyArray<DocAgentRunShown> } | undefined => {
  if (!isRecord(body) || body["_tag"] !== "DocAgentRunList") return undefined;
  const runs = readEach(body["runs"], readRun);
  return runs === undefined ? undefined : { runs };
};

export const readDocAgentRunDetail = (body: unknown): DocAgentRunDetailShown | undefined => {
  if (!isRecord(body) || body["_tag"] !== "DocAgentRunDetail") return undefined;
  const run = readRun(body["run"]);
  const marks = readEach(body["marks"], readMark);
  return run === undefined || marks === undefined ? undefined : { run, marks };
};
