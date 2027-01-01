import {
  connectionLimits,
  type ConnectionStatus,
  type ConnectionToolGroup,
  connectionToolGroups,
} from "@zeke/shared";
import { Clock, Effect, Fiber } from "effect";
import type { SeenTool } from "../../../connectionsIpc.ts";
import type { LocalServerTrouble } from "../../../localServersIpc.ts";
import { acceptedToolsOf, acceptedVersions, catalogOf, stateOf } from "../connectionCatalog.ts";
import type { UpstreamPort, UpstreamTarget } from "../connectionPorts.ts";
import type {
  Connection,
  ConnectionCatalogTool,
  ConnectionChange,
  ConnectionStoreService,
} from "../ConnectionStore.ts";
import { canAgentsTake, legacyFingerprintOfTool, type OfferedTool } from "../connectionTools.ts";
import { type KeptTools, toolsFor } from "../keptTools.ts";
import type { RemoteTool } from "../remote/remoteCalls.ts";
import type { ConnectionRef } from "../remote/SignInKeeper.ts";
import { upstreamAnswerOf } from "../studioConnectionPorts.ts";
import { LocalServerFailed } from "./localServerFailure.ts";
import type { LocalServerPlace, LocalServers } from "./LocalServers.ts";

/**
 * The tools on this computer as the rest of main sees a connected app: what they offer, their
 * calls, and what keeps them from running. `LocalServers` has the processes and the trust.
 */

export type LocalApps = Effect.Success<ReturnType<typeof makeLocalApps>>;

const asRemote = (tools: ReadonlyArray<OfferedTool & { readonly title?: string }>) =>
  tools.map((tool): RemoteTool => ({ ...tool, title: tool.title ?? tool.name }));

const troubleOf = (error: unknown): LocalServerTrouble | undefined => {
  if (!(error instanceof LocalServerFailed)) return undefined;
  const { reason, names, detail } = error;
  switch (reason) {
    case "missing_environment":
    case "not_started":
    case "keeps_failing":
      return { reason, names, detail };
    default:
      // The rest is about who asked, or was somebody's wish.
      return undefined;
  }
};

const untilAborted = <A>(work: Promise<A>, signal: AbortSignal): Promise<A> =>
  new Promise<A>((resolve, reject) => {
    const leave = () => reject(signal.reason);
    if (signal.aborted) leave();
    signal.addEventListener("abort", leave, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", leave));
  });

/** What one project's process offers, by the newest list it gave. */
interface Listed {
  readonly place: LocalServerPlace;
  readonly askedAt: number;
  readonly catalog: ReadonlyArray<ConnectionCatalogTool>;
}

interface PlaceInTrouble {
  readonly place: LocalServerPlace;
  readonly trouble: LocalServerTrouble;
}

/** What is known since Zeke opened of what one yes of the person's started. */
interface Facts {
  /** When they said it, which no other yes to the same connection shares. */
  readonly trustedAt: string;
  /** The newest list of each project. */
  readonly lists: Map<string, Listed>;
  /** The versions of tools that a project offered before and none does now. */
  readonly replaced: Set<string>;
  /** It said what it offers, be it nothing. */
  hasListed: boolean;
  /** Each project has its own process, so only its own success ends its trouble. */
  readonly troubles: Map<string, PlaceInTrouble>;
}

const keyOf = ({ workspaceId, projectId }: Omit<LocalServerPlace, "accountId">) =>
  JSON.stringify([workspaceId, projectId]);

/** So many projects can have a version of their own of one tool, before the oldest asks again. */
const maxOtherVersions = 50;

/**
 * What the connection offers in all its projects. Where a tool reads differently in some of them,
 * one that was not looked at shows, so the person can, and the next after it. Calls go by what
 * their own project's process offers, and by what was looked at, so neither is let through for the
 * other.
 */
const catalogIn = (
  lists: ReadonlyMap<string, Listed>,
  accepted: Pick<Connection, "acceptedTools" | "otherAccepted">,
  /** For when that is too much. */
  otherwise: ReadonlyArray<ConnectionCatalogTool>,
): ReadonlyArray<ConnectionCatalogTool> => {
  const tools = new Map<string, { readonly tool: ConnectionCatalogTool; readonly at: number }>();
  for (const { catalog, askedAt } of lists.values()) {
    for (const tool of catalog) {
      const other = tools.get(tool.name);
      if (
        other === undefined ||
        (stateOf(tool, accepted) !== "known" &&
          (stateOf(other.tool, accepted) === "known" || other.at < askedAt))
      ) {
        tools.set(tool.name, { tool, at: askedAt });
      }
    }
  }
  // The store refuses more, and then the project at work would have none.
  return tools.size > connectionLimits.maxToolsPerConnection
    ? otherwise
    : Array.from(tools.values(), ({ tool }) => tool);
};

type Looked = Required<
  Pick<Connection, "acceptedTools" | "otherAccepted" | "acceptedGroups" | "retainedAccepted">
>;

/**
 * The versions looked at that still count, the newest first, with each active fingerprint's
 * reviewed group kept in `acceptedGroups`. With none left the last one stays in `acceptedTools`
 * (and is recorded in `retainedAccepted`), so the tool reads as changed and not as new without
 * masquerading as an active variant in another project after restart.
 */
const lookedAtNow = (
  connection: Pick<
    Connection,
    "acceptedTools" | "otherAccepted" | "acceptedGroups" | "retainedAccepted"
  >,
  replaced: ReadonlySet<string>,
  liveCatalogs: ReadonlyArray<ReadonlyArray<ConnectionCatalogTool>> = [],
  groupCatalogs: ReadonlyArray<ReadonlyArray<ConnectionCatalogTool>> = liveCatalogs,
  activeNow: ReadonlySet<string> = new Set(),
): Looked => {
  const liveFps = new Set([
    ...activeNow,
    ...liveCatalogs.flatMap((list) => list.map(({ fingerprint }) => fingerprint)),
  ]);
  const dead = new Set([
    ...replaced,
    ...(connection.retainedAccepted ?? []).filter((fp) => !liveFps.has(fp)),
  ]);
  for (const fp of activeNow) dead.delete(fp);
  const tools = Object.entries(connection.acceptedTools).map(([name, last]) => {
    const remaining = acceptedVersions(connection, name).filter((version) => !dead.has(version));
    const [newest = last, ...others] = remaining;
    return {
      name,
      newest,
      others: others.slice(0, maxOtherVersions),
      isRetained: remaining.length === 0,
    };
  });
  const liveGroups = new Map<string, ConnectionToolGroup>();
  for (const [fp, group] of Object.entries(connection.acceptedGroups ?? {})) {
    liveGroups.set(fp, group);
  }
  for (const list of groupCatalogs) {
    for (const tool of list) liveGroups.set(tool.fingerprint, tool.group);
  }
  const activeFps = new Set(
    tools.flatMap(({ newest, others, isRetained }) => (isRetained ? [] : [newest, ...others])),
  );
  const acceptedGroups = Object.fromEntries(
    Array.from(activeFps).flatMap((fp) => {
      const group = liveGroups.get(fp);
      return group === undefined ? [] : [[fp, group] as const];
    }),
  );
  const retainedAccepted = Array.from(
    new Set(tools.filter(({ isRetained }) => isRetained).map(({ newest }) => newest)),
  );
  return {
    acceptedTools: Object.fromEntries(tools.map(({ name, newest }) => [name, newest])),
    otherAccepted: Object.fromEntries(
      tools.filter(({ others }) => others.length > 0).map(({ name, others }) => [name, others]),
    ),
    acceptedGroups,
    retainedAccepted,
  };
};

const refOf = ({ accountId, connectionId }: ConnectionRef) => ({ accountId, connectionId });

export const makeLocalApps = (deps: {
  readonly store: ConnectionStoreService;
  readonly servers: LocalServers["Service"];
  readonly noteUse: (ref: ConnectionRef) => Effect.Effect<void>;
  /** Whether the connection is still used there. */
  readonly mayRun: (place: LocalServerPlace, connectionId: string) => Effect.Effect<boolean>;
  /** One began or stopped to work, or has its tools at last. */
  readonly changed: (accountId: string) => Effect.Effect<void>;
  /** For the windows alone: agents would ask for its tools again, and a failed start be tried more. */
  readonly tellWindow: (accountId: string) => Effect.Effect<void>;
}) =>
  Effect.gen(function* () {
    const { store, servers } = deps;
    const scope = yield* Effect.scope;
    const runPromise = Effect.runPromiseWith(yield* Effect.context());
    const starting = new Map<string, { readonly fiber: Fiber.Fiber<void>; readonly of: Facts }>();
    const saved = new WeakSet<KeptTools<OfferedTool>>();
    /** Of the newest yes of each connection that was heard of here. */
    const known = new Map<string, Facts>();
    /** `undefined` without a yes. What an older one than the newest notes counts for nothing. */
    const factsOf = ({ connectionId, trust }: Connection): Facts | undefined => {
      if (trust === null) return undefined;
      const { trustedAt } = trust;
      const last = known.get(connectionId);
      if (last?.trustedAt === trustedAt) return last;
      const facts: Facts = {
        trustedAt,
        lists: new Map(),
        replaced: new Set(),
        hasListed: false,
        troubles: new Map(),
      };
      if (last === undefined || last.trustedAt < trustedAt) known.set(connectionId, facts);
      return facts;
    };

    /** Takes a project's newest list, or none once it no longer uses the connection. */
    const setList = ({ lists, replaced }: Facts, key: string, next: Listed | undefined) => {
      const last = lists.get(key);
      if (next === undefined) lists.delete(key);
      else lists.set(key, next);
      for (const { fingerprint } of last?.catalog ?? []) replaced.add(fingerprint);
      for (const { catalog } of lists.values()) {
        for (const { fingerprint } of catalog) replaced.delete(fingerprint);
      }
    };

    const noteTrouble = (place: LocalServerPlace, { troubles }: Facts, now: LocalServerTrouble) =>
      Effect.suspend(() => {
        const key = keyOf(place);
        const before = troubles.get(key)?.trouble;
        // "It keeps stopping" comes without the words that the last stop had.
        const detail = now.detail ?? before?.detail ?? null;
        troubles.set(key, { place, trouble: { ...now, detail } });
        if (before === undefined) return deps.changed(place.accountId);
        // Why it fails now is nothing to an agent, who would only try it once more.
        return before.reason === now.reason && before.detail === detail
          ? Effect.void
          : deps.tellWindow(place.accountId);
      });

    /**
     * While the person's own start of a server is under way, the first tools it ever lists count as
     * looked at: they said yes to it, and each of them asks. An agent may be the one who gets them.
     */
    const noteTools = (
      place: LocalServerPlace,
      connectionId: string,
      /** Of the yes there was before the list was asked for. */
      facts: Facts,
      list: KeptTools<OfferedTool>,
    ) =>
      Effect.gen(function* () {
        const { accountId } = place;
        const key = keyOf(place);
        const { lists } = facts;
        let isOld = false;
        const isFirstLook = starting.get(connectionId)?.of === facts && !facts.hasListed;
        let hasChanged = false;
        // One that took longer than the next must not take its place.
        const last = lists.get(key);
        if (last === undefined || (!saved.has(list) && list.askedAt >= last.askedAt)) {
          const { askedAt } = list;
          const catalog = catalogOf(asRemote(list.tools));
          setList(facts, key, { place, askedAt, catalog });
          hasChanged = true;
        }
        for (const [otherKey, other] of lists) {
          if (otherKey !== key && !(yield* deps.mayRun(other.place, connectionId))) {
            setList(facts, otherKey, undefined);
            hasChanged = true;
          }
        }
        if (hasChanged) {
          yield* store.update(accountId, connectionId, (connection) => {
            const { trust, catalog: before, acceptedTools } = connection;
            // Another yes came meanwhile, and the list may be of what ran by the one before.
            isOld = trust?.trustedAt !== facts.trustedAt;
            if (isOld) return {};
            // One that was never looked at needs no keeping in mind.
            const versions = new Set(
              Object.keys(acceptedTools).flatMap((name) => acceptedVersions(connection, name)),
            );
            for (const version of facts.replaced) {
              if (!versions.has(version)) facts.replaced.delete(version);
            }
            const liveCatalogs = Array.from(
              lists.values(),
              ({ catalog: listCatalog }) => listCatalog,
            );
            const looked = lookedAtNow(connection, facts.replaced, liveCatalogs, [
              connection.catalog,
              ...liveCatalogs,
            ]);
            const catalog = catalogIn(lists, looked, lists.get(key)?.catalog ?? []);
            return {
              catalog,
              ...looked,
              ...(isFirstLook && before.length === 0 && Object.keys(acceptedTools).length === 0
                ? {
                    acceptedTools: acceptedToolsOf(catalog),
                    acceptedGroups: Object.fromEntries(
                      catalog.map(({ fingerprint, group }) => [fingerprint, group]),
                    ),
                    retainedAccepted: [],
                  }
                : {}),
            };
          });
        }
        if (isOld) return;
        saved.add(list);
        facts.hasListed = true;
        if (facts.troubles.delete(key)) yield* deps.changed(accountId);
      }).pipe(
        Effect.catchTag("ConnectionNotFound", () => Effect.void),
        // Calls go by what the server offers now, so an old catalog lets nothing through.
        Effect.catch((error) =>
          Effect.logWarning(`A local tool's list was not saved: ${error["_tag"]}`),
        ),
      );

    const portOf = ({ accountId, connectionId, from }: UpstreamTarget) =>
      servers.portFor({ accountId, ...from }, connectionId);

    /**
     * The first start can take longer than an agent waits for a list, so the list goes on
     * without the one who asked, and the agents are told once it is there.
     */
    const listTools: UpstreamPort["listTools"] = (target, signal, use) => {
      const ref = refOf(target);
      const { workspaceId, projectId } = target.from;
      const place = { accountId: target.accountId, workspaceId, projectId };
      let hasLeft = false;
      const listing = (async () => {
        const facts = await runPromise(
          store.get(ref.accountId, ref.connectionId).pipe(
            Effect.map(factsOf),
            Effect.orElseSucceed(() => undefined),
          ),
        );
        try {
          const list = await portOf(target).listTools(new AbortController().signal, use);
          if (facts !== undefined) {
            await runPromise(noteTools(place, ref.connectionId, facts, list));
          }
          if (hasLeft) await runPromise(deps.changed(ref.accountId));
          return toolsFor(use, list, await runPromise(Clock.currentTimeMillis));
        } catch (error) {
          const trouble = troubleOf(error);
          if (facts !== undefined && trouble !== undefined) {
            await runPromise(noteTrouble(place, facts, trouble));
          }
          throw error;
        }
      })();
      return untilAborted(listing, signal).catch((error: unknown) => {
        hasLeft = signal.aborted;
        throw error;
      });
    };

    const callTool: UpstreamPort["callTool"] = async (call, signal) => {
      await runPromise(deps.noteUse(refOf(call)));
      return upstreamAnswerOf(await portOf(call).callTool(call, signal));
    };

    /** The person starts it, to see that it works and what it offers. Goes on by itself. */
    const start = (place: LocalServerPlace, connection: Connection) =>
      Effect.gen(function* () {
        const { connectionId } = connection;
        const facts = factsOf(connection);
        if (facts === undefined || starting.has(connectionId)) return;
        const fiber = yield* servers.check(place, connectionId).pipe(
          Effect.matchEffect({
            onFailure: (error) => {
              const trouble = troubleOf(error);
              return trouble === undefined ? Effect.void : noteTrouble(place, facts, trouble);
            },
            onSuccess: (list) => noteTools(place, connectionId, facts, list),
          }),
          // Also when the person stops it, or another window would show it as starting for good.
          Effect.ensuring(
            Effect.suspend(() => {
              starting.delete(connectionId);
              return deps.changed(place.accountId);
            }),
          ),
          Effect.interruptible,
          Effect.forkIn(scope),
        );
        starting.set(connectionId, { fiber, of: facts });
        yield* deps.tellWindow(place.accountId);
      }).pipe(Effect.uninterruptible);

    const stopStart = (connectionId: string) =>
      Effect.suspend(() => {
        const under = starting.get(connectionId);
        return under === undefined ? Effect.void : Fiber.interrupt(under.fiber);
      });

    /**
     * The first trouble in a project of this workspace that still uses the connection. Nobody can
     * try another workspace's again from here.
     */
    const troubleIn = (
      { workspaceId }: Pick<LocalServerPlace, "workspaceId">,
      connection: Connection,
    ): Effect.Effect<PlaceInTrouble | undefined> =>
      Effect.gen(function* () {
        if (!connection.workspaceIds.includes(workspaceId)) return undefined;
        for (const one of Array.from(factsOf(connection)?.troubles.values() ?? [])) {
          if (
            one.place.workspaceId === workspaceId &&
            (yield* deps.mayRun(one.place, connection.connectionId))
          ) {
            return one;
          }
        }
        return undefined;
      });

    // The agents at work ask for the new list, and with that it is saved.
    yield* servers.changes(({ accountId }) => deps.changed(accountId));

    return {
      listTools,
      callTool,
      start,
      stopStart,
      hasListed: (connection: Connection) => factsOf(connection)?.hasListed === true,
      isStarting: (connectionId: string) => starting.has(connectionId),
      troubleIn,
      /** For Settings, which shows all projects of a workspace as one. */
      statusIn: (
        from: Pick<LocalServerPlace, "accountId" | "workspaceId">,
        connection: Connection,
      ): Effect.Effect<ConnectionStatus> =>
        !servers.isTrusted(from.accountId, connection)
          ? Effect.succeed("needs_trust")
          : Effect.map(troubleIn(from, connection), (one) =>
              one === undefined ? "ready" : "unreachable",
            ),
      /** For a thread, which has nothing to do with how it goes in another project. */
      statusOf: (
        accountId: string,
        connection: Connection,
        place: Omit<LocalServerPlace, "accountId"> | undefined,
      ): ConnectionStatus =>
        !servers.isTrusted(accountId, connection)
          ? "needs_trust"
          : place !== undefined && factsOf(connection)?.troubles.has(keyOf(place)) === true
            ? "unreachable"
            : "ready",
      /**
       * The person looked at this version of a tool. Those of other projects go on counting, and
       * the next one to look at shows in its place.
       */
      looked: (connection: Connection, { name, fingerprint }: SeenTool): ConnectionChange => {
        const facts = factsOf(connection);
        const versions = acceptedVersions(connection, name).filter(
          (version) => version !== fingerprint,
        );
        const liveCatalogs = Array.from(facts?.lists.values() ?? [], ({ catalog }) => catalog);
        const accepted = lookedAtNow(
          {
            acceptedTools: { ...connection.acceptedTools, [name]: fingerprint },
            otherAccepted: { ...connection.otherAccepted, [name]: versions },
            ...(connection.acceptedGroups === undefined
              ? {}
              : { acceptedGroups: connection.acceptedGroups }),
            ...(connection.retainedAccepted === undefined
              ? {}
              : { retainedAccepted: connection.retainedAccepted }),
          },
          facts?.replaced ?? new Set(),
          liveCatalogs,
          [connection.catalog, ...liveCatalogs],
          new Set([fingerprint]),
        );
        return facts === undefined || facts.lists.size === 0
          ? accepted
          : { ...accepted, catalog: catalogIn(facts.lists, accepted, connection.catalog) };
      },
      /** With the versions that this place offers, where the person has seen them. */
      acceptedAt: (
        connection: Connection,
        place: Omit<LocalServerPlace, "accountId"> | undefined,
      ): Connection["acceptedTools"] => {
        const listed = place && factsOf(connection)?.lists.get(keyOf(place));
        return {
          ...connection.acceptedTools,
          ...Object.fromEntries(
            (listed?.catalog ?? connection.catalog)
              .filter((tool) => stateOf(tool, connection) === "known")
              .map(({ name, fingerprint }) => [name, fingerprint]),
          ),
        };
      },
      /** The tools this place last listed, or the connection's combined catalog before it lists. */
      catalogAt: (
        connection: Connection,
        place: Omit<LocalServerPlace, "accountId"> | undefined,
      ): Connection["catalog"] =>
        (place === undefined ? undefined : factsOf(connection)?.lists.get(keyOf(place))?.catalog) ??
        connection.catalog,
      /**
       * All reviewed tool variants known across running projects, the saved catalog, and persisted
       * `acceptedGroups`, plus any accepted tool names whose variant group isn't recorded yet.
       * Excludes unreviewed (`new` / `changed`) catalog entries and `retainedAccepted` tombstones
       * so editing a group never clears an explicit override on an unreviewed or absent tool.
       */
      toolVariantsOf: (connection: Connection) => {
        const facts = factsOf(connection);
        const live = Array.from(facts?.lists.values() ?? [], ({ catalog }) => catalog);
        const replaced = facts?.replaced ?? new Set<string>();
        const retained = new Set(connection.retainedAccepted ?? []);
        const listedKnown = [...connection.catalog, ...live.flat()].filter(
          (tool) => stateOf(tool, connection) === "known",
        );
        const all: Array<{ readonly name: string; readonly group: ConnectionToolGroup }> = [
          ...listedKnown,
        ];
        const seen = new Set(
          listedKnown.flatMap((tool) => [
            `${tool.name}\0${tool.fingerprint}`,
            `${tool.name}\0${legacyFingerprintOfTool(tool)}`,
          ]),
        );
        const unknownVariantNames = new Set<string>();
        const groups = connection.acceptedGroups ?? {};
        const acceptedNames = new Set([
          ...Object.keys(connection.acceptedTools),
          ...Object.keys(connection.otherAccepted ?? {}),
        ]);
        for (const name of acceptedNames) {
          for (const fp of acceptedVersions(connection, name)) {
            if (seen.has(`${name}\0${fp}`) || replaced.has(fp) || retained.has(fp)) continue;
            const recorded = groups[fp];
            if (recorded !== undefined) {
              all.push({ name, group: recorded });
            } else {
              unknownVariantNames.add(name);
            }
          }
        }
        return { all, unknownVariantNames };
      },
      /**
       * Reviewed `(name, group)` pairs from other projects not already shown by `connection.catalog`,
       * using persisted `acceptedGroups` for unloaded variants (and all groups conservatively only
       * when a legacy vault has no recorded group for an unloaded variant).
       */
      otherReviewedToolsOf: (
        connection: Connection,
      ): ReadonlyArray<{ readonly name: string; readonly group: ConnectionToolGroup }> => {
        const shown = new Set(
          connection.catalog
            .filter((tool) => stateOf(tool, connection) === "known" && canAgentsTake(tool))
            .map(({ name, group }) => `${name}\0${group}`),
        );
        const extra = new Map<
          string,
          { readonly name: string; readonly group: ConnectionToolGroup }
        >();
        const facts = factsOf(connection);
        const live = Array.from(facts?.lists.values() ?? [], ({ catalog }) => catalog);
        const replaced = facts?.replaced ?? new Set<string>();
        const retained = new Set(connection.retainedAccepted ?? []);
        const seen = new Set(
          [...connection.catalog, ...live.flat()].flatMap((tool) => [
            `${tool.name}\0${tool.fingerprint}`,
            `${tool.name}\0${legacyFingerprintOfTool(tool)}`,
          ]),
        );
        const add = (name: string, group: ConnectionToolGroup) => {
          const key = `${name}\0${group}`;
          if (!shown.has(key)) extra.set(key, { name, group });
        };
        for (const tool of live.flat()) {
          if (stateOf(tool, connection) === "known" && canAgentsTake(tool)) {
            add(tool.name, tool.group);
          }
        }
        const groups = connection.acceptedGroups ?? {};
        const acceptedNames = new Set([
          ...Object.keys(connection.acceptedTools),
          ...Object.keys(connection.otherAccepted ?? {}),
        ]);
        for (const name of acceptedNames) {
          for (const fp of acceptedVersions(connection, name)) {
            if (seen.has(`${name}\0${fp}`) || replaced.has(fp) || retained.has(fp)) continue;
            const recorded = groups[fp];
            if (recorded !== undefined) {
              add(name, recorded);
            } else {
              for (const group of connectionToolGroups) add(name, group);
            }
          }
        }
        return Array.from(extra.values());
      },
      forget: (connectionId: string) =>
        stopStart(connectionId).pipe(
          Effect.andThen(Effect.sync(() => void known.delete(connectionId))),
        ),
    };
  });
