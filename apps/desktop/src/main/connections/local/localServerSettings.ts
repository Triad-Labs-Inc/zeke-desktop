import type { LocalConnectionServer } from "@zeke/shared";
import {
  type LocalCommandRefusal,
  readCommandLine,
  writeCommandLine,
} from "@zeke/shared/localServerCommandLine";
import { mayKeepEnvironmentValue, plainName } from "@zeke/shared/localServerRules";
import { Clock, Effect, Redacted } from "effect";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import type {
  LocalServerDetails,
  LocalServerDraft,
  LocalServerReviewed,
  LocalServerToReview,
  LocalValue,
} from "../../../localServersIpc.ts";
import type { DesktopConnectionView } from "../connectionCatalog.ts";
import type { LocalServerSettings } from "../ConnectionsService.ts";
import { ConnectionsFailure, type ConnectionsScope } from "../ConnectionsService.ts";
import {
  type Connection,
  ConnectionLimitReached,
  ConnectionNotFound,
  type ConnectionStoreService,
} from "../ConnectionStore.ts";
import { StudioNotFoundError } from "../../studio/store/studioStoreErrors.ts";
import type { StudioConnectionPorts } from "../studioConnectionPorts.ts";
import type { LocalApps } from "./localApps.ts";
import { LocalServerFailed } from "./localServerFailure.ts";
import { type LocalServers, seenOf } from "./LocalServers.ts";
import { differencesOf, sheetOf, shownPath, typedPath } from "./localServerSheet.ts";

/**
 * Adding, changing and trusting a tool on this computer, as Settings asks for it.
 *
 * What was reviewed stays here under an id. The person's yes names that id, so nothing the
 * window sends along with it is ever run.
 */

interface ToReview extends ConnectionsScope {
  /** One that is there, as it was when the person began to look (`seenOf`); `null` for a new one. */
  readonly existing: { readonly connectionId: string; readonly seen: string } | null;
  readonly name: string;
  readonly server: LocalConnectionServer;
  readonly projectIds: ReadonlyArray<string> | null;
}

interface Reviewed extends ToReview {
  readonly fingerprint: string;
  readonly at: number;
}

/** A person looks at one at a time; the rest are ones they left. */
const maxReviews = 20;
/** Long enough to look at it, and not for days. */
const reviewLastsMillis = 30 * 60_000;

const failure = (reason: ConnectionsFailure["reason"]) => new ConnectionsFailure({ reason });
const failureFrom = (error: unknown): ConnectionsFailure => {
  if (error instanceof ConnectionsFailure) return error;
  if (error instanceof ConnectionNotFound) return failure("gone");
  if (error instanceof ConnectionLimitReached) return failure("limit");
  if (error instanceof LocalServerFailed) {
    if (error.reason === "not_found") return failure("gone");
    if (error.reason === "environment_not_kept") return failure("not_kept");
  }
  if (error instanceof StudioNotFoundError && error.entity === "project") return failure("changed");
  return failure("not_saved");
};

const localServerOf = ({ server }: Connection): LocalConnectionServer | undefined =>
  server["_tag"] === "local" ? server : undefined;

const draftOf = (name: string, server: LocalConnectionServer): LocalServerDraft => ({
  name,
  commandLine: writeCommandLine([server.command, ...server.args]),
  folder: shownPath(server.folder),
  environmentNames: server.environmentNames,
});

type ReadDraft =
  | { readonly ok: true; readonly server: LocalConnectionServer }
  | { readonly ok: false; readonly refusal: LocalCommandRefusal };

const readDraft = ({ commandLine, folder, environmentNames }: LocalServerDraft): ReadDraft => {
  const read = readCommandLine(commandLine, homedir());
  return read.ok
    ? {
        ok: true,
        server: {
          _tag: "local",
          command: read.command,
          args: read.args,
          folder: typedPath(folder),
          environmentNames: [...new Set(environmentNames)],
        },
      }
    : read;
};

export const makeLocalServerSettings = (deps: {
  readonly store: ConnectionStoreService;
  readonly servers: LocalServers["Service"];
  readonly apps: LocalApps;
  readonly projectsOf: (
    scope: ConnectionsScope,
    connectionId: string,
  ) => Effect.Effect<ReadonlyArray<string> | null, unknown>;
  readonly createInProjects: StudioConnectionPorts["createInProjects"];
  /** The names of these, or a failure if one is no project of the workspace. */
  readonly namesOf: (
    scope: ConnectionsScope,
    projectIds: ReadonlyArray<string> | null,
  ) => Effect.Effect<ReadonlyArray<string> | null, ConnectionsFailure>;
  readonly viewAfter: (
    scope: ConnectionsScope,
    connection: Connection,
  ) => Effect.Effect<DesktopConnectionView>;
  readonly showInFolder: (file: string) => Effect.Effect<void>;
  readonly pickFolder: Effect.Effect<string | null, unknown>;
}) => {
  const { store, servers, apps } = deps;
  const reviews = new Map<string, Reviewed>();

  const keep = (reviewed: Omit<Reviewed, "at">) =>
    Effect.map(Clock.currentTimeMillis, (at) => {
      const reviewId = randomUUID();
      reviews.set(reviewId, { ...reviewed, at });
      for (const oldest of reviews.keys()) {
        if (reviews.size <= maxReviews) break;
        reviews.delete(oldest);
      }
      return reviewId;
    });

  /** A yes counts once, whatever becomes of it: two at a time would add two. */
  const take = ({ accountId, workspaceId }: ConnectionsScope, reviewId: string) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) => {
      const found = reviews.get(reviewId);
      if (found?.accountId !== accountId || found.workspaceId !== workspaceId) {
        return Effect.fail(failure("gone"));
      }
      reviews.delete(reviewId);
      return now - found.at < reviewLastsMillis
        ? Effect.succeed(found)
        : Effect.fail(failure("gone"));
    });

  const find = ({ accountId }: ConnectionsScope, connectionId: string) =>
    store.get(accountId, connectionId).pipe(
      Effect.mapError(failureFrom),
      Effect.flatMap((connection) => {
        const server = localServerOf(connection);
        return server === undefined
          ? Effect.fail(failure("gone"))
          : Effect.succeed({ connection, server });
      }),
    );

  const valuesOf = (
    { accountId }: ConnectionsScope,
    connectionId: string | null,
    names: ReadonlyArray<string>,
  ) =>
    servers.values(accountId, connectionId, names).pipe(
      Effect.mapError(failureFrom),
      Effect.map((sources) =>
        sources.map((one): LocalValue => ({ ...one, mayKeep: mayKeepEnvironmentValue(one.name) })),
      ),
    );

  /** What the files are now, or why they can't be trusted. Only these two are answers. */
  const look = (server: LocalConnectionServer) =>
    servers.review(server).pipe(
      Effect.map((review) => ({ ok: true as const, review })),
      Effect.catchTag("LocalServerFailed", ({ refusal }) =>
        refusal === null
          ? Effect.fail(failure("not_saved"))
          : Effect.succeed({ ok: false as const, refusal }),
      ),
    );

  const reviewServer = (about: ToReview) =>
    Effect.gen(function* (): Effect.fn.Return<LocalServerReviewed, ConnectionsFailure> {
      const looked = yield* look(about.server);
      if (!looked.ok) return { kind: "refused", refusal: looked.refusal };
      const { review } = looked;
      const values = yield* valuesOf(
        about,
        about.existing?.connectionId ?? null,
        about.server.environmentNames,
      );
      const projects = yield* deps.namesOf(about, about.projectIds);
      return {
        kind: "ready",
        reviewId: yield* keep({ ...about, fingerprint: review.fingerprint }),
        name: about.name,
        sheet: sheetOf(review.facts),
        values,
        projects,
      };
    });

  const projectsNow = (scope: ConnectionsScope, connectionId: string) =>
    deps.projectsOf(scope, connectionId).pipe(Effect.mapError(failureFrom));

  /** Where it is in trouble, or the first of its projects: nothing says which one they think of. */
  const start = (scope: ConnectionsScope, connectionId: string) =>
    Effect.gen(function* () {
      const { connection } = yield* find(scope, connectionId);
      const projectIds = yield* projectsNow(scope, connectionId);
      // Used nowhere, it has no place to run in.
      if (!connection.workspaceIds.includes(scope.workspaceId) || projectIds?.length === 0) return;
      const failed = yield* apps.troubleIn(scope, connection);
      yield* apps.start(
        failed?.place ?? { ...scope, projectId: projectIds?.[0] ?? null },
        connection,
      );
    });

  const settings: LocalServerSettings = {
    chooseFolder: () =>
      deps.pickFolder.pipe(
        Effect.mapError(failureFrom),
        Effect.map((folder) => (folder === null ? null : shownPath(folder))),
      ),

    findValues: valuesOf,

    review: (scope, toReview: LocalServerToReview) =>
      Effect.gen(function* (): Effect.fn.Return<LocalServerReviewed, ConnectionsFailure> {
        const name = plainName(toReview.name);
        if (name === "") return yield* failure("not_saved");
        const connectionId = toReview.kind === "change" ? toReview.connectionId : null;
        const existing =
          connectionId === null
            ? null
            : { connectionId, seen: seenOf((yield* find(scope, connectionId)).connection) };
        const draft = readDraft(toReview);
        if (!draft.ok) return { kind: "refused", refusal: draft.refusal };
        return yield* reviewServer({
          ...scope,
          existing,
          name,
          server: draft.server,
          projectIds:
            toReview.kind === "new"
              ? toReview.projectIds
              : yield* projectsNow(scope, toReview.connectionId),
        });
      }),

    trust: (scope, reviewId, values) =>
      Effect.gen(function* () {
        const reviewed = yield* take(scope, reviewId);
        const { existing, projectIds, name, server, fingerprint } = reviewed;
        const environment =
          Object.keys(Redacted.value(values)).length > 0 ? { environment: values } : {};
        const saving =
          existing === null
            ? // Archived since it was chosen, a project would leave it with nowhere to be used.
              deps
                .namesOf(scope, projectIds)
                .pipe(
                  Effect.andThen(
                    servers.add(
                      { ...scope, projectIds, name, server, fingerprint, ...environment },
                      (ids, create) => deps.createInProjects(scope, ids, create),
                    ),
                  ),
                )
            : servers.replace({
                accountId: scope.accountId,
                connectionId: existing.connectionId,
                seen: existing.seen,
                name,
                server,
                fingerprint,
                ...environment,
              });
        const connection = yield* saving.pipe(
          Effect.catchIf(
            (error) => error instanceof LocalServerFailed && error.reason === "needs_trust",
            () => Effect.succeed(undefined),
          ),
          Effect.mapError(failureFrom),
        );
        if (connection === undefined) {
          const now =
            existing === null
              ? null
              : {
                  connectionId: existing.connectionId,
                  seen: seenOf((yield* find(scope, existing.connectionId)).connection),
                };
          return {
            kind: "look_again" as const,
            review: yield* reviewServer({
              ...reviewed,
              existing: now,
              projectIds: now === null ? projectIds : yield* projectsNow(scope, now.connectionId),
            }),
          };
        }
        // One of the yes before, which would stand in for the start of this one.
        yield* apps.stopStart(connection.connectionId);
        yield* start(scope, connection.connectionId).pipe(Effect.ignore);
        return {
          kind: "trusted" as const,
          connection: yield* deps.viewAfter(scope, connection),
        };
      }),

    read: (scope, connectionId) =>
      Effect.gen(function* (): Effect.fn.Return<LocalServerDetails, ConnectionsFailure> {
        // Looks at the files. What it answers counts, and not the store, where the end of a trust
        // may not be saved yet.
        const { status } = yield* servers
          .status(scope.accountId, connectionId)
          .pipe(Effect.mapError(failureFrom));
        const { connection, server } = yield* find(scope, connectionId);
        const { lastTrusted, name } = connection;
        const values = yield* valuesOf(scope, connectionId, server.environmentNames);
        const facts = lastTrusted?.facts;
        const details = {
          draft: draftOf(name, server),
          values,
          isStarting: apps.isStarting(connectionId),
          hasListed: connection.catalog.length > 0 || apps.hasListed(connection),
          trouble: (yield* apps.troubleIn(scope, connection))?.trouble ?? null,
          hasScript: facts?.files.some(({ role }) => role === "script") ?? false,
        };
        if (status === "ready") return { ...details, untrusted: null };
        const looked = yield* look(server);
        const review = looked.ok ? looked.review : null;
        return {
          ...details,
          untrusted: {
            reviewId:
              review === null
                ? null
                : yield* keep({
                    ...scope,
                    existing: { connectionId, seen: seenOf(connection) },
                    name,
                    server,
                    // An existing one keeps those it has.
                    projectIds: null,
                    fingerprint: review.fingerprint,
                  }),
            refusal: looked.ok ? null : looked.refusal,
            trustedAt: lastTrusted?.trustedAt ?? null,
            changedAt: lastTrusted?.endedAt ?? null,
            differences:
              review === null || facts === undefined
                ? []
                : yield* Effect.promise(() => differencesOf(facts, review.facts)),
            sheet: review === null ? null : sheetOf(review.facts),
          },
        };
      }),

    stopStart: (scope, connectionId) =>
      find(scope, connectionId).pipe(Effect.andThen(apps.stopStart(connectionId))),

    showScript: (scope, connectionId) =>
      Effect.gen(function* () {
        const { connection } = yield* find(scope, connectionId);
        const script = connection.lastTrusted?.facts.files.find(({ role }) => role === "script");
        if (script === undefined) return yield* failure("gone");
        yield* deps.showInFolder(script.path);
        return undefined;
      }),
  };

  return {
    settings,
    start,
    /** The account's person is gone, and so is what they were looking at. */
    endReviews: (accountId: string) => {
      for (const [id, reviewed] of reviews)
        if (reviewed.accountId === accountId) reviews.delete(id);
    },
  };
};
