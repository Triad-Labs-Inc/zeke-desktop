/**
 * Keeps the object a screen already has when a new one says the same, so
 * React can skip what did not change. Both compare every field an object
 * has, never a list of names, so a field added later is compared too.
 */

const sameFields = (a: object, b: object, same: (x: unknown, y: unknown) => boolean): boolean => {
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && same(Reflect.get(a, key), Reflect.get(b, key)))
  );
};

const isPlainObject = (value: unknown): value is object =>
  typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype;

/**
 * Whether two values of plain data (objects, arrays and simple values) say
 * the same. Anything else, a `Map` or a `Date`, is the same only when it is
 * the same object: at worst something is drawn once too often.
 */
const sameContent = (a: unknown, b: unknown): boolean =>
  Object.is(a, b) ||
  (Array.isArray(a) && Array.isArray(b) && sameFields(a, b, sameContent)) ||
  (isPlainObject(a) && isPlainObject(b) && sameFields(a, b, sameContent));

/** Answers the object it answered last until one of its fields is another value (`Object.is`). */
export const createPartKeeper = <Part extends object>() => {
  let last: Part | null = null;
  return (part: Part): Part => {
    if (last === null || !sameFields(last, part, Object.is)) {
      last = part;
    }
    return last;
  };
};

/**
 * Keeps a list's rows by id. Each call of the answer starts the list over
 * and gives what to pass every row through: the row of the last list when
 * it says the same, or else the new one. A row left out is forgotten.
 */
export const createRowKeeper = <Row extends { readonly id: string }>() => {
  let kept: ReadonlyMap<string, Row> = new Map();
  return () => {
    const before = kept;
    const now = new Map<string, Row>();
    kept = now;
    return (row: Row): Row => {
      const known = before.get(row.id);
      const answer = known !== undefined && sameContent(known, row) ? known : row;
      now.set(row.id, answer);
      return answer;
    };
  };
};
