import { setTimeout as sleep } from "node:timers/promises";
import { expect, test } from "vitest";
import { runCheck } from "../src/check.ts";
import type { Job } from "../src/lanes.ts";
import type { Result } from "../src/pool.ts";

const job = (name: string): Job => ({
  name,
  command: [name],
  database: false,
  memoryFiles: false,
});

const done = (code: number, outOfMemory = false): Result => ({
  kind: "done",
  code,
  outOfMemory,
  seconds: 1,
});

/** Runs lanes whose results are given in order, by lane. */
const check = async (lanes: Readonly<Record<string, ReadonlyArray<Result>>>, here = 0) => {
  const left = new Map(Object.entries(lanes).map(([name, results]) => [name, [...results]]));
  const said: Array<string> = [];
  const ranHere: Array<string> = [];
  const failed = await runCheck({
    pool: {
      run: async ({ name }) => left.get(name)?.shift() ?? { kind: "nowhere", why: "no result" },
    },
    lanes: Object.keys(lanes).map(job),
    runHere: async ({ name }) => {
      ranHere.push(name);
      return here;
    },
    stopped: () => false,
    say: (line) => said.push(line),
  });
  return { failed, ranHere, said: said.join("\n") };
};

test("a lane that ran out of memory gets one more try", async () => {
  expect(await check({ types: [done(1, true), done(0)] })).toMatchObject({ failed: 0 });
  expect(await check({ types: [done(1, true), done(1, true)] })).toMatchObject({ failed: 1 });
  // Any other failure is final.
  expect(await check({ types: [done(1), done(0)] })).toMatchObject({ failed: 1 });
});

test("a lane that no machine could run counts as it went here", async () => {
  const lanes = { lint: [done(0)], types: [{ kind: "nowhere", why: "Boat is down" }] } as const;
  expect(await check(lanes)).toMatchObject({ failed: 0, ranHere: ["types"] });
  const failed = await check(lanes, 2);
  expect(failed).toMatchObject({ failed: 1, ranHere: ["types"] });
  expect(failed.said).toContain("types: Boat is down; running it here");
});

test("a part that breaks ends the check, after the others let go of their machines", async () => {
  let ended = false;
  const lanes = [job("lint"), job("types")];
  const checking = runCheck({
    pool: {
      run: async ({ name }, _, claimed) => {
        claimed?.();
        if (name === "types") {
          throw new Error("disk full");
        }
        await sleep(50);
        ended = true;
        return done(0);
      },
    },
    lanes,
    runHere: async () => 0,
    stopped: () => false,
    say: () => {},
  });
  await expect(checking).rejects.toThrow("could not be run");
  expect(ended).toBe(true);
});
