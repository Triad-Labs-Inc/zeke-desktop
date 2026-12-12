import { Effect, Random } from "effect";
import { describe, expect, it } from "vitest";
import {
  pauseBeforeReconnect,
  reconnectBaseMillis,
  reconnectDelayMillis,
  reconnectMaxMillis,
} from "../src/reconnectTimings.ts";

/** `count` numbers between 0 and 1 from a seeded generator: the same every run. */
const seededRandoms = (seed: string, count: number) =>
  Effect.runSync(
    Effect.forEach(Array.from({ length: count }), () => Random.next).pipe(Random.withSeed(seed)),
  );

describe("reconnectTimings", () => {
  it("waits one second doubling up to thirty, give or take half", () => {
    const randoms = seededRandoms("backoff", 200);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const base = Math.min(reconnectMaxMillis, reconnectBaseMillis * 2 ** attempt);
      for (const random of randoms) {
        const delay = reconnectDelayMillis(attempt, random);
        expect(delay).toBeGreaterThanOrEqual(base * 0.5);
        expect(delay).toBeLessThanOrEqual(base * 1.5);
      }
    }
    expect(reconnectDelayMillis(0, 0.5)).toBe(1000);
    expect(reconnectDelayMillis(1, 0.5)).toBe(2000);
    expect(reconnectDelayMillis(3, 0.5)).toBe(8000);
    expect(reconnectDelayMillis(50, 0.5)).toBe(30_000);
    expect(reconnectDelayMillis(0, 0)).toBe(500);
    expect(reconnectDelayMillis(50, 0)).toBe(15_000);
    expect(reconnectDelayMillis(50, 1)).toBe(45_000);
  });

  it("spreads the pauses of apps that dropped together", () => {
    const delays = seededRandoms("spread", 50).map((random) => reconnectDelayMillis(4, random));
    expect(new Set(delays).size).toBeGreaterThan(40);
  });

  it("reconnects at once after the room's deadline only the first time in a row", () => {
    expect(pauseBeforeReconnect(true, 0, 0.9)).toBe(0);
    expect(pauseBeforeReconnect(true, 1, 0.5)).toBe(2000);
    expect(pauseBeforeReconnect(true, 2, 0.5)).toBe(reconnectDelayMillis(2, 0.5));
    expect(pauseBeforeReconnect(false, 0, 0.5)).toBe(1000);
  });
});
