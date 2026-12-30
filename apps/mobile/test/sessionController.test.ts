import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { createApiClient } from "../src/lib/apiClient.ts";
import { type AppConfig, resolveAppConfig } from "../src/lib/appConfig.ts";
import { createAuthStore, sessionKeyOf } from "../src/lib/authStore.ts";
import { deviceMetaKeys, metaKeys, openCacheDb } from "../src/lib/cacheDb.ts";
import type { LiveServices } from "../src/lib/liveRoom.ts";
import type { BrowserResult } from "../src/lib/signIn.ts";
import type { Doc, Workspace } from "../src/lib/wire.ts";
import { j1Destination, pushNavigationAction } from "../src/state/j1Router.ts";
import type { PushPlatform } from "../src/state/pushController.ts";
import {
  createSessionController,
  type FilePlatform,
  j1StateOf,
  noFilePlatform,
} from "../src/state/sessionController.ts";
import { createWorkspaceSettingsController } from "../src/state/workspaceSettingsController.ts";
import { type AnalyticsClient, createMobileAnalytics } from "../src/lib/analytics.ts";
import { followSessionForAnalytics } from "../src/state/analyticsSession.ts";
import {
  acmeWorkspace,
  ada,
  bram,
  designWorkspace,
  fakeFetch,
  fakePushPlatform,
  fakeSockets,
  inertDocSockets,
  inertLive,
  json,
  memoryStorage,
  nodeCrypto,
  nodeSqliteDriver,
  noWait,
  type RecordedRequest,
  settle,
  signInCodeFor,
  testDeviceToken,
} from "./fakes.ts";
import { cachedDraft, seedDraft, storedDraftText, uuidOf } from "./chatSamples.ts";
import { docIdOf, docOf } from "./docsSamples.ts";

const serverOrigin = "https://work.zeke.so";

/**
 * A server that behaves like ours for the J1 routes: it binds each sign-in
 * code to the page's state and PKCE challenge, as Better Auth's Electron
 * plugin does, and answers per bearer token.
 */
const fakeServer = () => {
  const savedDrafts = new Map<string, unknown>();
  const challenges = new Map<string, { readonly challenge: string; readonly user: typeof ada }>();
  const tokens = new Map<string, typeof ada>();
  const workspacesOf = new Map<string, Array<Workspace>>();
  const invites = new Map<string, { readonly workspace: Workspace; readonly role: "member" }>();
  /** Acme's docs, as every member's list shows them. */
  let acmeDocs: ReadonlyArray<Doc> = [];
  let offline = false;
  let nextUser = ada;
  let sessions = 0;
  /** Each account's analytics choice, by user id: on when missing, as in Postgres. */
  const analyticsChoices = new Map<string, boolean>();
  /** While set, a workspace list answers what it held when asked, once the gate opens. */
  let listGate: Promise<void> | null = null;

  const route = (request: RecordedRequest): Response | Promise<Response> => {
    if (offline) {
      throw new TypeError("Network request failed");
    }
    const path = request.url.slice(serverOrigin.length);
    const body: unknown = request.body === undefined ? undefined : JSON.parse(request.body);
    const fields = new Map<string, string>(
      typeof body === "object" && body !== null
        ? Object.entries(body).flatMap(([key, value]) =>
            typeof value === "string" ? [[key, value] as const] : [],
          )
        : [],
    );
    const user = tokens.get(request.headers["authorization"]?.replace("Bearer ", "") ?? "");
    switch (`${request.method} ${path}`) {
      case "POST /api/auth/electron/token": {
        const bound = challenges.get(`${fields.get("token")}:${fields.get("state")}`);
        if (bound === undefined) {
          return json(404, {});
        }
        const challenge = createHash("sha256")
          .update(fields.get("code_verifier") ?? "")
          .digest("base64url");
        if (challenge !== bound.challenge) {
          return json(400, {});
        }
        challenges.delete(`${fields.get("token")}:${fields.get("state")}`);
        sessions += 1;
        const token = `session-${sessions}`;
        tokens.set(token, bound.user);
        return json(200, { token, user: bound.user });
      }
      case "GET /api/workspaces": {
        if (user === undefined) {
          return json(401, {});
        }
        const answer = {
          _tag: "WorkspaceList",
          workspaces: [...(workspacesOf.get(user.id) ?? [])],
        };
        return listGate === null ? json(200, answer) : listGate.then(() => json(200, answer));
      }
      case "GET /api/me":
        return user === undefined ? json(401, {}) : json(200, { _tag: "CurrentUser", ...user });
      case "POST /api/workspaces": {
        if (user === undefined) {
          return json(401, {});
        }
        const created: Workspace = {
          _tag: "Workspace",
          id: "2d8b0c1a-5e3f-4a7b-9c9d-3e4f5a6b7c8d",
          name: fields.get("name") ?? "",
          role: "owner",
        };
        workspacesOf.set(user.id, [...(workspacesOf.get(user.id) ?? []), created]);
        return json(200, created);
      }
      case "POST /api/invites/preview": {
        const invite = invites.get(fields.get("code") ?? "");
        return invite === undefined
          ? json(404, { _tag: "InviteNotFound", message: "No such invite." })
          : json(200, {
              _tag: "InvitePreview",
              workspaceName: invite.workspace.name,
              role: invite.role,
            });
      }
      case "POST /api/invites/accept": {
        if (user === undefined) {
          return json(401, {});
        }
        const invite = invites.get(fields.get("code") ?? "");
        if (invite === undefined) {
          return json(404, { _tag: "InviteNotFound", message: "No such invite." });
        }
        const own = workspacesOf.get(user.id) ?? [];
        const alreadyMember = own.some(({ id }) => id === invite.workspace.id);
        if (!alreadyMember) {
          workspacesOf.set(user.id, [...own, { ...invite.workspace, role: invite.role }]);
        }
        return json(200, {
          _tag: "AcceptedInvite",
          workspace: { ...invite.workspace, role: invite.role },
          alreadyMember,
        });
      }
      case `PATCH /api/workspaces/${acmeWorkspace.id}`: {
        if (user === undefined) {
          return json(401, {});
        }
        const own = workspacesOf.get(user.id) ?? [];
        const renamed = own.map((item) =>
          item.id === acmeWorkspace.id ? { ...item, name: fields.get("name") ?? "" } : item,
        );
        workspacesOf.set(user.id, renamed);
        return json(
          200,
          renamed.find(({ id }) => id === acmeWorkspace.id),
        );
      }
      case `POST /api/workspaces/${acmeWorkspace.id}/leave`: {
        if (user === undefined) {
          return json(401, {});
        }
        const remaining = (workspacesOf.get(user.id) ?? []).filter(
          ({ id }) => id !== acmeWorkspace.id,
        );
        workspacesOf.set(user.id, remaining);
        return json(200, { _tag: "WorkspaceList", workspaces: remaining });
      }
      case `GET /api/workspaces/${acmeWorkspace.id}/docs?kinds=doc,slides,sheets,whiteboard`:
        return user === undefined
          ? json(401, {})
          : json(200, { _tag: "DocList", docs: acmeDocs, folders: [] });
      case `GET /api/workspaces/${acmeWorkspace.id}/drafts`:
        return user === undefined
          ? json(401, {})
          : json(200, { _tag: "MessageDraftsList", drafts: [...savedDrafts.values()] });
      case "GET /api/me/analytics-preference":
        return user === undefined
          ? json(401, {})
          : json(200, {
              _tag: "AnalyticsPreference",
              enabled: analyticsChoices.get(user.id) ?? true,
            });
      case "PUT /api/me/analytics-preference": {
        if (user === undefined) {
          return json(401, {});
        }
        const enabled =
          typeof body === "object" && body !== null && "enabled" in body && body.enabled === true;
        analyticsChoices.set(user.id, enabled);
        return json(200, { _tag: "AnalyticsPreference", enabled });
      }
      case "POST /api/push/devices?kinds=doc,slides,sheets,whiteboard":
        return user === undefined ? json(401, {}) : json(200, { _tag: "PushDeviceRegistered" });
      case "DELETE /api/push/devices?kinds=doc,slides,sheets,whiteboard":
        return user === undefined ? json(401, {}) : json(200, { _tag: "PushDeviceUnregistered" });
      case "POST /api/auth/sign-out":
        tokens.delete(request.headers["authorization"]?.replace("Bearer ", "") ?? "");
        return json(200, {});
      default: {
        const [, channelId, id] = /\/channels\/([^/]+)\/drafts\/([^/]+)$/.exec(path) ?? [];
        if (id === undefined || user === undefined) {
          return json(404, {});
        }
        const updatedAt = "2026-12-26T10:00:00.000Z";
        savedDrafts.set(id, {
          _tag: "MessageDraft",
          id,
          channelId,
          parentMessageId: null,
          text: fields.get("text"),
          picked: [],
          updatedAt,
        });
        return json(200, { _tag: "MessageDraftSaved", draftId: id, updatedAt });
      }
    }
  };

  /** The browser: the sign-in page with Google, ending at the app's callback link. */
  const browser = (url: string): BrowserResult => {
    const page = new URL(url);
    const state = page.searchParams.get("state") ?? "";
    const identifier = `Ident${challenges.size + sessions + 1}`;
    challenges.set(`${identifier}:${state}`, {
      challenge: page.searchParams.get("code_challenge") ?? "",
      user: nextUser,
    });
    return {
      type: "returned",
      url: `zeke-mobile://auth/callback#token=${signInCodeFor(identifier, state)}`,
    };
  };

  return {
    route,
    browser,
    workspacesOf,
    invites,
    tokens,
    analyticsChoices,
    setAcmeDocs: (docs: ReadonlyArray<Doc>) => {
      acmeDocs = docs;
    },
    setOffline: (value: boolean) => {
      offline = value;
    },
    signInAs: (user: typeof ada) => {
      nextUser = user;
    },
    /** Holds every workspace list until the answer's `open` is called. */
    holdLists: () => {
      let open: (() => void) | undefined;
      listGate = new Promise<void>((resolve) => {
        open = resolve;
      });
      return () => {
        listGate = null;
        open?.();
      };
    },
  };
};

/** A build that can send diagnostics. */
const telemetryConfig: AppConfig = {
  build: "installed",
  scheme: "zeke-mobile",
  bundleId: "so.zeke.mobile",
  serverOrigin,
  telemetry: { projectToken: "phc_testtoken", host: `${serverOrigin}/ingest` },
};

const setup = async (
  options: {
    readonly initialUrl?: string;
    readonly browser?: (url: string) => BrowserResult;
    readonly storage?: ReturnType<typeof memoryStorage>;
    readonly database?: DatabaseSync;
    readonly server?: ReturnType<typeof fakeServer>;
    readonly push?: PushPlatform;
    readonly config?: AppConfig;
    readonly files?: FilePlatform;
    readonly live?: LiveServices;
    readonly openCache?: () => ReturnType<typeof openCacheDb>;
  } = {},
) => {
  const server = options.server ?? fakeServer();
  const storage = options.storage ?? memoryStorage();
  const database = options.database ?? new DatabaseSync(":memory:");
  const { fetch, requests } = fakeFetch(server.route);
  const browserUrls: Array<string> = [];
  let onLink: ((url: string) => void) | undefined;
  const controller = createSessionController({
    config: options.config ?? {
      build: "installed",
      scheme: "zeke-mobile",
      bundleId: "so.zeke.mobile",
      serverOrigin,
    },
    api: createApiClient({
      serverOrigin,
      scheme: options.config?.scheme ?? "zeke-mobile",
      fetch,
      sleep: noWait,
    }),
    authStore: createAuthStore(storage),
    openCache: options.openCache ?? (() => openCacheDb(nodeSqliteDriver(database))),
    crypto: nodeCrypto,
    openAuthSession: (url) => {
      browserUrls.push(url);
      return Promise.resolve((options.browser ?? server.browser)(url));
    },
    links: {
      initialUrl: () => Promise.resolve(options.initialUrl ?? null),
      subscribe: (callback) => {
        onLink = callback;
        return () => {
          onLink = undefined;
        };
      },
    },
    live: options.live ?? inertLive(),
    openDocSocket: inertDocSockets,
    now: () => 1_000_000,
    ...(options.push === undefined ? {} : { push: options.push }),
    ...(options.files === undefined ? {} : { files: options.files }),
  });
  await controller.start();
  const destination = () => j1Destination(j1StateOf(controller.getSnapshot()));
  /** A link from iOS, through the subscription, then waited on. */
  const sendLink = async (url: string) => {
    expect(onLink).toBeDefined();
    await controller.receiveLink(url);
  };
  return { controller, server, storage, database, requests, browserUrls, destination, sendLink };
};

const ignore = () => undefined;

describe("session controller", () => {
  it("keeps the appearance on the phone across launches", async () => {
    const database = new DatabaseSync(":memory:");
    const first = await setup({ database });
    expect(first.controller.getSnapshot().appearance).toBe("system");
    await first.controller.setAppearance("dark");
    expect(first.controller.getSnapshot().appearance).toBe("dark");
    const again = await setup({ database });
    expect(again.controller.getSnapshot().appearance).toBe("dark");
  });

  it("keeps diagnostics off on the phone across launches, Clear local cache and sign-out", async () => {
    const database = new DatabaseSync(":memory:");
    const server = fakeServer();
    const config = telemetryConfig;
    server.workspacesOf.set(ada.id, [acmeWorkspace]);
    const first = await setup({ database, server, config });
    expect(first.controller.getSnapshot().telemetryEnabled).toBe(true);
    await first.controller.signInWithGoogle();
    await settle();
    await first.controller.setTelemetryEnabled(false);
    expect(first.controller.getSnapshot().telemetryEnabled).toBe(false);

    expect(await first.controller.clearLocalCache()).toEqual({ ok: true, value: undefined });
    await first.controller.signOut();

    const again = await setup({ database, server, config });
    expect(again.controller.getSnapshot().telemetryEnabled).toBe(false);
    await again.controller.setTelemetryEnabled(true);
    const third = await setup({ database, server, config });
    expect(third.controller.getSnapshot().telemetryEnabled).toBe(true);
  });

  it("keeps the phone and the account's choice on the server in step", async () => {
    const database = new DatabaseSync(":memory:");
    const server = fakeServer();
    server.workspacesOf.set(ada.id, [acmeWorkspace]);
    const run = await setup({ database, server, config: telemetryConfig });
    await run.controller.signInWithGoogle();
    await settle();
    expect(run.controller.getSnapshot()).toMatchObject({
      telemetryEnabled: true,
      telemetryAccountId: ada.id,
    });
    await run.controller.setTelemetryEnabled(false);
    await settle();
    expect(server.analyticsChoices.get(ada.id)).toBe(false);
    await run.controller.setTelemetryEnabled(true);
    await settle();
    expect(server.analyticsChoices.get(ada.id)).toBe(true);

    // Turned off on her computer: the next launch here follows it.
    server.analyticsChoices.set(ada.id, false);
    const { storage } = run;
    const next = await setup({ database, server, storage, config: telemetryConfig });
    await settle();
    expect(next.controller.getSnapshot().telemetryEnabled).toBe(false);
    // Signing out forgets the account here, and the phone's own switch stays on.
    await next.controller.signOut();
    await settle();
    expect(next.controller.getSnapshot().telemetryEnabled).toBe(true);
    const kept = await (
      await openCacheDb(nodeSqliteDriver(database))
    ).getDeviceMeta(deviceMetaKeys.telemetryAccounts);
    expect(kept).toBe("{}");
  });

  it("sends an opt-out made offline with its own account's token, once another is in use", async () => {
    const server = fakeServer();
    server.workspacesOf.set(ada.id, [acmeWorkspace]);
    server.workspacesOf.set(bram.id, [designWorkspace]);
    const run = await setup({ server, config: telemetryConfig });
    server.signInAs(bram);
    await run.controller.signInWithGoogle();
    server.signInAs(ada);
    await run.controller.signInWithGoogle();
    await settle();
    server.setOffline(true);
    await run.controller.setTelemetryEnabled(false);
    await settle();
    await run.controller.switchAccount(bram.id);
    await run.controller.setTelemetryEnabled(true);
    await settle();
    expect(server.analyticsChoices.size).toBe(0);
    server.setOffline(false);
    // Any change here makes the calls again, as the retry's timer does.
    await run.controller.setTelemetryEnabled(true);
    await settle();
    expect(server.analyticsChoices.get(ada.id)).toBe(false);
    expect(server.analyticsChoices.get(bram.id)).toBe(true);
    expect(run.controller.getSnapshot()).toMatchObject({
      account: { id: bram.id },
      telemetryEnabled: true,
      telemetryAccountId: bram.id,
    });
  });

  it("asks the server nothing about diagnostics in a build that cannot send any", async () => {
    const { controller, requests } = await setup();
    await controller.signInWithGoogle();
    await settle();
    expect(controller.getSnapshot().telemetryEnabled).toBe(false);
    expect(requests.some(({ url }) => url.includes("analytics-preference"))).toBe(false);
  });

  it("keeps diagnostics off for the launch when the phone cannot read the choice", async () => {
    const config = telemetryConfig;
    const unopened = await setup({
      config,
      openCache: () => Promise.reject(new Error("disk full")),
    });
    expect(unopened.controller.getSnapshot().telemetryEnabled).toBe(false);

    const database = new DatabaseSync(":memory:");
    const unreadable = await setup({
      config,
      database,
      openCache: async () => {
        const cache = await openCacheDb(nodeSqliteDriver(database));
        return {
          ...cache,
          getDeviceMeta: (key: string) =>
            key === deviceMetaKeys.telemetryEnabled
              ? Promise.reject(new Error("database is locked"))
              : cache.getDeviceMeta(key),
        };
      },
    });
    expect(unreadable.controller.getSnapshot().telemetryEnabled).toBe(false);
    // Not her choice, so the server never hears of it.
    await unreadable.controller.signInWithGoogle();
    await settle();
    expect(unreadable.controller.getSnapshot().telemetryEnabled).toBe(false);
    expect(unreadable.server.analyticsChoices.size).toBe(0);

    // A cache that opens and reads, with no choice in it yet: on.
    const fresh = await setup({ config, database: new DatabaseSync(":memory:") });
    expect(fresh.controller.getSnapshot().telemetryEnabled).toBe(true);
  });

  it("tells analytics who is signed in by id, after the phone read the person's choice", async () => {
    const server = fakeServer();
    server.workspacesOf.set(ada.id, [acmeWorkspace, designWorkspace]);
    server.workspacesOf.set(bram.id, [designWorkspace]);
    const run = await setup({ server, config: telemetryConfig });
    const calls: Array<string> = [];
    const client: AnalyticsClient = {
      register: () => calls.push("register"),
      capture: (event) => calls.push(`capture ${event}`),
      identify: (distinctId) => calls.push(`identify ${distinctId}`),
      group: (_type, key) => calls.push(`group ${key}`),
      unregister: (property) => calls.push(`unregister ${property}`),
      reset: () => calls.push("reset"),
      optIn: () => calls.push("optIn"),
      optOut: () => calls.push("optOut"),
      startReplay: () => calls.push("startReplay"),
      stopReplay: () => calls.push("stopReplay"),
      captureException: () => calls.push("captureException"),
    };
    const analytics = createMobileAnalytics({
      config: { projectToken: "phc_test", host: `${serverOrigin}/ingest` },
      createClient: () => client,
      superProperties: { platform: "mobile-ios" },
    });
    const stop = followSessionForAnalytics(run.controller, analytics);

    await run.controller.signInWithGoogle();
    await settle();
    await run.controller.enterWorkspace(acmeWorkspace.id);
    run.controller.leaveWorkspace();
    await run.controller.enterWorkspace(designWorkspace.id);
    server.signInAs(bram);
    await run.controller.signInWithGoogle();
    await settle();
    await run.controller.switchAccount(ada.id);
    await run.controller.setTelemetryEnabled(false);
    await run.controller.signOut();
    await run.controller.setTelemetryEnabled(true);
    stop();

    expect(calls).toEqual([
      "register",
      "optIn",
      `identify ${ada.id}`,
      "capture user_signed_in",
      `group ${acmeWorkspace.id}`,
      // Through the workspace picker: in no workspace for a moment.
      "unregister $groups",
      `group ${designWorkspace.id}`,
      "capture workspace_switched",
      "reset",
      // `reset` forgets the super properties: they go back at once.
      "register",
      `identify ${bram.id}`,
      "capture user_signed_in",
      `group ${designWorkspace.id}`,
      "reset",
      "register",
      `identify ${ada.id}`,
      `group ${designWorkspace.id}`,
      "capture account_switched",
      "optOut",
      // Off while Ada signed out: nothing was sent, and Ada is cleared before opting back in as Bram.
      "reset",
      "register",
      "optIn",
      `identify ${bram.id}`,
      `group ${designWorkspace.id}`,
    ]);
    expect(calls.join(" ")).not.toContain(ada.email);
  });

  it("says once that diagnostics were turned on, as Account & Workspace does, and never that they went off", async () => {
    const server = fakeServer();
    server.workspacesOf.set(ada.id, [acmeWorkspace]);
    const run = await setup({ server, config: telemetryConfig });
    const captured: Array<string> = [];
    const analytics = createMobileAnalytics({
      config: { projectToken: "phc_test", host: `${serverOrigin}/ingest` },
      createClient: () => ({
        register: ignore,
        capture: (event) => void captured.push(event),
        identify: ignore,
        group: ignore,
        unregister: ignore,
        reset: ignore,
        optIn: ignore,
        optOut: ignore,
        startReplay: ignore,
        stopReplay: ignore,
        captureException: ignore,
      }),
      superProperties: { platform: "mobile-ios" },
    });
    const stop = followSessionForAnalytics(run.controller, analytics);
    await run.controller.signInWithGoogle();
    await settle();
    captured.length = 0;

    // The switch tracks right after the call: the choice must hold before it is saved.
    const off = run.controller.setTelemetryEnabled(false);
    analytics.track("telemetry_preference_changed", { enabled: false });
    await off;
    const on = run.controller.setTelemetryEnabled(true);
    analytics.track("telemetry_preference_changed", { enabled: true });
    await on;
    await settle();
    stop();
    expect(captured).toEqual(["telemetry_preference_changed"]);
  });

  it("forgets a signed-out account's choice without waiting for the next one's workspaces", async () => {
    const database = new DatabaseSync(":memory:");
    const server = fakeServer();
    server.workspacesOf.set(ada.id, [acmeWorkspace]);
    server.workspacesOf.set(bram.id, [designWorkspace]);
    const run = await setup({ database, server, config: telemetryConfig });
    await run.controller.signInWithGoogle();
    await settle();
    server.signInAs(bram);
    await run.controller.signInWithGoogle();
    await settle();
    const kept = async () =>
      (await openCacheDb(nodeSqliteDriver(database))).getDeviceMeta(
        deviceMetaKeys.telemetryAccounts,
      );
    expect(await kept()).toContain(bram.id);
    const open = server.holdLists();
    const signingOut = run.controller.signOut();
    await settle();
    expect(run.controller.getSnapshot().account?.id).toBe(ada.id);
    expect(await kept()).not.toContain(bram.id);
    open();
    await signingOut;
    expect(await kept()).toContain(ada.id);
  });

  it("keeps diagnostics off when saving fails, reports the problem, and lets the person retry", async () => {
    const server = fakeServer();
    const calls: Array<string> = [];
    const analytics = createMobileAnalytics({
      config: { projectToken: "phc_testtoken", host: `${serverOrigin}/ingest` },
      superProperties: { platform: "mobile-ios", environment: "production" },
      createClient: () => ({
        register: () => undefined,
        capture: (event) => void calls.push(`capture ${event}`),
        identify: (id) => void calls.push(`identify ${id}`),
        group: (_type, key) => void calls.push(`group ${key}`),
        unregister: (property) => void calls.push(`unregister ${property}`),
        reset: () => void calls.push("reset"),
        optIn: () => void calls.push("optIn"),
        optOut: () => void calls.push("optOut"),
        startReplay: () => void calls.push("startReplay"),
        stopReplay: () => void calls.push("stopReplay"),
        captureException: () => undefined,
      }),
    });
    let failWrite = true;
    const database = new DatabaseSync(":memory:");
    let openedCache: Awaited<ReturnType<typeof openCacheDb>> | undefined;
    const run = await setup({
      server,
      config: telemetryConfig,
      database,
      openCache: async () => {
        const cache = await openCacheDb(nodeSqliteDriver(database));
        openedCache = cache;
        return {
          ...cache,
          setDeviceMetaEntries: (entries: Readonly<Record<string, string>>) =>
            failWrite
              ? Promise.reject(new Error("disk full"))
              : cache.setDeviceMetaEntries(entries),
        };
      },
    });
    const stop = followSessionForAnalytics(run.controller, analytics);

    const first = await run.controller.setTelemetryEnabled(false);
    expect(first).toBe(false);
    expect(run.controller.getSnapshot().telemetryEnabled).toBe(false);
    expect(run.controller.getSnapshot().telemetrySaveProblem).toContain("could not save");
    expect(calls).toContain("optOut");

    failWrite = false;
    const retry = await run.controller.retryTelemetrySave();
    expect(retry).toBe(true);
    expect(run.controller.getSnapshot().telemetryEnabled).toBe(false);
    expect(run.controller.getSnapshot().telemetrySaveProblem).toBeNull();
    expect(await openedCache?.getDeviceMeta(deviceMetaKeys.telemetryEnabled)).toBe("0");
    stop();
  });

  it("binds the workspace the person is in, and lets go of it on sign out", async () => {
    const server = fakeServer();
    server.workspacesOf.set(ada.id, [acmeWorkspace]);
    const { controller } = await setup({ server });
    expect(controller.workspace.getSnapshot().status).toBe("idle");
    await controller.signInWithGoogle();
    expect(controller.workspace.getSnapshot()).toMatchObject({
      accountId: ada.id,
      workspaceId: acmeWorkspace.id,
    });
    expect(JSON.stringify(controller.workspace.getSnapshot())).not.toContain("session-1");
    await controller.signOut();
    expect(controller.workspace.getSnapshot()).toMatchObject({ status: "idle", accountId: null });
  });

  it("tells open docs when the workspace's room says its docs changed", async () => {
    const server = fakeServer();
    server.workspacesOf.set(ada.id, [acmeWorkspace]);
    const sockets = fakeSockets();
    const { controller } = await setup({
      server,
      live: { ...inertLive(), openSocket: sockets.openSocket },
    });
    await controller.signInWithGoogle();
    await settle();
    let changes = 0;
    const stop = controller.docs.onDocsChanged(() => {
      changes += 1;
    });
    const socket = sockets.last();
    socket?.open();
    socket?.receive({ _tag: "ChannelsChanged" });
    socket?.receive({ _tag: "DocsChanged" });
    expect(changes).toBe(1);
    stop();
    socket?.receive({ _tag: "DocsChanged" });
    expect(changes).toBe(1);
  });

  it("keeps the workspace's docs list, read again when the room says its docs changed", async () => {
    const server = fakeServer();
    server.workspacesOf.set(ada.id, [acmeWorkspace]);
    server.setAcmeDocs([docOf(1)]);
    const sockets = fakeSockets();
    const { controller, database } = await setup({
      server,
      live: { ...inertLive(), openSocket: sockets.openSocket },
    });
    await controller.signInWithGoogle();
    await settle();
    expect(controller.docsList.getSnapshot()).toMatchObject({ status: "ready", fromCache: false });
    expect(controller.docsList.getSnapshot().docs.map(({ id }) => id)).toEqual([docIdOf(1)]);
    expect(JSON.stringify(controller.docsList.getSnapshot())).not.toContain("session-1");
    server.setAcmeDocs([docOf(2), docOf(1)]);
    const socket = sockets.last();
    socket?.open();
    socket?.receive({ _tag: "DocsChanged" });
    await settle();
    expect(controller.docsList.getSnapshot().docs.map(({ id }) => id)).toEqual([
      docIdOf(2),
      docIdOf(1),
    ]);
    // Saved on the phone: the next launch opens from it.
    const cache = await openCacheDb(nodeSqliteDriver(database));
    expect((await cache.loadDocList(ada.id, acmeWorkspace.id))?.docs).toHaveLength(2);
    await controller.signOut();
    expect(controller.docsList.getSnapshot()).toMatchObject({ status: "idle", docs: [] });
  });

  it("starts signed out on a new phone", async () => {
    const { controller, destination } = await setup();
    expect(controller.getSnapshot().phase).toBe("signed-out");
    expect(destination()).toEqual({ screen: "sign-in" });
  });

  it("signs in through the browser with PKCE and enters the only workspace", async () => {
    const server = fakeServer();
    server.workspacesOf.set(ada.id, [acmeWorkspace]);
    const { controller, storage, browserUrls, destination } = await setup({ server });
    await controller.signInWithGoogle();
    const snapshot = controller.getSnapshot();
    expect(snapshot.phase).toBe("signed-in");
    expect(snapshot.account?.email).toBe(ada.email);
    expect(storage.items.get(sessionKeyOf(ada.id))).toBe("session-1");
    expect(JSON.stringify(snapshot)).not.toContain("session-1");
    expect(new URL(browserUrls[0] ?? "").searchParams.get("app_build")).toBe("mobile");
    expect(destination()).toEqual({ screen: "workspace", workspaceId: acmeWorkspace.id });
  });

  it("sends a new account with no workspace to create one, and enters what it creates", async () => {
    const { controller, destination } = await setup();
    await controller.signInWithGoogle();
    expect(destination()).toEqual({ screen: "create-workspace" });
    expect(await controller.createWorkspace("   ")).toEqual({
      ok: false,
      problem: "Give the workspace a name.",
    });
    const created = await controller.createWorkspace("  Acme  ");
    expect(created.ok && created.workspace.name).toBe("Acme");
    expect(destination()).toMatchObject({ screen: "workspace" });
  });

  it("shows the picker for two workspaces and remembers the one entered", async () => {
    const server = fakeServer();
    server.workspacesOf.set(ada.id, [acmeWorkspace, designWorkspace]);
    const database = new DatabaseSync(":memory:");
    const storage = memoryStorage();
    const first = await setup({ server, database, storage });
    await first.controller.signInWithGoogle();
    expect(first.destination()).toEqual({ screen: "workspace-picker" });
    await first.controller.enterWorkspace(designWorkspace.id);
    expect(first.destination()).toEqual({ screen: "workspace", workspaceId: designWorkspace.id });

    // Next launch: straight back into it, from the Keychain and the cache.
    const second = await setup({ server, database, storage });
    expect(second.controller.getSnapshot().phase).toBe("signed-in");
    expect(second.destination()).toEqual({ screen: "workspace", workspaceId: designWorkspace.id });
  });

  it("offers to paste the code when the browser closes without one", async () => {
    let pageState = "";
    const { controller } = await setup({
      browser: (url) => {
        pageState = new URL(url).searchParams.get("state") ?? "";
        return { type: "closed" };
      },
    });
    await controller.signInWithGoogle();
    expect(controller.getSnapshot().signIn).toEqual({
      status: "idle",
      problem: null,
      canPasteCode: true,
    });
    expect(await controller.submitSignInCode(signInCodeFor("Ident1", "another-state"))).toBe(false);
    expect(controller.getSnapshot().signIn.problem).toMatch(/different sign-in/);
    // The server never bound this code, so the exchange is refused as spent.
    expect(await controller.submitSignInCode(signInCodeFor("Ident1", pageState))).toBe(false);
    expect(controller.getSnapshot().signIn.problem).toMatch(/expired or was already used/);
  });

  it("finishes a pasted sign-in when the server bound the code", async () => {
    const server = fakeServer();
    let returned = "";
    const { controller } = await setup({
      server,
      browser: (url) => {
        const result = server.browser(url);
        returned = result.type === "returned" ? result.url : "";
        return { type: "closed" };
      },
    });
    await controller.signInWithGoogle();
    const code = returned.slice(returned.indexOf("#token=") + "#token=".length);
    expect(await controller.submitSignInCode(` ${code} `)).toBe(true);
    expect(controller.getSnapshot().phase).toBe("signed-in");
  });

  it("exchanges a code once when it arrives from both a link and the browser", async () => {
    const server = fakeServer();
    let link = "";
    const run = await setup({
      server,
      browser: (url) => {
        const result = server.browser(url);
        link = result.type === "returned" ? result.url : "";
        return result;
      },
    });
    await run.controller.signInWithGoogle();
    await run.sendLink(link);
    const exchanges = run.requests.filter(({ url }) => url.endsWith("/api/auth/electron/token"));
    expect(exchanges).toHaveLength(1);
    expect(run.controller.getSnapshot().signIn.problem).toBeNull();
  });

  it("keeps an invite that opened the app through sign-in, then joins it", async () => {
    const server = fakeServer();
    server.workspacesOf.set(ada.id, [acmeWorkspace]);
    server.invites.set("invite-1", { workspace: designWorkspace, role: "member" });
    const { controller, destination } = await setup({
      server,
      initialUrl: "https://work.zeke.so/invite#invite-1",
    });
    expect(controller.getSnapshot().phase).toBe("signed-out");
    expect(controller.getSnapshot().pendingInvite).toEqual({
      code: "invite-1",
      view: {
        status: "ready",
        preview: { _tag: "InvitePreview", workspaceName: "Acme Design", role: "member" },
        accepting: false,
        problem: null,
      },
    });
    expect(destination()).toEqual({ screen: "invite" });

    await controller.signInWithGoogle();
    expect(controller.getSnapshot().phase).toBe("signed-in");
    expect(destination()).toEqual({ screen: "invite" });

    await controller.acceptInvite();
    expect(controller.getSnapshot().pendingInvite).toBeNull();
    expect(destination()).toEqual({ screen: "workspace", workspaceId: designWorkspace.id });
  });

  it("reads an invite link that arrives while signed in", async () => {
    const server = fakeServer();
    server.workspacesOf.set(ada.id, [acmeWorkspace]);
    server.invites.set("invite-2", { workspace: acmeWorkspace, role: "member" });
    const run = await setup({ server });
    await run.controller.signInWithGoogle();
    await run.sendLink("zeke-mobile://invite#code=invite-2");
    expect(run.destination()).toEqual({ screen: "invite" });
    await run.controller.acceptInvite();
    expect(run.controller.getSnapshot().pendingInvite?.view).toMatchObject({
      status: "already-member",
    });
    await run.controller.openInvitedWorkspace();
    expect(run.destination()).toEqual({ screen: "workspace", workspaceId: acmeWorkspace.id });
  });

  it("shows one state for a dead invite, and lets it go", async () => {
    const { controller, destination } = await setup({
      initialUrl: "zeke-mobile://invite#code=gone",
    });
    expect(controller.getSnapshot().pendingInvite?.view).toEqual({ status: "invalid" });
    controller.dismissInvite();
    expect(destination()).toEqual({ screen: "sign-in" });
  });

  it("ignores links of other schemes and origins", async () => {
    const { controller } = await setup({ initialUrl: "zeke-desktop://invite#code=invite-1" });
    expect(controller.getSnapshot().pendingInvite).toBeNull();
    await controller.receiveLink("https://evil.example/invite#invite-1");
    expect(controller.getSnapshot().pendingInvite).toBeNull();
  });

  it("offers a retry when the invite cannot be read offline", async () => {
    const server = fakeServer();
    server.invites.set("invite-1", { workspace: designWorkspace, role: "member" });
    server.setOffline(true);
    const { controller } = await setup({
      server,
      initialUrl: "zeke-mobile://invite#code=invite-1",
    });
    expect(controller.getSnapshot().pendingInvite?.view).toMatchObject({ status: "unavailable" });
    server.setOffline(false);
    await controller.retryInvite();
    expect(controller.getSnapshot().pendingInvite?.view).toMatchObject({ status: "ready" });
  });

  it("shows cached workspaces offline, with why they may be out of date", async () => {
    const server = fakeServer();
    server.workspacesOf.set(ada.id, [acmeWorkspace, designWorkspace]);
    const database = new DatabaseSync(":memory:");
    const storage = memoryStorage();
    await (await setup({ server, database, storage })).controller.signInWithGoogle();
    server.setOffline(true);
    const { controller } = await setup({ server, database, storage });
    const { workspaces } = controller.getSnapshot();
    expect(workspaces.status === "loaded" && workspaces.workspaces.map(({ id }) => id)).toEqual([
      acmeWorkspace.id,
      designWorkspace.id,
    ]);
    expect(workspaces.status === "loaded" && workspaces.problem).toMatch(/offline/);
  });

  it("keeps each workspace's link previews and message retention across a launch offline", async () => {
    const server = fakeServer();
    server.workspacesOf.set(ada.id, [
      { ...acmeWorkspace, linkPreviews: false, messageRetention: "30d" },
      { ...designWorkspace, linkPreviews: true },
    ]);
    const database = new DatabaseSync(":memory:");
    const storage = memoryStorage();
    await (await setup({ server, database, storage })).controller.signInWithGoogle();
    // A retention a newer app wrote, which this one cannot name.
    database
      .prepare("UPDATE workspaces SET message_retention = '3d' WHERE workspace_id = ?")
      .run(designWorkspace.id);
    server.setOffline(true);
    const { controller } = await setup({ server, database, storage });
    const { workspaces } = controller.getSnapshot();
    expect(workspaces.status === "loaded" && workspaces.workspaces).toEqual([
      expect.objectContaining({
        id: acmeWorkspace.id,
        linkPreviews: false,
        messageRetention: "30d",
      }),
      expect.objectContaining({ id: designWorkspace.id, linkPreviews: true }),
    ]);
    const design =
      workspaces.status === "loaded"
        ? workspaces.workspaces.find(({ id }) => id === designWorkspace.id)
        : undefined;
    expect(design !== undefined && "messageRetention" in design).toBe(false);
  });

  it("signs out when the server says the session ended, keeping the profile", async () => {
    const server = fakeServer();
    const storage = memoryStorage();
    await (await setup({ server, storage })).controller.signInWithGoogle();
    server.tokens.clear();
    const { controller } = await setup({ server, storage });
    const snapshot = controller.getSnapshot();
    expect(snapshot.phase).toBe("signed-out");
    expect(snapshot.signIn.problem).toMatch(/Sign in again/);
    expect(snapshot.accounts).toEqual([expect.objectContaining({ signedIn: false })]);
    expect(storage.items.has(sessionKeyOf(ada.id))).toBe(false);
  });

  it("signs out of the server and clears the account from the Keychain and the cache", async () => {
    const server = fakeServer();
    server.workspacesOf.set(ada.id, [acmeWorkspace]);
    server.workspacesOf.set(bram.id, [designWorkspace]);
    const run = await setup({ server });
    await run.controller.signInWithGoogle();
    server.signInAs(bram);
    await run.controller.signInWithGoogle();
    expect(run.controller.getSnapshot().account?.id).toBe(bram.id);
    await run.controller.enterWorkspace(designWorkspace.id);

    await run.controller.signOut();
    // The Inbox, Threads, the number saved, docs and Spaces of the next workspace are read as
    // it opens, beside the workspace list, and the next account's app badge.
    const beyondLists = run.requests.filter(
      ({ url }) =>
        !url.endsWith(
          "/inbox?includeDocs=1&includePublicDocLinks=1&includeSavedReminders=1&kinds=doc,slides,sheets,whiteboard",
        ) &&
        !url.endsWith("/threads") &&
        !url.endsWith("/drafts") &&
        !url.endsWith("/saved/due-count") &&
        !url.endsWith("/docs?kinds=doc,slides,sheets,whiteboard") &&
        !url.endsWith("/spaces") &&
        !url.endsWith("/api/push/badge"),
    );
    expect(beyondLists.at(-2)).toMatchObject({ url: `${serverOrigin}/api/auth/sign-out` });
    expect(run.storage.items.has(sessionKeyOf(bram.id))).toBe(false);
    const leftover = run.database
      .prepare("SELECT account_id FROM workspaces UNION SELECT account_id FROM kv_meta")
      .all()
      .map((row) => row["account_id"]);
    expect(leftover).toEqual([ada.id]);
    // Ada is still signed in on this phone, so she becomes active.
    expect(run.controller.getSnapshot().account?.id).toBe(ada.id);
    expect(run.destination()).toEqual({ screen: "workspace", workspaceId: acmeWorkspace.id });

    await run.controller.signOut();
    expect(run.controller.getSnapshot().phase).toBe("signed-out");
    expect(run.destination()).toEqual({ screen: "sign-in" });
  });

  it("keeps no draft of a signed-out account, nor of a workspace the person was removed from", async () => {
    const server = fakeServer();
    server.workspacesOf.set(ada.id, [acmeWorkspace, designWorkspace]);
    const run = await setup({ server });
    await run.controller.signInWithGoogle();
    const { drafts } = run.controller;
    const place = { channelId: uuidOf(9), parentMessageId: null };
    const write = (workspaceId: string, text: string) => {
      drafts.openBox(() => ({ accountId: ada.id, workspaceId }), place).type(text, []);
    };
    const kept = () =>
      run.database
        .prepare("SELECT body FROM drafts")
        .all()
        .map((row) => row["body"]);

    await run.controller.enterWorkspace(acmeWorkspace.id);
    await settle();
    write(acmeWorkspace.id, "In Acme");
    await run.controller.enterWorkspace(designWorkspace.id);
    await settle();
    expect(kept()).toEqual(["In Acme"]);
    write(designWorkspace.id, "In Design");
    server.workspacesOf.set(ada.id, [acmeWorkspace]);
    await run.controller.refreshWorkspaces();
    await settle();
    expect(kept()).toEqual(["In Acme"]);
    expect(drafts.getSnapshot().drafts.map(({ text }) => text)).toEqual(["In Acme"]);

    write(acmeWorkspace.id, "In Acme, and then the last keys");
    const before = run.requests.length;
    await run.controller.signOut();
    await settle();
    // They still go out, before the session ends.
    const asked = run.requests.slice(before).map(({ method, url }) => `${method} ${url}`);
    const saved = asked.findIndex((each) => each.startsWith("PUT ") && each.includes("/drafts/"));
    expect(saved).toBeGreaterThanOrEqual(0);
    expect(saved).toBeLessThan(asked.findIndex((each) => each.endsWith("/api/auth/sign-out")));
    expect(kept()).toEqual([]);
    expect(drafts.getSnapshot().drafts).toEqual([]);
    write(acmeWorkspace.id, "Too late");
    await settle();
    expect(kept()).toEqual([]);
  });

  it("shows no draft once the session was ended elsewhere, and has them for the same person again", async () => {
    const server = fakeServer();
    server.workspacesOf.set(ada.id, [acmeWorkspace]);
    const run = await setup({ server });
    await run.controller.signInWithGoogle();
    await settle();
    const { drafts } = run.controller;
    const box = drafts.openBox(() => ({ accountId: ada.id, workspaceId: acmeWorkspace.id }), {
      channelId: uuidOf(9),
      parentMessageId: null,
    });
    box.type("Half a thought", []);
    server.tokens.clear();
    await run.controller.refreshWorkspaces();
    await settle();
    expect(run.controller.getSnapshot().phase).toBe("signed-out");
    expect(drafts.getSnapshot().drafts).toEqual([]);
    expect(box.getSnapshot()).toMatchObject({ ready: false, text: "" });

    await run.controller.signInWithGoogle();
    await settle();
    expect(box.getSnapshot().text).toBe("Half a thought");
    expect(drafts.getSnapshot().drafts.map(({ text }) => text)).toEqual(["Half a thought"]);
  });

  it("switches between signed-in accounts with each one's own last workspace", async () => {
    const server = fakeServer();
    server.workspacesOf.set(ada.id, [acmeWorkspace, designWorkspace]);
    server.workspacesOf.set(bram.id, [designWorkspace]);
    const run = await setup({ server });
    await run.controller.signInWithGoogle();
    await run.controller.enterWorkspace(designWorkspace.id);
    server.signInAs(bram);
    await run.controller.signInWithGoogle();
    expect(run.destination()).toEqual({ screen: "workspace", workspaceId: designWorkspace.id });
    await run.controller.switchAccount(ada.id);
    expect(run.controller.getSnapshot().account?.id).toBe(ada.id);
    const cache = await openCacheDb(nodeSqliteDriver(run.database));
    expect(await cache.getMeta(ada.id, metaKeys.lastWorkspaceId)).toBe(designWorkspace.id);
    expect(run.destination()).toEqual({ screen: "workspace", workspaceId: designWorkspace.id });
  });

  it("ignores a second sign-out tap while one is running so the next account stays signed in", async () => {
    const server = fakeServer();
    server.workspacesOf.set(ada.id, [acmeWorkspace]);
    server.workspacesOf.set(bram.id, [designWorkspace]);
    let releaseSignOut: (() => void) | undefined;
    const baseRoute = server.route;
    const heldFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : "";
      if (url.endsWith("/api/auth/sign-out")) {
        await new Promise<void>((resolve) => {
          releaseSignOut = resolve;
        });
      }
      return baseRoute({
        url,
        method: init?.method ?? "GET",
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        body: typeof init?.body === "string" ? init.body : undefined,
      });
    };
    const storage = memoryStorage();
    const database = new DatabaseSync(":memory:");
    const controller = createSessionController({
      config: {
        build: "installed",
        scheme: "zeke-mobile",
        bundleId: "so.zeke.mobile",
        serverOrigin,
      },
      api: createApiClient({
        serverOrigin,
        scheme: "zeke-mobile",
        fetch: heldFetch,
        sleep: noWait,
      }),
      authStore: createAuthStore(storage),
      openCache: () => openCacheDb(nodeSqliteDriver(database)),
      crypto: nodeCrypto,
      openAuthSession: (url) => Promise.resolve(server.browser(url)),
      links: { initialUrl: () => Promise.resolve(null), subscribe: () => () => undefined },
      live: inertLive(),
      openDocSocket: inertDocSockets,
      now: () => 1_700_000_000_000,
    });
    await controller.start();
    await controller.signInWithGoogle();
    server.signInAs(bram);
    await controller.signInWithGoogle();
    expect(controller.getSnapshot().account?.id).toBe(bram.id);

    const first = controller.signOut();
    expect(controller.getSnapshot().signingOut).toBe(true);
    const second = controller.signOut();
    await settle();
    releaseSignOut?.();
    await Promise.all([first, second]);

    expect(controller.getSnapshot().signingOut).toBe(false);
    expect(controller.getSnapshot().account?.id).toBe(ada.id);
    expect(storage.items.has(sessionKeyOf(ada.id))).toBe(true);
    expect(storage.items.has(sessionKeyOf(bram.id))).toBe(false);
  });

  it("drops late createWorkspace and acceptInvite answers after switching accounts", async () => {
    const server = fakeServer();
    server.workspacesOf.set(ada.id, [acmeWorkspace]);
    server.workspacesOf.set(bram.id, [designWorkspace]);
    server.invites.set("late-invite", { workspace: acmeWorkspace, role: "member" });

    let releaseCreate: ((response: Response) => void) | undefined;
    let releaseAccept: ((response: Response) => void) | undefined;
    const baseRoute = server.route;
    const heldFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : "";
      const method = init?.method ?? "GET";
      if (method === "POST" && url.endsWith("/api/workspaces")) {
        return await new Promise<Response>((resolve) => {
          releaseCreate = resolve;
        });
      }
      if (method === "POST" && url.endsWith("/api/invites/accept")) {
        return await new Promise<Response>((resolve) => {
          releaseAccept = resolve;
        });
      }
      return baseRoute({
        url,
        method,
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        body: typeof init?.body === "string" ? init.body : undefined,
      });
    };
    const storage = memoryStorage();
    const database = new DatabaseSync(":memory:");
    const controller = createSessionController({
      config: {
        build: "installed",
        scheme: "zeke-mobile",
        bundleId: "so.zeke.mobile",
        serverOrigin,
      },
      api: createApiClient({
        serverOrigin,
        scheme: "zeke-mobile",
        fetch: heldFetch,
        sleep: noWait,
      }),
      authStore: createAuthStore(storage),
      openCache: () => openCacheDb(nodeSqliteDriver(database)),
      crypto: nodeCrypto,
      openAuthSession: (url) => Promise.resolve(server.browser(url)),
      links: { initialUrl: () => Promise.resolve(null), subscribe: () => () => undefined },
      live: inertLive(),
      openDocSocket: inertDocSockets,
      now: () => 1_700_000_000_000,
    });
    await controller.start();
    await controller.signInWithGoogle();
    server.signInAs(bram);
    await controller.signInWithGoogle();
    await controller.switchAccount(ada.id);

    // 1. Late 200 on createWorkspace after switching from Ada to Bram must not touch Bram's cache.
    const createOk = controller.createWorkspace("AdaOnly");
    await controller.switchAccount(bram.id);
    releaseCreate?.(
      json(200, {
        _tag: "Workspace",
        id: "99999999-5e3f-4a7b-9c9d-3e4f5a6b7c8d",
        name: "AdaOnly",
        role: "owner",
      }),
    );
    expect((await createOk).ok).toBe(false);
    expect(controller.getSnapshot().account?.id).toBe(bram.id);
    expect(controller.getSnapshot().workspaces).toMatchObject({
      status: "loaded",
      workspaces: [designWorkspace],
    });
    const bramRows = database
      .prepare("SELECT name FROM workspaces WHERE account_id = ?")
      .all(bram.id)
      .map((row) => row["name"]);
    expect(bramRows).toEqual([designWorkspace.name]);

    // 2. Late 401 on createWorkspace after switching from Bram to Ada must not sign out Ada.
    const create401 = controller.createWorkspace("BramOnly");
    await controller.switchAccount(ada.id);
    releaseCreate?.(json(401, {}));
    await create401;
    expect(controller.getSnapshot().phase).toBe("signed-in");
    expect(controller.getSnapshot().account?.id).toBe(ada.id);
    expect(storage.items.has(sessionKeyOf(ada.id))).toBe(true);

    // 3. Late 401 on acceptInvite after switching from Ada to Bram must not sign out Bram.
    await controller.openInvite("late-invite");
    const accept401 = controller.acceptInvite();
    await controller.switchAccount(bram.id);
    releaseAccept?.(json(401, {}));
    await accept401;
    expect(controller.getSnapshot().phase).toBe("signed-in");
    expect(controller.getSnapshot().account?.id).toBe(bram.id);
    expect(storage.items.has(sessionKeyOf(bram.id))).toBe(true);
  });

  it("stays signed out locally when Keychain deletion fails during sign-out", async () => {
    const server = fakeServer();
    server.workspacesOf.set(ada.id, [acmeWorkspace]);
    const backing = memoryStorage();
    let failDeletes = false;
    const flakyStorage = {
      ...backing,
      deleteItem: (key: string) =>
        failDeletes ? Promise.reject(new Error("Keychain locked")) : backing.deleteItem(key),
    };
    const run = await setup({
      server,
      storage: Object.assign(flakyStorage, { items: backing.items }),
    });
    await run.controller.signInWithGoogle();
    expect(run.controller.getSnapshot().account?.id).toBe(ada.id);

    server.setOffline(true);
    failDeletes = true;
    await run.controller.signOut();
    expect(run.controller.getSnapshot().phase).toBe("signed-out");
    expect(run.controller.getSnapshot().account).toBeNull();
    expect(run.controller.getSnapshot().signIn.problem).toMatch(/Keychain/);

    // Restarting the app keeps the account signed out even though the raw token stayed behind.
    const restarted = await setup({
      server,
      storage: Object.assign(flakyStorage, { items: backing.items }),
    });
    expect(restarted.controller.getSnapshot().phase).toBe("signed-out");
    expect(restarted.controller.getSnapshot().account).toBeNull();
  });

  it("drops a late sign-in exchange when the user switches accounts or signs out meanwhile", async () => {
    const server = fakeServer();
    server.workspacesOf.set(ada.id, [acmeWorkspace]);
    server.workspacesOf.set(bram.id, [designWorkspace]);
    let releaseExchange: ((response: Response) => void) | undefined;
    let holdExchange = false;
    const baseRoute = server.route;
    const heldFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : "";
      if (holdExchange && url.endsWith("/api/auth/electron/token")) {
        return await new Promise<Response>((resolve) => {
          releaseExchange = resolve;
        });
      }
      return baseRoute({
        url,
        method: init?.method ?? "GET",
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        body: typeof init?.body === "string" ? init.body : undefined,
      });
    };
    const storage = memoryStorage();
    const database = new DatabaseSync(":memory:");
    const controller = createSessionController({
      config: {
        build: "installed",
        scheme: "zeke-mobile",
        bundleId: "so.zeke.mobile",
        serverOrigin,
      },
      api: createApiClient({
        serverOrigin,
        scheme: "zeke-mobile",
        fetch: heldFetch,
        sleep: noWait,
      }),
      authStore: createAuthStore(storage),
      openCache: () => openCacheDb(nodeSqliteDriver(database)),
      crypto: nodeCrypto,
      openAuthSession: (url) => Promise.resolve(server.browser(url)),
      links: { initialUrl: () => Promise.resolve(null), subscribe: () => () => undefined },
      live: inertLive(),
      openDocSocket: inertDocSockets,
      now: () => 1_700_000_000_000,
    });
    await controller.start();
    await controller.signInWithGoogle();
    expect(controller.getSnapshot().account?.id).toBe(ada.id);

    // Start adding Bram, hold the exchange, and sign out of Ada before the exchange returns.
    holdExchange = true;
    server.signInAs(bram);
    const lateSignIn = controller.signInWithGoogle();
    await Promise.resolve();
    await Promise.resolve();
    await controller.signOut();
    releaseExchange?.(json(200, { token: "late-bram-token", user: bram }));
    await lateSignIn;

    expect(controller.getSnapshot().phase).toBe("signed-out");
    expect(storage.items.has(sessionKeyOf(bram.id))).toBe(false);
  });

  it("does not let a sign-in save already writing to Keychain overwrite a newer account switch or sign-out", async () => {
    const server = fakeServer();
    const cora = { id: "user-cora", name: "Cora", email: "cora@example.com" };
    server.workspacesOf.set(ada.id, [acmeWorkspace]);
    server.workspacesOf.set(bram.id, [designWorkspace]);
    server.workspacesOf.set(cora.id, [designWorkspace]);

    const backing = memoryStorage();
    let holdKey: string | null = null;
    const saveHeld = Promise.withResolvers<void>();
    const releaseSave = Promise.withResolvers<void>();
    const controlled = {
      ...backing,
      setItem: async (key: string, value: string) => {
        if (key === holdKey) {
          holdKey = null;
          saveHeld.resolve();
          await releaseSave.promise;
        }
        await backing.setItem(key, value);
      },
    };
    const storage = Object.assign(controlled, { items: backing.items });
    const run = await setup({ server, storage });

    // Sign in Ada, then Cora, then switch back to Ada.
    await run.controller.signInWithGoogle();
    server.signInAs(cora);
    await run.controller.signInWithGoogle();
    await run.controller.switchAccount(ada.id);
    expect(run.controller.getSnapshot().account?.id).toBe(ada.id);

    // Start adding Bram, pause mid-Keychain write of Bram's token, then switch to Cora.
    holdKey = sessionKeyOf(bram.id);
    server.signInAs(bram);
    const addingBram = run.controller.signInWithGoogle();
    await saveHeld.promise;
    const switching = run.controller.switchAccount(cora.id);
    releaseSave.resolve();
    await Promise.all([addingBram, switching]);

    expect(run.controller.getSnapshot().account?.id).toBe(cora.id);
    expect(backing.items.has(sessionKeyOf(bram.id))).toBe(false);
    // Restarting preserves Cora as the active account, not the aborted Bram sign-in.
    const restarted = await setup({ server, storage });
    expect(restarted.controller.getSnapshot().account?.id).toBe(cora.id);
    expect(restarted.controller.getSnapshot().accounts.map(({ profile }) => profile.id)).toEqual([
      ada.id,
      cora.id,
    ]);
  });

  it("refetches when an older refreshWorkspaces response lands after a create, keeping both new and existing workspaces", async () => {
    const server = fakeServer();
    server.workspacesOf.set(ada.id, [acmeWorkspace, designWorkspace]);
    const firstListHeld = Promise.withResolvers<void>();
    const releaseFirstList = Promise.withResolvers<Response>();
    let holdFirstList = true;
    const baseRoute = server.route;
    const heldFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : "";
      const method = init?.method ?? "GET";
      if (holdFirstList && method === "GET" && url.endsWith("/api/workspaces")) {
        holdFirstList = false;
        firstListHeld.resolve();
        return await releaseFirstList.promise;
      }
      return baseRoute({
        url,
        method,
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        body: typeof init?.body === "string" ? init.body : undefined,
      });
    };
    const storage = memoryStorage();
    const database = new DatabaseSync(":memory:");
    const controller = createSessionController({
      config: {
        build: "installed",
        scheme: "zeke-mobile",
        bundleId: "so.zeke.mobile",
        serverOrigin,
      },
      api: createApiClient({
        serverOrigin,
        scheme: "zeke-mobile",
        fetch: heldFetch,
        sleep: noWait,
      }),
      authStore: createAuthStore(storage),
      openCache: () => openCacheDb(nodeSqliteDriver(database)),
      crypto: nodeCrypto,
      openAuthSession: (url) => Promise.resolve(server.browser(url)),
      links: { initialUrl: () => Promise.resolve(null), subscribe: () => () => undefined },
      live: inertLive(),
      openDocSocket: inertDocSockets,
      now: () => 1_700_000_000_000,
    });
    await controller.start();

    // Fresh sign-in with empty cache: initial listWorkspaces is held while user creates a workspace.
    const signIn = controller.signInWithGoogle();
    await firstListHeld.promise;
    const created = await controller.createWorkspace("New Team");
    expect(created.ok).toBe(true);

    // Releasing the stale initial list triggers a fresh fetch containing all three workspaces.
    releaseFirstList.resolve(
      json(200, { _tag: "WorkspaceList", workspaces: [acmeWorkspace, designWorkspace] }),
    );
    await signIn;

    expect(controller.getSnapshot().workspaces).toMatchObject({
      status: "loaded",
      workspaces: [
        expect.objectContaining({ name: "Acme" }),
        expect.objectContaining({ name: "Acme Design" }),
        expect.objectContaining({ name: "New Team" }),
      ],
    });
  });
});

/** The push device calls and the sign-out, in the order sent. */
const pushRequests = (requests: ReadonlyArray<RecordedRequest>) =>
  requests
    .filter(({ url }) => url.includes("/api/push/devices?") || url.endsWith("/api/auth/sign-out"))
    .map(({ method, url, headers, body }) => ({
      call: `${method} ${url.slice(serverOrigin.length)}`,
      auth: headers["authorization"],
      body: body === undefined ? undefined : (JSON.parse(body) as unknown),
    }));

describe("session controller and pushes", () => {
  const channelId = uuidOf(7, 2);
  const tapFor = (workspaceId: string, id = "tap-1") => ({
    id,
    data: { workspaceId, channelId, messageId: uuidOf(8, 3) },
  });
  it("registers this phone at sign-in, and unregisters it before the session ends", async () => {
    const server = fakeServer();
    server.workspacesOf.set(ada.id, [acmeWorkspace]);
    const device = fakePushPlatform();
    const run = await setup({ server, push: device.platform });
    await run.controller.signInWithGoogle();
    await settle();
    await run.controller.signOut();
    expect(pushRequests(run.requests)).toEqual([
      {
        call: "POST /api/push/devices?kinds=doc,slides,sheets,whiteboard",
        auth: "Bearer session-1",
        body: {
          platform: "ios",
          token: testDeviceToken,
          environment: "production",
          bundleId: "so.zeke.mobile",
        },
      },
      {
        call: "DELETE /api/push/devices?kinds=doc,slides,sheets,whiteboard",
        auth: "Bearer session-1",
        body: { platform: "ios", token: testDeviceToken, environment: "production" },
      },
      { call: "POST /api/auth/sign-out", auth: "Bearer session-1", body: {} },
    ]);
  });

  it("registers a development build (APP_VARIANT=development) under its own bundle ID", async () => {
    const server = fakeServer();
    server.workspacesOf.set(ada.id, [acmeWorkspace]);
    const config = resolveAppConfig({ scheme: "zeke-mobile-dev", serverUrl: serverOrigin });
    expect(config.bundleId).toBe("so.zeke.mobile.dev");
    const run = await setup({
      server,
      config,
      push: fakePushPlatform({ isDevRuntime: true }).platform,
      browser: (url) => {
        const returned = server.browser(url);
        return returned.type === "returned"
          ? { ...returned, url: returned.url.replace("zeke-mobile://", "zeke-mobile-dev://") }
          : returned;
      },
    });
    await run.controller.signInWithGoogle();
    await settle();
    expect(run.controller.getSnapshot().phase).toBe("signed-in");
    expect(pushRequests(run.requests)[0]?.body).toEqual({
      platform: "ios",
      token: testDeviceToken,
      environment: "sandbox",
      bundleId: "so.zeke.mobile.dev",
    });
  });

  it("opens a tap from the workspace picker in the tap's workspace, once", async () => {
    const server = fakeServer();
    server.workspacesOf.set(ada.id, [acmeWorkspace, designWorkspace]);
    const device = fakePushPlatform();
    const run = await setup({ server, push: device.platform });
    await run.controller.signInWithGoogle();
    expect(run.destination()).toEqual({ screen: "workspace-picker" });

    device.tap(tapFor(designWorkspace.id));
    const pending = run.controller.getSnapshot().pendingPush;
    expect(pending).toMatchObject({
      workspaceId: designWorkspace.id,
      path: `/channel/${channelId}?messageId=${uuidOf(8, 3)}`,
    });
    expect(run.destination()).toEqual({ screen: "workspace", workspaceId: designWorkspace.id });
    expect(pushNavigationAction("workspace-picker", pending)).toEqual({ kind: "enter-workspace" });
    const open = pushNavigationAction("workspace", pending);
    expect(open).toMatchObject({
      kind: "open",
      path: `/channel/${channelId}?messageId=${uuidOf(8, 3)}`,
    });
    run.controller.pushNavigated(pending?.id ?? 0);
    expect(run.controller.getSnapshot().pendingPush).toBeNull();
    // The same tap delivered again is not opened twice.
    device.tap(tapFor(designWorkspace.id));
    expect(run.controller.getSnapshot().pendingPush).toBeNull();
  });

  it("opens a doc push's tap in its workspace, at its comment, even from a cold start", async () => {
    const server = fakeServer();
    server.workspacesOf.set(ada.id, [acmeWorkspace, designWorkspace]);
    const storage = memoryStorage();
    const database = new DatabaseSync(":memory:");
    const first = await setup({ server, storage, database });
    await first.controller.signInWithGoogle();
    await first.controller.enterWorkspace(acmeWorkspace.id);
    await first.controller.stop();

    const docId = uuidOf(5, 8);
    const commentId = uuidOf(6, 8);
    const device = fakePushPlatform();
    device.setFirstTap({
      id: "cold-doc",
      data: { kind: "doc", workspaceId: designWorkspace.id, docId, commentId },
    });
    const relaunch = await setup({ server, storage, database, push: device.platform });
    await settle();
    const pending = relaunch.controller.getSnapshot().pendingPush;
    expect(pending).toMatchObject({
      workspaceId: designWorkspace.id,
      path: `/doc/${docId}?commentId=${commentId}`,
    });
    expect(relaunch.destination()).toEqual({
      screen: "workspace",
      workspaceId: designWorkspace.id,
    });
    relaunch.controller.pushNavigated(pending?.id ?? 0);

    // A public link's push opens the doc itself, switching back to its workspace.
    device.tap({ id: "warm-doc", data: { kind: "doc", workspaceId: acmeWorkspace.id, docId } });
    expect(relaunch.controller.getSnapshot()).toMatchObject({
      enteredWorkspaceId: acmeWorkspace.id,
      pendingPush: { workspaceId: acmeWorkspace.id, path: `/doc/${docId}` },
    });
    // A doc push with an id that is not a UUID opens nothing.
    relaunch.controller.pushNavigated(relaunch.controller.getSnapshot().pendingPush?.id ?? 0);
    device.tap({
      id: "bad-doc",
      data: { kind: "doc", workspaceId: acmeWorkspace.id, docId: "../sign-in" },
    });
    expect(relaunch.controller.getSnapshot().pendingPush).toBeNull();
  });

  it("opens a doc link in its workspace, and nothing for a workspace the person is not in", async () => {
    const server = fakeServer();
    server.workspacesOf.set(ada.id, [acmeWorkspace, designWorkspace]);
    const run = await setup({ server });
    await run.controller.signInWithGoogle();
    await run.controller.enterWorkspace(acmeWorkspace.id);
    const docId = uuidOf(5, 9);

    expect(run.controller.openDocLink({ workspaceId: uuidOf(7, 7), docId })).toBe(false);
    expect(run.controller.getSnapshot()).toMatchObject({
      enteredWorkspaceId: acmeWorkspace.id,
      pendingPush: null,
    });

    expect(run.controller.openDocLink({ workspaceId: designWorkspace.id, docId })).toBe(true);
    expect(run.controller.getSnapshot()).toMatchObject({
      enteredWorkspaceId: designWorkspace.id,
      pendingPush: { workspaceId: designWorkspace.id, path: `/doc/${docId}` },
    });
  });

  it("opens a tap while creating a workspace, after going into the tap's workspace", async () => {
    const server = fakeServer();
    server.workspacesOf.set(ada.id, [acmeWorkspace]);
    const device = fakePushPlatform();
    const run = await setup({ server, push: device.platform });
    await run.controller.signInWithGoogle();
    run.controller.leaveWorkspace();
    device.tap(tapFor(acmeWorkspace.id));
    const pending = run.controller.getSnapshot().pendingPush;
    expect(pending?.workspaceId).toBe(acmeWorkspace.id);
    expect(pushNavigationAction("create-workspace", pending)).toEqual({ kind: "enter-workspace" });
    expect(run.controller.getSnapshot().enteredWorkspaceId).toBe(acmeWorkspace.id);
  });

  it("drops a tap for a workspace the active account is not in", async () => {
    const server = fakeServer();
    server.workspacesOf.set(ada.id, [acmeWorkspace, designWorkspace]);
    const device = fakePushPlatform();
    const run = await setup({ server, push: device.platform });
    await run.controller.signInWithGoogle();
    await run.controller.enterWorkspace(acmeWorkspace.id);
    device.tap(tapFor(uuidOf(99, 1)));
    expect(run.controller.getSnapshot()).toMatchObject({
      pendingPush: null,
      enteredWorkspaceId: acmeWorkspace.id,
    });
  });

  it("keeps a tap that opened the app until the account's workspaces are known", async () => {
    const server = fakeServer();
    server.workspacesOf.set(ada.id, [acmeWorkspace, designWorkspace]);
    const storage = memoryStorage();
    const database = new DatabaseSync(":memory:");
    const first = await setup({ server, storage, database });
    await first.controller.signInWithGoogle();
    await first.controller.stop();

    const device = fakePushPlatform();
    device.setFirstTap(tapFor(designWorkspace.id, "cold"));
    const relaunch = await setup({ server, storage, database, push: device.platform });
    await settle();
    expect(relaunch.controller.getSnapshot().pendingPush).toMatchObject({
      workspaceId: designWorkspace.id,
    });
    expect(relaunch.destination()).toEqual({
      screen: "workspace",
      workspaceId: designWorkspace.id,
    });
  });

  it("sends nothing about pushes from a phone without them", async () => {
    const server = fakeServer();
    server.workspacesOf.set(ada.id, [acmeWorkspace]);
    const run = await setup({ server });
    await run.controller.signInWithGoogle();
    await run.controller.signOut();
    expect(pushRequests(run.requests).map(({ call }) => call)).toEqual(["POST /api/auth/sign-out"]);
  });

  it("drops a waiting push tap if the person enters another workspace or signs out", async () => {
    const server = fakeServer();
    server.workspacesOf.set(ada.id, [acmeWorkspace, designWorkspace]);
    const device = fakePushPlatform();
    const run = await setup({ server, push: device.platform });
    await run.controller.signInWithGoogle();
    device.tap(tapFor(designWorkspace.id, "tap-switch-workspace"));
    expect(run.controller.getSnapshot().pendingPush?.workspaceId).toBe(designWorkspace.id);

    // Entering another workspace (e.g. accepting an invite or picking another workspace) drops the old tap.
    await run.controller.enterWorkspace(acmeWorkspace.id);
    expect(run.controller.getSnapshot().pendingPush).toBeNull();

    // Signing out also drops any waiting tap.
    device.tap(tapFor(designWorkspace.id, "tap-before-signout"));
    expect(run.controller.getSnapshot().pendingPush?.workspaceId).toBe(designWorkspace.id);
    await run.controller.signOut();
    expect(run.controller.getSnapshot().pendingPush).toBeNull();
  });
});

describe("session controller without a working Keychain", () => {
  it("shows sign-in instead of staying on the splash, and says why a sign-in could not be kept", async () => {
    const broken = memoryStorage();
    const failing = {
      ...broken,
      getItem: () => Promise.reject(new Error("Keychain locked")),
      setItem: () => Promise.reject(new Error("Keychain locked")),
    };
    const { controller } = await setup({
      storage: Object.assign(failing, { items: broken.items }),
    });
    expect(controller.getSnapshot().phase).toBe("signed-out");
    await controller.signInWithGoogle();
    expect(controller.getSnapshot().phase).toBe("signed-out");
    expect(controller.getSnapshot().signIn.problem).toMatch(/couldn't keep your sign-in/);
  });
});

/** Ada signed in, in Acme (the owner) with Design beside it, and Workspace settings open. */
const settingsRun = async (
  options: { readonly role?: "owner" | "member"; readonly files?: FilePlatform } = {},
) => {
  const server = fakeServer();
  server.workspacesOf.set(ada.id, [
    { ...acmeWorkspace, role: options.role ?? "owner" },
    designWorkspace,
  ]);
  const run = await setup({
    server,
    ...(options.files === undefined ? {} : { files: options.files }),
  });
  await run.controller.signInWithGoogle();
  await run.controller.enterWorkspace(acmeWorkspace.id);
  const settings = createWorkspaceSettingsController(run.controller.settings);
  settings.start();
  await settle();
  return { ...run, settings };
};

const names = (controller: ReturnType<typeof createSessionController>) => {
  const listed = controller.getSnapshot().workspaces;
  return listed.status === "loaded" ? listed.workspaces.map(({ name }) => name) : [];
};

describe("session controller: workspace settings", () => {
  it("shows a rename everywhere at once, and keeps it in the cache", async () => {
    const { controller, settings, database } = await settingsRun();
    expect(await settings.rename("Acme Labs")).toEqual({ ok: true, value: undefined });
    expect(names(controller)).toEqual(["Acme Labs", "Acme Design"]);
    const cached = await (await openCacheDb(nodeSqliteDriver(database))).listWorkspaces(ada.id);
    expect(cached.map(({ name }) => name)).toEqual(["Acme Labs", "Acme Design"]);
  });

  it("never lets a workspace list asked for before a rename paint the old name back", async () => {
    const { controller, settings, server } = await settingsRun();
    const open = server.holdLists();
    const refreshing = controller.refreshWorkspaces();
    await settle();
    expect(await settings.rename("Acme Labs")).toEqual({ ok: true, value: undefined });
    open();
    await refreshing;
    await settle();
    expect(names(controller)).toEqual(["Acme Labs", "Acme Design"]);
  });

  it("ends the session when a setting's write finds the token dead", async () => {
    const { controller, settings, server } = await settingsRun();
    server.tokens.clear();
    expect(await settings.rename("Acme Labs")).toMatchObject({ ok: false });
    await settle();
    expect(controller.getSnapshot().phase).toBe("signed-out");
  });

  it("moves into the only workspace left after leaving, and forgets what it kept of the one left", async () => {
    const { controller, settings, database, destination } = await settingsRun({ role: "member" });
    const cache = await openCacheDb(nodeSqliteDriver(database));
    for (const workspaceId of [acmeWorkspace.id, designWorkspace.id]) {
      await cache.enqueueMessage(ada.id, {
        clientMessageId: `q-${workspaceId}`,
        workspaceId,
        channelId: uuidOf(9),
        body: "unsent",
        parentMessageId: null,
        broadcastToChannel: false,
        createdAt: 1,
      });
    }
    expect(await settings.unsentCount()).toBe(1);
    expect(await settings.leave()).toEqual({ ok: true, value: undefined });
    expect(names(controller)).toEqual(["Acme Design"]);
    expect(destination()).toEqual({ screen: "workspace", workspaceId: designWorkspace.id });
    expect(controller.workspace.getSnapshot().workspaceId).toBe(designWorkspace.id);
    expect((await cache.listQueuedMessages(ada.id)).map(({ workspaceId }) => workspaceId)).toEqual([
      designWorkspace.id,
    ]);
    expect(await cache.getMeta(ada.id, metaKeys.lastWorkspaceId)).toBeUndefined();
    expect((await cache.listWorkspaces(ada.id)).map(({ id }) => id)).toEqual([designWorkspace.id]);
  });

  it("sends someone who left their last workspace to create one", async () => {
    const server = fakeServer();
    server.workspacesOf.set(ada.id, [{ ...acmeWorkspace, role: "member" }]);
    const run = await setup({ server });
    await run.controller.signInWithGoogle();
    const settings = createWorkspaceSettingsController(run.controller.settings);
    settings.start();
    await settle();
    expect(await settings.leave()).toEqual({ ok: true, value: undefined });
    expect(run.destination()).toEqual({ screen: "create-workspace" });
    expect(run.controller.workspace.getSnapshot().status).toBe("idle");
  });

  it("clears the local cache, keeping the session, unsent messages, drafts and the installation id", async () => {
    const wipes: Array<string> = [];
    const files: FilePlatform = {
      ...noFilePlatform,
      transfer: {
        ...noFilePlatform.transfer,
        wipe: () => {
          wipes.push("everything");
          return Promise.resolve();
        },
        wipeDownloads: () => {
          wipes.push("downloads");
          return Promise.resolve();
        },
      },
    };
    const { controller, database, storage, requests } = await settingsRun({ files });
    wipes.length = 0;
    const cache = await openCacheDb(nodeSqliteDriver(database));
    const place = { accountId: ada.id, workspaceId: acmeWorkspace.id, channelId: uuidOf(9) };
    await cache.setDeviceMeta(deviceMetaKeys.installationId, "install-1");
    await cache.replaceChannels(ada.id, acmeWorkspace.id, [
      {
        id: uuidOf(9),
        kind: "channel",
        name: "general",
        topic: null,
        unreadCount: 3,
        mentionCount: 0,
        isFavorite: false,
        isSlackLinked: false,
        isExternal: false,
        notify: null,
        payload: null,
        latestSequence: 5,
        lastReadSequence: 2,
        isHidden: false,
      },
    ]);
    await cache.saveMessages(place, [
      { messageId: "m1", sequence: 1, position: 1, parentMessageId: null, payload: "{}" },
    ]);
    await seedDraft(
      cache,
      ada.id,
      acmeWorkspace.id,
      cachedDraft("half a thought", { channelId: uuidOf(9) }),
    );
    await cache.enqueueMessage(ada.id, {
      clientMessageId: "q-1",
      workspaceId: acmeWorkspace.id,
      channelId: uuidOf(9),
      body: "unsent",
      parentMessageId: null,
      broadcastToChannel: false,
      createdAt: 1,
    });
    const askedBefore = requests.length;

    expect(await controller.clearLocalCache()).toEqual({ ok: true, value: undefined });

    // Only the downloads: the pickers' copies of files waiting to send stay.
    expect(wipes).toEqual(["downloads"]);
    expect(await cache.listChannels(ada.id, acmeWorkspace.id)).toEqual([]);
    expect(await cache.listMessages(place, { limit: 10 })).toEqual([]);
    expect(await storedDraftText(cache, { ...place, parentMessageId: null })).toBe(
      "half a thought",
    );
    expect(
      (await cache.listQueuedMessages(ada.id)).map(({ clientMessageId }) => clientMessageId),
    ).toEqual(["q-1"]);
    expect(await cache.getDeviceMeta(deviceMetaKeys.installationId)).toBe("install-1");
    expect(storage.items.get(sessionKeyOf(ada.id))).toBe("session-1");
    expect(controller.getSnapshot().phase).toBe("signed-in");
    // The workspace on screen loads again from the server.
    const reloaded = requests
      .slice(askedBefore)
      .map((request) => `${request.method} ${request.url.slice(serverOrigin.length)}`);
    expect(reloaded).toContain(`GET /api/workspaces/${acmeWorkspace.id}/channels`);
    expect(reloaded).toContain(`GET /api/workspaces/${acmeWorkspace.id}/members`);
  });

  it("shows the build and server in diagnostics, never the session token", async () => {
    const { controller } = await settingsRun();
    const rows = controller.diagnostics();
    expect(rows.map(({ label }) => label)).toEqual(["Version", "Build", "Server"]);
    expect(rows.find(({ label }) => label === "Server")?.value).toBe("work.zeke.so");
    expect(JSON.stringify(rows)).not.toContain("session-1");
  });
});
