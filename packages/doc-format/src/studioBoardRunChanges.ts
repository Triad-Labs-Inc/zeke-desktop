import type { StudioBoardItemCounts, StudioBoardRunSummary } from "@zeke/shared/studioBoardRuns";
import type { StudioBoardBody, StudioBoardItem } from "@zeke/shared/studioBoards";
import type { StudioDocumentAssetRef } from "@zeke/shared/studioDocumentContracts";
import { isWhiteboardItemId, type WhiteboardItemType } from "@zeke/shared/whiteboard";
import * as Y from "yjs";
import { studioBoardFromYDoc, studioBoardToYDoc } from "./whiteboardFile.ts";
import { deleteWhiteboardItems } from "./whiteboardYjs.ts";
import { sameValue } from "./yjsEntries.ts";

/**
 * What one agent run changed on a private whiteboard, and taking just that
 * back. For each item only the fields the run wrote are kept, before and
 * after, so whatever anyone changed since is told apart by comparing:
 * a field that still is what the run wrote goes back, any other stays.
 */

type Fields = Readonly<Record<string, unknown>>;

interface ItemChange {
  readonly id: string;
  readonly type: string;
  readonly kind: "added" | "changed" | "deleted";
  /** The fields as they were; a field that was not there is left out. All of them for "deleted". */
  readonly before: Fields;
  /** The fields as the run left them. All of them for "added". */
  readonly after: Fields;
}

export interface StudioBoardRunChanges {
  readonly version: 1;
  readonly items: ReadonlyArray<ItemChange>;
  /** The pictures of the deleted items: a save declares only those a board shows. */
  readonly assets: ReadonlyArray<StudioDocumentAssetRef>;
  readonly title: { readonly before: string; readonly after: string } | null;
}

export const emptyStudioBoardRunChanges: StudioBoardRunChanges = {
  version: 1,
  items: [],
  assets: [],
  title: null,
};

const fieldsOf = ({ id: _id, ...fields }: StudioBoardItem): Fields => fields;
const pickFields = (fields: Fields, names: ReadonlyArray<string>): Fields =>
  Object.fromEntries(
    names.flatMap((name) => (name in fields ? [[name, fields[name]] as const] : [])),
  );
const typeOf = (fields: Fields) => (typeof fields["type"] === "string" ? fields["type"] : "");

/** The board a change is about: what its file holds. */
export interface StudioBoardState {
  readonly title: string;
  readonly body: StudioBoardBody;
  readonly assets: ReadonlyArray<StudioDocumentAssetRef>;
}

export const studioBoardRunChangesBetween = (
  before: StudioBoardState,
  after: StudioBoardState,
): StudioBoardRunChanges => {
  const old = new Map(before.body.items.map((item) => [item.id, item]));
  const items: Array<ItemChange> = [];
  for (const item of after.body.items) {
    const was = old.get(item.id);
    old.delete(item.id);
    if (was === undefined) {
      const fields = fieldsOf(item);
      items.push({ id: item.id, type: typeOf(fields), kind: "added", before: {}, after: fields });
    } else if (was !== item && !sameValue(was, item)) {
      const names = new Set([...Object.keys(was), ...Object.keys(item)]);
      const changed = [...names].filter((name) => !sameValue(was[name], item[name]));
      items.push({
        id: item.id,
        type: typeOf(item),
        kind: "changed",
        before: pickFields(was, changed),
        after: pickFields(item, changed),
      });
    }
  }
  for (const item of old.values()) {
    const fields = fieldsOf(item);
    items.push({ id: item.id, type: typeOf(fields), kind: "deleted", before: fields, after: {} });
  }
  const kept = new Set(after.assets.map(({ assetId }) => assetId));
  return {
    version: 1,
    items,
    assets: before.assets.filter(({ assetId }) => !kept.has(assetId)),
    title: before.title === after.title ? null : { before: before.title, after: after.title },
  };
};

const withoutKeys = (fields: Fields, gone: Iterable<string>): Record<string, unknown> => {
  const left = { ...fields };
  for (const name of gone) delete left[name];
  return left;
};

/** One item's change after another of the same run; `null` when they cancel out. */
const mergeItem = (first: ItemChange, next: ItemChange): ItemChange | null => {
  if (first.kind === "deleted") {
    // Only a restored version brings an item back under its old id.
    const names = [...new Set([...Object.keys(first.before), ...Object.keys(next.after)])].filter(
      (name) => !sameValue(first.before[name], next.after[name]),
    );
    return names.length === 0
      ? null
      : {
          ...next,
          kind: "changed",
          before: pickFields(first.before, names),
          after: pickFields(next.after, names),
        };
  }
  const nextNames = new Set([...Object.keys(next.before), ...Object.keys(next.after)]);
  if (first.kind === "added") {
    if (next.kind === "deleted") return null;
    return { ...first, after: { ...withoutKeys(first.after, nextNames), ...next.after } };
  }
  // A field someone else set between the two goes back to what they set.
  const before = withoutKeys(first.before, []);
  const isOurs = (name: string) => sameValue(first.after[name], next.before[name]);
  const firstNames = new Set([...Object.keys(first.before), ...Object.keys(first.after)]);
  for (const name of nextNames) {
    if (firstNames.has(name) && isOurs(name)) continue;
    if (name in next.before) before[name] = next.before[name];
    else delete before[name];
  }
  if (next.kind === "deleted") return { ...next, before };
  const after = { ...withoutKeys(first.after, nextNames), ...next.after };
  const undone = [...new Set([...firstNames, ...nextNames])].filter((name) =>
    sameValue(before[name], after[name]),
  );
  const left = { before: withoutKeys(before, undone), after: withoutKeys(after, undone) };
  return Object.keys(left.before).length + Object.keys(left.after).length === 0
    ? null
    : { ...next, kind: "changed", ...left };
};

/** What a run changed in all, from what it had changed and what it changed now. */
export const mergeStudioBoardRunChanges = (
  first: StudioBoardRunChanges,
  next: StudioBoardRunChanges,
): StudioBoardRunChanges => {
  const items = new Map(first.items.map((item) => [item.id, item]));
  for (const change of next.items) {
    const known = items.get(change.id);
    const merged = known === undefined ? change : mergeItem(known, change);
    if (merged === null) items.delete(change.id);
    else items.set(change.id, merged);
  }
  const title =
    next.title === null
      ? first.title
      : {
          before:
            first.title !== null && first.title.after === next.title.before
              ? first.title.before
              : next.title.before,
          after: next.title.after,
        };
  const assets = new Map([...first.assets, ...next.assets].map((asset) => [asset.assetId, asset]));
  return {
    version: 1,
    items: [...items.values()],
    assets: [...assets.values()],
    title: title !== null && title.before === title.after ? null : title,
  };
};

/**
 * `now` without what the run changed. An item it added goes, one it deleted
 * comes back, and a field it wrote is as before, unless anyone changed that
 * item or field since. `kept` counts the items where something stayed.
 */
export const takeBackStudioBoardRunChanges = (
  now: StudioBoardState,
  changes: StudioBoardRunChanges,
): { readonly state: StudioBoardState; readonly kept: number } => {
  const items = new Map(now.body.items.map((item) => [item.id, item]));
  const added = new Set<string>();
  let kept = 0;
  for (const { id, kind, before, after } of changes.items) {
    const item = items.get(id);
    if (kind === "added") {
      if (item === undefined) continue;
      // Being stacked elsewhere since is no reason to keep it.
      const isUntouched = sameValue(
        withoutKeys(fieldsOf(item), ["order"]),
        withoutKeys(after, ["order"]),
      );
      if (isUntouched) added.add(id);
      else kept += 1;
    } else if (kind === "deleted") {
      if (item === undefined) items.set(id, { ...before, id });
    } else if (item !== undefined) {
      const next: Record<string, unknown> = { ...item };
      let stays = false;
      for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
        if (sameValue(item[name], before[name])) continue;
        if (!sameValue(item[name], after[name])) stays = true;
        else if (name in before) next[name] = before[name];
        else delete next[name];
      }
      if (stays) kept += 1;
      items.set(id, { ...next, id });
    }
  }
  let body: StudioBoardBody = {
    ...now.body,
    items: [...items.values()].sort((a, b) => (a.id < b.id ? -1 : 1)),
  };
  if (added.size > 0) {
    // As on the canvas: an arrow someone drew to one of them stays, its end where the item was.
    const ydoc: Y.Doc = studioBoardToYDoc(body);
    deleteWhiteboardItems(ydoc, added);
    body = studioBoardFromYDoc(ydoc);
    ydoc.destroy();
  }
  let { title } = now;
  if (changes.title !== null && title !== changes.title.before) {
    if (title === changes.title.after) title = changes.title.before;
    else kept += 1;
  }
  const assets = new Map([...changes.assets, ...now.assets].map((asset) => [asset.assetId, asset]));
  return { state: { title, body, assets: [...assets.values()] }, kept };
};

const countedTypes: ReadonlySet<string> = new Set([
  "sticky",
  "text",
  "shape",
  "arrow",
  "pen",
  "picture",
  "frame",
  "card",
] satisfies ReadonlyArray<WhiteboardItemType>);
const isCountedType = (type: string): type is WhiteboardItemType => countedTypes.has(type);

/** Whether a change only put an item elsewhere, the same size and otherwise as it was. */
const isOnlyMoved = (names: ReadonlySet<string>, before: Fields, after: Fields): boolean => {
  const sizeOf = ({ box }: Fields) => (Array.isArray(box) ? (box as unknown[]).slice(2) : null);
  return (
    [...names].every((name) => name === "box" || name === "order") &&
    sameValue(sizeOf(before), sizeOf(after))
  );
};

export const summarizeStudioBoardRunChanges = ({
  items,
  title,
}: StudioBoardRunChanges): StudioBoardRunSummary => {
  const summary = { added: {}, moved: {}, changed: {}, deleted: {} } as {
    readonly [Verb in "added" | "moved" | "changed" | "deleted"]: {
      -readonly [Kind in keyof StudioBoardItemCounts]: StudioBoardItemCounts[Kind];
    };
  };
  for (const { type, kind, before, after } of items) {
    const names = new Set([...Object.keys(before), ...Object.keys(after)]);
    // An arrow's end that came loose is part of the delete it came from.
    if (kind === "changed" && type === "arrow" && !names.has("color")) continue;
    const verb = kind === "changed" && isOnlyMoved(names, before, after) ? "moved" : kind;
    const counted = isCountedType(type) ? type : "item";
    summary[verb][counted] = (summary[verb][counted] ?? 0) + 1;
  }
  return { ...summary, renamed: title !== null };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A stored record, or `null` when it does not read as one: from a newer app, or broken. */
export const readStudioBoardRunChanges = (value: unknown): StudioBoardRunChanges | null => {
  if (!isRecord(value) || value["version"] !== 1) return null;
  const { items, assets, title } = value;
  const isChange = (each: unknown): each is ItemChange =>
    isRecord(each) &&
    isWhiteboardItemId(each["id"]) &&
    typeof each["type"] === "string" &&
    (each["kind"] === "added" || each["kind"] === "changed" || each["kind"] === "deleted") &&
    isRecord(each["before"]) &&
    isRecord(each["after"]);
  const isAsset = (each: unknown): each is StudioDocumentAssetRef =>
    isRecord(each) &&
    typeof each["assetId"] === "string" &&
    typeof each["libraryFileId"] === "string";
  const isTitle = (each: unknown): each is { readonly before: string; readonly after: string } =>
    isRecord(each) && typeof each["before"] === "string" && typeof each["after"] === "string";
  return Array.isArray(items) &&
    items.every(isChange) &&
    Array.isArray(assets) &&
    assets.every(isAsset) &&
    (title === null || isTitle(title))
    ? { version: 1, items, assets, title }
    : null;
};
