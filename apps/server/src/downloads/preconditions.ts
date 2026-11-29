/**
 * What a download request's conditional headers decide, evaluated in the
 * order RFC 9110 (section 13.2.2) gives, before any `Range` is looked at:
 *
 * 1. `If-Match`, compared strongly: no match is 412.
 * 2. `If-None-Match`, compared weakly: a match is 304 (the routes answer
 *    only `GET` and `HEAD`).
 *
 * `If-Unmodified-Since` and `If-Modified-Since` are ignored, as RFC 9110
 * allows for a server that sends no `Last-Modified`: this one never does,
 * so a cache revalidates with the entity tag. A condition that was not
 * evaluated never answers 304 or 412.
 *
 * The file's own tag is R2's `httpEtag`, which is always strong.
 */

/** What to answer: the file (whole or a range), 304 or 412. */
export type ConditionsOutcome = "send" | 304 | 412;

const entityTag = /(W\/)?("[^"]*")/g;

/**
 * Whether a list of entity tags (`*`, or tags separated by commas) names
 * the strong tag `etag`. A weak tag in the list matches only a weak
 * comparison.
 */
const namesTag = (header: string, etag: string, comparison: "strong" | "weak") =>
  header.trim() === "*" ||
  [...header.matchAll(entityTag)].some(
    ([, weak, opaque]) => opaque === etag && (comparison === "weak" || weak === undefined),
  );

/** What the request's `If-Match` and `If-None-Match` decide for a stored file tagged `etag`. */
export const conditionsOutcomeOf = (
  headers: Readonly<Record<string, string | undefined>>,
  etag: string,
): ConditionsOutcome => {
  const ifMatch = headers["if-match"];
  if (ifMatch !== undefined && !namesTag(ifMatch, etag, "strong")) {
    return 412;
  }
  const ifNoneMatch = headers["if-none-match"];
  if (ifNoneMatch !== undefined && namesTag(ifNoneMatch, etag, "weak")) {
    return 304;
  }
  return "send";
};
