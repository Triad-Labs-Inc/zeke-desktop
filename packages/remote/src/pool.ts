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
/**
 * How long a machine stays on by itself: from waking it until its command
 * starts (the upload, once more after a failure, and preparing), and from
 * there. This is also the longest it can stay on when this computer vanishes.
 */
const onToStartSeconds = 3 * 60 + prepareSeconds + 60;
const onToEndSeconds = jobSeconds + 90;
/** Others leave a claimed machine alone this much longer: Boat can take minutes to make one. */
const holdExtraSeconds = 4 * 60;
const jobsFolder = "/home/user/zeke-remote";

export type Output = (type: "stdout" | "stderr", text: string) => void;

type Outcome =
  | { readonly kind: "done"; readonly code: number; readonly outOfMemory: boolean }
  | { readonly kind: "slow" }
  | { readonly kind: "lost"; readonly why: string; readonly stuck: boolean };

export type Result =
  | {
      readonly kind: "done";
      readonly code: number;
      readonly seconds: number;
      readonly outOfMemory: boolean;
    }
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
  readonly #isOn: () => boolean;
  readonly #running = new Set<Running>();
  readonly #active = new Set<Promise<unknown>>();
  #stopping = false;

  constructor(options: {
    boat: Boat;
    state: State;
    config: Config;
    limits: Limits;
    pack: Pack;
    say: (line: string) => void;
    /** Whether remote machines are still turned on. */
    isOn: () => boolean;
  }) {
    this.#boat = options.boat;
    this.#state = options.state;
    this.#config = options.config;
    this.#pack = options.pack;
    this.#say = options.say;
    this.#isOn = options.isOn;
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
      const active = this.#onMachine(claim, job, anySpeed, output);
      this.#active.add(active);
      const outcome = await active.finally(() => this.#active.delete(active));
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

  /**
   * Ctrl-C: stops the commands. Each job then lets its machine go by itself,
   * once the Boat call it is in has ended: one that is still running could
   * reach the machine after someone else has it.
   */
  async stop(): Promise<void> {
    this.#stopping = true;
    for (const running of this.#running) {
      running.stop();
    }
    await Promise.allSettled(this.#active);
  }

  async #claim(name: string): Promise<Claim | null> {
    let told = false;
    const from = performance.now();
    while (!this.#stopping && this.#isOn()) {
      const claim = this.#state.claim(name, {
        holdMs: (onToStartSeconds + holdExtraSeconds) * 1000,
        onMs: onToStartSeconds * 1000,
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
      if (!told && performance.now() - from > 15_000 && this.#active.size === 0) {
        told = true;
        this.#say("waiting for a free machine");
      }
      await sleep(400 + Math.random() * 400);
    }
    return null;
  }

  /** Lets the machine go, unless the claim ran out and it may be someone else's. */
  async #letGo(
    claim: Claim,
    how: { ran: string } | "stopped" | "failed",
    onSeconds: number,
  ): Promise<void> {
    if (!this.#state.keep(claim.key, 60_000)) {
      return;
    }
    // Shortened while still held: after the release it could cut off someone else's job.
    const from = Date.now();
    const answer = await this.#boat.offAfter(claim.id, lingerMs / 1000);
    // Without an answer, count it as on until its off-timer ends.
    this.#state.release(claim.key, from + (answer.ok ? lingerMs : onSeconds * 1000), how);
  }

  async #drop(claim: Pick<Claim, "key" | "id">): Promise<void> {
    if (!this.#state.keep(claim.key, 60_000)) {
      return;
    }
    if (await this.#boat.delete(claim.id)) {
      this.#state.forget(claim.key);
    } else {
      this.#state.reject(claim.key);
    }
  }

  /** Deletes what could not be deleted before. */
  async tidy(): Promise<void> {
    const tried = new Set<string>();
    while (!this.#stopping) {
      const claim = this.#state.claimToDelete({ all: false, holdMs: 60_000 }, tried);
      if (claim === null) {
        return;
      }
      tried.add(claim.id);
      await this.#drop(claim);
    }
  }

  async #onMachine(claimed: Claim, job: Job, anySpeed: boolean, output: Output): Promise<Outcome> {
    let claim = claimed;
    if (claim.kind === "new") {
      const id = await this.#boat.create(onToStartSeconds);
      if (id === null) {
        this.#state.forget(claim.key);
        return { kind: "lost", why: "Boat could not start a new machine", stuck: false };
      }
      this.#state.named(claim.key, id);
      claim = { ...claim, id };
    }
    // A folder of its own at both ends, so an upload that lands late mixes with no other job.
    const token = randomBytes(8).toString("hex");
    let folder: string | null = null;
    let outcome: Outcome;
    try {
      folder = mkdtempSync(path.join(tmpdir(), "zeke-remote-job-"));
      writeUpload(folder, {
        pack: this.#pack,
        command: job.command,
        settings: {
          limit: String(jobSeconds),
          database: job.database ? "yes" : "no",
          memory_files: job.memoryFiles ? "yes" : "no",
          any_speed: anySpeed ? "yes" : "no",
        },
      });
      outcome =
        (await this.#reach(claim)) && (await this.#send(claim, folder, token))
          ? await this.#follow(claim, token, output)
          : { kind: "lost", why: "a machine did not come back", stuck: false };
    } catch (error) {
      // Such as a full disk here. The machine must be let go all the same.
      const why = `the job could not be sent (${error instanceof Error ? error.message : "unknown"})`;
      outcome = { kind: "lost", why, stuck: false };
    } finally {
      if (folder !== null) {
        rmSync(folder, { recursive: true, force: true });
      }
    }
    if (outcome.kind === "done") {
      await this.#letGo(claim, { ran: job.name }, onToEndSeconds);
    } else if (this.#stopping) {
      await this.#letGo(claim, "stopped", onToEndSeconds);
    } else if (
      outcome.kind === "slow" ||
      outcome.stuck ||
      claim.kind === "new" ||
      this.#state.failures(claim.key) > 0
    ) {
      await this.#drop(claim);
    } else {
      await this.#letGo(claim, "failed", onToStartSeconds);
    }
    return outcome;
  }

  /** Makes sure the machine is on, and stays on until the command starts. */
  async #reach(claim: Claim): Promise<boolean> {
    if (claim.kind === "new") {
      return true;
    }
    if (claim.kind === "awake" && (await this.#boat.offAfter(claim.id, onToStartSeconds)).ok) {
      return true;
    }
    return !this.#stopping && (await this.#boat.wake(claim.id, onToStartSeconds)).ok;
  }

  /** Still ours to use: this computer may have slept until the claim ran out. */
  #keeps(claim: Claim): boolean {
    return (
      !this.#stopping && this.#state.keep(claim.key, (onToStartSeconds + holdExtraSeconds) * 1000)
    );
  }

  async #send(claim: Claim, folder: string, token: string): Promise<boolean> {
    const send = async () =>
      !this.#stopping && (await this.#boat.send(claim.id, folder, `${jobsFolder}/${token}`)).ok;
    // It may have switched off just before; once more after waking it.
    return (
      (await send()) ||
      (this.#keeps(claim) &&
        (await this.#boat.wake(claim.id, onToStartSeconds)).ok &&
        (await send()))
    );
  }

  async #follow(claim: Claim, token: string, output: Output): Promise<Outcome> {
    if (!this.#keeps(claim)) {
      return { kind: "lost", why: "a machine was no longer ours", stuck: false };
    }
    let started = false;
    let outOfMemory = false;
    let failure: string | null = null;
    let outcome: Outcome | null = null;
    let extended: Promise<unknown> = Promise.resolve();
    let timer: NodeJS.Timeout | undefined;
    let tooLong = false;
    const stopAfter = (seconds: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        tooLong = true;
        running.stop();
      }, seconds * 1000);
    };
    const reports = readReports(token, {
      output: (text) => output("stdout", text),
      report: (report) => {
        if (report === "start") {
          started = true;
          stopAfter(jobSeconds + 30);
          if (this.#state.keep(claim.key, (onToEndSeconds + 60) * 1000, onToEndSeconds * 1000)) {
            extended = this.#boat.offAfter(claim.id, onToEndSeconds);
          }
        } else if (report === "slow") {
          outcome = { kind: "slow" };
        } else if (report === "out-of-memory") {
          outOfMemory = true;
        } else if (report.startsWith("failed ")) {
          failure = report.slice("failed ".length);
        } else if (report.startsWith("exit ")) {
          outcome = { kind: "done", code: Number(report.slice("exit ".length)), outOfMemory };
        }
      },
    });
    const running = this.#boat.run(
      claim.id,
      ["bash", `${jobsFolder}/${token}/job.sh`, token],
      prepareSeconds + jobSeconds + 60,
      (type, text) => {
        if (type === "stdout") {
          reports.push(text);
        } else if (started) {
          output("stderr", text);
        }
      },
    );
    this.#running.add(running);
    stopAfter(prepareSeconds);
    await running.ended;
    clearTimeout(timer);
    this.#running.delete(running);
    reports.end();
    // It must not arrive after the machine was let go.
    await extended;
    if (outcome !== null) {
      return outcome;
    }
    if (failure !== null) {
      const why = [`a machine ${String(failure)}`, reports.preparing()].join("\n").trimEnd();
      return { kind: "lost", why, stuck: false };
    }
    return {
      kind: "lost",
      why: tooLong ? "a machine got stuck" : "a machine stopped answering",
      stuck: true,
    };
  }
}
