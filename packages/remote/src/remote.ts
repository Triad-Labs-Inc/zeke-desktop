import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { type Boat, type Limits, makeBoat } from "./boat.ts";
import { runCheck } from "./check.ts";
import { type Config, defaults, readConfig, remoteHome, writeConfig } from "./config.ts";
import { insideVariable, runHere, runHereInTurn, stopHere } from "./here.ts";
import { checkLanes, type Job } from "./lanes.ts";
import { CannotPack, type Pack, pack, Refused } from "./pack.ts";
import { jobSeconds, Pool } from "./pool.ts";
import { State } from "./state.ts";

const usage = `pnpm remote check             the full check (pnpm check), split over remote machines
pnpm remote <command...>      one long command on a remote machine,
                              such as: pnpm remote pnpm --filter @zeke/server test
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
  const limits = await makeBoat(boat, "").limits();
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
  // First, so running checks take no more machines.
  writeConfig(home, { ...config, on: false });
  const tried = new Set<string>();
  let left = 0;
  const remove = async (id: string): Promise<boolean> => {
    tried.add(id);
    const deleted = await boat.delete(id);
    left += deleted ? 0 : 1;
    return deleted;
  };
  for (;;) {
    const claim = state.claimToDelete({ all: true, holdMs: 60_000 }, tried);
    if (claim === null) {
      break;
    }
    if (await remove(claim.id)) {
      state.forget(claim.key);
    } else {
      state.reject(claim.key);
    }
  }
  const busy = new Set(state.machines().flatMap((machine) => (machine.busy ? machine.id : [])));
  // Boat can have made one whose id never arrived here.
  const listed = busy.size === 0 ? await boat.list() : [];
  for (const id of listed ?? []) {
    if (!tried.has(id)) {
      await remove(id);
    }
  }
  left += busy.size;
  print(
    left === 0 && listed !== null
      ? "Off. No machines are left."
      : `Off. ${left === 0 ? "Boat did not say whether machines are left" : `${left} could not be deleted yet`}; they stop by themselves. Run this again later to delete them.`,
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
  const isCheck = first === "check";
  if (isCheck && command.length > 1) {
    process.stderr.write(usage);
    return 2;
  }
  // The root of the chosen worktree. Not INIT_CWD: with `pnpm --dir` that is
  // another folder, and another worktree's code would be checked.
  const root = process.cwd();
  const home = remoteHome(env);
  const here = isCheck ? ["pnpm", "check"] : command;

  const stopping: { pool: Pool | null; since: number | null; done: Promise<void> } = {
    pool: null,
    since: null,
    done: Promise.resolve(),
  };
  const stopped = () => stopping.since !== null;
  const onSignal = (signal: NodeJS.Signals) => {
    if (stopping.since === null) {
      stopping.since = performance.now();
      stopHere(signal);
      stopping.done = stopping.pool?.stop() ?? Promise.resolve();
    } else if (performance.now() - stopping.since > 1_000) {
      // Asked again. pnpm repeats the terminal's own Ctrl-C at once; that is not it.
      process.exit(130);
    }
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  process.on("SIGHUP", onSignal);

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
  if ((!config.on || env[insideVariable] === "1") && !isSetting) {
    return runHere(here, root);
  }

  const state = new State(home);
  const boat = makeBoat(config.boat, `zeke-remote=${state.computer()}`);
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
        packed = pack(root);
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
      return await runHereInTurn(state, here, root, stopped, tell);
    }
    const isOn = () => {
      try {
        return readConfig(home).on;
      } catch {
        return false;
      }
    };
    const pool = new Pool({ boat, state, config, limits, pack: packed, say: tell, isOn });
    stopping.pool = pool;

    if (isCheck) {
      const from = performance.now();
      print(`check: ${packed.title}, ${checkLanes.length} parts on up to ${pool.width} machines`);
      const failed = await runCheck({
        pool,
        lanes: checkLanes,
        runHere: (job) => runHereInTurn(state, job.command, packed.root, stopped, tell),
        stopped,
        say: print,
      });
      if (stopped()) {
        return 130;
      }
      await pool.tidy();
      const seconds = Math.round((performance.now() - from) / 1000);
      print(
        failed === 0
          ? `check: passed in ${seconds} s`
          : `check: ${failed} of ${checkLanes.length} parts FAILED, ${seconds} s`,
      );
      return failed === 0 ? 0 : 1;
    }

    const job: Job = { name: command.join(" "), command, database: true, memoryFiles: true };
    const result = await pool.run(job, (type, text) => process[type].write(text));
    if (stopped()) {
      return 130;
    }
    await pool.tidy();
    if (result.kind === "nowhere") {
      tell(`${result.why}; running here, one at a time`);
      return await runHereInTurn(state, here, root, stopped, tell);
    }
    if (result.code === 124 && result.seconds >= jobSeconds) {
      tell(`stopped after ${jobSeconds / 60} minutes, the most a command may take`);
    }
    return result.code;
  } finally {
    await stopping.done;
    state.close();
  }
};
