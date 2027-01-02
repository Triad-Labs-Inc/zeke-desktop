import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import {
  existsSync,
  mkdirSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { makeOutside } from "./connectionWorld.ts";
import { connectionDirectory } from "../src/connectionDirectory.ts";
import { pastedLinks } from "../src/main/connections/suggestions/pastedLinks.ts";
import { projectPackages } from "../src/main/connections/suggestions/projectPackages.ts";
import {
  ConnectionSuggester,
  suggestConnections,
} from "../src/main/connections/suggestions/ConnectionSuggester.ts";
import { ConnectionStore } from "../src/main/connections/ConnectionStore.ts";
import { StudioConnections } from "../src/main/connections/connectionPorts.ts";
import { makeStudioConnectionPorts } from "../src/main/connections/studioConnectionPorts.ts";
import {
  StudioDirectories,
  StudioDirectoriesConfig,
  StudioFileShell,
} from "../src/main/studio/StudioDirectories.ts";
import { StudioStore, type StudioStoreService } from "../src/main/studio/store/StudioStore.ts";
import {
  createTempRootTracker,
  runStudioSqlForTests,
  scopeA,
  scopeB,
  startTestRun,
  withStudioStore,
} from "./studioStoreTestHelpers.ts";

const makeRoot = createTempRootTracker();
const never = new AbortController().signal;

const issue = (number: number) => `https://linear.app/fernhill/issue/PAY-${number}/double-charge`;
const issues = (...numbers: ReadonlyArray<number>) => numbers.map(issue).join(" and ");

const writeIn = (folder: string, file: string, text: string) => {
  mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
  writeFileSync(path.join(folder, file), text);
};

const needs = (...names: ReadonlyArray<string>) =>
  JSON.stringify({ dependencies: Object.fromEntries(names.map((name) => [name, "1.0.0"])) });

/** A project with one thread in it, and with a folder when `folder` is given. */
const makeProject = Effect.fn(function* (
  store: StudioStoreService,
  name: string,
  folder?: string,
  origin: "attached" | "cloned" = "attached",
) {
  const { projectId } = yield* store.createProject(scopeA, { name });
  if (folder !== undefined) {
    yield* store.attachCodebase(scopeA, {
      projectId,
      name: "checkout",
      rootPath: realpathSync(folder),
      origin,
      isGitRepo: false,
      defaultBranch: null,
      gitCommonDir: null,
    });
  }
  const { chatId } = yield* store.createChat(scopeA, { projectId });
  return { projectId, chatId };
});

/** Just under the longest manifest that is read. */
const size = 127 * 1024;
const filledTo = (length: number, part: string) => part.repeat(Math.floor(length / part.length));
const filled = (part: string) => filledTo(size, part);
const half = (part: string) => filledTo(size / 2, part);

/** Nothing here is one of Studio's own folders. */
const noGuard = {
  isInsideManagedOrDeniedRoot: () => false,
  enclosesManagedOrDeniedRoot: () => false,
};

const directoriesAt = (studioRoot: string) =>
  StudioDirectories.layer.pipe(
    Layer.provide([
      Layer.mock(StudioFileShell, {}),
      Layer.succeed(StudioDirectoriesConfig, {
        studioRoot,
        buildServerKey: "test:connection-suggestions",
      }),
    ]),
  );

const unused = () => Effect.die("unused");
const rejected = () => Promise.reject(new Error("unused"));

const openWorkspaces = (studio: StudioStoreService) =>
  Effect.gen(function* () {
    const { ports } = yield* makeStudioConnectionPorts({
      store: yield* ConnectionStore,
      studio,
      apps: {
        listTools: unused,
        callTool: unused,
        isTurnedAway: () => false,
        statusOf: () => "ready" as const,
      },
      local: {
        upstream: { listTools: rejected, callTool: rejected },
        statusOf: () => "ready" as const,
        acceptedAt: ({ acceptedTools }) => acceptedTools,
        catalogAt: ({ catalog }) => catalog,
        endIn: () => Effect.void,
      },
      projectsChanged: () => Effect.void,
      hasSetAside: () => Effect.succeed(false),
      activityEnded: () => Effect.void,
    });
    return ports;
  }).pipe(Effect.provide(Layer.mock(ConnectionStore, { endsWithApp: true })));

const suggestWith = (
  store: StudioStoreService,
  ports: StudioConnections["Service"]["ports"],
  scope: typeof scopeA,
) =>
  Effect.flatMap(ConnectionSuggester, (suggester) =>
    suggester.suggest(scope, connectionDirectory),
  ).pipe(
    Effect.provide(
      ConnectionSuggester.layer.pipe(
        Layer.provide([
          Layer.succeed(StudioStore, store),
          directoriesAt(makeRoot()),
          Layer.succeed(StudioConnections, { ports }),
        ]),
      ),
    ),
  );

describe("Suggesting apps for the project somebody works in", () => {
  it.live("puts links first, gives three at most, and says only a kind and a count", () => {
    const root = makeRoot();
    const folder = makeRoot();
    writeIn(folder, "package.json", needs("@sentry/node", "stripe", "@linear/sdk", "react"));
    writeIn(folder, "packages/web/package.json", needs("posthog-js"));
    return withStudioStore(root, (store) =>
      Effect.gen(function* () {
        const { chatId, projectId } = yield* makeProject(store, "Checkout", folder);
        yield* startTestRun(store, scopeA, chatId, "r1", `Look at ${issues(1, 2, 3, 4, 5, 6, 6)}.`);
        assert.deepStrictEqual(
          yield* suggestConnections(store, noGuard, scopeA, connectionDirectory),
          {
            projectId,
            apps: [
              { appId: "linear", reason: { kind: "pasted_links", count: 6 } },
              { appId: "sentry", reason: { kind: "package" } },
              { appId: "posthog", reason: { kind: "package" } },
            ],
          },
        );
        // Only what it is given is ever suggested: not one that is connected, or not offered.
        const others = connectionDirectory.filter(({ appId }) =>
          ["stripe", "notion"].includes(appId),
        );
        assert.deepStrictEqual(yield* suggestConnections(store, noGuard, scopeA, others), {
          projectId,
          apps: [{ appId: "stripe", reason: { kind: "package" } }],
        });
        assert.isNull(yield* suggestConnections(store, noGuard, scopeA, []));
        // Another workspace has projects and threads of its own.
        assert.isNull(yield* suggestConnections(store, noGuard, scopeB, connectionDirectory));
      }),
    );
  });

  it.live("counts what the person typed in this project this week, and nothing else", () => {
    const root = makeRoot();
    return withStudioStore(root, (store) =>
      Effect.gen(function* () {
        const linear = connectionDirectory.filter(({ appId }) => appId === "linear");
        const suggest = suggestConnections(store, noGuard, scopeA, linear);
        const earlier = new Date(Date.now() - 60_000).toISOString();
        const other = yield* makeProject(store, "Hiring");
        // Strictly older than Checkout so fast runs never tie on the same millisecond.
        yield* startTestRun(store, scopeA, other.chatId, "other", issues(1, 2, 3), {
          createdAt: earlier,
        });
        const { chatId, projectId } = yield* makeProject(store, "Checkout");

        // One link, and somebody else's words quoted under it.
        yield* startTestRun(store, scopeA, chatId, "own", `See ${issue(1)}\n> ${issues(2, 3)}`);
        assert.isNull(yield* suggest);

        // A turn that another thread's message began.
        const { chatId: told } = yield* store.createChat(scopeA, { projectId });
        yield* startTestRun(store, scopeA, told, "told", issues(4, 5), { origin: "delegation" });
        assert.isNull(yield* suggest);

        // Typed long ago, in a thread that is still at work.
        const { chatId: old } = yield* store.createChat(scopeA, { projectId });
        yield* startTestRun(store, scopeA, old, "old", issues(6, 7));
        const age = (at: string) =>
          runStudioSqlForTests(
            root,
            scopeA,
            "UPDATE messages SET created_at = ? WHERE chat_id = ?",
            at,
            old,
          );
        age(new Date(Date.now() - 8 * 86_400_000).toISOString());
        assert.isNull(yield* suggest);
        age(new Date(Date.now() - 6 * 86_400_000).toISOString());
        assert.deepStrictEqual(yield* suggest, {
          projectId,
          apps: [{ appId: "linear", reason: { kind: "pasted_links", count: 3 } }],
        });
        // Nobody can open it any more, so nothing is said of it.
        yield* store.archiveProject(scopeA, projectId);
        assert.strictEqual((yield* suggest)?.projectId, other.projectId);
      }),
    );
  });

  it.live("reads the newest two hundred messages at most", () =>
    withStudioStore(makeRoot(), (store) =>
      Effect.gen(function* () {
        const { chatId, projectId } = yield* makeProject(store, "Checkout");
        yield* startTestRun(store, scopeA, chatId, "first", issues(1, 2));
        yield* startTestRun(store, scopeA, chatId, "second", issue(3));
        const since = new Date(0).toISOString();
        const typed = (limit: number) => store.listTypedTexts(scopeA, chatId, { since, limit });
        assert.deepStrictEqual(yield* typed(1), [issue(3)]);
        assert.lengthOf(yield* typed(5), 2);
        const limits: Array<number> = [];
        const full = {
          ...store,
          listTypedTexts: (_scope: unknown, _chatId: string, { limit }: { limit: number }) => {
            limits.push(limit);
            return Effect.succeed(Array.from({ length: Math.min(limit, 150) }, () => "Hello"));
          },
        };
        yield* store.createChat(scopeA, { projectId });
        yield* store.createChat(scopeA, { projectId });
        yield* suggestConnections(full, noGuard, scopeA, connectionDirectory);
        assert.deepStrictEqual(limits, [200, 50]);
      }),
    ),
  );

  it.live("looks only in a workspace that Studio has open, and opens none", () => {
    const folder = makeRoot();
    writeIn(folder, "package.json", needs("stripe"));
    return withStudioStore(makeRoot(), (store) =>
      Effect.gen(function* () {
        const ports = yield* openWorkspaces(store);
        assert.isNull(yield* suggestWith(store, ports, scopeB));
        assert.isFalse(existsSync(store.scopeDbPath(scopeB)));

        const { projectId } = yield* makeProject(store, "Checkout", folder);
        yield* ports.workspaces.opened(scopeA);
        const found = yield* suggestWith(store, ports, scopeA);
        assert.strictEqual(found?.projectId, projectId);

        const afterClosing: Array<string> = [];
        const closesMidway: StudioStoreService = {
          ...store,
          listChats: (scope) =>
            store
              .listChats(scope)
              .pipe(
                Effect.tap(() =>
                  Effect.andThen(ports.workspaces.closing(scope), store.closeScope(scope)),
                ),
              ),
          listTypedTexts: (...input) =>
            Effect.suspend(() => {
              afterClosing.push("listTypedTexts");
              return store.listTypedTexts(...input);
            }),
          listCodebases: (...input) =>
            Effect.suspend(() => {
              afterClosing.push("listCodebases");
              return store.listCodebases(...input);
            }),
        };
        assert.isNull(yield* suggestWith(closesMidway, ports, scopeA));
        assert.deepStrictEqual(afterClosing, []);
      }).pipe(Effect.scoped),
    );
  });

  it.effect("suggests nothing when something in it breaks", () =>
    Effect.gen(function* () {
      const suggester = yield* ConnectionSuggester;
      assert.isNull(yield* suggester.suggest(scopeA, connectionDirectory));
    }).pipe(
      Effect.provide(
        ConnectionSuggester.layer.pipe(
          Layer.provide([
            Layer.mock(StudioStore, {
              scopeDbPath: () => "",
              listProjects: () => Effect.die("broken"),
            }),
            directoriesAt(makeRoot()),
            Layer.succeed(StudioConnections, { ports: makeOutside().ports }),
          ]),
        ),
      ),
    ),
  );

  it.live("reads no folder the person did not attach", () => {
    const folder = makeRoot();
    writeIn(folder, "package.json", needs("stripe"));
    return withStudioStore(makeRoot(), (store) =>
      Effect.gen(function* () {
        const { chatId } = yield* makeProject(store, "Checkout", folder, "cloned");
        yield* startTestRun(store, scopeA, chatId, "r1", "Hello");
        assert.isNull(yield* suggestConnections(store, noGuard, scopeA, connectionDirectory));
      }),
    );
  });

  it.live("reads no folder that is not where the person attached it", () => {
    const folder = path.join(makeRoot(), "checkout");
    const elsewhere = makeRoot();
    writeIn(folder, "package.json", needs("stripe"));
    writeIn(elsewhere, "package.json", needs("stripe"));
    return withStudioStore(makeRoot(), (store) =>
      Effect.gen(function* () {
        yield* makeProject(store, "Checkout", folder);
        const ports = yield* openWorkspaces(store);
        yield* ports.workspaces.opened(scopeA);
        const suggest = suggestWith(store, ports, scopeA);
        assert.lengthOf((yield* suggest)?.apps ?? [], 1);
        renameSync(folder, `${folder}-before`);
        symlinkSync(elsewhere, folder);
        assert.isNull(yield* suggest);
      }).pipe(Effect.scoped),
    );
  });
});

const count = (...messages: ReadonlyArray<string>) =>
  Object.fromEntries(pastedLinks(messages, connectionDirectory));

describe("Links the person pasted", () => {
  it("counts different links to an app's own pages", () => {
    assert.deepStrictEqual(
      count(
        `(${issue(1)}), [it](${issue(1)}) ${issue(2)}.`,
        "https://fernhill.sentry.io/issues/7/ https://www.notion.so/Refunds-1",
      ),
      { linear: 2, sentry: 1, notion: 1 },
    );
  });

  it("does not count pages about an app, look-alikes, or what is no link", () => {
    assert.deepStrictEqual(
      count(
        "https://docs.sentry.io/a https://linear.app.example.com/a https://notlinear.app/a",
        "https://supabase.com/docs/guides https://miro.com/apps linear.app/a http://linear.app/a",
        "https://%%% https://[ https://linear.app:notaport/",
        "https://linear.app/docs/mcp https://airtable.com/pricing https://www.docs.sentry.io/a",
      ),
      {},
    );
    assert.deepStrictEqual(count("https://supabase.com/dashboard/project/a"), { supabase: 1 });
  });

  it("takes no longer for messages that were made to be slow", () => {
    for (const text of [
      filled(`https://a${".".repeat(1_980)}a `),
      filled("https://linear.app/a "),
      filled("https://"),
      filled(" "),
      filled("\n>"),
    ]) {
      const began = performance.now();
      count(...Array.from({ length: 200 }, () => text));
      assert.isBelow(performance.now() - began, 1_000, text.slice(0, 30));
    }
  });

  it("reads only the beginning of a huge message", () => {
    assert.deepStrictEqual(count(`${"x ".repeat(200_000)}${issue(1)}`), {});
  });
});

describe("The packages a project needs", () => {
  it("finds them in each kind of manifest, and only as dependencies", async () => {
    const root = makeRoot();
    writeIn(
      root,
      "package.json",
      JSON.stringify({ name: "a", devDependencies: { wrangler: "4" } }),
    );
    writeIn(root, "apps/api/requirements.txt", "# exa-py\nStripe>=1.0\n-r more.txt\n");
    writeIn(
      root,
      "apps/jobs/pyproject.toml",
      '[project]\nkeywords = ["posthog"]\ndependencies = [\n  "sentry-sdk[flask]>=2",\n  "httpx",\n]\n\n[tool.poetry.dependencies]\npyairtable = "^3"\n\n[tool.other]\nexa-py = 1\n',
    );
    writeIn(root, "services/shop/Gemfile", 'gem "sentry-ruby", "~> 5"\n# gem "stripe-old"\n');
    writeIn(root, "services/shop/composer.json", '{"require":{"stripe/stripe-php":"^1"}}');
    writeIn(
      root,
      "services/pay/go.mod",
      "module github.com/posthog/posthog-go\n\nrequire (\n\tgithub.com/stripe/stripe-go/v82 v82.1.0\n\tgithub.com/getsentry/sentry-go v0.1.0 // indirect\n)\n",
    );
    assert.deepStrictEqual([...(await projectPackages(root, never))].toSorted(), [
      "github.com/stripe/stripe-go",
      "httpx",
      "pyairtable",
      "sentry-ruby",
      "sentry-sdk",
      "stripe",
      "stripe/stripe-php",
      "wrangler",
    ]);
  });

  it("passes over broken and huge files, links, and folders it has no business in", async () => {
    const root = makeRoot();
    const elsewhere = makeRoot();
    writeIn(elsewhere, "package.json", needs("stripe"));
    writeIn(root, "package.json", "{ not json");
    writeIn(root, "composer.json", '{"require":["stripe/stripe-php"]}');
    writeIn(root, "requirements.txt", `${"#\n".repeat(400_000)}stripe\n`);
    writeIn(root, ".env", "stripe=1\n");
    writeIn(root, "apps/.hidden/package.json", needs("stripe"));
    writeIn(root, "apps/node_modules/package.json", needs("stripe"));
    writeIn(root, "deep/apps/a/package.json", needs("stripe"));
    symlinkSync(elsewhere, path.join(root, "apps/linked"));
    symlinkSync(elsewhere, path.join(root, "packages"));
    mkdirSync(path.join(root, "services/a/package.json"), { recursive: true });
    assert.deepStrictEqual([...(await projectPackages(root, never))], []);
    assert.deepStrictEqual([...(await projectPackages(path.join(root, "gone"), never))], []);
  });

  it("takes no longer for a manifest that was made to be slow", async () => {
    const hostile: ReadonlyArray<readonly [string, string]> = [
      ["go.mod", filled("a.")],
      ["go.mod", `${filled("a.")} v1`],
      ["go.mod", filled("a.b/c v1 ")],
      ["go.mod", filled("a.b/v1")],
      ["go.mod", filled(" ")],
      ["pyproject.toml", filled("dependencies = [\n")],
      ["pyproject.toml", `dependencies = ${filled("[")}`],
      ["pyproject.toml", `[project]\ndependencies = [${filled('"a", ')}]`],
      ["pyproject.toml", filled("[a]\n")],
      ["pyproject.toml", filled("[[a]]\n")],
      ["pyproject.toml", `${filled("a.")}a = 1`],
      ["pyproject.toml", `[${filled("a.")}a]`],
      [
        "pyproject.toml",
        `[${half("a.")}a]\n${Array.from({ length: 6_000 }, (_, index) => `a${index} = 1`).join("\n")}`,
      ],
      ["pyproject.toml", `a = [${filled("1, ")}]`],
      ["pyproject.toml", `a = ${filled("[")}`],
      ["pyproject.toml", `a = ${filled("{a=")}`],
      ["pyproject.toml", `a = """${filled("x\n")}`],
      ["pyproject.toml", filled("#")],
      ["pyproject.toml", filled(" ")],
      ["pyproject.toml", filled("\n")],
      ["pyproject.toml", `a = "${filled("\\")}`],
      ["pyproject.toml", `a = ${filled("1_")}`],
      ["requirements.txt", filled(" ")],
      ["requirements.txt", filled("a\n")],
      ["Gemfile", filled("gem ")],
      ["Gemfile", `gem "${filled("a.")}`],
      ["package.json", `{"dependencies":${filled("[")}`],
      ["package.json", needs(...Array.from({ length: 5_000 }, (_, index) => `package-${index}`))],
      ["composer.json", filled('{"require":')],
    ];
    for (const [file, text] of hostile) {
      const root = makeRoot();
      writeIn(root, file, text);
      const began = performance.now();
      await projectPackages(root, never);
      assert.isBelow(performance.now() - began, 1_000, `${file}: ${text.slice(0, 30)}`);
    }
  });

  it("reads files with the line ends of Windows", async () => {
    const root = makeRoot();
    writeIn(
      root,
      "pyproject.toml",
      '[tool.poetry]\r\nname = "a"\r\n\r\n[tool.poetry.dependencies]\r\nstripe = "^3"\r\n',
    );
    assert.deepStrictEqual([...(await projectPackages(root, never))], ["stripe"]);
  });

  it("spends nothing on a folder that is a link, and stops when told", async () => {
    const root = makeRoot();
    const elsewhere = makeRoot();
    for (let index = 0; index < 50; index += 1) {
      mkdirSync(path.join(elsewhere, `a${index}`));
    }
    symlinkSync(elsewhere, path.join(root, "packages"));
    writeIn(root, "services/pay/package.json", needs("stripe"));
    assert.deepStrictEqual([...(await projectPackages(root, never))], ["stripe"]);
    writeIn(root, "package.json", needs("react"));
    assert.strictEqual((await projectPackages(root, AbortSignal.abort())).size, 0);
  });

  it("stops after forty packages of a monorepo", async () => {
    const root = makeRoot();
    for (let index = 0; index < 60; index += 1) {
      writeIn(root, `apps/a${index}/package.json`, needs(`p${index}`));
    }
    assert.strictEqual((await projectPackages(root, never)).size, 40);
  });
});
