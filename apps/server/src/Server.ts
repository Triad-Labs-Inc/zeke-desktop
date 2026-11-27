import * as Cloudflare from "@alchemy.run/cloudflare";
import { makeAuthDatabase, makeDatabase } from "@zeke/db";
import { ProviderMode } from "alchemy";
import { WorkerEnvironment } from "alchemy/Workers/WorkerEnvironment";
import { Config, Effect } from "effect";
import { Auth } from "./Auth.ts";
import { authFromBetterAuth, makeBetterAuth } from "./betterAuth.ts";
import { Channels } from "./Channels.ts";
import { DatabaseHealth } from "./DatabaseHealth.ts";
import { databaseBindingName, DatabaseHyperdrive } from "./DatabaseHyperdrive.ts";
import { handleRequest } from "./handleRequest.ts";
import { Invites } from "./Invites.ts";
import { Members } from "./Members.ts";
import { Messages } from "./Messages.ts";
import { readPublicOrigin } from "./publicOrigin.ts";
import { Workspaces } from "./Workspaces.ts";

/**
 * Whether this Worker uses the local Postgres. Only the Worker that
 * `alchemy dev` runs on this machine does. Deployed stages have none until
 * PlanetScale Postgres behind Hyperdrive arrives at launch (issue #10).
 *
 * The Worker's setup runs twice: once while Alchemy plans the Stack, and
 * again inside the running Worker. Neither answer comes from a Config value,
 * because the Stack's secret store and the shell environment both feed
 * Config, and a stray `ALCHEMY_DEV` there must not give a deployed stage a
 * local database.
 */
const usesLocalDatabase = Effect.gen(function* () {
  // Alchemy's bundler sets this flag to true in the Worker it builds.
  // oxlint-disable-next-line no-underscore-dangle -- the name is Alchemy's
  if (globalThis.__ALCHEMY_RUNTIME__) {
    // Inside the running Worker. The plan below bound the Hyperdrive
    // connection only to a local Worker, so the binding is the answer.
    const env = yield* WorkerEnvironment;
    return env[databaseBindingName] !== undefined;
  }
  // While planning. A Worker runs locally only under `alchemy dev`: the CLI
  // command plans with `dev: true`, which makes the default provider mode
  // `local`. `alchemy plan` and `alchemy deploy` plan with it `live`. This is
  // the same rule Alchemy's Hyperdrive binding uses to decide whether to
  // hand the Worker its `dev` origin.
  const server = yield* Cloudflare.Worker;
  const mode = server.Mode ?? (yield* ProviderMode.defaultProviderMode);
  return mode === "local";
});

/**
 * The sign-in secrets, from Infisical (see `alchemy.run.ts`). Reading a
 * Config here binds it to the Worker as a secret, so only a Worker with a
 * database gets them, and a stage without one needs none. Under
 * `alchemy dev` a missing secret fails the command.
 */
const readSignInSecrets = Effect.gen(function* () {
  return {
    betterAuthSecret: yield* Config.Redacted("BETTER_AUTH_SECRET"),
    googleClientId: yield* Config.Redacted("GOOGLE_CLIENT_ID"),
    googleClientSecret: yield* Config.Redacted("GOOGLE_CLIENT_SECRET"),
  };
});

/**
 * The services that need the local Postgres, reached through Hyperdrive:
 * the health check, sign-in, workspaces, members, invites, channels and
 * messages.
 *
 * The public origin (`ZEKE_PUBLIC_URL`, see `publicOrigin.ts`) is read here
 * only, so a stage without a database never binds it.
 */
const makeLocalDatabaseServices = Effect.gen(function* () {
  const hyperdrive = yield* Cloudflare.Hyperdrive.Connect(DatabaseHyperdrive);
  const database = yield* makeDatabase(hyperdrive.connectionString);
  const secrets = yield* readSignInSecrets;
  const publicOrigin = yield* readPublicOrigin;
  const betterAuth = yield* makeBetterAuth(
    makeAuthDatabase(hyperdrive.connectionString),
    secrets,
    publicOrigin,
  );
  return {
    databaseHealth: DatabaseHealth.fromDatabase(database),
    auth: authFromBetterAuth(betterAuth),
    workspaces: Workspaces.fromDatabase(database),
    members: Members.fromDatabase(database),
    invites: Invites.fromDatabase(database, publicOrigin),
    channels: Channels.fromDatabase(database),
    messages: Messages.fromDatabase(database),
  };
});

/**
 * The Cloudflare Worker. The Stack in `alchemy.run.ts` deploys it; Alchemy
 * bundles this file (`main`) as the Worker's entry point.
 */
export default class Server extends Cloudflare.Worker<Server>()(
  "Server",
  {
    main: import.meta.url,
    // A fixed local address, because Google sign-in needs an exact redirect
    // URL (see `publicOrigin.ts`). `strictPort` fails
    // `alchemy dev` when 1337 is taken, in place of quietly moving to the
    // next free port.
    dev: { port: 1337, strictPort: true },
  },
  Effect.gen(function* () {
    // Without a database the Stack neither declares nor binds the Hyperdrive
    // resource or the sign-in secrets, `/health` reports `database: "none"`,
    // and every sign-in route answers 503, the workspace, member, invite,
    // channel and message routes included.
    const { databaseHealth, auth, workspaces, members, invites, channels, messages } =
      (yield* usesLocalDatabase)
        ? yield* makeLocalDatabaseServices
        : {
            databaseHealth: DatabaseHealth.none,
            auth: Auth.unavailable,
            workspaces: Workspaces.unavailable,
            members: Members.unavailable,
            invites: Invites.unavailable,
            channels: Channels.unavailable,
            messages: Messages.unavailable,
          };

    return {
      fetch: handleRequest.pipe(
        Effect.provideService(DatabaseHealth, databaseHealth),
        Effect.provideService(Auth, auth),
        Effect.provideService(Workspaces, workspaces),
        Effect.provideService(Members, members),
        Effect.provideService(Invites, invites),
        Effect.provideService(Channels, channels),
        Effect.provideService(Messages, messages),
      ),
    };
  }).pipe(Effect.provide(Cloudflare.Hyperdrive.ConnectBinding)),
) {}
