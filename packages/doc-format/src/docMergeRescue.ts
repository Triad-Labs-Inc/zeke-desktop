import * as Y from "yjs";
import { decodeYDocFromUpdate } from "./docReading.ts";
import { docYjsFragmentName } from "./docSchema.ts";
import { isRepairClient, writeRepair } from "./docMergeClients.ts";

/**
 * Words written in a block that the other side deleted or replaced come back
 * as a block of their own, right after where that stood (`docMerge.ts`).
 *
 * Such a block's id says which characters it holds (`w-<client>-<clock>-…`),
 * because the person may go on in the block that is gone from the file until
 * their editor hears of it. The next merge then writes the words again as
 * that editor shows them, whole and without what was deleted since, instead
 * of adding what is new as another block.
 */

/** The characters `from` up to `to` that `client` wrote. */
interface Span {
  readonly client: number;
  readonly from: number;
  readonly to: number;
}

type Holds = (id: Y.ID) => boolean;

/** Yjs has no other name for the item that holds `type` in its doc. */
// oxlint-disable-next-line eslint/no-underscore-dangle
export const itemOf = (type: Y.XmlElement | Y.XmlText): Y.Item | null => type._item;

/** `text`'s runs: `toDelta` is typed `any`, each op is `{ insert, attributes? }`. */
export const deltaOf = (text: Y.XmlText): ReadonlyArray<object> => {
  const delta: unknown = text.toDelta();
  const ops: ReadonlyArray<unknown> = Array.isArray(delta) ? delta : [];
  return ops.filter((op) => typeof op === "object" && op !== null);
};

/** `text` without its marks. */
export const plainTextOf = (text: Y.XmlText): string =>
  deltaOf(text)
    .map((op): unknown => Reflect.get(op, "insert"))
    .map((insert) => (typeof insert === "string" ? insert : ""))
    .join("");

/** The item that holds an attribute of `element`, which has no other name either. */
const attributeItemOf = (element: Y.XmlElement, name: string): Y.Item | undefined =>
  // oxlint-disable-next-line eslint/no-underscore-dangle
  element._map.get(name);

const nameOf = ({ client, clock }: Y.ID) => `${client}:${clock}`;

const fragmentOf = (ydoc: Y.Doc) => ydoc.getXmlFragment(docYjsFragmentName);

const spansHold = (spans: ReadonlyArray<Span>, id: Y.ID): boolean =>
  spans.some(({ client, from, to }) => client === id.client && from <= id.clock && id.clock < to);

/** Whether nothing between two characters of one client was a character too, but a mark or a block. */
const isOnlyMarksBetween = (ydoc: Y.Doc, client: number, from: number, to: number): boolean => {
  let clock = from;
  while (clock < to) {
    const item: unknown = Y.getItem(ydoc.store, Y.createID(client, clock));
    if (
      !(item instanceof Y.Item) ||
      item.content instanceof Y.ContentString ||
      item.content instanceof Y.ContentDeleted
    ) {
      return false;
    }
    clock = item.id.clock + item.length;
  }
  return true;
};

const spansOf = (source: Y.Doc, ids: ReadonlyArray<Y.ID>): ReadonlyArray<Span> => {
  const spans: Array<Span> = [];
  for (const { client, clock } of ids.toSorted(
    (a, b) => a.client - b.client || a.clock - b.clock,
  )) {
    const last = spans.at(-1);
    if (last?.client === client && isOnlyMarksBetween(source, client, last.to, clock)) {
      spans[spans.length - 1] = { ...last, to: clock + 1 };
    } else {
      spans.push({ client, from: clock, to: clock + 1 });
    }
  }
  return spans;
};

/** As long as a block id may be where one is checked (`docBlockIdPattern`). */
const longestId = 64;

/** The id of a block that holds the characters `spans`; one that cannot say them all says none. */
const idOfSpans = (spans: ReadonlyArray<Span>): string | null => {
  const [first] = spans;
  if (first === undefined || spans.some(({ client }) => client !== first.client)) {
    return null;
  }
  let at = 0;
  const parts = spans.flatMap(({ from, to }) => {
    const part = [from - at, to - from];
    at = to;
    return part;
  });
  const id = `w-${[first.client, ...parts].map((part) => part.toString(36)).join("-")}`;
  return id.length <= longestId ? id : null;
};

const spansOfId = (id: unknown): ReadonlyArray<Span> => {
  if (typeof id !== "string" || !/^w(?:-[0-9a-z]+){3,}$/.test(id)) {
    return [];
  }
  const [client = 0, ...parts] = id
    .slice(2)
    .split("-")
    .map((part) => Number.parseInt(part, 36));
  const spans: Array<Span> = [];
  let at = 0;
  for (let index = 0; index + 1 < parts.length; index += 2) {
    const from = at + parts[index]!;
    at = from + parts[index + 1]!;
    spans.push({ client, from, to: at });
  }
  return spans;
};

interface TextRun {
  readonly insert: string;
  readonly attributes: Record<string, unknown>;
}

interface Words {
  readonly runs: ReadonlyArray<TextRun>;
  readonly ids: ReadonlyArray<Y.ID>;
}

const textOf = (runs: ReadonlyArray<TextRun>): string => runs.map((run) => run.insert).join("");

/**
 * Those characters of the text block `block` that `isWanted`, with their
 * marks; a space keeps apart words that did not touch.
 */
const wordsOf = (block: Y.XmlElement, isWanted: Holds): Words => {
  const runs: Array<TextRun> = [];
  const ids: Array<Y.ID> = [];
  let isApart = false;
  for (const text of block.toArray()) {
    const marks = new Map<string, unknown>();
    for (const item of text instanceof Y.XmlText ? Y.getTypeChildren(text) : []) {
      if (item.deleted) {
        continue;
      }
      if (item.content instanceof Y.ContentFormat) {
        const { key, value } = item.content;
        if (value === null) marks.delete(key);
        else marks.set(key, value);
      } else if (item.content instanceof Y.ContentString) {
        const { str } = item.content;
        let words = "";
        for (let at = 0; at < str.length; at += 1) {
          const id = Y.createID(item.id.client, item.id.clock + at);
          if (isWanted(id)) {
            words += str[at];
            ids.push(id);
          }
        }
        if (words === "") {
          isApart = true;
          continue;
        }
        const before = runs.at(-1)?.insert ?? " ";
        const needsSpace = isApart && !/\s$/.test(before) && !/^\s/.test(words);
        runs.push({
          insert: needsSpace ? ` ${words}` : words,
          attributes: Object.fromEntries(marks),
        });
        isApart = false;
      }
    }
    isApart = true;
  }
  return { runs, ids };
};

/** Each character `text` shows, and its id. */
const charactersOf = (
  text: Y.XmlText,
): ReadonlyArray<{ readonly id: Y.ID; readonly char: string }> =>
  Y.getTypeChildren(text).flatMap(({ deleted, id, content }) =>
    deleted || !(content instanceof Y.ContentString)
      ? []
      : content.str
          .split("")
          .map((char, at) => ({ id: Y.createID(id.client, id.clock + at), char })),
  );

/** A block of rescued words that says which they are. */
interface Rescued {
  readonly element: Y.XmlElement;
  readonly item: Y.Item;
  readonly spans: ReadonlyArray<Span>;
  readonly text: string;
  /** Whether it is still just what the rescue wrote. */
  readonly isUntouched: boolean;
}

const rescuedIn = (ydoc: Y.Doc): ReadonlyArray<Rescued> =>
  fragmentOf(ydoc)
    .toArray()
    .flatMap((element) => {
      const item = element instanceof Y.XmlElement ? itemOf(element) : null;
      if (!(element instanceof Y.XmlElement) || item === null || !isRepairClient(item.id.client)) {
        return [];
      }
      const spans = spansOfId(element.getAttribute("blockId"));
      if (spans.length === 0) {
        return [];
      }
      const [text, ...others] = element.toArray();
      const pieces = text instanceof Y.XmlText ? Y.getTypeChildren(text) : [];
      const isUntouched =
        others.length === 0 &&
        pieces.length > 0 &&
        pieces.every((piece) => !piece.deleted && piece.id.client === item.id.client);
      return [
        { element, item, spans, text: textOf(wordsOf(element, () => true).runs), isUntouched },
      ];
    });

const removeBlock = (ydoc: Y.Doc, { element }: Rescued) => {
  const index = fragmentOf(ydoc).toArray().indexOf(element);
  if (index >= 0) fragmentOf(ydoc).delete(index, 1);
};

const overlap = (a: ReadonlyArray<Span>, b: ReadonlyArray<Span>): boolean =>
  a.some((one) =>
    b.some((two) => one.client === two.client && one.from < two.to && two.from < one.to),
  );

/** Whether every character of `inner` is among `outer`'s. */
const holdsAll = (outer: ReadonlyArray<Span>, inner: ReadonlyArray<Span>): boolean =>
  inner.every(({ client, from, to }) => {
    let at = from;
    for (const span of outer) {
      if (span.client === client && span.from <= at && at < span.to) at = span.to;
    }
    return at >= to;
  });

/** The text blocks and pictures of `element`, itself or inside it, in order. */
const leavesOf = (element: Y.XmlElement): ReadonlyArray<Y.XmlElement> => {
  // A line break is an element too, among the runs of a text block.
  const inner = element
    .toArray()
    .filter((child) => child instanceof Y.XmlElement && child.nodeName !== "hardBreak");
  return inner.length === 0
    ? [element]
    : inner.flatMap((child) => (child instanceof Y.XmlElement ? leavesOf(child) : []));
};

const leavesIn = (ydoc: Y.Doc): ReadonlyArray<Y.XmlElement> =>
  fragmentOf(ydoc)
    .toArray()
    .flatMap((top) => (top instanceof Y.XmlElement ? leavesOf(top) : []));

/** The words a picture carries. */
const pictureWords = ["caption", "alt"] as const;

/** Where `picture` of another copy shows in `ydoc`: itself, or a copy of it made by moving it. */
const shownPictureOf = (ydoc: Y.Doc, picture: Y.XmlElement): Y.XmlElement | undefined => {
  const id = itemOf(picture)?.id;
  const shown = leavesIn(ydoc).filter(({ nodeName }) => nodeName === "docImage");
  const sameBy = (name: string) => {
    const value: unknown = picture.getAttribute(name);
    return typeof value === "string" && value !== ""
      ? shown.find((other) => other.getAttribute(name) === value)
      : undefined;
  };
  return (
    shown.find((other) => {
      const otherId = itemOf(other)?.id;
      return id !== undefined && otherId !== undefined && Y.compareIDs(otherId, id);
    }) ??
    sameBy("blockId") ??
    sameBy("imageId")
  );
};

/**
 * Puts the lost words of `leaf` back in `block`, the same paragraph, after
 * the words they followed there: only the run they were typed in is gone,
 * joined to the one beside it (`tidy` in `docMerge.ts`).
 */
const rescueInPlace = (
  ydoc: Y.Doc,
  block: Y.XmlElement,
  leaf: Y.XmlElement,
  isLost: Holds,
): void => {
  const putBack = (words: string, before: string, id: Y.ID) => {
    const texts = block.toArray().filter((child) => child instanceof Y.XmlText);
    const followed = texts.findLast((text) => plainTextOf(text).includes(before));
    const text = followed ?? texts.at(-1);
    writeRepair(ydoc, ["words", nameOf(id), words], () => {
      if (text === undefined) {
        block.insert(0, [new Y.XmlText(words)]);
      } else {
        const start = followed === undefined ? -1 : plainTextOf(text).lastIndexOf(before);
        text.insert(start < 0 ? text.length : start + before.length, words);
      }
    });
  };
  for (const run of leaf.toArray()) {
    let before = "";
    let words = "";
    let first: Y.ID | null = null;
    for (const { id, char } of run instanceof Y.XmlText ? charactersOf(run) : []) {
      if (isLost(id)) {
        first ??= id;
        words += char;
        continue;
      }
      if (first !== null) putBack(words, before, first);
      before += words + char;
      words = "";
      first = null;
    }
    if (first !== null) putBack(words, before, first);
  }
};

/**
 * Lets go of those of `blocks` a side has no use for: it knows their words,
 * and shows them no more. The person deleted them, unless that side had
 * rescued them too (`own`): then the other side wrote these in place of its
 * own, or both still stand, and one that holds no more than another goes. Of
 * two that hold the same it is the one with the higher id, so that every copy
 * lets go of the same one. Answers whether any went.
 */
const letGo = (
  ydoc: Y.Doc,
  blocks: ReadonlyArray<Rescued>,
  rescued: ReadonlyArray<Rescued>,
  own: ReadonlyArray<Rescued>,
): boolean => {
  let isAnyGone = false;
  for (const block of blocks) {
    const ownTwins = own.filter(({ spans }) => overlap(spans, block.spans));
    if (ownTwins.length === 0) {
      removeBlock(ydoc, block);
      isAnyGone = true;
      continue;
    }
    const twins = rescued.filter(
      ({ item, isUntouched }) =>
        isUntouched && ownTwins.some((twin) => Y.compareIDs(twin.item.id, item.id)),
    );
    for (const twin of twins) {
      const isInTwin = holdsAll(twin.spans, block.spans);
      const holdsTwin = holdsAll(block.spans, twin.spans);
      if (twin.item.deleted || block.item.deleted || !(isInTwin || holdsTwin)) {
        continue;
      }
      const goesTwin = holdsTwin && (!isInTwin || twin.item.id.client > block.item.id.client);
      removeBlock(ydoc, goesTwin ? twin : block);
      isAnyGone = true;
    }
  }
  return isAnyGone;
};

/** What a merge took away although neither side had. */
export interface MergeLosses {
  /** Whether there are any. */
  readonly areAny: boolean;
  readonly isLost: Holds;
}

/**
 * Puts back in `ydoc`, two states already merged by Yjs, what was lost of
 * `side`, one of them. Answers whether it changed anything.
 */
export const rescueLost = (ydoc: Y.Doc, side: Uint8Array, losses: MergeLosses): boolean => {
  const rescued = rescuedIn(ydoc);
  if (!losses.areAny && rescued.length === 0) {
    return false;
  }
  const known = Y.decodeStateVector(Y.encodeStateVectorFromUpdate(side));
  const seen = (client: number) => known.get(client) ?? 0;
  // What the other side rescued of words this side has too: it says best what is left of them.
  const unseen = new Set(
    rescued.filter(
      ({ item, spans, isUntouched }) =>
        isUntouched &&
        seen(item.id.client) === 0 &&
        spans.every(({ client, to }) => seen(client) >= to),
    ),
  );
  if (!losses.areAny && unseen.size === 0) {
    return false;
  }

  const fragment = fragmentOf(ydoc);
  const source = decodeYDocFromUpdate(side);
  const isWanted: Holds = (id) =>
    losses.isLost(id) || [...unseen].some(({ spans }) => spansHold(spans, id));
  /** Those of `unseen` whose words this side still shows. */
  const answered = new Set<Rescued>();
  let isChanged = false;

  /** Adds a block after `after`, or after what was rescued there before, which was written first. */
  const addAfter = (after: Y.Item, what: ReadonlyArray<unknown>, make: () => Y.XmlElement) => {
    let place = after;
    while (place.right !== null && isRepairClient(place.right.id.client)) {
      place = place.right;
    }
    writeRepair(ydoc, [place.id, place.right?.id ?? null, ...what], () => {
      fragment.insertAfter(place, [make()]);
    });
    isChanged = true;
  };

  const rescueWords = (after: Y.Item, nodeName: string, { runs, ids }: Words) => {
    if (textOf(runs).trim() === "") {
      return;
    }
    const older = rescued.filter(
      (block) => unseen.has(block) && ids.some((id) => spansHold(block.spans, id)),
    );
    for (const block of older) answered.add(block);
    const [only] = older;
    // The same characters, too: one that was undone and redone has another id.
    if (
      older.length === 1 &&
      !only!.item.deleted &&
      only!.text === textOf(runs) &&
      ids.every((id) => spansHold(only!.spans, id))
    ) {
      return;
    }
    const spans = spansOf(source, ids);
    const what = [nodeName, runs, ids.map(({ client, clock }) => [client, clock])];
    addAfter(older.at(-1)?.item ?? after, what, () => {
      const block = new Y.XmlElement(nodeName);
      const text = new Y.XmlText();
      text.applyDelta([...runs]);
      block.setAttribute("blockId", idOfSpans(spans) ?? `w-${ydoc.clientID.toString(36)}`);
      block.insert(0, [text]);
      return block;
    });
    for (const block of older) removeBlock(ydoc, block);
  };

  const rescuePicture = (after: Y.Item, picture: Y.XmlElement) => {
    const item = itemOf(picture);
    const attributes = Object.entries(picture.getAttributes());
    if (item !== null && losses.isLost(item.id)) {
      addAfter(after, ["docImage", attributes], () => {
        const image = new Y.XmlElement("docImage");
        for (const [name, value] of attributes) {
          if (value !== undefined) image.setAttribute(name, value);
        }
        return image;
      });
      return;
    }
    for (const name of pictureWords) {
      const words: unknown = picture.getAttribute(name);
      const id = attributeItemOf(picture, name)?.id;
      if (typeof words !== "string" || words.trim() === "" || id === undefined || !isWanted(id)) {
        continue;
      }
      const shown = shownPictureOf(ydoc, picture);
      const now: unknown = shown?.getAttribute(name);
      const nowWords = typeof now === "string" ? now.trim() : "";
      if (shown !== undefined && nowWords.includes(words.trim())) {
        continue;
      }
      if (shown !== undefined && words.includes(nowWords)) {
        // It was moved, or its words were only begun there.
        writeRepair(ydoc, [itemOf(shown)?.id ?? null, name, words], () =>
          shown.setAttribute(name, words),
        );
        isChanged = true;
        continue;
      }
      rescueWords(after, "paragraph", { runs: [{ insert: words, attributes: {} }], ids: [id] });
    }
  };

  try {
    for (const top of fragmentOf(source).toArray()) {
      const item = top instanceof Y.XmlElement ? itemOf(top) : null;
      if (!(top instanceof Y.XmlElement) || item === null) {
        continue;
      }
      // A deleted block still marks its place in the doc.
      const place: unknown = Y.getItem(ydoc.store, item.id);
      if (!(place instanceof Y.Item)) {
        continue;
      }
      for (const leaf of leavesOf(top)) {
        if (leaf.nodeName === "docImage") {
          rescuePicture(place, leaf);
          continue;
        }
        const words = wordsOf(leaf, isWanted);
        const id = words.ids.length === 0 ? undefined : itemOf(leaf)?.id;
        if (id === undefined) {
          continue;
        }
        const block = Y.getItem(ydoc.store, id).deleted
          ? undefined
          : leavesIn(ydoc).find((other) => nameOf(itemOf(other)!.id) === nameOf(id));
        if (block === undefined) {
          rescueWords(place, leaf.nodeName === "codeBlock" ? "codeBlock" : "paragraph", words);
        } else {
          rescueInPlace(ydoc, block, leaf, losses.isLost);
          isChanged ||= words.ids.some((lost) => losses.isLost(lost));
        }
      }
    }
    const rest = [...unseen].filter((block) => !answered.has(block));
    return letGo(ydoc, rest, rescued, rescuedIn(source)) || isChanged;
  } finally {
    source.destroy();
  }
};

/** Lets go of a picture both sides put back, but for the one with the lowest id. */
export const dropTwinPictures = (ydoc: Y.Doc): boolean => {
  const first = new Map<string, number>();
  const rescued = fragmentOf(ydoc)
    .toArray()
    .flatMap((element) => {
      const item = element instanceof Y.XmlElement ? itemOf(element) : null;
      if (
        !(element instanceof Y.XmlElement) ||
        element.nodeName !== "docImage" ||
        item === null ||
        !isRepairClient(item.id.client)
      ) {
        return [];
      }
      const { client } = item.id;
      const key = JSON.stringify([
        element.getAttribute("blockId"),
        element.getAttribute("imageId"),
      ]);
      first.set(key, Math.min(first.get(key) ?? client, client));
      const isUntouched = Object.keys(element.getAttributes()).every(
        (name) => attributeItemOf(element, name)?.id.client === client,
      );
      return [{ element, client, key, isUntouched }];
    });
  const twins = rescued.filter(
    ({ client, key, isUntouched }) => isUntouched && client !== first.get(key),
  );
  for (const { element } of twins) {
    fragmentOf(ydoc).delete(fragmentOf(ydoc).toArray().indexOf(element), 1);
  }
  return twins.length > 0;
};

/** A place in the text of an open doc. */
export interface TextPlace {
  /** The run of text it is in. */
  readonly text: Y.ID;
  /** How many characters of that run stand before it. */
  readonly index: number;
}

/**
 * Where `place`, in a block that is gone, is among the words rescued from it:
 * which run of `ydoc`'s text, and how many characters into it. `earlier` is the doc
 * as it was when `place` was taken. `null` when none of them were rescued.
 */
export const rescuedPlaceOf = (
  ydoc: Y.Doc,
  earlier: Uint8Array,
  place: TextPlace,
): { readonly text: Y.XmlText; readonly index: number } | null => {
  const isGone = Y.getItem(ydoc.store, place.text).deleted;
  const rescued = isGone ? rescuedIn(ydoc) : [];
  if (rescued.length === 0) {
    return null;
  }
  const source = decodeYDocFromUpdate(earlier);
  try {
    for (const leaf of leavesIn(source)) {
      const texts = leaf.toArray().filter((child) => child instanceof Y.XmlText);
      const at = texts.findIndex((text) => {
        const id = itemOf(text)?.id;
        return id !== undefined && Y.compareIDs(id, place.text);
      });
      if (at < 0) {
        continue;
      }
      const { ids } = wordsOf(leaf, () => true);
      const before = texts.slice(0, at).reduce((sum, text) => sum + text.length, place.index);
      const holderOf = (id: Y.ID) => rescued.find(({ spans }) => spansHold(spans, id));
      // By the character before it, which was typed last, else by the one after.
      const block =
        ids.slice(0, before).findLast((id) => holderOf(id) !== undefined) ??
        ids.slice(before).find((id) => holderOf(id) !== undefined);
      const holder = block === undefined ? undefined : holderOf(block);
      if (holder === undefined) {
        return null;
      }
      const isBefore = new Set(ids.slice(0, before).map(nameOf));
      const { runs } = wordsOf(
        leaf,
        (id) => spansHold(holder.spans, id) && isBefore.has(nameOf(id)),
      );
      const text = holder.element.get(0);
      return text instanceof Y.XmlText
        ? { text, index: Math.min(textOf(runs).length, text.length) }
        : null;
    }
    return null;
  } finally {
    source.destroy();
  }
};
