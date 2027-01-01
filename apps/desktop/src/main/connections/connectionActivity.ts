import type { ConnectionActivityEntry, StudioScope } from "@zeke/shared";
import { Clock, Effect } from "effect";
import { type ConnectionFailure, detailsOfFailure, failureIn } from "../../connectionActivity.ts";
import type {
  ActivityCursor,
  ConnectionActivityEnd,
  ConnectionActivityPage,
  ConnectionActivityView,
} from "../../connectionsIpc.ts";
import type { StudioStoreError, StudioStoreService } from "../studio/store/StudioStore.ts";
import type { ConnectionActivityPort, PortError, UpstreamAnswer } from "./connectionPorts.ts";
import type { ConnectionStoreService } from "./ConnectionStore.ts";

/** What agents did with connected apps, as a workspace keeps it for 30 days. */

const pageSize = 30;

export const failureOfAnswer = (answer: UpstreamAnswer): ConnectionFailure | null => {
  if (answer.kind === "not_sent") {
    return answer.error === "signed_out" ? "signed_out" : "unreachable";
  }
  return answer.kind === "answered" && answer.isError ? "app_error" : null;
};

const viewOf = (
  entry: ConnectionActivityEntry,
  threads: ReadonlyMap<string, string>,
): ConnectionActivityView => {
  const title = entry.chatId === null ? undefined : threads.get(entry.chatId);
  return {
    activityId: entry.activityId,
    toolName: entry.toolName,
    title: entry.title,
    group: entry.group,
    outcome: entry.finishedAt === null ? "under_way" : entry.outcome,
    failure: failureIn(entry.details),
    provider: entry.provider,
    thread: entry.chatId === null || title === undefined ? null : { chatId: entry.chatId, title },
    startedAt: entry.startedAt,
  };
};

export const makeConnectionActivity = <Closed extends PortError>(deps: {
  readonly store: ConnectionStoreService;
  readonly studio: StudioStoreService;
  /** Fails rather than open a workspace's database for this. */
  readonly inOpen: <A>(
    scope: StudioScope,
    work: Effect.Effect<A, StudioStoreError>,
  ) => Effect.Effect<A, StudioStoreError | Closed>;
  readonly openScopes: () => ReadonlyArray<StudioScope>;
  /** Tells of a line whose call ended. */
  readonly ended: (scope: StudioScope, end: ConnectionActivityEnd) => Effect.Effect<void>;
}) => {
  const { store, studio, inOpen } = deps;

  const port: ConnectionActivityPort = {
    recordConnectionActivity: (scope, entry) =>
      store.get(scope.accountId, entry.connectionId).pipe(
        Effect.andThen(
          inOpen(
            scope,
            studio.recordConnectionActivity(scope, {
              ...entry,
              details: detailsOfFailure(failureIn(entry.details)),
              link: null,
            }),
          ),
        ),
        // One that was turned away is over at once, and nothing else would tell of it.
        Effect.tap(() =>
          entry.finishedAt === null
            ? Effect.void
            : deps.ended(scope, {
                connectionId: entry.connectionId,
                activityId: entry.activityId,
                outcome: entry.outcome,
                failure: failureIn(entry.details),
              }),
        ),
        // Disconnected meanwhile, which has already cleared its activity.
        Effect.catchTag("ConnectionNotFound", () => Effect.void),
      ),
    finishConnectionActivity: (scope, { activityId, outcome, finishedAt, details }, answer) =>
      inOpen(
        scope,
        studio.finishConnectionActivity(scope, {
          activityId,
          outcome,
          finishedAt,
          details: detailsOfFailure(
            outcome !== "failed"
              ? null
              : answer === null
                ? failureIn(details)
                : failureOfAnswer(answer),
          ),
        }),
      ).pipe(
        Effect.tap((entry) =>
          entry === undefined
            ? Effect.void
            : deps.ended(scope, {
                connectionId: entry.connectionId,
                activityId,
                outcome: entry.outcome,
                failure: failureIn(entry.details),
              }),
        ),
      ),
  };

  return {
    port,

    readPage: (scope: StudioScope, connectionId: string, before: ActivityCursor | null) =>
      Effect.gen(function* (): Effect.fn.Return<ConnectionActivityPage, StudioStoreError | Closed> {
        const { entries, next } = yield* inOpen(
          scope,
          studio.listConnectionActivity(scope, {
            connectionId,
            limit: pageSize,
            ...(before === null ? {} : { before }),
          }),
        );
        const threads = new Map<string, string>();
        for (const chatId of new Set(entries.flatMap((entry) => entry.chatId ?? []))) {
          const chat = yield* inOpen(scope, studio.getChat(scope, chatId));
          if (chat !== undefined && chat.deletedAt === null) threads.set(chatId, chat.title);
        }
        return { entries: entries.map((entry) => viewOf(entry, threads)), next };
      }),

    clear: (scope: StudioScope, connectionId: string) =>
      inOpen(scope, studio.clearConnectionActivity(scope, connectionId)),

    /** A workspace that is closed drops its old lines as it opens, before anyone can read them. */
    dropOld: Effect.gen(function* () {
      const now = new Date(yield* Clock.currentTimeMillis).toISOString();
      for (const scope of deps.openScopes()) {
        yield* inOpen(scope, studio.pruneConnectionActivity(scope, now)).pipe(
          Effect.catch((error) =>
            // One that closed meanwhile drops them as it opens.
            error["_tag"] === "WorkspaceClosed"
              ? Effect.void
              : Effect.logWarning(
                  `Old activity of connected apps was not deleted: ${error["_tag"]}`,
                ),
          ),
        );
      }
    }),
  };
};
