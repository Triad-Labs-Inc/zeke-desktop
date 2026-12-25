import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, test } from "vitest";
import { checkLanes } from "../src/lanes.ts";
import { makeCheckout, makeWorld } from "./world.ts";

const names = (calls: ReadonlyArray<string>) => calls.map((call) => call.split(" ")[0]);

test.concurrent(
  "off, as in a fresh clone, everything just runs here and Boat is never asked",
  async () => {
    const world = makeWorld({ on: false });
    expect(await world.run(["check"])).toEqual({ code: 0, stdout: "pnpm check\n", stderr: "" });
    expect(await world.run(["bash", "-c", "cat kept.txt; echo oops >&2; exit 7"])).toEqual({
      code: 7,
      stdout: "two\n",
      stderr: "oops\n",
    });
    expect(world.calls()).toEqual([]);
  },
);

test.concurrent(
  "one command has the same output and exit code, and its machine switches itself off",
  async () => {
    const world = makeWorld({ on: true });
    const command = ["bash", "-c", `printf "it's %s" "$1"; echo oops >&2; exit 7`, "x", "a  b"];
    expect(await world.run(command)).toEqual({ code: 7, stdout: "it's a  b", stderr: "oops\n" });
    expect(names(world.calls())).toEqual(["limits", "new", "push", "exec", "extend", "extend"]);
    expect(world.calls()[1]).toContain("--no-env");
    expect(world.calls().at(-1)).toContain("--ttl 60 ");

    // The next one finds it awake.
    await world.run(["true"]);
    expect(names(world.calls()).slice(6)).toEqual([
      "limits",
      "extend",
      "push",
      "exec",
      "extend",
      "extend",
    ]);
  },
);

test.concurrent("a lost machine is deleted and the command starts over on another", async () => {
  const world = makeWorld({ on: true });
  world.tellBoat("next.json", JSON.stringify(["lost", "ok"]));
  const ran = await world.run(["echo", "done"]);
  expect(ran).toMatchObject({ code: 0, stdout: "done\n" });
  expect(ran.stderr).toContain("starting over");
  expect(names(world.calls())).toEqual(
    "limits new push exec delete new push exec extend extend".split(" "),
  );
});

test.concurrent("a slow new machine is swapped once", async () => {
  const world = makeWorld({ on: true });
  world.tellBoat("next.json", JSON.stringify(["slow", "ok"]));
  expect(await world.run(["echo", "done"])).toEqual({ code: 0, stdout: "done\n", stderr: "" });
  expect(names(world.calls()).filter((name) => name === "delete")).toHaveLength(1);
});

test.concurrent.each([
  [
    "Boat cannot start machines",
    (world: ReturnType<typeof makeWorld>) => world.tellBoat("break-new", ""),
  ],
  ["could not fetch the code", (world) => world.tellBoat("next.json", '["failed","failed"]')],
  ["not signed in", (world) => world.tellBoat("break-limits", "")],
  [
    "used up",
    (world) => world.tellBoat("limits.json", '{"canStart":true,"wallet":{"balanceDollars":0}}'),
  ],
  [
    "limit of $0.00",
    (world) =>
      writeFileSync(
        path.join(world.home, "config.json"),
        JSON.stringify({ on: true, dailyDollars: 0, boat: world.boat }),
      ),
  ],
] satisfies ReadonlyArray<[string, (world: ReturnType<typeof makeWorld>) => void]>)(
  "it runs here and says why: %s",
  async (why, arrange) => {
    const world = makeWorld({ on: true });
    arrange(world);
    const ran = await world.run(["bash", "-c", "echo here; exit 5"]);
    expect(ran).toMatchObject({ code: 5, stdout: "here\n" });
    expect(ran.stderr).toContain("running here");
    expect(ran.stderr).toContain(why === "Boat cannot start machines" ? "could not start" : why);
  },
);

test.concurrent("a secret is never sent, and the command does not run", async () => {
  const world = makeWorld({ on: true });
  writeFileSync(path.join(world.root, ".env.local"), "TOKEN=1");
  const ran = await world.run(["echo", "done"]);
  expect(ran).toMatchObject({ code: 2, stdout: "" });
  expect(ran.stderr).toContain(".env.local");
  expect(names(world.calls())).toEqual(["limits"]);
});

test.concurrent(
  "a check runs every lane, and one failure fails it with that lane's output",
  async () => {
    const world = makeWorld({ on: true });
    const passed = await world.run(["check"]);
    expect(passed.stderr).toBe("");
    expect(passed.code).toBe(0);
    for (const lane of checkLanes) {
      expect(passed.stdout).toContain(`${lane.name}: passed`);
    }
    expect(names(world.calls()).filter((name) => name === "new").length).toBeLessThanOrEqual(8);

    world.tellBoat("fail", "typecheck");
    const failed = await world.run(["check"]);
    expect(failed.code).toBe(1);
    expect(failed.stdout).toContain("typecheck: FAILED, exit 1");
    expect(failed.stdout).toContain("lint: passed");
    expect(failed.stdout).toContain("1 of 15 parts FAILED");
  },
);

test.concurrent("few free starts left: a check uses fewer machines", async () => {
  const world = makeWorld({ on: true });
  world.tellBoat(
    "limits.json",
    '{"canStart":true,"wallet":{"balanceDollars":9},"starts":{"hour":{"remaining":60},"day":{"remaining":18}}}',
  );
  expect((await world.run(["check"])).code).toBe(0);
  expect(names(world.calls()).filter((name) => name === "new").length).toBeLessThanOrEqual(4);
});

test.concurrent("stopping it stops the command and lets the machine go", async () => {
  const world = makeWorld({ on: true });
  const running = world.start(["bash", "-c", "echo started; sleep 30"]);
  while (!running.stdout().includes("started")) {
    await sleep(20);
  }
  // pnpm repeats a signal that the terminal already gave to everyone.
  running.child.kill("SIGINT");
  running.child.kill("SIGINT");
  expect((await running.ended).code).toBe(130);
  expect(world.calls().at(-1)).toMatch(/^extend bx_\w+ --ttl 60 /);
});

test.concurrent("stopping it while a machine is being made lets that one go too", async () => {
  const world = makeWorld({ on: true });
  world.tellBoat("wait-new", "");
  const running = world.start(["true"], {}, true);
  while (!names(world.calls()).includes("new")) {
    await sleep(20);
  }
  // To the whole group, as a terminal does.
  process.kill(-(running.child.pid ?? 0), "SIGINT");
  expect((await running.ended).code).toBe(130);
  expect(names(world.calls())).toEqual(["limits", "new", "extend"]);
});

test.concurrent("a job that lost its machine while sending does not run there", async () => {
  const world = makeWorld({ on: true });
  world.tellBoat("wait-push", "");
  const running = world.start(["echo", "done"]);
  while (!names(world.calls()).includes("push")) {
    await sleep(20);
  }
  const db = new DatabaseSync(path.join(world.home, "state.db"), { timeout: 5_000 });
  db.prepare("UPDATE machines SET claim = 'other', pid = ?").run(process.pid);
  db.close();
  expect(await running.ended).toMatchObject({ code: 0, stdout: "done\n" });
  const [first, second] = world.calls().filter((call) => call.startsWith("push"));
  const taken = first?.split(" ")[1] ?? "";
  expect(second).not.toContain(taken);
  expect(world.calls().filter((call) => call.includes(taken))).toEqual([first]);
});

test.concurrent("a command run here can use this tool itself", async () => {
  const world = makeWorld({ on: true });
  world.tellBoat("break-limits", "");
  const inner = [
    process.execPath,
    "--disable-warning=ExperimentalWarning",
    path.resolve(import.meta.dirname, "../src/main.ts"),
    "echo",
    "inner",
  ];
  expect(await world.run(inner)).toMatchObject({ code: 0, stdout: "inner\n" });
});

test.concurrent("with remote machines off, stopping it stops the command here", async () => {
  const world = makeWorld({ on: false });
  const running = world.start(["bash", "-c", "echo $$; exec sleep 30"]);
  while (running.stdout() === "") {
    await sleep(20);
  }
  running.child.kill("SIGTERM");
  expect((await running.ended).code).toBe(143);
  expect(() => process.kill(Number(running.stdout()), 0)).toThrow("ESRCH");
});

test.concurrent("the worktree that pnpm was pointed at is sent, not the caller's", async () => {
  const world = makeWorld({ on: true });
  await world.run(["true"], { INIT_CWD: makeCheckout() });
  writeFileSync(path.join(world.root, "only-here.txt"), "");
  world.tellBoat("next.json", '["ok"]');
  const ran = await world.run(["bash", "-c", 'grep -rl only-here.txt "$FAKE_BOAT/machines"'], {
    INIT_CWD: makeCheckout(),
  });
  expect(ran.stdout).toContain("change.patch");
});

test.concurrent("off deletes its machines, also those it lost track of", async () => {
  const world = makeWorld({ on: true });
  await world.run(["true"]);
  expect((await world.run(["status"])).stdout).toContain("1 on (0 busy)");
  mkdirSync(path.join(world.fake, "machines", "bx_orphan"));
  world.tellBoat("break-delete", "");
  expect((await world.run(["off"])).stdout).toContain("2 could not be deleted yet");
  rmSync(path.join(world.fake, "break-delete"));
  expect((await world.run(["off"])).stdout).toContain("No machines are left");
  expect(readdirSync(path.join(world.fake, "machines"))).toEqual([]);
  expect(await world.run(["true"])).toMatchObject({ code: 0, stderr: "" });
  expect(names(world.calls()).at(-1)).toBe("delete");
});

test.concurrent("a machine that could not be deleted is deleted later", async () => {
  const world = makeWorld({ on: true });
  world.tellBoat("break-delete", "");
  world.tellBoat("next.json", '["lost","ok"]');
  expect((await world.run(["true"])).code).toBe(0);
  expect(readdirSync(path.join(world.fake, "machines"))).toHaveLength(2);
  rmSync(path.join(world.fake, "break-delete"));
  await world.run(["true"]);
  expect(readdirSync(path.join(world.fake, "machines"))).toHaveLength(1);
});

test.concurrent("words after `check` are refused, not ignored", async () => {
  const world = makeWorld({ on: false });
  expect(await world.run(["check", "--affected"])).toMatchObject({ code: 2, stdout: "" });
});

test.concurrent("settings that cannot be read never reach Boat", async () => {
  const world = makeWorld({ on: true });
  mkdirSync(world.home, { recursive: true });
  writeFileSync(path.join(world.home, "config.json"), '{"on":true,"dailyDollars":"2"}');
  const ran = await world.run(["echo", "done"]);
  expect(ran).toMatchObject({ code: 0, stdout: "done\n" });
  expect(ran.stderr).toContain("config.json");
  expect(world.calls()).toEqual([]);
});
