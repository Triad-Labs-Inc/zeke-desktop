import { describe, expect, it } from "vitest";
import { createApiClient } from "../src/lib/apiClient.ts";
import { acmeWorkspace, ada, fakeFetch, type FakeRoute, json, noWait } from "./fakes.ts";

const clientWith = (route: FakeRoute) => {
  const fake = fakeFetch(route);
  const api = createApiClient({
    serverOrigin: "https://work.zeke.so",
    scheme: "zeke-mobile",
    fetch: fake.fetch,
    sleep: noWait,
  });
  return { api, requests: fake.requests };
};

describe("apiClient", () => {
  it("refuses a server address that is not an origin", () => {
    expect(() =>
      createApiClient({
        serverOrigin: "https://work.zeke.so/",
        scheme: "zeke-mobile",
        fetch: fakeFetch(() => json(200, {})).fetch,
      }),
    ).toThrow(/without a path/);
  });

  it("exchanges a sign-in code with Better Auth's exact body, origin and content type", async () => {
    const { api, requests } = clientWith(() =>
      json(200, { token: "session-1", user: { ...ada, image: null }, redirect: false }),
    );
    const result = await api.exchangeSignInCode({ identifier: "AbC1", state: "st" }, "verifier");
    expect(result).toEqual({ ok: true, value: { token: "session-1", user: ada } });
    const [request] = requests;
    expect(request?.url).toBe("https://work.zeke.so/api/auth/electron/token");
    expect(request?.method).toBe("POST");
    expect(request?.headers).toMatchObject({
      origin: "zeke-mobile:/",
      "content-type": "application/json",
    });
    expect(request?.headers["authorization"]).toBeUndefined();
    expect(JSON.parse(request?.body ?? "")).toEqual({
      token: "AbC1",
      state: "st",
      code_verifier: "verifier",
    });
  });

  it("tells a spent code from a mismatched one, and refuses a session it cannot keep", async () => {
    expect(
      await clientWith(() => json(404, {})).api.exchangeSignInCode(
        { identifier: "A", state: "s" },
        "v",
      ),
    ).toEqual({
      ok: false,
      error: { kind: "code_rejected", reason: "spent-or-expired" },
    });
    expect(
      await clientWith(() => json(400, {})).api.exchangeSignInCode(
        { identifier: "A", state: "s" },
        "v",
      ),
    ).toEqual({
      ok: false,
      error: { kind: "code_rejected", reason: "mismatch" },
    });
    const bad = await clientWith(() =>
      json(200, { token: "t", user: { ...ada, id: "bad id" } }),
    ).api.exchangeSignInCode({ identifier: "A", state: "s" }, "v");
    expect(bad).toEqual({ ok: false, error: { kind: "invalid_response" } });
  });

  it("sends the bearer token and reads the current user", async () => {
    const { api, requests } = clientWith(() =>
      json(200, { _tag: "CurrentUser", ...ada, image: "x" }),
    );
    expect(await api.getCurrentUser("token-1")).toEqual({
      ok: true,
      value: { _tag: "CurrentUser", ...ada },
    });
    expect(requests[0]?.headers).toMatchObject({
      authorization: "Bearer token-1",
      origin: "zeke-mobile:/",
    });
    expect(requests[0]?.headers["content-type"]).toBeUndefined();
  });

  it("reads a 401 as unauthorized, without retrying", async () => {
    const { api, requests } = clientWith(() => json(401, {}));
    expect(await api.listWorkspaces("dead")).toEqual({
      ok: false,
      error: { kind: "unauthorized" },
    });
    expect(requests).toHaveLength(1);
  });

  it("retries a GET after a network failure or a 503, never a write", async () => {
    let calls = 0;
    const { api, requests } = clientWith(() => {
      calls += 1;
      if (calls === 1) {
        throw new TypeError("Network request failed");
      }
      if (calls === 2) {
        return json(503, {});
      }
      return json(200, { _tag: "WorkspaceList", workspaces: [acmeWorkspace] });
    });
    expect(await api.listWorkspaces("t")).toEqual({
      ok: true,
      value: { _tag: "WorkspaceList", workspaces: [acmeWorkspace] },
    });
    expect(requests).toHaveLength(3);

    const writes = clientWith(() => {
      throw new TypeError("Network request failed");
    });
    expect(await writes.api.createWorkspace("t", "Acme")).toEqual({
      ok: false,
      error: { kind: "offline", reason: "network" },
    });
    expect(writes.requests).toHaveLength(1);
  });

  it("gives up on a request that takes too long", async () => {
    const api = createApiClient({
      serverOrigin: "https://work.zeke.so",
      scheme: "zeke-mobile",
      timeoutMs: 5,
      getRetries: 0,
      // Never answers; rejects once the client aborts, as `fetch` does.
      fetch: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    });
    expect(await api.getCurrentUser("t")).toEqual({
      ok: false,
      error: { kind: "offline", reason: "timeout" },
    });
  });

  it("creates a workspace with a JSON body and reads our server's refusals by tag and status", async () => {
    const { api, requests } = clientWith(() => json(200, acmeWorkspace));
    expect(await api.createWorkspace("t", "Acme")).toEqual({ ok: true, value: acmeWorkspace });
    expect(requests[0]).toMatchObject({
      url: "https://work.zeke.so/api/workspaces",
      method: "POST",
      body: JSON.stringify({ name: "Acme" }),
    });
    expect(requests[0]?.headers["content-type"]).toBe("application/json");

    const refused = clientWith(() =>
      json(400, { _tag: "InvalidWorkspaceRequest", message: "Not a valid name." }),
    );
    expect(await refused.api.createWorkspace("t", "x")).toEqual({
      ok: false,
      error: { kind: "refused", tag: "InvalidWorkspaceRequest", status: 400 },
    });
    const notAllowed = clientWith(() =>
      json(403, { _tag: "WorkspaceActionNotAllowed", message: "Only owners can do that." }),
    );
    expect(await notAllowed.api.createWorkspace("t", "x")).toEqual({
      ok: false,
      error: {
        kind: "refused",
        tag: "WorkspaceActionNotAllowed",
        status: 403,
        message: "Only owners can do that.",
      },
    });
  });

  it("never mistakes a proxy's page or a tag with the wrong status for a refusal", async () => {
    const proxy = clientWith(() => new Response("<html>Forbidden</html>", { status: 403 }));
    expect(await proxy.api.createWorkspace("t", "x")).toEqual({
      ok: false,
      error: { kind: "server", status: 403 },
    });
    const wrongStatus = clientWith(() => json(409, { _tag: "InvalidWorkspaceRequest" }));
    expect(await wrongStatus.api.createWorkspace("t", "x")).toEqual({
      ok: false,
      error: { kind: "server", status: 409 },
    });
    const notThisRoute = clientWith(() => json(404, { _tag: "ChannelNotFound" }));
    expect(await notThisRoute.api.createWorkspace("t", "x")).toEqual({
      ok: false,
      error: { kind: "server", status: 404 },
    });
  });

  it("reads a 200 of the wrong shape as an invalid response", async () => {
    const { api } = clientWith(() =>
      json(200, { _tag: "WorkspaceList", workspaces: [{ id: "x" }] }),
    );
    expect(await api.listWorkspaces("t")).toEqual({
      ok: false,
      error: { kind: "invalid_response" },
    });
  });

  it("previews an invite without signing in and accepts it signed in", async () => {
    const { api, requests } = clientWith((request) =>
      request.url.endsWith("/preview")
        ? json(200, { _tag: "InvitePreview", workspaceName: "Acme", role: "member" })
        : json(200, { _tag: "AcceptedInvite", workspace: acmeWorkspace, alreadyMember: true }),
    );
    expect(await api.previewInvite("  code-1 ")).toEqual({
      ok: true,
      value: { _tag: "InvitePreview", workspaceName: "Acme", role: "member" },
    });
    expect(requests[0]?.headers["authorization"]).toBeUndefined();
    expect(requests[0]?.headers["content-type"]).toBe("application/json");
    expect(requests[0]?.body).toBe(JSON.stringify({ code: "code-1" }));
    expect(await api.acceptInvite("token-1", "code-1")).toEqual({
      ok: true,
      value: { _tag: "AcceptedInvite", workspace: acmeWorkspace, alreadyMember: true },
    });
    expect(requests[1]).toMatchObject({ url: "https://work.zeke.so/api/invites/accept" });
    expect(requests[1]?.headers["authorization"]).toBe("Bearer token-1");
  });

  it("reads every dead invite code as InviteNotFound, and does not send an impossible one", async () => {
    const notFound = { ok: false, error: { kind: "refused", tag: "InviteNotFound", status: 404 } };
    const dead = clientWith(() =>
      json(404, { _tag: "InviteNotFound", message: "No such invite." }),
    );
    expect(await dead.api.previewInvite("gone")).toEqual(notFound);
    const invalid = clientWith(() =>
      json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." }),
    );
    expect(await invalid.api.acceptInvite("t", "x")).toEqual(notFound);
    const unsent = clientWith(() => json(200, {}));
    expect(await unsent.api.previewInvite("   ")).toEqual(notFound);
    expect(await unsent.api.previewInvite("a".repeat(257))).toEqual(notFound);
    expect(unsent.requests).toHaveLength(0);
  });

  it("signs out with an empty JSON body, counting a 401 as already done", async () => {
    const { api, requests } = clientWith(() => json(401, {}));
    expect(await api.signOut("t")).toEqual({ ok: true, value: undefined });
    expect(requests[0]).toMatchObject({
      url: "https://work.zeke.so/api/auth/sign-out",
      method: "POST",
      body: "{}",
    });
    expect(requests[0]?.headers).toMatchObject({
      "content-type": "application/json",
      origin: "zeke-mobile:/",
    });
  });

  it("hides a conversation and checks the live room with a JSON content type and no body", async () => {
    const { api, requests } = clientWith(({ url }) =>
      json(200, { _tag: url.endsWith("/hide") ? "ConversationHidden" : "LiveChecked" }),
    );
    const channelId = "0a5b6c7d-8e9f-4a0b-8c1d-4e5f6a7b8c9d";
    expect(await api.hideConversation("t", acmeWorkspace.id, channelId)).toEqual({
      ok: true,
      value: { _tag: "ConversationHidden" },
    });
    expect(await api.checkLive("t", acmeWorkspace.id)).toEqual({
      ok: true,
      value: { _tag: "LiveChecked" },
    });
    expect(requests.map(({ method, url, body }) => ({ method, url, body }))).toEqual([
      {
        method: "POST",
        url: `https://work.zeke.so/api/workspaces/${acmeWorkspace.id}/conversations/${channelId}/hide`,
        body: undefined,
      },
      {
        method: "POST",
        url: `https://work.zeke.so/api/workspaces/${acmeWorkspace.id}/live/check`,
        body: undefined,
      },
    ]);
    for (const request of requests) {
      expect(request.headers).toMatchObject({
        authorization: "Bearer t",
        "content-type": "application/json",
      });
    }
  });

  it("stars with a PUT and reads a workspace that is gone as its own refusal", async () => {
    const channelId = "6c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f";
    const { api, requests } = clientWith(({ method }) =>
      method === "PUT"
        ? json(200, { _tag: "ChannelFavoriteSaved", channelId, favorite: true })
        : json(404, { _tag: "WorkspaceNotFound", message: "No such workspace." }),
    );
    expect(await api.setChannelFavorite("t", acmeWorkspace.id, channelId, true)).toEqual({
      ok: true,
      value: { _tag: "ChannelFavoriteSaved", channelId, favorite: true },
    });
    expect(requests[0]).toMatchObject({ method: "PUT", body: JSON.stringify({ favorite: true }) });
    expect(await api.listChannels("t", acmeWorkspace.id)).toEqual({
      ok: false,
      error: { kind: "refused", tag: "WorkspaceNotFound", status: 404 },
    });
  });

  it("reads the channel writes' own refusals by tag and status, and never retries a write", async () => {
    const channelId = "4e9f0a1b-2c3d-4e4f-9a5b-8c9d0e1f2a3b";
    const taken = clientWith(() =>
      json(409, { _tag: "ChannelNameTaken", message: "Another channel has this name." }),
    );
    expect(
      await taken.api.createChannel("t", acmeWorkspace.id, {
        name: "design",
        visibility: "public",
      }),
    ).toEqual({ ok: false, error: { kind: "refused", tag: "ChannelNameTaken", status: 409 } });
    expect(taken.requests).toHaveLength(1);
    const archived = clientWith(() => json(403, { _tag: "ChannelArchived", message: "Archived." }));
    expect(
      await archived.api.addChannelMember("t", acmeWorkspace.id, channelId, "graceUser03"),
    ).toEqual({ ok: false, error: { kind: "refused", tag: "ChannelArchived", status: 403 } });
    const synced = clientWith(() =>
      json(403, { _tag: "WorkspaceActionNotAllowed", message: "Stop syncing it first." }),
    );
    expect(await synced.api.setChannelArchived("t", acmeWorkspace.id, channelId, true)).toEqual({
      ok: false,
      error: {
        kind: "refused",
        tag: "WorkspaceActionNotAllowed",
        status: 403,
        message: "Stop syncing it first.",
      },
    });
    const flaky = clientWith(() => json(503, {}));
    expect(await flaky.api.leaveChannel("t", acmeWorkspace.id, channelId)).toEqual({
      ok: false,
      error: { kind: "server", status: 503 },
    });
    expect(flaky.requests).toHaveLength(1);
    // A rename answers the channel, never a list: anything else is not the route's answer.
    const wrong = clientWith(() => json(200, { _tag: "ChannelList", channels: [] }));
    expect(await wrong.api.renameChannel("t", acmeWorkspace.id, channelId, "x")).toEqual({
      ok: false,
      error: { kind: "invalid_response" },
    });
  });

  it("reads the invite routes' email limits and a link no longer live", async () => {
    const inviteId = "3d8e9f0a-1b2c-4d3e-8f4a-7b8c9d0e1f2a";
    const cases = [
      [409, "EmailInvitesDisabled"],
      [429, "TooManyEmailInvites"],
      [409, "EmailInviteSendFailed"],
      [404, "InviteNotFound"],
    ] as const;
    for (const [status, tag] of cases) {
      const { api } = clientWith(() => json(status, { _tag: tag, message: "No." }));
      expect(await api.resendInvite("t", acmeWorkspace.id, inviteId)).toEqual({
        ok: false,
        error: { kind: "refused", tag, status },
      });
    }
    // A 429 without our tag is a proxy's: the server could not answer now.
    const proxy = clientWith(() => json(429, { error: "slow down" }));
    expect(
      await proxy.api.sendEmailInvites("t", acmeWorkspace.id, ["a@acme.example"], {
        role: "member",
      }),
    ).toEqual({ ok: false, error: { kind: "server", status: 429 } });
    const gone = clientWith(() => json(401, {}));
    expect(await gone.api.listInvites("t", acmeWorkspace.id)).toEqual({
      ok: false,
      error: { kind: "unauthorized" },
    });
  });

  it("retries the storage read after a 503, never a settings or member write", async () => {
    const storage = {
      _tag: "WorkspaceStorage",
      usedBytes: 10,
      limitBytes: 50_000_000_000,
      members: 1,
    };
    let reads = 0;
    const { api, requests } = clientWith((request) => {
      if (request.method === "GET") {
        reads += 1;
        return reads === 1 ? json(503, {}) : json(200, storage);
      }
      return json(503, {});
    });
    expect(await api.getWorkspaceStorage("t", acmeWorkspace.id)).toEqual({
      ok: true,
      value: storage,
    });
    expect(await api.leaveWorkspace("t", acmeWorkspace.id)).toEqual({
      ok: false,
      error: { kind: "server", status: 503 },
    });
    expect(await api.removeMember("t", acmeWorkspace.id, ada.id)).toEqual({
      ok: false,
      error: { kind: "server", status: 503 },
    });
    expect(requests.map(({ method }) => method)).toEqual(["GET", "GET", "POST", "DELETE"]);
  });

  it("stops a storage read its caller cancelled", async () => {
    const controller = new AbortController();
    const { api, requests } = clientWith((request) => {
      controller.abort();
      return request.signal?.aborted === true
        ? Promise.reject(new DOMException("Aborted", "AbortError"))
        : json(503, {});
    });
    const result = await api.getWorkspaceStorage("t", acmeWorkspace.id, {
      signal: controller.signal,
    });
    expect(result).toEqual({ ok: false, error: { kind: "offline", reason: "network" } });
    expect(requests).toHaveLength(1);
  });
});
