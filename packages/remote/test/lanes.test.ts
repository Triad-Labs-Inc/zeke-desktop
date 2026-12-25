import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { checkLanes } from "../src/lanes.ts";
import { at } from "../src/unknown.ts";

const scriptsOf = (folder: string) =>
  at(
    JSON.parse(
      readFileSync(path.resolve(import.meta.dirname, "../../..", folder, "package.json"), "utf8"),
    ),
    "scripts",
  );

const filters = (task: string) =>
  checkLanes
    .filter((lane) => lane.command.join(" ").startsWith(`pnpm turbo run ${task} `))
    .map((lane) => lane.command.filter((word) => word.startsWith("--filter=")));

// The lanes are a second copy of `pnpm check`. When one of these fails,
// change `checkLanes` with the script, then the words here.
test("the lanes were written for these scripts", () => {
  const scripts = scriptsOf("");
  expect(at(scripts, "check")).toBe(
    "pnpm format:check && pnpm lint && pnpm typecheck && pnpm test && pnpm build",
  );
  expect(at(scripts, "test")).toBe("turbo run test --concurrency=4");
  expect(at(scriptsOf("apps/desktop"), "test")).toBe("vitest run");
  expect(at(scripts, "build")).toBe("turbo run build");
  expect(at(scripts, "format:check")).toMatch(/^prettier .*--check \.$/);
});

test("every package's tests and build run in some lane", () => {
  // One lane takes all but the packages that have lanes of their own.
  expect(filters("test")).toEqual([
    ["--filter=@zeke/server"],
    ["--filter=@zeke/db"],
    ["--filter=!@zeke/db", "--filter=!@zeke/server", "--filter=!@zeke/desktop"],
  ]);
  expect(filters("build")).toEqual([["--filter=!@zeke/desktop"], ["--filter=@zeke/desktop"]]);
  const shards = checkLanes.flatMap((lane) =>
    lane.command.filter((word) => word.startsWith("--shard=")),
  );
  expect(shards).toEqual(shards.map((_, index) => `--shard=${index + 1}/${shards.length}`));
  expect(shards.length).toBeGreaterThan(0);
});
