import { assert, describe, it } from "@effect/vitest";
import type { ConnectionToolGroup } from "@zeke/shared/connectionRules";
import { Effect, Fiber, Layer, Schema, Scheduler } from "effect";
import { connect } from "node:net";
import { openMcpSession } from "../src/main/connections/remote/mcpSdk.ts";
import { RemoteApps, type RemoteAppsSettings } from "../src/main/connections/remote/RemoteApps.ts";
import { type RemoteSignIn, SignInKeeper } from "../src/main/connections/remote/SignInKeeper.ts";
import { makeRemoteAppsWorld, type RemoteAppsWorld, signedInTo } from "./remoteAppFakes.ts";

const id = "connection-1";
const refOf = (connectionId: string) => ({ accountId: "account-1", connectionId });
const connection = refOf(id);
const decodeAsked = Schema.decodeSync(
  Schema.fromJsonString(Schema.Struct({ id: Schema.optional(Schema.Finite) })),
);

/** With the keeper, where a test's call finds the sign-in to name. */
const layerOf = ({ layer, keeper }: RemoteAppsWorld) => Layer.merge(layer, keeper.layer);

const run = <A, E>(
  use: (world: RemoteAppsWorld) => Effect.Effect<A, E, RemoteApps | SignInKeeper>,
  settings: Partial<RemoteAppsSettings> = {},
) =>
  Effect.acquireUseRelease(
    Effect.promise(() => makeRemoteAppsWorld(settings)),
    (world) => use(world).pipe(Effect.provide(layerOf(world))),
    (world) => Effect.promise(() => world.app.close()),
  );

const until = (isDone: () => boolean) =>
  Effect.gen(function* () {
    for (let tries = 0; !isDone(); tries += 1) {
      assert.isBelow(tries, 500, "It never happened.");
      yield* Effect.sleep(10);
    }
  });

const signIn = (world: RemoteAppsWorld, connectionId = id) =>
  RemoteApps.pipe(
    Effect.flatMap((apps) =>
      apps.signIn({ connection: refOf(connectionId), serverUrl: world.app.serverUrl }),
    ),
  );
const reasonOf = <A, E extends { readonly reason: string }, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map(({ reason }) => reason),
  );
/** With the sign-in that is there as it begins, unless `more` has another. */
const call = (tool: string, group: ConnectionToolGroup = "write", more = {}) =>
  Effect.gen(function* () {
    const { signIn: kept } = yield* (yield* SignInKeeper).read(connection);
    return yield* (yield* RemoteApps).callTool({
      connection,
      signInId: kept?.signInId ?? null,
      tool,
      group,
      arguments: { word: "hello" },
      ...more,
    });
  });
const errorOf = (response: { readonly ok: boolean; readonly error?: string }) =>
  response.ok ? "answered" : response.error;

const answered = (change: (back: URL) => void) => (world: RemoteAppsWorld) => {
  world.onPage = (page) => {
    const back = world.app.agreedAnswer(page);
    change(back);
    return fetch(back);
  };
};

describe("signing in", () => {
  it.live("registers, asks for the least, and saves what came back", () =>
    run((world) =>
      Effect.gen(function* () {
        yield* signIn(world);
        const page = world.opened[0];
        assert.strictEqual(page?.searchParams.get("code_challenge_method"), "S256");
        assert.strictEqual(page?.searchParams.get("resource"), world.app.serverUrl);
        assert.strictEqual(page?.searchParams.get("scope"), "offline_access");
        assert.match(
          page?.searchParams.get("redirect_uri") ?? "",
          /^http:\/\/127\.0\.0\.1:\d+\/signed-in$/,
        );
        const kept = world.keeper.kept.get(id)?.oauth;
        assert.isTrue(world.app.state.accessTokens.has(kept?.accessToken ?? ""));
        assert.strictEqual(world.app.state.tokenRequests[0]?.get("resource"), world.app.serverUrl);
        assert.strictEqual(errorOf(yield* call("echo")), "answered");
      }),
    ),
  );

  it.live("keeps sign-ins that run at once apart", () =>
    run((world) =>
      Effect.gen(function* () {
        const pages: Array<URL> = [];
        world.onPage = (page) => Promise.resolve(pages.push(page));
        const both = yield* Effect.forkChild(
          Effect.all([signIn(world, "one"), signIn(world, "two")], { concurrency: 2 }),
        );
        yield* until(() => pages.length === 2);
        const [first, second] = pages;
        assert.isDefined(first);
        assert.isDefined(second);
        // The answer of one, sent to where the other listens, is turned away.
        const crossed = world.app.agreedAnswer(first);
        crossed.host = new URL(second.searchParams.get("redirect_uri") ?? "").host;
        assert.strictEqual((yield* Effect.promise(() => fetch(crossed))).status, 404);
        yield* Effect.promise(() => fetch(world.app.agreedAnswer(second)));
        yield* Effect.promise(() => fetch(world.app.agreedAnswer(first)));
        yield* Fiber.join(both);
        const tokens = ["one", "two"].map((key) => world.keeper.kept.get(key)?.oauth?.accessToken);
        assert.strictEqual(new Set(tokens).size, 2);
      }),
    ),
  );

  it.live("turns away a wrong state, host, path or method, and a second answer", () =>
    run((world) =>
      Effect.gen(function* () {
        const statuses: Array<number> = [];
        let words = "";
        let again: URL | undefined;
        world.onPage = async (page) => {
          const good = world.app.agreedAnswer(page);
          const wrongState = new URL(good);
          wrongState.searchParams.set("state", "<b>guess</b>");
          const twoStates = new URL(good);
          twoStates.searchParams.append("state", "other");
          const wrongPath = new URL(good);
          wrongPath.pathname = "/";
          const wrongHost = new URL(good);
          wrongHost.hostname = "localhost";
          for (const url of [wrongState, twoStates, wrongPath, wrongHost]) {
            const response = await fetch(url).catch(() => undefined);
            statuses.push(response?.status ?? 404);
            words += (await response?.text()) ?? "";
          }
          statuses.push((await fetch(good, { method: "POST" })).status);
          again = good;
          const response = await fetch(good);
          statuses.push(response.status);
          words += await response.text();
        };
        yield* signIn(world);
        assert.deepStrictEqual(statuses, [404, 404, 404, 404, 404, 200]);
        assert.include(words, "You can go back to Zeke.");
        assert.notInclude(words, "guess");
        const replay = yield* Effect.promise(() =>
          fetch(again ?? "").then(
            ({ status }) => status,
            () => "closed",
          ),
        );
        assert.notStrictEqual(replay, 200);
        assert.strictEqual(world.app.state.tokenRequests.length, 1);
      }),
    ),
  );

  it.live.each([
    ["wrong_issuer", answered((back) => back.searchParams.set("iss", "https://other.example"))],
    ["wrong_issuer", answered((back) => back.searchParams.delete("iss"))],
    [
      "declined",
      answered((back) => {
        back.searchParams.delete("code");
        back.searchParams.set("error", "access_denied");
      }),
    ],
    ["refused", answered((back) => back.searchParams.set("code", "made-up"))],
    [
      "wrong_issuer",
      ({ app }: RemoteAppsWorld) => {
        app.state.metadata = { issuer: "https://other.example" };
      },
    ],
    [
      "not_supported",
      ({ app }: RemoteAppsWorld) => {
        app.state.metadata = { code_challenge_methods_supported: undefined };
      },
    ],
    [
      "not_supported",
      ({ app }: RemoteAppsWorld) => {
        app.state.metadata = { registration_endpoint: undefined };
      },
    ],
    [
      "not_supported",
      ({ app }: RemoteAppsWorld) => {
        app.state.resource = { resource: "https://other.example/mcp" };
      },
    ],
    [
      "address_refused",
      ({ app }: RemoteAppsWorld) => {
        app.state.metadata = { token_endpoint: "https://inside.example/token" };
      },
    ],
    [
      "address_refused",
      ({ app }: RemoteAppsWorld) => {
        app.state.resource = { authorization_servers: ["https://169.254.169.254"] };
      },
    ],
    [
      "registration_refused",
      ({ app }: RemoteAppsWorld) => {
        app.state.intercept = (request, response) => {
          if (request.url !== "/register") return false;
          response.writeHead(400).end("no");
          return true;
        };
      },
    ],
  ] as const)("ends as %s and saves nothing (case %#)", ([reason, prepare]) =>
    run((world) =>
      Effect.gen(function* () {
        prepare(world);
        assert.strictEqual(yield* reasonOf(signIn(world)), reason);
        assert.strictEqual(world.keeper.kept.size, 0);
      }),
    ),
  );

  it.live("stops listening after the time is up, and after a cancel", () =>
    run(
      (world) =>
        Effect.gen(function* () {
          world.onPage = () => Promise.resolve();
          assert.strictEqual(yield* reasonOf(signIn(world)), "timed_out");
          const cancelled = yield* Effect.forkChild(signIn(world));
          yield* until(() => world.opened.length === 2);
          yield* Fiber.interrupt(cancelled);
          for (const page of world.opened) {
            const isClosed = yield* Effect.promise(() =>
              fetch(world.app.agreedAnswer(page)).then(
                () => false,
                () => true,
              ),
            );
            assert.isTrue(isClosed);
          }
          assert.strictEqual(world.app.state.tokenRequests.length, 0);
        }),
      { signInTimeoutMs: 300 },
    ),
  );

  it.live("does not bring back a connection that was disconnected meanwhile", () =>
    run((world) =>
      Effect.gen(function* () {
        const apps = yield* RemoteApps;
        world.onPage = () => Promise.resolve();
        const waiting = yield* Effect.forkChild(reasonOf(signIn(world)));
        yield* until(() => world.opened.length === 1);
        yield* apps.disconnect(connection);
        assert.strictEqual(yield* Fiber.join(waiting), "replaced");
        assert.strictEqual(world.keeper.kept.size, 0);
      }),
    ),
  );

  it.live.each(["renewed", "cleared"] as const)(
    "wins over the old sign-in, which was %s while the page was open",
    (change) =>
      run((world) =>
        Effect.gen(function* () {
          const old = signedInTo(world.app, { refreshAt: 0 });
          world.keeper.put(id, old);
          if (change === "cleared") {
            world.app.state.refreshTokens.clear();
          }
          world.onPage = () => Promise.resolve();
          const signingIn = yield* Effect.forkChild(signIn(world));
          yield* until(() => world.opened.length === 1);
          yield* call("echo");
          const between = world.keeper.kept.get(id)?.oauth?.accessToken;
          assert.strictEqual(between === undefined, change === "cleared");
          assert.notStrictEqual(between, old.oauth?.accessToken);
          const [page] = world.opened;
          assert.isDefined(page);
          yield* Effect.promise(() => fetch(world.app.agreedAnswer(page)));
          yield* Fiber.join(signingIn);
          assert.strictEqual(world.keeper.kept.get(id)?.oauth?.clientId, "client-1");
          assert.strictEqual(errorOf(yield* call("echo")), "answered");
        }),
      ),
  );

  it.live("loses to a change from elsewhere, also after a renewal of ours", () =>
    run((world) =>
      Effect.gen(function* () {
        world.keeper.put(id, signedInTo(world.app, { refreshAt: 0 }));
        world.onPage = () => Promise.resolve();
        const signingIn = yield* Effect.forkChild(reasonOf(signIn(world)));
        yield* until(() => world.opened.length === 1);
        yield* call("echo");
        const other = signedInTo(world.app);
        world.keeper.put(id, other);
        const [page] = world.opened;
        assert.isDefined(page);
        yield* Effect.promise(() => fetch(world.app.agreedAnswer(page)));
        assert.strictEqual(yield* Fiber.join(signingIn), "replaced");
        assert.deepStrictEqual(world.keeper.kept.get(id), other);
      }),
    ),
  );

  it.live("has the app forget renewed tokens that were never saved", () =>
    run((world) =>
      Effect.gen(function* () {
        world.keeper.put(id, signedInTo(world.app, { refreshAt: 0 }));
        world.keeper.control.failsToSave = true;
        yield* call("echo");
        const [unsaved] = world.app.state.refreshTokens;
        assert.isDefined(unsaved);
        world.keeper.control.failsToSave = false;
        yield* signIn(world);
        yield* until(() => world.app.state.revoked.length === 1);
        assert.deepStrictEqual(world.app.state.revoked, [unsaved]);
        assert.strictEqual(errorOf(yield* call("echo")), "answered");
      }),
    ),
  );

  it.live("tells nobody that it worked after a cancel", () =>
    run((world) =>
      Effect.gen(function* () {
        world.onPage = () => Promise.resolve();
        const cancelled = yield* Effect.forkChild(signIn(world));
        yield* until(() => world.opened.length === 1);
        const [page] = world.opened;
        assert.isDefined(page);
        const back = world.app.agreedAnswer(page);
        const socket = connect(Number(back.port), "127.0.0.1");
        let heard = "";
        let isClosed = false;
        socket.on("data", (chunk) => (heard += String(chunk)));
        socket.on("error", () => {});
        socket.on("close", () => (isClosed = true));
        yield* until(() => socket.readyState === "open");
        // Begun before the cancel, so the server knows of the connection, and ended after it.
        socket.write(`GET ${back.pathname}${back.search} HTTP/1.1\r\nHost: ${back.host}\r\n`);
        yield* Effect.sleep(50);
        yield* Fiber.interrupt(cancelled);
        socket.write("\r\n");
        yield* until(() => isClosed);
        assert.strictEqual(heard, "");
      }),
    ),
  );

  it.live("keeps to the very address it was given, as some apps limit access by it", () =>
    run((world) =>
      Effect.gen(function* () {
        const apps = yield* RemoteApps;
        const addresses = new Set<string | undefined>();
        world.app.state.intercept = (request) => {
          if (request.url?.startsWith("/mcp") === true) addresses.add(request.url);
          return false;
        };
        const serverUrl = `${world.app.serverUrl}?access=read`;
        yield* apps.signIn({ connection, serverUrl });
        yield* apps.listTools(connection);
        assert.strictEqual(errorOf(yield* call("echo")), "answered");
        assert.deepStrictEqual([...addresses], ["/mcp?access=read"]);
      }),
    ),
  );

  it.live("opens no page for an app that asks for no sign-in", () =>
    run((world) =>
      Effect.gen(function* () {
        world.app.state.needsSignIn = false;
        yield* signIn(world);
        assert.isNull(world.keeper.kept.get(id)?.oauth);
        assert.strictEqual(world.opened.length, 0);
        assert.strictEqual(errorOf(yield* call("echo")), "answered");
      }),
    ),
  );
});

/** Holds the app's answer to the renewal of `signIn` until `answer`, which gives tokens named "late". */
const holdRenewal = (world: RemoteAppsWorld, { oauth }: RemoteSignIn) => {
  let answer: (() => void) | undefined;
  world.app.state.intercept = (request, response, body) => {
    if (request.url !== "/token" || !body.includes(oauth?.refreshToken ?? "")) {
      return false;
    }
    answer = () => {
      const tokens = { access_token: "late", refresh_token: "late", token_type: "Bearer" };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(tokens));
    };
    return true;
  };
  return { isAsked: () => answer !== undefined, answer: () => answer?.() };
};

/** Holds saves or clears until `release`, as a slow disk would. */
const hold = (world: RemoteAppsWorld, kind: "onSave" | "onClear") => {
  const held = Promise.withResolvers<void>();
  let isReached = false;
  world.keeper.control[kind] = () => {
    isReached = true;
    return held.promise;
  };
  return { isReached: () => isReached, release: () => held.resolve() };
};

const initialized = {
  jsonrpc: "2.0",
  id: 0,
  result: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    serverInfo: { name: "Fake", version: "1" },
  },
};
const eventOf = (message: unknown) => `id: 1\ndata: ${JSON.stringify(message)}\n\n`;

describe("an app that answers without a sign-in", () => {
  it.live.each([
    ["a result", "application/json", JSON.stringify(initialized), "open"],
    // Left open, as some servers do.
    ["a result on a stream", "text/event-stream", eventOf(initialized), "open"],
    ["a page", "text/html", "<!doctype html><p>Hello</p>", "not_an_app"],
    [
      "an error",
      "application/json",
      JSON.stringify({ jsonrpc: "2.0", id: 0, error: { code: -32_000, message: "No." } }),
      "not_an_app",
    ],
    [
      "a result of something else",
      "application/json",
      JSON.stringify({ ...initialized, result: { ok: true } }),
      "not_an_app",
    ],
    ["other JSON", "application/json", '{"ok":true}', "not_an_app"],
    ["an answer over the limit", "application/json", " ".repeat(9 * 1024 * 1024), "not_an_app"],
    ["a stream without an answer", "text/event-stream", ": hello\n\n", "not_an_app"],
  ] as const)("is judged by what it says: %s", ([, type, body, outcome]) =>
    run((world) =>
      Effect.gen(function* () {
        world.app.state.intercept = (_request, response) => {
          response.writeHead(200, { "content-type": type });
          if (type === "text/event-stream" && outcome === "open") response.write(body);
          else response.end(body);
          return true;
        };
        const ended = yield* signIn(world).pipe(
          Effect.as("open"),
          Effect.catch(({ reason }) => Effect.succeed(reason)),
        );
        assert.strictEqual(ended, outcome);
        assert.strictEqual(world.keeper.kept.size, outcome === "open" ? 1 : 0);
        assert.strictEqual(world.app.state.requests.length, 1);
      }),
    ),
  );
});

it.live.each([
  [403, "not_an_app"],
  [404, "not_an_app"],
  [429, "unreachable"],
] as const)("takes only a 401 for a wish to sign in, not a %i", ([status, reason]) =>
  run((world) =>
    Effect.gen(function* () {
      world.app.state.intercept = (request, response) => {
        if (request.url !== "/mcp") return false;
        response.writeHead(status).end();
        return true;
      };
      assert.strictEqual(yield* reasonOf(signIn(world)), reason);
      assert.deepStrictEqual(world.app.state.requests, ["POST /mcp"]);
    }),
  ),
);

describe("renewing", () => {
  it.live.each([0, 1e308])("renews on a refusal alone when tokens last %d seconds", (expiresIn) =>
    run((world) =>
      Effect.gen(function* () {
        world.app.state.expiresIn = expiresIn;
        yield* signIn(world);
        assert.isNull(world.keeper.kept.get(id)?.oauth?.refreshAt);
        assert.strictEqual(errorOf(yield* call("echo")), "answered");
        assert.strictEqual(world.app.count("POST /token"), 1);
      }),
    ),
  );

  it.live("takes an empty refresh token for none", () =>
    run((world) =>
      Effect.gen(function* () {
        world.app.state.intercept = (request, response) => {
          if (request.url !== "/token") return false;
          const access = `access-${world.app.state.requests.length}`;
          world.app.state.accessTokens.add(access);
          const tokens = { access_token: access, refresh_token: "", token_type: "Bearer" };
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify(tokens));
          return true;
        };
        yield* signIn(world);
        assert.isNull(world.keeper.kept.get(id)?.oauth?.refreshToken);

        const old = signedInTo(world.app, { refreshAt: 0 });
        world.keeper.put(id, old);
        assert.strictEqual(errorOf(yield* call("echo")), "answered");
        const kept = world.keeper.kept.get(id)?.oauth;
        assert.notStrictEqual(kept?.accessToken, old.oauth?.accessToken);
        assert.strictEqual(kept?.refreshToken, old.oauth?.refreshToken);
      }),
    ),
  );

  it.live("renews once for four calls at the end of a token, and saves before any uses it", () =>
    run((world) =>
      Effect.gen(function* () {
        world.keeper.put(id, signedInTo(world.app));
        yield* call("echo");
        const old = signedInTo(world.app, { refreshAt: 0 });
        world.keeper.put(id, old);
        world.keeper.control.saveDelayMs = 50;
        let usedUnsaved = false;
        world.app.state.intercept = (request) => {
          const token = (request.headers.authorization ?? "").replace("Bearer ", "");
          usedUnsaved ||=
            request.url === "/mcp" && token !== world.keeper.kept.get(id)?.oauth?.accessToken;
          return false;
        };
        const responses = yield* Effect.all(
          [call("echo"), call("echo"), call("echo"), call("echo")],
          { concurrency: "unbounded" },
        );
        assert.deepStrictEqual(responses.map(errorOf), Array(4).fill("answered"));
        assert.strictEqual(world.app.count("POST /token"), 1);
        assert.isFalse(usedUnsaved);
        const fresh = world.keeper.kept.get(id)?.oauth;
        assert.notStrictEqual(fresh?.refreshToken, old.oauth?.refreshToken);
        assert.isAbove(fresh?.refreshAt ?? 0, Date.now());
      }),
    ),
  );

  it.live("keeps renewed tokens it could not save, and uses them only once they are saved", () =>
    run((world) =>
      Effect.gen(function* () {
        const old = signedInTo(world.app, { refreshAt: 0 });
        world.keeper.put(id, old);
        world.keeper.control.failsToSave = true;
        assert.strictEqual(errorOf(yield* call("echo")), "unavailable");
        assert.strictEqual(errorOf(yield* call("echo")), "unavailable");
        assert.deepStrictEqual(world.app.state.calls, []);
        world.keeper.control.failsToSave = false;
        assert.strictEqual(errorOf(yield* call("echo")), "answered");
        // Asked for once: the old refresh token never went out again.
        assert.strictEqual(world.app.count("POST /token"), 1);
        const kept = world.keeper.kept.get(id)?.oauth?.refreshToken;
        assert.notStrictEqual(kept, old.oauth?.refreshToken);
      }),
    ),
  );

  it.live("saves them when Zeke quits, if it can by then", () =>
    Effect.gen(function* () {
      const world = yield* Effect.promise(() => makeRemoteAppsWorld());
      const old = signedInTo(world.app, { refreshAt: 0 });
      world.keeper.put(id, old);
      yield* Effect.gen(function* () {
        world.keeper.control.failsToSave = true;
        yield* call("echo");
        world.keeper.control.failsToSave = false;
      }).pipe(Effect.provide(layerOf(world)));
      const kept = world.keeper.kept.get(id)?.oauth?.refreshToken;
      assert.notStrictEqual(kept, old.oauth?.refreshToken);
      yield* Effect.promise(() => world.app.close());
    }),
  );

  it.live("ends signed out, and asks no more, when a crash lost the renewed tokens", () =>
    run((world) =>
      Effect.gen(function* () {
        const lost = signedInTo(world.app, { refreshAt: 0 });
        world.keeper.put(id, lost);
        // The app gave out new tokens and forgot these, and nothing was saved here.
        world.app.state.refreshTokens.delete(lost.oauth?.refreshToken ?? "");
        assert.strictEqual(errorOf(yield* call("echo")), "signed_out");
        assert.strictEqual(errorOf(yield* call("echo")), "signed_out");
        assert.strictEqual(world.app.count("POST /token"), 1);
        assert.strictEqual(world.keeper.kept.size, 0);
        assert.deepStrictEqual(world.app.state.calls, []);
      }),
    ),
  );

  it.live("keeps the sign-in while the sign-in server is in trouble", () =>
    run((world) =>
      Effect.gen(function* () {
        world.keeper.put(id, signedInTo(world.app, { refreshAt: 0 }));
        for (const trouble of ["drop", "503"]) {
          world.app.state.intercept = (request, response) => {
            if (request.url !== "/token") return false;
            if (trouble === "drop") response.destroy();
            else response.writeHead(503).end("busy");
            return true;
          };
          assert.strictEqual(errorOf(yield* call("echo")), "unavailable");
          assert.strictEqual(world.keeper.kept.size, 1);
        }
        world.app.state.intercept = undefined;
        assert.strictEqual(errorOf(yield* call("echo")), "answered");
      }),
    ),
  );

  it.live("keeps callers of a new sign-in apart from a renewal of the old one", () =>
    run((world) =>
      Effect.gen(function* () {
        const old = signedInTo(world.app, { refreshAt: 0 });
        world.keeper.put(id, old);
        let endOld: (() => void) | undefined;
        world.app.state.intercept = (request, response, body) => {
          if (request.url !== "/token" || !body.includes(old.oauth?.refreshToken ?? "")) {
            return false;
          }
          endOld = () => response.writeHead(400).end('{"error":"invalid_grant"}');
          return true;
        };
        const before = yield* Effect.forkChild(call("echo"));
        yield* until(() => world.app.count("POST /token") === 1);
        yield* (yield* RemoteApps).disconnect(connection);
        world.keeper.put(id, signedInTo(world.app, { refreshAt: 0 }));
        assert.strictEqual(errorOf(yield* call("echo", "write", { timeoutMs: 2_000 })), "answered");
        endOld?.();
        yield* Fiber.join(before);
        assert.strictEqual(errorOf(yield* call("echo")), "answered");
        assert.strictEqual(world.app.count("POST /token"), 2);
      }),
    ),
  );

  it.live("ends signed out, once, when the app renewed and its answer was lost", () =>
    run((world) =>
      Effect.gen(function* () {
        const old = signedInTo(world.app, { refreshAt: 0 });
        world.keeper.put(id, old);
        world.app.state.intercept = (request, response) => {
          if (request.url !== "/token") return false;
          world.app.state.refreshTokens.delete(old.oauth?.refreshToken ?? "");
          world.app.state.refreshTokens.add("never-heard-of");
          response.destroy();
          return true;
        };
        assert.strictEqual(errorOf(yield* call("echo")), "unavailable");
        assert.strictEqual(world.keeper.kept.get(id), old);
        world.app.state.intercept = undefined;
        assert.strictEqual(errorOf(yield* call("echo")), "signed_out");
        assert.strictEqual(world.keeper.kept.size, 0);
        assert.strictEqual(errorOf(yield* call("echo")), "signed_out");
        assert.strictEqual(world.app.count("POST /token"), 2);
        assert.deepStrictEqual(world.app.state.calls, []);
      }),
    ),
  );

  it.live("keeps the newer of two renewals that end in the wrong order", () =>
    run((world) =>
      Effect.gen(function* () {
        const old = signedInTo(world.app, { refreshAt: 0 });
        world.keeper.put(id, old);
        const oldRenewal = holdRenewal(world, old);
        yield* Effect.forkChild(call("echo"));
        yield* until(oldRenewal.isAsked);
        yield* (yield* RemoteApps).disconnect(connection);
        world.keeper.put(id, signedInTo(world.app, { refreshAt: 0 }));
        world.keeper.control.failsToSave = true;
        assert.strictEqual(errorOf(yield* call("echo")), "unavailable");
        const newest = [...world.app.state.refreshTokens].at(-1);
        oldRenewal.answer();
        yield* until(() => world.app.state.revoked.includes("late"));
        world.keeper.control.failsToSave = false;
        assert.strictEqual(errorOf(yield* call("echo")), "answered");
        assert.notInclude(world.app.state.revoked, newest);
        assert.strictEqual(world.keeper.kept.get(id)?.oauth?.refreshToken, newest);
        assert.strictEqual(world.app.count("POST /token"), 2);
      }),
    ),
  );

  it.live("begins no renewal and no session for a call that was already stopped", () =>
    run((world) =>
      Effect.gen(function* () {
        const signal = AbortSignal.abort();
        const old = signedInTo(world.app, { refreshAt: 0 });
        world.keeper.put(id, old);
        assert.strictEqual(errorOf(yield* call("echo", "write", { signal })), "expired");
        yield* Effect.sleep(50);
        assert.deepStrictEqual(world.app.state.requests, []);

        world.keeper.put(id, signedInTo(world.app));
        yield* call("echo");
        world.keeper.put(id, old);
        const sent = world.app.count("POST /mcp");
        assert.strictEqual(errorOf(yield* call("echo", "write", { signal })), "expired");
        yield* Effect.sleep(50);
        assert.strictEqual(world.app.count("POST /token"), 0);
        assert.strictEqual(world.app.count("POST /mcp"), sent);
        assert.deepStrictEqual(world.keeper.kept.get(id), old);
      }),
    ),
  );

  it.live("drops tokens that arrive after a disconnect, and has the app forget them", () =>
    run((world) =>
      Effect.gen(function* () {
        const apps = yield* RemoteApps;
        world.keeper.put(id, signedInTo(world.app, { refreshAt: 0 }));
        world.keeper.control.saveDelayMs = 100;
        const calling = yield* Effect.forkChild(call("echo"));
        yield* until(() => world.app.count("POST /token") === 1);
        yield* apps.disconnect(connection);
        yield* Fiber.join(calling);
        const [fresh = ""] = world.app.state.refreshTokens;
        yield* until(() => world.app.state.revoked.includes(fresh));
        assert.strictEqual(world.keeper.kept.size, 0);
        assert.deepStrictEqual(world.app.state.calls, []);
      }),
    ),
  );
});

const signedInWorld = <A, E>(
  use: (world: RemoteAppsWorld) => Effect.Effect<A, E, RemoteApps | SignInKeeper>,
) =>
  run((world) => {
    world.keeper.put(id, signedInTo(world.app));
    return use(world);
  });

describe("calling a tool", () => {
  it.live("passes the app's answer on, and answers what the app asks in between", () =>
    signedInWorld((world) =>
      Effect.gen(function* () {
        assert.deepStrictEqual(yield* call("echo"), {
          ok: true,
          content: [{ type: "text", text: '{"word":"hello"}' }],
          isError: false,
        });
        assert.deepStrictEqual(yield* call("stream"), {
          ok: true,
          content: [{ type: "text", text: "streamed" }],
          isError: false,
        });
        yield* until(() => world.app.state.pingReplies === 1);
        assert.deepStrictEqual(yield* call("rpc_error"), {
          ok: true,
          content: [{ type: "text", text: "The board is locked." }],
          isError: true,
        });
        assert.deepStrictEqual(yield* call("odd_output"), {
          ok: true,
          content: [],
          structuredContent: { any: "thing" },
          isError: true,
        });
      }),
    ),
  );

  it.live.each([
    ["drop", "write", 1],
    ["drop", "delete", 1],
    ["drop", "read", 2],
    ["drop_stream", "write", 1],
    ["drop_stream", "read", 2],
    ["broken", "write", 1],
  ] as const)(
    "sends %s of the %s group %i time(s) when the answer is lost",
    ([tool, group, sent]) =>
      signedInWorld((world) =>
        Effect.gen(function* () {
          assert.strictEqual(errorOf(yield* call(tool, group)), "outcome_unknown");
          // Longer than the SDK would wait before it resumed a stream.
          yield* Effect.sleep(tool === "drop_stream" ? 1_300 : 50);
          assert.strictEqual(world.app.state.calls.length, sent);
          // The one GET is the stream of notices, opened with the session.
          assert.isAtMost(world.app.count("GET /mcp"), 1);
        }),
      ),
  );

  it.live("renews and sends again after a 401, but only once", () =>
    signedInWorld((world) =>
      Effect.gen(function* () {
        yield* call("echo");
        world.app.state.accessTokens.clear();
        assert.strictEqual(errorOf(yield* call("echo")), "answered");
        assert.strictEqual(world.app.count("POST /token"), 1);
        assert.strictEqual(world.app.state.calls.length, 2);

        let refusals = 0;
        world.app.state.intercept = (_request, response, body) => {
          if (!body.includes("tools/call")) return false;
          refusals += 1;
          response.writeHead(401).end();
          return true;
        };
        assert.strictEqual(errorOf(yield* call("echo")), "signed_out");
        assert.strictEqual(refusals, 2);
      }),
    ),
  );

  it.live("uses a token that can't be renewed until the app refuses it", () =>
    run((world) =>
      Effect.gen(function* () {
        world.keeper.put(id, signedInTo(world.app, { refreshToken: null, refreshAt: 0 }));
        assert.strictEqual(errorOf(yield* call("echo")), "answered");
        world.app.state.accessTokens.clear();
        assert.strictEqual(errorOf(yield* call("echo")), "signed_out");
        assert.strictEqual(world.app.count("POST /token"), 0);
      }),
    ),
  );

  it.live("keeps the outcome unknown when sending a lost read again was refused", () =>
    signedInWorld((world) =>
      Effect.gen(function* () {
        let sent = 0;
        world.app.state.intercept = (_request, response, body) => {
          if (!body.includes("tools/call")) return false;
          sent += 1;
          if (sent === 1) response.destroy();
          else response.writeHead(403).end();
          return true;
        };
        assert.strictEqual(errorOf(yield* call("echo", "read")), "outcome_unknown");
        assert.strictEqual(sent, 2);
      }),
    ),
  );

  it.live("says that nothing was done when the app refused or was not reached", () =>
    signedInWorld((world) =>
      Effect.gen(function* () {
        assert.strictEqual(errorOf(yield* call("forbidden")), "not_allowed");
        yield* Effect.promise(() => world.app.close());
        assert.strictEqual(errorOf(yield* call("echo", "read")), "unavailable");
      }),
    ),
  );

  it.live("starts a new session after the app ended the old one", () =>
    signedInWorld((world) =>
      Effect.gen(function* () {
        yield* call("echo");
        world.app.state.sessions.clear();
        assert.strictEqual(errorOf(yield* call("echo")), "unavailable");
        assert.strictEqual(errorOf(yield* call("echo")), "answered");
        world.app.state.sessions.clear();
        assert.strictEqual(errorOf(yield* call("echo", "read")), "answered");
        assert.strictEqual(world.app.state.calls.length, 3);
      }),
    ),
  );

  it.live("stops waiting on an abort or a timeout, and tells the app", () =>
    signedInWorld((world) =>
      Effect.gen(function* () {
        const before = AbortSignal.abort();
        assert.strictEqual(errorOf(yield* call("echo", "write", { signal: before })), "expired");
        assert.deepStrictEqual(world.app.state.calls, []);

        const stop = new AbortController();
        const calling = yield* Effect.forkChild(call("hang", "read", { signal: stop.signal }));
        yield* until(() => world.app.state.calls.length === 1);
        stop.abort();
        assert.strictEqual(errorOf(yield* Fiber.join(calling)), "outcome_unknown");
        yield* until(() => world.app.state.cancelled.length === 1);

        assert.strictEqual(
          errorOf(yield* call("hang", "read", { timeoutMs: 100 })),
          "outcome_unknown",
        );
        assert.strictEqual(world.app.state.calls.length, 2);
      }),
    ),
  );

  it.live("takes no answer or arguments over the limit", () =>
    signedInWorld((world) =>
      Effect.gen(function* () {
        assert.strictEqual(errorOf(yield* call("huge", "read")), "limit_exceeded");
        assert.strictEqual(errorOf(yield* call("huge", "write")), "outcome_unknown");
        const word = "x".repeat(1024 * 1024);
        const tooMuch = yield* call("echo", "write", { arguments: { word } });
        assert.strictEqual(errorOf(tooMuch), "limit_exceeded");
        assert.deepStrictEqual(world.app.state.calls, ["huge", "huge"]);
      }),
    ),
  );

  it.live.each([307, 308])("sends a write once when the app answers %i", (status) =>
    signedInWorld((world) =>
      Effect.gen(function* () {
        yield* call("echo");
        let sent = 0;
        world.app.state.intercept = (_request, response, body) => {
          if (!body.includes("tools/call")) return false;
          sent += 1;
          response.writeHead(status, { location: "/mcp?again" }).end();
          return true;
        };
        assert.strictEqual(errorOf(yield* call("echo")), "not_allowed");
        assert.strictEqual(sent, 1);
      }),
    ),
  );

  it.live("gives up on a handshake that never ends, and begins anew", () =>
    run(
      (world) =>
        Effect.gen(function* () {
          world.keeper.put(id, signedInTo(world.app));
          world.app.state.intercept = (_request, _response, body) =>
            body.includes("notifications/initialized");
          assert.strictEqual(
            errorOf(yield* call("echo", "write", { timeoutMs: 3_000 })),
            "unavailable",
          );
          world.app.state.intercept = undefined;
          assert.strictEqual(errorOf(yield* call("echo")), "answered");
        }),
      { requestTimeoutMs: 200 },
    ),
  );

  it.live("answers only a few of an app's questions at once, and none once stopped", () =>
    signedInWorld((world) =>
      Effect.gen(function* () {
        let replies = 0;
        let ended = 0;
        world.app.state.intercept = (request, _response, body) => {
          if (!body.includes('"result"')) return false;
          replies += 1;
          request.socket.once("close", () => (ended += 1));
          return true;
        };
        const stop = new AbortController();
        const calling = yield* Effect.forkChild(call("nag", "write", { signal: stop.signal }));
        yield* until(() => replies === 4);
        yield* Effect.sleep(100);
        assert.strictEqual(replies, 4);
        stop.abort();
        assert.strictEqual(errorOf(yield* Fiber.join(calling)), "outcome_unknown");
        // Well before a reply would give up by itself.
        yield* Effect.sleep(500);
        assert.strictEqual(ended, 4);
        assert.strictEqual(replies, 4);
      }),
    ),
  );

  it.live("sends nothing with another sign-in than the call was let through for", () =>
    signedInWorld((world) =>
      Effect.gen(function* () {
        const kept = world.keeper.kept.get(id);
        assert.isDefined(kept ?? undefined);
        if (!kept?.oauth) return;
        const { signInId } = kept;
        assert.strictEqual(errorOf(yield* call("echo", "write", { signInId })), "answered");
        // Renewed, it is the same one.
        world.app.state.accessTokens.clear();
        assert.strictEqual(errorOf(yield* call("echo", "write", { signInId })), "answered");
        assert.strictEqual(world.keeper.kept.get(id)?.signInId, signInId);
        assert.strictEqual(world.app.count("POST /token"), 1);
        assert.strictEqual(world.app.state.sessions.size, 1);
        // Replaced, with the session of the old one still open.
        world.keeper.put(id, signedInTo(world.app));
        assert.strictEqual(errorOf(yield* call("echo", "write", { signInId })), "expired");
        assert.lengthOf(world.app.state.calls, 2);
      }),
    ),
  );

  it.live("opens another session for another sign-in, and ends only the old one's", () =>
    signedInWorld((world) =>
      Effect.gen(function* () {
        const apps = yield* RemoteApps;
        const { sessions, calls } = world.app.state;
        const old = yield* Effect.forkChild(call("hang"));
        yield* until(() => calls.length === 1);
        assert.strictEqual(
          (yield* apps.listTools(connection)).signInId,
          world.keeper.kept.get(id)?.signInId,
        );
        assert.strictEqual(sessions.size, 1);

        const next = signedInTo(world.app);
        world.keeper.put(id, next);
        const { signInId } = next;
        assert.strictEqual(errorOf(yield* call("echo", "write", { signInId })), "answered");
        assert.strictEqual(sessions.size, 2);
        assert.strictEqual(errorOf(yield* Fiber.join(old)), "outcome_unknown");
        assert.strictEqual((yield* apps.listTools(connection)).signInId, signInId);

        // The end of the old one may come only now, and is none of the new one's business.
        const underWay = yield* Effect.forkChild(
          call("hang", "write", { signInId, timeoutMs: 400 }),
        );
        yield* until(() => calls.length === 3);
        yield* apps.stop(connection, signInId);
        yield* Effect.sleep(50);
        assert.isUndefined(underWay.pollUnsafe());
        assert.strictEqual(errorOf(yield* call("echo", "write", { signInId })), "answered");
        assert.strictEqual(sessions.size, 2);
        yield* apps.stop(connection, "another");
        assert.strictEqual(errorOf(yield* Fiber.join(underWay)), "outcome_unknown");
        yield* call("echo");
        assert.strictEqual(sessions.size, 3);
      }),
    ),
  );

  it.live("sends no read again once its sign-in was ended, though it is still there", () =>
    signedInWorld((world) =>
      Effect.gen(function* () {
        const apps = yield* RemoteApps;
        const reading = yield* Effect.forkChild(call("hang", "read", { timeoutMs: 1_000 }));
        yield* until(() => world.app.state.calls.length === 1);
        yield* apps.stop(connection, "another");
        assert.strictEqual(errorOf(yield* Fiber.join(reading)), "outcome_unknown");
        assert.lengthOf(world.app.state.calls, 1);
        assert.strictEqual(world.app.state.sessions.size, 1);
      }),
    ),
  );

  it.live.each(["the call that finds out", "a later list"] as const)(
    "closes the session of a sign-in that the app ended, with %s",
    (how) =>
      signedInWorld((world) =>
        Effect.gen(function* () {
          const apps = yield* RemoteApps;
          let open = 0;
          world.app.state.intercept = (request, response) => {
            if (request.method === "GET" && request.url === "/mcp") {
              open += 1;
              response.once("close", () => (open -= 1));
            }
            return false;
          };
          const atTheApp = yield* Effect.forkChild(call("hang", "write", { timeoutMs: 1_000 }));
          yield* until(() => open === 1 && world.app.state.calls.length === 1);
          if (how === "a later list") {
            world.keeper.put(id, null);
            assert.strictEqual(yield* reasonOf(apps.listTools(connection)), "signed_out");
          } else {
            world.app.state.accessTokens.clear();
            world.app.state.refreshTokens.clear();
            assert.strictEqual(errorOf(yield* call("echo")), "signed_out");
          }
          yield* until(() => open === 0);
          // What the app had taken already may still be answered.
          assert.isUndefined(atTheApp.pollUnsafe());

          world.keeper.put(id, signedInTo(world.app));
          assert.strictEqual(errorOf(yield* call("echo")), "answered");
          yield* until(() => open === 1);
          assert.strictEqual(world.app.state.sessions.size, 2);
          assert.strictEqual(errorOf(yield* Fiber.join(atTheApp)), "outcome_unknown");
        }),
      ),
  );

  it.live("keeps no session that opens as the app is signed out and its caller leaves", () =>
    signedInWorld((world) =>
      Effect.gen(function* () {
        const leaving = new AbortController();
        let open = 0;
        let isCleared = false;
        world.app.state.intercept = (request, response, body) => {
          if (request.method === "GET" && request.url === "/mcp") {
            open += 1;
            response.once("close", () => (open -= 1));
          }
          if (body.includes("notifications/initialized")) {
            // The next to read is the stream of notices, which still gets the token.
            world.keeper.control.onRead = () => {
              world.keeper.control.onRead = undefined;
              leaving.abort();
              queueMicrotask(() => {
                world.keeper.put(id, null);
                isCleared = true;
              });
              return undefined;
            };
          }
          return false;
        };
        const response = yield* call("echo", "write", { signal: leaving.signal });
        assert.strictEqual(errorOf(response), "expired");
        yield* until(() => isCleared);
        yield* Effect.sleep(200);
        assert.strictEqual(open, 0);
        assert.lengthOf(world.app.state.calls, 0);
      }),
    ),
  );

  it.live("closes a session that opened while a list found the app signed out", () =>
    signedInWorld((world) =>
      Effect.gen(function* () {
        const apps = yield* RemoteApps;
        const look = Promise.withResolvers<void>();
        let open = 0;
        let isLooking = false;
        world.app.state.intercept = (request, response) => {
          if (request.method === "GET" && request.url === "/mcp") {
            open += 1;
            response.once("close", () => (open -= 1));
          }
          return false;
        };
        world.keeper.control.onRead = () => {
          world.keeper.control.onRead = undefined;
          isLooking = true;
          return look.promise;
        };
        const listing = yield* Effect.forkChild(reasonOf(apps.listTools(connection)));
        yield* until(() => isLooking);
        assert.strictEqual(errorOf(yield* call("echo")), "answered");
        yield* until(() => open === 1);
        world.keeper.put(id, null);
        look.resolve();
        assert.strictEqual(yield* Fiber.join(listing), "signed_out");
        yield* until(() => open === 0);
      }),
    ),
  );

  it.live("lists anew when another sign-in comes during a list", () =>
    signedInWorld((world) =>
      Effect.gen(function* () {
        const apps = yield* RemoteApps;
        let isListing = false;
        world.app.state.intercept = (_request, _response, body) => {
          const isFirst = !isListing && body.includes("tools/list");
          isListing ||= isFirst;
          return isFirst;
        };
        const listing = yield* Effect.forkChild(apps.listTools(connection));
        yield* until(() => isListing);
        const next = signedInTo(world.app);
        world.keeper.put(id, next);
        yield* apps.stop(connection, next.signInId);
        assert.strictEqual((yield* Fiber.join(listing)).signInId, next.signInId);
      }),
    ),
  );

  it.live("gives a call no token of a sign-in that came while it waited for a renewal", () =>
    signedInWorld((world) =>
      Effect.gen(function* () {
        // So that only the calls themselves wait for the renewal.
        yield* call("echo");
        const kept = world.keeper.kept.get(id);
        assert.isDefined(kept?.oauth ?? undefined);
        if (!kept?.oauth) return;
        const old = { ...kept, oauth: { ...kept.oauth, refreshAt: 0 } };
        world.keeper.put(id, old);
        const renewal = holdRenewal(world, old);
        const renewing = yield* Effect.forkChild(call("echo"));
        yield* until(renewal.isAsked);
        const waiting = yield* Effect.forkChild(call("echo"));
        yield* Effect.sleep(50);
        world.keeper.put(id, signedInTo(world.app));
        renewal.answer();
        assert.strictEqual(errorOf(yield* Fiber.join(waiting)), "expired");
        assert.strictEqual(errorOf(yield* Fiber.join(renewing)), "expired");
        assert.lengthOf(world.app.state.calls, 1);
      }),
    ),
  );

  it.live("asks whether a call may still leave, each time it would", () =>
    signedInWorld((world) =>
      Effect.gen(function* () {
        assert.strictEqual(
          errorOf(yield* call("echo", "write", { mayLeave: () => false })),
          "expired",
        );
        world.app.state.accessTokens.clear();
        let asked = 0;
        const mayLeave = () => {
          asked += 1;
          return asked === 1;
        };
        // It is refused, and a change comes while the sign-in is renewed.
        assert.strictEqual(errorOf(yield* call("echo", "write", { mayLeave })), "expired");
        assert.strictEqual(asked, 2);
        assert.deepStrictEqual(world.app.state.calls, []);
        // Or the app has ended the session, and the change comes while another one opens.
        world.app.state.sessions.clear();
        asked = 0;
        assert.strictEqual(errorOf(yield* call("echo", "read", { mayLeave })), "expired");
        assert.strictEqual(asked, 2);
        assert.deepStrictEqual(world.app.state.calls, []);
        assert.strictEqual(
          errorOf(yield* call("echo", "write", { mayLeave: () => true })),
          "answered",
        );
      }),
    ),
  );

  it.live("renews nothing to tell the app of a cancel", () =>
    signedInWorld((world) =>
      Effect.gen(function* () {
        const stop = new AbortController();
        const calling = yield* Effect.forkChild(call("hang", "write", { signal: stop.signal }));
        yield* until(() => world.app.state.calls.length === 1);
        const kept = world.keeper.kept.get(id);
        assert.isDefined(kept?.oauth ?? undefined);
        if (kept?.oauth) {
          world.keeper.put(id, { ...kept, oauth: { ...kept.oauth, refreshAt: 0 } });
        }
        stop.abort();
        yield* Fiber.join(calling);
        yield* until(() => world.app.state.cancelled.length === 1);
        assert.strictEqual(world.app.count("POST /token"), 0);
      }),
    ),
  );

  it.live("reads headers whatever their case", () =>
    signedInWorld((world) =>
      Effect.gen(function* () {
        yield* call("echo");
        world.app.state.intercept = (_request, response, body) => {
          if (!body.includes("tools/call")) return false;
          const callId = /"id":"([^"]+)"/.exec(body)?.[1];
          response.writeHead(200, {
            "content-type": "Text/Event-Stream ; charset=utf-8",
            "content-encoding": "Identity",
          });
          const result = { content: [{ type: "text", text: "late" }] };
          setTimeout(
            () =>
              response.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: callId, result })}\n\n`),
            50,
          );
          return true;
        };
        assert.strictEqual(errorOf(yield* call("echo")), "answered");
      }),
    ),
  );

  it.live("takes the sign-in to no other origin", () =>
    signedInWorld((world) =>
      Effect.gen(function* () {
        yield* call("echo");
        const other = yield* Effect.promise(() => makeRemoteAppsWorld());
        let sent = 0;
        world.app.state.intercept = (_request, response, body) => {
          if (!body.includes("tools/call")) return false;
          sent += 1;
          response.writeHead(307, { location: other.app.serverUrl }).end();
          return true;
        };
        const response = yield* call("echo");
        yield* Effect.promise(() => other.app.close());
        assert.strictEqual(errorOf(response), "not_allowed");
        assert.strictEqual(sent, 1);
        assert.deepStrictEqual(other.app.state.requests, []);
      }),
    ),
  );
});

const names = (count: number, from = 0) =>
  Array.from({ length: count }, (_, index) => `tool_${from + index}`);

describe("listing tools", () => {
  it.live("reads every page, up to 500 tools", () =>
    run((world) =>
      Effect.gen(function* () {
        const apps = yield* RemoteApps;
        world.keeper.put(id, signedInTo(world.app));
        world.app.state.toolPages = [names(200), names(200, 200), names(100, 400)];
        const { tools, leftOut } = yield* apps.listTools(connection);
        assert.strictEqual(tools.length, 500);
        assert.strictEqual(leftOut, 0);
        assert.deepStrictEqual(tools[499], {
          name: "tool_499",
          title: "tool_499",
          description: "About tool_499",
          inputSchema: { type: "object" },
          group: "delete",
        });
        world.app.state.toolPages.push(["one_more"]);
        assert.strictEqual(yield* reasonOf(apps.listTools(connection)), "too_many_tools");
        world.app.state.toolPages = [["same", "same", "x".repeat(129), "__proto__"]];
        assert.strictEqual((yield* apps.listTools(connection)).leftOut, 3);
      }),
    ),
  );

  it.live("classifies tools from MCP annotations with safe defaults when omitted", () =>
    run((world) =>
      Effect.gen(function* () {
        const apps = yield* RemoteApps;
        world.keeper.put(id, signedInTo(world.app));
        world.app.state.toolPages = [["ro", "wr", "del", "plain"]];
        world.app.state.toolAnnotations.set("ro", { readOnlyHint: true });
        world.app.state.toolAnnotations.set("wr", { readOnlyHint: false, destructiveHint: false });
        world.app.state.toolAnnotations.set("del", { readOnlyHint: false, destructiveHint: true });
        const { tools } = yield* apps.listTools(connection);
        assert.deepStrictEqual(
          tools.map(({ name, group }) => [name, group]),
          [
            ["ro", "read"],
            ["wr", "write"],
            ["del", "delete"],
            ["plain", "delete"],
          ],
        );
      }),
    ),
  );

  it.live.each([
    [{ name: "fernhill-mcp" }, "fernhill-mcp"],
    [{ name: "fernhill-mcp", title: " Fern\u0000\n hill\u202e " }, "Fern hill"],
    [{ name: "🌿".repeat(101) }, "🌿".repeat(100)],
    [{ name: "\u200b\t" }, null],
    [{ name: "fernhill-mcp", title: "" }, "fernhill-mcp"],
    [{ name: "fernhill-mcp", title: " \u200b " }, "fernhill-mcp"],
    [{ name: "Fern \u200b hill" }, "Fern hill"],
  ] as const)("says what the app calls itself (case %#)", ([serverInfo, appName]) =>
    run((world) =>
      Effect.gen(function* () {
        const apps = yield* RemoteApps;
        world.app.state.serverInfo = { version: "1", ...serverInfo };
        world.keeper.put(id, signedInTo(world.app));
        assert.strictEqual((yield* apps.listTools(connection)).appName, appName);
      }),
    ),
  );

  it.live("hears that the tools changed", () =>
    run((world) =>
      Effect.gen(function* () {
        const apps = yield* RemoteApps;
        world.keeper.put(id, signedInTo(world.app));
        yield* apps.listTools(connection);
        yield* until(() => world.app.count("GET /mcp") === 1);
        world.app.sayToolsChanged();
        yield* until(() => world.changed.length === 1);
        assert.deepStrictEqual(world.changed, [id]);
      }),
    ),
  );
});

it("keeps no session that was closed as its handshake ended", async () => {
  const stop = new AbortController();
  const opening = openMcpSession({
    serverUrl: "https://app.example/mcp",
    version: "1",
    onToolsChanged: () => {},
    requestTimeoutMs: 5_000,
    signal: stop.signal,
    fetch: (_url, init = {}) => {
      if (init.method === "GET") {
        // The SDK asks for the notices once the last message of the handshake was taken.
        stop.abort();
        return Promise.resolve(new Response(null, { status: 405 }));
      }
      const { id: asked } = decodeAsked(typeof init.body === "string" ? init.body : "{}");
      return Promise.resolve(
        asked === undefined
          ? new Response(null, { status: 202 })
          : Response.json({
              jsonrpc: "2.0",
              id: asked,
              result: {
                protocolVersion: "2025-06-18",
                capabilities: {},
                serverInfo: { name: "Fake", version: "1" },
              },
            }),
      );
    },
  });
  const ended = await opening.then(
    () => "open",
    () => "stopped",
  );
  assert.strictEqual(ended, "stopped");
});

it.live("hears of changed tools with the answer to a call too, once for several", () =>
  signedInWorld((world) =>
    Effect.gen(function* () {
      assert.strictEqual(errorOf(yield* call("rename")), "answered");
      yield* until(() => world.changed.length > 0);
      yield* Effect.sleep(400);
      assert.deepStrictEqual(world.changed, [id]);
    }),
  ),
);

describe("stopping and revoking", () => {
  it.live.each(["stop", "disconnect"] as const)("opens nothing anew on a %s during a list", (how) =>
    signedInWorld((world) =>
      Effect.gen(function* () {
        const apps = yield* RemoteApps;
        let open = 0;
        let isListing = false;
        world.app.state.intercept = (request, response, body) => {
          if (request.method === "GET" && request.url === "/mcp") {
            open += 1;
            response.once("close", () => (open -= 1));
          }
          isListing ||= body.includes("tools/list");
          return body.includes("tools/list");
        };
        yield* call("echo");
        yield* until(() => open === 1);
        const listing = yield* Effect.forkChild(reasonOf(apps.listTools(connection)));
        yield* until(() => isListing);
        yield* apps[how](connection);
        assert.strictEqual(yield* Fiber.join(listing), "unreachable");
        yield* until(() => open === 0);
        yield* Effect.sleep(50);
        assert.strictEqual(open, 0);
        assert.strictEqual(world.app.state.sessions.size, 1);
      }),
    ),
  );

  it.live("has the app forget the sign-in that a new one replaces, once that is saved", () =>
    signedInWorld((world) =>
      Effect.gen(function* () {
        const old = world.keeper.kept.get(id)?.oauth?.refreshToken;
        assert.isString(old);
        world.keeper.control.failsToSave = true;
        assert.strictEqual(yield* reasonOf(signIn(world)), "not_kept");
        // The one that was not saved is of no use to anyone.
        yield* until(() => world.app.state.revoked.length === 1);
        yield* Effect.sleep(50);
        assert.notInclude(world.app.state.revoked, old);
        assert.strictEqual(errorOf(yield* call("echo")), "answered");

        world.keeper.control.failsToSave = false;
        yield* signIn(world);
        yield* until(() => world.app.state.revoked.length === 2);
        assert.strictEqual(world.app.state.revoked[1], old);
        assert.strictEqual(errorOf(yield* call("echo")), "answered");
      }),
    ),
  );

  it.live("does not have the app forget a token that the new sign-in got again", () =>
    signedInWorld((world) =>
      Effect.gen(function* () {
        const old = world.keeper.kept.get(id)?.oauth;
        world.app.state.intercept = (request, response) => {
          if (request.url !== "/token") return false;
          response.writeHead(200, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              access_token: "new",
              refresh_token: old?.refreshToken,
              token_type: "Bearer",
            }),
          );
          return true;
        };
        yield* signIn(world);
        assert.strictEqual(world.keeper.kept.get(id)?.oauth?.accessToken, "new");
        yield* Effect.sleep(100);
        assert.deepStrictEqual(world.app.state.revoked, []);
      }),
    ),
  );

  it.live("leaves a token alone that is still in use, whichever sign-in is lost", () =>
    run((world) =>
      Effect.gen(function* () {
        const shared = signedInTo(world.app, { refreshAt: 0 });
        world.keeper.put(id, shared);
        // This app gives the same refresh token each time.
        const answers: Array<() => void> = [];
        world.app.state.intercept = (request, response) => {
          if (request.url !== "/token") return false;
          answers.push(() => {
            const access = `access-${answers.length}`;
            world.app.state.accessTokens.add(access);
            response.writeHead(200, { "content-type": "application/json" });
            response.end(
              JSON.stringify({
                access_token: access,
                refresh_token: shared.oauth?.refreshToken,
                token_type: "Bearer",
              }),
            );
          });
          return true;
        };
        // A new sign-in that can't be saved, and then a renewal that another sign-in overtook.
        world.keeper.control.failsToSave = true;
        const signingIn = yield* Effect.forkChild(reasonOf(signIn(world)));
        yield* until(() => answers.length === 1);
        answers[0]?.();
        assert.strictEqual(yield* Fiber.join(signingIn), "not_kept");
        world.keeper.control.failsToSave = false;
        const calling = yield* Effect.forkChild(call("echo"));
        yield* until(() => answers.length === 2);
        world.keeper.put(
          id,
          signedInTo(world.app, { refreshToken: shared.oauth?.refreshToken ?? null }),
        );
        answers[1]?.();
        assert.strictEqual(errorOf(yield* Fiber.join(calling)), "expired");
        yield* Effect.sleep(100);
        assert.deepStrictEqual(world.app.state.revoked, []);
      }),
    ),
  );

  it.live("leaves no session open, wherever a call was when the disconnect came", () =>
    run((world) =>
      Effect.gen(function* () {
        const apps = yield* RemoteApps;
        let open = 0;
        world.app.state.intercept = (request, response) => {
          if (request.method === "GET" && request.url === "/mcp") {
            open += 1;
            response.once("close", () => (open -= 1));
          }
          return false;
        };
        const clear = hold(world, "onClear");
        const working: Array<Fiber.Fiber<unknown, unknown>> = [];
        for (let steps = 0; steps < 60; steps += 1) {
          const ref = refOf(`connection-${steps}`);
          const fresh = signedInTo(world.app);
          const { signInId } = fresh;
          world.keeper.put(ref.connectionId, fresh);
          const calling = apps
            .callTool({ connection: ref, signInId, tool: "echo", group: "read", arguments: {} })
            // Lets others go on after each step, so the disconnect comes at every one of them.
            .pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1));
          working.push(yield* Effect.forkChild(calling));
          for (let step = 0; step < steps; step += 1) yield* Effect.yieldNow;
          working.push(yield* Effect.forkChild(apps.disconnect(ref)));
          yield* Effect.yieldNow;
        }
        // Time for a session to open while the sign-ins are still there.
        yield* Effect.sleep(300);
        clear.release();
        yield* Fiber.joinAll(working);
        yield* Effect.sleep(50);
        assert.strictEqual(open, 0);
      }),
    ),
  );

  it.live("says nothing of changed tools once stopped", () =>
    signedInWorld((world) =>
      Effect.gen(function* () {
        const apps = yield* RemoteApps;
        let tell: (() => void) | undefined;
        world.app.state.intercept = (_request, response, body) => {
          if (!body.includes('"slow"')) return false;
          const notice = { jsonrpc: "2.0", method: "notifications/tools/list_changed" };
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.write(": open\n\n");
          tell = () => void response.write(`data: ${JSON.stringify(notice)}\n\n`);
          return true;
        };
        const calling = yield* Effect.forkChild(call("slow"));
        yield* until(() => tell !== undefined);
        yield* Effect.sleep(50);
        // Another call finds the session ended and closes it, while the first still has its stream.
        world.app.state.sessions.clear();
        yield* call("echo");
        tell?.();
        yield* Effect.sleep(50);
        yield* apps.stop(connection);
        yield* Fiber.join(calling);
        yield* Effect.sleep(400);
        assert.deepStrictEqual(world.changed, []);
      }),
    ),
  );

  it.live("ends the session and the calls, and keeps the sign-in", () =>
    signedInWorld((world) =>
      Effect.gen(function* () {
        const apps = yield* RemoteApps;
        const kept = world.keeper.kept.get(id);
        const calling = yield* Effect.forkChild(call("hang"));
        yield* until(() => world.app.state.calls.length === 1);
        yield* apps.stop(connection);
        assert.strictEqual(errorOf(yield* Fiber.join(calling)), "outcome_unknown");
        assert.strictEqual(errorOf(yield* call("echo")), "answered");
        assert.strictEqual(world.app.state.sessions.size, 2);
        assert.strictEqual(world.keeper.kept.get(id), kept);
        assert.deepStrictEqual(world.app.state.revoked, []);
      }),
    ),
  );

  it.live("has the app forget a sign-in that was replaced, and leaves the new one alone", () =>
    signedInWorld((world) =>
      Effect.gen(function* () {
        const apps = yield* RemoteApps;
        const old = signedInTo(world.app);
        const kept = world.keeper.kept.get(id);
        yield* apps.revoke(old);
        yield* until(() => world.app.state.revoked.length === 1);
        assert.deepStrictEqual(world.app.state.revoked, [old.oauth?.refreshToken]);
        assert.strictEqual(world.keeper.kept.get(id), kept);
        yield* apps.revoke({ signInId: "gone", serverUrl: world.app.serverUrl, oauth: null });
        assert.strictEqual(errorOf(yield* call("echo")), "answered");
      }),
    ),
  );
});

describe("disconnecting", () => {
  it.live("leaves all as it was when the sign-in can't be deleted", () =>
    run((world) =>
      Effect.gen(function* () {
        const apps = yield* RemoteApps;
        world.keeper.put(id, signedInTo(world.app, { refreshAt: 0 }));
        world.keeper.control.failsToSave = true;
        assert.strictEqual(errorOf(yield* call("echo")), "unavailable");
        world.keeper.control.failsToClear = true;
        assert.strictEqual((yield* Effect.exit(apps.disconnect(connection)))["_tag"], "Failure");
        yield* Effect.sleep(50);
        assert.deepStrictEqual(world.app.state.revoked, []);
        world.keeper.control.failsToSave = false;
        // With the tokens that waited, as the old refresh token is used up.
        assert.strictEqual(errorOf(yield* call("echo")), "answered");
        assert.strictEqual(world.app.count("POST /token"), 1);
      }),
    ),
  );

  it.live("has the app forget tokens that wait, also when the connection is gone already", () =>
    run((world) =>
      Effect.gen(function* () {
        const apps = yield* RemoteApps;
        world.keeper.put(id, signedInTo(world.app, { refreshAt: 0 }));
        world.keeper.control.failsToSave = true;
        yield* call("echo");
        const [waiting] = world.app.state.refreshTokens;
        world.keeper.remove(id);
        yield* apps.disconnect(connection);
        yield* until(() => world.app.state.revoked.length === 1);
        assert.deepStrictEqual(world.app.state.revoked, [waiting]);
      }),
    ),
  );

  it.live("lets nothing begin on a connection that is being disconnected", () =>
    signedInWorld((world) =>
      Effect.gen(function* () {
        const apps = yield* RemoteApps;
        const clear = hold(world, "onClear");
        world.keeper.control.failsToClear = true;
        const first = yield* Effect.forkChild(Effect.exit(apps.disconnect(connection)));
        yield* until(clear.isReached);
        // A second one waits for the first, and both have to be over.
        const second = yield* Effect.forkChild(Effect.exit(apps.disconnect(connection)));
        assert.strictEqual(errorOf(yield* call("echo")), "signed_out");
        assert.strictEqual(yield* reasonOf(apps.listTools(connection)), "signed_out");
        assert.strictEqual(yield* reasonOf(signIn(world)), "replaced");
        assert.deepStrictEqual(world.app.state.requests, []);
        clear.release();
        yield* Fiber.join(first);
        yield* Fiber.join(second);
        assert.strictEqual(errorOf(yield* call("echo")), "answered");
      }),
    ),
  );

  it.live("has the app forget tokens that arrive while the sign-in is being deleted", () =>
    run((world) =>
      Effect.gen(function* () {
        const apps = yield* RemoteApps;
        const old = signedInTo(world.app, { refreshAt: 0 });
        world.keeper.put(id, old);
        const renewal = holdRenewal(world, old);
        const clear = hold(world, "onClear");
        yield* Effect.forkChild(call("echo"));
        yield* until(renewal.isAsked);
        const disconnecting = yield* Effect.forkChild(apps.disconnect(connection));
        yield* until(clear.isReached);
        renewal.answer();
        yield* Effect.sleep(100);
        clear.release();
        yield* Fiber.join(disconnecting);
        yield* until(() => world.app.state.revoked.includes("late"));
        assert.strictEqual(world.keeper.kept.size, 0);
      }),
    ),
  );

  it.live("has the app forget a new sign-in that is saved as the old one is deleted", () =>
    run((world) =>
      Effect.gen(function* () {
        const apps = yield* RemoteApps;
        const save = hold(world, "onSave");
        const clear = hold(world, "onClear");
        yield* Effect.forkChild(Effect.exit(signIn(world)));
        yield* until(save.isReached);
        const [fresh = ""] = world.app.state.refreshTokens;
        const disconnecting = yield* Effect.forkChild(apps.disconnect(connection));
        yield* Effect.sleep(50);
        save.release();
        yield* until(clear.isReached);
        yield* Effect.sleep(50);
        clear.release();
        yield* Fiber.join(disconnecting);
        yield* until(() => world.app.state.revoked.includes(fresh));
        assert.strictEqual(world.keeper.kept.size, 0);
      }),
    ),
  );

  it.live("saves no sign-in that was still waiting for its turn when the disconnect came", () =>
    run((world) =>
      Effect.gen(function* () {
        const apps = yield* RemoteApps;
        world.onPage = () => Promise.resolve();
        const signingIn = yield* Effect.forkChild(reasonOf(signIn(world)));
        yield* until(() => world.opened.length === 1);
        world.onPage = (page) => fetch(world.app.agreedAnswer(page));
        // Another connection's save takes its time.
        const save = hold(world, "onSave");
        const other = yield* Effect.forkChild(signIn(world, "other"));
        yield* until(save.isReached);
        const [page] = world.opened;
        assert.isDefined(page);
        yield* Effect.promise(() => fetch(world.app.agreedAnswer(page)));
        yield* until(() => world.app.state.refreshTokens.size === 2);
        yield* Effect.sleep(50);
        const disconnecting = yield* Effect.forkChild(apps.disconnect(connection));
        yield* Effect.sleep(50);
        save.release();
        yield* Fiber.join(other);
        yield* Fiber.join(disconnecting);
        assert.strictEqual(yield* Fiber.join(signingIn), "replaced");
        assert.deepStrictEqual([...world.keeper.kept.keys()], ["other"]);
      }),
    ),
  );

  it.live("deletes the sign-in and stops calls, whether or not the app hears of it", () =>
    run((world) =>
      Effect.gen(function* () {
        const apps = yield* RemoteApps;
        for (const isInTrouble of [false, true]) {
          const signedIn = signedInTo(world.app);
          world.keeper.put(id, signedIn);
          const calls = world.app.state.calls.length;
          const calling = yield* Effect.forkChild(call("hang"));
          yield* until(() => world.app.state.calls.length > calls);
          let wasKept = false;
          world.app.state.intercept = (request, response) => {
            if (request.url !== "/revoke") return false;
            wasKept = world.keeper.kept.size > 0;
            if (isInTrouble) response.destroy();
            return isInTrouble;
          };
          const revocations = world.app.count("POST /revoke");
          yield* apps.disconnect(connection);
          assert.strictEqual(world.keeper.kept.size, 0);
          assert.strictEqual(errorOf(yield* Fiber.join(calling)), "outcome_unknown");
          assert.strictEqual(errorOf(yield* call("echo")), "signed_out");
          yield* until(() => world.app.count("POST /revoke") > revocations);
          assert.isFalse(wasKept);
          assert.deepStrictEqual(
            world.app.state.revoked.includes(signedIn.oauth?.refreshToken ?? ""),
            !isInTrouble,
          );
        }
      }),
    ),
  );
});
