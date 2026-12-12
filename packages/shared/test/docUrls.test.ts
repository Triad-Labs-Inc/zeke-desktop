import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as Docs from "../src/Docs.ts";
import {
  docLiveCheckPath,
  docLiveSocketPath,
  docLiveSocketUrl,
  docPath,
  workspaceDocsPath,
} from "../src/docUrls.ts";
import { workspacePath } from "../src/Workspaces.ts";

describe("docUrls", () => {
  it("sit under the workspace's path, each id in its own segment", () => {
    for (const id of ["w", "w 1", "a/b", "100%", "%2F/%"]) {
      expect(workspaceDocsPath(id)).toBe(`${workspacePath(id)}/docs`);
    }
    expect(docPath("w", "d/2%")).toBe("/api/workspaces/w/docs/d%2F2%25");
    expect(docLiveSocketPath("w 1", "d/2")).toBe("/api/workspaces/w%201/docs/d%2F2/live");
    expect(docLiveCheckPath("w", "d")).toBe("/api/workspaces/w/docs/d/live/check");
  });

  it("use ws: for http: and wss: for https:, keeping the host and port", () => {
    expect(docLiveSocketUrl("http://localhost:1337", "w", "d")).toBe(
      "ws://localhost:1337/api/workspaces/w/docs/d/live",
    );
    expect(docLiveSocketUrl("https://example.com", "w", "d")).toBe(
      "wss://example.com/api/workspaces/w/docs/d/live",
    );
    expect(docLiveSocketUrl("https://example.com/", "w", "d")).toBe(
      "wss://example.com/api/workspaces/w/docs/d/live",
    );
    expect(docLiveSocketUrl("https://example.com:8443", "w 1", "d/2")).toBe(
      "wss://example.com:8443/api/workspaces/w%201/docs/d%2F2/live",
    );
    // A port that is default for one scheme stays when it is not for the other.
    expect(docLiveSocketUrl("https://example.com:80", "w", "d")).toBe(
      "wss://example.com:80/api/workspaces/w/docs/d/live",
    );
    expect(docLiveSocketUrl("http://example.com:443", "w", "d")).toBe(
      "ws://example.com:443/api/workspaces/w/docs/d/live",
    );
  });

  it("are the ones Docs.ts gives", () => {
    expect(Docs.workspaceDocsPath).toBe(workspaceDocsPath);
    expect(Docs.docLiveSocketUrl).toBe(docLiveSocketUrl);
  });

  it("import nothing, so they stay free of Effect", () => {
    const source = readFileSync(new URL("../src/docUrls.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/^\s*import\b/m);
    expect(source).not.toMatch(/\bfrom\s+["']/);
  });
});
