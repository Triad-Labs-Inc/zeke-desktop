import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as DocMedia from "../src/DocMedia.ts";
import * as Docs from "../src/Docs.ts";
import {
  docImagePath,
  docImagesPath,
  docLinkPreviewPicturePath,
  docLinkPreviewsPath,
  docLinkPreviewsResolvePath,
  docLiveCheckPath,
  docLiveSocketPath,
  docLiveSocketUrl,
  docPath,
  publicDocImagePath,
  publicDocLinkPreviewPicturePath,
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

  it("give a doc's images and link previews, each id in its own segment", () => {
    expect(docImagesPath("w 1", "d/2")).toBe("/api/workspaces/w%201/docs/d%2F2/images");
    expect(docImagePath("w", "d", "i/%")).toBe("/api/workspaces/w/docs/d/images/i%2F%25");
    expect(docLinkPreviewsPath("w", "d/2")).toBe("/api/workspaces/w/docs/d%2F2/link-previews");
    expect(docLinkPreviewsResolvePath("w", "d/2")).toBe(
      "/api/workspaces/w/docs/d%2F2/link-previews/resolve",
    );
    expect(docLinkPreviewPicturePath("w", "d", "p/1", "icon")).toBe(
      "/api/workspaces/w/docs/d/link-previews/p%2F1/icon",
    );
    expect(publicDocImagePath("tok/en", "i 1")).toBe("/p/tok%2Fen/images/i%201");
    expect(publicDocLinkPreviewPicturePath("token", "p%", "image")).toBe(
      "/p/token/link-previews/p%25/image",
    );
  });

  it("are the ones Docs.ts and DocMedia.ts give", () => {
    expect(DocMedia.docImagePath).toBe(docImagePath);
    expect(DocMedia.docLinkPreviewsPath).toBe(docLinkPreviewsPath);
    expect(DocMedia.publicDocLinkPreviewPicturePath).toBe(publicDocLinkPreviewPicturePath);
    expect(Docs.workspaceDocsPath).toBe(workspaceDocsPath);
    expect(Docs.docLiveSocketUrl).toBe(docLiveSocketUrl);
  });

  it("import nothing, so they stay free of Effect", () => {
    const source = readFileSync(new URL("../src/docUrls.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/^\s*import\b/m);
    expect(source).not.toMatch(/\bfrom\s+["']/);
  });
});
