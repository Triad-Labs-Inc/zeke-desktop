import { slackDownloadStartLimit, slackDownloadWindowSeconds } from "@zeke/shared";
import { describe, expect, it } from "vitest";
import {
  admitSlackDownloadOf,
  noSlackDownloads,
  releaseSlackDownloadOf,
  slackDownloadLeaseMinutes,
} from "../src/live/slackDownloadLimits.ts";

const lease = (userId: string, fileKey: string, leaseId: string) => ({ userId, fileKey, leaseId });

describe("a room's Slack download limits", () => {
  it("admits one download of a file at a time per person, until it is released", () => {
    const limits = noSlackDownloads();
    expect(admitSlackDownloadOf(limits, lease("ada", "f1", "a"), 0)).toBe(true);
    expect(admitSlackDownloadOf(limits, lease("ada", "f1", "b"), 1)).toBe(false);
    // Another file, or another person, is apart.
    expect(admitSlackDownloadOf(limits, lease("ada", "f2", "c"), 2)).toBe(true);
    expect(admitSlackDownloadOf(limits, lease("linus", "f1", "d"), 3)).toBe(true);
    // A refused start's lease releases nothing; the held one does.
    releaseSlackDownloadOf(limits, lease("ada", "f1", "b"));
    expect(admitSlackDownloadOf(limits, lease("ada", "f1", "e"), 4)).toBe(false);
    releaseSlackDownloadOf(limits, lease("ada", "f1", "a"));
    expect(admitSlackDownloadOf(limits, lease("ada", "f1", "f"), 5)).toBe(true);
  });

  it("ends a lease nobody released by itself", () => {
    const limits = noSlackDownloads();
    expect(admitSlackDownloadOf(limits, lease("ada", "f1", "a"), 0)).toBe(true);
    const later = slackDownloadLeaseMinutes * 60 * 1000;
    expect(admitSlackDownloadOf(limits, lease("ada", "f1", "b"), later - 1)).toBe(false);
    expect(admitSlackDownloadOf(limits, lease("ada", "f1", "c"), later)).toBe(true);
    // The old lease's late release leaves the new one held.
    releaseSlackDownloadOf(limits, lease("ada", "f1", "a"));
    expect(limits.onTheirWay.size).toBe(1);
  });

  it("counts every start, refused ones too, within a window per person", () => {
    const limits = noSlackDownloads();
    for (let start = 0; start < slackDownloadStartLimit; start += 1) {
      expect(admitSlackDownloadOf(limits, lease("ada", `f${start}`, `${start}`), start)).toBe(true);
    }
    expect(admitSlackDownloadOf(limits, lease("ada", "other", "x"), 100)).toBe(false);
    expect(admitSlackDownloadOf(limits, lease("linus", "f0", "y"), 100)).toBe(true);
    // A new window starts afresh, and the ended one is forgotten.
    const next = slackDownloadWindowSeconds * 1000;
    expect(admitSlackDownloadOf(limits, lease("ada", "other", "z"), next)).toBe(true);
    expect(limits.windows.get("ada")?.taken).toBe(1);
  });
});
