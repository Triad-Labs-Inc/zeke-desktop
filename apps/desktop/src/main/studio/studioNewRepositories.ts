import { sameStudioScope, type StudioProjectCodebase, type StudioScope } from "@zeke/shared";
import { isNewStudioRepositoryName } from "@zeke/shared/studioState";
import { Data, Effect } from "effect";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { mkdir, rm, rmdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { isWithinDirectoryCaseInsensitive } from "../../studio/pathContainment.ts";
import type {
  StudioAnswer,
  StudioCreateRepositoryRequest,
  StudioCreateRepositoryResult,
  StudioExpectedScopeGuard,
  StudioNewRepositoryOptions,
  StudioPublishProblem,
} from "../../studioIpc.ts";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import type { StudioDirectoriesService } from "./StudioDirectories.ts";
import {
  canonicalizeCodebaseFolder,
  discoverGitInfo,
  resolveGitBinary,
} from "./studioCodebases.ts";
import { runStudioGitCommand } from "./studioGitCommand.ts";
import {
  ghAuthenticated,
  gitWriteTimeoutMillis,
  resolveGhBinary,
  shortDetail,
} from "./studioPullRequests.ts";
import { scopeKeyOf, studioDisabledAnswer, type StudioProjection } from "./studioProjection.ts";

/**
 * Making a new repository, only ever at the person's own click: no agent tool
 * leads here. It gets a first commit, since a thread's worktree needs one to
 * start from, and goes to GitHub, always private, only when the person chose
 * that. Once it exists it is kept and linked even if GitHub refuses it.
 */

const gitTimeoutMillis = 15_000;
const publishTimeoutMillis = 120_000;
const maxRememberedPlaces = 32;

class NewRepositoryError extends Data.TaggedError("NewRepositoryError")<{
  readonly message: string;
}> {}

const fail = (message: string) => new NewRepositoryError({ message });

export interface StudioNewRepositoryService {
  readonly newRepositoryOptions: (
    request?: StudioExpectedScopeGuard,
  ) => Effect.Effect<StudioAnswer<StudioNewRepositoryOptions>>;
  readonly pickNewRepositoryPlace: (
    request?: StudioExpectedScopeGuard,
  ) => Effect.Effect<StudioAnswer<{ readonly parentPath: string } | null>>;
  readonly createRepository: (
    request: StudioCreateRepositoryRequest,
  ) => Effect.Effect<StudioAnswer<StudioCreateRepositoryResult>>;
}

type Directories = Pick<
  StudioDirectoriesService,
  "pickFolder" | "isInsideManagedOrDeniedRoot" | "enclosesManagedOrDeniedRoot"
>;

/** The folder a repository goes in. It may hold Zeke's own storage (the home folder does), but not be in it. */
const canonicalPlace = (folder: string, directories: Directories) =>
  Effect.try({
    try: () => {
      const canonical = realpathSync.native(folder);
      return lstatSync(canonical).isDirectory() &&
        !directories.isInsideManagedOrDeniedRoot(canonical)
        ? canonical
        : null;
    },
    catch: () => fail("That folder could not be found. Choose another one."),
  }).pipe(
    Effect.flatMap((canonical) =>
      canonical === null
        ? Effect.fail(fail("A repo can't go in there. Choose another folder."))
        : Effect.succeed(canonical),
    ),
  );

/** Takes back only what was made here; a folder that holds anything else stays. */
const removeUnfinished = (folder: string) =>
  Effect.promise(async () => {
    try {
      await rm(path.join(folder, ".git"), { recursive: true, force: true });
      await rm(path.join(folder, "README.md"), { force: true });
      await rmdir(folder);
    } catch {
      // Left for the person to see; a second try says the folder is there.
    }
  });

/** One Git step of making a repository, and what went wrong in the person's words. */
const runHere = (
  git: string,
  folder: string,
  command: ReadonlyArray<string>,
  options?: { readonly input: string; readonly timeoutMillis: number },
): Effect.Effect<void, NewRepositoryError> =>
  runStudioGitCommand(git, command, {
    cwd: folder,
    timeoutMillis: gitTimeoutMillis,
    ...options,
  }).pipe(
    Effect.flatMap((result) => {
      if (result.ok) return Effect.void;
      if (result.timedOut) {
        return Effect.fail(
          fail(
            "Git took too long, so the repo wasn't created. If you sign your commits, check that signing works, then try again.",
          ),
        );
      }
      const detail = shortDetail(result.stderr);
      return Effect.fail(
        fail(
          /tell me who you are|empty ident|user\.(?:name|email)/iu.test(result.stderr)
            ? "Git doesn't know your name and email yet, which a first commit needs. Set them, then try again."
            : `Git couldn't create the repo${detail === "" ? "." : `: ${detail}`}`,
        ),
      );
    }),
  );

/** The folder, its repository on `main`, and one commit with a README; or nothing at all. */
export const makeLocalRepository = (
  git: string,
  folder: string,
  name: string,
  /** As long as any commit of Studio's: signing one may wait for the person. */
  commitTimeoutMillis = gitWriteTimeoutMillis,
) => {
  const run = (...step: [ReadonlyArray<string>, Parameters<typeof runHere>[3]?]) =>
    runHere(git, folder, ...step);
  return Effect.gen(function* () {
    yield* Effect.tryPromise({
      try: () => mkdir(folder),
      catch: (error) =>
        error instanceof Error && "code" in error && error.code === "EEXIST"
          ? fail(`There is already something named ${name} in that folder. Choose another name.`)
          : fail("Zeke couldn't make a folder there. Choose another place."),
    });
    yield* Effect.gen(function* () {
      yield* run(["init", "--quiet"]);
      yield* run(["symbolic-ref", "HEAD", "refs/heads/main"]);
      yield* Effect.tryPromise({
        try: () => writeFile(path.join(folder, "README.md"), `# ${name}\n`, { flag: "wx" }),
        catch: () => fail("Zeke couldn't write in that folder. Choose another place."),
      });
      yield* run(["add", "--", "README.md"]);
      yield* run(["commit", "--quiet", "--file=-"], {
        input: "Initial commit\n",
        timeoutMillis: commitTimeoutMillis,
      });
    }).pipe(Effect.onError(() => removeUnfinished(folder)));
  });
};

/** What went wrong on the way to GitHub, or `null` once it is there with its files. */
const publishPrivately = (
  git: string,
  gh: string | null,
  folder: string,
  name: string,
): Effect.Effect<StudioPublishProblem | null> =>
  Effect.gen(function* () {
    if (gh === null || !(yield* ghAuthenticated(gh, folder))) {
      return { kind: "not_there", detail: "GitHub CLI isn't signed in any more (gh auth login)." };
    }
    const made = yield* runStudioGitCommand(
      gh,
      ["repo", "create", name, "--private", "--source=.", "--remote=origin", "--push"],
      { cwd: folder, timeoutMillis: publishTimeoutMillis },
    );
    if (made.ok) return null;
    const detail = shortDetail(made.stderr) || null;
    // `gh` adds the remote only once GitHub made the repository, and pushes after that.
    const remote = yield* runStudioGitCommand(git, ["remote", "get-url", "origin"], {
      cwd: folder,
      timeoutMillis: gitTimeoutMillis,
      readOnly: true,
    });
    if (remote.ok) return { kind: "not_sent", detail };
    return made.timedOut
      ? { kind: "unknown", detail: null }
      : { kind: "not_there", detail: detail ?? "GitHub gave no reason." };
  });

export const makeStudioNewRepositories = (deps: {
  readonly enabled: boolean;
  readonly store: Pick<StudioStoreService, "getProject" | "listCodebases" | "attachCodebase">;
  readonly directories: Directories;
  readonly projection: Pick<StudioProjection, "emitScopePatches">;
  readonly resolveActiveScope: Effect.Effect<StudioScope | null>;
  readonly withActiveScope: <A>(
    expectedScope: StudioScope | undefined,
    work: (scope: StudioScope) => Effect.Effect<StudioAnswer<A>>,
  ) => Effect.Effect<StudioAnswer<A>>;
  readonly runStoreAnswer: <A>(
    scope: StudioScope,
    effect: Effect.Effect<A, StudioStoreError>,
  ) => Effect.Effect<StudioAnswer<A>>;
  /** Tests pin these (`null` for none); the app looks them up. */
  readonly gitBinary?: string | null;
  readonly ghBinary?: string | null;
}): StudioNewRepositoryService => {
  const { store, directories, withActiveScope } = deps;
  const gitBinary =
    deps.gitBinary === undefined ? resolveGitBinary() : Effect.succeed(deps.gitBinary);
  const ghBinary = deps.ghBinary === undefined ? resolveGhBinary() : Effect.succeed(deps.ghBinary);
  /** The places the person chose in the system's own dialog, by scope; no other path is taken from the window. */
  const placesByScope = new Map<string, Set<string>>();

  const asAnswer = <A>(
    work: Effect.Effect<StudioAnswer<A>, NewRepositoryError>,
  ): Effect.Effect<StudioAnswer<A>> =>
    deps.enabled
      ? work.pipe(
          Effect.catch((error) =>
            Effect.succeed({
              ok: false as const,
              error: "invalid_request" as const,
              message: error.message,
            }),
          ),
        )
      : Effect.succeed(studioDisabledAnswer());

  return {
    newRepositoryOptions: () =>
      asAnswer(
        Effect.gen(function* () {
          const gh = yield* ghBinary;
          const github =
            gh === null
              ? "no_gh"
              : (yield* ghAuthenticated(gh, path.dirname(gh)))
                ? "ready"
                : "not_authenticated";
          return { ok: true as const, data: { github } };
        }),
      ),

    pickNewRepositoryPlace: (request) =>
      asAnswer<{ readonly parentPath: string } | null>(
        Effect.gen(function* () {
          const before = yield* deps.resolveActiveScope;
          if (before === null || !sameStudioScope(before, request?.expectedScope ?? before)) {
            return yield* fail("Active workspace changed. Please try again.");
          }
          // Outside the scope lock: this waits for the person.
          const picked = yield* directories.pickFolder.pipe(
            Effect.mapError((error) => fail(error.message)),
          );
          if (picked === null) return { ok: true as const, data: null };
          const parentPath = yield* canonicalPlace(picked, directories);
          return yield* withActiveScope(before, (scope) =>
            Effect.sync(() => {
              const places = placesByScope.get(scopeKeyOf(scope)) ?? new Set<string>();
              const oldest = places.values().next().value;
              if (places.size >= maxRememberedPlaces && oldest !== undefined) places.delete(oldest);
              places.add(parentPath);
              placesByScope.set(scopeKeyOf(scope), places);
              return { ok: true as const, data: { parentPath } };
            }),
          );
        }),
      ),

    createRepository: (request) =>
      asAnswer(
        Effect.gen(function* () {
          const { name, projectId } = request;
          if (!isNewStudioRepositoryName(name)) {
            return yield* fail("Use letters, numbers, dots, dashes and underscores in the name.");
          }
          const checked = yield* withActiveScope(request.expectedScope, (scope) =>
            Effect.gen(function* () {
              if (placesByScope.get(scopeKeyOf(scope))?.has(request.parentPath) !== true) {
                return {
                  ok: false as const,
                  error: "invalid_request" as const,
                  message: "Choose where the repo goes first.",
                };
              }
              if (projectId !== null) {
                const project = yield* deps.runStoreAnswer(
                  scope,
                  store.getProject(scope, projectId),
                );
                if (!project.ok) return project;
                if (project.data === undefined || project.data.archivedAt !== null) {
                  return {
                    ok: false as const,
                    error: "not_found" as const,
                    message: "This project was archived.",
                  };
                }
              }
              const linked = yield* deps.runStoreAnswer(
                scope,
                store.listCodebases(scope, { projectId }),
              );
              return linked.ok
                ? { ok: true as const, data: { scope, linked: linked.data } }
                : linked;
            }),
          );
          if (!checked.ok) return checked;
          const { scope, linked } = checked.data;

          const parent = yield* canonicalPlace(request.parentPath, directories);
          if (parent !== request.parentPath) {
            return yield* fail("That folder moved. Choose where the repo goes again.");
          }
          const folder = path.join(parent, name);
          const around = linked.find(
            ({ rootPath }) =>
              rootPath !== folder &&
              (isWithinDirectoryCaseInsensitive(rootPath, folder) ||
                isWithinDirectoryCaseInsensitive(folder, rootPath)),
          );
          if (around !== undefined) {
            return yield* fail(
              `That is inside ${around.name}, which is linked already. Choose another place.`,
            );
          }
          // Its folder was deleted since. A new repo must not take over the old one's setup command
          // or private files, which the person approved for that one.
          const before = linked.find(({ rootPath }) => rootPath === folder);
          if (before !== undefined && !existsSync(folder)) {
            return yield* fail(
              `${before.name} is linked at that place already. Unlink it first, or choose another name.`,
            );
          }
          const git = yield* gitBinary;
          if (git === null) {
            return yield* fail("Git isn't installed on this computer, so a repo can't be made.");
          }
          const inside = yield* runStudioGitCommand(git, ["rev-parse", "--is-inside-work-tree"], {
            cwd: parent,
            timeoutMillis: gitTimeoutMillis,
            readOnly: true,
          });
          if (inside.ok && inside.stdout.trim() === "true") {
            return yield* fail("That folder is inside another repo. Choose one outside it.");
          }

          yield* makeLocalRepository(git, folder, name);
          const publishProblem =
            request.publishTo === "github_private"
              ? yield* publishPrivately(git, yield* ghBinary, folder, name)
              : null;

          const notLinked = `${name} was created in ${path.basename(parent)}, but Zeke couldn't link it. Link it with “Link an existing repo…”.`;
          const info = yield* Effect.try({
            try: () => canonicalizeCodebaseFolder(folder, directories),
            catch: () => fail(notLinked),
          }).pipe(
            Effect.flatMap((rootPath) => discoverGitInfo(rootPath, { gitBinary: git })),
            Effect.mapError(() => fail(notLinked)),
          );
          const attached: StudioAnswer<StudioProjectCodebase> = yield* withActiveScope(
            scope,
            (open) =>
              Effect.gen(function* () {
                const saved = yield* deps.runStoreAnswer(
                  open,
                  store.attachCodebase(open, {
                    projectId,
                    name: info.name,
                    rootPath: info.rootPath,
                    origin: "attached",
                    isGitRepo: info.isGitRepo,
                    hasRemote: info.hasRemote === true,
                    defaultBranch: info.defaultBranch,
                    gitCommonDir: info.gitCommonDir,
                  }),
                );
                if (saved.ok) {
                  yield* deps.projection.emitScopePatches(open, [
                    { kind: "project_codebase_upserted", codebase: saved.data },
                  ]);
                }
                return saved;
              }),
          );
          return attached.ok
            ? { ok: true as const, data: { codebase: attached.data, publishProblem } }
            : yield* fail(notLinked);
        }),
      ),
  };
};
