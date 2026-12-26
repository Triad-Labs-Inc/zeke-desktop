import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";

const renderer = path.join(import.meta.dirname, "../src/renderer");

const sources = readdirSync(renderer, { recursive: true, encoding: "utf8" })
  .filter((file) => /\.tsx?$/.test(file))
  .map((file) => ({ file, source: readFileSync(path.join(renderer, file), "utf8") }));

const lineAt = (source: string, index: number) => source.slice(0, index).split("\n").length;

/**
 * In Tailwind 4 `outline-none` and `outline-hidden` turn off the style that
 * `focus-visible:outline-2` draws with, so either beside it on one element
 * leaves the keyboard without a ring.
 */
it("no element cancels its own focus ring", () => {
  const cancelled = sources.flatMap(({ file, source }) =>
    // An element's whole class list, or one string of classes kept in a constant.
    [...source.matchAll(/className=\{cn\([\s\S]*?\)\}|"[^"\n]*"|`[^`]*`/g)]
      .filter(
        ([classes]) =>
          /(?<![\w:-])outline-(?:none|hidden)\b/.test(classes) &&
          /focus-visible:outline-\d/.test(classes),
      )
      .map(({ index }) => `${file}:${lineAt(source, index)}`),
  );
  expect(cancelled, "drop outline-none; focus-visible:outline-2 is enough").toEqual([]);
});

/** The same lines, those of comments empty: their quotes and brackets would mislead `tagAround`. */
const withoutComments = (source: string) => source.replaceAll(/^\s*(?:\/\/|\/?\*).*$/gm, "");

/** The opening tag of the element whose attribute stands at `index`. */
const tagAround = (source: string, index: number): string => {
  const start = [...source.slice(0, index).matchAll(/<[A-Za-z][\w.]*\s/g)].at(-1)?.index ?? index;
  let depth = 0;
  let isQuoted = false;
  for (let at = start; at < source.length; at += 1) {
    const letter = source[at];
    if (depth === 0 && letter === '"') isQuoted = !isQuoted;
    if (isQuoted) continue;
    if (letter === "{") depth += 1;
    else if (letter === "}") depth -= 1;
    else if (letter === ">" && depth === 0) return source.slice(start, at + 1);
  }
  return source.slice(start);
};

/** The source of a class list or a component of ours, which says how the element looks. */
const definitionOf = (name: string): string => {
  const opening = new RegExp(
    `(?:const ${name} =[\\s\\S]*?;\\n|function ${name}\\([\\s\\S]*?\\n\\})`,
  );
  return sources.map(({ source }) => opening.exec(source)?.[0] ?? "").join("\n");
};

/**
 * `tabIndex={-1}` on what nobody presses: it takes the focus from code only,
 * and says so to a screen reader, not with a frame. On a button or a field it
 * only leaves the Tab order; a roving item (`isStop ? 0 : -1`) is pressed too.
 */
it("no container that only code focuses draws an outline", () => {
  const pressed = /^<(?:button|input|Button|PlainButton)\s/;
  // An option of a combobox: the focus stays in the field, and a highlight marks it.
  const neverFocused = /role="option"/;
  const containers = sources.flatMap(({ file, source: whole }) => {
    const source = withoutComments(whole);
    return [...source.matchAll(/\btabIndex=\{([^}]*)\}/g)]
      .filter(([, value = ""]) => /-1/.test(value) && !/\b0\b/.test(value))
      .map(({ index }) => ({
        place: `${file}:${lineAt(source, index)}`,
        tag: tagAround(source, index),
      }))
      .filter(({ tag }) => !pressed.test(tag) && !neverFocused.test(tag));
  });
  // So that a change of how these are written never leaves nothing to check.
  expect(containers.length).toBeGreaterThan(20);

  const outlined = containers.filter(({ tag }) => {
    const names = [
      ...(/^<([A-Z]\w*)/.exec(tag)?.slice(1) ?? []),
      ...[...tag.matchAll(/\b[a-z]\w*Class\b/g)].map(([name]) => name),
    ];
    const look = [tag, ...names.map(definitionOf)].join("\n");
    return (
      // Without either, the browser draws its own.
      !/(?<![\w:-])outline-(?:none|hidden)\b/.test(look) ||
      /focus(?:-visible)?:(?:outline-\d|ring-)/.test(look)
    );
  });
  expect(
    outlined.map(({ place }) => place),
    "give it outline-hidden and no focus-visible outline",
  ).toEqual([]);
});
