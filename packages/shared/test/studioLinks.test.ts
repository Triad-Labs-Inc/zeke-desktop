import { describe, expect, it } from "vitest";
import { desktopLinkScheme } from "../src/desktopSignIn.ts";
import {
  readStudioLink,
  readStudioReference,
  studioLinkOf,
  type StudioLinkTarget,
} from "../src/studioLinks.ts";

const id = "0b9f1c1e-8f1d-4c1b-9a51-3d7f1f0f8c11";

describe("links to Studio threads and projects", () => {
  it.each<[StudioLinkTarget, string]>([
    [{ kind: "thread", id }, `zeke-desktop://studio/threads/${id}`],
    [{ kind: "project", id }, `zeke-desktop://studio/projects/${id}`],
  ])("say where %j is, and read back the same", (target, link) => {
    expect(studioLinkOf(target)).toBe(link);
    expect(readStudioLink(link)).toEqual(target);
    const development = studioLinkOf(target, desktopLinkScheme.development);
    expect(development).toBe(link.replace("zeke-desktop:", "zeke-desktop-dev:"));
    expect(readStudioLink(development ?? "")).toEqual(target);
  });

  it("are only made for a uuid, so nothing else can travel in one", () => {
    expect(studioLinkOf({ kind: "thread", id: "chat-1" })).toBeUndefined();
    expect(studioLinkOf({ kind: "thread", id: `${id}?title=Secret` })).toBeUndefined();
    expect(studioLinkOf({ kind: "thread", id: id.toUpperCase() })).toContain(id);
  });

  it.each([
    "",
    id,
    `https://studio/threads/${id}`,
    `zeke-mobile://studio/threads/${id}`,
    `zeke-desktop://studio/threads/${id}/`,
    `zeke-desktop://studio/threads/${id}?account=1`,
    `zeke-desktop://studio/threads/${id}#code=1`,
    `zeke-desktop://studio/threads/${id}\n`,
    ` zeke-desktop://studio/threads/${id}`,
    `zeke-desktop://user@studio/threads/${id}`,
    `zeke-desktop://studio/files/${id}`,
    "zeke-desktop://studio/threads/../projects",
    "zeke-desktop://invite#code=abc",
  ])("are nothing else: %j", (link) => {
    expect(readStudioLink(link)).toBeUndefined();
  });

  it("can stand for the ID wherever one is asked for, but only of its own kind", () => {
    const thread = `zeke-desktop://studio/threads/${id}`;
    expect(readStudioReference("thread", ` ${thread}\n`)).toBe(id);
    expect(readStudioReference("project", thread)).toBeUndefined();
    expect(readStudioReference("thread", " chat-1 ")).toBe("chat-1");
    expect(readStudioReference("thread", "https://example.com/threads/chat-1")).toBeUndefined();
    expect(readStudioReference("thread", "  ")).toBeUndefined();
  });
});
