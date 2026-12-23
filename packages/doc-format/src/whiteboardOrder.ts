import { randomBytes } from "./randomUuid.ts";

/**
 * Order keys: an item's place from back to front, as text compared by code
 * unit. A key between any two others exists without touching either, and
 * ends in random digits, so two people placing items at the same spot at
 * once get different keys, in one order everyone agrees on.
 *
 * The first {@link headLength} digits count up for each item put on top and
 * down for each put at the bottom, so keys stay short on a board that only
 * grows; only keys placed between two neighbours get longer.
 */

const digits = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const base = digits.length;
const headLength = 5;
const tailLength = 3;
const headCount = base ** headLength;

/** The longest key read; one longer could only be made to fill the board. */
const orderKeyMaxLength = 1_000;

const orderKeyPattern = /^[0-9A-Za-z]+$/;

export const isWhiteboardOrderKey = (value: unknown): value is string =>
  typeof value === "string" && value.length <= orderKeyMaxLength && orderKeyPattern.test(value);

const digitAt = (key: string, index: number) =>
  index < key.length ? digits.indexOf(key[index]!) : 0;

/** `length` random digits. */
export const randomBase62 = (length: number): string =>
  Array.from(randomBytes(length), (byte) => digits[byte % base]!).join("");

/** Random digits, the last never `0`: no key can go between `k` and `k0`. */
const randomTail = () =>
  `${randomBase62(tailLength - 1)}${digits[1 + (randomBytes(1)[0]! % (base - 1))]!}`;

const withTail = (key: string) => `${key.slice(0, orderKeyMaxLength - tailLength)}${randomTail()}`;

const headOf = (key: string) => {
  let head = 0;
  for (let index = 0; index < headLength; index += 1) head = head * base + digitAt(key, index);
  return head;
};

const headText = (head: number) => {
  let text = "";
  for (let rest = head; text.length < headLength; rest = Math.floor(rest / base)) {
    text = `${digits[rest % base]!}${text}`;
  }
  return text;
};

/** A key after `after` and before `before`, halfway; `""` and `null` are the two ends. */
const halfway = (after: string, before: string | null): string => {
  let prefix = "";
  let upper = before;
  for (let index = 0; ; index += 1) {
    const low = digitAt(after, index);
    const high = upper === null ? base : digitAt(upper, index);
    if (high - low >= 2) return withTail(prefix + digits[low + Math.floor((high - low) / 2)]!);
    prefix += digits[low]!;
    // Past the first digit that differs, anything after `after` is before `before`.
    // Keys out of order, or with nothing between them, only have to end somewhere.
    if (high !== low || (upper !== null && index >= upper.length)) upper = null;
  }
};

const keyBetween = (after: string | null, before: string | null): string => {
  if (after !== null && before !== null) return halfway(after, before);
  if (after !== null) {
    const head = headOf(after) + 1;
    return head < headCount ? withTail(headText(head)) : halfway(after, null);
  }
  if (before !== null) {
    const head = headOf(before) - 1;
    return head >= 0 ? withTail(headText(head)) : halfway("", before);
  }
  return withTail(headText(Math.floor(headCount / 2)));
};

/**
 * `count` new keys in ascending order, all after `after` and before
 * `before`; `null` for no neighbour on that side.
 */
export const whiteboardOrderKeysBetween = (
  after: string | null,
  before: string | null,
  count: number,
): Array<string> => {
  if (count <= 0) return [];
  if (after !== null && before !== null) {
    // Halving rather than going one by one keeps many keys in one gap short.
    const middle = keyBetween(after, before);
    const left = Math.floor((count - 1) / 2);
    return [
      ...whiteboardOrderKeysBetween(after, middle, left),
      middle,
      ...whiteboardOrderKeysBetween(middle, before, count - 1 - left),
    ];
  }
  const keys: Array<string> = [];
  if (before !== null) {
    let next = before;
    for (let index = 0; index < count; index += 1) {
      next = keyBetween(null, next);
      keys.push(next);
    }
    return keys.reverse();
  }
  let last = after;
  for (let index = 0; index < count; index += 1) {
    last = keyBetween(last, null);
    keys.push(last);
  }
  return keys;
};

/** Back to front: by order key, then by id for two items with the same one. */
export const compareWhiteboardOrder = (
  a: { readonly order: string; readonly id: string },
  b: { readonly order: string; readonly id: string },
): number =>
  a.order < b.order ? -1 : a.order > b.order ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
