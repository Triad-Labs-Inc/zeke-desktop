import { describe, expect, it } from "vitest";
import { Schema } from "effect";
import {
  effectiveRetention,
  isRetentionChoice,
  retentionChoices,
  retentionCutoff,
  retentionWords,
} from "../src/messageRetention.ts";
import { Channel, MessageRetentionEstimate, Workspace } from "../src/index.ts";

describe("how long messages are kept", () => {
  it("lists the choices in the picker's order, each with its words", () => {
    expect(retentionChoices.map((choice) => retentionWords[choice])).toEqual([
      "Forever",
      "2 years",
      "1 year",
      "6 months",
      "90 days",
      "30 days",
      "7 days",
    ]);
  });

  it("knows its choices and nothing else", () => {
    expect(retentionChoices.every(isRetentionChoice)).toBe(true);
    expect(isRetentionChoice("1d")).toBe(false);
    expect(isRetentionChoice(null)).toBe(false);
  });

  it("takes a channel's own choice over its workspace's, forever included", () => {
    expect(effectiveRetention(null, "30d")).toBe("30d");
    expect(effectiveRetention("forever", "30d")).toBe("forever");
    expect(effectiveRetention("7d", "forever")).toBe("7d");
  });

  it("steps back by days, or by calendar months, from now", () => {
    const now = new Date("2026-12-04T10:00:00.000Z");
    expect(retentionCutoff("forever", now)).toBeNull();
    expect(retentionCutoff("7d", now)?.toISOString()).toBe("2026-11-27T10:00:00.000Z");
    expect(retentionCutoff("90d", now)?.toISOString()).toBe("2026-09-05T10:00:00.000Z");
    expect(retentionCutoff("6m", now)?.toISOString()).toBe("2026-06-04T10:00:00.000Z");
    expect(retentionCutoff("1y", now)?.toISOString()).toBe("2025-12-04T10:00:00.000Z");
    expect(retentionCutoff("2y", now)?.toISOString()).toBe("2024-12-04T10:00:00.000Z");
  });
});

describe("the wire", () => {
  it("reads a workspace and a channel from a server before retention", () => {
    const workspace = Schema.decodeUnknownSync(Workspace)({
      _tag: "Workspace",
      id: "0b6f8a8e-6f53-4d3e-9a39-0b1f0f3f8d10",
      name: "Team",
      role: "member",
    });
    expect(workspace.messageRetention).toBeUndefined();
    const channel = Schema.decodeUnknownSync(Channel)({
      _tag: "Channel",
      id: "0b6f8a8e-6f53-4d3e-9a39-0b1f0f3f8d11",
      name: "general",
      visibility: "public",
      isGeneral: true,
      isInChannel: true,
      isCreator: false,
      memberCount: 1,
    });
    expect(channel.messageRetention).toBeUndefined();
  });

  it("reads a channel's own choice and what it keeps", () => {
    const channel = Schema.decodeUnknownSync(Channel)({
      _tag: "Channel",
      id: "0b6f8a8e-6f53-4d3e-9a39-0b1f0f3f8d11",
      name: "general",
      visibility: "public",
      isGeneral: true,
      isInChannel: true,
      isCreator: false,
      memberCount: 1,
      messageRetention: { own: null, keep: "30d" },
    });
    expect(channel.messageRetention).toEqual({ own: null, keep: "30d" });
  });

  it("refuses an estimate with a negative count", () => {
    expect(() =>
      Schema.decodeUnknownSync(MessageRetentionEstimate)({
        _tag: "MessageRetentionEstimate",
        messages: -1,
        files: 0,
        bytes: 0,
        capped: false,
      }),
    ).toThrow(/greater than or equal to 0/);
  });
});
