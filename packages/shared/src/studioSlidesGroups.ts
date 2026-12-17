import type { StudioSlideElement } from "./studioSlidesTypes.ts";

/**
 * Groups on a slide. A group is the elements that share a `groupId`; the list
 * stays flat and there are no groups inside groups. Everything that selects,
 * groups or pastes objects goes through these rules.
 */

/** The ids, with every other member of any group among them, in list order. */
export const withWholeGroups = (
  elements: ReadonlyArray<StudioSlideElement>,
  ids: Iterable<string>,
): ReadonlyArray<string> => {
  const chosen = new Set(ids);
  const groups = new Set(
    elements.flatMap((el) => (chosen.has(el.id) && el.groupId !== undefined ? [el.groupId] : [])),
  );
  return elements
    .filter((el) => chosen.has(el.id) || (el.groupId !== undefined && groups.has(el.groupId)))
    .map((el) => el.id);
};

/** Each loose object, and each group as one, in list order. */
export const selectionUnits = (
  elements: ReadonlyArray<StudioSlideElement>,
): ReadonlyArray<ReadonlyArray<string>> => {
  const units: Array<Array<string>> = [];
  const byGroup = new Map<string, Array<string>>();
  for (const el of elements) {
    if (el.groupId === undefined) {
      units.push([el.id]);
      continue;
    }
    const unit = byGroup.get(el.groupId);
    if (unit === undefined) {
      const created = [el.id];
      byGroup.set(el.groupId, created);
      units.push(created);
    } else {
      unit.push(el.id);
    }
  }
  return units;
};

/** Whether the objects are exactly one group, which turns and reads as one. */
export const isOneGroup = (selected: ReadonlyArray<StudioSlideElement>): boolean =>
  selected.length > 1 &&
  selected[0]!.groupId !== undefined &&
  selected.every((el) => el.groupId === selected[0]!.groupId);

/**
 * Gives each pasted group a new id, so it never joins a group already on the
 * slide. A group left with one object, after others were left out, is no group.
 */
export const regroupPasted = (
  elements: ReadonlyArray<StudioSlideElement>,
  newId: () => string,
): ReadonlyArray<StudioSlideElement> => {
  const counts = new Map<string, number>();
  for (const el of elements) {
    if (el.groupId !== undefined) {
      counts.set(el.groupId, (counts.get(el.groupId) ?? 0) + 1);
    }
  }
  const renamed = new Map(
    [...counts].flatMap(([id, count]) => (count >= 2 ? [[id, newId()] as const] : [])),
  );
  return elements.map((el) => {
    if (el.groupId === undefined) {
      return el;
    }
    const { groupId, ...rest } = el;
    const next = renamed.get(groupId);
    return next === undefined ? rest : { ...rest, groupId: next };
  });
};
