import * as Y from "yjs";

/**
 * Small helpers for the entries of a Y.Map that the deck and workbook
 * layouts share. Kept apart from both, so neither bundles the other.
 */

/** A value a layout stores as one entry (Yjs keeps it as JSON). */
export type PlainValue = string | number | boolean | object;

export const isPlainValue = (value: unknown): value is PlainValue =>
  value !== null && ["string", "number", "boolean", "object"].includes(typeof value);

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Structural equality of stored values, regardless of key order. */
export const sameValue = (a: unknown, b: unknown): boolean => {
  if (a === b) {
    return true;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((value, index) => sameValue(value, b[index]))
    );
  }
  if (!isPlainRecord(a) || !isPlainRecord(b)) {
    return false;
  }
  const keys = Object.keys(a).filter((key) => a[key] !== undefined);
  return (
    keys.length === Object.keys(b).filter((key) => b[key] !== undefined).length &&
    keys.every((key) => Object.hasOwn(b, key) && sameValue(a[key], b[key]))
  );
};

/** Sets `key` to `value`, or deletes it when `value` is undefined, only when that changes it. */
export const setEntry = (map: Y.Map<unknown>, key: string, value: PlainValue | undefined): void => {
  if (value === undefined) {
    if (map.has(key)) {
      map.delete(key);
    }
    return;
  }
  const current = map.get(key);
  if (current instanceof Y.AbstractType || !sameValue(current, value)) {
    map.set(key, value);
  }
};

export const isYMap = (value: unknown): value is Y.Map<unknown> => value instanceof Y.Map;
export const isYText = (value: unknown): value is Y.Text => value instanceof Y.Text;
export const isYArray = (value: unknown): value is Y.Array<unknown> => value instanceof Y.Array;

/** The Y.Map at `key` in `map`, if it holds one. */
export const yMapAt = (map: Y.Map<unknown>, key: string): Y.Map<unknown> | undefined => {
  const value = map.get(key);
  return isYMap(value) ? value : undefined;
};

/** The Y.Text at `key` in `map`, if it holds one. */
export const yTextAt = (map: Y.Map<unknown>, key: string): Y.Text | undefined => {
  const value = map.get(key);
  return isYText(value) ? value : undefined;
};

/** The Y.Maps `map` holds, skipping any other entry. */
export const yMapsIn = (map: Y.Map<unknown> | undefined): Array<Y.Map<unknown>> =>
  map === undefined ? [] : [...map.values()].filter(isYMap);

/**
 * Runs `fn` in one transaction of `ydoc` and returns just the update it
 * made, or `null` when it changed nothing.
 */
export const updateOfTransaction = (ydoc: Y.Doc, fn: () => void): Uint8Array | null => {
  const updates: Array<Uint8Array> = [];
  const keep = (update: Uint8Array) => updates.push(update);
  ydoc.on("update", keep);
  try {
    ydoc.transact(fn);
  } finally {
    ydoc.off("update", keep);
  }
  if (updates.length === 0) return null;
  return updates.length === 1 && updates[0] !== undefined ? updates[0] : Y.mergeUpdates(updates);
};
