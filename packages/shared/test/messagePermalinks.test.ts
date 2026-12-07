import { assert, describe, it } from "@effect/vitest";
import { safeLinkUrl } from "../src/messageLinks.ts";
import { messageLinkOf, messageLinkPath, readMessageLink } from "../src/messagePermalinks.ts";

const origin = "https://work.zeke.example";
const target = {
  workspaceId: "0b6f3f7e-1c2d-4e5f-8a9b-0c1d2e3f4a5b",
  channelId: "1c7a4b8f-2d3e-4f60-9b0c-1d2e3f4a5b6c",
  messageId: "2d8b5c90-3e4f-4061-8c1d-2e3f4a5b6c7d",
};
const path = `/workspaces/${target.workspaceId}/channels/${target.channelId}/messages/${target.messageId}`;

describe("messageLinkOf", () => {
  it("builds the https link on the server's origin, ids lowercased", () => {
    assert.strictEqual(messageLinkOf(origin, target), `${origin}${path}`);
    const upper = {
      workspaceId: target.workspaceId.toUpperCase(),
      channelId: target.channelId.toUpperCase(),
      messageId: target.messageId.toUpperCase(),
    };
    assert.strictEqual(messageLinkOf(origin, upper), `${origin}${path}`);
    assert.strictEqual(messageLinkPath(upper), path);
    assert.strictEqual(
      messageLinkOf("http://localhost:1337", target),
      `http://localhost:1337${path}`,
    );
  });

  it("builds nothing for an id that is not a uuid", () => {
    for (const bad of ["", "general", "../x", `${target.messageId}/x`]) {
      assert.isUndefined(messageLinkOf(origin, { ...target, messageId: bad }), bad);
      assert.isUndefined(messageLinkOf(origin, { ...target, channelId: bad }), bad);
      assert.isUndefined(messageLinkOf(origin, { ...target, workspaceId: bad }), bad);
    }
  });

  it("is a link message text links by the usual rule", () => {
    const link = messageLinkOf(origin, target) ?? "";
    assert.strictEqual(safeLinkUrl(link), link);
  });
});

describe("readMessageLink", () => {
  it("reads a link it built back, and a link in capitals, lowercased", () => {
    assert.deepStrictEqual(readMessageLink(`${origin}${path}`, origin), target);
    assert.deepStrictEqual(readMessageLink(`${origin}${path.toUpperCase()}`, origin), target);
    assert.deepStrictEqual(readMessageLink(`HTTPS://WORK.ZEKE.EXAMPLE${path}`, origin), target);
    assert.deepStrictEqual(
      readMessageLink(`http://localhost:1337${path}`, "http://localhost:1337"),
      target,
    );
  });

  it("refuses another origin, scheme or port", () => {
    for (const link of [
      `https://evil.example${path}`,
      `https://work.zeke.example.evil.example${path}`,
      `http://work.zeke.example${path}`,
      `https://work.zeke.example:8443${path}`,
      `zeke-desktop:/${path}`,
      `zeke-desktop://${path.slice(1)}`,
      `javascript:alert(1)//${path}`,
      `http://localhost:1338${path}`,
    ]) {
      assert.isUndefined(readMessageLink(link, origin), link);
    }
  });

  it("refuses credentials, a query, a fragment, trailing junk and a path that is not exactly it", () => {
    for (const link of [
      `https://user:pass@work.zeke.example${path}`,
      `https://user@work.zeke.example${path}`,
      `${origin}${path}?`,
      `${origin}${path}?x=1`,
      `${origin}${path}#`,
      `${origin}${path}#reply`,
      `${origin}${path}/`,
      `${origin}${path}/extra`,
      `${origin}${path}x`,
      `${origin}${path} `,
      `${origin}/${path}`,
      `${origin}/api${path}`,
      `${origin}/workspaces/${target.workspaceId}/channels/${target.channelId}`,
      `${origin}/workspaces/${target.workspaceId}/channels/../channels/${target.channelId}/messages/${target.messageId}`,
      `${origin}/workspaces/${target.workspaceId}/channels/${target.channelId}/messages/%32${target.messageId.slice(1)}`,
      `${origin}/workspaces/${target.workspaceId}/channels/${target.channelId}/messages/not-a-uuid-not-a-uuid-not-a-uuid-xxxx`,
      `${origin}/workspaces/${target.workspaceId}/channels/${target.channelId}/messages/${"-".repeat(36)}`,
      `${origin}${path}${"a".repeat(600)}`,
      "",
      "not a link",
    ]) {
      assert.isUndefined(readMessageLink(link, origin), link);
    }
  });

  it("reads nothing against an origin that cannot be read", () => {
    assert.isUndefined(readMessageLink(`${origin}${path}`, "not an origin"));
  });
});
