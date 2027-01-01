import { describe, expect, it } from "vitest";
import { connectionDirectory, readyApps } from "../src/connectionDirectory.ts";
import type { DirectoryApp } from "../src/connectionDirectory/directoryApp.ts";
import { offeredApps, uncheckedAppsSetting } from "../src/main/connections/offeredApps.ts";

const isAwaiting = ({ state }: DirectoryApp) => state.kind === "awaiting_check";

describe("The apps Zeke lists", () => {
  it("lists an untried app only in a development run that asks for it", () => {
    const asking = { [uncheckedAppsSetting]: "1" };
    expect(offeredApps("installed", asking)).toEqual(readyApps);
    expect(offeredApps("development", {})).toEqual(readyApps);
    expect(readyApps.some(isAwaiting)).toBe(false);
    const offered = offeredApps("development", asking);
    expect(offered.filter(isAwaiting)).toEqual(connectionDirectory.filter(isAwaiting));
    expect(offered.some(({ state }) => state.kind === "unsupported")).toBe(false);
  });

  it("names each app and each of its tools once", () => {
    const ids = connectionDirectory.map((app) => app.appId);
    expect(new Set(ids).size).toBe(ids.length);
    for (const { appId, tools } of connectionDirectory) {
      const names = tools.map((tool) => tool.name);
      expect([appId, new Set(names).size]).toEqual([appId, names.length]);
    }
  });

  it("reaches each over https, and says where its maker writes about it", () => {
    for (const { url, readOnlyUrl, source } of connectionDirectory) {
      for (const address of [url, readOnlyUrl ?? url, ...source.urls]) {
        expect(new URL(address).protocol).toBe("https:");
      }
      expect(source.urls.length).toBeGreaterThan(0);
      expect(source.readOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  // Without sorted tools everything in a connected app would be blocked, and its page empty.
  it("has sorted tools and things to ask for each ready app", () => {
    for (const { tools, tryAsking } of readyApps) {
      expect(tools.some((tool) => tool.group === "read")).toBe(true);
      expect(tryAsking.length).toBeGreaterThan(0);
    }
  });

  it("puts every tool whose name says it deletes under Delete", () => {
    const misplaced = connectionDirectory.flatMap(({ tools }) =>
      tools.filter(
        ({ name, group }) =>
          /delete|destr|merge[-_]|^execute(?!Read)/.test(name) && group !== "delete",
      ),
    );
    expect(misplaced).toEqual([]);
  });

  it("leaves out what moves money, so it is blocked until the person looks at it", () => {
    const stripe = connectionDirectory.find(({ appId }) => appId === "stripe");
    expect(stripe?.tools.map(({ name }) => name)).not.toContain("stripe_api_write");
    expect(stripe?.topics.delete).toBeUndefined();
  });

  // They run a statement or a tool they are given, and no maker says that they refuse a change.
  it("lets no tool that could do anything pass as reading", () => {
    const reading = connectionDirectory.flatMap(({ appId, tools }) =>
      tools.flatMap(({ name, group }) => (group === "read" ? [`${appId} ${name}`] : [])),
    );
    for (const tool of [
      "neon explain_sql_statement",
      "atlassian executeRead",
      "stripe stripe_analytics",
    ]) {
      expect(reading).not.toContain(tool);
    }
  });
});
