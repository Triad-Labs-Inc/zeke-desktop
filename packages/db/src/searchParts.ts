import { hasSearchText, type SearchSort, type SearchTextParts } from "@zeke/shared/searchQuery";
import { sql, type SQL } from "drizzle-orm";
import { searchTextOf, searchVectorOf } from "./schema.ts";
import type { SearchCursorDetails } from "./searchRows.ts";

/**
 * The parts every workspace search statement that matches free text and
 * pages by time shares (`search.ts`, `searchDocs.ts`): the `tsquery`, its
 * rank, and the order and cursor of `newest` and `relevant`.
 */

/** What the order and the cursor read of a search. */
export interface SearchOrder {
  readonly sort: SearchSort;
  readonly cursor?: SearchCursorDetails | undefined;
}

/** The query's own words, lexed as `searchVectorOf` lexes a text. */
const asWords = (text: string) => searchVectorOf(sql`${text}::text`);

/**
 * The `tsquery` of `parts`, or `undefined` with no free text: every word
 * by its start, the words lexed as the index lexes the text (a lexeme
 * never holds a quote or a backslash, which `searchVectorOf` turns into
 * space, so quoting it is safe), and each phrase in order. With no lexeme
 * at all it is null, which matches nothing.
 */
export const searchQueryExpression = (parts: SearchTextParts): SQL | undefined => {
  if (!hasSearchText(parts)) {
    return undefined;
  }
  const queries: Array<SQL> = [];
  if (parts.words.length > 0) {
    queries.push(searchWordsQuery(parts.words.join(" ")));
  }
  for (const phrase of parts.phrases) {
    queries.push(searchPhraseQuery(phrase));
  }
  return sql`(${sql.join(queries, sql` && `)})`;
};

/** The `tsquery` of `text`'s words, each by its start, all of them, as {@link searchQueryExpression}. */
export const searchWordsQuery = (text: string) => sql`to_tsquery('simple'::regconfig, (
  select string_agg('''' || lexeme || ''':*', ' & ')
  from unnest(tsvector_to_array(${asWords(text)})) as lexeme
))`;

/** The `tsquery` of one quoted phrase: its words in order. */
export const searchPhraseQuery = (phrase: string) =>
  sql`phraseto_tsquery('simple'::regconfig, ${searchTextOf(sql`${phrase}::text`)})`;

/**
 * One `tsquery` for each word and each phrase of `parts`, never null: a
 * term with no lexeme (`½`) is the empty `tsquery`, which matches nothing
 * and drops out of `||`, so the other terms still count.
 */
export const searchTermQueries = (parts: SearchTextParts): ReadonlyArray<SQL> =>
  [
    ...parts.words.map((word) => searchWordsQuery(word)),
    ...parts.phrases.map((phrase) => searchPhraseQuery(phrase)),
  ].map((term) => sql`coalesce(${term}, ''::tsquery)`);

/**
 * A `tsquery` that matches any one term of `parts` ({@link searchTermQueries}),
 * for ranking and picking an excerpt when the terms may be spread over
 * several texts; `undefined` with no free text. With no lexeme in any term
 * it is empty (`numnode` 0).
 */
export const searchAnyTermQuery = (parts: SearchTextParts): SQL | undefined => {
  if (!hasSearchText(parts)) {
    return undefined;
  }
  return sql`(${sql.join([...searchTermQueries(parts)], sql` || `)})`;
};

/** Rows past the cursor in `order` (`rank desc, at desc, id desc`). */
export const pastSearchCursor = (
  query: SearchOrder,
  rank: SQL,
  at: SQL,
  id: SQL,
): SQL | undefined => {
  const { cursor } = query;
  if (cursor === undefined) {
    return undefined;
  }
  return query.sort === "relevant"
    ? sql`(${rank}, ${at}, ${id}) < (${cursor.rank}::real, ${cursor.key}::timestamptz, ${cursor.id}::uuid)`
    : sql`(${at}, ${id}) < (${cursor.key}::timestamptz, ${cursor.id}::uuid)`;
};

/** The order of rows paged by time, by `query.sort`. */
export const searchOrderOf = (query: SearchOrder, rank: SQL, at: SQL, id: SQL) =>
  query.sort === "relevant"
    ? sql`${rank} desc, ${at} desc, ${id} desc`
    : sql`${at} desc, ${id} desc`;

/** How well `vector` matches `tsquery`; 0 with no free text. */
export const searchRankOf = (vector: SQL, tsquery: SQL | undefined) =>
  tsquery === undefined ? sql`0::real` : sql`ts_rank(${vector}, ${tsquery})`;
