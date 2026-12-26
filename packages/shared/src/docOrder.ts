/**
 * The order people arrange docs, folders and Spaces in, in a file that
 * imports nothing, so the server, the desktop window and the phone place an
 * item by the same rule and an app can show a drop before the server answers.
 *
 * Every item has an order key (`position`) or none. In one place (a person's
 * docs outside Spaces, one folder, a Space's top) those with no key come
 * first, newest created first, then the others by key ({@link byOrder}). So
 * a new item is on top without a write to any other row.
 *
 * A key is a fractional index: base 62 text, compared code unit by code unit
 * (`COLLATE "C"` in Postgres), with a new key always possible between two
 * different ones. Its first letter says how many digits of whole number
 * follow (`a` one, `b` two, …; `Z` one, `Y` two, … below zero), and the rest
 * is a fraction that never ends in `0`. The whole number keeps keys short
 * when items are always added at one end.
 */

const digits = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

const firstKey = "a0";

/** Past this length {@link orderKeyBetween} gives up, and the place gets fresh, short keys. */
export const orderKeyMaxLength = 64;

/** How many characters of a key are its whole number, from its first letter; 0 for no letter. */
const wholeLengthOf = (key: string) => {
  const head = key.charAt(0);
  if (head >= "a" && head <= "z") {
    return head.charCodeAt(0) - "a".charCodeAt(0) + 2;
  }
  return head >= "A" && head <= "Z" ? "Z".charCodeAt(0) - head.charCodeAt(0) + 2 : 0;
};

const isOrderKey = (key: string) => {
  const whole = wholeLengthOf(key);
  return (
    whole > 0 &&
    key.length >= whole &&
    /^[0-9A-Za-z]+$/.test(key) &&
    (key.length === whole || !key.endsWith("0"))
  );
};

/** The whole number after (`step` 1) or before (-1) `whole`; `undefined` past the last one. */
const nextWhole = (whole: string, step: 1 | -1): string | undefined => {
  const wrapped = step === 1 ? "0" : "z";
  let tail = "";
  for (let at = whole.length - 1; at > 0; at -= 1) {
    const digit = digits.charAt(digits.indexOf(whole.charAt(at)) + step);
    if (digit !== "") {
      return whole.slice(0, at) + digit + tail;
    }
    tail += wrapped;
  }
  // Every digit wrapped: the next letter, with a digit more or less.
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  const head = letters.charAt(letters.indexOf(whole.charAt(0)) + step);
  return head === "" ? undefined : head + wrapped.repeat(wholeLengthOf(head) - 1);
};

/** A fraction between two, `low` before `high` (`null` for one whole), neither ending in `0`. */
const fractionBetween = (low: string, high: string | null): string => {
  if (high !== null) {
    let same = 0;
    while ((low.charAt(same) || "0") === high.charAt(same)) {
      same += 1;
    }
    if (same > 0) {
      return high.slice(0, same) + fractionBetween(low.slice(same), high.slice(same));
    }
  }
  const from = low === "" ? 0 : digits.indexOf(low.charAt(0));
  const to = high === null ? digits.length : digits.indexOf(high.charAt(0));
  if (to - from > 1) {
    return digits.charAt(Math.round((from + to) / 2));
  }
  return high !== null && high.length > 1
    ? high.charAt(0)
    : digits.charAt(from) + fractionBetween(low.slice(1), null);
};

/**
 * A key that sorts after `before` and before `after`, `null` for no item on
 * that side. `undefined` when there is no room: the two are equal or in the
 * wrong order, one is no key, or the new one would be longer than
 * {@link orderKeyMaxLength}.
 */
export const orderKeyBetween = (
  before: string | null,
  after: string | null,
): string | undefined => {
  if (
    (before !== null && !isOrderKey(before)) ||
    (after !== null && !isOrderKey(after)) ||
    (before !== null && after !== null && before >= after)
  ) {
    return undefined;
  }
  const key = keyBetween(before, after);
  return key === undefined || key.length > orderKeyMaxLength ? undefined : key;
};

const keyBetween = (before: string | null, after: string | null): string | undefined => {
  if (before === null) {
    if (after === null) {
      return firstKey;
    }
    const whole = after.slice(0, wholeLengthOf(after));
    // `after` has a fraction: its whole number alone sorts before it.
    return whole < after ? whole : nextWhole(whole, -1);
  }
  const whole = before.slice(0, wholeLengthOf(before));
  const fraction = before.slice(whole.length);
  if (after !== null && after.startsWith(whole)) {
    return whole + fractionBetween(fraction, after.slice(whole.length));
  }
  const next = nextWhole(whole, 1);
  return next === undefined || (after !== null && next >= after)
    ? whole + fractionBetween(fraction, null)
    : next;
};

/** Which item: `Kind` is `doc` or `folder` in a place of docs. */
export interface OrderedRef<Kind extends string = string> {
  readonly kind: Kind;
  readonly id: string;
}

/** What the order of an item is read from. */
export interface Ordered {
  readonly id: string;
  /** Missing, as from a server from before the order, reads as no key. */
  readonly position?: string | null | undefined;
  /** An ISO date in UTC (`Date.toISOString`), as the wire carries it. */
  readonly createdAt: string;
}

/**
 * Whether the server keeps the order of `items`: each says its `position`,
 * set or `null`. One from before the order sends none, and its lists stay
 * in the order they had.
 */
export const hasOrder = (items: ReadonlyArray<Pick<Ordered, "position">>): boolean =>
  items.every(({ position }) => position !== undefined);

/** The order of the items of one place: see the top of this file. */
export const byOrder = (first: Ordered, second: Ordered): number => {
  const [a, b] = [first.position ?? null, second.position ?? null];
  if (a !== b) {
    if (a === null) return -1;
    if (b === null) return 1;
    return a < b ? -1 : 1;
  }
  if (a === null && first.createdAt !== second.createdAt) {
    return first.createdAt > second.createdAt ? -1 : 1;
  }
  return first.id < second.id ? -1 : first.id > second.id ? 1 : 0;
};

/** One item's new key. */
export interface OrderChange<Kind extends string = string> extends OrderedRef<Kind> {
  readonly position: string;
}

/**
 * The keys to write so that `moving` comes right after `after` (`null` for
 * the top) among `items`, everything in the place, in any order; `moving` is
 * among them or comes from elsewhere. None when it is there already;
 * `undefined` when `after` is not one of the other items.
 *
 * Usually one key, `moving`'s. Items with no key that it goes above get one
 * too, since those always come first, and the whole place gets fresh keys
 * when there is no room between its two neighbours.
 */
export const placeAfter = <Kind extends string>(
  items: ReadonlyArray<Ordered & OrderedRef<Kind>>,
  moving: OrderedRef<Kind>,
  after: OrderedRef<Kind> | null,
): ReadonlyArray<OrderChange<Kind>> | undefined => {
  const is = (ref: OrderedRef<Kind>) => (item: OrderedRef<Kind>) =>
    item.kind === ref.kind && item.id === ref.id;
  const sorted = [...items].sort(byOrder);
  const from = sorted.findIndex(is(moving));
  const others = sorted.filter((item) => !is(moving)(item));
  const at = after === null ? 0 : others.findIndex(is(after)) + 1;
  if (after !== null && at === 0) {
    return undefined;
  }
  if (from === at) {
    return [];
  }
  const above = others.slice(0, at);
  const below = others.slice(at);
  const changes: Array<OrderChange<Kind>> = [];
  let next = below.find((item) => (item.position ?? null) !== null)?.position ?? null;
  for (const item of below.filter((each) => (each.position ?? null) === null).reverse()) {
    const position = orderKeyBetween(null, next);
    if (position === undefined) {
      return freshKeys([...above, moving, ...below]);
    }
    changes.push({ kind: item.kind, id: item.id, position });
    next = position;
  }
  const position = orderKeyBetween(above.at(-1)?.position ?? null, next);
  return position === undefined
    ? freshKeys([...above, moving, ...below])
    : [...changes, { kind: moving.kind, id: moving.id, position }];
};

/** A key for each of `items`, in the order given; those that have theirs already left out. */
const freshKeys = <Kind extends string>(
  items: ReadonlyArray<OrderedRef<Kind> & Partial<Ordered>>,
): ReadonlyArray<OrderChange<Kind>> => {
  const changes: Array<OrderChange<Kind>> = [];
  let whole = firstKey;
  for (const item of items) {
    if (item.position !== whole) {
      changes.push({ kind: item.kind, id: item.id, position: whole });
    }
    // The whole numbers from `a0` up never run out.
    whole = nextWhole(whole, 1) ?? whole;
  }
  return changes;
};
