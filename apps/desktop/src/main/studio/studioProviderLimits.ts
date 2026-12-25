import type { RunProviderLimit, RunTarget, StudioProvider } from "@zeke/shared";
import { studioUpstreamOf } from "@zeke/shared/studioState";
import type { EndedProviderLimit, SavedProviderLimit } from "./store/StudioStore.ts";
import { chatKeyOf } from "./studioRunOrder.ts";

/**
 * Which AI accounts are out of usage, and which one run may find out whether
 * that is over. An account is a provider as signed in on this computer, so a
 * limit counts for every thread of every open workspace.
 *
 * - Only runs an agent started are held. The person's own always go through.
 * - Once the wait is over one held run goes first. When its agent answers, the
 *   next one goes, and so on: never two at once that nobody has seen working.
 *   When it hits the limit again, all wait again, longer each time.
 * - A limit is known by the run that hit it: its own account, provider behind
 *   the agent and model, never by what an error says those were. So whatever
 *   hit a limit is always held by it.
 * - Besides, a thread a limit cut off rests for the shortest pause, whatever
 *   else is known (`rests`), so nothing here can restart one in a loop.
 * - The wait ends by this computer's clock or by the time that really passed,
 *   whichever is first: a clock set back never holds threads for longer, and
 *   one set forward costs a single try.
 */

export interface ProviderLimitTiming {
  /** How long to wait when the provider gave no usable time, by how often in a row it was hit. */
  readonly pauseMillis: ReadonlyArray<number>;
  /** Waited beyond the time a provider gives, which is rounded and by its own clock. */
  readonly graceMillis: number;
  /** The pauses before trying again to queue work that could not be, as when the disk is full. */
  readonly retryMillis: ReadonlyArray<number>;
  /** The clock is looked at this often, for timers stand still while the computer sleeps. */
  readonly tickMillis: number;
  readonly now: () => number;
  /** Never set back or forward; it may stand still during sleep. */
  readonly elapsed: () => number;
}

const minute = 60_000;
export const defaultProviderLimitTiming: ProviderLimitTiming = {
  pauseMillis: [1, 2, 5, 10, 20, 40, 60].map((minutes) => minutes * minute),
  graceMillis: 10_000,
  retryMillis: [2_000, 10_000, minute],
  tickMillis: 30_000,
  now: Date.now,
  elapsed: () => performance.now(),
};

/** The longest limits are monthly; a time further away is a mistake. */
const maxResetMillis = 35 * 24 * 60 * minute;
/** Hit again this soon after threads went on, a limit counts as the same one. */
const sameLimitMillis = 15 * minute;

/** How often in a row a thread may fail to find out, as when there is no network. */
const maxFailedTests = 5;

/** What the tracker knows a run by. */
export interface LimitedRun {
  readonly runId: string;
  readonly scopeKey: string;
  readonly chatId: string;
  readonly target: RunTarget;
  readonly isFromPerson: boolean;
}

interface ProviderLimit {
  readonly provider: StudioProvider;
  readonly account: string | null;
  /** The provider behind an agent that can use several; `null` when the model does not say. */
  readonly upstream: string | null;
  /** The model or family it is about, `null` for all of the account's. */
  readonly model: string | null;
  limitedAt: number;
  limitedAtElapsed: number;
  waitUntil: number;
  /** `waitUntil` by the clock that only counts on. */
  waitUntilElapsed: number;
  resetsAt: number | null;
  tries: number;
  /** The run that finds out whether the limit is over. */
  trying: string | null;
  /** That run began before the wait was over, at the person's word, so it only says "not yet". */
  isEarly: boolean;
  /** Runs the person asked to try now. */
  readonly allowed: Set<string>;
  /** An agent answered since, so the limit goes once nobody waits for it. */
  isOver: boolean;
  /** Changes with whatever is saved of it. */
  revision: number;
}

export interface HeldBy {
  readonly provider: StudioProvider;
  /** When the provider said it is over, as text; `null` when it did not say. */
  readonly until: string | null;
}

interface Deadline {
  readonly at: number;
  /** The same by the clock that only counts on. */
  readonly atElapsed: number;
}

/** Whether a model is the one named, or of the family named: `opus` is in `claude-opus-5-6`. */
const isOfModel = (model: string, name: string): boolean =>
  model.toLowerCase() === name.toLowerCase() ||
  model
    .toLowerCase()
    .split(/[^a-z0-9.]+/)
    .includes(name.toLowerCase());

const isoOf = (millis: number): string => new Date(millis).toISOString();

export class StudioProviderLimits {
  private readonly limits = new Map<string, ProviderLimit>();
  /** How often in a row a limit that ended was hit, in case it is not really over. */
  private readonly recent = new Map<string, { readonly tries: number; readonly at: number }>();
  /**
   * When each run at work began, so one from before a limit says nothing about
   * it, and on which account, for another may be signed in when it ends.
   */
  private readonly begun = new Map<
    string,
    { readonly at: number; readonly account: string | null; readonly chat: string }
  >();
  /** Until when a thread rests, whatever limit is known. */
  private readonly rests = new Map<string, Deadline>();
  /** Limits that ended and that `takeEnded` has yet to tell of. */
  private justEnded: ReadonlyArray<EndedProviderLimit> = [];
  /** How often in a row a thread's run could not find out whether a limit was over. */
  private readonly failedTests = new Map<string, number>();
  private readonly accountOf: (provider: StudioProvider) => string | null;
  private readonly timing: ProviderLimitTiming;

  constructor(
    /** The account signed in for a provider now, hashed; `null` when nobody can tell. */
    accountOf: (provider: StudioProvider) => string | null,
    timing: ProviderLimitTiming = defaultProviderLimitTiming,
  ) {
    this.accountOf = accountOf;
    this.timing = timing;
  }

  private keyOf(limit: Pick<ProviderLimit, "provider" | "account" | "upstream" | "model">): string {
    return JSON.stringify([limit.provider, limit.account, limit.upstream, limit.model]);
  }

  private accountOfRun({ runId, target }: Pick<LimitedRun, "runId" | "target">): string | null {
    const begun = this.begun.get(runId);
    return begun === undefined ? this.accountOf(target.provider) : begun.account;
  }

  /** The limits a run falls under, wherever its account may be the limited one. */
  private limitsOn(run: LimitedRun): ReadonlyArray<ProviderLimit> {
    const { target } = run;
    const account = this.accountOfRun(run);
    const upstream = studioUpstreamOf(target);
    return Array.from(this.limits.values()).filter(
      (limit) =>
        limit.provider === target.provider &&
        (limit.account === null || account === null || limit.account === account) &&
        (limit.upstream === null || limit.upstream === upstream) &&
        (limit.model === null || isOfModel(target.model, limit.model)),
    );
  }

  private isWaitOver(limit: ProviderLimit): boolean {
    return this.timing.now() >= limit.waitUntil || this.timing.elapsed() >= limit.waitUntilElapsed;
  }

  private wait(limit: ProviderLimit, millis: number): void {
    limit.waitUntil = this.timing.now() + millis;
    limit.waitUntilElapsed = this.timing.elapsed() + millis;
    limit.revision += 1;
  }

  private leftOf(limit: ProviderLimit): number {
    return Math.max(
      0,
      Math.min(limit.waitUntil - this.timing.now(), limit.waitUntilElapsed - this.timing.elapsed()),
    );
  }

  private pauseOf(tries: number): number {
    const { pauseMillis } = this.timing;
    return pauseMillis[Math.min(tries, pauseMillis.length) - 1] ?? 60 * minute;
  }

  private isOver({ at, atElapsed }: Deadline): boolean {
    return this.timing.now() >= at || this.timing.elapsed() >= atElapsed;
  }

  /** Lets a thread rest for the shortest pause, or what is `left` of it. */
  rest(thread: Pick<LimitedRun, "scopeKey" | "chatId">, left = this.pauseOf(1)): void {
    const millis = Math.min(left, this.pauseOf(1));
    this.rests.set(chatKeyOf(thread), {
      at: this.timing.now() + millis,
      atElapsed: this.timing.elapsed() + millis,
    });
  }

  private restOf(run: LimitedRun): Deadline | null {
    const rest = run.isFromPerson ? undefined : this.rests.get(chatKeyOf(run));
    return rest === undefined || this.isOver(rest) ? null : rest;
  }

  /** The limit that holds a run now, or `null` when it may start. */
  private holding(run: LimitedRun): ProviderLimit | null {
    if (run.isFromPerson) return null;
    return (
      this.limitsOn(run).find(
        (limit) =>
          !limit.allowed.has(run.runId) &&
          limit.trying !== run.runId &&
          (limit.trying !== null || !this.isWaitOver(limit)),
      ) ?? null
    );
  }

  heldBy(run: LimitedRun): HeldBy | null {
    const limit = this.holding(run);
    return limit === null
      ? this.restOf(run) === null
        ? null
        : { provider: run.target.provider, until: null }
      : {
          provider: limit.provider,
          until:
            limit.resetsAt === null || limit.isOver || limit.resetsAt <= this.timing.now()
              ? null
              : isoOf(limit.resetsAt),
        };
  }

  /** What to save with a held run; `revision` says whether that changed. */
  savedFor(run: LimitedRun): {
    readonly key: string;
    readonly revision: number;
    readonly limit: SavedProviderLimit;
  } | null {
    const limit = this.holding(run);
    const rest = this.restOf(run);
    if (limit === null && rest !== null) {
      const own = {
        provider: run.target.provider,
        account: this.accountOfRun(run),
        upstream: studioUpstreamOf(run.target),
        model: run.target.model,
      };
      const [limitedAt, waitUntil] = [isoOf(rest.at - this.pauseOf(1)), isoOf(rest.at)];
      return {
        key: `rest:${this.keyOf(own)}`,
        revision: rest.atElapsed,
        limit: { ...own, limitedAt, waitUntil, resetsAt: null, tries: 1 },
      };
    }
    return limit === null
      ? null
      : {
          key: this.keyOf(limit),
          revision: limit.revision,
          limit: {
            provider: limit.provider,
            account: limit.account,
            upstream: limit.upstream,
            model: limit.model,
            limitedAt: isoOf(limit.limitedAt),
            waitUntil: isoOf(limit.waitUntil),
            resetsAt: limit.resetsAt === null ? null : isoOf(limit.resetsAt),
            tries: limit.tries,
          },
        };
  }

  /** A run takes a slot. A held one that may start is the one that finds out. */
  began(run: LimitedRun): void {
    this.begun.set(run.runId, {
      at: this.timing.elapsed(),
      account: this.accountOf(run.target.provider),
      chat: chatKeyOf(run),
    });
    if (run.isFromPerson) return;
    for (const limit of this.limitsOn(run)) {
      limit.allowed.delete(run.runId);
      if (limit.trying !== null) continue;
      limit.trying = run.runId;
      limit.isEarly = !this.isWaitOver(limit);
    }
  }

  isTrying(runId: string): boolean {
    return Array.from(this.limits.values()).some((limit) => limit.trying === runId);
  }

  /**
   * Whether a run that failed on its own was to find out if a limit is over,
   * so its work should wait on, unless it did so a few times in a row.
   */
  mayTestAgain(runId: string): boolean {
    const chat = this.begun.get(runId)?.chat;
    return (
      chat !== undefined &&
      this.isTrying(runId) &&
      (this.failedTests.get(chat) ?? 0) < maxFailedTests - 1
    );
  }

  /** The run could not find out whether the limit is over, and its thread will try again. */
  testFailed(run: LimitedRun): void {
    const chat = chatKeyOf(run);
    const isEarly = Array.from(this.limits.values()).some(
      (limit) => limit.trying === run.runId && limit.isEarly,
    );
    const failedTests = (this.failedTests.get(chat) ?? 0) + (isEarly ? 0 : 1);
    this.ended(run, { isCompleted: false, didReachAgent: true });
    this.failedTests.set(chat, failedTests);
    this.rest(run);
  }

  /** The run's agent answered, so the next held one may go. */
  answered(runId: string): void {
    const chat = this.begun.get(runId)?.chat;
    if (chat !== undefined) this.failedTests.delete(chat);
    for (const limit of this.limits.values()) {
      if (limit.trying === runId) this.letNextGo(limit);
    }
  }

  private letNextGo(limit: ProviderLimit): void {
    const { provider, account, upstream, model } = limit;
    const at = isoOf(this.timing.now());
    this.justEnded = [...this.justEnded, { provider, account, upstream, model, at }];
    limit.trying = null;
    limit.isOver = true;
    this.wait(limit, 0);
  }

  /** What a limit a run hit is about. */
  private aboutOf(
    run: LimitedRun,
    said: RunProviderLimit,
  ): Pick<ProviderLimit, "provider" | "account" | "upstream" | "model"> {
    const { provider, model } = run.target;
    const named = said.model ?? null;
    return {
      provider,
      account: this.accountOfRun(run),
      upstream: studioUpstreamOf(run.target),
      // A name this run's own model does not go by would not hold it.
      model: named === null || isOfModel(model, named) ? named : model,
    };
  }

  /** The end the provider gave, when that can be. */
  private resetOf({ resetsAt }: RunProviderLimit): number | null {
    const now = this.timing.now();
    const saidAt = resetsAt === null ? Number.NaN : Date.parse(resetsAt);
    return saidAt > now && saidAt - now <= maxResetMillis ? saidAt : null;
  }

  /** What to save with a run as it ends on a limit, before anything else knows of that. */
  savedForHit(run: LimitedRun, said: RunProviderLimit): SavedProviderLimit {
    const about = this.aboutOf(run, said);
    const now = this.timing.now();
    const resetsAt = this.resetOf(said);
    return {
      ...about,
      limitedAt: isoOf(now),
      waitUntil: isoOf(
        resetsAt === null ? now + this.pauseOf(1) : resetsAt + this.timing.graceMillis,
      ),
      resetsAt: resetsAt === null ? null : isoOf(resetsAt),
      tries: this.limits.get(this.keyOf(about))?.tries ?? 1,
    };
  }

  /** The run ended on its account's limit. */
  hit(run: LimitedRun, said: RunProviderLimit): void {
    const now = this.timing.now();
    const target = this.aboutOf(run, said);
    const chat = chatKeyOf(run);
    this.failedTests.delete(chat);
    // Also after a message of the person's, which may have taken the place of paused work.
    this.rest(run);
    const key = this.keyOf(target);
    const known = this.limits.get(key);
    const wasTrying = known?.trying === run.runId;
    const wasEarly = wasTrying && known.isEarly;
    const left = known === undefined ? 0 : this.leftOf(known);
    const before = this.recent.get(key);
    const isSameAgain = before !== undefined && now - before.at < sameLimitMillis;
    this.recent.delete(key);
    for (const other of this.limits.values()) {
      if (other !== known) this.failedToTell(other, run.runId, true);
    }

    const resetsAt = this.resetOf(said);
    const tries =
      known === undefined
        ? isSameAgain
          ? before.tries + 1
          : 1
        : known.tries + ((wasTrying && !wasEarly) || known.isOver ? 1 : 0);
    const limit: ProviderLimit = known ?? {
      ...target,
      limitedAt: now,
      limitedAtElapsed: 0,
      waitUntil: 0,
      waitUntilElapsed: 0,
      resetsAt: null,
      tries,
      trying: null,
      isEarly: false,
      allowed: new Set(),
      isOver: false,
      revision: 0,
    };
    this.limits.set(key, limit);
    // Runs that were at work together all hit it. The first one said how long to wait.
    const isNews =
      known === undefined || (wasTrying && !wasEarly) || known.isOver || resetsAt !== null;
    if (wasTrying) limit.trying = null;
    if (!isNews) return;
    // One that finds out about the limit from before says nothing about this one.
    limit.trying = null;
    limit.limitedAt = now;
    limit.limitedAtElapsed = this.timing.elapsed();
    limit.isOver = false;
    limit.tries = tries;
    limit.resetsAt = resetsAt;
    const untilReset = resetsAt === null ? 0 : resetsAt - now + this.timing.graceMillis;
    // A time that was wrong before is not trusted alone again.
    const pause = wasEarly
      ? left
      : resetsAt === null
        ? this.pauseOf(tries)
        : tries > 1
          ? this.pauseOf(tries - 1)
          : 0;
    if (pause > untilReset) limit.resetsAt = null;
    this.wait(limit, Math.max(untilReset, pause));
  }

  /** The run ended in any other way. */
  ended(
    run: LimitedRun,
    end: { readonly isCompleted: boolean; readonly didReachAgent: boolean },
  ): void {
    const begun = this.begun.get(run.runId);
    for (const limit of this.limits.values()) limit.allowed.delete(run.runId);
    if (!end.isCompleted) {
      this.failedTests.delete(chatKeyOf(run));
      for (const limit of this.limits.values()) {
        this.failedToTell(limit, run.runId, end.didReachAgent);
      }
      return;
    }
    this.answered(run.runId);
    if (!run.isFromPerson || begun === undefined) return;
    for (const limit of this.limitsOn(run)) {
      if (limit.trying === null && begun.at >= limit.limitedAtElapsed) this.letNextGo(limit);
    }
  }

  /** The run gave its slot back, whatever became of it: nobody may wait for it any more. */
  released(runId: string): void {
    this.begun.delete(runId);
    for (const limit of this.limits.values()) {
      limit.allowed.delete(runId);
      this.failedToTell(limit, runId, false);
    }
  }

  /** The run that was to find out ended for a reason of its own, so nobody knows yet. */
  private failedToTell(limit: ProviderLimit, runId: string, didReachAgent: boolean): void {
    if (limit.trying !== runId) return;
    limit.trying = null;
    if (didReachAgent && !limit.isEarly) {
      limit.tries += 1;
      limit.resetsAt = null;
      this.wait(limit, this.pauseOf(limit.tries));
    }
  }

  /** The person wants this run to go now. */
  tryNow(run: LimitedRun): boolean {
    const limits = this.limitsOn(run);
    for (const limit of limits) limit.allowed.add(run.runId);
    const didRest = this.rests.delete(chatKeyOf(run));
    return limits.length > 0 || didRest;
  }

  /** The limits that ended since this was last asked, to forget what is saved of them. */
  takeEnded(): ReadonlyArray<EndedProviderLimit> {
    const ended = this.justEnded;
    this.justEnded = [];
    return ended;
  }

  /** Forgets limits that ended and that no waiting run is left to follow. */
  forgetEnded(waiting: ReadonlyArray<LimitedRun>): void {
    for (const [chat, rest] of Array.from(this.rests)) {
      if (this.isOver(rest)) this.rests.delete(chat);
    }
    for (const [key, limit] of Array.from(this.limits)) {
      const isDone = limit.isOver && limit.trying === null;
      if (
        !isDone ||
        waiting.some((run) => !run.isFromPerson && this.limitsOn(run).includes(limit))
      ) {
        continue;
      }
      this.limits.delete(key);
      this.recent.set(key, { tries: limit.tries, at: this.timing.now() });
    }
  }

  /** How long until a held run may go by itself, or `null` when none waits for the clock. */
  nextLookMillis(waiting: ReadonlyArray<LimitedRun>): number | null {
    const left = waiting.flatMap((run) => {
      const limit = this.holding(run);
      const due =
        limit === null
          ? this.restOf(run)
          : limit.trying !== null
            ? null
            : { at: limit.waitUntil, atElapsed: limit.waitUntilElapsed };
      return due === null
        ? []
        : [Math.min(due.at - this.timing.now(), due.atElapsed - this.timing.elapsed())];
    });
    return left.length === 0 ? null : Math.max(1, Math.min(this.timing.tickMillis, ...left));
  }

  /** What a run saved before a restart waited for. */
  restore(saved: SavedProviderLimit, thread: Pick<LimitedRun, "scopeKey" | "chatId">): void {
    const now = this.timing.now();
    const limitedAt = Date.parse(saved.limitedAt);
    const rested = now - limitedAt;
    if (rested < this.pauseOf(1)) this.rest(thread, this.pauseOf(1) - Math.max(0, rested));
    const key = this.keyOf(saved);
    if (this.limits.has(key)) return;
    const waitUntil = Date.parse(saved.waitUntil);
    const planned = waitUntil - limitedAt;
    // A clock set back since then must not make the wait longer than it was.
    const left = planned > 0 ? Math.min(planned, Math.max(0, waitUntil - now)) : 0;
    const resetsAt = saved.resetsAt === null ? Number.NaN : Date.parse(saved.resetsAt);
    const limit: ProviderLimit = {
      provider: saved.provider,
      account: saved.account,
      upstream: saved.upstream,
      model: saved.model,
      limitedAt: Number.isNaN(limitedAt) ? now : Math.min(limitedAt, now),
      limitedAtElapsed: this.timing.elapsed(),
      waitUntil: now,
      waitUntilElapsed: 0,
      resetsAt: resetsAt > now ? resetsAt : null,
      tries: Math.max(1, saved.tries),
      trying: null,
      isEarly: false,
      allowed: new Set(),
      isOver: false,
      revision: 0,
    };
    this.wait(limit, left);
    this.limits.set(key, limit);
  }
}
