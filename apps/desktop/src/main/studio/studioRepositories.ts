import type {
  StudioChat,
  StudioProjectCodebase,
  StudioScope,
  ZekeToolResponse,
} from "@zeke/shared";
import { isManagedStudioCodebaseOrigin } from "@zeke/shared/studioState";
import { Effect } from "effect";
import path from "node:path";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import { cleanThreadLabel } from "./studioThreadReading.ts";
import type { ZekeToolCall } from "./studioZekeTools.ts";

/**
 * The repositories (and plain folders) a thread can start another in: those
 * the person linked to its project. Ones linked only to other projects are
 * named to an agent, so it can say what is missing, but never opened by it:
 * linking is the person's click (`studioCodebases.ts`).
 */

type RepositoryStore = Pick<StudioStoreService, "getChat" | "getProject" | "listCodebases">;

export interface ChatRepositories {
  readonly linked: ReadonlyArray<StudioProjectCodebase>;
  /** One for each folder linked only elsewhere in this workspace. */
  readonly elsewhere: ReadonlyArray<StudioProjectCodebase>;
}

export type RepositoryChoice =
  | { readonly kind: "linked"; readonly codebase: StudioProjectCodebase }
  /** More than one linked repository has this name. */
  | { readonly kind: "several"; readonly codebases: ReadonlyArray<StudioProjectCodebase> }
  | { readonly kind: "elsewhere"; readonly codebase: StudioProjectCodebase }
  | { readonly kind: "unknown" };

/** Against a list that fills an agent's context; no project comes near it. */
const maxListed = 100;

export const repositoryName = ({ name }: Pick<StudioProjectCodebase, "name">): string =>
  cleanThreadLabel(name, "Untitled");

/**
 * The project whose repositories count for a thread: its own, or none
 * (Personal) once that project is archived, as for the threads it starts.
 */
const projectIdFor = (
  store: RepositoryStore,
  scope: StudioScope,
  chat: Pick<StudioChat, "projectId">,
): Effect.Effect<string | null, StudioStoreError> =>
  chat.projectId === null
    ? Effect.succeed(null)
    : store
        .getProject(scope, chat.projectId)
        .pipe(
          Effect.map((project) =>
            project === undefined || project.archivedAt !== null ? null : project.projectId,
          ),
        );

export const readChatRepositories = (
  store: RepositoryStore,
  scope: StudioScope,
  chat: Pick<StudioChat, "projectId">,
): Effect.Effect<ChatRepositories, StudioStoreError> =>
  Effect.gen(function* () {
    const projectId = yield* projectIdFor(store, scope, chat);
    const all = yield* store.listCodebases(scope);
    const linked = all.filter((codebase) => codebase.projectId === projectId);
    const seen = new Set(linked.map(({ rootPath }) => rootPath));
    const elsewhere = all.filter((codebase) => {
      // Zeke's own folders belong to one project; they are moved there, never linked twice.
      if (isManagedStudioCodebaseOrigin(codebase.origin) || seen.has(codebase.rootPath)) {
        return false;
      }
      seen.add(codebase.rootPath);
      return true;
    });
    return { linked, elsewhere };
  });

/** Which repository a name or ID from an agent means. An ID wins over a name. */
export const chooseRepository = (
  { linked, elsewhere }: ChatRepositories,
  wanted: string,
): RepositoryChoice => {
  const name = wanted.trim().toLowerCase();
  const isNamed = (codebase: StudioProjectCodebase) =>
    codebase.name.toLowerCase() === name || repositoryName(codebase).toLowerCase() === name;
  const byId = linked.find(({ codebaseId }) => codebaseId === wanted.trim());
  const matches = byId === undefined ? linked.filter(isNamed) : [byId];
  if (matches.length > 1) return { kind: "several", codebases: matches };
  if (matches[0] !== undefined) return { kind: "linked", codebase: matches[0] };
  const other = elsewhere.find(
    (codebase) => codebase.codebaseId === wanted.trim() || isNamed(codebase),
  );
  return other === undefined ? { kind: "unknown" } : { kind: "elsewhere", codebase: other };
};

/** The folder's own name, with the one above it only when two linked ones could be mixed up. */
export const repositoryFolder = (
  codebase: Pick<StudioProjectCodebase, "rootPath">,
  among: ReadonlyArray<Pick<StudioProjectCodebase, "rootPath">>,
): string => {
  const folder = path.basename(codebase.rootPath);
  const isShared = among.some(
    ({ rootPath }) =>
      rootPath !== codebase.rootPath &&
      path.basename(rootPath).toLowerCase() === folder.toLowerCase(),
  );
  return cleanThreadLabel(
    isShared ? `${path.basename(path.dirname(codebase.rootPath))}/${folder}` : folder,
    "Untitled",
  );
};

const factsOf = (codebase: StudioProjectCodebase) => ({
  name: repositoryName(codebase),
  kind: codebase.isGitRepo ? "git_repository" : "plain_folder",
  defaultBranch:
    codebase.defaultBranch === null ? null : cleanThreadLabel(codebase.defaultBranch, "unknown"),
});

export const makeListRepositories =
  (store: RepositoryStore) =>
  ({ scope, chatId }: ZekeToolCall): Effect.Effect<ZekeToolResponse, StudioStoreError> =>
    Effect.gen(function* () {
      const chat = yield* store.getChat(scope, chatId);
      if (chat === undefined || chat.deletedAt !== null) {
        return { ok: false, error: "not_found", message: "This thread is no longer in Studio." };
      }
      const { linked, elsewhere } = yield* readChatRepositories(store, scope, chat);
      const projectNames = new Map<string, string>();
      for (const { projectId } of elsewhere.slice(0, maxListed)) {
        if (projectId === null || projectNames.has(projectId)) continue;
        const project = yield* store.getProject(scope, projectId);
        projectNames.set(projectId, cleanThreadLabel(project?.name ?? "", "Untitled project"));
      }
      return {
        ok: true,
        data: {
          linked: linked.slice(0, maxListed).map((codebase) => ({
            id: codebase.codebaseId,
            ...factsOf(codebase),
            folder: repositoryFolder(codebase, linked),
            isThisThreads: codebase.codebaseId === chat.codebaseId,
          })),
          // No ID and no path: an agent can't use one of these, only say that it exists.
          elsewhere: elsewhere.slice(0, maxListed).map((codebase) => ({
            ...factsOf(codebase),
            folder: repositoryFolder(codebase, []),
            linkedTo:
              codebase.projectId === null
                ? "no project"
                : (projectNames.get(codebase.projectId) ?? "Untitled project"),
          })),
        },
      };
    });
