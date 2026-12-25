import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Boat, Limits, Running } from "./boat.ts";
import type { Config } from "./config.ts";
import type { Job } from "./lanes.ts";
import { readReports } from "./output.ts";
import { type Pack, writeUpload } from "./pack.ts";
import { type Claim, lingerMs, type State } from "./state.ts";

/** Longer than any part of a check needs; a command still running then is stuck. */
export const jobSeconds = 6 * 60;
/** For a new machine: the checkout and every dependency. */
const prepareSeconds = 4 * 60;
/** Also how long a machine can stay on when this computer vanishes. */
const holdSeconds = prepareSeconds + jobSeconds + 60;
const jobFolder = "/home/user/zeke-remote";

export type Output = (type: "stdout" | "stderr", text: string) => void;

type Outcome =
  | { readonly kind: "done"; readonly code: number }
  | { readonly kind: "slow" }
  | { readonly kind: "lost"; readonly why: string; readonly stuck: boolean };

export type Result =
  | { readonly kind: "done"; readonly code: number; readonly seconds: number }
  | { readonly kind: "nowhere"; readonly why: string };

/** Runs jobs of one command line on the machines all worktrees share. */
export class Pool {
  readonly #boat: Boat;
  readonly #state: State;
  readonly #config: Config;
  readonly #pack: Pack;
  readonly #say: (line: string) => void;
  readonly #width: number;
  #startsLeft: number;
  readonly #held = new Map<string, Running | null>();
  #stopping = false;

  constructor(options: {
    boat: Boat;
    state: State;
    config: Config;
    limits: Limits;
    pack: Pack;
    say: (line: string) => void;
  }) {
    this.#boat = options.boat;
    this.#state = options.state;
    this.#config = options.config;
    this.#pack = options.pack;
    this.#say = options.say;
    this.#startsLeft = options.limits.startsLeft;
    // Fewer, busier machines when the plan's free starts run low.
    this.#width =
      this.#startsLeft >= 5 * options.config.maxMachines
        ? options.config.maxMachines
        : Math.min(4, options.config.maxMachines);
  }

  get width(): number {
    return this.#width;
  }

  /** `claimed` is called once the job has its machine, so callers can keep their order. */
  async run(job: Job, output: Output, claimed: () => void = () => {}): Promise<Result> {
    let losses = 0;
    let anySpeed = false;
    let why = "no machine can start now";
    while (losses < 2 && !this.#stopping) {
      const claim = await this.#claim(job.name);
      claimed();
      if (claim === null) {
        break;
      }
      const from = performance.now();
      const outcome = await this.#onMachine(claim, job, anySpeed, output);
      if (outcome.kind === "done") {
        return { ...outcome, seconds: (performance.now() - from) / 1000 };
      }
      if (outcome.kind === "slow") {
        // Another machine can be as slow; the second one has to do.
        anySpeed = true;
        continue;
      }
      losses += 1;
      why = outcome.why;
      if (!this.#stopping) {
        this.#say(`${job.name}: ${why}${losses < 2 ? "; starting over on another machine" : ""}`);
      }
    }
    return { kind: "nowhere", why };
  }

  /** Ctrl-C: stops the commands and lets every machine switch itself off. */
  async stop(): Promise<void> {
    this.#stopping = true;
    const held = [...this.#held];
    for (const [, running] of held) {
      running?.stop();
    }
    await Promise.all(held.map(([id]) => this.#letGo(id, "stopped")));
  }

  async #claim(name: string): Promise<Claim | null> {
    let told = false;
    const from = performance.now();
    while (!this.#stopping) {
      const claim = this.#state.claim(name, {
        holdMs: holdSeconds * 1000,
        maxMachines: this.#config.maxMachines,
        width: this.#width,
        mayUseStart: this.#startsLeft > 0,
      });
      if (claim === "none") {
        return null;
      }
      if (claim !== "wait") {
        this.#startsLeft -= claim.usesStart ? 1 : 0;
        return claim;
      }
      if (!told && performance.now() - from > 15_000 && this.#held.size === 0) {
        told = true;
        this.#say("waiting for a free machine");
      }
      await sleep(400 + Math.random() * 400);
    }
    return null;
  }

  async #letGo(id: string, how: { ran: string } | "stopped" | "failed"): Promise<void> {
    if (!this.#held.delete(id)) {
      return;
    }
    // Shortened while still held: after the release it could cut off someone else's job.
    const from = Date.now();
    const answer = await this.#boat.offAfter(id, lingerMs / 1000);
    // Without an answer, count it as on until the time set when the job began,
    // unless it never came on.
    const offAt = answer.ok ? lingerMs : how === "failed" ? 0 : holdSeconds * 1000;
    this.#state.release(id, from + offAt, how);
  }

  async #drop(id: string): Promise<void> {
    if (this.#held.delete(id)) {
      await this.#boat.delete(id);
      this.#state.forget(id);
    }
  }

  async #onMachine(claim: Claim, job: Job, anySpeed: boolean, output: Output): Promise<Outcome> {
    let id = claim.id;
    if (claim.kind === "new") {
      const created = await this.#boat.create(holdSeconds);
      if (created === null) {
        this.#state.forget(claim.id);
        return { kind: "lost", why: "Boat could not start a new machine", stuck: false };
      }
      this.#state.named(claim.id, created);
      id = created;
    }
    this.#held.set(id, null);
    const folder = mkdtempSync(path.join(tmpdir(), "zeke-remote-job-"));
    try {
      const token = randomBytes(8).toString("hex");
      writeUpload(folder, {
        pack: this.#pack,
        command: job.command,
        settings: {
          folder: job.folder,
          limit: String(jobSeconds),
          database: job.database ? "yes" : "no",
          memory_files: job.memoryFiles ? "yes" : "no",
          any_speed: anySpeed ? "yes" : "no",
        },
      });
      const sent = (await this.#reach(id, claim.kind)) && (await this.#send(id, folder));
      if (this.#stopping) {
        return { kind: "lost", why: "stopped", stuck: false };
      }
      const outcome: Outcome = sent
        ? await this.#follow(id, token, output)
        : { kind: "lost", why: "a machine did not come back", stuck: false };
      if (outcome.kind === "done") {
        await this.#letGo(id, { ran: job.name });
      } else if (
        outcome.kind === "slow" ||
        outcome.stuck ||
        claim.kind === "new" ||
        this.#state.failures(id) > 0
      ) {
        await this.#drop(id);
      } else {
        await this.#letGo(id, "failed");
      }
      return outcome;
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }

  /** Makes sure the machine is on, and stays on for the whole job. */
  async #reach(id: string, kind: Claim["kind"]): Promise<boolean> {
    if (kind === "new") {
      return true;
    }
    if (kind === "awake" && (await this.#boat.offAfter(id, holdSeconds)).ok) {
      return true;
    }
    return (await this.#boat.wake(id, holdSeconds)).ok;
  }

  async #send(id: string, folder: string): Promise<boolean> {
    if (this.#stopping) {
      return false;
    }
    if ((await this.#boat.send(id, folder, jobFolder)).ok) {
      return true;
    }
    // It may have switched off just before; once more after waking it.
    return (
      !this.#stopping &&
      (await this.#boat.wake(id, holdSeconds)).ok &&
      (await this.#boat.send(id, folder, jobFolder)).ok
    );
  }

  async #follow(id: string, token: string, output: Output): Promise<Outcome> {
    let last = "";
    let outcome: Outcome | null = null;
    let timer: NodeJS.Timeout | undefined;
    let tooLong = false;
    const reports = readReports(token, {
      output: (text) => output("stdout", text),
      report: (report) => {
        last = report;
        if (report === "start") {
          startTimer(jobSeconds + 30);
        } else if (report === "slow") {
          outcome = { kind: "slow" };
        } else if (report.startsWith("exit ")) {
          outcome = { kind: "done", code: Number(report.slice("exit ".length)) };
        }
      },
    });
    const running = this.#boat.run(
      id,
      ["bash", `${jobFolder}/job.sh`, token],
      holdSeconds,
      (type, text) => {
        if (type === "stdout") {
          reports.push(text);
        } else if (last === "start") {
          output("stderr", text);
        }
      },
    );
    const startTimer = (seconds: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        tooLong = true;
        running.stop();
      }, seconds * 1000);
    };
    startTimer(prepareSeconds);
    if (this.#held.has(id)) {
      this.#held.set(id, running);
    } else {
      running.stop();
    }
    await running.ended;
    clearTimeout(timer);
    reports.end();
    if (outcome !== null) {
      return outcome;
    }
    if (last.startsWith("failed ")) {
      const details = reports.preparing();
      const why = `a machine ${last.slice("failed ".length)}`;
      return { kind: "lost", why: details === "" ? why : `${why}\n${details}`, stuck: false };
    }
    return {
      kind: "lost",
      why: tooLong ? "a machine got stuck" : "a machine stopped answering",
      stuck: true,
    };
  }
}
