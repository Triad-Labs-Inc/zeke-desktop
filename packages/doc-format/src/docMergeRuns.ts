import * as Y from "yjs";
import { isRepairClient, writeRepair } from "./docMergeClients.ts";

/**
 * Words a repair copied into another run of the same paragraph (`docMerge.ts`):
 * both sides typed the first words of a blank line, and their two runs were
 * joined, as whoever writes there next would do. The person may still be
 * writing in the run that is gone, so the run that is left says of each copied
 * character which one it is a copy of, in an attribute readers of a doc pass
 * over. The next merge then takes away what the person has deleted since, and
 * puts what they added where they typed it.
 */

/** `text`'s runs: `toDelta` is typed `any`, each op is `{ insert, attributes? }`. */
export const deltaOf = (text: Y.XmlText): ReadonlyArray<object> => {
  const delta: unknown = text.toDelta();
  const ops: ReadonlyArray<unknown> = Array.isArray(delta) ? delta : [];
  return ops.filter((op) => typeof op === "object" && op !== null);
};

/** Yjs has no other name for the item that holds `type` in its doc. */
// oxlint-disable-next-line eslint/no-underscore-dangle
export const itemOf = (type: Y.XmlElement | Y.XmlText): Y.Item | null => type._item;

/** Nor for the item that holds an attribute. */
export const attributeItemOf = (type: Y.XmlElement | Y.XmlText, name: string): Y.Item | undefined =>
  // oxlint-disable-next-line eslint/no-underscore-dangle
  type._map.get(name);

export const nameOf = ({ client, clock }: Y.ID) => `${client}:${clock}`;

export const textsIn = (block: Y.XmlFragment): ReadonlyArray<Y.XmlText> =>
  block.toArray().filter((child) => child instanceof Y.XmlText);

/** What a repair copied into a run: by the clock of each copy, the character it is a copy of. */
interface Copied {
  readonly client: number;
  readonly sources: ReadonlyMap<number, Y.ID>;
}

const copiedPrefix = "copied-";

/** The copies `[clock, source]`, as spans of characters that follow each other in both. */
const writeSources = (copies: ReadonlyArray<readonly [number, Y.ID]>): string => {
  const spans: Array<{ clock: number; client: number; from: number; length: number }> = [];
  for (const [clock, { client, clock: from }] of copies) {
    const last = spans.at(-1);
    if (
      last?.client === client &&
      last.from + last.length === from &&
      last.clock + last.length === clock
    ) {
      last.length += 1;
    } else {
      spans.push({ clock, client, from, length: 1 });
    }
  }
  return spans
    .map((span) =>
      [span.clock, span.client, span.from, span.length].map((part) => part.toString(36)).join("-"),
    )
    .join("_");
};

const readSources = (value: string): ReadonlyMap<number, Y.ID> => {
  const sources = new Map<number, Y.ID>();
  for (const span of value.split("_")) {
    const [clock = 0, client = 0, from = 0, length = 0] = span
      .split("-")
      .map((part) => Number.parseInt(part, 36));
    for (let at = 0; at < length; at += 1) {
      sources.set(clock + at, Y.createID(client, from + at));
    }
  }
  return sources;
};

const copiedIn = (text: Y.XmlText): ReadonlyArray<Copied> =>
  Object.entries(text.getAttributes()).flatMap(([name, value]) => {
    const client = attributeItemOf(text, name)?.id.client;
    const isCopied = name.startsWith(copiedPrefix) && typeof value === "string";
    return isCopied && client !== undefined && isRepairClient(client)
      ? [{ client, sources: readSources(value) }]
      : [];
  });

interface Character {
  readonly id: Y.ID;
  /** The character it is a copy of, or itself. */
  readonly source: Y.ID;
  readonly char: string;
}

/** Each character `text` shows, in order. */
export const charactersOf = (text: Y.XmlText): ReadonlyArray<Character> => {
  const copied = new Map(copiedIn(text).map(({ client, sources }) => [client, sources]));
  return Y.getTypeChildren(text).flatMap(({ deleted, id, content }) =>
    deleted || !(content instanceof Y.ContentString)
      ? []
      : content.str.split("").map((char, at) => {
          const own = Y.createID(id.client, id.clock + at);
          return { id: own, source: copied.get(id.client)?.get(own.clock) ?? own, char };
        }),
  );
};

/** Writes `words`, copies of `sources`, into `text` at `index`, as a repair. */
const copyInto = (
  ydoc: Y.Doc,
  textOrNew: () => Y.XmlText,
  index: number,
  words: ReadonlyArray<object>,
  sources: ReadonlyArray<Y.ID>,
) => {
  writeRepair(ydoc, () => {
    const text = textOrNew();
    text.applyDelta(index === 0 ? [...words] : [{ retain: index }, ...words]);
    const [first] = sources;
    if (first === undefined) return;
    const copies = charactersOf(text)
      .filter(({ id }) => id.client === ydoc.clientID)
      .map(({ id }, at) => [id.clock, sources[at]!] as const);
    const name = `${copiedPrefix}${first.client.toString(36)}-${first.clock.toString(36)}`;
    text.setAttribute(name, writeSources(copies));
  });
};

/** Joins to `text` the run beside it, `next`, which its paragraph is then to lose. */
export const joinRun = (ydoc: Y.Doc, text: Y.XmlText, next: Y.XmlText): void => {
  const sources = charactersOf(next).map(({ source }) => source);
  copyInto(ydoc, () => text, text.length, deltaOf(next), sources);
};

/**
 * Where among `texts` the characters `before` end, or `after` start: beside
 * the nearest of them that is there, itself or a copy. `null` for none.
 */
export const placeBeside = (
  texts: ReadonlyArray<Y.XmlText>,
  before: ReadonlyArray<Y.ID>,
  after: ReadonlyArray<Y.ID>,
): { readonly text: Y.XmlText; readonly index: number } | null => {
  const places = new Map<string, { readonly text: Y.XmlText; readonly index: number }>();
  for (const text of texts) {
    for (const [index, { id, source }] of charactersOf(text).entries()) {
      places.set(nameOf(id), { text, index });
      places.set(nameOf(source), { text, index });
    }
  }
  const last = [...before].reverse().find((id) => places.has(nameOf(id)));
  if (last !== undefined) {
    const { text, index } = places.get(nameOf(last))!;
    return { text, index: index + 1 };
  }
  const next = after.find((id) => places.has(nameOf(id)));
  return next === undefined ? null : places.get(nameOf(next))!;
};

/**
 * Puts back in `block` the words of `leaf`, the same paragraph in another
 * copy, that were lost with the run they were typed in. Answers whether
 * there were any.
 */
export const rescueInPlace = (
  ydoc: Y.Doc,
  block: Y.XmlElement,
  leaf: Y.XmlElement,
  isWanted: (id: Y.ID, source: Y.ID) => boolean,
): boolean => {
  let isAnyPut = false;
  for (const run of textsIn(leaf)) {
    const characters = charactersOf(run);
    const sources = characters.map(({ source }) => source);
    for (let from = 0; from < characters.length; from += 1) {
      let to = from;
      while (to < characters.length && isWanted(characters[to]!.id, characters[to]!.source)) {
        to += 1;
      }
      if (to === from) continue;
      const texts = textsIn(block);
      const place = placeBeside(texts, sources.slice(0, from), sources.slice(to));
      const text = place?.text ?? texts.at(-1);
      const words = characters.slice(from, to).map(({ char }) => char);
      copyInto(
        ydoc,
        () => {
          if (text !== undefined) return text;
          const added = new Y.XmlText();
          block.insert(0, [added]);
          return added;
        },
        place?.index ?? text?.length ?? 0,
        [{ insert: words.join("") }],
        sources.slice(from, to),
      );
      isAnyPut = true;
      from = to;
    }
  }
  return isAnyPut;
};

/** What one of the two states merged knows of characters, whatever the other did with them. */
export interface SideView {
  readonly hasSeen: (client: number) => boolean;
  /**
   * `shown` or `gone`, taken away or written elsewhere; the id of its own copy
   * where it shows one instead; `unknown` when it never heard of `id`.
   */
  readonly fateOf: (id: Y.ID) => "unknown" | "shown" | "gone" | Y.ID;
}

export const sideViewOf = (source: Y.Doc, texts: ReadonlyArray<Y.XmlText>): SideView => {
  const copies = new Map<string, Y.ID>();
  for (const text of texts) {
    for (const { id, source: of } of charactersOf(text)) {
      if (id !== of) copies.set(nameOf(of), id);
    }
  }
  return {
    hasSeen: (client) => Y.getState(source.store, client) > 0,
    fateOf: (id) => {
      if (Y.getState(source.store, id.client) <= id.clock) return "unknown";
      if (!Y.getItem(source.store, id).deleted) return "shown";
      return copies.get(nameOf(id)) ?? "gone";
    },
  };
};

const isShown = (ydoc: Y.Doc, id: Y.ID) => !Y.getItem(ydoc.store, id).deleted;

/**
 * Whether `copy`, a repair's copy of `of`, was lost with the run it is in but
 * need not come back: `other`, the side that took the run away without having
 * seen the copy, had taken the character away too or wrote it elsewhere, or
 * its own copy stays. Of two copies lost together one comes back, the one with
 * the lower id, so that every copy of the doc brings back the same one.
 */
export const isLetGo = (ydoc: Y.Doc, copy: Y.ID, of: Y.ID, other: SideView): boolean => {
  if (copy === of || other.hasSeen(copy.client)) return false;
  const fate = other.fateOf(of);
  if (typeof fate === "string") return fate === "gone";
  return isShown(ydoc, fate) || fate.client < copy.client;
};

/**
 * Takes away the copies in `texts` of characters that `side` knows and has no
 * more, though it has not seen the copies: the person deleted them, or wrote
 * them elsewhere. Of two copies the one with the higher id goes. Answers
 * whether any went.
 */
export const letGoOfCopies = (
  ydoc: Y.Doc,
  texts: ReadonlyArray<Y.XmlText>,
  side: SideView,
): boolean => {
  let isAnyGone = false;
  for (const text of texts) {
    if (copiedIn(text).every(({ client }) => side.hasSeen(client))) continue;
    const characters = charactersOf(text);
    for (let index = characters.length - 1; index >= 0; index -= 1) {
      const { id, source: of } = characters[index]!;
      if (id === of || side.hasSeen(id.client)) continue;
      const fate = side.fateOf(of);
      const isNeedless =
        typeof fate === "string" ? fate === "gone" : isShown(ydoc, fate) && fate.client < id.client;
      if (isNeedless) {
        text.delete(index, 1);
        isAnyGone = true;
      }
    }
  }
  return isAnyGone;
};
