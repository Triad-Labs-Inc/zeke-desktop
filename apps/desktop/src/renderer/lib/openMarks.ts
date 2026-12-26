/**
 * Where a line of Markdown can be cut while it is still being written: not
 * inside bold, code, a link and the like, which would show as marks until they
 * are closed. One pass, by the rules `renderInlineMarkdown` opens and closes by.
 */

/** An opening mark this far back that nothing closed is taken for a plain character. */
const longestSpan = 300;

const isSpace = (character: string | undefined) => character !== undefined && /\s/.test(character);
const isWord = (character: string | undefined) =>
  character !== undefined && /[\p{L}\p{N}_]/u.test(character);
/** Mathematics, not a link: "[0, 1)". */
const halfOpenRange = /\[\s*[-−]?[\p{L}\p{N}.∞]+\s*,[^\][()]{1,24}\)/uy;

/** The end of each closed `code` of `line`, by its start. */
const codeSpansIn = (line: string): ReadonlyMap<number, number> => {
  const runs = [...line.matchAll(/`+/g)].map((run) => ({ at: run.index, length: run[0].length }));
  const nextOfLength = new Map<number, number>();
  const closing = runs.map(() => -1);
  for (let run = runs.length - 1; run >= 0; run -= 1) {
    const { length } = runs[run]!;
    closing[run] = nextOfLength.get(length) ?? -1;
    nextOfLength.set(length, run);
  }
  const spans = new Map<number, number>();
  for (let run = 0; run < runs.length; run += 1) {
    const close = closing[run]!;
    if (close !== -1) {
      spans.set(runs[run]!.at, runs[close]!.at + runs[close]!.length);
      run = close;
    }
  }
  return spans;
};

/** `line` without its closed `code`. */
export const withoutCode = (line: string): string => {
  let rest = "";
  let from = 0;
  for (const [start, end] of codeSpansIn(line)) {
    rest += line.slice(from, start);
    from = end;
  }
  return rest + line.slice(from);
};

/** The place of the `]` of each `[` of `line` that has one, by its place. */
const pairsIn = (line: string): ReadonlyMap<number, number> => {
  const open: Array<number> = [];
  const pairs = new Map<number, number>();
  for (let at = 0; at < line.length; at += 1) {
    if (line[at] === "[") {
      open.push(at);
    } else if (line[at] === "]") {
      const start = open.pop();
      if (start !== undefined) pairs.set(start, at);
    }
  }
  return pairs;
};

const any = () => true;

/** Whether `line` can be cut after `end` characters. */
export const cutsOf = (line: string): ((end: number) => boolean) => {
  const { length } = line;
  // How many spans open and end there: summed up, how many are open.
  const changes = new Int32Array(length + 2);
  const cover = (start: number, end: number) => {
    changes[start + 1]! += 1;
    changes[Math.min(end, length + 1)]! -= 1;
  };
  const code = codeSpansIn(line);
  const brackets = pairsIn(line);

  /** The next `mark` from a place on; places only go up, so all of them take one pass. */
  const finder = (mark: string, closes: (at: number) => boolean) => {
    let found = -2;
    return (from: number): number => {
      if (found !== -1 && found < from) {
        found = line.indexOf(mark, from);
        while (found !== -1 && !closes(found)) {
          found = line.indexOf(mark, found + 1);
        }
      }
      return found;
    };
  };
  const nextOf = {
    "***": finder("***", any),
    "**": finder("**", any),
    "*": finder("*", any),
    "~~": finder("~~", any),
    __: finder("__", (at) => !isSpace(line[at - 1]) && !isWord(line[at + 2])),
    _: finder(
      "_",
      (at) =>
        line[at - 1] !== "_" &&
        line[at + 1] !== "_" &&
        !isSpace(line[at - 1]) &&
        !isWord(line[at + 1]),
    ),
  };
  const nextParenthesis = finder(")", any);

  const markAt = (at: number): keyof typeof nextOf | null => {
    const character = line[at];
    if (character === "*") {
      const mark = line.startsWith("***", at) && line[at + 3] !== "*" ? "***" : null;
      return mark ?? (line[at + 1] === "*" ? "**" : "*");
    }
    if (character === "~") return line[at + 1] === "~" ? "~~" : null;
    if (character !== "_" || isWord(line[at - 1])) return null;
    return line[at + 1] === "_" ? "__" : "_";
  };

  let at = 0;
  while (at < length) {
    const character = line[at];
    if (character === "`") {
      const end = code.get(at);
      cover(at, end ?? at + longestSpan);
      let runEnd = at;
      while (line[runEnd] === "`") runEnd += 1;
      at = end ?? runEnd;
      continue;
    }
    if (character === "[") {
      const close = brackets.get(at);
      halfOpenRange.lastIndex = at;
      if (close === undefined) {
        if (!halfOpenRange.test(line)) cover(at, at + longestSpan);
      } else if (close + 1 === length) {
        // Its address may come yet.
        cover(at, length + 1);
      } else if (line[close + 1] === "(") {
        const end = nextParenthesis(close + 2);
        cover(at, end === -1 ? at + longestSpan : end + 1);
      }
      at += 1;
      continue;
    }
    const mark = markAt(at);
    if (mark !== null && !isSpace(line[at + mark.length])) {
      const inside = at + mark.length;
      const close = nextOf[mark](inside);
      if (close === -1) {
        cover(at, at + longestSpan);
      } else if (close > inside && !isSpace(line[close - 1])) {
        cover(at, close + mark.length);
        at = close + mark.length;
        continue;
      }
    }
    at += 1;
  }

  for (let end = 1; end < changes.length; end += 1) {
    changes[end]! += changes[end - 1]!;
  }
  return (end) => changes[end] === 0;
};
