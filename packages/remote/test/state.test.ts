import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { readLimits } from "../src/boat.ts";
import { type Claim, State } from "../src/state.ts";
import { limits } from "./world.ts";

const minute = 60_000;
const options = { holdMs: 11 * minute, maxMachines: 3, width: 3, mayUseStart: true };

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
    state.named(claimed(name).id, id);
    return () => state.release(id, clock.now + minute, { ran: name });
  };
  return { home, clock, state, claim, claimed, make };
};

test("an awake machine goes first, then one Boat still keeps, then one that needs a start", () => {
  const { clock, state, claimed, make } = makeState();
  const releases = [make("bx_a", "a"), make("bx_b", "b"), make("bx_c", "c")];
  releases[0]?.();
  clock.now += 20 * minute;
  releases[1]?.();
  clock.now += 5 * minute;
  releases[2]?.();
  expect(claimed("x")).toEqual({ id: "bx_c", kind: "awake", usesStart: false });
  expect(claimed("x")).toEqual({ id: "bx_b", kind: "stopped", usesStart: false });
  expect(claimed("x")).toEqual({ id: "bx_a", kind: "stopped", usesStart: true });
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
  db.prepare("UPDATE machines SET holder = ?").run(dead);
  db.close();
  expect(claim("x")).toMatchObject({ id: "bx_a" });
  // The other never became a machine, so its place is free again.
  expect(claim("x")).toMatchObject({ kind: "new" });
  expect(claim("x")).toMatchObject({ kind: "new" });
  expect(claim("x")).toBe("wait");
});

test("the day's hours are the time machines were really on", () => {
  const { clock, state, claimed, make } = makeState();
  const release = make("bx_a", "a");
  expect(state.hoursToday() * 60).toBeCloseTo(11);
  clock.now += 2 * minute;
  release();
  expect(state.hoursToday() * 60).toBeCloseTo(3);
  // Taken again while still on: only the extra time counts.
  clock.now += minute / 2;
  claimed("a");
  clock.now += minute;
  release();
  expect(state.hoursToday() * 60).toBeCloseTo(4.5);
  clock.now += 24 * 60 * minute;
  expect(state.hoursToday()).toBe(0);
});

test("one heavy command here at a time", () => {
  const { state } = makeState();
  expect(state.tryTakeHere()).toBe(true);
  expect(state.tryTakeHere()).toBe(false);
  state.leaveHere();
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
