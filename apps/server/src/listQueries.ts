import { isUtcInstantText } from "@zeke/shared/utcInstants";

/**
 * The query of a workspace list that pages back in time (`GET threads`,
 * `GET inbox`): `unreadsOnly=1`, a `limit`, a cursor of two halves (a
 * stored time and a key), and any names of the list's own.
 */

/** The names and bounds of one list's query. */
export interface ListQueryForm {
  /** The list's own names besides `unreadsOnly`, `limit` and the cursor's. */
  readonly ownNames: ReadonlyArray<string>;
  /** The cursor's names: its time, then its key. */
  readonly cursorNames: readonly [time: string, key: string];
  readonly pageSize: number;
  readonly maxLimit: number;
}

/** A query of {@link readListQuery}: the cursor's key as sent, for the list to check. */
export interface ListQuery {
  readonly unreadsOnly: boolean;
  readonly limit: number;
  readonly cursor: { readonly time: string; readonly key: string } | undefined;
}

/**
 * `query` as a list of `form` takes it, or `undefined` when it is not
 * one: only known names, each at most once, `unreadsOnly` only as `1`, a
 * whole `limit` of 1 to `maxLimit` (`pageSize` when left out), and both
 * cursor halves or neither, its time an instant (`isUtcInstantText`).
 */
export const readListQuery = (query: URLSearchParams, form: ListQueryForm) => {
  const names = [...query.keys()];
  const known = new Set(["unreadsOnly", "limit", ...form.cursorNames, ...form.ownNames]);
  if (names.some((name) => !known.has(name)) || new Set(names).size !== names.length) {
    return undefined;
  }
  const unreadsOnly = query.get("unreadsOnly");
  if (unreadsOnly !== null && unreadsOnly !== "1") {
    return undefined;
  }
  const rawLimit = query.get("limit");
  const limit = rawLimit === null ? form.pageSize : Number(rawLimit);
  if (
    (rawLimit !== null && !/^[1-9][0-9]{0,2}$/.test(rawLimit)) ||
    limit < 1 ||
    limit > form.maxLimit
  ) {
    return undefined;
  }
  const time = query.get(form.cursorNames[0]);
  const key = query.get(form.cursorNames[1]);
  if ((time === null) !== (key === null) || (time !== null && !isUtcInstantText(time))) {
    return undefined;
  }
  const result: ListQuery = {
    unreadsOnly: unreadsOnly === "1",
    limit,
    cursor: time === null || key === null ? undefined : { time, key },
  };
  return result;
};
