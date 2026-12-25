import { spawn } from "node:child_process";
import { readFrames } from "./output.ts";
import { at, numberAt } from "./unknown.ts";

/** Everything this tool asks of Boat (boat.dev), through its command line tool. */

export type Answer = { readonly ok: boolean; readonly text: string };

/**
 * In a process group of its own: Ctrl-C reaches the whole terminal group, and
 * would end a call before it tells which machine it made. `Pool.stop` decides.
 */
const start = (boat: string, args: ReadonlyArray<string>) =>
  spawn(boat, args, {
    env: { ...process.env, BOAT_NO_UPDATE: "1" },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

const ask = (boat: string, args: ReadonlyArray<string>, seconds: number): Promise<Answer> =>
  new Promise((resolve) => {
    const child = start(boat, args);
    let text = "";
    const add = (chunk: Buffer) => {
      text += chunk.toString();
    };
    child.stdout.on("data", add);
    child.stderr.on("data", add);
    const timer = setTimeout(() => child.kill("SIGKILL"), seconds * 1000);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ ok: false, text: error.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, text });
    });
  });

export type Limits = {
  /** Why nothing can start now, or null. */
  readonly blocked: string | null;
  /** Free starts left in the hour or the day, whichever is fewer. */
  readonly startsLeft: number;
  readonly dollarsAnHour: number;
  readonly dollarsLeft: number;
};

export const readLimits = (text: string): Limits => {
  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch {
    answer = null;
  }
  const unlimited = at(answer, "starts", "unlimited") === true;
  const hour = numberAt(answer, "starts", "hour", "remaining");
  const day = numberAt(answer, "starts", "day", "remaining");
  const wallet = numberAt(answer, "wallet", "balanceDollars");
  const dollarsAnHour = numberAt(answer, "overagePrices", "vmHourDollars") ?? 0.036;
  // A full check costs about a cent. An answer this tool cannot read counts as
  // blocked: it must not spend money it cannot see.
  const included = numberAt(answer, "planIncluded", "vmHoursRemaining") ?? 0;
  const dollarsLeft = Math.max(0, wallet ?? 0) + included * dollarsAnHour;
  const startsLeft = unlimited ? Number.POSITIVE_INFINITY : Math.min(hour ?? 0, day ?? 0);
  const blocked =
    typeof at(answer, "canStart") !== "boolean" || (wallet === null && included === 0)
      ? "Boat did not say what is left on the account"
      : at(answer, "canStart") === false
        ? "Boat cannot start machines on this account now"
        : dollarsLeft < 0.1
          ? "the Boat credit is used up"
          : null;
  return { blocked, startsLeft, dollarsAnHour, dollarsLeft };
};

export type Running = {
  /** Resolves when Boat's connection ends, for whatever reason. */
  readonly ended: Promise<void>;
  readonly stop: () => void;
};

/** `label` marks the machines made here, and only those. */
export const makeBoat = (boat: string, label: string) => ({
  limits: async (): Promise<Limits> => {
    const answer = await ask(boat, ["limits", "--json"], 20);
    return answer.ok
      ? readLimits(answer.text)
      : { ...readLimits(""), blocked: "Boat does not answer, or you are not signed in to it" };
  },

  /** `--no-env`: the machine gets none of the account's stored secrets. */
  create: async (seconds: number): Promise<string | null> => {
    const answer = await ask(
      boat,
      ["new", "--no-env", "--ttl", String(seconds), "--label", label, "--json"],
      150,
    );
    const id = /\bbx_[a-z0-9]+/.exec(answer.text)?.[0] ?? null;
    if (!answer.ok && id !== null) {
      await ask(boat, ["delete", id, "--yes", "--json"], 30);
      return null;
    }
    return id;
  },

  /** Every machine with our label, or null without an answer. */
  list: async (): Promise<ReadonlyArray<string> | null> => {
    const answer = await ask(boat, ["list", "--label", label, "--json"], 30);
    return answer.ok ? [...new Set(answer.text.match(/\bbx_[a-z0-9]+/g))] : null;
  },

  /** Sets when the machine switches itself off, counted from now. */
  offAfter: (id: string, seconds: number) =>
    ask(boat, ["extend", id, "--ttl", String(seconds), "--json"], 20),

  wake: (id: string, seconds: number) =>
    ask(boat, ["resume", id, "--ttl", String(seconds), "--json"], 120),

  send: (id: string, folder: string, to: string) =>
    ask(boat, ["push", id, folder, "--to", to, "--json"], 90),

  /** True once the machine is gone, also when it already was. */
  delete: async (id: string): Promise<boolean> => {
    const answer = await ask(boat, ["delete", id, "--yes", "--json"], 30);
    return answer.ok || /not[ _]found/i.test(answer.text);
  },

  run: (
    id: string,
    command: ReadonlyArray<string>,
    seconds: number,
    on: (type: "stdout" | "stderr", text: string) => void,
  ): Running => {
    const child = start(boat, [
      "exec",
      id,
      "--timeout",
      String(seconds),
      "--stream",
      "--json",
      "--",
      ...command,
    ]);
    const frames = readFrames((frame) => on(frame.type, frame.data));
    child.stdout.setEncoding("utf8").on("data", (text: string) => frames.push(text));
    child.stderr.setEncoding("utf8").on("data", (text: string) => on("stderr", text));
    const ended = new Promise<void>((resolve) => {
      child.on("error", () => resolve());
      child.on("close", () => {
        frames.end();
        resolve();
      });
    });
    return {
      ended,
      stop: () => {
        // Boat stops the command on the machine when it is interrupted.
        child.kill("SIGINT");
        setTimeout(() => child.kill("SIGKILL"), 3_000).unref();
      },
    };
  },
});

export type Boat = ReturnType<typeof makeBoat>;
