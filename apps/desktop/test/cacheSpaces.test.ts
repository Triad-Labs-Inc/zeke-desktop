import { DateTime } from "effect";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { migrations } from "../src/main/cache/cacheMigrations.ts";
import { makeSpaceRows } from "../src/main/cache/cacheSpaces.ts";

/** The cache's Space rows (`cacheSpaces.ts`, layout 28), on an in-memory file. */

const openRows = () => {
  const database = new DatabaseSync(":memory:");
  for (const step of migrations) step(database);
  return { database, rows: makeSpaceRows(database) };
};

describe("the cache's Space rows", () => {
  const savedAt = DateTime.makeUnsafe("2026-12-11T10:00:00.000Z");
  const summary = (id: string, name: string) => ({
    _tag: "SpaceSummary" as const,
    id,
    name,
    description: null,
    createdBy: "u-ada",
    role: "edit" as const,
    canDelete: true,
    memberCount: 1,
    createdAt: savedAt,
    updatedAt: savedAt,
  });
  const details = (id: string, name: string) => ({
    ...summary(id, name),
    _tag: "SpaceDetails" as const,
    members: [],
  });

  it("keeps a saved list apart from none, in order, and drops the homes of Spaces gone", () => {
    const { database, rows } = openRows();
    expect(rows.spaceList("w")).toBeUndefined();
    rows.saveSpaceList("w", { spaces: [] });
    expect(rows.spaceList("w")).toEqual({ spaces: [] });
    rows.saveSpaceList("w", { spaces: [summary("s-b", "B"), summary("s-a", "A")] });
    expect(rows.spaceList("w")?.spaces.map((space) => space.id)).toEqual(["s-b", "s-a"]);

    rows.saveSpaceHome("w", "s-b", details("s-b", "B"));
    rows.saveSpaceHome("w", "s-a", details("s-a", "A"));
    rows.saveSpaceHome("other", "s-b", details("s-b", "B"));
    expect(rows.spaceHome("w", "s-b")?.name).toBe("B");
    expect(rows.saveSpaceList("w", { spaces: [summary("s-a", "A")] })).toBe(true);
    expect(rows.spaceHome("w", "s-b")).toBeUndefined();
    expect(rows.spaceHome("w", "s-a")?.name).toBe("A");
    // Another workspace's homes are its own.
    expect(rows.spaceHome("other", "s-b")?.name).toBe("B");
    expect(rows.saveSpaceList("w", { spaces: [summary("s-a", "A")] })).toBe(false);

    expect(rows.forgetSpaceHome("w", "s-a")).toBe(true);
    expect(rows.forgetSpaceHome("w", "s-a")).toBe(false);

    rows.deleteWorkspaceSpaces("w");
    expect(rows.spaceList("w")).toBeUndefined();
    database.close();
  });
});
