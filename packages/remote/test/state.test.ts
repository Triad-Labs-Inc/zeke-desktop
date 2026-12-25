import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { readLimits } from "../src/boat.ts";
import { type Claim, State } from "../src/state.ts";
import { limits } from "./world.ts";

const minute = 60_000;
const options = {
  holdMs: 12 * minute,
  onMs: 8 * minute,
  maxMachines: 3,
  width: 3,
  mayUseStart: true,
};

const makeState = () => {
  const home = mkdtempSync(path.join(tmpdir(), "zeke-remote-state-"));
  const clock = { now: new Date(2026, 5, 1, 12).getTime() };
  const state = new State(home, () => clock.now);
  const claim = (name: string, change: Partial<typeof options> = {}) =>
    state.claim(name, { ...options, ...change });
  const claimed = (name: string, change?: Partial<typeof options>): Claim => {
    const result = claim(name, change);
    if (typeof result === "string") {
      throw new Error(`no machine: ${result}`);
    }
    return result;
  };
  /** A machine that ran `name` and switches itself off a minute from now. */
  const make = (id: string, name: string) => {
    const { key } = claimed(name);
    state.named(key, id);
    return () => state.release(key, clock.now + minute, { ran: name });
  };
  return { home, clock, state, claim, claimed, make };
};

test("an awake machine goes first, then one Boat still keeps, then one that needs a start", () => {
  const { clock, state, claimed, make } = makeState();
  const releases = [make("bx_a", "a"), make("bx_b", "b"), make("bx_c", "c")];
  releases[0]?.();
  clock.now += 6 * minute;
  releases[1]?.();
  clock.now += 5 * minute;
  releases[2]?.();
  expect(claimed("x")).toMatchObject({ id: "bx_c", kind: "awake", usesStart: false });
  expect(claimed("x")).toMatchObject({ id: "bx_b", kind: "stopped", usesStart: false });
  expect(claimed("x")).toMatchObject({ id: "bx_a", kind: "stopped", usesStart: true });
  expect(state.claim("x", options)).toBe("wait");
});

test("a job returns to the machine that ran it before", () => {
  const { claimed, make } = makeState();
  const releases = [make("bx_a", "lint"), make("bx_b", "types"), make("bx_c", "build")];
  for (const release of releases) {
    release();
  }
  expect(claimed("types").id).toBe("bx_b");
  expect(claimed("lint").id).toBe("bx_a");
});

test("width and free starts limit how many are woken", () => {
  const { claim, clock, make } = makeState();
  expect(claim("x", { mayUseStart: false })).toBe("none");
  const release = make("bx_a", "a");
  expect(claim("x", { width: 1 })).toBe("wait");
  expect(claim("x", { mayUseStart: false })).toBe("wait");
  release();
  clock.now += 30 * minute;
  expect(claim("x", { mayUseStart: false })).toBe("none");
});

test("a holder that died frees its machine", () => {
  const { home, claimed, claim, make } = makeState();
  make("bx_a", "a");
  claimed("b");
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  const db = new DatabaseSync(path.join(home, "state.db"));
  db.prepare("UPDATE machines SET pid = ?").run(dead);
  db.close();
  expect(claim("x")).toMatchObject({ id: "bx_a" });
  // The other never became a machine, so its place is free again.
  expect(claim("x")).toMatchObject({ kind: "new" });
  expect(claim("x")).toMatchObject({ kind: "new" });
  expect(claim("x")).toBe("wait");
});

test("a claim that ran out can no longer touch the machine", () => {
  const { clock, state, claimed } = makeState();
  const slept = claimed("a");
  state.named(slept.key, "bx_a");
  clock.now += 15 * minute;
  const current = claimed("b");
  expect(current.id).toBe("bx_a");
  expect(state.keep(slept.key, minute)).toBe(false);
  state.release(slept.key, clock.now, "stopped");
  state.forget(slept.key);
  expect(state.machines()).toEqual([{ id: "bx_a", busy: true, on: true }]);
  expect(state.keep(current.key, minute)).toBe(true);
});

test("an unwanted machine is only ever deleted", () => {
  const { state, claimed } = makeState();
  const claim = claimed("a");
  state.named(claim.key, "bx_a");
  state.reject(claim.key);
  expect(claimed("a").kind).toBe("new");
  const found = state.claimToDelete({ all: false, holdMs: minute }, new Set());
  expect(found?.id).toBe("bx_a");
  expect(state.claimToDelete({ all: true, holdMs: minute }, new Set())).toBeNull();
});

test("the day's hours are the time machines were really on", () => {
  const { clock, state, claimed, make } = makeState();
  const release = make("bx_a", "a");
  expect(state.hoursToday() * 60).toBeCloseTo(8);
  clock.now += 2 * minute;
  release();
  expect(state.hoursToday() * 60).toBeCloseTo(3);
  // Taken again while still on: only the extra time counts.
  clock.now += minute / 2;
  const { key } = claimed("a");
  clock.now += minute;
  state.release(key, clock.now + minute, "stopped");
  expect(state.hoursToday() * 60).toBeCloseTo(4.5);
  clock.now += 24 * 60 * minute;
  expect(state.hoursToday()).toBe(0);
});

test("one heavy command here at a time, also after its process was killed", async () => {
  const { home, state } = makeState();
  expect(state.tryTakeHere()).toBe(true);
  expect(state.tryTakeHere()).toBe(false);
  expect(new State(home).tryTakeHere()).toBe(false);
  state.leaveHere();

  const file = path.resolve(import.meta.dirname, "../src/state.ts");
  const other = spawn(process.execPath, [
    "--input-type=module",
    "-e",
    `import { State } from ${JSON.stringify(file)};
     new State(${JSON.stringify(home)}).tryTakeHere();
     console.log("taken"); setInterval(() => {}, 1000);`,
  ]);
  await once(other.stdout, "data");
  expect(state.tryTakeHere()).toBe(false);
  other.kill("SIGKILL");
  await once(other, "close");
  expect(state.tryTakeHere()).toBe(true);
});

test("the account's money is the wallet and the plan's hours together", () => {
  expect(readLimits(limits())).toEqual({
    blocked: null,
    startsLeft: 60,
    dollarsAnHour: 0.036,
    dollarsLeft: 9,
  });
  const included = { wallet: { balanceDollars: 0 }, planIncluded: { vmHoursRemaining: 100 } };
  expect(readLimits(limits(included)).blocked).toBeNull();
  expect(readLimits(limits({ wallet: { balanceDollars: 0.01 } })).blocked).toContain("used up");
  expect(readLimits(limits({ canStart: false })).blocked).not.toBeNull();
  expect(readLimits("not json").blocked).not.toBeNull();
});
