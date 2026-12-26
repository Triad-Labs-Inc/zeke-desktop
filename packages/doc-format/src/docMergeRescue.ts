import { encodeAny } from "lib0/buffer";
import { digest } from "lib0/hash/sha256";
import * as Y from "yjs";
import { decodeYDocFromUpdate } from "./docReading.ts";
import { docYjsFragmentName } from "./docSchema.ts";
import { isRepairClient, writeRepair } from "./docMergeClients.ts";
import {
  attributeItemOf,
  charactersOf,
  isLetGo,
  itemOf,
  letGoOfCopies,
  nameOf,
  rescueInPlace,
  type SideView,
  sideViewOf,
  textsIn,
} from "./docMergeRuns.ts";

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
/** `source` is the character `id` is a copy of, or itself. */
type IsWanted = (id: Y.ID, source: Y.ID) => boolean;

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
  const sorted = [...ids].sort((a, b) => a.client - b.client || a.clock - b.clock);
  for (const { client, clock } of sorted) {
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

const hashOf = (text: string): string =>
  Array.from(digest(encodeAny(text)).slice(0, 16), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

/**
 * The id of a block that holds the characters `spans`. When they are too many
 * or of too many writers to name them all, it says none, but is still theirs.
 */
const idOfSpans = (spans: ReadonlyArray<Span>): string => {
  const [first] = spans;
  let at = 0;
  const parts = spans.flatMap(({ from, to }) => {
    const part = [from - at, to - from];
    at = to;
    return part;
  });
  const id = `w-${[first?.client ?? 0, ...parts].map((part) => part.toString(36)).join("-")}`;
  return id.length <= longestId && spans.every(({ client }) => client === first?.client)
    ? id
    : `w-${hashOf(JSON.stringify(spans))}`;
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
  /** Which characters they are, or are copies of. */
  readonly sources: ReadonlyArray<Y.ID>;
  /** The same for each character of `runs`: `null` for a space that keeps words apart. */
  readonly letters: ReadonlyArray<Y.ID | null>;
}

const textOf = (runs: ReadonlyArray<TextRun>): string => runs.map((run) => run.insert).join("");

/**
 * Those characters of the text block `block` that `isWanted`, with their
 * marks; a space keeps apart words that did not touch.
 */
const wordsOf = (block: Y.XmlElement, isWanted: IsWanted): Words => {
  const runs: Array<TextRun> = [];
  const letters: Array<Y.ID | null> = [];
  let isApart = false;
  for (const text of block.toArray()) {
    const marks = new Map<string, unknown>();
    const characters = text instanceof Y.XmlText ? charactersOf(text) : [];
    let next = 0;
    for (const item of text instanceof Y.XmlText ? Y.getTypeChildren(text) : []) {
      if (item.deleted) {
        continue;
      }
      if (item.content instanceof Y.ContentFormat) {
        const { key, value } = item.content;
        if (value === null) marks.delete(key);
        else marks.set(key, value);
      } else if (item.content instanceof Y.ContentString) {
        const wanted = characters
          .slice(next, (next += item.length))
          .filter(({ id, source }) => isWanted(id, source));
        if (wanted.length === 0) {
          isApart = true;
          continue;
        }
        const words = wanted.map(({ char }) => char).join("");
        const before = runs.at(-1)?.insert ?? " ";
        const needsSpace = isApart && !/\s$/.test(before) && !/^\s/.test(words);
        if (needsSpace) letters.push(null);
        for (const { source } of wanted) letters.push(source);
        runs.push({
          insert: needsSpace ? ` ${words}` : words,
          attributes: Object.fromEntries(marks),
        });
        isApart = false;
      }
    }
    isApart = true;
  }
  return { runs, sources: letters.filter((id) => id !== null), letters };
};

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

const idsIn = (spans: ReadonlyArray<Span>): ReadonlyArray<Y.ID> =>
  spans.flatMap(({ client, from, to }) =>
    Array.from({ length: to - from }, (_, at) => Y.createID(client, from + at)),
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
 * Lets go of those of `blocks` a side has no use for: it knows their words,
 * and shows them no more. The person deleted them, unless that side had
 * rescued them too (`own`): then the other side wrote these in place of its
 * own, or both still stand, and one that holds no more than another goes. Of
 * two that hold the same it is the one with the higher id, so that every copy
 * lets go of the same one. One stays, too, when the side had its words as
 * copies in a run that is gone. Answers whether any went.
 */
const letGo = (
  ydoc: Y.Doc,
  blocks: ReadonlyArray<Rescued>,
  rescued: ReadonlyArray<Rescued>,
  { view, rescued: own }: Side,
): boolean => {
  const hasLostCopy = (id: Y.ID) => {
    const fate = view.fateOf(id);
    return typeof fate !== "string" && Y.getItem(ydoc.store, fate).deleted;
  };
  let isAnyGone = false;
  for (const block of blocks) {
    if (idsIn(block.spans).some(hasLostCopy)) {
      continue;
    }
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

/** One of the two states of a merge. */
export interface Side {
  readonly doc: Y.Doc;
  readonly view: SideView;
  readonly rescued: ReadonlyArray<Rescued>;
}

export const sideOf = (state: Uint8Array): Side => {
  const doc = decodeYDocFromUpdate(state);
  return {
    doc,
    view: sideViewOf(doc, leavesIn(doc).flatMap(textsIn)),
    rescued: rescuedIn(doc),
  };
};

/** Lets go in `ydoc` of the copies one of `sides` has no use for. Answers whether any went. */
export const letGoOfAnyCopies = (ydoc: Y.Doc, sides: ReadonlyArray<Side>): boolean => {
  const texts = leavesIn(ydoc).flatMap(textsIn);
  return sides.map(({ view }) => letGoOfCopies(ydoc, texts, view)).includes(true);
};

/**
 * Puts back in `ydoc`, two states already merged by Yjs, what was lost of
 * `side`, one of them, to `otherSide`. Answers whether it changed anything.
 */
export const rescueLost = (
  ydoc: Y.Doc,
  side: Side,
  otherSide: Side,
  losses: MergeLosses,
): boolean => {
  const { doc: source, view } = side;
  const rescued = rescuedIn(ydoc);
  // What the other side rescued of words this side has too: it says best what is left of them.
  const unseen = new Set(
    rescued.filter(
      ({ item, spans, isUntouched }) =>
        isUntouched &&
        !view.hasSeen(item.id.client) &&
        spans.every(({ client, to }) => view.fateOf(Y.createID(client, to - 1)) !== "unknown"),
    ),
  );
  const fragment = fragmentOf(ydoc);
  const isLost: IsWanted = (id, of) => losses.isLost(id) && !isLetGo(ydoc, id, of, otherSide.view);
  const isWanted: IsWanted = (id, of) =>
    isLost(id, of) || [...unseen].some(({ spans }) => spansHold(spans, of));
  /** Those of `unseen` whose words this side still shows. */
  const answered = new Set<Rescued>();
  let isChanged = false;

  /** Adds a block after `after`, or after what was rescued there before, which was written first. */
  const addAfter = (after: Y.Item, block: Y.XmlElement) => {
    let place = after;
    while (place.right !== null && isRepairClient(place.right.id.client)) {
      place = place.right;
    }
    writeRepair(ydoc, () => fragment.insertAfter(place, [block]));
    isChanged = true;
  };

  const rescueWords = (
    after: Y.Item,
    nodeName: string,
    { runs, sources }: Pick<Words, "runs" | "sources">,
  ) => {
    if (textOf(runs).trim() === "") {
      return;
    }
    const older = rescued.filter(
      (block) => unseen.has(block) && sources.some((id) => spansHold(block.spans, id)),
    );
    for (const block of older) answered.add(block);
    const [only] = older;
    // The same characters, too: one that was undone and redone has another id.
    if (
      older.length === 1 &&
      !only!.item.deleted &&
      only!.text === textOf(runs) &&
      sources.every((id) => spansHold(only!.spans, id))
    ) {
      return;
    }
    const added = new Y.XmlElement(nodeName);
    const text = new Y.XmlText();
    text.applyDelta([...runs]);
    added.setAttribute("blockId", idOfSpans(spansOf(source, sources)));
    added.insert(0, [text]);
    addAfter(older.at(-1)?.item ?? after, added);
    for (const block of older) removeBlock(ydoc, block);
  };

  const rescuePicture = (after: Y.Item, picture: Y.XmlElement) => {
    const item = itemOf(picture);
    const attributes = Object.entries(picture.getAttributes());
    if (item !== null && losses.isLost(item.id)) {
      const image = new Y.XmlElement("docImage");
      for (const [name, value] of attributes) {
        if (value !== undefined) image.setAttribute(name, value);
      }
      addAfter(after, image);
      return;
    }
    for (const name of pictureWords) {
      const words: unknown = picture.getAttribute(name);
      const id = attributeItemOf(picture, name)?.id;
      if (
        typeof words !== "string" ||
        words.trim() === "" ||
        id === undefined ||
        !isWanted(id, id)
      ) {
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
        writeRepair(ydoc, () => shown.setAttribute(name, words));
        isChanged = true;
        continue;
      }
      rescueWords(after, "paragraph", { runs: [{ insert: words, attributes: {} }], sources: [id] });
    }
  };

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
      const id = words.sources.length === 0 ? undefined : itemOf(leaf)?.id;
      if (id === undefined) {
        continue;
      }
      const block = Y.getItem(ydoc.store, id).deleted
        ? undefined
        : leavesIn(ydoc).find((other) => nameOf(itemOf(other)!.id) === nameOf(id));
      if (block === undefined) {
        rescueWords(place, leaf.nodeName === "codeBlock" ? "codeBlock" : "paragraph", words);
      } else {
        isChanged = rescueInPlace(ydoc, block, leaf, isLost) || isChanged;
      }
    }
  }
  const rest = [...unseen].filter((block) => !answered.has(block));
  return letGo(ydoc, rest, rescued, side) || isChanged;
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
      const { sources: ids } = wordsOf(leaf, () => true);
      const before = texts.slice(0, at).reduce((sum, text) => sum + text.length, place.index);
      const holderOf = (id: Y.ID) => rescued.find(({ spans }) => spansHold(spans, id));
      // By the character before it, which was typed last, else by the one after.
      const block =
        ids
          .slice(0, before)
          .reverse()
          .find((id) => holderOf(id) !== undefined) ??
        ids.slice(before).find((id) => holderOf(id) !== undefined);
      const holder = block === undefined ? undefined : holderOf(block);
      if (holder === undefined) {
        return null;
      }
      const isBefore = new Set(ids.slice(0, before).map(nameOf));
      const { runs } = wordsOf(
        leaf,
        (_, id) => spansHold(holder.spans, id) && isBefore.has(nameOf(id)),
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

/** Words a repair wrote again. */
export interface Rewritten {
  /** Each character it wrote, and the one that is a copy of. */
  readonly copies: ReadonlyArray<{ readonly id: Y.ID; readonly of: Y.ID }>;
  /** The paragraph made for them and its run, of no use without them. */
  readonly holders: ReadonlyArray<Y.ID>;
}

/**
 * What repairs wrote again in `ydoc` of the words of `earlier`, the doc as it
 * was before them. Leaves out a block that does not say which words it holds,
 * or holds them no more as they were written.
 */
export const rewrittenSince = (ydoc: Y.Doc, earlier: Uint8Array): ReadonlyArray<Rewritten> => {
  const known = Y.decodeStateVector(Y.encodeStateVectorFromUpdate(earlier));
  const isNew = ({ client }: Y.ID) => isRepairClient(client) && !known.has(client);
  if (![...ydoc.store.clients.keys()].some((client) => isNew(Y.createID(client, 0)))) {
    return [];
  }
  const joined = leavesIn(ydoc)
    .flatMap(textsIn)
    .flatMap(charactersOf)
    .filter(({ id, source }) => id !== source && isNew(id))
    .map(({ id, source }) => ({ id, of: source }));
  const source = decodeYDocFromUpdate(earlier);
  try {
    const leaves = leavesIn(source);
    const blocks = rescuedIn(ydoc)
      .filter(({ item }) => isNew(item.id))
      .flatMap(({ element, item, spans }): ReadonlyArray<Rewritten> => {
        const text = element.get(0);
        const run = text instanceof Y.XmlText ? itemOf(text) : null;
        if (!(text instanceof Y.XmlText) || run === null) {
          return [];
        }
        const written = charactersOf(text).filter(({ id }) => id.client === item.id.client);
        const words = written.map(({ char }) => char).join("");
        for (const leaf of leaves) {
          const { runs, letters } = wordsOf(leaf, (_, id) => spansHold(spans, id));
          if (words !== "" && textOf(runs) === words) {
            const copies = written.flatMap(({ id }, at) => {
              // A space that keeps words apart goes with the one after it.
              const of = letters[at] ?? letters[at + 1];
              return of === null || of === undefined ? [] : [{ id, of }];
            });
            // Undo leaves a paragraph that still holds something, but takes any other block.
            const isParagraph = element.nodeName === "paragraph";
            return [{ copies, holders: isParagraph ? [item.id, run.id] : [] }];
          }
        }
        return [];
      });
    return joined.length === 0 ? blocks : [{ copies: joined, holders: [] }, ...blocks];
  } finally {
    source.destroy();
  }
};
