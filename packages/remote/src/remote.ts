import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { type Boat, type Limits, makeBoat } from "./boat.ts";
import { runCheck } from "./check.ts";
import { type Config, defaults, readConfig, remoteHome, writeConfig } from "./config.ts";
import { runHere, runHereInTurn, stopHere } from "./here.ts";
import { checkLanes, type Job } from "./lanes.ts";
import { CannotPack, type Pack, pack, Refused } from "./pack.ts";
import { jobSeconds, Pool } from "./pool.ts";
import { State } from "./state.ts";

const usage = `pnpm remote check             the full check (pnpm check), split over remote machines
pnpm remote <command...>      one long command on a remote machine
pnpm remote status            what is on, and today's estimated cost
pnpm remote on [dollars]      turn remote machines on, with a daily limit (default: ${defaults.dailyDollars})
pnpm remote off               turn them off and delete them

Without remote machines, both commands just run here.
See docs/operations/remote-checks.md.
`;

const tell = (line: string) => process.stderr.write(`remote: ${line}\n`);
const print = (line: string) => process.stdout.write(`${line}\n`);

const dollars = (amount: number) => `$${amount.toFixed(2)}`;

const findBoat = (env: NodeJS.ProcessEnv): string | null => {
  const folders = [
    ...(env["PATH"] ?? "").split(path.delimiter),
    path.join(homedir(), ".ascii", "bin"),
  ].filter((folder) => folder !== "");
  for (const folder of folders) {
    const file = path.join(folder, "boat");
    try {
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      // Not in this one.
    }
  }
  return null;
};

const turnOn = async (home: string, env: NodeJS.ProcessEnv, limit: string | undefined) => {
  const dailyDollars = limit === undefined ? defaults.dailyDollars : Number(limit.replace("$", ""));
  if (!Number.isFinite(dailyDollars) || dailyDollars <= 0) {
    tell(`"${limit}" is not an amount of dollars`);
    return 2;
  }
  const boat = findBoat(env);
  if (boat === null) {
    tell("this needs the Boat command line tool (boat.dev) and an account of your own");
    return 1;
  }
  const limits = await makeBoat(boat).limits();
  if (limits.blocked !== null) {
    tell(limits.blocked);
    return 1;
  }
  let current = defaults;
  try {
    current = readConfig(home);
  } catch {
    // A broken file is replaced.
  }
  writeConfig(home, { ...current, on: true, dailyDollars, boat });
  print(
    `On, for every worktree on this computer: at most about ${dollars(dailyDollars)} a day. Boat has ${dollars(limits.dollarsLeft)} left.`,
  );
  return 0;
};

const turnOff = async (home: string, config: Config, state: State, boat: Boat) => {
  writeConfig(home, { ...config, on: false });
  let left = 0;
  for (const machine of state.machines()) {
    if (machine.busy || !(await boat.delete(machine.id))) {
      left += 1;
    } else {
      state.forget(machine.id);
    }
  }
  print(
    left === 0
      ? "Off. No machines are left."
      : `Off. ${left} could not be deleted yet; they stop by themselves. Run this again later to delete them.`,
  );
  return 0;
};

const status = async (config: Config, state: State, boat: Boat) => {
  const limits = await boat.limits();
  const machines = state.machines();
  const on = machines.filter((machine) => machine.on).length;
  const busy = machines.filter((machine) => machine.busy).length;
  print(`Remote machines: ${config.on ? "in use" : "off"}`);
  print(`Machines: ${on} on (${busy} busy), ${machines.length - on} stopped`);
  print(
    `Today: about ${dollars(state.hoursToday() * limits.dollarsAnHour)} of ${dollars(config.dailyDollars)}`,
  );
  print(
    limits.blocked === null
      ? `Boat: ${dollars(limits.dollarsLeft)} and ${Number.isFinite(limits.startsLeft) ? limits.startsLeft : "unlimited"} free starts left`
      : `Boat: ${limits.blocked}`,
  );
  return 0;
};

/** Why nothing should go to a machine now, or null. */
const reasonToStayHere = (config: Config, state: State, limits: Limits): string | null =>
  state.hoursToday() * limits.dollarsAnHour >= config.dailyDollars
    ? `today's limit of ${dollars(config.dailyDollars)} is reached`
    : limits.blocked;

export const main = async (
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
): Promise<number> => {
  const command = args[0] === "--" ? args.slice(1) : args;
  const [first] = command;
  if (first === undefined || first === "help" || first === "--help") {
    process.stdout.write(usage);
    return first === undefined ? 2 : 0;
  }
  // pnpm runs scripts in the root; this is where the person was.
  const cwd = env["INIT_CWD"] ?? process.cwd();
  const root = path.resolve(import.meta.dirname, "../../..");
  const home = remoteHome(env);
  const isCheck = first === "check" && command.length === 1;
  const here = isCheck ? ["pnpm", "check"] : command;
  const hereFolder = isCheck ? root : cwd;

  if (first === "on") {
    return turnOn(home, env, command[1]);
  }
  let config: Config;
  try {
    config = readConfig(home);
  } catch (error) {
    tell(
      `cannot read ${path.join(home, "config.json")} (${error instanceof Error ? error.message : "unknown"}); running here`,
    );
    config = defaults;
  }
  const isSetting = command.length === 1 && (first === "off" || first === "status");
  if (!config.on && !isSetting) {
    return runHere(here, hereFolder);
  }

  const state = new State(home);
  const boat = makeBoat(config.boat);
  let pool: Pool | null = null;
  const stops: Array<Promise<void>> = [];
  const onSignal = (signal: NodeJS.Signals) => {
    if (stops.length > 0) {
      process.exit(130);
    }
    stopHere(signal);
    stops.push(pool?.stop() ?? Promise.resolve());
  };
  const stopped = () => stops.length > 0;
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    if (isSetting) {
      return await (first === "off"
        ? turnOff(home, config, state, boat)
        : status(config, state, boat));
    }
    const limits = await boat.limits();
    let why = reasonToStayHere(config, state, limits);
    let packed: Pack | null = null;
    if (why === null) {
      try {
        packed = pack(cwd);
      } catch (error) {
        if (error instanceof Refused) {
          tell(error.message);
          return 2;
        }
        if (!(error instanceof CannotPack)) {
          throw error;
        }
        why = error.message;
      }
    }
    if (stopped()) {
      return 130;
    }
    if (packed === null) {
      tell(`${why}; running here, one at a time`);
      return await runHereInTurn(state, here, hereFolder, stopped);
    }
    pool = new Pool({ boat, state, config, limits, pack: packed, say: tell });
    const ran = (job: Job, run: { place: string; seconds: number; code: number }) =>
      state.ran(job.name, run.place, run.seconds, run.code);

    if (isCheck) {
      const from = performance.now();
      print(`check: ${packed.title}, ${checkLanes.length} parts on up to ${pool.width} machines`);
      const failed = await runCheck({
        pool,
        lanes: checkLanes,
        runHere: (job) => runHereInTurn(state, job.command, packed.root, stopped),
        stopped,
        say: print,
        ran,
      });
      if (stopped()) {
        return 130;
      }
      const seconds = (performance.now() - from) / 1000;
      ran({ ...checkLanes[0]!, name: "check" }, { place: "all", seconds, code: failed });
      print(
        failed === 0
          ? `check: passed in ${Math.round(seconds)} s`
          : `check: ${failed} of ${checkLanes.length} parts FAILED, ${Math.round(seconds)} s`,
      );
      return failed === 0 ? 0 : 1;
    }

    const job: Job = {
      name: command.join(" ").slice(0, 200),
      command,
      folder: packed.folder,
      database: true,
      memoryFiles: true,
    };
    const result = await pool.run(job, (type, text) => process[type].write(text));
    if (stopped()) {
      return 130;
    }
    if (result.kind === "nowhere") {
      tell(`${result.why}; running here, one at a time`);
      return await runHereInTurn(state, here, hereFolder, stopped);
    }
    ran(job, { ...result, place: "machine" });
    if (result.code === 124 && result.seconds >= jobSeconds) {
      tell(`stopped after ${jobSeconds / 60} minutes, the most a command may take`);
    }
    return result.code;
  } finally {
    await Promise.all(stops);
    state.close();
  }
};
