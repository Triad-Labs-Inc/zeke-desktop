import type { StudioProvider } from "@zeke/shared";
import { assert, describe, it } from "vitest";
import {
  defaultProviderLimitTiming,
  type LimitedRun,
  StudioProviderLimits,
} from "../src/main/studio/studioProviderLimits.ts";

const minute = 60_000;
const hour = 60 * minute;

const setUp = () => {
  const clock = { now: Date.parse("2026-12-25T10:00:00.000Z"), elapsed: 5_000 };
  const accounts: Partial<Record<StudioProvider, string>> = { "claude-code": "ada" };
  const limits = new StudioProviderLimits((provider) => accounts[provider] ?? null, {
    ...defaultProviderLimitTiming,
    now: () => clock.now,
    elapsed: () => clock.elapsed,
  });
  return {
    clock,
    accounts,
    limits,
    pass: (millis: number) => {
      clock.now += millis;
      clock.elapsed += millis;
    },
    iso: (fromNow: number) => new Date(clock.now + fromNow).toISOString(),
  };
};

const makeRun = (
  runId: string,
  provider: StudioProvider = "claude-code",
  model = "sonnet",
  isFromPerson = false,
): LimitedRun => ({
  runId,
  scopeKey: "scope",
  chatId: `chat-${runId}`,
  isFromPerson,
  target: {
    provider,
    providerInstanceId: `${provider}:default`,
    model,
    options: { permissionMode: "supervised" },
  },
});

const [a, b, c] = [makeRun("a"), makeRun("b"), makeRun("c")];
const typed = makeRun("typed", "claude-code", "sonnet", true);
const noTime = { resetsAt: null };

describe("Usage limits of AI accounts", () => {
  it("holds agents' runs until the time given, and never the person's", () => {
    const { limits, pass, iso } = setUp();
    const until = iso(2 * hour);
    limits.began(a);
    limits.hit(a, { resetsAt: until });
    assert.deepStrictEqual(limits.heldBy(b), { provider: "claude-code", until });
    assert.isNull(limits.heldBy(typed));
    pass(2 * hour);
    assert.isNotNull(limits.heldBy(b), "the provider's own clock may be a little behind");
    pass(10_000);
    assert.isNull(limits.heldBy(b));
  });

  it("lets one go, then the next once its agent answered, and forgets the limit last", () => {
    const { limits, pass } = setUp();
    limits.hit(a, noTime);
    pass(minute);
    limits.began(a);
    assert.isNotNull(limits.heldBy(b));
    limits.answered("a");
    assert.isNull(limits.heldBy(b));
    limits.began(b);
    assert.isNotNull(limits.heldBy(c), "nobody has seen b work");
    limits.ended(b, { isCompleted: true, didReachAgent: true });
    limits.forgetEnded([c]);
    limits.began(c);
    assert.isNotNull(limits.heldBy(a));
    limits.answered("c");
    limits.forgetEnded([]);
    assert.isNull(limits.heldBy(a));
    limits.began(a);
    assert.isNull(limits.heldBy(b), "it is over for all");
  });

  it("holds all when one that had answered hits it again, whatever a later one says of before", () => {
    const { limits, pass, iso } = setUp();
    limits.hit(a, noTime);
    pass(minute);
    limits.began(a);
    limits.answered("a");
    limits.began(b);
    const until = iso(2 * hour);
    limits.hit(a, { resetsAt: until });
    // What it says now it asked for before the limit was back.
    assert.isFalse(limits.isTrying("b"));
    limits.answered("b");
    limits.ended(b, { isCompleted: true, didReachAgent: true });
    assert.deepStrictEqual(limits.heldBy(c), { provider: "claude-code", until });
    pass(2 * hour + minute);
    limits.began(c);
    assert.isTrue(limits.isTrying("c"));
  });

  it("waits longer each time without a time given, up to an hour", () => {
    const { limits, pass } = setUp();
    limits.hit(a, noTime);
    const waits: Array<number> = [];
    for (let round = 0; round < 9; round += 1) {
      let waited = 0;
      while (limits.heldBy(b) !== null) {
        pass(minute);
        waited += 1;
      }
      waits.push(waited);
      limits.began(a);
      limits.hit(a, noTime);
    }
    assert.deepStrictEqual(waits, [1, 2, 5, 10, 20, 40, 60, 60, 60]);
  });

  it("goes on counting when the limit returns right after it seemed over", () => {
    const { limits, pass } = setUp();
    limits.hit(a, noTime);
    pass(minute);
    limits.began(a);
    limits.answered("a");
    limits.forgetEnded([]);
    pass(minute);
    limits.hit(a, noTime);
    pass(minute);
    assert.isNotNull(limits.heldBy(b));
    pass(minute);
    assert.isNull(limits.heldBy(b));
  });

  it("does not trust a time that is past, far off, or was wrong before", () => {
    for (const resetsAt of [-hour, 400 * 24 * hour]) {
      const { limits, pass, iso } = setUp();
      limits.hit(a, { resetsAt: iso(resetsAt) });
      assert.deepStrictEqual(limits.heldBy(b), { provider: "claude-code", until: null });
      pass(minute);
      assert.isNull(limits.heldBy(b));
    }
    const { limits, pass, iso } = setUp();
    let tries = 0;
    for (let minutes = 0; minutes < 60; minutes += 1) {
      if (limits.heldBy(a) === null) {
        tries += 1;
        limits.began(a);
        limits.hit(a, { resetsAt: iso(1_000) });
      }
      pass(minute);
    }
    assert.isAtMost(tries, 7);
  });

  it("is not held up by a clock set back, and tries once after one set forward", () => {
    const back = setUp();
    back.limits.hit(a, { resetsAt: back.iso(hour) });
    back.clock.now -= 5 * hour;
    back.pass(hour + 10_000);
    assert.isNull(back.limits.heldBy(b));

    const forward = setUp();
    forward.limits.hit(a, { resetsAt: forward.iso(hour) });
    forward.clock.now += 5 * hour;
    assert.isNull(forward.limits.heldBy(b));
    forward.limits.began(b);
    assert.isNotNull(forward.limits.heldBy(c));
  });

  it("sees time that passed asleep, when only the clock moved", () => {
    const { clock, limits, iso } = setUp();
    limits.hit(a, { resetsAt: iso(hour) });
    assert.strictEqual(limits.nextLookMillis([b]), defaultProviderLimitTiming.tickMillis);
    clock.now += 8 * hour;
    assert.isNull(limits.heldBy(b));
    assert.isNull(limits.nextLookMillis([b]));
  });

  it("ends when a message of the person's got through, if it began after the limit", () => {
    const { limits, iso } = setUp();
    limits.hit(a, { resetsAt: iso(hour) });
    limits.began(typed);
    limits.ended(typed, { isCompleted: false, didReachAgent: true });
    assert.isNotNull(limits.heldBy(b));
    limits.began(typed);
    limits.ended(typed, { isCompleted: true, didReachAgent: true });
    assert.isNull(limits.heldBy(b));
    limits.began(b);
    assert.isNotNull(limits.heldBy(c), "still one at a time");
  });

  it("does not take a run from before the limit as a sign that it is over", () => {
    const { limits, iso, pass } = setUp();
    limits.began(typed);
    pass(1_000);
    limits.hit(a, { resetsAt: iso(hour) });
    limits.ended(typed, { isCompleted: true, didReachAgent: true });
    assert.isNotNull(limits.heldBy(b));
  });

  it("tries the next one when the first could not start, and pauses when it failed at work", () => {
    const { limits, pass } = setUp();
    limits.hit(a, noTime);
    pass(minute);
    limits.began(a);
    limits.released("a");
    assert.isNull(limits.heldBy(b));
    limits.began(b);
    limits.ended(b, { isCompleted: false, didReachAgent: true });
    pass(minute);
    assert.isNotNull(limits.heldBy(c), "longer than before");
    pass(minute);
    assert.isNull(limits.heldBy(c));
  });

  it("lets a run go at the person's word, and holds it again when the limit is still there", () => {
    const { limits, iso } = setUp();
    const until = iso(hour);
    limits.hit(a, { resetsAt: until });
    assert.isTrue(limits.tryNow(b));
    assert.isNull(limits.heldBy(b));
    assert.isNotNull(limits.heldBy(c));
    limits.began(b);
    limits.hit(b, { resetsAt: until });
    assert.deepStrictEqual(limits.heldBy(b), { provider: "claude-code", until });
    assert.isFalse(limits.tryNow(makeRun("x", "codex")));
  });

  it("keeps accounts, agents and the providers behind them apart", () => {
    const { accounts, limits, iso } = setUp();
    const openAi = makeRun("oc-openai", "opencode", "openai/gpt-5.5");
    const anthropic = makeRun("oc-anthropic", "opencode", "anthropic/claude-sonnet");
    limits.hit(a, { resetsAt: iso(hour) });
    limits.hit(openAi, { resetsAt: iso(2 * hour) });
    assert.isNotNull(limits.heldBy(openAi));
    assert.isNull(limits.heldBy(anthropic));
    assert.isNull(limits.heldBy(makeRun("pi", "pi", "openai/gpt-5.5")));
    assert.isNull(limits.heldBy(makeRun("codex", "codex")));

    // Signed in as somebody else, and back.
    accounts["claude-code"] = "grace";
    assert.isNull(limits.heldBy(b));
    limits.hit(b, { resetsAt: iso(3 * hour) });
    assert.strictEqual(limits.heldBy(c)?.until, iso(3 * hour));
    accounts["claude-code"] = "ada";
    assert.strictEqual(limits.heldBy(c)?.until, iso(hour));

    // Nobody can tell which provider it was, so the whole agent waits.
    limits.hit(makeRun("pi", "pi", "default"), { resetsAt: null });
    assert.isNotNull(limits.heldBy(makeRun("pi-2", "pi", "google/gemini-3")));
  });

  it("holds only the models a limit is about, and always the run that hit it", () => {
    const opus = makeRun("opus", "claude-code", "claude-opus-5-6");
    const opusToo = makeRun("opus-too", "claude-code", "opus");
    const sonnet = makeRun("sonnet", "claude-code", "claude-sonnet-5-6");
    const usual = makeRun("usual", "claude-code", "default");
    const { limits, iso } = setUp();
    const resetsAt = iso(hour);
    limits.hit(opus, { resetsAt, model: "opus" });
    assert.isNotNull(limits.heldBy(opusToo));
    assert.isNull(limits.heldBy(sonnet));
    // Nothing says that `default` is Opus, but it hit the limit all the same.
    limits.hit(usual, { resetsAt, model: "opus" });
    assert.strictEqual(limits.heldBy(usual)?.until, resetsAt);
    assert.isNull(limits.heldBy(sonnet));
    limits.hit(sonnet, { resetsAt });
    assert.isNotNull(limits.heldBy(makeRun("haiku", "claude-code", "claude-haiku-5-5")));

    const spark = setUp();
    spark.limits.hit(makeRun("spark", "codex", "gpt-5.5-spark"), {
      resetsAt: spark.iso(hour),
      model: "gpt-5.5-spark",
    });
    assert.isNull(spark.limits.heldBy(makeRun("big", "codex", "gpt-5.5")));
  });

  it("tells once which limit ended, of the account that was answered alone", () => {
    const { limits, accounts, pass, iso } = setUp();
    limits.began(a);
    limits.hit(a, { resetsAt: iso(hour) });
    accounts["claude-code"] = "grace";
    limits.began(typed);
    limits.ended(typed, { isCompleted: true, didReachAgent: true });
    assert.deepStrictEqual(limits.takeEnded(), []);
    accounts["claude-code"] = "ada";
    pass(minute);
    limits.began(typed);
    limits.ended(typed, { isCompleted: true, didReachAgent: true });
    const about = { provider: "claude-code", account: "ada", upstream: null, model: null } as const;
    assert.deepStrictEqual(limits.takeEnded(), [{ ...about, at: iso(0) }]);
    assert.deepStrictEqual(limits.takeEnded(), []);
  });

  it("blames the account that was signed in when the run began", () => {
    const { accounts, limits, iso } = setUp();
    limits.began(a);
    accounts["claude-code"] = "grace";
    limits.hit(a, { resetsAt: iso(hour) });
    limits.released("a");
    assert.isNull(limits.heldBy(b));
    accounts["claude-code"] = "ada";
    assert.isNotNull(limits.heldBy(b));
  });

  it("lets a thread that was cut off rest, whatever becomes of the limit", () => {
    const { accounts, limits, pass, iso } = setUp();
    limits.began(a);
    limits.hit(a, { resetsAt: iso(hour) });
    limits.released("a");
    // Somebody else is signed in now, so no limit is known for the next run.
    accounts["claude-code"] = "grace";
    const next = { ...makeRun("a-next"), chatId: a.chatId };
    assert.deepStrictEqual(limits.heldBy(next), { provider: "claude-code", until: null });
    assert.isNotNull(limits.savedFor(next));
    assert.isNotNull(limits.nextLookMillis([next]));
    assert.isNull(limits.heldBy(b));
    pass(minute);
    assert.isNull(limits.heldBy(next));
  });

  it("lets a run that could not find out try again a few times, with growing pauses", () => {
    const { limits, pass } = setUp();
    limits.hit(a, noTime);
    let waited = 0;
    for (const isLast of [false, false, false, false, true]) {
      while (limits.heldBy(a) !== null) {
        pass(minute);
        waited += 1;
      }
      limits.began(a);
      assert.strictEqual(limits.mayTestAgain("a"), !isLast);
      if (!isLast) limits.testFailed(a);
    }
    assert.strictEqual(waited, 1 + 2 + 5 + 10 + 20);
  });

  it("does not hold the others longer because the person tried before the end", () => {
    for (const said of [noTime, null]) {
      const { limits, pass, iso } = setUp();
      const until = iso(hour);
      limits.hit(a, { resetsAt: until });
      for (let tried = 0; tried < 3; tried += 1) {
        pass(minute);
        limits.tryNow(b);
        limits.began(b);
        if (said === null) limits.testFailed(b);
        else limits.hit(b, tried === 0 ? { resetsAt: until } : said);
        limits.released("b");
        assert.strictEqual(limits.heldBy(c)?.until, until);
      }
      pass(57 * minute + 10_000);
      assert.isNull(limits.heldBy(c));
    }
  });

  it("counts a thread's failed tries anew once it failed for good", () => {
    const { limits, pass } = setUp();
    limits.hit(a, noTime);
    for (let tries = 0; tries < 4; tries += 1) {
      pass(hour);
      limits.began(a);
      limits.testFailed(a);
      limits.released("a");
    }
    pass(hour);
    limits.began(a);
    assert.isFalse(limits.mayTestAgain("a"));
    limits.ended(a, { isCompleted: false, didReachAgent: true });
    limits.released("a");
    pass(hour);
    limits.began(a);
    assert.isTrue(limits.mayTestAgain("a"));
  });

  it("lets a thread rest after it could not find out, whatever limit is known", () => {
    const { accounts, limits, pass } = setUp();
    limits.hit(a, noTime);
    pass(minute);
    limits.began(a);
    limits.testFailed(a);
    limits.released("a");
    accounts["claude-code"] = "grace";
    const next = { ...makeRun("a-next"), chatId: a.chatId };
    assert.isNotNull(limits.heldBy(next));
    assert.isNull(limits.heldBy(b));
    pass(minute);
    assert.isNull(limits.heldBy(next));
  });

  it("takes up a saved limit where it was, whatever the clock did meanwhile", () => {
    const first = setUp();
    first.limits.hit(a, { resetsAt: first.iso(2 * hour) });
    const saved = first.limits.savedFor(b)?.limit;
    assert.isDefined(saved);
    if (saved === undefined) return;

    const later = setUp();
    later.pass(hour);
    later.limits.restore(saved, b);
    assert.strictEqual(later.limits.heldBy(b)?.until, saved.resetsAt);
    later.pass(hour + 10_000);
    assert.isNull(later.limits.heldBy(b));
    later.limits.began(b);
    assert.isNotNull(later.limits.heldBy(c), "one at a time after a restart too");

    const setBack = setUp();
    setBack.clock.now -= 30 * 24 * hour;
    setBack.limits.restore(saved, b);
    setBack.pass(2 * hour + 10_000);
    assert.isNull(setBack.limits.heldBy(b));

    const broken = setUp();
    broken.limits.restore({ ...saved, limitedAt: "?", waitUntil: "?", resetsAt: "?" }, b);
    assert.isNull(broken.limits.heldBy(b));
  });
});
