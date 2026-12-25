import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";

const renderer = path.join(import.meta.dirname, "../src/renderer");

/**
 * In Tailwind 4 `outline-none` turns off the style that `focus-visible:outline-2`
 * draws with, so the two on one element leave the keyboard without a ring.
 */
it("no element cancels its own focus ring", () => {
  const cancelled = readdirSync(renderer, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.tsx?$/.test(file))
    .flatMap((file) => {
      const source = readFileSync(path.join(renderer, file), "utf8");
      // An element's whole class list, or one string of classes kept in a constant.
      return [...source.matchAll(/className=\{cn\([\s\S]*?\)\}|"[^"\n]*"|`[^`]*`/g)]
        .filter(
          ([classes]) =>
            /(?<![\w:-])outline-none\b/.test(classes) && /focus-visible:outline-\d/.test(classes),
        )
        .map(({ index }) => `${file}:${source.slice(0, index).split("\n").length}`);
    });
  expect(cancelled, "drop outline-none; focus-visible:outline-2 is enough").toEqual([]);
});
