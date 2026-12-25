import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { makeBoat, readLimits } from "../src/boat.ts";
import { defaults } from "../src/config.ts";
import { Pool } from "../src/pool.ts";
import { State } from "../src/state.ts";
import { limits } from "./world.ts";

test("a job that cannot be written here still gives its machine back", async () => {
  const deleted: Array<string> = [];
  let made = 0;
  const state = new State(mkdtempSync(path.join(tmpdir(), "state-")));
  const pool = new Pool({
    boat: {
      ...makeBoat("not called", "test"),
      create: async () => `bx_${(made += 1)}`,
      delete: async (id) => {
        deleted.push(id);
        return true;
      },
    },
    state,
    config: { ...defaults, on: true },
    limits: readLimits(limits()),
    pack: {
      root: "",
      repository: "",
      base: "",
      title: "",
      get patch(): Buffer {
        throw new Error("no space left on device");
      },
    },
    say: () => {},
    isOn: () => true,
  });
  const job = { name: "lint", command: ["true"], database: false, memoryFiles: false };
  const result = await pool.run(job, () => {});
  expect(result.kind === "nowhere" ? result.why : "").toContain("no space left");
  expect(deleted).toEqual(["bx_1", "bx_2"]);
  expect(state.machines()).toEqual([]);
});
