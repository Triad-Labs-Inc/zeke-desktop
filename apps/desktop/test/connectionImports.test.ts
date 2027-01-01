import { assert, describe, it } from "@effect/vitest";

import { readLocalServer } from "@zeke/shared/localServerRules";
import { Effect, Layer, Logger, Predicate } from "effect";
import { spawn } from "node:child_process";
import { createHook } from "node:async_hooks";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { afterEach } from "vitest";
import {
  type ConnectionImportCandidate,
  connectionImportLimits,
  type ConnectionImportReview,
  type OwnCopiesPlace,
} from "../src/connectionImportsIpc.ts";
import { ConnectionStore } from "../src/main/connections/ConnectionStore.ts";
import { nodeConnectionFiles } from "../src/main/connections/connectionVault.ts";
import { ConnectionImports } from "../src/main/connections/imports/ConnectionImports.ts";
import { safeLabel } from "../src/main/connections/imports/importSecrets.ts";
import type { ImportKnowledge } from "../src/main/connections/imports/importCandidates.ts";
import { describeServer, isSameServer } from "../src/main/connections/imports/importedServer.ts";
import { maxSetupFileBytes, parseJsonc } from "../src/main/connections/imports/setupFile.ts";
import { makeStudioConnectionPorts } from "../src/main/connections/studioConnectionPorts.ts";
import {
  StudioDirectories,
  StudioDirectoriesConfig,
  StudioFileShell,
} from "../src/main/studio/StudioDirectories.ts";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { makeTestCipher } from "./accountsFakes.ts";
import { scopeA, scopeB } from "./studioStoreTestHelpers.ts";

const tempFolders: Array<string> = [];
afterEach(() => {
  for (const folder of tempFolders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** Every secret in the fixtures has this in it, whatever its shape. */
const mark = "Zq7";
const secret = (kind: string) => `${mark}${kind}9xK2mP4vR8tL`;

const writeIn = (base: string, name: string, contents: unknown) => {
  const file = path.join(base, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof contents === "string" ? contents : JSON.stringify(contents));
  return file;
};

const makeWorld = () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "zk-")));
  tempFolders.push(root);
  const home = path.join(root, "home");
  const checkout = path.join(root, "checkout");
  mkdirSync(home);
  mkdirSync(checkout);
  return {
    root,
    home,
    checkout,
    environment: {} as Record<string, string>,
    /** Happens right before an import for some projects only is saved. */
    meanwhile: Effect.void as Effect.Effect<unknown>,
    atHome: (name: string, contents: unknown) => writeIn(home, name, contents),
    inCheckout: (name: string, contents: unknown) => writeIn(checkout, name, contents),
  };
};
type World = ReturnType<typeof makeWorld>;

const toolAt = (name: string) => ({ type: "http", url: `https://${name}.example.com/mcp` });

const knowledge: ImportKnowledge = {
  listedApps: [
    {
      appId: "tracker",
      url: "https://mcp.example.com/mcp",
      readOnlyUrl: "https://mcp.example.com/mcp?read_only=true",
    },
    { appId: "twin", url: "https://twin.example.com/mcp" },
    { appId: "twin-with-slash", url: "https://twin.example.com/mcp/" },
  ],
};

const unused = () => Effect.die(new Error("Nothing here is used"));

/** Over the real stores, with both workspaces open. */
const importsLayer = (world: World) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const side = yield* makeStudioConnectionPorts({
        store: yield* ConnectionStore,
        studio: yield* StudioStore,
        apps: {
          listTools: unused,
          callTool: unused,
          isTurnedAway: () => false,
          statusOf: () => "ready" as const,
        },
        local: {
          upstream: {
            listTools: () => Promise.reject(new Error("unused")),
            callTool: () => Promise.reject(new Error("unused")),
          },
          statusOf: () => "ready" as const,
          acceptedAt: ({ acceptedTools }) => acceptedTools,
          catalogAt: ({ catalog }) => catalog,
          endIn: unused,
        },
        projectsChanged: unused,
        hasSetAside: () => Effect.succeed(false),
        activityEnded: () => Effect.void,
      });
      yield* side.ports.workspaces.opened(scopeA);
      yield* side.ports.workspaces.opened(scopeB);
      return ConnectionImports.layer(
        { home: world.home, environment: world.environment },
        knowledge,
        {
          ...side,
          createInProjects: (...input) =>
            Effect.suspend(() => Effect.andThen(world.meanwhile, side.createInProjects(...input))),
          isTheirs: () => Effect.succeed(true),
        },
      );
    }),
  );

/** Runs `use` with a project whose folder is the world's checkout. */
const withImports = <A, E>(
  world: World,
  use: (services: {
    readonly imports: ConnectionImports["Service"];
    readonly store: ConnectionStore["Service"];
    readonly studio: StudioStore["Service"];
    readonly projectId: string;
    readonly codebaseId: string;
  }) => Effect.Effect<A, E, StudioDirectories>,
) =>
  Effect.gen(function* () {
    const studio = yield* StudioStore;
    const { projectId } = yield* studio.createProject(scopeA, { name: "Checkout" });
    const { codebaseId } = yield* studio.attachCodebase(scopeA, {
      projectId,
      name: "checkout",
      rootPath: world.checkout,
      isGitRepo: true,
      defaultBranch: null,
      gitCommonDir: null,
    });
    return yield* use({
      imports: yield* ConnectionImports,
      store: yield* ConnectionStore,
      studio,
      projectId,
      codebaseId,
    });
  }).pipe(
    Effect.provide(
      importsLayer(world).pipe(
        Layer.provideMerge([
          ConnectionStore.layer.pipe(
            Layer.provide([
              makeTestCipher().layer,
              nodeConnectionFiles(path.join(world.root, "connections")),
            ]),
          ),
          StudioStore.layer({ storageRoot: path.join(world.root, "store"), synchronous: "OFF" }),
          StudioDirectories.layer.pipe(
            Layer.provide([
              Layer.mock(StudioFileShell, {}),
              Layer.succeed(StudioDirectoriesConfig, {
                studioRoot: path.join(world.root, "studio"),
                buildServerKey: "test:connection-imports",
              }),
            ]),
          ),
        ]),
      ),
    ),
  );

const named = (review: ConnectionImportReview, name: string): ConnectionImportCandidate => {
  const found = review.candidates.find((one) => one.name === name);
  assert(found !== undefined, name);
  return found;
};

/** One server or more for each agent and level, with a secret in every place there is. */
const writeEverySetup = (world: World) => {
  world.atHome(".claude.json", {
    oauthAccount: { emailAddress: secret("account") },
    mcpServers: {
      Tracker: {
        type: "http",
        url: "https://mcp.example.com/mcp",
        headers: { Authorization: `Bearer ${secret("header")}`, "X-Region": "eu" },
        headersHelper: `/opt/make-header --key ${secret("helper")}`,
      },
      "Postgres reader": {
        command: "npx",
        args: ["-y", "pg-reader@3.1.0"],
        env: { DATABASE_URL: "${DATABASE_URL}", PG_PASSWORD: secret("env") },
      },
      "Old feed": { type: "sse", url: `https://ada:${secret("userinfo")}@feed.example.com/sse` },
    },
    projects: {
      [world.checkout]: {
        mcpServers: {
          "Support inbox": {
            command: "npx",
            args: [
              "inbox@1.0.0",
              `--api-key=${secret("flag")}`,
              "--token",
              secret("next"),
              "--header",
              `X-Auth: ${secret("arghead")}`,
              secret("bare"),
              `postgres://ada:${secret("dsn")}@db.example.com/inbox`,
              `DB_PASS=${secret("assigned")}`,
              "--verbose",
            ],
          },
        },
      },
      "/somewhere/else": {
        mcpServers: { Elsewhere: { type: "http", url: "https://else.example.com/mcp" } },
      },
    },
  });
  world.inCheckout(".mcp.json", {
    mcpServers: {
      "Browser tests": { command: "node", args: ["./e2e/server.mjs"] },
      Templated: { type: "http", url: "${API_BASE:-https://api.example.com}/mcp" },
    },
  });
  world.atHome(
    ".codex/config.toml",
    `
model = "gpt-5"
# The person's own servers
[mcp_servers.search]
command = "uvx"
args = ["docs-search==0.9.2"]
env_vars = ["SEARCH_KEY", { name = "REGION", source = "local" }]
[mcp_servers.hooks]
url = "https://hooks.example.com/s/${secret("path")}/mcp?api_key=${secret("query")}&profile=work"
bearer_token_env_var = "HOOKS_TOKEN"
http_headers = { "X-Key" = "${secret("codexhead")}" }
[mcp_servers.hooks.oauth]
client_secret = "${secret("oauth")}"
`,
  );
  world.inCheckout(
    ".codex/config.toml",
    `[mcp_servers.away]\ncommand = "indexer"\nenvironment_id = "build-box"\n`,
  );
  world.atHome(".gemini/config/mcp_config.json", {
    mcpServers: {
      weather: { command: "npx", args: ["weather-mcp@latest"], env: { KEY: secret("agyenv") } },
      issues: { serverUrl: "https://mcp.example.com:443/mcp" },
    },
  });
  world.inCheckout(".agents/mcp_config.json", {
    mcpServers: { legacy: { httpUrl: "https://legacy.example.com/mcp" } },
  });
  world.atHome(
    ".config/opencode/opencode.jsonc",
    `{
      // The older shape, still read
      "mcp": {
        "docs": { "type": "local", "command": ["uvx", "docs-search==0.9.2"], "enabled": false, },
        /* 2.x */
        "servers": {
          "notes": {
            "type": "local", "command": ["notes", "--dir", "/srv/notes"], "cwd": "/srv",
            "environment": { "NOTES_KEY": "{env:NOTES_KEY}", "OTHER": "{env:NOTES_KEY}" },
          },
        },
      },
    }`,
  );
  world.inCheckout(".opencode/opencode.json", {
    mcp: {
      servers: {
        lookalike: { type: "remote", url: "https://mcp.example.com.fernhill.example/mcp" },
      },
    },
  });
  world.atHome(".pi/agent/mcp.json", {
    mcpServers: {
      vault: { command: "bash", args: ["-lc", `TOKEN=${secret("shell")} vault | tee /tmp/log`] },
      tidy: { command: "~/bin/tidy", args: ["--dir", "~/notes"] },
    },
  });
  world.inCheckout(".pi/mcp.json", {
    mcpServers: { plain: { url: "http://intranet.example.com/mcp" }, tidy: { enabled: false } },
  });
};

const pinnedTool = (name: string) => ({ command: "npx", args: [`${name}@1.0.0`] });
const enabled = (isOn: boolean) => ({ enabled: isOn });
const appAt = (host: string) => ({ type: "remote", url: `https://${host}.example.com/mcp` });
const trackerAs = (...names: ReadonlyArray<string>) => ({
  mcpServers: Object.fromEntries(
    names.map((name) => [name, { type: "http", url: "https://mcp.example.com/mcp" }]),
  ),
});

const inOpenCode = (name: string, more = {}) => ({
  type: "local",
  command: ["npx", `${name}@1.0.0`],
  ...more,
});
const codexTable = (name: string, ...lines: ReadonlyArray<string>) =>
  [`[mcp_servers.${name}]`, ...lines, ""].join("\n");
const codexArgs = (name: string) => `args = ["${name}@1.0.0"]`;

const snapshot = (folder: string): ReadonlyArray<string> =>
  readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const file = path.join(entry.parentPath, entry.name);
      return `${file} ${statSync(file).mtimeMs} ${readFileSync(file, "utf8")}`;
    })
    .toSorted();

/** Notes every process, connection and name lookup that Node starts while it is on. */
const watchOutside = () => {
  const seen: Array<string> = [];
  const hook = createHook({
    init: (_id, type) => {
      if (/^(?:PROCESSWRAP|TCP|TLS|PIPE|UDP|GETADDRINFO|QUERY|HTTP)/u.test(type)) seen.push(type);
    },
  }).enable();
  return { seen, stop: () => hook.disable() };
};

describe("ConnectionImports", () => {
  it.effect(
    "reads every agent's setup for review, and shows, logs and changes nothing secret",
    () => {
      const world = makeWorld();
      writeEverySetup(world);
      const logged: Array<unknown> = [];
      return withImports(world, ({ imports, projectId }) =>
        Effect.gen(function* () {
          const before = [...snapshot(world.home), ...snapshot(world.checkout)];
          const outside = watchOutside();
          const review = yield* imports.review(scopeA, [projectId]);
          assert.deepStrictEqual(outside.seen, []);
          spawn("zeke-no-such-program").on("error", () => {});
          outside.stop();
          assert.include(outside.seen, "PROCESSWRAP", "the watch works");
          assert.deepStrictEqual([...snapshot(world.home), ...snapshot(world.checkout)], before);

          assert.deepStrictEqual(review.problems, []);
          const said = JSON.stringify(review) + inspect(review, { depth: 20 }) + inspect(logged);
          assert.notInclude(said, mark);
          assert.notInclude(said, "Elsewhere");

          const tracker = named(review, "Tracker");
          assert.deepInclude(tracker, { appId: "tracker", isReadOnly: false });
          assert.isTrue(tracker.canImport);
          assert.deepStrictEqual(tracker.needs, ["sign_in"]);
          assert.deepStrictEqual(
            tracker.leftOut.map(({ kind, name }) => [kind, name]),
            [
              ["header", "Authorization"],
              ["header", null],
              ["sign_in_setting", "headersHelper"],
              // Of Antigravity's, whose address isn't written the usual way.
              ["address_part", null],
            ],
          );
          // Antigravity has it under another name and spelling.
          assert.deepStrictEqual(
            tracker.sources.map(({ provider, name }) => [provider, name]),
            [
              ["claude-code", "Tracker"],
              ["antigravity", "issues"],
            ],
          );

          const reader = named(review, "Postgres reader");
          assert.isTrue(reader.canImport);
          assert.deepStrictEqual(reader.needs, ["trust", "environment"]);
          assert.deepStrictEqual(reader.leftOut, [
            { kind: "environment_value", name: "PG_PASSWORD" },
          ]);
          assert.deepStrictEqual(reader.server, {
            _tag: "local",
            command: "npx",
            args: [
              { text: "-y", isLeftOut: false },
              { text: "pg-reader@3.1.0", isLeftOut: false },
            ],
            folder: "~",
            environmentNames: ["DATABASE_URL", "PG_PASSWORD"],
          });

          const feed = named(review, "Old feed");
          assert.deepStrictEqual(feed.blockedBy, ["unsupported_transport"]);
          assert.deepStrictEqual(feed.leftOut, [{ kind: "address_sign_in", name: null }]);

          const inbox = named(review, "Support inbox");
          assert.isFalse(inbox.canImport);
          assert.deepStrictEqual(inbox.needs, ["trust", "values"]);
          assert.deepStrictEqual(
            Predicate.isTagged(inbox.server, "local")
              ? inbox.server.args.map(({ text }) => text)
              : [],
            [
              "inbox@1.0.0",
              "--api-key=",
              "--token",
              "",
              "--header",
              "",
              "",
              "",
              "DB_PASS=",
              "--verbose",
            ],
          );
          assert.deepStrictEqual(
            inbox.leftOut.map(({ name }) => name),
            ["--api-key", "--token", "--header", null, null, "DB_PASS"],
          );

          const tests = named(review, "Browser tests");
          assert.isTrue(tests.canImport);
          assert.deepInclude(tests.server, { folder: world.checkout });
          assert.deepStrictEqual(named(review, "Templated").leftOut, [
            { kind: "reference", name: "API_BASE" },
          ]);

          const search = named(review, "search");
          assert.deepStrictEqual(
            search.sources.map(({ provider, isOff }) => [provider, isOff]),
            [["codex", false]],
          );
          assert.deepInclude(search.server, { environmentNames: ["SEARCH_KEY", "REGION"] });

          const hooks = named(review, "hooks");
          assert.deepInclude(hooks.server, {
            url: "https://hooks.example.com/s/…/mcp",
          });
          assert.deepStrictEqual(hooks.leftOut, [
            { kind: "address_part", name: null },
            { kind: "header", name: null },
            { kind: "sign_in_setting", name: "oauth" },
            { kind: "sign_in_setting", name: "bearer_token_env_var" },
          ]);
          assert.isFalse(hooks.canImport);

          assert.deepStrictEqual(named(review, "away").blockedBy, ["runs_elsewhere"]);
          assert.deepStrictEqual(named(review, "weather").blockedBy, ["unpinned_package"]);
          assert.deepStrictEqual(named(review, "legacy").blockedBy, ["unsupported_transport"]);
          assert.deepStrictEqual(named(review, "notes").leftOut, [
            { kind: "environment_value", name: "OTHER" },
            { kind: "folder", name: null },
            { kind: "argument", name: "--dir" },
          ]);
          assert.isNull(named(review, "lookalike").appId);
          assert.deepStrictEqual(named(review, "vault").blockedBy, ["shell_command"]);
          assert.deepInclude(named(review, "tidy").server, {
            command: path.join(world.home, "bin/tidy"),
          });
          // Pi has it everywhere, and it is off in the only project.
          assert.deepInclude(named(review, "tidy"), {
            projectIds: [],
            blockedBy: ["off_in_projects"],
            canImport: false,
          });
          assert.deepStrictEqual(named(review, "plain").blockedBy, ["insecure_address"]);

          // Another workspace has no such project, so nothing in the folder is read for it.
          const elsewhere = yield* imports.review(scopeB, [projectId]);
          assert.isTrue(
            elsewhere.candidates.every(({ sources }) =>
              sources.every(({ level }) => level === "user"),
            ),
          );
        }),
      ).pipe(Effect.provide(Logger.layer([Logger.make((entry) => logged.push(entry))])));
    },
  );

  it.effect("says plainly which files it can't read, and reads the others", () => {
    const world = makeWorld();
    world.atHome(".claude.json", `{ "mcpServers": { "x": "${secret("broken")}" `);
    world.atHome(".codex/config.toml", `token = ${secret("toml")}`);
    world.atHome(".gemini/config/mcp_config.json", " ".repeat(maxSetupFileBytes + 1));
    mkdirSync(path.join(world.home, ".pi/agent/mcp.json"), { recursive: true });
    const outside = world.atHome("private.json", {
      mcpServers: { Private: { type: "http", url: "https://private.example.com/mcp" } },
    });
    symlinkSync(outside, path.join(world.checkout, ".mcp.json"));
    const linked = path.join(world.root, "linked");
    mkdirSync(linked);
    writeFileSync(path.join(linked, "mcp.json"), readFileSync(outside));
    symlinkSync(linked, path.join(world.checkout, ".pi"));
    const many = Object.fromEntries(
      Array.from({ length: 201 }, (_, index) => [
        `s${index}`,
        { type: "remote", url: `https://s${index}.example.com/mcp` },
      ]),
    );
    world.atHome(".config/opencode/opencode.json", { mcp: many });
    return withImports(world, ({ imports, projectId }) =>
      Effect.gen(function* () {
        const review = yield* imports.review(scopeA, [projectId]);
        assert.deepStrictEqual(
          review.problems.map(({ provider, problem }) => [provider, problem]),
          [
            ["claude-code", "broken"],
            ["claude-code", "outside_project"],
            ["codex", "broken"],
            ["antigravity", "too_large"],
            ["opencode", "too_many_servers"],
            ["pi", "unreadable"],
            ["pi", "outside_project"],
          ],
        );
        assert.lengthOf(review.candidates, 200);
        assert.notInclude(JSON.stringify(review), mark);

        world.atHome(".codex/config.toml", codexTable("everywhere", `command = "node"`));
        assert.isNull(named(yield* imports.review(scopeA, [projectId]), "everywhere").projectIds);
        rmSync(world.checkout, { recursive: true });
        const moved = yield* imports.review(scopeA, [projectId]);
        // It may be off in there, and the folder can come back.
        assert.deepStrictEqual(named(moved, "everywhere").projectIds, []);
        assert.deepInclude(moved.problems, {
          provider: null,
          file: world.checkout,
          problem: "folder_moved",
        });
        assert.isUndefined(imports.shownFile(scopeA, world.checkout));
      }),
    );
  });

  it.effect("adds only what was picked, as it was looked at, and gives it nothing more", () => {
    const world = makeWorld();
    writeEverySetup(world);
    return withImports(world, ({ imports, store, studio, projectId }) =>
      Effect.gen(function* () {
        const projectIds = [projectId];
        const review = yield* imports.review(scopeA, projectIds);
        const idOf = (name: string) => named(review, name).candidateId;
        const before = [...snapshot(world.home), ...snapshot(world.checkout)];
        const picks = ["Tracker", "Browser tests", "weather", "Support inbox"].map(idOf);
        const results = yield* imports.import(scopeA, [...picks, picks[0]!, "made-up"]);
        assert.deepStrictEqual(
          results.map((one) => (Predicate.isTagged(one, "added") ? one.needs : one.reason)),
          [["sign_in"], ["trust"], "blocked", "incomplete", "changed"],
        );
        assert.deepStrictEqual([...snapshot(world.home), ...snapshot(world.checkout)], before);

        const [tracker, tests, ...others] = yield* store.list(scopeA.accountId);
        assert.lengthOf(others, 0);
        assert.deepInclude(tracker, {
          appId: "tracker",
          server: { _tag: "remote", url: "https://mcp.example.com/mcp" },
          workspaceIds: [scopeA.workspaceId],
          isSignedIn: false,
          trust: null,
        });
        assert.deepInclude(tests, { workspaceIds: [scopeA.workspaceId], trust: null });
        assert.isNull(yield* studio.getConnectionProjects(scopeA, tracker!.connectionId));
        // Set up for one project, so it isn't opened to the others.
        assert.deepStrictEqual(
          yield* studio.getConnectionProjects(scopeA, tests!.connectionId),
          projectIds,
        );

        const again = yield* imports.review(scopeA, projectIds);
        assert.deepInclude(named(again, "Tracker"), {
          canImport: false,
          existing: { connectionId: tracker!.connectionId, isInWorkspace: true },
        });
        assert.deepStrictEqual(yield* imports.import(scopeA, [picks[0]!]), [
          { _tag: "refused", candidateId: picks[0]!, reason: "already_connected" },
        ]);
      }),
    );
  });

  it.effect("refuses a pick whose source changed since the review, even in a secret part", () => {
    const world = makeWorld();
    const write = (password: string) =>
      world.atHome(".claude.json", {
        mcpServers: { Reader: { command: "reader", env: { PASSWORD: password } } },
      });
    write(secret("one"));
    return withImports(world, ({ imports, store }) =>
      Effect.gen(function* () {
        const review = yield* imports.review(scopeA, []);
        const pick = [named(review, "Reader").candidateId];
        write(secret("two"));
        const refused = yield* imports.import(scopeA, pick);
        assert.deepInclude(refused[0], { _tag: "refused", reason: "changed" });
        assert.lengthOf(yield* store.list(scopeA.accountId), 0);
        write(secret("one"));
        assert.deepInclude((yield* imports.import(scopeA, pick))[0], { _tag: "added" });
      }),
    );
  });

  it.effect("tells which of a thread's apps its agent also has by itself", () => {
    const world = makeWorld();
    writeEverySetup(world);
    // The same address with a key in it, under another name, and one that has only the name.
    world.inCheckout(
      ".codex/config.toml",
      [
        `[mcp_servers.renamed]\nurl = "https://MCP.example.com/mcp/?api_key=${secret("dup")}"`,
        `[mcp_servers.Tracker]\nurl = "https://other.example.com/mcp"`,
      ].join("\n"),
    );
    return withImports(world, ({ imports, store, studio, projectId, codebaseId }) =>
      Effect.gen(function* () {
        const website = yield* studio.createProject(scopeA, { name: "Website" });
        const review = yield* imports.review(scopeA, [projectId, website.projectId]);
        yield* imports.import(
          scopeA,
          ["Tracker", "tidy"].map((name) => named(review, name).candidateId),
        );
        const namesAt = (place: OwnCopiesPlace) =>
          imports
            .nativeDuplicates(scopeA, place)
            .pipe(Effect.map((found) => found.map(({ source }) => source.name)));
        const namesFor = (provider: "claude-code" | "codex" | "pi", folder: string | null) =>
          namesAt({ kind: "new_thread", provider, projectId, codebaseId: folder });
        assert.deepStrictEqual(yield* namesFor("claude-code", codebaseId), ["Tracker"]);
        assert.deepStrictEqual(yield* namesFor("codex", codebaseId), ["renamed"]);
        assert.deepStrictEqual(yield* namesFor("codex", null), []);
        // Pi has it, but the project turns it off.
        assert.deepStrictEqual(yield* namesFor("pi", null), ["tidy"]);
        assert.deepStrictEqual(yield* namesFor("pi", codebaseId), []);

        // Its own page looks at every agent and folder, and "tidy" is still there outside.
        const pageOf = (appId: string | null) =>
          Effect.flatMap(store.list(scopeA.accountId), (all) =>
            namesAt({
              kind: "connection",
              connectionId: all.find((one) => one.appId === appId)?.connectionId ?? "",
            }),
          );
        assert.deepStrictEqual(yield* pageOf("tracker"), ["Tracker", "issues", "renamed"]);
        assert.deepStrictEqual(yield* pageOf(null), ["tidy"]);
      }),
    );
  });

  it.effect(
    "brings nothing into Personal that is off, or only there, in a folder of Personal",
    () => {
      const world = makeWorld();
      const personal = path.join(world.root, "personal");
      world.atHome(".claude.json", {
        mcpServers: {
          Everywhere: toolAt("everywhere"),
          Off: toolAt("off"),
          Replaced: toolAt("replaced"),
          Later: toolAt("later"),
        },
        projects: { [personal]: { disabledMcpServers: ["Off"] } },
      });
      // Another agent has it on, which says nothing of Personal.
      world.atHome(".codex/config.toml", `[mcp_servers.Other]\nurl = "${toolAt("off").url}"`);
      writeIn(personal, ".mcp.json", {
        mcpServers: { Replaced: toolAt("another"), Alone: toolAt("alone"), Both: toolAt("both") },
      });
      world.inCheckout(".mcp.json", { mcpServers: { Both: toolAt("both") } });
      return withImports(world, ({ imports, store, studio, projectId }) =>
        Effect.gen(function* () {
          yield* studio.attachCodebase(scopeA, {
            projectId: null,
            name: "personal",
            rootPath: personal,
            isGitRepo: false,
            defaultBranch: null,
            gitCommonDir: null,
          });
          const review = yield* imports.review(scopeA, [projectId]);
          assert.deepStrictEqual(
            Object.fromEntries(review.candidates.map(({ name, projectIds }) => [name, projectIds])),
            {
              Everywhere: null,
              Off: [projectId],
              Replaced: [projectId],
              Later: null,
              Both: [projectId],
            },
          );
          // Turned off there between the look and the yes.
          writeIn(personal, ".mcp.json", { mcpServers: { Later: toolAt("another") } });
          const pick = named(review, "Later").candidateId;
          assert.deepInclude((yield* imports.import(scopeA, [pick]))[0], { reason: "changed" });
          assert.deepStrictEqual(yield* store.list(scopeA.accountId), []);

          // Without a project there is nowhere left for it.
          const alone = yield* imports.review(scopeA, []);
          assert.deepInclude(named(alone, "Off"), {
            projectIds: [],
            blockedBy: ["off_in_projects"],
            canImport: false,
          });
        }),
      );
    },
  );

  it.effect("adds nothing for a project that is archived just before it is saved", () => {
    const world = makeWorld();
    world.inCheckout(".mcp.json", {
      mcpServers: { Tracker: { type: "http", url: "https://mcp.example.com/mcp" } },
    });
    return withImports(world, ({ imports, store, studio, projectId }) =>
      Effect.gen(function* () {
        const review = yield* imports.review(scopeA, [projectId]);
        const { candidateId } = named(review, "Tracker");
        world.meanwhile = studio.archiveProject(scopeA, projectId).pipe(Effect.orDie);
        assert.deepStrictEqual(yield* imports.import(scopeA, [candidateId]), [
          { _tag: "refused", candidateId, reason: "changed" },
        ]);
        assert.deepStrictEqual(yield* store.list(scopeA.accountId), []);
      }),
    );
  });

  it.effect("gives the whole path only of a settings file it has shown", () => {
    const world = makeWorld();
    const file = world.atHome(".claude.json", {
      mcpServers: { Tracker: { type: "http", url: "https://mcp.example.com/mcp" } },
    });
    return withImports(world, ({ imports }) =>
      Effect.gen(function* () {
        assert.isUndefined(imports.shownFile(scopeA, "~/.claude.json"));
        const review = yield* imports.review(scopeA, []);
        assert.strictEqual(named(review, "Tracker").sources[0]?.file, "~/.claude.json");
        assert.strictEqual(imports.shownFile(scopeA, "~/.claude.json"), file);
        assert.isUndefined(imports.shownFile(scopeB, "~/.claude.json"));
        assert.isUndefined(imports.shownFile(scopeA, "~/.ssh/id_ed25519"));
      }),
    );
  });

  it.effect("knows a listed app at its address for reading, and leaves it there", () => {
    const world = makeWorld();
    const url = "https://mcp.example.com/mcp?read_only=true";
    world.atHome(".claude.json", {
      mcpServers: {
        Keyed: { type: "http", url: `${url}&api_key=hunter2` },
        Reader: { type: "http", url },
        Other: { type: "http", url: "https://mcp.example.com/mcp?read_only=false" },
      },
    });
    return withImports(world, ({ imports, store }) =>
      Effect.gen(function* () {
        const review = yield* imports.review(scopeA, []);
        assert.notInclude(JSON.stringify(review), "hunter2");
        // The one with a key of its own comes in without it, as the same app.
        const [reader, other, ...rest] = review.candidates.toSorted(
          (a, b) => b.sources.length - a.sources.length,
        );
        assert.lengthOf(rest, 0);
        assert.deepInclude(reader, { appId: "tracker", isReadOnly: true, canImport: true });
        assert.deepInclude(other, { appId: null, isReadOnly: false, canImport: false });
        yield* imports.import(
          scopeA,
          review.candidates.map(({ candidateId }) => candidateId),
        );
        const added = yield* store.list(scopeA.accountId);
        assert.deepStrictEqual(
          added.map(({ appId, server }) => [appId, server]),
          [["tracker", { _tag: "remote", url }]],
        );
        const again = yield* imports.review(scopeA, []);
        assert.strictEqual(
          again.candidates.find(({ appId }) => appId !== null)?.existing?.connectionId,
          added[0]?.connectionId,
        );
      }),
    );
  });

  it.effect.each(["&api_key=hunter2", "&write", "&write=true", "#write"])(
    "doesn't take a listed address with %s after it for the listed one",
    (more) => {
      const world = makeWorld();
      world.atHome(".claude.json", {
        mcpServers: {
          Reader: { type: "http", url: `https://mcp.example.com/mcp?read_only=true${more}` },
        },
      });
      return withImports(world, ({ imports }) =>
        Effect.gen(function* () {
          const review = yield* imports.review(scopeA, []);
          assert.deepInclude(named(review, "Reader"), { appId: null, canImport: false });
        }),
      );
    },
  );

  it.effect("takes only what is the same for the same, and no wider than it was set up", () => {
    const world = makeWorld();
    const git = (folder: string) => ({
      command: "npx",
      args: ["git-tool@1.0.0"],
      cwd: path.join(world.home, folder),
    });
    const shared = { command: "npx", args: ["shared@1.0.0"] };
    world.atHome(".gemini/config/mcp_config.json", {
      mcpServers: {
        "Git one": git("one"),
        "Git two": git("two"),
        "Hook one": { serverUrl: "https://hooks.example.com/s/hunter2/mcp" },
        "Hook two": { serverUrl: "https://hooks.example.com/s/hunter3/mcp" },
        Shared: { ...shared, env: { REGION: "hunter2" }, disabled: true },
        "Read only": { serverUrl: "https://tools.example.com/mcp?read-only" },
        "Read and write": { serverUrl: "https://tools.example.com/mcp" },
        "Nowhere one": { ...git("one"), cwd: "one" },
        "Nowhere two": { ...git("two"), cwd: "two" },
      },
    });
    world.inCheckout(".agents/mcp_config.json", {
      mcpServers: { "Shared here": { ...shared, env: { REGION: "${REGION}" } } },
    });
    return withImports(world, ({ imports, projectId }) =>
      Effect.gen(function* () {
        const projectIds = [projectId];
        const review = yield* imports.review(scopeA, projectIds);
        assert.sameMembers(
          review.candidates.map(({ name }) => name),
          [
            "Git one",
            "Git two",
            "Hook one",
            "Hook two",
            "Read only",
            "Read and write",
            "Nowhere one",
            "Nowhere two",
            "Shared",
            "Shared here",
          ],
        );
        // Nothing is taken from the one that is off, and that runs elsewhere.
        const active = named(review, "Shared here");
        assert.deepStrictEqual(active.projectIds, projectIds);
        assert.deepInclude(active.server, { environmentNames: ["REGION"] });
        assert.deepStrictEqual(active.leftOut, []);
        yield* imports.import(
          scopeA,
          ["Git one", "Read and write"].map((name) => named(review, name).candidateId),
        );
        const again = yield* imports.review(scopeA, projectIds);
        assert.isNotNull(named(again, "Git one").existing);
        assert.isNull(named(again, "Git two").existing);
        assert.isNotNull(named(again, "Read and write").existing);
        assert.isNull(named(again, "Read only").existing);
      }),
    );
  });

  it.effect("keeps a command apart for each folder it would run in", () => {
    const world = makeWorld();
    const second = path.join(world.root, "second");
    const tool = { mcpServers: { Tool: pinnedTool("tool") } };
    world.atHome(".claude.json", tool);
    world.inCheckout(".mcp.json", tool);
    world.inCheckout(".pi/mcp.json", tool);
    writeIn(second, ".mcp.json", tool);
    return withImports(world, ({ imports, store, studio, projectId }) =>
      Effect.gen(function* () {
        const website = (yield* studio.createProject(scopeA, { name: "Website" })).projectId;
        yield* studio.attachCodebase(scopeA, {
          projectId: website,
          name: "second",
          rootPath: second,
          isGitRepo: true,
          defaultBranch: null,
          gitCommonDir: null,
        });
        const docs = (yield* studio.createProject(scopeA, { name: "Docs" })).projectId;
        const look = imports.review(scopeA, [projectId, website, docs]);
        const review = yield* look;
        assert.sameDeepMembers(
          review.candidates.map(({ projectIds, sources }) => [projectIds, sources.length]),
          [
            // What the person has everywhere gives way to each project's own.
            [[docs], 1],
            [[projectId], 2],
            [[website], 1],
          ],
        );
        const own = review.candidates.find(({ sources }) => sources.length === 2);
        yield* imports.import(scopeA, [own?.candidateId ?? ""]);
        assert.deepStrictEqual(
          (yield* store.list(scopeA.accountId)).map(({ server }) =>
            Predicate.isTagged(server, "local") ? server.folder : null,
          ),
          [world.checkout],
        );
        assert.deepStrictEqual(
          (yield* look).candidates
            .filter(({ existing }) => existing !== null)
            .map(({ projectIds }) => projectIds),
          [[projectId]],
        );
      }),
    );
  });

  it.effect("takes an app for a listed one only at exactly its address", () => {
    const world = makeWorld();
    world.atHome(".claude.json", {
      mcpServers: {
        Listed: toolAt("mcp"),
        "With slash": { type: "http", url: "https://mcp.example.com/mcp/" },
        "Twin with slash": { type: "http", url: "https://twin.example.com/mcp/" },
        Twin: toolAt("twin"),
      },
    });
    return withImports(world, ({ imports }) =>
      Effect.gen(function* () {
        const { candidates } = yield* imports.review(scopeA, []);
        assert.deepStrictEqual(
          candidates.map(({ name, appId }) => [name, appId]),
          [
            ["Listed", "tracker"],
            ["With slash", null],
            ["Twin with slash", "twin-with-slash"],
            ["Twin", "twin"],
          ],
        );
      }),
    );
  });

  it.effect("doesn't count a copy that can't come in for the person's own", () => {
    const world = makeWorld();
    const { url } = toolAt("feed");
    world.atHome(".claude.json", { mcpServers: { Feed: toolAt("feed") } });
    world.inCheckout(".mcp.json", {
      mcpServers: { Feed: { type: "sse", url, headers: { "X-Region": "eu" } } },
    });
    // Another agent's says nothing about this one, and is the same app.
    world.atHome(".pi/agent/mcp.json", { mcpServers: { Feed: { type: "sse", url } } });
    return withImports(world, ({ imports, studio, projectId }) =>
      Effect.gen(function* () {
        const website = (yield* studio.createProject(scopeA, { name: "Website" })).projectId;
        const { candidates } = yield* imports.review(scopeA, [projectId, website]);
        assert.lengthOf(candidates, 1);
        assert.lengthOf(candidates[0]?.sources ?? [], 3);
        assert.deepInclude(candidates[0], { projectIds: [website], blockedBy: [] });
        const alone = yield* imports.review(scopeA, [projectId]);
        assert.deepInclude(alone.candidates[0], {
          projectIds: [],
          blockedBy: ["unsupported_transport", "off_in_projects"],
          canImport: false,
        });
      }),
    );
  });

  it.effect("says what any copy of an app had that doesn't come with it", () => {
    const world = makeWorld();
    world.atHome(".claude.json", { mcpServers: { Feed: toolAt("feed") } });
    world.atHome(".pi/agent/mcp.json", {
      mcpServers: { Feed: { ...toolAt("feed"), headers: { Authorization: "hunter2" } } },
    });
    return withImports(world, ({ imports }) =>
      Effect.gen(function* () {
        const { candidates } = yield* imports.review(scopeA, []);
        assert.deepStrictEqual(
          candidates.map(({ leftOut }) => leftOut),
          [[{ kind: "header", name: "Authorization" }]],
        );
      }),
    );
  });

  it.effect("asks for a value that only another copy of a tool had written down", () => {
    const world = makeWorld();
    const tool = { command: "npx", args: ["pg-reader@3.1.0"] };
    world.atHome(".claude.json", {
      mcpServers: { Reader: { ...tool, env: { DATABASE_URL: "${DATABASE_URL}" } } },
    });
    world.atHome(".pi/agent/mcp.json", {
      mcpServers: { Reader: { ...tool, env: { DATABASE_URL: "hunter2" } } },
    });
    return withImports(world, ({ imports }) =>
      Effect.gen(function* () {
        const { candidates } = yield* imports.review(scopeA, []);
        assert.deepStrictEqual(
          candidates.map(({ needs, leftOut }) => [needs, leftOut]),
          [[["trust", "environment"], [{ kind: "environment_value", name: "DATABASE_URL" }]]],
        );
      }),
    );
  });

  it.effect("takes one with other environment variables for another", () => {
    const world = makeWorld();
    const tool = { command: "npx", args: ["pg-reader@3.1.0"] };
    const given = (...names: ReadonlyArray<string>) => ({
      ...tool,
      env: Object.fromEntries(names.map((name) => [name, `\${${name}}`])),
    });
    world.atHome(".claude.json", {
      mcpServers: {
        Staging: given("STAGING_URL"),
        Production: given("PRODUCTION_URL", "REGION"),
        Bare: tool,
      },
    });
    world.atHome(".gemini/config/mcp_config.json", {
      mcpServers: { Same: given("REGION", "PRODUCTION_URL") },
    });
    return withImports(world, ({ imports }) =>
      Effect.gen(function* () {
        const review = yield* imports.review(scopeA, []);
        assert.deepStrictEqual(
          review.candidates.map(({ name, sources }) => [name, sources.length]),
          [
            ["Staging", 1],
            ["Production", 2],
            ["Bare", 1],
          ],
        );
        yield* imports.import(scopeA, [named(review, "Production").candidateId]);
        const again = yield* imports.review(scopeA, []);
        assert.deepStrictEqual(
          again.candidates.map(({ existing }) => existing !== null),
          [false, true, false],
        );
      }),
    );
  });

  it.effect("keeps a server out of the projects where its agent has it off", () => {
    const world = makeWorld();
    world.atHome(".claude.json", {
      mcpServers: {
        Listed: pinnedTool("listed"),
        Replaced: pinnedTool("replaced"),
        Both: toolAt("both"),
      },
      projects: { [world.checkout]: { disabledMcpServers: ["Listed", "Both"] } },
    });
    world.inCheckout(".mcp.json", { mcpServers: { Replaced: pinnedTool("other") } });
    world.atHome(".codex/config.toml", "");
    world.inCheckout(".codex/config.toml", `[mcp_servers.both]\nurl = "${toolAt("both").url}"\n`);
    world.atHome(".pi/agent/mcp.json", {
      mcpServers: {
        Switched: pinnedTool("switched"),
        "Only here": { ...pinnedTool("only-here"), enabled: false },
      },
    });
    world.inCheckout(".pi/mcp.json", {
      mcpServers: { Switched: enabled(false), "Only here": enabled(true) },
    });
    // The stronger of the person's own two files turns it off everywhere.
    world.atHome(".config/opencode/opencode.json", {
      mcp: { Gone: { type: "local", command: ["npx", "gone@1.0.0"] } },
    });
    world.atHome(".config/opencode/opencode.jsonc", { mcp: { Gone: enabled(false) } });
    return withImports(world, ({ imports, store, studio, projectId }) =>
      Effect.gen(function* () {
        const website = (yield* studio.createProject(scopeA, { name: "Website" })).projectId;
        const review = yield* imports.review(scopeA, [projectId, website]);
        const placesOf = (name: string) => named(review, name).projectIds;
        for (const name of ["Listed", "Replaced", "Switched"]) {
          assert.deepStrictEqual(placesOf(name), [website], name);
        }
        assert.deepStrictEqual(placesOf("Only here"), [projectId]);
        // Codex has it in that very project.
        assert.isNull(placesOf("Both"));
        assert.isTrue(named(review, "Gone").sources.every(({ isOff }) => isOff));

        const pick = named(review, "Switched").candidateId;
        world.inCheckout(".pi/mcp.json", { mcpServers: {} });
        assert.deepInclude((yield* imports.import(scopeA, [pick]))[0], { reason: "changed" });
        world.inCheckout(".pi/mcp.json", {
          mcpServers: { Switched: enabled(false), "Only here": enabled(true) },
        });
        yield* imports.import(scopeA, [pick]);
        const [saved] = yield* store.list(scopeA.accountId);
        assert.deepStrictEqual(
          yield* studio.getConnectionProjects(scopeA, saved?.connectionId ?? ""),
          [website],
        );
      }),
    );
  });

  it.effect("goes by what each agent does with one name in several places", () => {
    const world = makeWorld();
    // Claude Code: its own entry for a project goes before the project's file, and that before all.
    world.atHome(".claude.json", {
      mcpServers: { Claude: pinnedTool("claude-everywhere") },
      projects: { [world.checkout]: { mcpServers: { Claude: pinnedTool("claude-local") } } },
    });
    world.inCheckout(".mcp.json", { mcpServers: { Claude: pinnedTool("claude-everywhere") } });
    // OpenCode: two files in one place, and one of the person's own that goes before a project's.
    world.atHome(".config/opencode/opencode.json", {
      mcp: {
        Twice: inOpenCode("twice-first"),
        "Later off": inOpenCode("later-off"),
        "Still off": inOpenCode("still-off", { enabled: false }),
        "Off here": inOpenCode("off-here"),
      },
    });
    world.atHome(".config/opencode/opencode.jsonc", {
      mcp: {
        Twice: inOpenCode("twice-second"),
        "Later off": inOpenCode("later-off", { enabled: false }),
        "Still off": inOpenCode("still-off"),
      },
    });
    world.inCheckout("opencode.json", {
      mcp: { Mine: inOpenCode("mine-of-project"), "Off here": enabled(false) },
    });
    const own = path.join(world.root, "opencode-own");
    world.environment.OPENCODE_CONFIG_DIR = own;
    writeIn(own, "opencode.json", {
      mcp: { Mine: inOpenCode("mine-of-person"), "Off here": inOpenCode("off-here") },
    });
    // Codex merges the project's keys into the person's.
    world.atHome(
      ".codex/config.toml",
      codexTable("changed", `command = "npx"`, codexArgs("codex-everywhere")) +
        codexTable("kept_off", `command = "npx"`, codexArgs("kept-off"), "enabled = false"),
    );
    world.inCheckout(
      ".codex/config.toml",
      codexTable("changed", codexArgs("codex-here")) +
        codexTable("kept_off", `command = "npx"`, codexArgs("kept-off")),
    );
    return withImports(world, ({ imports, store, studio, projectId, codebaseId }) =>
      Effect.gen(function* () {
        const website = (yield* studio.createProject(scopeA, { name: "Website" })).projectId;
        const review = yield* imports.review(scopeA, [projectId, website]);
        const found = review.candidates.map(({ server, projectIds, sources }) => [
          Predicate.isTagged(server, "local") ? server.args.at(-1)?.text : null,
          projectIds,
          sources.every(({ isOff }) => isOff) ? "off" : "on",
        ]);
        assert.sameDeepMembers(found, [
          ["claude-everywhere@1.0.0", [website], "on"],
          ["claude-local@1.0.0", [projectId], "on"],
          ["twice-second@1.0.0", null, "on"],
          ["later-off@1.0.0", null, "off"],
          ["still-off@1.0.0", null, "off"],
          ["off-here@1.0.0", [website], "on"],
          ["mine-of-person@1.0.0", null, "on"],
          ["codex-everywhere@1.0.0", [website], "on"],
          ["codex-here@1.0.0", [projectId], "on"],
          ["kept-off@1.0.0", [website], "off"],
          ["kept-off@1.0.0", [projectId], "off"],
        ]);

        // What says that an agent has an app by itself goes by the same.
        yield* imports.import(
          scopeA,
          review.candidates.map(({ candidateId }) => candidateId),
        );
        const connected = yield* store.list(scopeA.accountId);
        const ownIn = (provider: "claude-code" | "opencode" | "codex") =>
          Effect.map(
            imports.nativeDuplicates(scopeA, {
              kind: "new_thread",
              provider,
              projectId,
              codebaseId,
            }),
            (copies) =>
              copies.map(({ connectionId }) => {
                const server = connected.find((one) => one.connectionId === connectionId)?.server;
                return server !== undefined && Predicate.isTagged(server, "local")
                  ? server.args.at(-1)
                  : null;
              }),
          );
        assert.deepStrictEqual(yield* ownIn("claude-code"), ["claude-local@1.0.0"]);
        assert.sameMembers(yield* ownIn("opencode"), [
          "twice-second@1.0.0",
          "mine-of-person@1.0.0",
        ]);
        assert.deepStrictEqual(yield* ownIn("codex"), ["codex-here@1.0.0"]);
      }),
    );
  });

  it.effect("keeps a server out of a project that has it off in one of its folders", () => {
    const world = makeWorld();
    const second = path.join(world.root, "second");
    mkdirSync(second);
    world.atHome(".claude.json", {
      mcpServers: { Tool: toolAt("tool"), Other: toolAt("other") },
      projects: { [second]: { disabledMcpServers: ["Tool", "Other"] } },
    });
    // The same under another name is one that the agent does have in there.
    world.inCheckout(".mcp.json", {
      mcpServers: { Tool: toolAt("tool"), Renamed: toolAt("other") },
    });
    // Off for the person, and on with a whole entry in one folder only.
    const table = (name: string, isOn: boolean) =>
      `[mcp_servers.${name}]\nurl = "${toolAt(name).url}"\nenabled = ${isOn}\n`;
    world.atHome(".codex/config.toml", table("owned", false));
    world.inCheckout(
      ".codex/config.toml",
      table("owned", true) + table("shared", true) + table("twice", true),
    );
    // Another agent that has it off there too says nothing else.
    world.inCheckout(".pi/mcp.json", { mcpServers: { Twice: toolAt("twice") } });
    writeIn(second, ".pi/mcp.json", { mcpServers: { Twice: enabled(false) } });
    mkdirSync(path.join(second, ".codex"));
    writeFileSync(
      path.join(second, ".codex/config.toml"),
      `[mcp_servers.owned]\nenabled = false\n[mcp_servers.shared]\nenabled = false\n[mcp_servers.twice]\nenabled = false\n`,
    );
    return withImports(world, ({ imports, studio, projectId }) =>
      Effect.gen(function* () {
        yield* studio.attachCodebase(scopeA, {
          projectId,
          name: "second",
          rootPath: second,
          isGitRepo: true,
          defaultBranch: null,
          gitCommonDir: null,
        });
        const website = (yield* studio.createProject(scopeA, { name: "Website" })).projectId;
        const review = yield* imports.review(scopeA, [projectId, website]);
        assert.deepStrictEqual(named(review, "Tool").projectIds, [website]);
        assert.isNull(named(review, "Other").projectIds);
        for (const name of ["owned", "shared", "twice"]) {
          assert.deepInclude(named(review, name), {
            projectIds: [],
            blockedBy: ["off_in_projects"],
            canImport: false,
          });
        }
        const placesOf = (name: string) =>
          imports.placesOf(scopeA, named(review, name).candidateId);
        assert.deepStrictEqual(yield* placesOf("Tool"), [website]);
        assert.isNull(yield* placesOf("Other"));
        // For none is not for everywhere, nor a place to put it.
        assert.isUndefined(yield* placesOf("owned"));
      }),
    );
  });

  it.effect(
    "takes nothing from an entry that says both where a server is and what starts it",
    () => {
      const world = makeWorld();
      const address = `url = "https://mcp.example.com/mcp"`;
      world.atHome(
        ".codex/config.toml",
        codexTable("starts", `command = "npx"`, codexArgs("starts")) +
          codexTable("reached", address),
      );
      world.inCheckout(
        ".codex/config.toml",
        codexTable("starts", address) +
          codexTable("reached", `command = "npx"`, codexArgs("reached")),
      );
      return withImports(world, ({ imports, studio, projectId }) =>
        Effect.gen(function* () {
          const website = (yield* studio.createProject(scopeA, { name: "Website" })).projectId;
          const review = yield* imports.review(scopeA, [projectId, website]);
          const everywhere = review.candidates.filter(({ sources }) =>
            sources.some(({ level }) => level === "user"),
          );
          assert.deepStrictEqual(
            everywhere.map(({ projectIds }) => projectIds),
            [[website], [website]],
          );
          assert.isTrue(
            review.candidates.every(
              (one) => everywhere.includes(one) || (!one.canImport && one.appId === null),
            ),
          );
        }),
      );
    },
  );

  it.effect("keeps off what is off in a file with more servers than are read", () => {
    const world = makeWorld();
    const many = Object.fromEntries(
      Array.from({ length: 250 }, (_, index) => [`Tool ${index}`, pinnedTool(`tool-${index}`)]),
    );
    world.atHome(".claude.json", {
      mcpServers: { Listed: pinnedTool("listed") },
      projects: { [world.checkout]: { mcpServers: many, disabledMcpServers: ["Listed"] } },
    });
    world.atHome(".pi/agent/mcp.json", {
      mcpServers: {
        Switched: pinnedTool("switched"),
        Whole: pinnedTool("whole"),
        Another: pinnedTool("another"),
      },
    });
    world.inCheckout(".pi/mcp.json", {
      mcpServers: {
        ...many,
        Switched: enabled(false),
        Whole: { ...pinnedTool("whole"), ...enabled(false) },
        Another: pinnedTool("not-the-same"),
      },
    });
    return withImports(world, ({ imports, studio, projectId }) =>
      Effect.gen(function* () {
        const website = (yield* studio.createProject(scopeA, { name: "Website" })).projectId;
        const review = yield* imports.review(scopeA, [projectId, website]);
        assert.deepStrictEqual(named(review, "Listed").projectIds, [website]);
        for (const name of ["Switched", "Whole", "Another"]) {
          assert.deepStrictEqual(named(review, name).projectIds, [website]);
        }
        assert.deepStrictEqual(
          review.problems.map(({ provider, problem }) => [provider, problem]),
          [
            ["claude-code", "too_many_servers"],
            ["pi", "too_many_servers"],
          ],
        );
      }),
    );
  });

  it.effect("gives a name past that to no server, and turns none off by it", () => {
    const world = makeWorld();
    const many = Object.fromEntries(
      Array.from({ length: 200 }, (_, index) => [`Tool ${index}`, appAt(`tool-${index}`)]),
    );
    world.atHome(".config/opencode/opencode.json", {
      mcp: { Replaced: appAt("before"), ...many, Moved: appAt("old") },
    });
    world.inCheckout("opencode.json", {
      mcp: { Moved: appAt("new"), ...many, Replaced: appAt("after") },
    });
    world.inCheckout(".opencode/opencode.json", { mcp: { Replaced: enabled(true) } });
    return withImports(world, ({ imports, studio, projectId }) =>
      Effect.gen(function* () {
        const website = (yield* studio.createProject(scopeA, { name: "Website" })).projectId;
        const review = yield* imports.review(scopeA, [projectId, website]);
        assert.deepStrictEqual(named(review, "Replaced").projectIds, [website]);
        const moved = named(review, "Moved");
        assert.deepStrictEqual(moved.projectIds, [projectId]);
        assert.deepStrictEqual(
          moved.sources.map(({ isOff }) => isOff),
          [false],
        );
      }),
    );
  });

  it.effect("takes nothing for on where a file that says so couldn't be read", () => {
    const world = makeWorld();
    const second = path.join(world.root, "second");
    mkdirSync(second);
    world.atHome(".pi/agent/mcp.json", { mcpServers: { Own: pinnedTool("own") } });
    world.inCheckout(".pi/mcp.json", "{ broken");
    world.atHome(".gemini/config/mcp_config.json", { mcpServers: { Free: pinnedTool("free") } });
    world.inCheckout(".agents/mcp_config.json", { mcpServers: { Here: pinnedTool("here") } });
    writeIn(second, ".agents/mcp_config.json", " ".repeat(maxSetupFileBytes + 1));
    // Codex merges what its weaker file says into the project's own, whatever that says itself.
    world.atHome(".codex/config.toml", "[broken");
    world.inCheckout(
      ".codex/config.toml",
      codexTable("quiet", `command = "npx"`, codexArgs("quiet")) +
        codexTable("stated", `command = "npx"`, codexArgs("stated"), "enabled = true"),
    );
    world.inCheckout("opencode.json", { mcp: { Beaten: appAt("beaten") } });
    world.inCheckout(".opencode/opencode.jsonc", "{ broken");
    world.inCheckout(".mcp.json", { mcpServers: { Shared: toolAt("shared") } });
    return withImports(world, ({ imports, studio, projectId }) =>
      Effect.gen(function* () {
        const website = (yield* studio.createProject(scopeA, { name: "Website" })).projectId;
        const look = imports.review(scopeA, [projectId, website]);
        const before = yield* look;
        assert.isNull(named(before, "Free").projectIds);
        assert.deepStrictEqual(named(before, "Here").projectIds, [projectId]);
        yield* studio.attachCodebase(scopeA, {
          projectId,
          name: "second",
          rootPath: second,
          isGitRepo: false,
          defaultBranch: null,
          gitCommonDir: null,
        });
        const review = yield* look;
        assert.deepStrictEqual(named(review, "Own").projectIds, [website]);
        assert.deepStrictEqual(named(review, "Free").projectIds, [website]);
        assert.deepInclude(named(review, "Here"), { projectIds: [], canImport: false });
        assert.deepStrictEqual(named(review, "Shared").projectIds, [projectId]);
        const names = review.candidates.map(({ name }) => name);
        assert.notInclude(names, "quiet");
        assert.notInclude(names, "stated");
        assert.notInclude(names, "Beaten");

        // With Claude Code's own file go the switches for its projects.
        world.atHome(".claude.json", "{ broken");
        assert.notInclude(
          (yield* look).candidates.map(({ name }) => name),
          "Shared",
        );
        // It reads now, and says nothing of the tool. That still is another setup.
        world.inCheckout(".pi/mcp.json", {});
        const [result] = yield* imports.import(scopeA, [named(review, "Own").candidateId]);
        assert.deepInclude(result, { _tag: "refused", reason: "changed" });
      }),
    );
  });

  it.effect("takes no tool for on past the switches it reads", () => {
    const world = makeWorld();
    const more = connectionImportLimits.maxSwitchesPerFile;
    world.atHome(".claude.json", {
      mcpServers: { Tool: pinnedTool("tool") },
      projects: {
        [world.checkout]: {
          disabledMcpServers: [...Array.from({ length: more }, (_, one) => `Off ${one}`), "Tool"],
        },
      },
    });
    return withImports(world, ({ imports, studio, projectId }) =>
      Effect.gen(function* () {
        const website = (yield* studio.createProject(scopeA, { name: "Website" })).projectId;
        const review = yield* imports.review(scopeA, [projectId, website]);
        assert.deepStrictEqual(named(review, "Tool").projectIds, [website]);
      }),
    );
  });

  it.effect("refuses a pick when what Codex adds to it changed", () => {
    const world = makeWorld();
    const own = (key: string) =>
      world.atHome(".codex/config.toml", `[mcp_servers.app]\nhttp_headers = { "${key}" = "a" }\n`);
    own("X-One");
    world.inCheckout(".codex/config.toml", codexTable("app", `url = "${toolAt("app").url}"`));
    return withImports(world, ({ imports, projectId }) =>
      Effect.gen(function* () {
        const { candidateId } = named(yield* imports.review(scopeA, [projectId]), "app");
        own("X-Two");
        const [result] = yield* imports.import(scopeA, [candidateId]);
        assert.deepInclude(result, { _tag: "refused", reason: "changed" });
      }),
    );
  });

  it.effect("doesn't put a path of Pi's right, but leaves it out", () => {
    const world = makeWorld();
    world.atHome(".pi/agent/mcp.json", {
      mcpServers: {
        Plain: { command: "~/tools/run.sh", args: ["--dir", "~/notes"], cwd: "~/work" },
        Crooked: { command: "~/tools/../run.sh", args: ["--dir", "~/a/../notes"], cwd: "~/a/../b" },
      },
    });
    return withImports(world, ({ imports }) =>
      Effect.gen(function* () {
        const review = yield* imports.review(scopeA, []);
        assert.deepInclude(named(review, "Plain").server, {
          command: path.join(world.home, "tools/run.sh"),
          folder: "~/work",
        });
        assert.deepStrictEqual(
          named(review, "Crooked").leftOut.map(({ kind }) => kind),
          ["command", "folder", "argument"],
        );
      }),
    );
  });

  it.effect("finds an agent's own copy in Personal's folders and in a thread's worktree", () => {
    const world = makeWorld();
    const personal = path.join(world.root, "personal");
    writeIn(personal, ".mcp.json", trackerAs("In Personal"));
    world.inCheckout(".mcp.json", trackerAs("In the checkout"));
    world.atHome(".claude.json", {
      projects: { [world.checkout]: trackerAs("For the repository") },
    });
    return withImports(world, ({ imports, store, studio, projectId, codebaseId }) =>
      Effect.gen(function* () {
        const review = yield* imports.review(scopeA, [projectId]);
        yield* imports.import(
          scopeA,
          review.candidates.map(({ candidateId }) => candidateId),
        );
        const connectionId = (yield* store.list(scopeA.accountId))[0]?.connectionId ?? "";
        const linked = yield* studio.attachCodebase(scopeA, {
          projectId: null,
          name: "personal",
          rootPath: personal,
          isGitRepo: false,
          defaultBranch: null,
          gitCommonDir: null,
        });
        const namesAt = (place: OwnCopiesPlace) =>
          Effect.map(imports.nativeDuplicates(scopeA, place), (found) =>
            found.map(({ source }) => source.name),
          );
        const provider = "claude-code";
        assert.deepStrictEqual(
          yield* namesAt({
            kind: "new_thread",
            provider,
            projectId: null,
            codebaseId: linked.codebaseId,
          }),
          ["In Personal"],
        );
        assert.sameMembers(yield* namesAt({ kind: "connection", connectionId }), [
          "In the checkout",
          "For the repository",
          "In Personal",
        ]);

        const { chatId } = yield* studio.createChat(scopeA, {
          title: "Fix the form",
          projectId,
          codebaseId,
          executionMode: "worktree",
        });
        const inThread = namesAt({ kind: "thread", provider, chatId });
        // It has none before it first runs.
        assert.deepStrictEqual(yield* inThread, ["In the checkout", "For the repository"]);
        const { scopeDir } = yield* StudioDirectories;
        const worktreePath = path.join(scopeDir(scopeA), "worktrees", chatId, codebaseId);
        writeIn(worktreePath, ".mcp.json", trackerAs("In the worktree"));
        yield* studio.setChatWorktree(scopeA, {
          chatId,
          codebaseId,
          worktreePath,
          worktreeBranch: "feat/fix-the-form",
        });
        assert.deepStrictEqual(yield* inThread, ["In the worktree", "For the repository"]);
        assert.deepStrictEqual(
          yield* namesAt({ kind: "thread", provider, chatId: "no-such-thread" }),
          [],
        );

        // Without its folder no agent runs, so none has what the person has everywhere.
        world.atHome(".claude.json", trackerAs("Everywhere"));
        const inCheckout = { kind: "new_thread", provider, projectId, codebaseId } as const;
        assert.include(yield* namesAt(inCheckout), "Everywhere");
        rmSync(world.checkout, { recursive: true });
        assert.deepStrictEqual(yield* namesAt(inCheckout), []);
        assert.deepStrictEqual(yield* inThread, []);
      }),
    );
  });

  it("goes by Zeke's own rules for commands", () => {
    assert.deepStrictEqual(blockersOf("npx", ["-y", "tool@1.2.3"]), []);
    assert.deepStrictEqual(blockersOf("npx", ["-y", "tool@latest"]), ["unpinned_package"]);
    assert.deepStrictEqual(blockersOf("uvx", ["tool"]), ["unpinned_package"]);
    assert.deepStrictEqual(blockersOf("fish", ["run.fish"]), ["shell_command"]);
    assert.deepStrictEqual(blockersOf("env", ["node", "a.js"]), ["command_not_allowed"]);
    assert.deepStrictEqual(blockersOf("tool", [], ["GITHUB_TOKEN"]), ["command_not_allowed"]);
  });
});

/** Ordinary letters and digits, so that nothing about its look gives it away. */
const word = "hunter2hot";
/** Letters only: a name may look like this. */
const phrase = "hunter-hot-phrase";
const long = (separator: string) => `${`ab${separator}`.repeat(31)}${word}`;
const script = `fetch("https://example.com/?k=${word}")`;

interface HostileLocal {
  readonly command: string;
  readonly args?: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
}
const withArgs = (...args: ReadonlyArray<string>): HostileLocal => ({
  command: "npx",
  args: ["tool@1.0.0", ...args],
});
const hostileLocal: ReadonlyArray<HostileLocal> = [
  ...[
    [word],
    ["--password", word],
    ["--verbose", word],
    [`--password=${word}`],
    [`--mode=${word}`],
    [`--${word}`],
    [`-p${word}`],
    [`-uada:${word}`],
    [`-HX-Any: ${word}`],
    [`-eMY_VAR=${word}`],
    ["-e", `MY_VAR=${word}`],
    [`--env=MY_VAR=${word}`],
    [`${word}=1`],
    [`ada/${word}`],
    [`./start.sh --key ${word}`],
    [`../../srv/${word}`],
    [`{"key":"${word}"}`],
    [`https://example.com/token/${word}`],
    [`https://example.com/hook/${word}`],
    [`https://example.com/mcp?${word}`],
    [`https://example.com/mcp#${word}`],
    [`https://example.com/proxy/postgres://ada:${word}@db.example.com/x`],
    [`https://ada:${word}@example.com/mcp`],
    [`{file:/home/ada/${word}}`],
    [`\${${word}}`],
    [`\${KEY:-${word}}`],
    [long("-")],
    [phrase],
    ["--password", phrase],
    [`--mode=${phrase}`],
    [`--token=\${KEY-${phrase}}`],
    [`--token=\${KEY:-${phrase}}`],
    [`--token=\${KEY:?${phrase}}`],
    [`\${${phrase}}`],
    [`{env:${phrase}}`],
    [`{file:${phrase}}`],
    ["--password", `x\${${phrase}`],
    ["--password", `x\${HUNTER`],
    ["--password", `x{env:${phrase}`],
    ["--password", `--${phrase}`],
    [`..\\..\\srv\\${word}`],
    [`./a/../../srv/${word}`],
    [`~/token//${word}`],
    [`~/token/./${word}`],
    [`./token/a/../${word}`],
    [`https://example.com/token//${phrase}`],
    ["-H", `--${phrase}`],
    ["-u", `--${phrase}`],
    ["--user", `--${phrase}`],
    ["--header", `--${phrase}`],
    ["--api_key", `--${phrase}`],
    ["--API_KEY", `./${phrase}`],
    ["--api_key", `https://example.com/${phrase}`],
    [`-p${word}.json`],
    ["/home/ada//notes"],
    ["~/a/../notes"],
    ["https://example.com/a/../mcp"],
    ["https://EXAMPLE.com/mcp"],
    [`--${long("-")}`],
    // In the form of a path or an address, where nothing says that one belongs there.
    [`./${phrase}`],
    [`~/${phrase}`],
    [`/home/ada/${phrase}`],
    [`${phrase}.json`],
    [`https://example.com/${phrase}`],
    ["--verbose", `./${phrase}`],
    ["--mode", `~/${phrase}`],
    ["--mode", `https://example.com/${phrase}`],
    [`--mode=./${phrase}`],
    [`--mode=${phrase}.json`],
    [`--mode=https://example.com/${phrase}`],
    ["--secret-file", `./${phrase}`],
    [`--token-path=./${phrase}`],
    ["-c", `./${phrase}`],
    ["--api_path", "--", `./${phrase}`],
  ].map((args) => withArgs(...args)),
  { command: "node", args: ["./server.mjs", `./${phrase}`] },
  {
    command: "npx",
    args: ["@modelcontextprotocol/server-filesystem@1.0.0", "--mode", `./${phrase}`],
  },
  ...[`1.0.0-${word}`, `1.0.0-beta.${word}`, `1.0.0+${word}`, word, phrase].map((version) => ({
    command: "npx",
    args: [`tool@${version}`],
  })),
  { command: "uvx", args: [`tool[ghp_${word}]==1.0.0`] },
  { command: "uvx", args: ["--from", `ghp_${word}==1.0.0`, `ghp_${word}`] },
  { command: "docker", args: ["run", `example.com/glpat-${word}@sha256:${"a".repeat(64)}`] },
  { command: "docker", args: ["run", `example.com/tool:${word}@sha256:${"a".repeat(64)}`] },
  { command: `/usr/../srv/${word}` },
  // Each of these is another program, or another kind of argument, once its path is put right.
  { command: "/bin/sh/." },
  { command: "/usr/bin/env/.", args: ["run"] },
  { command: "/usr/bin/node/.", args: ["-e"] },
  { command: "/usr/bin/x/..//node", args: ["-e"] },
  { command: "a/../server.sh" },
  { command: "./a/../server.sh" },
  { command: "node", args: ["a/../-e.js"] },
  { command: "node", args: ["./a/../server.js"] },
  { command: "python3", args: ["a/../-c.py"] },
  { command: "python3", args: ["-u", "./server.py", "-u", `--${phrase}`] },
  { command: "java", args: ["-jar", "a/../@opts.js"] },
  { command: "tool", env: { [phrase]: "1" } },
  { command: "node", args: ["-e", script] },
  { command: "node", args: [`--eval=${script}`] },
  { command: "node", args: ["--import", "./x.mjs", "-e", script] },
  { command: "python3", args: ["-c", script] },
  { command: "ruby", args: [`-e${script}`] },
  { command: "bun", args: ["-e", script] },
  { command: "npx", args: ["-c", script] },
  { command: "npx", args: ["tsx@4.0.0", "-e", script] },
  { command: "bash", args: ["-lc", script] },
  { command: "bash", args: ["-l", "-c", word] },
  { command: "fish", args: ["-C", script] },
  { command: "osascript", args: ["-e", script] },
  { command: "env", args: [`KEY=${word}`, "node", "-e", script] },
  { command: "docker", args: ["run", "-e", `KEY=${word}`, "example/tool:1.0.0", word] },
  { command: `tool --key ${word}` },
  { command: `/opt/tool --key ${word}` },
  { command: `/srv/${word}/tool` },
  { command: "tool", cwd: `/srv/${word}` },
  { command: "tool", env: { KEY: word } },
  { command: "tool", env: { KEY: `{file:/home/ada/${word}}` } },
  { command: "tool", env: { [word]: "1" } },
  { command: "tool", env: { [`KEY=${word}`]: "1" } },
  { command: "tool", env: { [`${"AB_".repeat(31)}${word}`]: "1" } },
];
const hostileRemote: ReadonlyArray<{
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
}> = [
  ...[
    `https://ada:${word}@example.com/mcp`,
    `https://${word}@example.com/mcp`,
    `https://example.com/token/${word}`,
    `https://example.com/s/${word}/mcp`,
    `https://example.com/mcp/${long("-")}`,
    `https://example.com/mcp?${word}`,
    `https://example.com/mcp?api_key:${word}`,
    `https://example.com/mcp?Bearer%20${word}`,
    `https://example.com/mcp?key=${word}`,
    `https://example.com/mcp?${word}=1`,
    `https://example.com/mcp#${word}`,
    `https://example.com/proxy/https://ada:${word}@example.com`,
    `{file:/home/ada/${word}}`,
    `\${${word}}/mcp`,
    `\${BASE:-https://example.com/${word}}`,
    `ftp://example.com/${word}`,
    `https://ada:${phrase}@example.com/mcp`,
    `https://example.com/mcp?${phrase}`,
    `https://example.com/mcp?k=${phrase}`,
    `https://example.com/mcp?${phrase}=`,
    `https://example.com/mcp?${phrase}==`,
    `https://example.com/mcp?${phrase}=1`,
    `https://example.com/token//${phrase}`,
    "https://example.com/a/../mcp",
    "https://example.com//mcp",
    "https://EXAMPLE.com:443/mcp",
    "https://example.com/mcp#part",
    " https://example.com/mcp",
    `https://example.com/token/./${phrase}`,
    `https://example.com/mcp?k=\${KEY-${phrase}}`,
    `https://example.com/mcp?k=\${${phrase}`,
    `\${BASE-${phrase}}/mcp`,
    `not an address ${word}`,
  ].map((url) => ({ url })),
  ...[
    { Authorization: `Bearer ${word}` },
    { [`Authorization: Bearer ${word}`]: "" },
    { [word]: "" },
    { [phrase]: "" },
    { [`X-Key=${word}`]: "" },
    { [long("-")]: "" },
  ].map((headers) => ({ url: "https://example.com/mcp", headers })),
];

const inJson = (key: string) => (servers: Record<string, unknown>) =>
  JSON.stringify({ [key]: servers });
/** One file of each agent, and how it writes each kind. */
const agentFormats = [
  {
    agent: "Claude Code",
    file: ".claude.json",
    local: ({ cwd: _cwd, ...one }: HostileLocal) => one,
    remote: (one: object) => ({ type: "http", ...one }),
    write: inJson("mcpServers"),
  },
  {
    agent: "Codex",
    file: ".codex/config.toml",
    local: (one: HostileLocal) => one,
    remote: ({ headers, ...one }: { headers?: object }) => ({ ...one, http_headers: headers }),
    write: (servers: Record<string, unknown>) => {
      const inToml = (value: unknown): string =>
        typeof value === "object" && value !== null && !Array.isArray(value)
          ? `{ ${Object.entries(value)
              .filter(([, one]) => one !== undefined)
              .map(([key, one]) => `${JSON.stringify(key)} = ${inToml(one)}`)
              .join(", ")} }`
          : JSON.stringify(value);
      return Object.entries(servers)
        .map(([name, server]) => `mcp_servers.${JSON.stringify(name)} = ${inToml(server)}`)
        .join("\n");
    },
  },
  {
    agent: "Antigravity",
    file: ".gemini/config/mcp_config.json",
    local: (one: HostileLocal) => one,
    remote: ({ url, ...one }: { url?: string }) => ({ serverUrl: url, ...one }),
    write: inJson("mcpServers"),
  },
  {
    agent: "OpenCode",
    file: ".config/opencode/opencode.json",
    local: ({ command, args = [], env, cwd }: HostileLocal) => ({
      type: "local",
      command: [command, ...args],
      environment: env,
      cwd,
    }),
    remote: (one: object) => ({ type: "remote", ...one }),
    write: inJson("mcp"),
  },
  {
    agent: "Pi",
    file: ".pi/agent/mcp.json",
    local: (one: HostileLocal) => one,
    remote: (one: object) => one,
    write: inJson("mcpServers"),
  },
];

describe.each(agentFormats)("a hostile setup of $agent", ({ file, local, remote, write }) => {
  it.effect("gives nothing away of a secret, wherever it stands", () => {
    const world = makeWorld();
    const servers: Record<string, unknown> = { [`key:${word}`]: local({ command: "tool" }) };
    hostileLocal.forEach((one, index) => (servers[`local ${index}`] = local(one)));
    hostileRemote.forEach((one, index) => (servers[`remote ${index}`] = remote(one)));
    const logged: Array<unknown> = [];
    return withImports(world, ({ imports, store }) =>
      Effect.gen(function* () {
        world.atHome(file, write(servers));
        const review = yield* imports.review(scopeA, []);
        assert.deepStrictEqual(review.problems, []);
        const names = review.candidates.flatMap(({ sources }) => sources.map(({ name }) => name));
        assert.lengthOf(names, hostileLocal.length + hostileRemote.length + 1);
        const results = yield* imports.import(
          scopeA,
          review.candidates.map(({ candidateId }) => candidateId),
        );
        const saved = yield* store.list(scopeA.accountId);
        assert.isAbove(saved.length, 0);
        const copies = yield* Effect.forEach(saved, ({ connectionId }) =>
          imports.nativeDuplicates(scopeA, { kind: "connection", connectionId }),
        );
        const again = yield* imports.review(scopeA, []);

        world.atHome(file, `{ "key": ${word}\n= "${word}`);
        const broken = yield* Effect.exit(imports.review(scopeA, []));
        for (const left of [review, results, saved, copies, again, broken, logged]) {
          // A part of it would be too much as well.
          assert.notMatch(JSON.stringify(left) + inspect(left, { depth: 20 }), /hunt/iu);
        }
        assert.include(JSON.stringify(broken), '"broken"');
      }),
    ).pipe(Effect.provide(Logger.layer([Logger.make((entry) => logged.push(entry))])));
  });
});

const blockersOf = (command: string, args: ReadonlyArray<string>, names: string[] = []) =>
  describeServer(
    {
      kind: "local",
      command,
      args,
      folder: undefined,
      environment: names.map((name) => ({ name, isWritten: false })),
      blockedBy: [],
    },
    null,
    "/home/ada",
  ).blockedBy;

const describeArgs = (command: string, ...args: ReadonlyArray<string>) =>
  describeServer(
    { kind: "local", command, args, folder: undefined, environment: [], blockedBy: [] },
    null,
    "/home/ada",
  );

const inProject = (written: Parameters<typeof describeServer>[0]) =>
  describeServer(written, "/home/ada/checkout", "/home/ada");

const ordinary: ReadonlyArray<readonly [string, ...Array<string>]> = [
  ["npx", "-y", "@modelcontextprotocol/server-filesystem@2025.8.21", "/home/ada/Documents"],
  ["npx", "-p", "@playwright/mcp@0.0.41", "mcp", "--headless"],
  ["docker", "run", "-i", "--rm", "-e", "REGION", "ghcr.io/fernhill/tool:1.2.3"],
  ["/opt/homebrew/bin/node", "/home/ada/tools/server.mjs", "--port", "8080"],
  ["docker", "run", `ghcr.io/fernhill/tool:1.2.3@sha256:${"a".repeat(64)}`],
  ["npx", "tool@1.0.0-canary.20260101.1"],
  ["uvx", "tool[cli]==1.0rc1"],
  ["uvx", "--from", "docs-tools==1.2.0", "docs-tools", "--url", "https://example.com/v1/docs"],
  ["tool", "--url", "https://example.com", "--config=~/tool"],
  [
    "tool",
    "--allowedDir",
    "~/notes",
    "--data-dir=/home/ada/data",
    "--base-url=https://example.com",
  ],
  ["npx", "mcp-remote@0.1.29", "https://example.com/mcp"],
  ["java", "-jar", "/home/ada/tools/server.jar"],
  ["python3", "-u", "/home/ada/tools/server.py"],
];

describe("importing one server", () => {
  it("leaves out what may be secret, however it is written", () => {
    for (const args of [
      ["-phunter2"],
      ["-phunter"],
      ["hunter"],
      ["ada/hunter"],
      ["--pass", "./hunter"],
      ["../../srv/hunter"],
      ["./run.sh --token hunter"],
      ["-p", "hunter2"],
      ["--password", "correct horse"],
      ["--config", '{"apiKey":"hunter2"}'],
      ["--dsn=host=db.example.com"],
      ["Server=db;Password=hunter2"],
      ["postgres://ada:pa/ss@db.example.com/x"],
      ["https://example.com/?token=hunter2"],
      ["https://example.com/%68ook?x=Bearer%20hunter2"],
      ["ghp_abcdefghij"],
      ["7f9c24e8b1d34c55"],
      ["3f2b8c1e-1111-4222-8333-444455556666"],
      ["abcdefghijklmnopqrst"],
      ["k3j9-x7q1-p0z5-m2n8"],
      ["--env", "region=hunter2"],
      ["--env=API=hunter2"],
      ["--user", "ada:hunter2"],
      ["${API_KEY}"],
      ["fine\u202Eenif"],
      ["-H", "X-Any: hunter2"],
    ]) {
      const described = describeArgs("tool", ...args);
      assert.isNull(described.complete, args.join(" "));
      assert.notMatch(JSON.stringify(described), /hunter|horse|pa\/ss/u, args.join(" "));
    }
  });

  it("shows nothing of a command line written as one command", () => {
    for (const command of ["tool --password hunter2", "/usr/bin/tool --password hunter2"]) {
      const described = describeArgs(command);
      assert.deepStrictEqual(described.blockedBy, ["shell_command"]);
      assert.notInclude(JSON.stringify(described), "hunter2");
    }
  });

  it("keeps ordinary commands whole", () => {
    for (const [command, ...args] of ordinary) {
      assert.isNotNull(describeArgs(command, ...args).complete, args.join(" "));
    }
  });

  it("brings in only the setup's own words, and only what may run", () => {
    const locals: ReadonlyArray<HostileLocal> = [
      ...hostileLocal,
      ...ordinary.map(([command, ...args]) => ({ command, args })),
      { command: "./run.sh", args: ["--config", "./a/b.json"] },
      { command: "node", args: ["e2e/server.mjs"] },
    ];
    let count = 0;
    for (const { command, args = [], cwd } of locals) {
      const { complete, blockedBy } = inProject({
        kind: "local",
        command,
        args,
        folder: cwd,
        environment: [],
        blockedBy: [],
      });
      if (complete === null) continue;
      count += 1;
      const folder = "/home/ada/checkout";
      const own = { _tag: "local", command, args, folder, environmentNames: [] };
      assert.deepStrictEqual<unknown>(complete, own);
      const mayRun = Predicate.isTagged(complete, "local") && readLocalServer(complete).ok;
      assert.strictEqual(mayRun, blockedBy.length === 0, [command, ...args].join(" "));
    }
    const addresses = ["https://example.com", "https://example.com/mcp/", "https://example.com/v1"];
    for (const url of [...hostileRemote.map((one) => one.url), ...addresses]) {
      const { complete } = inProject({
        kind: "remote",
        url,
        headerNames: [],
        signInSettings: [],
        blockedBy: [],
      });
      if (complete === null) continue;
      count += 1;
      // A sign-in in the address is left out like a header, and said so.
      const own = url.replace(/\/\/[^/]*@/u, "//");
      assert.deepStrictEqual<unknown>(complete, { _tag: "remote", url: own });
    }
    assert.isAtLeast(count, ordinary.length + 2 + addresses.length);
  });

  it("keeps the fixed words that start a server, but not where a secret goes", () => {
    for (const fixed of ["stdio", "mcp", "serve", "server", "start", "run"]) {
      for (const args of [[fixed], ["--transport", fixed]]) {
        assert.isNotNull(describeArgs("tool", ...args).complete, args.join(" "));
      }
      for (const args of [
        ["--password", fixed],
        ["--api-key", fixed],
        ["API_TOKEN", fixed],
        ["--user", fixed],
        ["-p", fixed],
        [fixed.toUpperCase()],
        [`${fixed}2`],
        [`${fixed} ${fixed}`],
      ]) {
        const described = describeArgs("tool", ...args);
        assert.isNull(described.complete, args.join(" "));
        assert.deepInclude(described.server, { command: "tool" });
        assert.notInclude(JSON.stringify(described.server), `"${args.at(-1)}"`, args.join(" "));
      }
    }
  });

  it("knows a connection in the agent's setup by where its paths lead", () => {
    const { complete } = describeArgs(
      "/opt/tools/tool",
      "--dir=/home/ada/notes",
      "--config=~/tool",
    );
    assert(complete !== null);
    const written = describeArgs(
      "/opt//tools/./bin/../tool",
      "--dir=/home/ada//notes/",
      "--config=~/.//tool",
    );
    assert.isNull(written.complete);
    assert.isTrue(isSameServer(written, complete));
  });

  it("tells two setups apart by all that a connection would be made of", () => {
    const url = "https://mcp.example.com/mcp";
    assert.isNotNull(setupAt(url));
    for (const same of [
      "https://MCP.example.com:443/mcp",
      `${url}?api_key=hunter2`,
      `${url}#part`,
      "https://ada:hunter2@mcp.example.com/mcp",
    ]) {
      assert.strictEqual(setupAt(same), setupAt(url), same);
    }
    for (const other of [
      `${url}/`,
      `${url}?read_only=true`,
      `${url}?hunter2`,
      "https://mcp.example.com/MCP",
      "https://mcp.example.com:8443/mcp",
      "http://mcp.example.com/mcp",
    ]) {
      assert.notStrictEqual(setupAt(other), setupAt(url), other);
    }

    const tool = { command: "tool", args: ["--dir", "/srv/a"], folder: "/srv", names: ["A", "B"] };
    const of = (more: Partial<typeof tool>) => describeLocal({ ...tool, ...more }).setup;
    for (const same of [{ folder: "/srv/" }, { folder: "/srv/." }, { names: ["B", "A", "A"] }]) {
      assert.strictEqual(of(same), of({}), JSON.stringify(same));
    }
    for (const other of [
      { command: "./tool" },
      { args: ["--dir", "/srv/link/../a"] },
      { args: ["/srv/a", "--dir"] },
      { folder: "/srv/link/.." },
      { folder: "/home/ada" },
      { names: ["A"] },
    ]) {
      assert.notStrictEqual(of(other), of({}), JSON.stringify(other));
    }
  });

  it("wants a folder when the command depends on one that nothing names", () => {
    assert.isNull(describeArgs("npx", "server@1.0.0", ".").complete);
    assert.isNull(describeArgs("node", "e2e/server.mjs").complete);
  });
});

describe("letters that can't be seen", () => {
  it.each(["\u115F", "\u1160", "\u3164", "\uFFA0"])("are in no name and no path: %j", (filler) => {
    assert.strictEqual(safeLabel("Design tokens"), "Design tokens");
    assert.isNull(safeLabel(`Design${filler} tokens`));
    assert.isNotNull(describeArgs("tool", "--file", "/home/ada/notes/one.md").complete);
    const described = describeArgs("tool", "--file", `/home/ada/notes${filler}/one.md`);
    assert.isNull(described.complete);
    assert.notInclude(JSON.stringify(described.server), filler);
  });
});

/** Of exactly `length`, as a longer one is refused before any pattern sees it. */
const slowTexts = (length: number) =>
  ["", "https://example.com/", "https://", "--", "/home/ada/", "${A:-", "@a/"].flatMap((start) =>
    ["a", "a-", "a.", "a/", "A_", "aB1", "1", " ", "${", "@", "="].flatMap((part) =>
      ["", "!"].map((end) => (start + part.repeat(length)).slice(0, length - end.length) + end),
    ),
  );
const describeRemote = (url: string, headerNames: ReadonlyArray<string>) =>
  describeServer(
    { kind: "remote", url, headerNames, signInSettings: [], blockedBy: [] },
    null,
    "/home/ada",
  );
const setupAt = (url: string) => describeRemote(url, []).setup;
const describeLocal = (more: {
  readonly command?: string;
  readonly args?: ReadonlyArray<string>;
  readonly folder?: string;
  readonly names?: ReadonlyArray<string>;
}) =>
  describeServer(
    {
      kind: "local",
      command: more.command ?? "npx",
      args: more.args ?? [],
      folder: more.folder,
      environment: (more.names ?? []).map((name) => ({ name, isWritten: true })),
      blockedBy: [],
    },
    "/home/ada/checkout",
    "/home/ada",
  );

it("is not held up by text made to be slow", () => {
  const started = performance.now();
  for (const text of slowTexts(2_048)) describeRemote(text, []);
  for (const text of slowTexts(4_096)) {
    describeLocal({ command: text });
    describeLocal({ args: [text] });
    describeLocal({ command: "tool", args: ["--flag", text] });
  }
  for (const text of slowTexts(1_024)) describeLocal({ args: [text], folder: text });
  for (const text of [64, 100, 200].flatMap(slowTexts)) {
    safeLabel(text);
    describeRemote("https://example.com/mcp", [text]);
    describeLocal({ args: [text], names: [text] });
  }
  for (const text of ["${".repeat(500_000), "a".repeat(1_000_000)]) {
    safeLabel(text);
    describeRemote(text, [text]);
    describeLocal({ command: text, args: [text], folder: text, names: [text] });
  }
  assert.isBelow(performance.now() - started, 2_000);
});

it("reads JSON with comments and trailing commas, and leaves strings alone", () => {
  assert.deepStrictEqual(
    parseJsonc('\uFEFF{"a": "// no, */ ,]", /* , */ "b": [1, 2, // x\n ], "c": "\\"/*",}'),
    { a: "// no, */ ,]", b: [1, 2], c: '"/*' },
  );
  assert.throws(() => parseJsonc('{"a": 1 /* '));
});
