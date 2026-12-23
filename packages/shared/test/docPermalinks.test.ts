import { assert, describe, it } from "@effect/vitest";
import { docLinkOf, readDocLink } from "../src/docPermalinks.ts";

const origin = "https://work.zeke.example";
const target = {
  workspaceId: "0b6f3f7e-1c2d-4e5f-8a9b-0c1d2e3f4a5b",
  docId: "1c7a4b8f-2d3e-4f60-9b0c-1d2e3f4a5b6c",
};
const path = `/workspaces/${target.workspaceId}/docs/${target.docId}`;

describe("a doc's link", () => {
  it("reads back as the doc it was made for, ids lowercased", () => {
    assert.strictEqual(docLinkOf(origin, target), `${origin}${path}`);
    assert.deepStrictEqual(readDocLink(`${origin}${path}`, origin), target);
    const upper = `/workspaces/${target.workspaceId.toUpperCase()}/docs/${target.docId}`;
    assert.deepStrictEqual(readDocLink(`${origin}${upper}`, origin), target);
    assert.isUndefined(docLinkOf(origin, { ...target, docId: "../x" }));
  });

  it("is nothing else that looks like one", () => {
    const hostile = [
      `https://evil.example${path}`,
      `https://work.zeke.example.evil.example${path}`,
      `https://work.zeke.example@evil.example${path}`,
      `https://user:pass@work.zeke.example${path}`,
      `http://work.zeke.example${path}`,
      `javascript:location="${origin}${path}"`,
      `${origin}${path}?next=https://evil.example`,
      `${origin}${path}#x`,
      `${origin}${path}/`,
      `${origin}/x/..${path}`,
      `${origin}/api${path}`,
      `${origin}/workspaces/${target.workspaceId}/docs/${target.docId}%2f..`,
      `${origin}${path}${"x".repeat(600)}`,
      `${origin}/p/abcdef`,
      "",
    ];
    for (const link of hostile) assert.isUndefined(readDocLink(link, origin), link);
  });
});
