import { describe, expect, it, vi } from "vitest";
import {
  afterNetworkReturn,
  networkReturnDelayMillis,
  networkReturnWindowMillis,
} from "../src/main/live/liveLists.ts";
import { followResume } from "../src/main/live/electronServices.ts";

/** The network's return, where the clock or Electron decides. */

const { listeners } = vi.hoisted(() => ({ listeners: new Map<string, () => void>() }));
vi.mock("electron", () => ({
  app: {},
  BrowserWindow: {},
  powerMonitor: {
    on: (event: string, listener: () => void) => void listeners.set(event, listener),
  },
}));

const now = 1_800_000_000_000;
const hour = 3_600_000;

describe("A clock set back an hour", () => {
  it("holds a return back no longer than the limit's window", () => {
    expect(networkReturnDelayMillis([now, now + 5000], now - hour, 0)).toBe(
      networkReturnWindowMillis,
    );
  });

  it("starts again a try whose age is not known, and counts no opens from the future", () => {
    const connection = { triedAt: now, opens: [now, now, now] };
    expect(afterNetworkReturn({ ...connection, status: "opening" }, now - hour, now - hour)).toBe(
      "restart",
    );
    expect(afterNetworkReturn({ ...connection, status: "waiting" }, now - hour, now - hour)).toBe(
      "restart",
    );
    expect(afterNetworkReturn({ ...connection, status: "open" }, now, now)).toBe("leave");
  });
});

describe("The computer waking", () => {
  it("is what Electron's resume says", () => {
    const woke = vi.fn<() => void>();
    followResume(woke);
    expect([...listeners.keys()]).toEqual(["resume"]);
    listeners.get("resume")?.();
    expect(woke).toHaveBeenCalledOnce();
  });
});
