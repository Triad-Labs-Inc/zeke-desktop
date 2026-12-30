import {
  type Database,
  hasPushDevice,
  readShownBadge,
  registerPushDevice,
  unregisterPushDevice,
} from "@zeke/db";
import type { PushEnvironment, PushPlatform, WorkspacesUnavailable } from "@zeke/shared/Server";
import type { DocKind } from "@zeke/shared/docRules";
import { Context, Effect } from "effect";
import { databaseFailures, runOn, workspacesUnavailable } from "./Workspaces.ts";

/**
 * The signed-in person's push devices and app badge, for the routes in
 * `push/pushRoutes.ts` after sign-in: the user id is always the session's.
 * `Server.ts` picks the implementation, and tests provide their own. A
 * failed query is logged only by its category (`databaseFailures`), never
 * with a token.
 */
export class PushDevices extends Context.Service<
  PushDevices,
  {
    /** Registers the device for `userId`'s `sessionId`, moving it from any other account or session. */
    readonly register: (
      userId: string,
      input: {
        readonly sessionId: string;
        readonly platform: PushPlatform;
        readonly token: string;
        readonly environment: PushEnvironment;
        readonly bundleId: string;
        /** The document kinds the device's app can open. */
        readonly docKinds: ReadonlyArray<DocKind>;
      },
    ) => Effect.Effect<void, WorkspacesUnavailable>;

    /** Removes `userId`'s own device; whether there was one. */
    readonly unregister: (
      userId: string,
      input: {
        readonly platform: PushPlatform;
        readonly token: string;
        readonly environment: PushEnvironment;
      },
    ) => Effect.Effect<boolean, WorkspacesUnavailable>;

    /**
     * The app badge now (`listBadgeCounts`), as every push carries it, for
     * the phone of the session, which shows it (`readShownBadge`).
     */
    readonly badgeCount: (session: {
      readonly userId: string;
      readonly sessionId: string;
    }) => Effect.Effect<number, WorkspacesUnavailable>;

    /** Whether `userId` has a phone that gets pushes now. */
    readonly hasDevice: (userId: string) => Effect.Effect<boolean, WorkspacesUnavailable>;
  }
>()("@zeke/server/PushDevices") {
  /** For a server without a database: every call answers 503. */
  static readonly unavailable = PushDevices.of({
    register: () => Effect.fail(workspacesUnavailable),
    unregister: () => Effect.fail(workspacesUnavailable),
    badgeCount: () => Effect.fail(workspacesUnavailable),
    hasDevice: () => Effect.fail(workspacesUnavailable),
  });

  /** For a server with a database. */
  static readonly fromDatabase = (database: Database["Service"]) => {
    const run = runOn(database);
    return PushDevices.of({
      register: (userId, input) =>
        run(registerPushDevice(userId, input)).pipe(Effect.catchTags(databaseFailures)),
      unregister: (userId, input) =>
        run(unregisterPushDevice(userId, input)).pipe(Effect.catchTags(databaseFailures)),
      badgeCount: (session) =>
        run(readShownBadge(session)).pipe(Effect.catchTags(databaseFailures)),
      hasDevice: (userId) => run(hasPushDevice(userId)).pipe(Effect.catchTags(databaseFailures)),
    });
  };
}
