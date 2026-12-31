import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const repo = resolve(import.meta.dirname, "../../..");
const folder = "apps/desktop/src/renderer/lib/generatedUi";
const itsTests = "apps/desktop/test/generatedUi*";

// An override's list replaces the rule's, so each has to repeat this one:
// every place an override names is tried, and a few no override names.
const config = readFileSync(join(repo, ".oxlintrc.json"), "utf8");
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the shape oxlint itself holds its settings to
const settings = JSON.parse(config.replaceAll(/^\s*\/\/.*$/gm, "")) as {
  overrides: ReadonlyArray<{ files: ReadonlyArray<string>; rules: Record<string, unknown> }>;
};
const outside = [
  ...settings.overrides
    .filter(({ rules }) => "no-restricted-imports" in rules)
    .flatMap(({ files }) => files)
    .filter((glob) => !glob.startsWith(folder) && glob !== itsTests)
    .map((glob) => glob.replace("**", "probe.ts")),
  "apps/desktop/test/probe.ts",
  "packages/db/src/probe.ts",
  "scripts/probe.ts",
];
// Tools of the MCP server may import next to nothing, the two ways in included.
const tools = "apps/server/src/connectedAgents/tools/probe.ts";
const places = [
  ...outside,
  itsTests.replace("*", "Probe.test.ts"),
  ...[
    "generated-question.tsx",
    "question-parts.tsx",
    "catalog.ts",
    "question-form.tsx",
    "jsonRender.ts",
    "zodWithoutEval.ts",
  ].map((file) => `${folder}/${file}`),
];

/** How many imports our lint settings refuse in a file of each name. */
const refusals = (source: string) => {
  const directory = mkdtempSync(join(tmpdir(), "zeke-lint-"));
  try {
    writeFileSync(
      join(directory, ".oxlintrc.json"),
      config.replace('"typeAware": true', '"typeAware": false'),
    );
    for (const place of places) {
      mkdirSync(dirname(join(directory, place)), { recursive: true });
      writeFileSync(join(directory, place), source);
    }
    const { stdout, error } = spawnSync(join(repo, "node_modules/.bin/oxlint"), ["-f", "json"], {
      cwd: directory,
      encoding: "utf8",
    });
    if (error !== undefined) {
      throw error;
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- oxlint's own output
    const { diagnostics } = JSON.parse(stdout) as {
      diagnostics: ReadonlyArray<{ code: string; filename: string }>;
    };
    return new Map(
      places.map((place) => [
        place,
        diagnostics.filter(
          ({ code, filename }) => code.includes("no-restricted-imports") && filename === place,
        ).length,
      ]),
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

const packages = [
  'import { z } from "zod";',
  'import { config } from "zod/v4";',
  'export { Renderer } from "@json-render/react";',
  'export const later = () => import("@json-render/react/schema");',
  "export const used = [z, config];",
].join("\n");

describe("json-render and zod", () => {
  it("come in through the loader alone, however another file asks for them", () => {
    const found = refusals(packages);
    expect(outside.length).toBeGreaterThan(15);
    expect(Object.fromEntries(found)).toEqual({
      ...Object.fromEntries(places.map((place) => [place, 4])),
      // The loader takes json-render, and zod only once it is told not to compile.
      [`${folder}/jsonRender.ts`]: 2,
      [`${folder}/zodWithoutEval.ts`]: 2,
      // Better Auth's OAuth plugins and the MCP SDK speak zod; json-render stays out.
      "apps/server/src/connectedAgents/probe.ts": 2,
      [tools]: 2,
    });
  });

  it("cannot be had second hand, from the loader or anything beside it", () => {
    const found = refusals(
      [
        'export { z } from "../lib/generatedUi/jsonRender.ts";',
        'export { schema } from "./generatedUi/jsonRender";',
        'export * from "../renderer/lib/generatedUi/zodWithoutEval.ts";',
        'export { catalogAccepts } from "../lib/generatedUi/catalog.ts";',
        'export const form = () => import("../lib/generatedUi/question-form.tsx");',
      ].join("\n"),
    );
    expect(outside.map((place) => [place, found.get(place)])).toEqual(
      // The four that leave the tools' folder break its own rule as well.
      outside.map((place) => [place, place === tools ? 9 : 5]),
    );
  });

  it("stay with the two files that need them, inside the folder too", () => {
    const found = refusals(
      'export { z } from "./jsonRender.ts";\nexport { config } from "./zodWithoutEval";',
    );
    expect(Object.fromEntries([...found].filter(([place]) => place.startsWith(folder)))).toEqual({
      [`${folder}/generated-question.tsx`]: 2,
      [`${folder}/question-parts.tsx`]: 2,
      [`${folder}/catalog.ts`]: 1,
      [`${folder}/question-form.tsx`]: 1,
      [`${folder}/jsonRender.ts`]: 0,
      [`${folder}/zodWithoutEval.ts`]: 1,
    });
  });

  it("leave the two ways in open to everyone", () => {
    const found = refusals(
      [
        'export { GeneratedQuestion } from "../lib/generatedUi/generated-question.tsx";',
        'export { checkGeneratedUi } from "@zeke/shared/generatedUi";',
        'export { generatedUiGuide } from "@zeke/shared/generatedUiGuide";',
      ].join("\n"),
    );
    expect([...found].filter(([, count]) => count > 0)).toEqual([[tools, 3]]);
    // And the way in hands on nothing but the component.
    const door = readFileSync(join(repo, folder, "generated-question.tsx"), "utf8");
    expect(door.match(/^export .*$/gm)).toEqual([
      "export interface GeneratedQuestionProps {",
      expect.stringMatching(/^export function GeneratedQuestion\(/),
    ]);
  });
});
