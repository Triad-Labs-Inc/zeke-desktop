import { assert, describe, it } from "@effect/vitest";
import { afterEach, beforeEach, vi } from "vitest";
import { makeQuitAfterSaving } from "../src/main/quitAfterSaving.ts";

/** Holding a quit until the last writes finish (`quitAfterSaving.ts`), with fake timers. */

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const quitEvent = () => {
  const event = { prevented: false, preventDefault: () => (event.prevented = true) };
  return event;
};

const setup = (save: () => Promise<void>) => {
  const quits: Array<number> = [];
  const onBeforeQuit = makeQuitAfterSaving({
    save,
    quit: () => quits.push(quits.length),
    withinMillis: 3000,
  });
  return { onBeforeQuit, quits };
};

describe("makeQuitAfterSaving", () => {
  it("puts off the first quit until saved, then lets the next one pass", async () => {
    const saving = Promise.withResolvers<void>();
    let saves = 0;
    const { onBeforeQuit, quits } = setup(() => {
      saves += 1;
      return saving.promise;
    });
    const first = quitEvent();
    onBeforeQuit(first);
    assert.isTrue(first.prevented);
    await vi.advanceTimersByTimeAsync(0);
    assert.strictEqual(saves, 1);
    assert.lengthOf(quits, 0);

    // Another quit while saving waits for the same save.
    const again = quitEvent();
    onBeforeQuit(again);
    assert.isTrue(again.prevented);
    assert.strictEqual(saves, 1);

    saving.resolve();
    await vi.advanceTimersByTimeAsync(0);
    assert.lengthOf(quits, 1);
    const asked = quitEvent();
    onBeforeQuit(asked);
    assert.isFalse(asked.prevented);
  });

  it("quits after the time limit when the save never finishes", async () => {
    const { onBeforeQuit, quits } = setup(() => new Promise<void>(() => {}));
    onBeforeQuit(quitEvent());
    await vi.advanceTimersByTimeAsync(2999);
    assert.lengthOf(quits, 0);
    await vi.advanceTimersByTimeAsync(1);
    assert.lengthOf(quits, 1);
  });

  it("quits when the save fails", async () => {
    const { onBeforeQuit, quits } = setup(() => Promise.reject(new Error("disk")));
    onBeforeQuit(quitEvent());
    await vi.advanceTimersByTimeAsync(0);
    assert.lengthOf(quits, 1);
  });

  it("saves again at a later quit, after a quit that was cancelled", async () => {
    let saves = 0;
    const { onBeforeQuit, quits } = setup(async () => {
      saves += 1;
    });
    onBeforeQuit(quitEvent());
    await vi.advanceTimersByTimeAsync(0);
    onBeforeQuit(quitEvent());
    // That quit was cancelled elsewhere; the person quits again later.
    const later = quitEvent();
    onBeforeQuit(later);
    assert.isTrue(later.prevented);
    await vi.advanceTimersByTimeAsync(0);
    assert.strictEqual(saves, 2);
    assert.lengthOf(quits, 2);
  });
});
