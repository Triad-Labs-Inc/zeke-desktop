import type { DirectoryApp } from "../../connectionDirectory/directoryApp.ts";

/**
 * Finds listed apps by what somebody wants done ("look up a payment"), with
 * plain word matching: every keystroke is answered here, and goes nowhere.
 */

type SearchedApp = Pick<
  DirectoryApp,
  "name" | "maker" | "category" | "summary" | "words" | "topics" | "tools"
>;

/** Words that say no more than "find me an app". Alone, they are searched for all the same. */
const everydayWords = new Set(
  `a about add all an and any app apps are at can change check create do edit existing file find for from
  get how i in is it let list look make me my need new of on open or our please read search see
  send show some somebody someone something that the their them this to tool tools up update use
  want we what where which who why with write you your`.split(/\s+/),
);

const wordsOf = (text: string): ReadonlyArray<string> =>
  text
    .normalize("NFD")
    .replace(/\p{Mn}/gu, "")
    .toLowerCase()
    .replace(/['’]/gu, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== "");

/** "queries" and "query", "boxes" and "box", "refunds" and "refund" are one word. */
const singular = (word: string): string =>
  word.length < 4 || word.endsWith("ss")
    ? word
    : word.endsWith("ies")
      ? `${word.slice(0, -3)}y`
      : /(?:ss|x|ch|sh|zz)es$/u.test(word)
        ? word.slice(0, -2)
        : word.endsWith("s")
          ? word.slice(0, -1)
          : word;

/** At most this many letters may follow: "deploy" and "deployment". */
const longestEnding = 4;

const isSameStart = (wanted: string, word: string): boolean =>
  word.startsWith(wanted) ||
  (word.length >= 4 && wanted.startsWith(word) && wanted.length - word.length <= longestEnding);

/** Whether `a` becomes `b` with `most` letters added, left out, swapped or mistyped. */
const isWithin = (a: string, b: string, most: number): boolean => {
  if (Math.abs(a.length - b.length) > most) {
    return false;
  }
  let beforeLast: ReadonlyArray<number> = [];
  let last: ReadonlyArray<number> = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const isSame = a[i - 1] === b[j - 1];
      let cost = Math.min(
        (last[j] ?? 0) + 1,
        (row[j - 1] ?? 0) + 1,
        (last[j - 1] ?? 0) + (isSame ? 0 : 1),
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        cost = Math.min(cost, (beforeLast[j - 2] ?? 0) + 1);
      }
      row.push(cost);
    }
    beforeLast = last;
    last = row;
  }
  return (last[b.length] ?? 0) <= most;
};

const isTypo = (wanted: string, word: string): boolean =>
  wanted.length >= 4 && wanted[0] === word[0] && isWithin(wanted, word, wanted.length < 8 ? 1 : 2);

interface Field {
  readonly weight: number;
  readonly words: ReadonlySet<string>;
}

const field = (weight: number, ...texts: ReadonlyArray<string>): Field => ({
  weight,
  words: new Set(texts.flatMap(wordsOf).map(singular)),
});

const fieldsOf = (app: SearchedApp): ReadonlyArray<Field> => [
  field(100, app.name, app.maker),
  field(40, app.summary),
  field(30, ...app.words),
  field(15, ...Object.values(app.topics), ...app.tools.flatMap(({ name, title }) => [name, title])),
  field(10, app.category),
];

const bestOf = (
  fields: ReadonlyArray<Field>,
  matches: (word: string) => boolean,
  share: number,
): number => {
  // The heaviest field comes first.
  const found = fields.find(({ words }) => [...words].some(matches));
  return found === undefined ? 0 : found.weight * share;
};

const closeness = (fields: ReadonlyArray<Field>, wanted: string): number =>
  Math.max(
    bestOf(fields, (word) => word === wanted, 1),
    bestOf(fields, (word) => isSameStart(wanted, word), 0.7),
  );

/**
 * A search over `apps`. Best first, and in the order of `apps` where two are as
 * good; nothing at all for a search only half of which was understood.
 */
export const makeConnectionSearch = <App extends SearchedApp>(apps: ReadonlyArray<App>) => {
  const indexed = apps.map((app) => ({ app, fields: fieldsOf(app) }));
  return (query: string): ReadonlyArray<App> => {
    const all = wordsOf(query);
    const telling = all.filter((word) => !everydayWords.has(word));
    // The "a" of "read a file" begins a word of every app.
    const long = all.filter((word) => word.length > 1);
    const searched = telling.length > 0 ? telling : long.length > 0 ? long : all;
    const wanted = [...new Set(searched.map(singular))];
    if (wanted.length === 0) {
      return [];
    }
    const scores = wanted.map((word) => {
      const close = indexed.map(({ fields }) => closeness(fields, word));
      // A word some app does have was typed as it was meant.
      return close.some((score) => score > 0)
        ? close
        : indexed.map(({ fields }) => bestOf(fields, (other) => isTypo(word, other), 0.4));
    });
    const found = indexed.map(({ app }, index) => {
      const own = scores.map((ofWord) => ofWord[index] ?? 0);
      return {
        app,
        understood: own.filter((score) => score > 0).length,
        score: own.reduce((sum, score) => sum + score, 0),
      };
    });
    const most = Math.max(...found.map(({ understood }) => understood));
    return most * 2 <= wanted.length
      ? []
      : found
          .filter(({ understood }) => understood === most)
          .toSorted((a, b) => b.score - a.score)
          .map(({ app }) => app);
  };
};

/** Whether a name somebody gave an app has what was typed, for one Zeke knows nothing else of. */
export const isNamed = (name: string, query: string): boolean => {
  const wanted = wordsOf(query).join(" ");
  return wanted !== "" && wordsOf(name).join(" ").includes(wanted);
};
