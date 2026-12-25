import { randomBytes, randomUUID } from "node:crypto";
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
  /** The claim that holds it, and the process behind that claim. */
  claim: string | null;
  pid: number;
  held_until: number;
  off_at: number;
  /** Names of the jobs it ran last, newest first. */
  jobs: ReadonlyArray<string>;
  failures: number;
  /** To be deleted at Boat; never used again. */
  unwanted: boolean;
};

const names = (json: unknown): ReadonlyArray<string> => {
  const parsed: unknown = typeof json === "string" ? JSON.parse(json) : [];
  return Array.isArray(parsed) ? parsed.filter((name) => typeof name === "string") : [];
};

export type Claim = {
  /** Proves the machine is still held: a claim that expired can no longer change it. */
  readonly key: string;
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
  readonly #here: DatabaseSync;
  readonly #now: () => number;

  constructor(home: string, now: () => number = Date.now) {
    mkdirSync(home, { recursive: true });
    this.#now = now;
    this.#db = new DatabaseSync(path.join(home, "state.db"), { timeout: 10_000 });
    this.#here = new DatabaseSync(path.join(home, "here.db"), { timeout: 0 });
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS machines (
        id TEXT PRIMARY KEY, claim TEXT, pid INTEGER NOT NULL DEFAULT 0,
        held_until INTEGER NOT NULL DEFAULT 0, off_at INTEGER NOT NULL DEFAULT 0,
        jobs TEXT NOT NULL DEFAULT '[]', failures INTEGER NOT NULL DEFAULT 0,
        unwanted INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS days (day TEXT PRIMARY KEY, seconds REAL NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS computer (id TEXT NOT NULL) STRICT;
    `);
  }

  close(): void {
    this.#here.close();
    this.#db.close();
  }

  /** Marks this computer's machines at Boat, apart from others on the same account. */
  computer(): string {
    return this.#atomically(() => {
      const row = this.#db.prepare("SELECT id FROM computer").get();
      if (row !== undefined) {
        return String(row["id"]);
      }
      const id = randomBytes(6).toString("hex");
      this.#db.prepare("INSERT INTO computer VALUES (?)").run(id);
      return id;
    });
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
        claim: row["claim"] === null ? null : String(row["claim"]),
        pid: Number(row["pid"]),
        held_until: Number(row["held_until"]),
        off_at: Number(row["off_at"]),
        jobs: names(row["jobs"]),
        failures: Number(row["failures"]),
        unwanted: row["unwanted"] === 1,
      }));
  }

  #isHeld(row: MachineRow): boolean {
    return row.claim !== null && row.held_until > this.#now() && isRunning(row.pid);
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

  #take(row: Pick<MachineRow, "id">, holdMs: number): string {
    const key = randomUUID();
    this.#db
      .prepare("UPDATE machines SET claim = ?, pid = ?, held_until = ? WHERE id = ?")
      .run(key, process.pid, this.#now() + holdMs, row.id);
    return key;
  }

  /** Runs `change` only while the claim still holds its machine. */
  #whileHeld(key: string, change: (row: MachineRow) => void): boolean {
    return this.#atomically(() => {
      const row = this.#rows().find((each) => each.claim === key);
      if (row === undefined) {
        return false;
      }
      change(row);
      return true;
    });
  }

  /**
   * Takes a machine for `name`: an awake one first, then one Boat still keeps,
   * then one that needs a start, then a new one. Among equals, one that ran
   * `name` before has its caches. `width` caps how many are on at once.
   * `wait` means others hold them all; `none` means nothing will come free.
   */
  claim(
    name: string,
    options: {
      holdMs: number;
      onMs: number;
      maxMachines: number;
      width: number;
      mayUseStart: boolean;
    },
  ): Claim | "wait" | "none" {
    return this.#atomically(() => {
      const now = this.#now();
      const rows = this.#rows();
      // A holder that died before Boat gave it a machine leaves only the row.
      const [gone, known] = [
        rows.filter((row) => row.id.startsWith("new-") && !this.#isHeld(row)),
        rows.filter((row) => !row.id.startsWith("new-") || this.#isHeld(row)),
      ];
      for (const row of gone) {
        this.#db.prepare("DELETE FROM machines WHERE id = ?").run(row.id);
      }
      const awake = (row: MachineRow) => row.off_at > now + almostOffMs;
      const rank = (row: MachineRow) => (awake(row) ? 0 : row.off_at > now - warmMs ? 1 : 2);
      const onCount = known.filter((row) => this.#isHeld(row) || awake(row)).length;
      const best = known
        .filter((row) => !this.#isHeld(row) && !row.unwanted)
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
      if (best !== undefined) {
        const key = this.#take(best, options.holdMs);
        this.#setOffAt(best, now + options.onMs);
        return {
          key,
          id: best.id,
          kind: awake(best) ? "awake" : "stopped",
          usesStart: rank(best) === 2,
        };
      }
      if (options.mayUseStart && onCount < options.width && known.length < options.maxMachines) {
        const id = `new-${randomUUID()}`;
        this.#db.prepare("INSERT INTO machines (id) VALUES (?)").run(id);
        const key = this.#take({ id }, options.holdMs);
        this.#setOffAt({ id, off_at: 0 }, now + options.onMs);
        return { key, id, kind: "new", usesStart: true };
      }
      return known.some((row) => this.#isHeld(row)) ? "wait" : "none";
    });
  }

  /** Boat gave the new machine its real id. */
  named(key: string, id: string): void {
    this.#whileHeld(key, (row) => {
      this.#db.prepare("UPDATE machines SET id = ? WHERE id = ?").run(id, row.id);
    });
  }

  /**
   * Keeps the machine for `holdMs` more. False when the claim ran out and
   * someone else may have it, for example after this computer slept.
   */
  keep(key: string, holdMs: number, onMs?: number): boolean {
    return this.#whileHeld(key, (row) => {
      const now = this.#now();
      this.#db.prepare("UPDATE machines SET held_until = ? WHERE id = ?").run(now + holdMs, row.id);
      if (onMs !== undefined) {
        this.#setOffAt(row, now + onMs);
      }
    });
  }

  /** The job is over: the machine is free, and switches itself off at `offAt`. */
  release(key: string, offAt: number, how: { ran: string } | "stopped" | "failed"): void {
    this.#whileHeld(key, (row) => {
      this.#setOffAt(row, offAt);
      const jobs =
        typeof how === "string"
          ? row.jobs
          : [how.ran, ...row.jobs.filter((job) => job !== how.ran)].slice(0, 6);
      const failures = typeof how === "string" ? row.failures + Number(how === "failed") : 0;
      this.#db
        .prepare("UPDATE machines SET claim = NULL, jobs = ?, failures = ? WHERE id = ?")
        .run(JSON.stringify(jobs), failures, row.id);
    });
  }

  /** Boat deleted the machine, or never made it. */
  forget(key: string): void {
    this.#whileHeld(key, (row) => {
      this.#setOffAt(row, this.#now());
      this.#db.prepare("DELETE FROM machines WHERE id = ?").run(row.id);
    });
  }

  /** Boat could not delete it now; `claimToDelete` finds it again. */
  reject(key: string): void {
    this.#whileHeld(key, (row) => {
      this.#db.prepare("UPDATE machines SET claim = NULL, unwanted = 1 WHERE id = ?").run(row.id);
    });
  }

  /** Takes a free machine to delete it: one that is unwanted, or with `all` any. */
  claimToDelete(
    options: { all: boolean; holdMs: number },
    except: ReadonlySet<string>,
  ): Pick<Claim, "key" | "id"> | null {
    return this.#atomically(() => {
      const row = this.#rows().find(
        (each) =>
          (options.all || each.unwanted) &&
          !this.#isHeld(each) &&
          !each.id.startsWith("new-") &&
          !except.has(each.id),
      );
      return row === undefined ? null : { id: row.id, key: this.#take(row, options.holdMs) };
    });
  }

  failures(key: string): number {
    return this.#rows().find((row) => row.claim === key)?.failures ?? 0;
  }

  machines(): Array<{ id: string; busy: boolean; on: boolean }> {
    const now = this.#now();
    return this.#rows()
      .filter((row) => !row.id.startsWith("new-") || this.#isHeld(row))
      .map((row) => ({ id: row.id, busy: this.#isHeld(row), on: row.off_at > now }));
  }

  hoursToday(): number {
    const row = this.#db.prepare("SELECT seconds FROM days WHERE day = ?").get(dayOf(this.#now()));
    return Math.max(0, Number(row?.["seconds"] ?? 0) / 3600);
  }

  /**
   * One heavy command at a time on this computer. A lock of the database file,
   * so the system frees it when its process ends in any way.
   */
  tryTakeHere(): boolean {
    if (this.#here.isTransaction) {
      return false;
    }
    try {
      this.#here.exec("BEGIN EXCLUSIVE");
      return true;
    } catch (error) {
      if (error instanceof Error && /locked|busy/i.test(error.message)) {
        return false;
      }
      throw error;
    }
  }

  leaveHere(): void {
    this.#here.exec("ROLLBACK");
  }
}
