import { assert, describe, it } from "@effect/vitest";
import { isNewStudioRepositoryName } from "@zeke/shared/studioState";
import { Effect } from "effect";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, vi } from "vitest";
import { Studio } from "../src/main/studio/Studio.ts";
import { makeLocalRepository } from "../src/main/studio/studioNewRepositories.ts";
import type { StudioCreateRepositoryRequest } from "../src/studioIpc.ts";
import { git, gitBinary, makeGitRepo } from "./studioGitTestHelpers.ts";
import { cleanupTempDirs, makeTempDir } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA, scopeB } from "./studioServiceTestHelpers.ts";

beforeEach(() => {
  // The person's own name, which Git signs the first commit with; no config of this computer.
  for (const who of ["AUTHOR", "COMMITTER"]) {
    vi.stubEnv(`GIT_${who}_NAME`, "Zeke Test");
    vi.stubEnv(`GIT_${who}_EMAIL`, "test@example.invalid");
  }
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
});
afterEach(() => {
  vi.unstubAllEnvs();
  cleanupTempDirs();
});

/** A `gh` that notes what it was asked, signed in or not, and makes a bare remote or refuses. */
const makeGh = (options: {
  readonly signedIn: boolean;
  readonly refuses?: boolean;
  /** GitHub makes the repository, and then the push fails. */
  readonly losesPush?: boolean;
}) => {
  const dir = realpathSync.native(makeTempDir("zeke-gh-"));
  const log = path.join(dir, "calls.log");
  const gh = path.join(dir, "gh");
  writeFileSync(
    gh,
    `#!/bin/sh
echo "$*" >> '${log}'
if [ "$1" = auth ]; then exit ${options.signedIn ? 0 : 1}; fi
${
  options.refuses === true
    ? "echo 'GraphQL: Name already exists on this account' >&2; exit 1"
    : `'${gitBinary}' init --quiet --bare '${dir}/remote.git' && '${gitBinary}' remote add origin '${dir}/remote.git' && ${
        options.losesPush === true
          ? "{ echo 'fatal: Could not read from remote repository.' >&2; exit 1; }"
          : `'${gitBinary}' push --quiet origin main`
      }`
}
`,
  );
  chmodSync(gh, 0o755);
  return {
    gh,
    remote: path.join(dir, "remote.git"),
    created: () =>
      existsSync(log)
        ? readFileSync(log, "utf8")
            .split("\n")
            .filter((line) => line.startsWith("repo "))
        : [],
  };
};

const makeApp = (parent: string | null, ghBinary: string | null = null) => {
  const place = { folder: parent };
  const harness = makeStudioHarness({
    ghBinary,
    pickFolder: () => Effect.sync(() => place.folder),
  });
  return { harness, place };
};
const makeProject = Effect.gen(function* () {
  const made = yield* (yield* Studio).createProject({ name: "Launch" });
  return made.ok ? made.data.projectId : "";
});
const create = (
  request: Partial<StudioCreateRepositoryRequest> & { readonly parentPath: string },
) =>
  Effect.gen(function* () {
    return yield* (yield* Studio).createRepository({
      projectId: null,
      name: "launch-site",
      publishTo: "nowhere",
      ...request,
    });
  });
const messageOf = (answer: { readonly ok: boolean; readonly message?: string }) =>
  answer.message ?? "";

describe.skipIf(gitBinary === null)("creating a repository", () => {
  it.live("makes one with a first commit, linked and on this computer only", () => {
    const parent = realpathSync.native(makeTempDir("code-"));
    const fake = makeGh({ signedIn: true });
    const { harness } = makeApp(parent, fake.gh);
    return Effect.gen(function* () {
      const studio = yield* Studio;
      const projectId = yield* makeProject;
      assert.deepStrictEqual(yield* studio.newRepositoryOptions(), {
        ok: true,
        data: { github: "ready" },
      });
      // Only a folder the person chose in the system's dialog, in this workspace.
      assert.include(messageOf(yield* create({ projectId, parentPath: parent })), "Choose where");
      assert.deepStrictEqual(yield* studio.pickNewRepositoryPlace({ expectedScope: scopeA }), {
        ok: true,
        data: { parentPath: parent },
      });
      assert.isFalse((yield* studio.pickNewRepositoryPlace({ expectedScope: scopeB })).ok);
      assert.deepStrictEqual(readdirSync(parent), []);

      const made = yield* create({ projectId, parentPath: parent });
      assert.isTrue(made.ok, messageOf(made));
      if (!made.ok) return;
      const folder = path.join(parent, "launch-site");
      assert.deepInclude(made.data.codebase, {
        projectId,
        name: "launch-site",
        rootPath: folder,
        origin: "attached",
        isGitRepo: true,
        hasRemote: false,
        defaultBranch: "main",
      });
      assert.isNull(made.data.publishProblem);
      assert.strictEqual(git(folder, "log", "--format=%s %an"), "Initial commit Zeke Test");
      assert.strictEqual(git(folder, "status", "--porcelain"), "");
      assert.deepStrictEqual(fake.created(), []);
      assert.deepStrictEqual(
        (yield* studio.getSnapshot).codebases.map(({ codebaseId }) => codebaseId),
        [made.data.codebase.codebaseId],
      );

      const again = yield* create({ projectId, parentPath: parent });
      assert.include(messageOf(again), "already something named launch-site");
      const inside = yield* create({ projectId, parentPath: parent, name: "../x" });
      assert.include(messageOf(inside), "Use letters");
    }).pipe(Effect.provide(harness.layer));
  });

  it.live("puts it on GitHub, private, only when that was chosen", () => {
    const parent = realpathSync.native(makeTempDir("code-"));
    const fake = makeGh({ signedIn: true });
    const { harness } = makeApp(parent, fake.gh);
    return Effect.gen(function* () {
      yield* (yield* Studio).pickNewRepositoryPlace();
      const made = yield* create({ parentPath: parent, publishTo: "github_private" });
      assert.isTrue(made.ok && made.data.publishProblem === null, messageOf(made));
      assert.isTrue(made.ok && made.data.codebase.hasRemote);
      assert.deepStrictEqual(fake.created(), [
        "repo create launch-site --private --source=. --remote=origin --push",
      ]);
      assert.strictEqual(
        git(fake.remote, "rev-parse", "main"),
        git(path.join(parent, "launch-site"), "rev-parse", "HEAD"),
      );
    }).pipe(Effect.provide(harness.layer));
  });

  it.live("keeps and links it when GitHub refuses, and says why", () => {
    const parent = realpathSync.native(makeTempDir("code-"));
    const refusing = makeGh({ signedIn: true, refuses: true });
    const { harness } = makeApp(parent, refusing.gh);
    return Effect.gen(function* () {
      yield* (yield* Studio).pickNewRepositoryPlace();
      const made = yield* create({ parentPath: parent, publishTo: "github_private" });
      assert.isTrue(made.ok);
      const problem = made.ok ? made.data.publishProblem : null;
      assert.strictEqual(problem?.kind, "not_there");
      assert.include(problem?.detail ?? "", "Name already exists");
      assert.lengthOf((yield* (yield* Studio).getSnapshot).codebases, 1);
    }).pipe(Effect.provide(harness.layer));
  });

  it.live("says it is on GitHub without its files when only the push failed", () => {
    const parent = realpathSync.native(makeTempDir("code-"));
    const { harness } = makeApp(parent, makeGh({ signedIn: true, losesPush: true }).gh);
    return Effect.gen(function* () {
      yield* (yield* Studio).pickNewRepositoryPlace();
      const made = yield* create({ parentPath: parent, publishTo: "github_private" });
      const problem = made.ok ? made.data.publishProblem : null;
      assert.strictEqual(problem?.kind, "not_sent");
      assert.include(problem?.detail ?? "", "Could not read from remote");
    }).pipe(Effect.provide(harness.layer));
  });

  it.live("asks to unlink first where a repo is linked whose folder was deleted", () => {
    const parent = realpathSync.native(makeTempDir("code-"));
    const fake = makeGh({ signedIn: true });
    const { harness } = makeApp(parent, fake.gh);
    return Effect.gen(function* () {
      const studio = yield* Studio;
      yield* studio.pickNewRepositoryPlace();
      const first = yield* create({ parentPath: parent });
      assert.isTrue(first.ok, messageOf(first));
      const folder = path.join(parent, "launch-site");
      rmSync(folder, { recursive: true });
      const refused = yield* create({ parentPath: parent, publishTo: "github_private" });
      assert.include(messageOf(refused), "launch-site is linked at that place already");
      assert.isFalse(existsSync(folder));
      assert.lengthOf(fake.created(), 0);
      assert.lengthOf((yield* studio.getSnapshot).codebases, 1);
    }).pipe(Effect.provide(harness.layer));
  });

  it.live(
    "waits for a signature as long as other commits do, and says when it took too long",
    () => {
      const parent = realpathSync.native(makeTempDir("code-"));
      const signer = path.join(parent, "gpg");
      writeFileSync(signer, "#!/bin/sh\nexec sleep 30\n");
      chmodSync(signer, 0o755);
      for (const [index, [key, value]] of [
        ["commit.gpgSign", "true"],
        ["gpg.program", signer],
      ].entries()) {
        vi.stubEnv(`GIT_CONFIG_KEY_${index}`, key);
        vi.stubEnv(`GIT_CONFIG_VALUE_${index}`, value);
      }
      vi.stubEnv("GIT_CONFIG_COUNT", "2");
      const folder = path.join(parent, "site");
      return Effect.gen(function* () {
        const error = yield* makeLocalRepository(gitBinary!, folder, "site", 300).pipe(Effect.flip);
        assert.include(error.message, "Git took too long");
        assert.isFalse(existsSync(folder));
      });
    },
  );

  it.live("says what GitHub needs when gh is missing or signed out", () =>
    Effect.gen(function* () {
      for (const [gh, github] of [
        [null, "no_gh"],
        [makeGh({ signedIn: false }).gh, "not_authenticated"],
      ] as const) {
        const { harness } = makeApp(null, gh);
        yield* Effect.gen(function* () {
          const studio = yield* Studio;
          assert.deepStrictEqual(yield* studio.newRepositoryOptions(), {
            ok: true,
            data: { github },
          });
          assert.deepStrictEqual(yield* studio.pickNewRepositoryPlace(), { ok: true, data: null });
        }).pipe(Effect.provide(harness.layer));
      }
    }),
  );

  it.live("leaves nothing behind when it can't, and never works inside another repository", () => {
    const parent = realpathSync.native(makeTempDir("code-"));
    const { harness, place } = makeApp(parent);
    const repo = makeGitRepo("outer");
    return Effect.gen(function* () {
      const studio = yield* Studio;
      yield* studio.pickNewRepositoryPlace();
      for (const who of ["AUTHOR", "COMMITTER"]) {
        vi.stubEnv(`GIT_${who}_NAME`, "");
        vi.stubEnv(`GIT_${who}_EMAIL`, "");
      }
      const unnamed = yield* create({ parentPath: parent });
      assert.include(messageOf(unnamed), "Git doesn't know your name");
      assert.deepStrictEqual(readdirSync(parent), []);

      place.folder = repo;
      yield* studio.pickNewRepositoryPlace();
      assert.include(messageOf(yield* create({ parentPath: repo })), "inside another repo");
      place.folder = path.join(harness.studioRoot, "x");
      mkdirSync(place.folder, { recursive: true });
      assert.isFalse((yield* studio.pickNewRepositoryPlace()).ok);
      assert.lengthOf((yield* studio.getSnapshot).codebases, 0);
    }).pipe(Effect.provide(harness.layer));
  });
});

describe("a new repository's name", () => {
  it("is one a folder and GitHub both take", () => {
    for (const name of ["launch-site", "a", "Site_2.0", "x".repeat(100)]) {
      assert.isTrue(isNewStudioRepositoryName(name), name);
    }
    for (const name of [
      "",
      " a",
      "a b",
      "a/b",
      "..",
      ".git",
      "-x",
      "x.git",
      "a.",
      "é",
      "x".repeat(101),
    ]) {
      assert.isFalse(isNewStudioRepositoryName(name), name);
    }
  });
});
