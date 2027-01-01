import type { StudioChat, StudioScope } from "@zeke/shared";
import { Clock, Context, Effect, Layer } from "effect";
import type { DirectoryApp } from "../../../connectionDirectory/directoryApp.ts";
import type { ConnectionSuggestions } from "../../../connectionsIpc.ts";
import { StudioConnections, type OpenWorkspacesPort, type PortError } from "../connectionPorts.ts";
import { requireTrustedRoot, type StudioCodebaseRootGuard } from "../../studio/studioCodebases.ts";
import { StudioDirectories } from "../../studio/StudioDirectories.ts";
import { StudioStore, type StudioStoreService } from "../../studio/store/StudioStore.ts";
import { pastedLinks } from "./pastedLinks.ts";
import { projectPackages } from "./projectPackages.ts";

/**
 * Which listed apps would help in the project the person works in most
 * recently, by two signs on this computer: links they pasted in their own
 * Studio threads there, and the packages its folders name.
 *
 * It reads what they typed (`listTypedTexts`) and nothing else that was
 * said: no agent's words, no channel, no DM. What it finds goes to Zeke's own
 * window, as a kind and a count, and nowhere else. So nothing here logs, a
 * failure included.
 */

const mostSuggested = 3;
const mostThreads = 30;
/** In all those threads together, the newest of each first. */
const mostMessages = 200;
const mostFolders = 5;
const weekMs = 7 * 24 * 60 * 60 * 1_000;
/** One link may be anybody's; a second one says they use it. */
const fewestLinks = 2;
const longest = "3 seconds";

type StoreCall = "listProjects" | "listChats" | "listTypedTexts" | "listCodebases";

type SuggesterStore = {
  readonly [Call in StoreCall]: (
    ...input: Parameters<StudioStoreService[Call]>
  ) => Effect.Effect<Effect.Success<ReturnType<StudioStoreService[Call]>>, PortError>;
};

/** The store would open, or make, the database of a closed workspace, also of one closed midway. */
const onlyInOpen = (
  store: SuggesterStore,
  { inOpen }: Pick<OpenWorkspacesPort, "inOpen">,
): SuggesterStore => ({
  listProjects: (scope, ...input) => inOpen(scope, store.listProjects(scope, ...input)),
  listChats: (scope, ...input) => inOpen(scope, store.listChats(scope, ...input)),
  listTypedTexts: (scope, ...input) => inOpen(scope, store.listTypedTexts(scope, ...input)),
  listCodebases: (scope, ...input) => inOpen(scope, store.listCodebases(scope, ...input)),
});

/** The project of the thread that something happened in last. The store lists no archived ones. */
const currentProject = Effect.fn(function* (store: SuggesterStore, scope: StudioScope) {
  const projects = yield* store.listProjects(scope);
  const chats = (yield* store.listChats(scope))
    .filter(({ deletedAt }) => deletedAt === null)
    .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  for (const { projectId } of chats) {
    const project = projects.find((one) => one.projectId === projectId);
    if (project !== undefined) {
      return { project, chats: chats.filter((chat) => chat.projectId === projectId) };
    }
  }
  return undefined;
});

const typedThisWeek = Effect.fn(function* (
  store: SuggesterStore,
  scope: StudioScope,
  chats: ReadonlyArray<StudioChat>,
) {
  const since = new Date((yield* Clock.currentTimeMillis) - weekMs).toISOString();
  const recent = chats.filter(({ updatedAt }) => updatedAt >= since);
  const texts: Array<string> = [];
  for (const { chatId } of recent.slice(0, mostThreads)) {
    const limit = mostMessages - texts.length;
    if (limit === 0) {
      break;
    }
    texts.push(...(yield* store.listTypedTexts(scope, chatId, { since, limit })));
    // The store answers at once, on main's own thread: others get a turn between two threads.
    yield* Effect.promise(() => new Promise((resolve) => setImmediate(resolve)));
  }
  return texts;
});

const packagesOf = Effect.fn(function* (
  store: SuggesterStore,
  directories: StudioCodebaseRootGuard,
  scope: StudioScope,
  projectId: string,
) {
  const names = new Set<string>();
  const codebases = yield* store.listCodebases(scope, { projectId });
  // One an agent cloned or made is not the person's choice of tools.
  const attached = codebases.filter(({ origin }) => (origin ?? "attached") === "attached");
  for (const codebase of attached.slice(0, mostFolders)) {
    const root = yield* requireTrustedRoot(codebase, directories, scope).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (root === null) continue;
    for (const name of yield* Effect.promise((signal) => projectPackages(root, signal))) {
      names.add(name);
    }
  }
  return names;
});

/** Three of `apps` at most, each with its reason; those the person pasted links to come first. */
export const suggestConnections = Effect.fn(function* (
  store: SuggesterStore,
  directories: StudioCodebaseRootGuard,
  scope: StudioScope,
  apps: ReadonlyArray<DirectoryApp>,
) {
  if (apps.length === 0) {
    return null;
  }
  const current = yield* currentProject(store, scope);
  if (current === undefined) {
    return null;
  }
  const { projectId } = current.project;
  const links = pastedLinks(yield* typedThisWeek(store, scope, current.chats), apps);
  const linkCount = ({ appId }: DirectoryApp) => links.get(appId) ?? 0;
  const pasted = apps
    .filter((app) => linkCount(app) >= fewestLinks)
    .toSorted((a, b) => linkCount(b) - linkCount(a))
    .map((app) => ({
      appId: app.appId,
      reason: { kind: "pasted_links" as const, count: linkCount(app) },
    }));
  const packages =
    pasted.length < mostSuggested
      ? yield* packagesOf(store, directories, scope, projectId)
      : new Set<string>();
  const needed = apps
    .filter(
      (app) =>
        linkCount(app) < fewestLinks &&
        app.packages?.names.some((one) => packages.has(one.toLowerCase())) === true,
    )
    .map(({ appId }) => ({ appId, reason: { kind: "package" as const } }));
  const suggested = [...pasted, ...needed].slice(0, mostSuggested);
  return suggested.length === 0 ? null : { projectId, apps: suggested };
});

export class ConnectionSuggester extends Context.Service<
  ConnectionSuggester,
  {
    /** `apps` are the ones that may be suggested; `null` when no sign speaks for any. */
    suggest(
      scope: StudioScope,
      apps: ReadonlyArray<DirectoryApp>,
    ): Effect.Effect<ConnectionSuggestions | null>;
  }
>()("@zeke/desktop/ConnectionSuggester") {
  static readonly layer = Layer.effect(
    ConnectionSuggester,
    Effect.gen(function* () {
      const store = yield* StudioStore;
      const directories = yield* StudioDirectories;
      const { ports } = yield* StudioConnections;
      return ConnectionSuggester.of({
        suggest: (scope, apps) =>
          ports === undefined
            ? Effect.succeed(null)
            : suggestConnections(
                onlyInOpen(store, ports.workspaces),
                directories,
                scope,
                apps,
              ).pipe(
                Effect.timeout(longest),
                // A bug in here too: its error could say what was read.
                Effect.catchCause(() => Effect.succeed(null)),
              ),
      });
    }),
  );
}
