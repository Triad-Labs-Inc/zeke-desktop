import { assert, describe, it } from "@effect/vitest";
import type { AccountWorkspaces, WorkspaceChannelsView } from "@zeke/shared";
import {
  keepOfCachedChannel,
  retentionGraceDays,
  retentionPositionBelow,
} from "../src/main/cache/retentionRuns.ts";
import {
  dueRetentionChecks,
  retentionCandidates,
  retentionCheckSpacingMillis,
} from "../src/main/messages/retentionChecks.ts";

/**
 * The pure rules of keeping the cache within "Keep messages": where a
 * cached run stops being kept (`retentionRuns.ts`), and when a workspace is
 * checked (`retentionChecks.ts`).
 */

const day = 24 * 60 * 60 * 1000;
const now = Date.UTC(2026, 11, 4, 12);

describe("the position below which a run holds no message with text", () => {
  it("is twice the microseconds of the cutoff less the grace, and none for forever", () => {
    assert.isUndefined(retentionPositionBelow("forever", now));
    assert.strictEqual(
      retentionPositionBelow("7d", now),
      2 * (now - (7 + retentionGraceDays) * day) * 1000,
    );
    assert.strictEqual(
      retentionPositionBelow("90d", now),
      2 * (now - (90 + retentionGraceDays) * day) * 1000,
    );
  });

  it("keeps a longer choice's further back", () => {
    const year = retentionPositionBelow("1y", now) ?? 0;
    const month = retentionPositionBelow("30d", now) ?? 0;
    assert.isBelow(year, month);
  });
});

describe("what a cached channel keeps", () => {
  it("is its own choice, else its workspace's, else forever", () => {
    assert.strictEqual(keepOfCachedChannel("30d", "1y"), "30d");
    assert.strictEqual(keepOfCachedChannel("forever", "7d"), "forever");
    assert.strictEqual(keepOfCachedChannel(null, "1y"), "1y");
    assert.strictEqual(keepOfCachedChannel(undefined, "1y"), "1y");
    assert.strictEqual(keepOfCachedChannel(null, undefined), "forever");
    assert.strictEqual(keepOfCachedChannel(undefined, undefined), "forever");
  });
});

const workspace = (id: string, messageRetention?: "forever" | "90d") => ({
  id,
  name: id,
  role: "owner" as const,
  ...(messageRetention === undefined ? {} : { messageRetention }),
});

const accounts = (keep?: "forever" | "90d"): ReadonlyArray<AccountWorkspaces> => [
  {
    accountId: "ada",
    status: "loaded",
    workspaces: [workspace("engine", keep), workspace("loom")],
  },
];

const channelsOf = (keep: "30d" | "7d"): WorkspaceChannelsView => ({
  accountId: "ada",
  workspaceId: "engine",
  status: "loaded",
  channels: [
    {
      id: "general",
      name: "general",
      visibility: "public",
      isGeneral: true,
      isInChannel: true,
      isCreator: false,
      memberCount: 1,
      conversation: null,
      messageRetention: { own: keep, keep },
    },
  ],
  selectedChannelId: "general",
  viewedChannel: null,
  people: null,
  browse: null,
  candidates: null,
});

describe("when a workspace is checked", () => {
  it("is when first seen, when what it keeps changes, and once the spacing passed", () => {
    const first = dueRetentionChecks(new Map(), retentionCandidates(accounts(), null), now);
    assert.deepStrictEqual(
      first.due.map((due) => due.workspaceId),
      ["engine", "loom"],
    );
    // Nothing changed: nothing is due.
    const again = dueRetentionChecks(first.checks, retentionCandidates(accounts(), null), now + 1);
    assert.deepStrictEqual(again.due, []);
    // The workspace's own choice changed.
    const changed = dueRetentionChecks(
      again.checks,
      retentionCandidates(accounts("90d"), null),
      now + 2,
    );
    assert.deepStrictEqual(
      changed.due.map((due) => due.workspaceId),
      ["engine"],
    );
    // A channel on screen says what it keeps; then another choice.
    const shown = dueRetentionChecks(
      changed.checks,
      retentionCandidates(accounts("90d"), channelsOf("30d")),
      now + 3,
    );
    assert.deepStrictEqual(
      shown.due.map((due) => due.workspaceId),
      ["engine"],
    );
    const shorter = dueRetentionChecks(
      shown.checks,
      retentionCandidates(accounts("90d"), channelsOf("7d")),
      now + 4,
    );
    assert.deepStrictEqual(
      shorter.due.map((due) => due.workspaceId),
      ["engine"],
    );
    // The same channels again: not a change.
    const same = dueRetentionChecks(
      shorter.checks,
      retentionCandidates(accounts("90d"), channelsOf("7d")),
      now + 4,
    );
    assert.deepStrictEqual(same.due, []);
    // Its channels off screen: not a change.
    const offScreen = dueRetentionChecks(
      shorter.checks,
      retentionCandidates(accounts("90d"), null),
      now + 5,
    );
    assert.deepStrictEqual(offScreen.due, []);
    // Messages age by themselves: every workspace again after the spacing.
    const later = dueRetentionChecks(
      offScreen.checks,
      retentionCandidates(accounts("90d"), null),
      now + 5 + retentionCheckSpacingMillis,
    );
    assert.deepStrictEqual(
      later.due.map((due) => due.workspaceId),
      ["engine", "loom"],
    );
  });
});

describe("what a workspace keeps, as the views say", () => {
  it("is its own choice, and what its channels keep only while they are on screen", () => {
    const [engine, loom] = retentionCandidates(accounts("90d"), channelsOf("30d"));
    assert.deepStrictEqual(engine?.snapshot, {
      own: "90d",
      shown: [{ channelId: "general", keep: "30d" }],
    });
    assert.deepStrictEqual(loom?.snapshot, { own: "forever", shown: null });
  });

  it("works out what a channel that follows it keeps from its choice now", () => {
    const list = channelsOf("30d");
    // The channel list said 30 days; the workspace keeps 90 days now.
    const following: WorkspaceChannelsView = {
      ...list,
      channels: list.channels.map((channel) => ({
        ...channel,
        messageRetention: { own: null, keep: "30d" },
      })),
    };
    const [engine] = retentionCandidates(accounts("90d"), following);
    assert.deepStrictEqual(engine?.snapshot, {
      own: "90d",
      shown: [{ channelId: "general", keep: "90d" }],
    });
  });
});
