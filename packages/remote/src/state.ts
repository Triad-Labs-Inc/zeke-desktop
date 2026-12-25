import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/** How long a machine stays on after a job, so the next one finds it awake. */
export const lingerMs = 60_000;
/** Boat keeps a stopped machine for 10 minutes; waking it then does not use a start. */
const warmMs = 9 * 60_000;
/** An awake machine this close to its off time may be gone before a job reaches it. */
const almostOffMs = 5_000;

type MachineRow = {
  id: string;
  holder: number | null;
  held_until: number;
  off_at: number;
  /** Names of the jobs it ran last, newest first. */
  jobs: ReadonlyArray<string>;
  failures: number;
};

const names = (json: unknown): ReadonlyArray<string> => {
  const parsed: unknown = typeof json === "string" ? JSON.parse(json) : [];
  return Array.isArray(parsed) ? parsed.filter((name) => typeof name === "string") : [];
};

export type Claim = {
  readonly id: string;
  /** `new` has no machine at Boat yet; `awake` should still be on. */
  readonly kind: "new" | "awake" | "stopped";
  /** Waking it uses one of the plan's daily starts. */
  readonly usesStart: boolean;
};

const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

const two = (value: number) => String(value).padStart(2, "0");

/** The day where the person is. */
const dayOf = (now: number): string => {
  const date = new Date(now);
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
};

/**
 * Which machines exist, who holds each one, and how long they were on today:
 * one small database that every worktree on this computer shares. A holder
 * that dies frees its machine, and Boat's own off-timer stops it.
 */
export class State {
  readonly #db: DatabaseSync;
  readonly #now: () => number;

  constructor(home: string, now: () => number = Date.now) {
    mkdirSync(home, { recursive: true });
    this.#now = now;
    this.#db = new DatabaseSync(path.join(home, "state.db"), { timeout: 10_000 });
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS machines (
        id TEXT PRIMARY KEY, holder INTEGER, held_until INTEGER NOT NULL DEFAULT 0,
        off_at INTEGER NOT NULL DEFAULT 0, jobs TEXT NOT NULL DEFAULT '[]',
        failures INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS days (day TEXT PRIMARY KEY, seconds REAL NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS runs (
        at INTEGER NOT NULL, name TEXT NOT NULL, place TEXT NOT NULL,
        seconds REAL NOT NULL, code INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS here (one INTEGER PRIMARY KEY CHECK (one = 1), pid INTEGER NOT NULL) STRICT;
    `);
  }

  close(): void {
    this.#db.close();
  }

  #atomically<A>(work: () => A): A {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #rows(): Array<MachineRow> {
    return this.#db
      .prepare("SELECT * FROM machines")
      .all()
      .map((row) => ({
        id: String(row["id"]),
        holder: row["holder"] === null ? null : Number(row["holder"]),
        held_until: Number(row["held_until"]),
        off_at: Number(row["off_at"]),
        jobs: names(row["jobs"]),
        failures: Number(row["failures"]),
      }));
  }

  /** Counts the change in how long the machine will have been on, then stores it. */
  #setOffAt(row: Pick<MachineRow, "id" | "off_at">, offAt: number): void {
    const now = this.#now();
    const seconds = (offAt - Math.max(row.off_at, now)) / 1000;
    this.#db
      .prepare(
        "INSERT INTO days VALUES (?, ?) ON CONFLICT (day) DO UPDATE SET seconds = seconds + excluded.seconds",
      )
      .run(dayOf(now), seconds);
    this.#db.prepare("UPDATE machines SET off_at = ? WHERE id = ?").run(offAt, row.id);
  }

  /**
   * Takes a machine for `name`, for at most `holdMs`: an awake one first, then
   * one Boat still keeps, then one that needs a start, then a new one. Among
   * equals, one that ran `name` before has its caches. `width` caps how many
   * are on at once. `wait` means others hold them all; `none` means nothing
   * will come free.
   */
  claim(
    name: string,
    options: { holdMs: number; maxMachines: number; width: number; mayUseStart: boolean },
  ): Claim | "wait" | "none" {
    return this.#atomically(() => {
      const now = this.#now();
      const rows = this.#rows();
      const held = (row: MachineRow) =>
        row.holder !== null && row.held_until > now && isRunning(row.holder);
      // A holder that died before Boat gave it a machine leaves only the row.
      for (const row of rows.filter((each) => each.id.startsWith("new-") && !held(each))) {
        this.#db.prepare("DELETE FROM machines WHERE id = ?").run(row.id);
      }
      const known = rows.filter((row) => !row.id.startsWith("new-") || held(row));
      const awake = (row: MachineRow) => row.off_at > now + almostOffMs;
      const rank = (row: MachineRow) => (awake(row) ? 0 : row.off_at > now - warmMs ? 1 : 2);
      const onCount = known.filter((row) => held(row) || awake(row)).length;
      const best = known
        .filter((row) => !held(row))
        .filter(
          (row) =>
            awake(row) || (onCount < options.width && (rank(row) === 1 || options.mayUseStart)),
        )
        .toSorted(
          (a, b) =>
            a.failures - b.failures ||
            rank(a) - rank(b) ||
            Number(b.jobs.includes(name)) - Number(a.jobs.includes(name)) ||
            b.off_at - a.off_at,
        )[0];
      const take = (row: Pick<MachineRow, "id" | "off_at">) => {
        this.#db
          .prepare("UPDATE machines SET holder = ?, held_until = ? WHERE id = ?")
          .run(process.pid, now + options.holdMs, row.id);
        this.#setOffAt(row, now + options.holdMs);
      };
      if (best !== undefined) {
        take(best);
        return {
          id: best.id,
          kind: awake(best) ? "awake" : "stopped",
          usesStart: rank(best) === 2,
        };
      }
      if (options.mayUseStart && onCount < options.width && known.length < options.maxMachines) {
        const id = `new-${randomUUID()}`;
        this.#db.prepare("INSERT INTO machines (id) VALUES (?)").run(id);
        take({ id, off_at: 0 });
        return { id, kind: "new", usesStart: true };
      }
      return known.some(held) ? "wait" : "none";
    });
  }

  /** Boat gave the new machine its real id. */
  named(placeholder: string, id: string): void {
    this.#db.prepare("UPDATE machines SET id = ? WHERE id = ?").run(id, placeholder);
  }

  /** The job is over: the machine is free, and switches itself off at `offAt`. */
  release(id: string, offAt: number, how: { ran: string } | "stopped" | "failed"): void {
    this.#atomically(() => {
      const row = this.#rows().find((each) => each.id === id);
      if (row === undefined) {
        return;
      }
      this.#setOffAt(row, offAt);
      const jobs =
        typeof how === "string"
          ? row.jobs
          : [how.ran, ...row.jobs.filter((job) => job !== how.ran)].slice(0, 6);
      const failures = typeof how === "string" ? row.failures + Number(how === "failed") : 0;
      this.#db
        .prepare("UPDATE machines SET holder = NULL, jobs = ?, failures = ? WHERE id = ?")
        .run(JSON.stringify(jobs), failures, id);
    });
  }

  /** The machine is gone, or about to be deleted. */
  forget(id: string): void {
    this.#atomically(() => {
      const row = this.#rows().find((each) => each.id === id);
      if (row !== undefined) {
        this.#setOffAt(row, this.#now());
        this.#db.prepare("DELETE FROM machines WHERE id = ?").run(id);
      }
    });
  }

  failures(id: string): number {
    return this.#rows().find((row) => row.id === id)?.failures ?? 0;
  }

  machines(): Array<{ id: string; busy: boolean; on: boolean }> {
    const now = this.#now();
    return this.#rows().map((row) => ({
      id: row.id,
      busy: row.holder !== null && row.held_until > now && isRunning(row.holder),
      on: row.off_at > now,
    }));
  }

  hoursToday(): number {
    const row = this.#db.prepare("SELECT seconds FROM days WHERE day = ?").get(dayOf(this.#now()));
    return Math.max(0, Number(row?.["seconds"] ?? 0) / 3600);
  }

  /** Kept to compare speed and cost over time. */
  ran(name: string, place: string, seconds: number, code: number): void {
    this.#db
      .prepare("INSERT INTO runs VALUES (?, ?, ?, ?, ?)")
      .run(this.#now(), name, place, seconds, code);
  }

  /** One heavy command at a time on this computer. */
  tryTakeHere(): boolean {
    return this.#atomically(() => {
      const row = this.#db.prepare("SELECT pid FROM here").get();
      if (row !== undefined && isRunning(Number(row["pid"]))) {
        return false;
      }
      this.#db.prepare("INSERT OR REPLACE INTO here VALUES (1, ?)").run(process.pid);
      return true;
    });
  }

  leaveHere(): void {
    this.#db.prepare("DELETE FROM here WHERE pid = ?").run(process.pid);
  }
}
