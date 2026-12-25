import {
  type AccountsView,
  desktopLinkScheme,
  WorkspaceName,
  type WorkspaceRole,
} from "@zeke/shared";
import {
  workspaceIconContentTypeOf,
  type WorkspaceIconKind,
  workspaceIconOf,
} from "@zeke/shared/workspaceIcons";
import { Clock, Duration, Effect, Layer, Option, Schema } from "effect";
import { Buffer } from "node:buffer";
import {
  Accounts,
  AccountsListener,
  BrowserNotOpened,
  SystemBrowser,
} from "../src/main/accounts/Accounts.ts";
import {
  AccountFile,
  AccountFileFailed,
  AccountStore,
  TokenCipher,
  TokenCipherFailed,
} from "../src/main/accounts/AccountStore.ts";
import { codeChallengeFor } from "../src/main/accounts/pkce.ts";
import { Cache } from "../src/main/cache/Cache.ts";
import { ServerApi } from "../src/main/ServerApi.ts";
import { readSignInCode, type SignInCodeContents } from "../src/main/accounts/signInCode.ts";

/**
 * Stand-ins for Electron, the disk and the server, so the accounts code runs
 * in CI with no display, no keychain, no Google and no network.
 */

export const serverAddress = "http://localhost:1337";
export const scheme = desktopLinkScheme.development;

/**
 * An in-memory accounts file. A test can set `beforeWrite` to hold the
 * next writes until the promise it returns settles, as a slow disk would.
 */
export const makeMemoryFile = (contents?: string) => {
  const file = {
    contents,
    failRead: false,
    failWrite: false,
    failSetAside: false,
    writes: 0,
    setAside: [] as Array<string>,
    beforeWrite: undefined as (() => Promise<void>) | undefined,
  };
  const layer = Layer.succeed(
    AccountFile,
    AccountFile.of({
      read: Effect.suspend(() =>
        file.failRead
          ? Effect.fail(new AccountFileFailed({ operation: "read" }))
          : Effect.succeed(file.contents),
      ),
      write: (text) =>
        Effect.suspend(() => {
          const { beforeWrite } = file;
          return beforeWrite === undefined ? Effect.void : Effect.promise(beforeWrite);
        }).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              if (file.failWrite) {
                return Effect.fail(new AccountFileFailed({ operation: "write" }));
              }
              file.contents = text;
              file.writes += 1;
              return Effect.void;
            }),
          ),
        ),
      setAside: Effect.suspend(() => {
        if (file.failSetAside) {
          return Effect.fail(new AccountFileFailed({ operation: "set-aside" }));
        }
        if (file.contents !== undefined) file.setAside.push(file.contents);
        file.contents = undefined;
        return Effect.void;
      }),
    }),
  );
  return Object.assign(file, { layer });
};

export type MemoryFile = ReturnType<typeof makeMemoryFile>;

const sealedPrefix = "sealed:";

/**
 * A cipher that only pretends: base64 of a prefix and the text, so a test
 * can tell sealed values apart and the plain token never appears in the
 * file. `available: false` is a computer with no keychain. `yieldOnEncrypt`
 * lets other fibers run in the middle of a save, as the real one does.
 */
export const makeTestCipher = (options: { available?: boolean } = {}) => {
  const cipher = {
    available: options.available ?? true,
    reEncrypt: false,
    encryptions: 0,
    yieldOnEncrypt: false,
    /** A token this cipher refuses to encrypt, like a denied keychain. */
    refuseToEncrypt: undefined as string | undefined,
  };
  const layer = Layer.succeed(
    TokenCipher,
    TokenCipher.of({
      isAvailable: Effect.sync(() => cipher.available),
      encrypt: (plainText) =>
        (cipher.yieldOnEncrypt ? Effect.yieldNow : Effect.void).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              if (plainText === cipher.refuseToEncrypt) {
                return Effect.fail(new TokenCipherFailed({ operation: "encrypt" }));
              }
              cipher.encryptions += 1;
              return Effect.succeed(Buffer.from(sealedPrefix + plainText).toString("base64"));
            }),
          ),
        ),
      decrypt: (encrypted) => {
        const text = Buffer.from(encrypted, "base64").toString("utf8");
        return text.startsWith(sealedPrefix)
          ? Effect.succeed({
              plainText: text.slice(sealedPrefix.length),
              shouldReEncrypt: cipher.reEncrypt,
            })
          : Effect.fail(new TokenCipherFailed({ operation: "decrypt" }));
      },
    }),
  );
  return Object.assign(cipher, { layer });
};

export const sealForTest = (plainText: string) =>
  Buffer.from(sealedPrefix + plainText).toString("base64");

export interface TestUser {
  readonly id: string;
  readonly name: string;
  readonly email: string;
}

export const ada: TestUser = {
  id: "adaUserId0000000000000000000000a",
  name: "Ada",
  email: "ada@test.invalid",
};
export const grace: TestUser = {
  id: "graceUserId00000000000000000000g",
  name: "Grace",
  email: "grace@test.invalid",
};

/** The JSON code the sign-in page hands over: base64url with `=` padding. */
export const makeCode = (identifier: string, state: string) => {
  const unpadded = Buffer.from(JSON.stringify({ identifier, state })).toString("base64url");
  return unpadded + "=".repeat((4 - (unpadded.length % 4)) % 4);
};

interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
}

/** A JSON answer from the fake server. */
export const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** A 404 answer with the error `tag`, as the server's "not found" errors are. */
export const notFound = (tag: string) => json(404, { _tag: tag, message: "Not found." });

/** What a code holds, as the link and paste readers hand it to `Accounts`. */
export const contentsOf = (code: string): SignInCodeContents => {
  const contents = readSignInCode(code);
  if (contents === undefined) throw new Error("Not a sign-in code");
  return contents;
};

/** The address of a `fetch` call. */
export const requestUrl = (input: string | URL | Request) =>
  new URL(input instanceof Request ? input.url : input.toString());

/** The body the app sends to exchange a code. */
const ExchangeRequest = Schema.fromJsonString(
  Schema.Struct({ token: Schema.String, state: Schema.String, code_verifier: Schema.String }),
);

/** The body of a workspace create or rename. */
const WorkspaceNameRequest = Schema.fromJsonString(Schema.Struct({ name: WorkspaceName }));

/** A workspace on the fake server, with each member's role. */
export interface FakeWorkspace {
  readonly id: string;
  name: string;
  readonly roles: Map<string, WorkspaceRole>;
  /** Each member's profile, for the members routes (`membersFakes.ts`). */
  readonly people: Map<string, TestUser>;
  /** When a guest's access ends, as an ISO string, for guests that have one. */
  readonly accessEndsAt: Map<string, string>;
  /** Its "Show link previews" switch, answered only once set (a server from before says none). */
  linkPreviews?: boolean;
  /** Its "Keep messages", answered only once set. */
  messageRetention?: string;
  /** Its "Allow public links" switch, answered only once set (a server from before says none). */
  publicDocLinksEnabled?: boolean;
  /** What an estimate answers, else nothing to delete. */
  retentionEstimate?: { messages: number; files: number; bytes: number; capped: boolean };
  /** Its picture with the version that names it, while it has one. */
  icon?: { readonly version: number; readonly kind: WorkspaceIconKind; readonly bytes: Uint8Array };
  /** The last picture version given, which only ever grows. */
  iconVersions?: number;
}

/** Whether `userId` can reach the workspace now: a member, and not a guest whose access ended. */
export const isActiveMember = (workspace: FakeWorkspace, userId: string) => {
  const endsAt = workspace.accessEndsAt.get(userId);
  return workspace.roles.has(userId) && (endsAt === undefined || Date.parse(endsAt) > Date.now());
};

/**
 * A fake Zeke server behind `fetch`, with the behaviour of the real one's
 * routes: the Electron plugin's code exchange (one use, state and PKCE
 * checked), `GET /api/me`, `POST /api/auth/sign-out`, and the workspace
 * routes (list, create, rename by the owner).
 */
export const makeFakeServer = () => {
  const codes = new Map<string, { state: string; codeChallenge: string; user: TestUser }>();
  const sessions = new Map<string, TestUser>();
  const requests: Array<RecordedRequest> = [];
  const workspaces: Array<FakeWorkspace> = [];
  let tokenCount = 0;
  const server = {
    codes,
    sessions,
    requests,
    workspaces,

    /** Adds a workspace with `members`' roles; returns its id. */
    addWorkspace(name: string, members: ReadonlyArray<readonly [TestUser, WorkspaceRole]>) {
      const id = `00000000-0000-4000-8000-${String(workspaces.length + 1).padStart(12, "0")}`;
      workspaces.push({
        id,
        name,
        roles: new Map(members.map(([user, role]) => [user.id, role])),
        people: new Map(members.map(([user]) => [user.id, user])),
        accessEndsAt: new Map(),
      });
      return id;
    },
    /** `unavailable`: answers 503. `down`: the request fails. */
    mode: "up" as "up" | "unavailable" | "down",

    /**
     * What the next change of a workspace's picture answers in place of
     * the route's own answer, once: a refusal the app's own checks cannot
     * see before it sends.
     */
    nextIconAnswer: undefined as { status: number; body: unknown } | undefined,

    /**
     * What the browser does after Google: the page reads `state` and
     * `code_challenge` from the address the app opened, and the plugin
     * issues a code for `user`.
     */
    issueCode(openedAddress: string, user: TestUser) {
      const url = new URL(openedAddress);
      const identifier = `code${String(codes.size).padStart(28, "0")}`;
      codes.set(identifier, {
        state: url.searchParams.get("state") ?? "",
        codeChallenge: url.searchParams.get("code_challenge") ?? "",
        user,
      });
      return makeCode(identifier, url.searchParams.get("state") ?? "");
    },

    /** A session made outside the app, for tests that start signed in. */
    addSession(user: TestUser) {
      tokenCount += 1;
      const token = `session-token-${tokenCount}`;
      sessions.set(token, user);
      return token;
    },
  };

  const answerRequest: typeof globalThis.fetch = async (input, init) => {
    const url = requestUrl(input);
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = typeof init?.body === "string" ? init.body : undefined;
    requests.push({ method: init?.method ?? "GET", path: url.pathname, headers, body });
    if (server.mode === "down") {
      throw new TypeError("fetch failed");
    }
    if (server.mode === "unavailable") {
      return json(503, { _tag: "SignInUnavailable", message: "Not now." });
    }
    const bearer = headers["authorization"]?.replace(/^Bearer /, "");

    if (url.pathname === "/api/auth/electron/token" && init?.method === "POST") {
      const request = Schema.decodeUnknownSync(ExchangeRequest)(body);
      const issued = codes.get(request.token);
      codes.delete(request.token);
      if (issued === undefined) return json(404, { code: "INVALID_TOKEN" });
      if (issued.state !== request.state) return json(400, { code: "STATE_MISMATCH" });
      if (codeChallengeFor(request.code_verifier) !== issued.codeChallenge) {
        return json(400, { code: "INVALID_CODE_VERIFIER" });
      }
      const token = server.addSession(issued.user);
      return json(200, { token, user: { ...issued.user, emailVerified: true, image: null } });
    }
    if (url.pathname === "/api/me" && init?.method === "GET") {
      const user = bearer === undefined ? undefined : sessions.get(bearer);
      if (user === undefined) return json(401, { _tag: "NotSignedIn", message: "Sign in." });
      return json(200, { _tag: "CurrentUser", ...user });
    }
    if (url.pathname === "/api/auth/sign-out" && init?.method === "POST") {
      if (bearer !== undefined) sessions.delete(bearer);
      return json(200, { success: true });
    }
    if (url.pathname.startsWith("/api/workspaces")) {
      const user = bearer === undefined ? undefined : sessions.get(bearer);
      if (user === undefined) return json(401, { _tag: "NotSignedIn", message: "Sign in." });
      return answerWorkspaces(url.pathname, init, user, body, headers);
    }
    return new Response("Not found", { status: 404 });
  };

  const workspaceOf = (workspace: FakeWorkspace, user: TestUser) => ({
    _tag: "Workspace",
    id: workspace.id,
    name: workspace.name,
    role: workspace.roles.get(user.id),
    ...(workspace.linkPreviews === undefined ? {} : { linkPreviews: workspace.linkPreviews }),
    ...(workspace.messageRetention === undefined
      ? {}
      : { messageRetention: workspace.messageRetention }),
    ...(workspace.publicDocLinksEnabled === undefined
      ? {}
      : { publicDocLinksEnabled: workspace.publicDocLinksEnabled }),
    ...(workspace.icon === undefined ? {} : { iconVersion: workspace.icon.version }),
  });

  /** `…/icon`, as `workspaceIconRoutes.ts` answers it. */
  const answerIcon = (
    pathname: string,
    init: RequestInit | undefined,
    user: TestUser,
    headers: Record<string, string>,
  ) => {
    const workspace = workspaces.find(
      (candidate) =>
        pathname === `/api/workspaces/${candidate.id}/icon` && isActiveMember(candidate, user.id),
    );
    if (workspace === undefined) return json(404, { _tag: "WorkspaceNotFound", message: "No." });
    const method = init?.method ?? "GET";
    if (method === "GET") {
      if (workspace.icon === undefined) {
        return json(404, { _tag: "WorkspaceIconNotFound", message: "No picture." });
      }
      return new Response(workspace.icon.bytes.slice(), {
        status: 200,
        headers: {
          "content-type": workspaceIconContentTypeOf(workspace.icon.kind),
          "content-length": String(workspace.icon.bytes.length),
        },
      });
    }
    const runs =
      workspace.roles.get(user.id) === "owner" || workspace.roles.get(user.id) === "admin";
    const answer = server.nextIconAnswer;
    if (answer !== undefined) {
      server.nextIconAnswer = undefined;
      return json(answer.status, answer.body);
    }
    if (method === "PUT") {
      if (headers["content-type"] !== "application/octet-stream") {
        return json(400, { _tag: "InvalidWorkspaceRequest", message: "No." });
      }
      if (!runs) return json(403, { _tag: "WorkspaceActionNotAllowed", message: "No." });
      const bytes = init?.body instanceof Uint8Array ? init.body : new Uint8Array();
      const icon = workspaceIconOf(bytes);
      if ("problem" in icon) {
        return json(400, { _tag: "WorkspaceIconRefused", message: "No.", reason: icon.problem });
      }
      workspace.iconVersions = (workspace.iconVersions ?? 0) + 1;
      workspace.icon = { version: workspace.iconVersions, kind: icon.kind, bytes: bytes.slice() };
      return json(200, workspaceOf(workspace, user));
    }
    if (method === "DELETE") {
      if (headers["content-type"] !== "application/json") {
        return json(400, { _tag: "InvalidWorkspaceRequest", message: "No." });
      }
      if (!runs) return json(403, { _tag: "WorkspaceActionNotAllowed", message: "No." });
      if (workspace.icon !== undefined) {
        workspace.iconVersions = (workspace.iconVersions ?? 0) + 1;
        delete workspace.icon;
      }
      return json(200, workspaceOf(workspace, user));
    }
    return new Response("Not found", { status: 404 });
  };

  const answerWorkspaces = (
    pathname: string,
    init: RequestInit | undefined,
    user: TestUser,
    body: string | undefined,
    headers: Record<string, string>,
  ) => {
    const name = () =>
      headers["content-type"] === "application/json"
        ? Schema.decodeUnknownOption(WorkspaceNameRequest)(body)
        : Option.none();
    if (pathname === "/api/workspaces" && init?.method === "GET") {
      return json(200, {
        _tag: "WorkspaceList",
        workspaces: workspaces
          .filter((workspace) => isActiveMember(workspace, user.id))
          .map((workspace) => workspaceOf(workspace, user)),
      });
    }
    if (pathname === "/api/workspaces" && init?.method === "POST") {
      const request = name();
      if (Option.isNone(request)) return json(400, { _tag: "InvalidWorkspaceRequest" });
      const id = server.addWorkspace(request.value.name, [[user, "owner"]]);
      const created = workspaces.find((workspace) => workspace.id === id);
      return json(200, created === undefined ? {} : workspaceOf(created, user));
    }
    const switched = workspaces.find(
      (candidate) =>
        pathname === `/api/workspaces/${candidate.id}/link-previews` &&
        isActiveMember(candidate, user.id),
    );
    if (init?.method === "PUT" && pathname.endsWith("/link-previews")) {
      if (switched === undefined) return json(404, { _tag: "WorkspaceNotFound" });
      const parsed: unknown = JSON.parse(body ?? "{}");
      const on =
        typeof parsed === "object" && parsed !== null && "on" in parsed ? parsed.on : undefined;
      if (headers["content-type"] !== "application/json" || typeof on !== "boolean") {
        return json(400, { _tag: "InvalidWorkspaceRequest" });
      }
      const role = switched.roles.get(user.id);
      if (role !== "owner" && role !== "admin") {
        return json(403, { _tag: "WorkspaceActionNotAllowed" });
      }
      switched.linkPreviews = on;
      return json(200, workspaceOf(switched, user));
    }
    const retained = workspaces.find(
      (candidate) =>
        pathname.startsWith(`/api/workspaces/${candidate.id}/message-retention`) &&
        isActiveMember(candidate, user.id),
    );
    if (/^\/api\/workspaces\/[^/]+\/message-retention(\/estimate)?$/.test(pathname)) {
      if (retained === undefined) return json(404, { _tag: "WorkspaceNotFound" });
      const role = retained.roles.get(user.id);
      if (pathname.endsWith("/estimate")) {
        return json(200, {
          _tag: "MessageRetentionEstimate",
          ...(retained.retentionEstimate ?? { messages: 0, files: 0, bytes: 0, capped: false }),
        });
      }
      const parsed: unknown = JSON.parse(body ?? "{}");
      const keep =
        typeof parsed === "object" && parsed !== null && "keep" in parsed ? parsed.keep : undefined;
      if (headers["content-type"] !== "application/json" || typeof keep !== "string") {
        return json(400, { _tag: "InvalidWorkspaceRequest" });
      }
      if (role !== "owner" && role !== "admin") {
        return json(403, { _tag: "WorkspaceActionNotAllowed" });
      }
      retained.messageRetention = keep;
      return json(200, workspaceOf(retained, user));
    }
    if (/^\/api\/workspaces\/[^/]+\/icon$/.test(pathname)) {
      return answerIcon(pathname, init, user, headers);
    }
    const workspace = workspaces.find(
      (candidate) =>
        pathname === `/api/workspaces/${candidate.id}` && isActiveMember(candidate, user.id),
    );
    if (init?.method === "PATCH") {
      if (workspace === undefined) return json(404, { _tag: "WorkspaceNotFound" });
      const request = name();
      if (Option.isNone(request)) return json(400, { _tag: "InvalidWorkspaceRequest" });
      if (workspace.roles.get(user.id) !== "owner") {
        return json(403, { _tag: "WorkspaceActionNotAllowed" });
      }
      workspace.name = request.value.name;
      return json(200, workspaceOf(workspace, user));
    }
    if (init?.method === "DELETE") {
      if (workspace === undefined) return json(404, { _tag: "WorkspaceNotFound" });
      if (headers["content-type"] !== "application/json") {
        return json(400, { _tag: "InvalidWorkspaceRequest" });
      }
      const role = workspace.roles.get(user.id);
      if (role !== "owner" && role !== "admin") {
        return json(403, { _tag: "WorkspaceActionNotAllowed" });
      }
      const index = workspaces.indexOf(workspace);
      if (index !== -1) {
        workspaces.splice(index, 1);
      }
      return json(200, {
        _tag: "WorkspaceList",
        workspaces: workspaces
          .filter((candidate) => isActiveMember(candidate, user.id))
          .map((candidate) => workspaceOf(candidate, user)),
      });
    }
    return new Response("Not found", { status: 404 });
  };

  const withAnswer = Object.assign(server, {
    /**
     * Answers each request. A test may wrap it at any time, before or after
     * the app is built: `fetch` below always calls the current one.
     */
    answer: answerRequest,
  });
  const fetch: typeof globalThis.fetch = (input, init) => withAnswer.answer(input, init);
  return Object.assign(withAnswer, { fetch });
};

export type FakeServer = ReturnType<typeof makeFakeServer>;

/** A browser that records what it was asked to open. */
export const makeFakeBrowser = () => {
  const browser = { opened: [] as Array<string>, fail: false };
  const layer = Layer.succeed(
    SystemBrowser,
    SystemBrowser.of({
      open: (url) =>
        Effect.suspend(() => {
          if (browser.fail) return Effect.fail(new BrowserNotOpened());
          browser.opened.push(url);
          return Effect.void;
        }),
    }),
  );
  return Object.assign(browser, { layer });
};

/**
 * Collects every view the window would have been sent. A test can set
 * `pauseWhen` to hold one change in the middle of telling the window,
 * until the returned promise settles, so another change can overtake it.
 */
export const makeFakeListener = () => {
  const views: Array<AccountsView> = [];
  const listener = Object.assign(views, {
    pauseWhen: undefined as ((view: AccountsView) => Promise<void> | undefined) | undefined,
  });
  const layer = Layer.succeed(
    AccountsListener,
    AccountsListener.of({
      changed: (view) =>
        Effect.suspend(() => {
          views.push(view);
          const pause = listener.pauseWhen?.(view);
          return pause === undefined ? Effect.void : Effect.promise(() => pause);
        }),
    }),
  );
  return Object.assign(listener, { layer });
};

export interface TestWorld {
  /** The local cache every service shares: none unless a test passes one. */
  readonly cache: Layer.Layer<Cache>;
  readonly file: MemoryFile;
  readonly cipher: ReturnType<typeof makeTestCipher>;
  readonly server: FakeServer;
  readonly browser: ReturnType<typeof makeFakeBrowser>;
  readonly listener: ReturnType<typeof makeFakeListener>;
}

export const makeWorld = (
  options: { file?: MemoryFile; available?: boolean; cache?: Layer.Layer<Cache> } = {},
): TestWorld => ({
  cache: options.cache ?? Cache.disabled,
  file: options.file ?? makeMemoryFile(),
  cipher: makeTestCipher({ available: options.available ?? true }),
  server: makeFakeServer(),
  browser: makeFakeBrowser(),
  listener: makeFakeListener(),
});

/** The `Accounts` service over a test world, as the app builds it. */
export const accountsLayer = (
  world: TestWorld,
  options: {
    serverAddress?: string | undefined;
    serverProblem?: string;
    lifetime?: Duration.Input;
  } = {},
) => {
  const address = "serverAddress" in options ? options.serverAddress : serverAddress;
  return Accounts.layer({
    build: "development",
    serverAddress: address,
    serverProblem: options.serverProblem,
    pendingSignInLifetime: options.lifetime ?? "10 minutes",
  }).pipe(
    Layer.provide([
      AccountStore.layer.pipe(Layer.provide([world.cipher.layer, world.file.layer])),
      ServerApi.layer({ serverAddress: address, scheme, fetch: world.server.fetch }),
      world.browser.layer,
      world.listener.layer,
    ]),
    // As in the app: the cache sits beside the accounts, under every service.
    Layer.provideMerge(world.cache),
  );
};

/**
 * Holds the requests `fetch` sends to `path` until `release` is called;
 * each then gets the fake server's answer, or fails like a network error
 * when `release("fail")` is used. Only the first `count` such requests are
 * held (all of them by default), and with `token` only those that carry
 * it. It works whenever it is called, because the fake server's `fetch`
 * always goes through `server.answer`.
 */
export const holdRequests = (
  world: TestWorld,
  path: string,
  { count = Number.POSITIVE_INFINITY, token }: { count?: number; token?: string } = {},
) => {
  const answering = world.server.answer;
  const release = Promise.withResolvers<"answer" | "fail">();
  let held = 0;
  world.server.answer = async (input, init) => {
    const bearer = new Headers(init?.headers).get("authorization");
    if (
      requestUrl(input).pathname !== path ||
      held >= count ||
      (token !== undefined && bearer !== `Bearer ${token}`)
    ) {
      return answering(input, init);
    }
    held += 1;
    const how = await release.promise;
    if (how === "fail") {
      throw new TypeError("fetch failed");
    }
    return answering(input, init);
  };
  return {
    release: (how: "answer" | "fail" = "answer") => release.resolve(how),
    held: () => held,
  };
};

/** Lets the fake server's promises and forked fibers run. */
export const settle = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 1)));

/**
 * Follows the pauses that begin on the test clock in what `watch` wraps, so a
 * test moves the clock only once the pause it means to end has `began`. What
 * the window shows can change before the pause that follows it begins.
 */
export const watchPauses = () => {
  const begun: Array<number> = [];
  return {
    watch: <A, E, R>(use: Effect.Effect<A, E, R>) =>
      Effect.clockWith((clock) =>
        Effect.provideService(use, Clock.Clock, {
          // oxlint-disable-next-line typescript/no-misused-spread -- a clock's methods are its own, so a copy keeps them
          ...clock,
          sleep: (duration) => {
            begun.push(Duration.toMillis(duration));
            return clock.sleep(duration);
          },
        }),
      ),
    began: (pause: Duration.Duration) =>
      Effect.gen(function* () {
        const hasBegun = () => begun.includes(Duration.toMillis(pause));
        for (let attempt = 0; attempt < 200 && !hasBegun(); attempt += 1) {
          yield* settle;
        }
        return yield* hasBegun()
          ? Effect.void
          : Effect.die(new Error(`No pause of ${Duration.format(pause)} began`));
      }),
  };
};

/** Waits until the view satisfies `done`, letting background work run. */
export const waitForView = (done: (view: AccountsView) => boolean) =>
  Effect.gen(function* () {
    const accounts = yield* Accounts;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const view = yield* accounts.view;
      if (done(view)) return view;
      yield* settle;
    }
    return yield* Effect.die(new Error("The view never reached the expected state"));
  });
