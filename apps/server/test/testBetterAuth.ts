import {
  Database,
  findWorkspaceAuthPolicyForUser,
  makeAuthDatabase,
  makeDatabase,
  takeDocIdsForSessions,
} from "@zeke/db";
import {
  makeScopedAuthDatabaseForTests,
  makeScopedDatabaseForTests,
  refuseDevelopmentDatabase,
  testDatabaseUrl,
} from "@zeke/db/testing";
import { localServerOrigin } from "@zeke/shared";
import { RuntimeContext } from "alchemy";
import { makeSignature } from "better-auth/crypto";
import { Context, Effect, Exit, Logger, Redacted, Scope } from "effect";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Analytics, type AnalyticsService } from "../src/analytics/Analytics.ts";
import {
  AnalyticsPreferences,
  type AnalyticsPreferencesService,
} from "../src/AnalyticsPreferences.ts";
import { AndroidAssetLinks } from "../src/androidAssetLinks.ts";
import { AppleAppSiteAssociation } from "../src/appleAppSiteAssociation.ts";
import { Auth, notSignedIn } from "../src/Auth.ts";
import { authFromBetterAuth, type BetterAuthServer, makeBetterAuth } from "../src/betterAuth.ts";
import { Channels } from "../src/Channels.ts";
import { Conversations } from "../src/Conversations.ts";
import { DatabaseHealth } from "../src/DatabaseHealth.ts";
import { DocMedia } from "../src/DocMedia.ts";
import { DocRooms, docRoomsAtOnce } from "../src/DocRooms.ts";
import { Docs } from "../src/Docs.ts";
import { Spaces } from "../src/Spaces.ts";
import { Downloads } from "../src/Downloads.ts";
import { CustomEmoji } from "../src/CustomEmoji.ts";
import { FileStore } from "../src/FileStore.ts";
import { handleRequest } from "../src/handleRequest.ts";
import { Invites } from "../src/Invites.ts";
import { Members } from "../src/Members.ts";
import { MessageFiles } from "../src/MessageFiles.ts";
import { Messages } from "../src/Messages.ts";
import { Inbox } from "../src/Inbox.ts";
import { Pins } from "../src/Pins.ts";
import { SavedItems } from "../src/SavedItems.ts";
import { Search } from "../src/Search.ts";
import { NotificationSettings } from "../src/NotificationSettings.ts";
import { Push } from "../src/Push.ts";
import type { DelayedPushJob, PushJob, PushWork } from "../src/push/pushJobs.ts";
import { PushDevices } from "../src/PushDevices.ts";
import { Rooms } from "../src/Rooms.ts";
import { RoutingNotes } from "../src/RoutingNotes.ts";
import { Slack } from "../src/Slack.ts";
import { LinkPreviews } from "../src/LinkPreviews.ts";
import { Workspaces } from "../src/Workspaces.ts";
import { makeFakeEmail } from "./fakeEmail.ts";
import { makeMemoryFileStore } from "./memoryFileStore.ts";
import { makeRecordingDocRooms } from "./testDocRooms.ts";
import { makeRecordingRooms } from "./testRooms.ts";

/**
 * Better Auth over the test database of the real local Postgres, for tests.
 * Users and sessions are created here, in test code, through Better Auth's
 * own internal adapter: the server has no sign-in path other than Google.
 */

/** Obviously fake values; tests never see a real secret. */
export const testSecrets = {
  betterAuthSecret: Redacted.make("test-only-better-auth-secret-0000000000000000"),
  googleClientId: Redacted.make("test-only-client-id.apps.googleusercontent.com"),
  googleClientSecret: Redacted.make("test-only-google-client-secret"),
};

/** Better Auth over the database at `url`, with the test secrets, at the local address. */
export const makeTestBetterAuth = (url = testDatabaseUrl) =>
  makeBetterAuth(
    makeAuthDatabase(Effect.succeed(Redacted.make(refuseDevelopmentDatabase(url)))),
    testSecrets,
    localServerOrigin,
  );

/** The database at `url`, through `@zeke/db`'s operations only. */
export const makeTestDatabase = (url = testDatabaseUrl) =>
  makeDatabase(Effect.succeed(Redacted.make(refuseDevelopmentDatabase(url))));

/** A `not signed in` `Auth` that never touches a database. */
export const fakeNotSignedInAuth = Auth.of({
  signInAvailable: true,
  handleAuthRequest: Effect.succeed(HttpServerResponse.text("Better Auth")),
  currentUser: Effect.fail(notSignedIn),
  currentSession: Effect.fail(notSignedIn),
});

/** A signed-in `Auth` that never touches a database: Ada, with one session. */
export const fakeSignedInAuth = Auth.of({
  signInAvailable: true,
  handleAuthRequest: Effect.succeed(HttpServerResponse.text("Better Auth")),
  currentUser: Effect.succeed({ id: "user-1", name: "Ada", email: "ada@example.com" }),
  currentSession: Effect.succeed({
    user: { id: "user-1", name: "Ada", email: "ada@example.com" },
    sessionId: "session-1",
    expiresAt: new Date(Date.now() + 24 * 60 * 60_000),
  }),
});

/** The services behind the routes that need a database; each is unavailable unless given. */
export interface TestServices {
  readonly workspaces?: Workspaces["Service"];
  readonly members?: Members["Service"];
  readonly invites?: Invites["Service"];
  readonly channels?: Channels["Service"];
  readonly conversations?: Conversations["Service"];
  readonly docs?: Docs["Service"];
  readonly spaces?: Spaces["Service"];
  readonly docMedia?: DocMedia["Service"];
  readonly docRooms?: DocRooms["Service"];
  readonly messages?: Messages["Service"];
  readonly messageFiles?: MessageFiles["Service"];
  readonly fileStore?: FileStore["Service"];
  readonly customEmoji?: CustomEmoji["Service"];
  readonly notificationSettings?: NotificationSettings["Service"];
  readonly analyticsPreferences?: AnalyticsPreferencesService;
  readonly analytics?: AnalyticsService;
  readonly pushDevices?: PushDevices["Service"];
  readonly push?: Push["Service"];
  readonly inbox?: Inbox["Service"];
  readonly search?: Search["Service"];
  readonly pins?: Pins["Service"];
  readonly savedItems?: SavedItems["Service"];
  readonly routingNotes?: RoutingNotes["Service"];
  readonly rooms?: Rooms["Service"];
  readonly slack?: Slack["Service"];
  readonly linkPreviews?: LinkPreviews["Service"];
  readonly appleAppSiteAssociation?: AppleAppSiteAssociation["Service"];
  readonly androidAssetLinks?: AndroidAssetLinks["Service"];
}

/**
 * The Worker's handler with `auth` and `services`, as a Promise-returning
 * `fetch`. Requests go to the local Worker's address, the `baseURL` Better
 * Auth is built with.
 */
export const makeTestHandler = (
  auth: Auth["Service"],
  services: TestServices = {},
  /** Collects every line the handler logs, when given. */
  logLines?: Array<string>,
) => {
  const collect = Logger.make((logOptions) => {
    logLines?.push(JSON.stringify(Logger.formatStructured.log(logOptions)));
  });
  const withLogs = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    logLines === undefined ? effect : effect.pipe(Effect.provide(Logger.layer([collect])));
  const handler = HttpEffect.toWebHandler(
    withLogs(
      handleRequest.pipe(
        Effect.provideService(Docs, services.docs ?? Docs.unavailable),
        Effect.provideService(Spaces, services.spaces ?? Spaces.unavailable),
        Effect.provideService(DocMedia, services.docMedia ?? DocMedia.unavailable),
        Effect.provideService(DocRooms, services.docRooms ?? DocRooms.none),
        Effect.provideService(
          AndroidAssetLinks,
          services.androidAssetLinks ?? AndroidAssetLinks.none,
        ),
      ),
    ).pipe(
      Effect.provideService(DatabaseHealth, DatabaseHealth.none),
      Effect.provideService(Auth, auth),
      Effect.provideService(Workspaces, services.workspaces ?? Workspaces.unavailable),
      Effect.provideService(Members, services.members ?? Members.unavailable),
      Effect.provideService(Invites, services.invites ?? Invites.unavailable),
      Effect.provideService(Channels, services.channels ?? Channels.unavailable),
      Effect.provideService(Conversations, services.conversations ?? Conversations.unavailable),
      Effect.provideService(Messages, services.messages ?? Messages.unavailable),
      Effect.provideService(MessageFiles, services.messageFiles ?? MessageFiles.unavailable),
      Effect.provideService(FileStore, services.fileStore ?? FileStore.unavailable),
      Effect.provideService(CustomEmoji, services.customEmoji ?? CustomEmoji.unavailable),
      // One provide for the account's services: a pipe takes at most 20 steps.
      Effect.provide(
        Context.make(
          NotificationSettings,
          services.notificationSettings ?? NotificationSettings.unavailable,
        ).pipe(
          Context.add(
            AnalyticsPreferences,
            services.analyticsPreferences ?? AnalyticsPreferences.unavailable,
          ),
          Context.add(Analytics, services.analytics ?? Analytics.disabled),
          Context.add(PushDevices, services.pushDevices ?? PushDevices.unavailable),
          Context.add(Push, services.push ?? Push.none),
          Context.add(Pins, services.pins ?? Pins.unavailable),
          Context.add(SavedItems, services.savedItems ?? SavedItems.unavailable),
        ),
      ),
      Effect.provideService(Inbox, services.inbox ?? Inbox.unavailable),
      Effect.provideService(Search, services.search ?? Search.unavailable),
      Effect.provideService(RoutingNotes, services.routingNotes ?? RoutingNotes.unavailable),
      Effect.provideService(Rooms, services.rooms ?? Rooms.unavailable),
      Effect.provideService(Downloads, Downloads.none),
      Effect.provideService(
        AppleAppSiteAssociation,
        services.appleAppSiteAssociation ?? AppleAppSiteAssociation.none,
      ),
      Effect.provideService(Slack, services.slack ?? Slack.unavailable),
      Effect.provideService(LinkPreviews, services.linkPreviews ?? LinkPreviews.none),
    ),
  );
  return (path: string, init?: RequestInit) =>
    handler(new Request(new URL(path, localServerOrigin), init));
};

/** The same handler, as an Effect-returning `fetch`. */
export const makeTestFetch = (
  auth: Auth["Service"],
  services: TestServices = {},
  logLines?: Array<string>,
) => {
  const handler = makeTestHandler(auth, services, logLines);
  return (path: string, init?: RequestInit) => Effect.promise(() => handler(path, init));
};

/**
 * A push queue that keeps every job sent to it (`jobs`, and the delayed
 * ones in `retries` too), for a test to hand the consumer.
 */
export const makeRecordingPushWork = () => {
  const jobs: Array<PushJob> = [];
  const retries: Array<DelayedPushJob> = [];
  const work: PushWork = {
    enqueue: (sent) => Effect.sync(() => void jobs.push(...sent)),
    enqueueDelayed: (sent) =>
      Effect.sync(() => {
        for (const item of sent) {
          retries.push(item);
          jobs.push(item.job);
        }
        return true;
      }),
  };
  return { work, jobs, retries };
};

let sharedPools: {
  readonly scope: Scope.Closeable;
  readonly ready: Promise<{
    readonly betterAuth: BetterAuthServer;
    readonly database: Effect.Success<ReturnType<typeof makeScopedDatabaseForTests>>;
  }>;
} | null = null;

const getSharedTestPools = () =>
  Effect.suspend(() => {
    if (sharedPools === null) {
      const scope = Scope.makeUnsafe();
      const ready = Effect.runPromise(
        Effect.gen(function* () {
          const database = yield* makeScopedDatabaseForTests(testDatabaseUrl);
          const betterAuth = yield* makeBetterAuth(
            yield* makeScopedAuthDatabaseForTests(testDatabaseUrl),
            testSecrets,
            localServerOrigin,
            {
              resolveWorkspacePolicy: ({ userId, email }) =>
                Effect.runPromise(
                  findWorkspaceAuthPolicyForUser(userId, email).pipe(
                    Effect.provideService(Database, database),
                  ),
                ),
            },
          );
          return { betterAuth, database };
        }).pipe(Scope.provide(scope)),
      ).catch((error) => {
        if (sharedPools?.scope === scope) {
          sharedPools = null;
        }
        return Effect.runPromise(Scope.close(scope, Exit.void)).then(() => Promise.reject(error));
      });
      sharedPools = { scope, ready };
    }
    const current = sharedPools;
    return Effect.promise(() => current.ready);
  });

/** Closes the per-file shared Postgres pools used by {@link makeSignInServer}. */
export const closeSharedTestPools = async () => {
  const current = sharedPools;
  sharedPools = null;
  if (current !== null) {
    await current.ready.catch(() => undefined);
    await Effect.runPromise(Scope.close(current.scope, Exit.void));
  }
};

/**
 * Builds Better Auth, the workspace, member, invite, channel, conversation, message,
 * push device and routing note services and a `fetch` to the Worker over
 * them, all on the test database, with rooms that record what they are
 * told (`roomsTold`) and a push queue that keeps its jobs (`pushJobs`).
 * `database` is for `@zeke/db/testing`.
 */
export const makeSignInServer = Effect.gen(function* () {
  // Share one pair of pools per test file (closed in `setup.ts` `afterAll`)
  // instead of opening and tearing down ~1,600 pools across route tests.
  const { betterAuth, database } = yield* getSharedTestPools();
  const recordedRooms = makeRecordingRooms();
  const recordedDocRooms = makeRecordingDocRooms();
  const auth = authFromBetterAuth(betterAuth, {
    database,
    secret: testSecrets.betterAuthSecret,
    publicOrigin: localServerOrigin,
    onSessionExpired: (sessionId) =>
      recordedDocRooms.docRooms.inBackground(
        takeDocIdsForSessions([sessionId]).pipe(
          Effect.provideService(Database, database),
          Effect.flatMap((connections) =>
            Effect.forEach(
              connections,
              ({ docId, sessionId: endedId }) =>
                recordedDocRooms.docRooms.sessionEnded(docId, endedId),
              { concurrency: docRoomsAtOnce, discard: true },
            ),
          ),
          Effect.catchCause(() => Effect.void),
        ),
      ),
  });
  const fileStore = makeMemoryFileStore();
  const fakeEmail = makeFakeEmail();
  const pushWork = makeRecordingPushWork();
  const services = {
    workspaces: Workspaces.fromDatabase(database, fileStore.store),
    members: Members.fromDatabase(database),
    invites: Invites.fromDatabase(database, localServerOrigin, fakeEmail.email),
    channels: Channels.fromDatabase(database),
    conversations: Conversations.fromDatabase(database),
    docs: Docs.fromDatabase(database, localServerOrigin),
    spaces: Spaces.fromDatabase(database),
    docMedia: DocMedia.fromDatabase(database, fileStore.store),
    docRooms: recordedDocRooms.docRooms,
    messages: Messages.fromDatabase(database),
    messageFiles: MessageFiles.fromDatabase(database),
    fileStore: fileStore.store,
    customEmoji: CustomEmoji.fromDatabase(database, fileStore.store),
    notificationSettings: NotificationSettings.fromDatabase(database),
    analyticsPreferences: AnalyticsPreferences.fromDatabase(database),
    pushDevices: PushDevices.fromDatabase(database),
    push: Push.make(
      pushWork.work,
      recordedRooms.rooms.inBackground,
      PushDevices.fromDatabase(database).hasDevice,
    ),
    inbox: Inbox.fromDatabase(database),
    search: Search.fromDatabase(database),
    pins: Pins.fromDatabase(database),
    savedItems: SavedItems.fromDatabase(database),
    routingNotes: RoutingNotes.fromDatabase(database),
    rooms: recordedRooms.rooms,
  };
  const handler = makeTestHandler(auth, services);
  return {
    betterAuth,
    auth,
    database,
    recordedRooms,
    recordedDocRooms,
    memoryFiles: fileStore,
    fakeEmail,
    pushWork,
    pushJobs: pushWork.jobs,
    ...services,
    fetch: (path: string, init?: RequestInit) => Effect.promise(() => handler(path, init)),
    handler,
  };
});

type BetterAuthInstance = Effect.Success<BetterAuthServer["auth"]>;
type AuthContext = Awaited<BetterAuthInstance["$context"]>;

/**
 * Runs `use` with the Better Auth instance a request would get. The scope
 * opens and closes the database pool around it.
 */
export const withBetterAuth = <A>(
  betterAuth: BetterAuthServer,
  use: (auth: BetterAuthInstance) => Promise<A>,
) =>
  Effect.gen(function* () {
    const auth = yield* betterAuth.auth;
    return yield* Effect.promise(() => use(auth));
  }).pipe(Effect.scoped, Effect.provide(RuntimeContext.phantom));

/** Runs `use` with Better Auth's internal context, as a request sees it. */
export const withAuthContext = <A>(
  betterAuth: BetterAuthServer,
  use: (context: AuthContext) => Promise<A>,
) => withBetterAuth(betterAuth, async (auth) => use(await auth.$context));

export interface TestSession {
  readonly user: { readonly id: string; readonly name: string; readonly email: string };
  /** The session token, as the desktop app holds it. */
  readonly token: string;
  /** The session's id, which live delivery keeps in place of the token. */
  readonly sessionId: string;
  /** The `Cookie` header a browser sends, signed as Better Auth signs it. */
  readonly cookie: string;
}

/**
 * Creates a user as Google sign-in would (a user with a Google account),
 * and a session for them. The email is unique, so tests repeat on a
 * database that keeps its data. Delete the user with {@link deleteUser}.
 */
export const createSignedInUser = (betterAuth: BetterAuthServer, name: string) =>
  withAuthContext(betterAuth, async (context): Promise<TestSession> => {
    const email = `${name.toLowerCase()}-${crypto.randomUUID()}@test.invalid`;
    const { user } = await context.internalAdapter.createOAuthUser(
      { name, email, emailVerified: true },
      {
        providerId: "google",
        accountId: crypto.randomUUID(),
        accessToken: "fake-google-access-token",
        refreshToken: "fake-google-refresh-token",
        idToken: "fake-google-id-token",
        scope: "openid email profile",
      },
    );
    const session = await context.internalAdapter.createSession(user.id);
    const signedToken = `${session.token}.${await makeSignature(session.token, context.secret)}`;
    const cookie = `${context.authCookies.sessionToken.name}=${encodeURIComponent(signedToken)}`;
    return {
      user: { id: user.id, name: user.name, email: user.email },
      token: session.token,
      sessionId: session.id,
      cookie,
    };
  });

/** Deletes a test user with their sessions and accounts. */
export const deleteUser = (betterAuth: BetterAuthServer, userId: string) =>
  withAuthContext(betterAuth, (context) => context.internalAdapter.deleteUser(userId));
