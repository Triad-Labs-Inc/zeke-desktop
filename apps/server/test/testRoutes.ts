import { assert } from "@effect/vitest";
import { Database } from "@zeke/db";
import { addWorkspaceMemberForTests, deleteWorkspacesOfUserForTests } from "@zeke/db/testing";
import { Workspace, workspaceInvitesPath, workspacesPath, type WorkspaceRole } from "@zeke/shared";
import { Effect, Schema } from "effect";
import {
  createSignedInUser,
  deleteUser,
  makeSignInServer,
  type TestSession,
} from "./testBetterAuth.ts";

/**
 * What the route tests against the real local Postgres share: requests,
 * reading answers, and signed-in users and a team that are deleted after
 * each test, on the test database. Start the local Postgres first:
 * `pnpm db:up`.
 */

/** Long enough for a test that signs in several people through Better Auth. */
export const timeout = 20_000;

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

export const jsonHeaders = (token: string) => ({
  ...bearer(token),
  "content-type": "application/json",
});

/** A request with a JSON body, as the desktop app sends it. */
export const jsonRequest = (method: string, token: string, body: unknown): RequestInit => ({
  method,
  headers: jsonHeaders(token),
  body: JSON.stringify(body),
});

/**
 * Reads a response's JSON body and decodes it with `schema`, after checking
 * the status, the content type and that no cache may keep it.
 */
export const expectJson = <A>(response: Response, status: number, schema: Schema.Decoder<A>) =>
  Effect.gen(function* () {
    assert.strictEqual(response.status, status);
    assert.strictEqual(response.headers.get("cache-control"), "no-store");
    assert.match(response.headers.get("content-type") ?? "", /application\/json/);
    const body: unknown = yield* Effect.promise(() => response.json());
    return yield* Schema.decodeUnknownEffect(schema)(body);
  });

/** The raw body text, to compare two answers byte for byte. */
export const bodyText = (response: Response) => Effect.promise(() => response.text());

/** Runs `effect` on `database`, in a scope of its own (the pool is the test's). */
export const onDatabase = <A, E>(
  database: Database["Service"],
  effect: Effect.Effect<A, E, Database>,
) => effect.pipe(Effect.provideService(Database, database), Effect.scoped);

type SignInServer = Effect.Success<typeof makeSignInServer>;

/** The sign-in server, and `signIn` to create a signed-in user on it. */
export interface TestServer extends SignInServer {
  readonly signIn: (name: string) => Effect.Effect<TestSession>;
}

/**
 * Runs `use` with the server from `makeSignInServer` and its `signIn`. Every
 * user `signIn` created is deleted afterwards, with every workspace they
 * created or belong to, also when `use` fails or an assertion in it throws.
 */
export const withSignInServer = <A, E, R>(use: (server: TestServer) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const server = yield* makeSignInServer;
    const sessions: Array<TestSession> = [];
    const signIn = (name: string) =>
      createSignedInUser(server.betterAuth, name).pipe(
        Effect.tap((session) => Effect.sync(() => sessions.push(session))),
      );
    const cleanUp = Effect.suspend(() =>
      Effect.forEach(
        sessions,
        (session) => onDatabase(server.database, deleteWorkspacesOfUserForTests(session.user.id)),
        { discard: true },
      ).pipe(
        Effect.andThen(
          Effect.forEach(sessions, (session) => deleteUser(server.betterAuth, session.user.id), {
            concurrency: 5,
            discard: true,
          }),
        ),
      ),
    ).pipe(Effect.orDie);
    return yield* use({ ...server, signIn }).pipe(Effect.ensuring(cleanUp));
  });

/**
 * A workspace named "Team" that Ada owns, made through the routes, with
 * Grace as admin, Linus as member and Mary as guest, and Eve outside it.
 */
const makeTeam = (server: TestServer) =>
  Effect.gen(function* () {
    const [ada, grace, linus, mary, eve] = yield* Effect.all(
      [
        server.signIn("Ada"),
        server.signIn("Grace"),
        server.signIn("Linus"),
        server.signIn("Mary"),
        server.signIn("Eve"),
      ],
      { concurrency: 5 },
    );
    const created = yield* server.fetch(
      workspacesPath,
      jsonRequest("POST", ada.token, { name: "Team" }),
    );
    const workspace = yield* expectJson(created, 200, Workspace);
    /** Adds `session` to the team with `role`, and for a guest an optional end date. */
    const add = (session: TestSession, role: WorkspaceRole, accessEndsAt?: Date) =>
      onDatabase(
        server.database,
        addWorkspaceMemberForTests({
          workspaceId: workspace.id,
          userId: session.user.id,
          role,
          ...(accessEndsAt === undefined ? {} : { accessEndsAt }),
        }),
      );
    yield* Effect.all([add(grace, "admin"), add(linus, "member"), add(mary, "guest")], {
      concurrency: 3,
    });
    /** `POST /api/workspaces/<team>/invites` with `body`, as `session`. */
    const createInvite = (session: TestSession, body: unknown) =>
      server.fetch(workspaceInvitesPath(workspace.id), jsonRequest("POST", session.token, body));
    return {
      ...server,
      workspaceId: workspace.id,
      ada,
      grace,
      linus,
      mary,
      eve,
      add,
      createInvite,
    };
  });

export type Team = Effect.Success<ReturnType<typeof makeTeam>>;

/** Runs `use` with a new team on a new server; see `withSignInServer` for the clean-up. */
export const withTeam = <A, E, R>(use: (team: Team) => Effect.Effect<A, E, R>) =>
  withSignInServer((server) => makeTeam(server).pipe(Effect.flatMap(use)));

/** A JSON value with every key of positions taken out, at any depth. */
export const withoutPositions = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(withoutPositions);
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !["position", "parentPosition", "latestPosition"].includes(key))
        .map(([key, inner]) => [key, withoutPositions(inner)]),
    );
  }
  return value;
};

/** What no answer by sequence holds: anything of positions or of a link's line. */
export const assertNothingByPosition = (body: string) => {
  for (const word of ['"position"', "latestPosition", "parentPosition", "SlackLinked"]) {
    assert.notInclude(body, word);
  }
};
