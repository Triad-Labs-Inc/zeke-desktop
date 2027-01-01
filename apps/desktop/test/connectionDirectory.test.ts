import { describe, expect, it } from "vitest";
import { connectionDirectory, listedApps } from "../src/connectionDirectory.ts";

describe("The apps Zeke lists", () => {
  it("lists every app but those Zeke can't sign in to", () => {
    const left = connectionDirectory.filter((app) => !listedApps.includes(app));
    expect(left.map(({ appId }) => appId).toSorted()).toEqual([
      "asana",
      "figma",
      "hubspot",
      "vercel",
    ]);
  });

  it("names each app once", () => {
    const ids = connectionDirectory.map((app) => app.appId);
    expect(new Set(ids).size).toBe(ids.length);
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

  it("has things to ask for each listed app", () => {
    for (const { tryAsking } of listedApps) {
      expect(tryAsking.length).toBeGreaterThan(0);
    }
  });
});
