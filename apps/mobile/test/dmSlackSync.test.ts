import { describe, expect, it } from "vitest";
import { dmSlackSyncCaption } from "../src/lib/slackModel.ts";

describe("dmSlackSyncCaption", () => {
  it("returns null for unsynced or two-way synced DMs", () => {
    expect(dmSlackSyncCaption({ synced: false, outbound: false, stopped: false })).toBeNull();
    expect(dmSlackSyncCaption({ synced: false, outbound: true, stopped: true })).toBeNull();
    expect(dmSlackSyncCaption({ synced: true, outbound: true, stopped: false })).toBeNull();
  });

  it("warns whenever a synced DM is inbound-only, even for non-syncing participants", () => {
    expect(dmSlackSyncCaption({ synced: true, outbound: false, stopped: false })).toBe(
      "Replies stay in Zeke — Slack messages still arrive here.",
    );
  });

  it("explains when the viewer stopped syncing a DM another participant still syncs", () => {
    expect(dmSlackSyncCaption({ synced: true, outbound: false, stopped: true })).toBe(
      "You stopped Slack sync for this DM. Replies stay in Zeke.",
    );
  });
});
