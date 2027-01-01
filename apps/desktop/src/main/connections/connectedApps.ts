import type { ConnectionStatus } from "@zeke/shared";
import { Clock, Effect } from "effect";
import { catalogOf, type Directory } from "./connectionCatalog.ts";
import type { ToolListUse } from "./connectionPorts.ts";
import {
  ChangeMadeBy,
  type Connection,
  type ConnectionSecrets,
  type ConnectionStoreService,
} from "./ConnectionStore.ts";
import { signInOf } from "./connectionSignIns.ts";
import { isGoodFor, isYounger, type KeptTools, nextMoment, toolsFor } from "./keptTools.ts";
import type { RemoteAppsService } from "./remote/RemoteApps.ts";
import type { RemoteTool, RemoteToolCall } from "./remote/remoteCalls.ts";
import type { RemoteAppFailed } from "./remote/remoteTokens.ts";
import { makeSharedWork } from "./remote/sharedWork.ts";
import type { ConnectionRef } from "./remote/SignInKeeper.ts";

/**
 * What the connected apps offer, and whether they answer. Every list an app gives is also saved
 * with its connection, so Settings shows new and changed tools while nobody uses them.
 */

/** Between two saves of "last used", as each one writes the whole file. */
const lastUsedStepMillis = 60 * 60_000;

interface KeptList extends KeptTools<RemoteTool> {
  readonly signInId: string;
}

type Trouble = Extract<ConnectionStatus, "signed_out" | "unreachable">;

export type ConnectedApps = Effect.Success<ReturnType<typeof makeConnectedApps>>;

export const makeConnectedApps = (deps: {
  readonly directory: Directory;
  readonly store: ConnectionStoreService;
  readonly remote: RemoteAppsService;
  /** An app began or stopped to answer. */
  readonly statusChanged: (accountId: string) => Effect.Effect<void>;
}) =>
  Effect.gen(function* () {
    const { store, remote } = deps;
    const scope = yield* Effect.scope;
    const shared = makeSharedWork<KeptList, RemoteAppFailed>(scope);
    /** Every connection used since the start, to stop them with their account. */
    const used = new Map<string, ConnectionRef>();
    /** Each counts only for the sign-in it was asked for with: another one may see other tools. */
    const lists = new Map<string, KeptList>();
    /** Another one for each time a list became old, so a list asked for before is not kept. */
    const turns = new Map<string, number>();
    let lastTurn = 0;
    /** Each with the sign-in it was met with: what one could not do says nothing about another. */
    const troubles = new Map<
      string,
      { readonly status: Trouble; readonly signInId: string | null | undefined }
    >();
    /** Disconnected ones. An answer that comes after that must not bring anything of them back. */
    const gone = new Set<string>();
    const lastUses = new Map<string, { readonly at: number; readonly savedAt: number }>();

    const forgetList = (connectionId: string) => {
      lists.delete(connectionId);
      lastTurn += 1;
      turns.set(connectionId, lastTurn);
    };

    /** `undefined` when signed out, and while it can't be read. */
    const signInIdOf = ({ accountId, connectionId }: ConnectionRef) =>
      store.readSignIn(accountId, connectionId).pipe(
        Effect.map(({ signIn }) => signInOf(signIn)?.signInId),
        Effect.orElseSucceed(() => undefined),
      );

    /** Only in one step with the look that shows it is not a newer sign-in's. */
    const clearTrouble = ({ accountId, connectionId }: ConnectionRef) =>
      Effect.suspend(() =>
        troubles.delete(connectionId) ? deps.statusChanged(accountId) : Effect.void,
      );
    const setTrouble = (
      { accountId, connectionId }: ConnectionRef,
      signInId: string | null | undefined,
      status: Trouble,
    ) =>
      Effect.suspend(() => {
        const last = troubles.get(connectionId);
        if (gone.has(connectionId) || (last?.status === status && last.signInId === signInId)) {
          return Effect.void;
        }
        troubles.set(connectionId, { status, signInId });
        return deps.statusChanged(accountId);
      });

    const saveCatalog = ({ accountId, connectionId }: ConnectionRef, list: KeptList) =>
      store
        .update(accountId, connectionId, ({ appId }) => ({
          catalog: catalogOf(deps.directory, appId, list.tools),
        }))
        .pipe(
          Effect.catchTag("ConnectionNotFound", () => Effect.void),
          // Calls go by what the app offers now, so an old catalog lets nothing through.
          Effect.catch((error) =>
            Effect.logWarning(`A connected app's tools were not saved: ${error["_tag"]}`),
          ),
        );

    const listTools = (
      ref: ConnectionRef,
      use: ToolListUse = "show",
    ): Effect.Effect<ReadonlyArray<RemoteTool> | null, RemoteAppFailed> =>
      Effect.gen(function* () {
        const { connectionId } = ref;
        const signInId = yield* signInIdOf(ref);
        // In one step with what begins here, so a stop that comes before it forgets nothing.
        if (!gone.has(connectionId)) used.set(connectionId, ref);
        const list = lists.get(connectionId);
        if (
          list !== undefined &&
          list.signInId === signInId &&
          isGoodFor(use, list, yield* Clock.currentTimeMillis)
        ) {
          return list.tools;
        }
        const askedAt = nextMoment();
        const turn = turns.get(connectionId) ?? 0;
        const isOfNow = (asked: string | undefined) =>
          Effect.map(
            signInIdOf(ref),
            (now) => now === asked && (turns.get(connectionId) ?? 0) === turn,
          );
        const answer = yield* shared(
          `${connectionId} ${turn} ${signInId}`,
          remote.listTools(ref).pipe(
            Effect.tapError(({ reason }) =>
              Effect.gen(function* () {
                // One that was stopped from here says nothing about the app.
                if (reason === "other_sign_in" || !(yield* isOfNow(signInId))) return;
                yield* setTrouble(
                  ref,
                  signInId,
                  reason === "signed_out" ? "signed_out" : "unreachable",
                );
              }),
            ),
            Effect.flatMap(({ signInId: listedWith, tools, isStillSo }) =>
              Effect.gen(function* () {
                const at = yield* Clock.currentTimeMillis;
                const kept = { signInId: listedWith, tools, askedAt, at, isStillSo };
                if (!(yield* isOfNow(listedWith))) return { ...kept, isStillSo: () => false };
                lists.set(connectionId, kept);
                // Before the save, in which the app can turn the sign-in away.
                yield* clearTrouble(ref);
                yield* saveCatalog(ref, kept);
                return kept;
              }),
            ),
          ),
        );
        // The list can have become old while it was saved.
        const isOld = (turns.get(connectionId) ?? 0) !== turn;
        return use !== "show" && isOld
          ? null
          : toolsFor(use, answer, yield* Clock.currentTimeMillis);
      });

    const refresh = (ref: ConnectionRef) =>
      Effect.suspend(() => {
        forgetList(ref.connectionId);
        return listTools(ref);
      });

    const statusOf = ({ connectionId, isSignedIn }: Connection): ConnectionStatus =>
      isSignedIn ? (troubles.get(connectionId)?.status ?? "ready") : "signed_out";

    const noteUse = ({ accountId, connectionId }: ConnectionRef) =>
      Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis;
        const savedAt = lastUses.get(connectionId)?.savedAt ?? 0;
        const isDue = !isYounger(savedAt, at, lastUsedStepMillis);
        lastUses.set(connectionId, { at, savedAt: isDue ? at : savedAt });
        if (isDue) {
          yield* Effect.forkIn(
            store
              .update(accountId, connectionId, () => ({ lastUsedAt: new Date(at).toISOString() }))
              .pipe(Effect.provideService(ChangeMadeBy, "note"), Effect.ignore),
            scope,
          );
        }
      });

    /** Ends the session and all under way. The next use starts afresh. */
    const stop = (ref: ConnectionRef) =>
      Effect.suspend(() => {
        forgetList(ref.connectionId);
        used.delete(ref.connectionId);
        return remote.stop(ref);
      });

    const revoke = (secrets: ConnectionSecrets | null) => {
      const signIn = signInOf(secrets);
      return signIn === null ? Effect.void : remote.revoke(signIn);
    };

    return {
      listTools,
      /** Asks the app itself, however new the list is. */
      refresh,
      /**
       * For somebody who looks at it: asks the app in the background, unless its list is new. One
       * that is in trouble is left alone, so the news of a failure, which has the page read again,
       * doesn't ask it once more.
       */
      lookAgain: (accountId: string, connection: Connection) =>
        Effect.suspend(() =>
          statusOf(connection) === "ready"
            ? Effect.forkIn(
                listTools({ accountId, connectionId: connection.connectionId }).pipe(Effect.ignore),
                scope,
              ).pipe(Effect.asVoid)
            : Effect.void,
        ),
      callTool: (call: RemoteToolCall) =>
        Effect.gen(function* () {
          const { connectionId } = call.connection;
          if (!gone.has(connectionId)) {
            used.set(connectionId, call.connection);
            yield* noteUse(call.connection);
          }
          const turn = turns.get(connectionId);
          const { mayLeave } = call;
          /** `null` while the app is asked again. */
          const offeredNow = () => {
            const list = lists.get(connectionId);
            return list === undefined || list.isStillSo() === false ? null : list.tools;
          };
          const response = yield* remote.callTool({
            ...call,
            ...(mayLeave === undefined ? {} : { mayLeave: () => mayLeave(offeredNow()) }),
          });
          const signInId = yield* signInIdOf(call.connection);
          // After a stop or with another sign-in, it says nothing about how things are now.
          if (turns.get(connectionId) !== turn || call.signInId !== (signInId ?? null)) {
            return response;
          }
          if (response.ok) yield* clearTrouble(call.connection);
          else if (response.error === "signed_out") {
            yield* setTrouble(call.connection, call.signInId, "signed_out");
          } else if (response.error === "unavailable") {
            yield* setTrouble(call.connection, call.signInId, "unreachable");
          }
          return response;
        }),
      /** For a tool on this computer too, whose calls don't go through here. */
      noteUse,
      /** Another sign-in took the place of `old`: what that one could do or see counts no more. */
      signInChanged: (ref: ConnectionRef, old: ConnectionSecrets | null) =>
        signInIdOf(ref).pipe(
          // The new one may be in use already, as the agents hear of it first.
          Effect.flatMap((signInId) =>
            // While the sign-in can't be read, nobody knows whose trouble it is. What the new one
            // can do next clears it.
            (signInId === undefined || troubles.get(ref.connectionId)?.signInId === signInId
              ? Effect.void
              : clearTrouble(ref)
            ).pipe(Effect.andThen(remote.stop(ref, signInId)), Effect.andThen(revoke(old))),
          ),
        ),
      /** The connection is out of the store already, with `signIn`. */
      disconnected: (ref: ConnectionRef, signIn: ConnectionSecrets | null) =>
        Effect.suspend(() => {
          const { connectionId } = ref;
          // First, so a call that ends while the app is told notes nothing any more.
          gone.add(connectionId);
          forgetList(connectionId);
          used.delete(connectionId);
          troubles.delete(connectionId);
          lastUses.delete(connectionId);
          // More than `stop`: a renewed sign-in that could not be saved is known to it alone.
          return Effect.ignore(remote.disconnect(ref));
        }).pipe(Effect.andThen(revoke(signIn))),
      stopWhere: (isOne: (ref: ConnectionRef) => boolean) =>
        Effect.suspend(() =>
          Effect.forEach([...used.values()].filter(isOne), (ref) => stop(ref), { discard: true }),
        ),
      statusOf,
      /** The app refused this very sign-in, though it is still kept. */
      isTurnedAway: (connectionId: string, signInId: string): boolean => {
        const trouble = troubles.get(connectionId);
        return trouble?.status === "signed_out" && trouble.signInId === signInId;
      },
      lastUsedAtOf: ({ connectionId, lastUsedAt }: Connection): string | null => {
        const last = lastUses.get(connectionId);
        return last === undefined ? lastUsedAt : new Date(last.at).toISOString();
      },
    };
  });
