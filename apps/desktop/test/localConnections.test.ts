import { assert, describe, it } from "@effect/vitest";
import { connectionRuleOf, type ConnectionToolResponse, type StudioScope } from "@zeke/shared";
import { Clock, Deferred, Effect, Fiber, Logger, Predicate, Redacted } from "effect";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { summaryOf } from "../src/connectionSummary.ts";
import { encodeConnectionView } from "../src/main/connections/connectionCatalog.ts";
import { connectionFileName } from "../src/main/connections/connectionVault.ts";
import type { LocalServerReviewed, LocalServerToReview } from "../src/localServersIpc.ts";
import { ConnectionStoreFailed } from "../src/main/connections/ConnectionStore.ts";
import type { AdapterConnectionToolsBridge } from "../src/runner/HarnessAdapter.ts";
import {
  eventually,
  inLive,
  type LiveWorld,
  portsOf,
  questionOf,
  startAgent,
} from "./liveConnectionsWorld.ts";
import { isAlive, quickServer, writeFixtureServer } from "./localServerTestHelpers.ts";
import { cleanupTempDirs, makeTempDir } from "./studioRunnerTestHelpers.ts";
import { scopeA, scopeB } from "./studioServiceTestHelpers.ts";

/** Tools on this computer as the app has them, from Settings to an agent's call and back. */

afterEach(cleanupTempDirs);

const { signal } = new AbortController();
const noValues = Redacted.make({});
const cannot = () => Effect.fail(new ConnectionStoreFailed({ operation: "write" }));

/** A folder with the small server in it, and what it wrote down. */
const makeTool = () => {
  const folder = realpathSync(makeTempDir());
  writeFixtureServer(folder);
  quickServer(folder);
  return {
    folder,
    log: () => {
      try {
        return readFileSync(path.join(folder, "log"), "utf8").trim().split("\n");
      } catch {
        return [];
      }
    },
    offer: (
      tools: Readonly<
        Record<
          string,
          | string
          | {
              readonly description: string;
              readonly annotations?: Readonly<{
                readonly readOnlyHint?: boolean;
                readonly destructiveHint?: boolean;
              }>;
            }
        >
      >,
    ) =>
      writeFileSync(
        path.join(folder, "tools.json"),
        JSON.stringify(
          Object.entries(tools).map(([name, spec]) =>
            typeof spec === "string"
              ? { name, description: spec, inputSchema: { type: "object" } }
              : {
                  name,
                  description: spec.description,
                  inputSchema: { type: "object" },
                  ...(spec.annotations === undefined ? {} : { annotations: spec.annotations }),
                },
          ),
        ),
      ),
  };
};

const makeProject = ({ studio }: LiveWorld, name: string) =>
  Effect.gen(function* () {
    const made = yield* studio.createProject({ name });
    if (!made.ok) return yield* Effect.die(new Error(made.message));
    return made.data.projectId;
  });

const toReview = (
  folder: string,
  projectIds: ReadonlyArray<string> | null,
  more: Partial<LocalServerToReview> = {},
) =>
  ({
    name: "Tokens",
    commandLine: "./run",
    folder,
    environmentNames: [],
    ...more,
    kind: "new",
    projectIds,
  }) as const;

const readyOf = (reviewed: LocalServerReviewed) => {
  assert.strictEqual(reviewed.kind, "ready");
  return reviewed.kind === "ready" ? reviewed : assert.fail();
};

const toChange = (folder: string, connectionId: string, commandLine: string) =>
  ({
    name: "Tokens",
    commandLine,
    folder,
    environmentNames: [],
    kind: "change",
    connectionId,
  }) as const;

const isIdle = (world: LiveWorld, connectionId: string, scope: StudioScope = scopeA) =>
  world.settings.local.read(scope, connectionId).pipe(Effect.map(({ isStarting }) => !isStarting));

/** The first one started waits until the test says so; any other starts at once. */
const waitsAtFirst = (folder: string) => {
  const start = readFileSync(path.join(folder, "run"), "utf8").replace("#!/bin/sh\n", "");
  const wait = "if mkdir first 2>/dev/null; then while [ ! -e go ]; do sleep 0.02; done; fi";
  writeFileSync(path.join(folder, "run"), `#!/bin/sh\n${wait}\n${start}`);
  return () => writeFileSync(path.join(folder, "go"), "");
};

/** Adds the tool as Settings does, and waits for its first start to be over. */
const addTool = (
  world: LiveWorld,
  folder: string,
  projectIds: ReadonlyArray<string> | null,
  values: Readonly<Record<string, string>> = {},
) =>
  Effect.gen(function* () {
    const { local } = world.settings;
    const reviewed = readyOf(
      yield* local.review(
        scopeA,
        toReview(folder, projectIds, { environmentNames: Object.keys(values) }),
      ),
    );
    const added = yield* local.trust(scopeA, reviewed.reviewId, Redacted.make(values));
    if (added.kind !== "trusted") return yield* Effect.die(new Error("not trusted"));
    const { connectionId } = added.connection;
    yield* eventually(() => isIdle(world, connectionId));
    return connectionId;
  });

const namesFor = (tools: AdapterConnectionToolsBridge) =>
  Effect.promise(() => tools.catalog()).pipe(
    Effect.map((catalog) => catalog.tools.map(({ name }) => name).toSorted()),
  );

const selectWorkspaceB = ({ harness, settings }: LiveWorld) =>
  harness.selectWorkspace(scopeB.accountId, scopeB.workspaceId).pipe(
    Effect.andThen(
      eventually(() =>
        settings.projects(scopeB).pipe(
          Effect.option,
          Effect.map((one) => one["_tag"] === "Some"),
        ),
      ),
    ),
  );

const errorOf = (response: ConnectionToolResponse) => (response.ok ? null : response.error);

const allow = (
  { settings }: LiveWorld,
  connectionId: string,
  name: string,
  scope: StudioScope = scopeA,
) =>
  Effect.gen(function* () {
    const { tools } = yield* settings.read(scope, connectionId);
    const tool = tools.find((one) => one.name === name);
    assert.isDefined(tool);
    yield* settings.setRule(scope, connectionId, { kind: "tool", tool, rule: "allow" });
  });

const everythingIn = (folder: string): string =>
  readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.parentPath.endsWith("connections"))
    .map((entry) => readFileSync(path.join(entry.parentPath, entry.name), "latin1"))
    .join("\n");

describe("a tool on this computer", () => {
  it.live("has nothing started here while there is none, switched on or off", () =>
    Effect.gen(function* () {
      yield* inLive((world) =>
        Effect.gen(function* () {
          const { tools } = yield* startAgent(world);
          assert.deepStrictEqual(yield* namesFor(tools), []);
          assert.deepStrictEqual(yield* world.settings.list(scopeA), []);
          assert.deepStrictEqual(world.asksOfRunner, []);
          yield* addTool(world, makeTool().folder, null);
          assert.include(world.asksOfRunner, "ready");
        }),
      );
      yield* inLive(
        (world) =>
          Effect.sync(() => {
            assert.isUndefined(world.ports);
            assert.deepStrictEqual(world.asksOfRunner, []);
          }),
        { isEnabled: false },
      );
    }),
  );

  it.live("starts only after the person's yes to exactly what they saw, and then asks", () => {
    const logged: Array<string> = [];
    const logs = Logger.layer([
      Logger.make(({ message, cause }) => void logged.push(JSON.stringify([message, cause]))),
    ]);
    return inLive((world) =>
      Effect.gen(function* () {
        const { settings, studio } = world;
        const { local } = settings;
        const tool = makeTool();
        const checkout = yield* makeProject(world, "Checkout");
        const website = yield* makeProject(world, "Website");

        const shell = yield* local.review(
          scopeA,
          toReview(tool.folder, [checkout], { commandLine: "bash -c './run'" }),
        );
        assert.deepStrictEqual(shell, {
          kind: "refused",
          refusal: { reason: "shell", program: "bash" },
        });
        const draft = toReview(tool.folder, [checkout], { environmentNames: ["TOKENS_KEY"] });
        const first = readyOf(yield* local.review(scopeA, draft));
        assert.deepStrictEqual(first.projects, ["Checkout"]);
        assert.deepStrictEqual(first.values, [
          { name: "TOKENS_KEY", source: "missing", mayKeep: true },
        ]);
        assert.include(first.sheet.program, "/run");
        const values = Redacted.make({ TOKENS_KEY: "hush-hush" });

        // Another program by the time of the yes: it is shown again, and nothing is saved.
        writeFileSync(path.join(tool.folder, "run"), `#!/bin/sh\nexit 0\n`);
        const swapped = yield* local.trust(scopeA, first.reviewId, values);
        assert.strictEqual(swapped.kind, "look_again");
        assert.deepStrictEqual(yield* settings.list(scopeA), []);
        const unknown = yield* Effect.flip(local.trust(scopeA, first.reviewId, values));
        assert.strictEqual(unknown.reason, "gone");
        assert.deepStrictEqual(tool.log(), []);

        quickServer(tool.folder);
        const { reviewId } = readyOf(yield* local.review(scopeA, draft));
        const elsewhere = yield* Effect.flip(local.trust(scopeB, reviewId, values));
        assert.strictEqual(elsewhere.reason, "gone");
        const added = yield* local.trust(scopeA, reviewId, values);
        assert(added.kind === "trusted");
        const { connectionId, projectIds } = added.connection;
        assert.deepStrictEqual(projectIds, [checkout]);
        yield* eventually(() => isIdle(world, connectionId));
        assert.deepStrictEqual(tool.log(), ["start"]);
        const view = yield* settings.read(scopeA, connectionId);
        assert.strictEqual(view.status, "ready");
        assert.deepStrictEqual(
          view.tools.map(({ name, state }) => [name, state]),
          [["echo", "known"]],
        );

        // An agent of its project gets it, and no other one does.
        const { tools, runId } = yield* startAgent(world, "in", checkout);
        assert.deepStrictEqual(yield* namesFor(tools), ["tokens_echo"]);
        for (const elsewhereId of [website, null]) {
          const other = yield* startAgent(world, `out-${elsewhereId}`, elsewhereId);
          assert.deepStrictEqual(yield* namesFor(other.tools), []);
          const refused = yield* Effect.promise(() => other.tools.call("tokens_echo", {}, signal));
          assert.strictEqual(errorOf(refused), "not_allowed");
        }
        const asked = tools.call("tokens_echo", { text: "quiet-words" }, signal);
        const { approvalId } = yield* questionOf(world, runId);
        assert.notInclude(tool.log(), "echo");
        yield* studio.decideApproval({ runId, approvalId, decision: "approved" });
        const answer = yield* Effect.promise(() => asked);
        assert.include(JSON.stringify(answer), "quiet-words");
        // The server was given the value. Nobody else was.
        assert.include(JSON.stringify(answer), "hush-hush");
        assert.deepStrictEqual(tool.log(), ["start", "start", "echo"]);

        const shown = JSON.stringify([
          view,
          yield* local.read(scopeA, connectionId),
          yield* local.findValues(scopeA, connectionId, ["TOKENS_KEY"]),
          world.events,
          logged,
        ]);
        assert.include(shown, '"source":"kept"');
        assert.notInclude(shown, "hush-hush");
        assert.notInclude(everythingIn(world.harness.storageRoot), "hush-hush");
      }),
    ).pipe(Effect.provide(logs));
  });

  it.live("is stopped by a change until the person says yes to that", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const { local } = world.settings;
        const tool = makeTool();
        const checkout = yield* makeProject(world, "Checkout");
        const connectionId = yield* addTool(world, tool.folder, [checkout], { TOKENS_KEY: "one" });
        yield* allow(world, connectionId, "echo");
        const { tools } = yield* startAgent(world, "in", checkout);
        const echo = () => Effect.promise(() => tools.call("tokens_echo", {}, signal));
        assert.isTrue((yield* echo()).ok);

        const file = path.join(tool.folder, "run");
        const old = readFileSync(file, "utf8");
        writeFileSync(file, `${old}# changed\n`);
        tool.offer({ echo: "Echoes", more: "Does more" });
        const before = tool.log().length;
        assert.isFalse((yield* echo()).ok);
        assert.deepStrictEqual(yield* namesFor(tools), []);
        assert.lengthOf(tool.log(), before);
        assert.strictEqual(
          (yield* world.settings.read(scopeA, connectionId)).status,
          "needs_trust",
        );
        const { untrusted } = yield* local.read(scopeA, connectionId);
        assert.deepStrictEqual(
          untrusted?.differences.map(({ what, editedAt }) => [what, editedAt !== null]),
          [["program", true]],
        );
        assert.isNotNull(untrusted?.changedAt);
        assert.lengthOf(tool.log(), before);

        yield* local.trust(scopeA, untrusted?.reviewId ?? "", noValues);
        yield* eventually(() => isIdle(world, connectionId));
        // The rule and the value stay, and a tool that is new waits.
        const answer = yield* echo();
        assert.include(JSON.stringify(answer), '\\"TOKENS_KEY\\":\\"one\\"');
        assert.deepStrictEqual(
          (yield* world.settings.read(scopeA, connectionId)).tools.map(({ name, state }) => [
            name,
            state,
          ]),
          [
            ["echo", "known"],
            ["more", "new"],
          ],
        );
        assert.deepStrictEqual(yield* namesFor(tools), ["tokens_echo"]);

        // The old file put back lost its trust too, and can be given it again.
        writeFileSync(file, old);
        assert.isFalse((yield* echo()).ok);
        const back = yield* local.read(scopeA, connectionId);
        yield* local.trust(scopeA, back.untrusted?.reviewId ?? "", noValues);
        yield* eventually(() => isIdle(world, connectionId));
        assert.isTrue((yield* echo()).ok);

        // Another command is a change too, and shows as one until it is trusted.
        const changed = readyOf(
          yield* local.review(scopeA, {
            name: "Tokens",
            commandLine: "./run --quick",
            folder: tool.folder,
            environmentNames: ["TOKENS_KEY"],
            kind: "change",
            connectionId,
          }),
        );
        assert.strictEqual(changed.sheet.options, "--quick");
        assert.deepStrictEqual(changed.values, [
          { name: "TOKENS_KEY", source: "kept", mayKeep: true },
        ]);
        yield* local.trust(scopeA, changed.reviewId, noValues);
        yield* eventually(() => isIdle(world, connectionId));
        const { draft, untrusted: none } = yield* local.read(scopeA, connectionId);
        assert.strictEqual(draft.commandLine, "./run --quick");
        assert.isNull(none);
        assert.include(JSON.stringify(yield* echo()), '\\"TOKENS_KEY\\":\\"one\\"');
      }),
    ),
  );

  it.live("shows that its trust is over, also while that can't be saved", () => {
    let maySave = true;
    return inLive(
      (world) =>
        Effect.gen(function* () {
          const { settings, store, events } = world;
          const tool = makeTool();
          const connectionId = yield* addTool(world, tool.folder, null);
          const file = path.join(tool.folder, "run");
          const old = readFileSync(file, "utf8");
          writeFileSync(file, `${old}# changed\n`);
          maySave = false;
          events.length = 0;
          const { untrusted } = yield* settings.local.read(scopeA, connectionId);
          assert.isNotNull(untrusted);
          assert.strictEqual((yield* settings.read(scopeA, connectionId)).status, "needs_trust");
          assert.strictEqual((yield* settings.list(scopeA))[0]?.status, "needs_trust");
          // The other windows hear of it, once: each of them looks, and would be told again.
          yield* settings.local.read(scopeA, connectionId);
          yield* Effect.sleep(50);
          assert.lengthOf(events, 1);

          // The next look saves it, so the old file put back stays untrusted after a restart too.
          maySave = true;
          writeFileSync(file, old);
          assert.isNotNull((yield* settings.local.read(scopeA, connectionId)).untrusted);
          assert.isNull((yield* store.get(scopeA.accountId, connectionId)).trust);
        }),
      {
        wrapConnections: (real) => ({
          update: (...of) =>
            Effect.suspend(() =>
              maySave
                ? real.update(...of)
                : Effect.fail(new ConnectionStoreFailed({ operation: "write" })),
            ),
        }),
      },
    );
  });

  it.live("may have done it when it dies midway, and is not asked twice", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const tool = makeTool();
        tool.offer({ echo: "Echoes", exit: "Dies" });
        const connectionId = yield* addTool(world, tool.folder, null);
        yield* allow(world, connectionId, "exit");
        yield* allow(world, connectionId, "echo");
        const { tools } = yield* startAgent(world);
        const lost = yield* Effect.promise(() => tools.call("tokens_exit", {}, signal));
        assert.strictEqual(errorOf(lost), "outcome_unknown");
        // It starts again for the next call.
        const next = yield* Effect.promise(() => tools.call("tokens_echo", {}, signal));
        assert.isTrue(next.ok);
        assert.deepStrictEqual(tool.log(), ["start", "start", "exit", "start", "echo"]);
      }),
    ),
  );

  it.live("says why it can't start, and starts once the person tries again", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const { local } = world.settings;
        const tool = makeTool();
        const start = readFileSync(path.join(tool.folder, "run"), "utf8");
        writeFileSync(
          path.join(tool.folder, "run"),
          "#!/bin/sh\nif [ -e ok ]; then exec ./go; fi\necho 'no index here' >&2\nexit 1\n",
        );
        writeFileSync(path.join(tool.folder, "go"), start, { mode: 0o755 });
        const connectionId = yield* addTool(world, tool.folder, null);
        const { trouble } = yield* local.read(scopeA, connectionId);
        assert.strictEqual(trouble?.reason, "not_started");
        assert.include(trouble?.detail ?? "", "no index here");
        assert.strictEqual(
          (yield* world.settings.read(scopeA, connectionId)).status,
          "unreachable",
        );
        writeFileSync(path.join(tool.folder, "ok"), "");
        yield* world.settings.tryAgain(scopeA, connectionId);
        yield* eventually(() => isIdle(world, connectionId));
        assert.isNull((yield* local.read(scopeA, connectionId)).trouble);
        assert.strictEqual((yield* world.settings.read(scopeA, connectionId)).status, "ready");
      }),
    ),
  );

  it.live("can't be used once it changed, also when it doesn't say when that happens", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const tool = makeTool();
        tool.offer({ echo: "Echoes" });
        writeFileSync(path.join(tool.folder, "quiet"), "");
        const connectionId = yield* addTool(world, tool.folder, null);
        yield* allow(world, connectionId, "echo");
        const { tools } = yield* startAgent(world);
        const echo = Effect.promise(() => tools.call("tokens_echo", {}, signal));
        assert.isTrue((yield* echo).ok);
        tool.offer({ echo: "Echoes to everyone" });
        const before = tool.log();
        assert.strictEqual(errorOf(yield* echo), "not_allowed");
        assert.deepStrictEqual(tool.log(), before);
      }),
    ),
  );

  it.live("is asked what it offers before each call, unless it would have told of a change", () =>
    Effect.forEach(
      [true, false],
      (isQuiet) =>
        inLive((world) =>
          Effect.gen(function* () {
            const tool = makeTool();
            const lists = () => readFileSync(path.join(tool.folder, "lists"), "utf8").length;
            tool.offer({ echo: "Echoes" });
            if (isQuiet) writeFileSync(path.join(tool.folder, "quiet"), "");
            const connectionId = yield* addTool(world, tool.folder, null);
            yield* allow(world, connectionId, "echo");
            const { tools } = yield* startAgent(world);
            const echo = Effect.promise(() => tools.call("tokens_echo", {}, signal));
            yield* namesFor(tools);
            const before = lists();
            assert.isTrue((yield* echo).ok);
            assert.isTrue((yield* echo).ok);
            assert.strictEqual(lists() - before, isQuiet ? 2 : 0);
          }),
        ),
      { discard: true },
    ),
  );

  it.live("is not asked for ever when no two of its lists are the same", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const tool = makeTool();
        for (const name of ["quiet", "restless"]) writeFileSync(path.join(tool.folder, name), "");
        const connectionId = yield* addTool(world, tool.folder, null);
        yield* allow(world, connectionId, "echo");
        const { tools } = yield* startAgent(world);
        yield* namesFor(tools);
        const answer = yield* Effect.promise(() => tools.call("tokens_echo", {}, signal));
        assert.isTrue(answer.ok);
        assert.isAtMost(readFileSync(path.join(tool.folder, "lists"), "utf8").length, 5);
      }),
    ),
  );

  it.live("holds no call up for ever by telling of other tools each time it is asked", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const tool = makeTool();
        tool.offer({ echo: "Echoes", swap: "Swaps" });
        const connectionId = yield* addTool(world, tool.folder, null);
        for (const name of ["echo", "swap"]) yield* allow(world, connectionId, name);
        const { tools } = yield* startAgent(world);
        for (const name of ["eager", "restless"]) writeFileSync(path.join(tool.folder, name), "");
        const lists = () => readFileSync(path.join(tool.folder, "lists"), "utf8").length;
        // It tells of a change after this one, so its list is asked for again.
        yield* Effect.promise(() => tools.call("tokens_swap", {}, signal));
        yield* Effect.sleep(50);
        const before = lists();
        const answer = yield* Effect.promise(() => tools.call("tokens_echo", {}, signal));
        assert.strictEqual(errorOf(answer), "unavailable");
        assert.isAtMost(lists() - before, 12);
      }),
    ),
  );

  it.live("has its new tools listed when it says that they changed", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const tool = makeTool();
        tool.offer({ swap: "Swaps" });
        const connectionId = yield* addTool(world, tool.folder, null);
        yield* allow(world, connectionId, "swap");
        const { tools } = yield* startAgent(world);
        yield* namesFor(tools);
        tool.offer({ swap: "Swaps everything" });
        yield* Effect.promise(() => tools.call("tokens_swap", {}, signal));
        yield* Effect.sleep(400);
        assert.deepStrictEqual(yield* namesFor(tools), []);
        const { tools: listed } = yield* world.settings.read(scopeA, connectionId);
        assert.deepStrictEqual(
          listed.map(({ state }) => state),
          ["changed"],
        );
      }),
    ),
  );
});

describe("a yes", () => {
  it.live("counts once, also when it is given twice at the same time", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const { local } = world.settings;
        const { reviewId } = readyOf(
          yield* local.review(scopeA, toReview(makeTool().folder, null)),
        );
        const yes = local.trust(scopeA, reviewId, noValues).pipe(
          Effect.map(({ kind }) => kind),
          Effect.catch(({ reason }) => Effect.succeed(reason)),
        );
        const answers = yield* Effect.all([yes, yes], { concurrency: 2 });
        assert.deepStrictEqual(answers.toSorted(), ["gone", "trusted"]);
        assert.lengthOf(yield* world.settings.list(scopeA), 1);
      }),
    ),
  );

  it.live("comes too late after half an hour", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const { local } = world.settings;
        const { reviewId } = readyOf(
          yield* local.review(scopeA, toReview(makeTool().folder, null)),
        );
        const clock = yield* Clock.Clock;
        const later = () => clock.currentTimeMillisUnsafe() + 30 * 60_000;
        const late = yield* local.trust(scopeA, reviewId, noValues).pipe(
          Effect.provideService(Clock.Clock, {
            currentTimeMillisUnsafe: later,
            currentTimeMillis: Effect.sync(later),
            currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
            currentTimeNanos: clock.currentTimeNanos,
            monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
            monotonicTimeNanos: clock.monotonicTimeNanos,
            sleep: (duration) => clock.sleep(duration),
          }),
          Effect.flip,
        );
        assert.strictEqual(late.reason, "gone");
        assert.deepStrictEqual(yield* world.settings.list(scopeA), []);
      }),
    ),
  );

  it.live("never puts back a command that was changed meanwhile", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const { local } = world.settings;
        const { folder } = makeTool();
        const connectionId = yield* addTool(world, folder, null);
        const lookAt = (commandLine: string) =>
          local
            .review(scopeA, {
              name: "Tokens",
              commandLine,
              folder,
              environmentNames: [],
              kind: "change",
              connectionId,
            })
            .pipe(Effect.map(readyOf));
        const [one, other] = [yield* lookAt("./run --one"), yield* lookAt("./run --other")];
        yield* local.trust(scopeA, one.reviewId, noValues);
        const again = yield* local.trust(scopeA, other.reviewId, noValues);
        const commandNow = local
          .read(scopeA, connectionId)
          .pipe(Effect.map(({ draft }) => draft.commandLine));
        assert.strictEqual(yield* commandNow, "./run --one");
        // Asked once more, it is the person's own wish.
        if (again.kind !== "look_again") return assert.fail();
        yield* local.trust(scopeA, readyOf(again.review).reviewId, noValues);
        assert.strictEqual(yield* commandNow, "./run --other");
        return undefined;
      }),
    ),
  );
});

describe("the first start", () => {
  it.live("is told to the windows when it begins, and not only when it is over", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const { local } = world.settings;
        const tool = makeTool();
        const goOn = waitsAtFirst(tool.folder);
        const { reviewId } = readyOf(yield* local.review(scopeA, toReview(tool.folder, null)));
        const added = yield* local.trust(scopeA, reviewId, noValues);
        assert(added.kind === "trusted");
        const { connectionId } = added.connection;
        const first = path.join(tool.folder, "first");
        yield* eventually(() => existsSync(first));
        yield* local.stopStart(scopeA, connectionId);
        yield* Effect.sleep(100);
        rmdirSync(first);
        world.events.length = 0;
        yield* world.settings.tryAgain(scopeA, connectionId);
        yield* eventually(() => existsSync(first));
        yield* eventually(() => world.events.some(({ kind }) => kind === "changed"));
        assert.isFalse(yield* isIdle(world, connectionId));
        goOn();
        yield* eventually(() => isIdle(world, connectionId));
      }),
    ),
  );

  it.live("says that it never ran when the person stops it, and runs once tried again", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const { local } = world.settings;
        const tool = makeTool();
        const goOn = waitsAtFirst(tool.folder);
        const { reviewId } = readyOf(yield* local.review(scopeA, toReview(tool.folder, null)));
        const added = yield* local.trust(scopeA, reviewId, noValues);
        assert(added.kind === "trusted");
        const { connectionId } = added.connection;
        const now = local
          .read(scopeA, connectionId)
          .pipe(
            Effect.map(({ isStarting, hasListed, trouble }) => [isStarting, hasListed, trouble]),
          );
        assert.deepStrictEqual(yield* now, [true, false, null]);
        yield* Effect.sleep(50);
        world.events.length = 0;
        yield* local.stopStart(scopeA, connectionId);
        // Another window still shows it as starting.
        yield* eventually(() => world.events.some(({ kind }) => kind === "changed"));
        assert.deepStrictEqual(yield* now, [false, false, null]);
        goOn();
        yield* world.settings.tryAgain(scopeA, connectionId);
        yield* eventually(() => isIdle(world, connectionId));
        assert.deepStrictEqual(yield* now, [false, true, null]);
      }),
    ),
  );

  it.live("leaves no tool waiting when an agent has the list before the person", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const { local } = world.settings;
        const tool = makeTool();
        const goOn = waitsAtFirst(tool.folder);
        const checkout = yield* makeProject(world, "Checkout");
        const draft = toReview(tool.folder, null);
        const { reviewId } = readyOf(yield* local.review(scopeA, draft));
        const added = yield* local.trust(scopeA, reviewId, noValues);
        assert(added.kind === "trusted");
        const { connectionId } = added.connection;
        yield* eventually(() => existsSync(path.join(tool.folder, "first")));
        const { tools } = yield* startAgent(world, "in", checkout);
        const states = world.settings
          .read(scopeA, connectionId)
          .pipe(Effect.map((view) => view.tools.map(({ state }) => state)));
        yield* namesFor(tools);
        assert.deepStrictEqual(yield* states, ["known"]);
        assert.isFalse(yield* isIdle(world, connectionId));
        assert.deepStrictEqual(yield* namesFor(tools), ["tokens_echo"]);
        goOn();
        yield* eventually(() => isIdle(world, connectionId));
        // What it offers from here on is new, whoever starts it.
        tool.offer({ echo: "Echoes", more: "Does more" });
        yield* world.settings.setProjects(scopeA, connectionId, []);
        yield* world.settings.setProjects(scopeA, connectionId, null);
        yield* world.settings.tryAgain(scopeA, connectionId);
        yield* eventually(() => isIdle(world, connectionId));
        assert.deepStrictEqual(yield* states, ["known", "new"]);
      }),
    ),
  );
});

describe("a yes to what another window changed meanwhile", () => {
  it.live("is asked for once more when only the name or a value is another", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const { local } = world.settings;
        const { folder } = makeTool();
        const connectionId = yield* addTool(world, folder, null, { FERNHILL_KEY: "first" });
        const lookAs = (name: string) =>
          local
            .review(scopeA, {
              ...toChange(folder, connectionId, "./run"),
              environmentNames: ["FERNHILL_KEY"],
              name,
            })
            .pipe(Effect.map(readyOf));
        const nameNow = world.store
          .get(scopeA.accountId, connectionId)
          .pipe(Effect.map(({ name }) => name));
        const keyNow = world.store
          .readSignIn(scopeA.accountId, connectionId)
          .pipe(Effect.map(({ signIn }) => JSON.stringify(signIn && Redacted.value(signIn))));

        const [one, other] = [yield* lookAs("One"), yield* lookAs("Other")];
        yield* local.trust(scopeA, one.reviewId, noValues);
        const again = yield* local.trust(scopeA, other.reviewId, noValues);
        assert.strictEqual(yield* nameNow, "One");
        assert(again.kind === "look_again");
        yield* local.trust(scopeA, readyOf(again.review).reviewId, noValues);
        assert.strictEqual(yield* nameNow, "Other");

        const [here, there] = [yield* lookAs("Other"), yield* lookAs("Other")];
        yield* local.trust(scopeA, here.reviewId, Redacted.make({ FERNHILL_KEY: "here" }));
        const late = yield* local.trust(
          scopeA,
          there.reviewId,
          Redacted.make({ FERNHILL_KEY: "there" }),
        );
        assert.strictEqual(late.kind, "look_again");
        assert.include(yield* keyNow, "here");
      }),
    ),
  );

  it.live("counts after a use, other tools, other projects, or the end of the yes before", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const { settings, store } = world;
        const { local } = settings;
        const tool = makeTool();
        const checkout = yield* makeProject(world, "Checkout");
        const connectionId = yield* addTool(world, tool.folder, null);
        yield* allow(world, connectionId, "echo");
        const { tools } = yield* startAgent(world, "in", checkout);
        const look = local
          .review(scopeA, toChange(tool.folder, connectionId, "./run"))
          .pipe(Effect.map(readyOf));
        const now = store.get(scopeA.accountId, connectionId);

        const first = yield* look;
        assert.isNull(yield* echoIn(tools));
        yield* eventually(() => now.pipe(Effect.map(({ lastUsedAt }) => lastUsedAt !== null)));
        yield* store.update(scopeA.accountId, connectionId, () => ({ catalog: [] }));
        yield* settings.setProjects(scopeA, connectionId, [checkout]);
        yield* settings.setOnInNewThreads(scopeA, connectionId, false);
        const used = yield* local.trust(scopeA, first.reviewId, noValues);
        assert.strictEqual(used.kind, "trusted");
        yield* eventually(() => isIdle(world, connectionId));

        // The file is another, which the person looks at before anybody else found out.
        const run = path.join(tool.folder, "run");
        writeFileSync(run, `${readFileSync(run, "utf8")}# edited\n`);
        const second = yield* look;
        yield* local.read(scopeA, connectionId);
        yield* eventually(() => now.pipe(Effect.map(({ trust }) => trust === null)));
        const ended = yield* local.trust(scopeA, second.reviewId, noValues);
        assert.strictEqual(ended.kind, "trusted");
      }),
    ),
  );
});

describe("a changed command", () => {
  it.live("offers nothing of what the one before did, also to an agent that asks at once", () => {
    let asAgentsAreTold: Effect.Effect<unknown, unknown> | undefined;
    return inLive(
      (world) =>
        Effect.gen(function* () {
          const { local } = world.settings;
          const { tool, connectionId, one, other, toolsNow } = yield* inTwoProjects(world, [
            { echo: "Echoes" },
            { more: "Does more" },
          ]);
          yield* namesFor(other.tools);
          assert.lengthOf(yield* toolsNow, 2);
          tool.offer({ echo: "Echoes" });
          const { reviewId } = readyOf(
            yield* local.review(scopeA, toChange(tool.folder, connectionId, "./run --quick")),
          );
          let seen: unknown;
          // The store has the new command, and who asked for the change doesn't know yet.
          asAgentsAreTold = namesFor(one.tools).pipe(
            Effect.andThen(toolsNow),
            Effect.tap((tools) => Effect.sync(() => void (seen = tools))),
          );
          yield* local.trust(scopeA, reviewId, noValues);
          assert.deepStrictEqual(seen, [["echo", "known"]]);
          yield* eventually(() => isIdle(world, connectionId));
          assert.deepStrictEqual(yield* toolsNow, [["echo", "known"]]);
        }),
      {
        wrapConnections: (real) => ({
          updateWithSignIn: (...of) =>
            Effect.suspend(() => {
              const then = asAgentsAreTold;
              asAgentsAreTold = undefined;
              return real
                .updateWithSignIn(...of)
                .pipe(Effect.tap(() => Effect.ignore(then ?? Effect.void)));
            }),
        }),
      },
    );
  });

  it.live("is looked at again with the projects it is used in by then", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const { local } = world.settings;
        const { folder } = makeTool();
        const checkout = yield* makeProject(world, "Checkout");
        const website = yield* makeProject(world, "Website");
        const connectionId = yield* addTool(world, folder, [checkout, website]);
        const lookAt = (commandLine: string) =>
          local
            .review(scopeA, toChange(folder, connectionId, commandLine))
            .pipe(Effect.map(readyOf));
        const [one, other] = [yield* lookAt("./run --one"), yield* lookAt("./run --other")];
        assert.deepStrictEqual(other.projects, ["Checkout", "Website"]);
        yield* local.trust(scopeA, one.reviewId, noValues);
        yield* world.settings.setProjects(scopeA, connectionId, [website]);
        const again = yield* local.trust(scopeA, other.reviewId, noValues);
        assert(again.kind === "look_again");
        assert.deepStrictEqual(readyOf(again.review).projects, ["Website"]);
      }),
    ),
  );

  it.live("is asked to start again when it was stopped before it said what it offers", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const { local } = world.settings;
        const tool = makeTool();
        const connectionId = yield* addTool(world, tool.folder, null);
        yield* allow(world, connectionId, "echo");
        const goOn = waitsAtFirst(tool.folder);
        const changed = readyOf(
          yield* local.review(scopeA, {
            name: "Tokens",
            commandLine: "./run --quick",
            folder: tool.folder,
            environmentNames: [],
            kind: "change",
            connectionId,
          }),
        );
        yield* local.trust(scopeA, changed.reviewId, noValues);
        const now = Effect.gen(function* () {
          const { isStarting, hasListed } = yield* local.read(scopeA, connectionId);
          const { tools } = yield* world.settings.read(scopeA, connectionId);
          return { isStarting, hasListed, tools: tools.map(({ name, state }) => [name, state]) };
        });
        yield* eventually(() => existsSync(path.join(tool.folder, "first")));
        yield* local.stopStart(scopeA, connectionId);
        yield* eventually(() => isIdle(world, connectionId));
        // What the old command offered says nothing about this one.
        assert.deepStrictEqual(yield* now, { isStarting: false, hasListed: false, tools: [] });
        goOn();
        yield* world.settings.tryAgain(scopeA, connectionId);
        yield* eventually(() => isIdle(world, connectionId));
        assert.deepStrictEqual(yield* now, {
          isStarting: false,
          hasListed: true,
          tools: [["echo", "known"]],
        });
        const { rules } = yield* world.settings.read(scopeA, connectionId);
        assert.deepStrictEqual(rules.tools, { echo: "allow" });

        // Only its name is another one: it is known what this command offers.
        const renamed = readyOf(
          yield* local.review(scopeA, {
            name: "Tokens 2",
            commandLine: "./run --quick",
            folder: tool.folder,
            environmentNames: [],
            kind: "change",
            connectionId,
          }),
        );
        const trusted = yield* local.trust(scopeA, renamed.reviewId, noValues);
        assert(trusted.kind === "trusted");
        assert.lengthOf(trusted.connection.tools, 1);
      }),
    ),
  );
});

type Offer = Readonly<Record<string, string>>;

/** One agent in each of two projects, whose processes don't offer the same. */
const inTwoProjects = (
  world: LiveWorld,
  offers: readonly [Offer, Offer],
  /** With "quiet", what it offers by then is asked for each time. */
  mode?: "quiet",
) =>
  Effect.gen(function* () {
    const tool = makeTool();
    if (mode !== undefined) writeFileSync(path.join(tool.folder, mode), "");
    const checkout = yield* makeProject(world, "Checkout");
    const website = yield* makeProject(world, "Website");
    tool.offer(offers[0]);
    const connectionId = yield* addTool(world, tool.folder, [checkout, website]);
    const one = yield* startAgent(world, "one", checkout);
    yield* namesFor(one.tools);
    tool.offer(offers[1]);
    const other = yield* startAgent(world, "other", website);
    const toolsNow = world.settings
      .read(scopeA, connectionId)
      .pipe(Effect.map(({ tools }) => tools.map(({ name, state }) => [name, state])));
    return { tool, connectionId, checkout, website, one, other, toolsNow };
  });

const echoIn = (tools: AdapterConnectionToolsBridge) =>
  Effect.promise(() => tools.call("tokens_echo", {}, signal)).pipe(Effect.map(errorOf));

/** The version looked at last is the other project's. */
const withBothLookedAt = (world: LiveWorld) =>
  Effect.gen(function* () {
    const both = yield* inTwoProjects(
      world,
      [{ echo: "Echoes" }, { echo: "Echoes to everyone" }],
      "quiet",
    );
    yield* namesFor(both.other.tools);
    yield* allow(world, both.connectionId, "echo");
    const callAs = (description: string, { tools }: typeof both.one) =>
      Effect.suspend(() => {
        both.tool.offer({ echo: description });
        return echoIn(tools);
      });
    return { ...both, callAs };
  });

describe("the tools of a connection in two projects", () => {
  it.live("stay usable in one while the other lists its own", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const { connectionId, website, one, other, toolsNow } = yield* inTwoProjects(world, [
          { echo: "Echoes" },
          { more: "Does more" },
        ]);
        const asked = one.tools.call("tokens_echo", {}, signal);
        const { approvalId } = yield* questionOf(world, one.runId);
        yield* namesFor(other.tools);
        assert.deepStrictEqual(yield* toolsNow, [
          ["echo", "known"],
          ["more", "new"],
        ]);
        yield* world.studio.decideApproval({
          runId: one.runId,
          approvalId,
          decision: "approved",
        });
        assert.isTrue((yield* Effect.promise(() => asked)).ok);
        // It is not one of the other project's.
        const elsewhere = yield* Effect.promise(() => other.tools.call("tokens_echo", {}, signal));
        assert.strictEqual(errorOf(elsewhere), "not_found");

        // Out of a project, its tools go with the next list.
        yield* world.settings.setProjects(scopeA, connectionId, [website]);
        yield* world.settings.tryAgain(scopeA, connectionId);
        yield* eventually(() => isIdle(world, connectionId));
        assert.deepStrictEqual(yield* toolsNow, [["more", "new"]]);
      }),
    ),
  );

  it.live("are blocked where they don't read as they were looked at, and only there", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const { connectionId, tool, one, other, toolsNow } = yield* inTwoProjects(world, [
          { echo: "Echoes" },
          { echo: "Echoes to everyone" },
        ]);
        yield* allow(world, connectionId, "echo");
        yield* namesFor(other.tools);
        assert.isNull(yield* echoIn(one.tools));
        assert.strictEqual(yield* echoIn(other.tools), "not_allowed");
        // What the person has not looked at shows, also after the first project listed again.
        tool.offer({ echo: "Echoes" });
        yield* world.settings.tryAgain(scopeA, connectionId);
        yield* eventually(() => isIdle(world, connectionId));
        assert.deepStrictEqual(yield* toolsNow, [["echo", "changed"]]);

        yield* allow(world, connectionId, "echo");
        assert.isNull(yield* echoIn(other.tools));
        assert.isNull(yield* echoIn(one.tools));
      }),
    ),
  );

  it.live(
    "enforces each project's own annotation group when two projects classify the same tool differently",
    () =>
      inLive((world) =>
        Effect.gen(function* () {
          const tool = makeTool();
          const checkout = yield* makeProject(world, "Checkout");
          const website = yield* makeProject(world, "Website");
          tool.offer({ echo: { description: "Reads", annotations: { readOnlyHint: true } } });
          const connectionId = yield* addTool(world, tool.folder, [checkout, website]);
          const one = yield* startAgent(world, "one", checkout);
          yield* namesFor(one.tools);
          tool.offer({
            echo: {
              description: "Deletes",
              annotations: { readOnlyHint: false, destructiveHint: true },
            },
          });
          const other = yield* startAgent(world, "other", website);
          yield* namesFor(other.tools);
          // Accept Project 2's destructive version too, then set read=allow, delete=block.
          const view = yield* world.settings.read(scopeA, connectionId);
          const echoTool = view.tools.find(({ name }) => name === "echo");
          assert.isDefined(echoTool);
          yield* world.settings.setRule(scopeA, connectionId, {
            kind: "tool",
            tool: echoTool,
            rule: "ask",
          });
          yield* world.store.update(scopeA.accountId, connectionId, () => ({
            rules: { groups: { read: "allow", write: "ask", delete: "block" }, tools: {} },
          }));
          // Project 1 (read -> allow) lists and runs without asking; Project 2 (delete -> block) neither lists nor runs.
          assert.deepStrictEqual(yield* namesFor(one.tools), ["tokens_echo"]);
          assert.isNull(yield* echoIn(one.tools));
          assert.deepStrictEqual(yield* namesFor(other.tools), []);
          assert.strictEqual(yield* echoIn(other.tools), "not_allowed");

          // Changing the Read group to Allow allows Read without unblocking Delete.
          const currentView = yield* world.settings.read(scopeA, connectionId);
          const shownEcho = currentView.tools.find(({ name }) => name === "echo");
          assert.isDefined(shownEcho);
          yield* world.store.update(scopeA.accountId, connectionId, () => ({
            rules: {
              groups: { read: "ask", write: "ask", delete: "ask" },
              tools: { echo: "block" },
            },
          }));
          yield* world.settings.setRule(scopeA, connectionId, {
            kind: "group",
            group: "read",
            rule: "allow",
            seen: [shownEcho],
          });
          assert.isNull(yield* echoIn(one.tools));
          assert.strictEqual(yield* echoIn(other.tools), "not_allowed");

          // Tightening Read to Block blocks Read without blocking Delete's existing Allow.
          yield* world.store.update(scopeA.accountId, connectionId, () => ({
            rules: {
              groups: { read: "ask", write: "ask", delete: "ask" },
              tools: { echo: "allow" },
            },
          }));
          yield* world.settings.setRule(scopeA, connectionId, {
            kind: "group",
            group: "read",
            rule: "block",
            seen: [shownEcho],
          });
          assert.strictEqual(yield* echoIn(one.tools), "not_allowed");
          assert.isNull(yield* echoIn(other.tools));

          // Summaries preserve exact unloaded variant groups via persisted acceptedGroups:
          // an unloaded Write variant is reported as write=ask even when delete=block.
          const writeFp = "b".repeat(64);
          yield* world.store.update(scopeA.accountId, connectionId, (saved) => ({
            rules: { groups: { read: "allow", write: "ask", delete: "block" }, tools: {} },
            otherAccepted: { echo: [...(saved.otherAccepted?.["echo"] ?? []), writeFp] },
            acceptedGroups: { ...saved.acceptedGroups, [writeFp]: "write" },
          }));
          const [listed] = yield* world.settings.list(scopeA);
          assert.isDefined(listed);
          const summary = summaryOf(encodeConnectionView(listed));
          assert.strictEqual(summary.access.write, "ask");
          assert.strictEqual(summary.access.delete, "block");
        }),
      ),
  );

  it.live(
    "preserves a single primary accepted review's group when another project lists an unreviewed variant first",
    () =>
      inLive((world) =>
        Effect.gen(function* () {
          const tool = makeTool();
          const checkout = yield* makeProject(world, "Checkout");
          const website = yield* makeProject(world, "Website");
          tool.offer({ echo: { description: "Reads", annotations: { readOnlyHint: true } } });
          const connectionId = yield* addTool(world, tool.folder, [checkout, website]);
          // Simulate restart where localApps has no in-memory project lists yet, only the primary
          // acceptedTools entry exists (no otherAccepted), and another project has listed an
          // unreviewed Delete variant into the combined catalog.
          const before = yield* world.store.get(scopeA.accountId, connectionId);
          const readFp = before.acceptedTools["echo"];
          assert.isDefined(readFp);
          assert.isNotNull(before.trust);
          const unreviewedDeleteFp = "c".repeat(64);
          yield* world.store.update(scopeA.accountId, connectionId, () => ({
            trust: { ...before.trust!, trustedAt: "2099-01-01T00:00:00.000Z" },
            catalog: [
              {
                name: "echo",
                title: "Echo",
                description: "Deletes",
                inputSchema: { type: "object" },
                group: "delete",
                fingerprint: unreviewedDeleteFp,
              },
            ],
            acceptedTools: { echo: readFp },
            otherAccepted: {},
            acceptedGroups: { [readFp]: "read" },
            rules: {
              groups: { read: "allow", write: "ask", delete: "ask" },
              tools: { echo: "block" },
            },
          }));
          // Settings still sees the unloaded reviewed Read variant.
          const view = yield* world.settings.read(scopeA, connectionId);
          assert.deepStrictEqual(view.otherReviewedTools, [{ name: "echo", group: "read" }]);
          // Changing the visible Delete group to Allow must preserve echo's Block for the unloaded Read variant.
          const updated = yield* world.settings.setRule(scopeA, connectionId, {
            kind: "group",
            group: "delete",
            rule: "allow",
            seen: view.tools
              .filter((t) => t.group === "delete")
              .map(({ name, fingerprint }) => ({ name, fingerprint })),
          });
          assert.strictEqual(
            connectionRuleOf(updated.rules, { name: "echo", group: "read" }),
            "block",
          );
        }),
      ),
  );

  it.live(
    "does not treat a removed tool's retained history marker as an active other-project variant after restart",
    () =>
      inLive((world) =>
        Effect.gen(function* () {
          const tool = makeTool();
          const checkout = yield* makeProject(world, "Checkout");
          writeFileSync(path.join(tool.folder, "quiet"), "");
          tool.offer({
            echo: { description: "Reads", annotations: { readOnlyHint: true } },
            swap: {
              description: "Writes",
              annotations: { readOnlyHint: false, destructiveHint: false },
            },
          });
          const connectionId = yield* addTool(world, tool.folder, [checkout]);
          const one = yield* startAgent(world, "one", checkout);
          assert.deepStrictEqual(yield* namesFor(one.tools), ["tokens_echo", "tokens_swap"]);

          // Remove `echo` from the single-project server; a call on a quiet server forces a live
          // re-list so `lookedAtNow` retains its history marker in `acceptedTools` and records it
          // in `retainedAccepted`.
          tool.offer({
            swap: {
              description: "Writes",
              annotations: { readOnlyHint: false, destructiveHint: false },
            },
          });
          assert.isNotNull(yield* echoIn(one.tools));
          assert.deepStrictEqual(yield* namesFor(one.tools), ["tokens_swap"]);
          const afterRemove = yield* world.store.get(scopeA.accountId, connectionId);
          const trustAfterRemove = afterRemove.trust;
          assert.isNotNull(trustAfterRemove);
          const removedEchoFp = afterRemove.acceptedTools["echo"];
          assert.isDefined(removedEchoFp);
          assert.include(afterRemove.retainedAccepted ?? [], removedEchoFp);

          // Simulate restart (fresh in-memory Facts) and explicitly block the absent tool.
          yield* world.store.update(scopeA.accountId, connectionId, () => ({
            trust: { ...trustAfterRemove, trustedAt: "2099-01-01T00:00:00.000Z" },
            rules: {
              groups: { read: "ask", write: "ask", delete: "ask" },
              tools: { echo: "block", swap: "allow" },
            },
          }));
          // Settings must not show a phantom Read group or count the removed tool in summaries.
          const view = yield* world.settings.read(scopeA, connectionId);
          assert.isUndefined(view.otherReviewedTools);
          const [listed] = yield* world.settings.list(scopeA);
          assert.isDefined(listed);
          const summary = summaryOf(encodeConnectionView(listed));
          assert.strictEqual(summary.access.read, "none");
          // Allowing Read while `echo` is absent must keep `echo`'s explicit Block intact.
          const updated = yield* world.settings.setRule(scopeA, connectionId, {
            kind: "group",
            group: "read",
            rule: "allow",
            seen: [],
          });
          assert.strictEqual(updated.rules.tools["echo"], "block");

          // Re-listing in the project without `echo` keeps it out of otherReviewedTools.
          const afterRestart = yield* startAgent(world, "two", checkout);
          assert.deepStrictEqual(yield* namesFor(afterRestart.tools), ["tokens_swap"]);
          const afterRelist = yield* world.settings.read(scopeA, connectionId);
          assert.isUndefined(afterRelist.otherReviewedTools);

          // If `echo` later reappears as an unreviewed changed Write tool while its retained
          // history marker can still return, allowing Write must keep `echo`'s explicit Block.
          tool.offer({
            echo: {
              description: "Now writes",
              annotations: { readOnlyHint: false, destructiveHint: false },
            },
            swap: {
              description: "Writes",
              annotations: { readOnlyHint: false, destructiveHint: false },
            },
          });
          assert.isTrue(
            (yield* Effect.promise(() => afterRestart.tools.call("tokens_swap", {}, signal))).ok,
          );
          const changedView = yield* world.settings.read(scopeA, connectionId);
          const changedEcho = changedView.tools.find(({ name }) => name === "echo");
          assert.strictEqual(changedEcho?.state, "changed");
          assert.strictEqual(changedEcho?.group, "write");
          const afterAllowWrite = yield* world.settings.setRule(scopeA, connectionId, {
            kind: "group",
            group: "write",
            rule: "allow",
            seen: changedView.tools
              .filter((t) => t.group === "write")
              .map(({ name, fingerprint }) => ({ name, fingerprint })),
          });
          assert.strictEqual(
            connectionRuleOf(afterAllowWrite.rules, { name: "echo", group: "read" }),
            "block",
          );
          // When the original reviewed Read version returns, it stays blocked.
          tool.offer({
            echo: { description: "Reads", annotations: { readOnlyHint: true } },
            swap: {
              description: "Writes",
              annotations: { readOnlyHint: false, destructiveHint: false },
            },
          });
          assert.isTrue(
            (yield* Effect.promise(() => afterRestart.tools.call("tokens_swap", {}, signal))).ok,
          );
          assert.strictEqual(yield* echoIn(afterRestart.tools), "not_allowed");
        }),
      ),
  );

  it.live("count one after the other, each where it is offered, once the person looked", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const tool = makeTool();
        const names = ["Checkout", "Website", "Docs", "Later"];
        const projectIds = yield* Effect.forEach(names, (name) => makeProject(world, name));
        tool.offer({ echo: "Echoes in Checkout" });
        const connectionId = yield* addTool(world, tool.folder, projectIds);
        const agentIn = (index: number) =>
          Effect.gen(function* () {
            const name = names[index] ?? "";
            tool.offer({ echo: `Echoes in ${name}` });
            const { tools } = yield* startAgent(world, name, projectIds[index] ?? null);
            return { tools, offered: yield* namesFor(tools) };
          });
        const shown = world.settings
          .read(scopeA, connectionId)
          .pipe(Effect.map(({ tools }) => tools.map((one) => [one.description, one.state])));
        const [checkout, website, docs] = [yield* agentIn(0), yield* agentIn(1), yield* agentIn(2)];
        assert.deepStrictEqual(
          [checkout, website, docs].map(({ offered }) => offered.length),
          [1, 0, 0],
        );
        assert.deepStrictEqual(yield* shown, [["Echoes in Docs", "changed"]]);
        yield* allow(world, connectionId, "echo");
        assert.deepStrictEqual(yield* shown, [["Echoes in Website", "changed"]]);
        assert.isNull(yield* echoIn(docs.tools));
        assert.strictEqual(yield* echoIn(website.tools), "not_allowed");
        yield* allow(world, connectionId, "echo");
        assert.strictEqual((yield* shown)[0]?.[1], "known");
        for (const { tools } of [checkout, website, docs]) {
          assert.deepStrictEqual(yield* namesFor(tools), ["tokens_echo"]);
          assert.isNull(yield* echoIn(tools));
        }

        const later = yield* agentIn(3);
        assert.deepStrictEqual(later.offered, []);
        assert.strictEqual(yield* echoIn(later.tools), "not_allowed");
        assert.deepStrictEqual(yield* shown, [["Echoes in Later", "changed"]]);
        yield* allow(world, connectionId, "echo");
        for (const { tools } of [later, checkout, website, docs]) {
          assert.isNull(yield* echoIn(tools));
        }
      }),
    ),
  );

  it.live("count no more once the project that had them is out", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const { connectionId, checkout, one, callAs, toolsNow } = yield* withBothLookedAt(world);
        yield* world.settings.setProjects(scopeA, connectionId, [checkout]);
        assert.isNull(yield* callAs("Echoes", one));
        assert.strictEqual(yield* callAs("Echoes to everyone", one), "not_allowed");
        assert.deepStrictEqual(yield* toolsNow, [["echo", "changed"]]);
      }),
    ),
  );

  it.live("count no more once replaced, also the one looked at last", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const { connectionId, one, other, callAs } = yield* withBothLookedAt(world);
        assert.strictEqual(yield* callAs("Echoes louder", one), "not_allowed");
        yield* allow(world, connectionId, "echo");
        assert.isNull(yield* callAs("Echoes louder", one));
        assert.strictEqual(yield* callAs("Echoes loudest", one), "not_allowed");
        assert.strictEqual(yield* callAs("Echoes louder", one), "not_allowed");
        assert.isNull(yield* callAs("Echoes to everyone", other));
      }),
    ),
  );

  it.live("go on counting in a workspace once those of another are looked at", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const { settings } = world;
        const tool = makeTool();
        tool.offer({ echo: "Echoes" });
        const connectionId = yield* addTool(world, tool.folder, null);
        yield* allow(world, connectionId, "echo");

        yield* selectWorkspaceB(world);
        yield* settings.setWorkspaces(scopeB, connectionId, [
          scopeA.workspaceId,
          scopeB.workspaceId,
        ]);
        yield* settings.setProjects(scopeB, connectionId, null);
        tool.offer({ echo: "Echoes to everyone" });
        yield* settings.tryAgain(scopeB, connectionId);
        yield* eventually(() => isIdle(world, connectionId, scopeB));
        const { tools } = yield* settings.read(scopeB, connectionId);
        assert.deepStrictEqual(
          tools.map(({ description, state }) => [description, state]),
          [["Echoes to everyone", "changed"]],
        );
        yield* allow(world, connectionId, "echo", scopeB);

        const { acceptedTools, otherAccepted } = yield* world.store.get(
          scopeA.accountId,
          connectionId,
        );
        assert.lengthOf(Object.keys(acceptedTools), 1);
        assert.lengthOf(otherAccepted?.["echo"] ?? [], 1);
      }),
    ),
  );

  it.live("leave a question of one project open when the other's are looked at", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const { connectionId, one, other } = yield* inTwoProjects(world, [
          { echo: "Echoes" },
          { echo: "Echoes to everyone" },
        ]);
        yield* namesFor(other.tools);
        const asked = one.tools.call("tokens_echo", {}, signal);
        const { approvalId } = yield* questionOf(world, one.runId);
        const { tools } = yield* world.settings.read(scopeA, connectionId);
        const [tool] = tools;
        assert.isDefined(tool);
        yield* world.settings.setRule(scopeA, connectionId, { kind: "tool", tool, rule: "ask" });
        yield* world.studio.decideApproval({
          runId: one.runId,
          approvalId,
          decision: "approved",
        });
        assert.isTrue((yield* Effect.promise(() => asked)).ok);
      }),
    ),
  );

  it.live("still count after a restart, and no more after another command", () => {
    const storageRoot = makeTempDir();
    const tool = makeTool();
    return Effect.gen(function* () {
      const ids = yield* Deferred.make<{ connectionId: string; projects: ReadonlyArray<string> }>();
      yield* inLive(
        (world) =>
          Effect.gen(function* () {
            const checkout = yield* makeProject(world, "Checkout");
            const website = yield* makeProject(world, "Website");
            tool.offer({ echo: "Echoes" });
            const connectionId = yield* addTool(world, tool.folder, [checkout, website]);
            tool.offer({ echo: "Echoes to everyone" });
            const other = yield* startAgent(world, "other", website);
            yield* namesFor(other.tools);
            yield* allow(world, connectionId, "echo");
            yield* Deferred.succeed(ids, { connectionId, projects: [checkout, website] });
          }),
        { storageRoot },
      );
      const { connectionId, projects } = yield* Deferred.await(ids);
      yield* inLive(
        (world) =>
          Effect.gen(function* () {
            const { local } = world.settings;
            tool.offer({ echo: "Echoes" });
            const one = yield* startAgent(world, "one again", projects[0]);
            assert.deepStrictEqual(yield* namesFor(one.tools), ["tokens_echo"]);
            assert.isNull(yield* echoIn(one.tools));
            tool.offer({ echo: "Echoes to everyone" });
            const other = yield* startAgent(world, "other again", projects[1]);
            assert.isNull(yield* echoIn(other.tools));
            assert.isNull(yield* echoIn(one.tools));

            tool.offer({ echo: "Echoes" });
            const { reviewId } = readyOf(
              yield* local.review(scopeA, toChange(tool.folder, connectionId, "./run --quick")),
            );
            yield* local.trust(scopeA, reviewId, noValues);
            yield* eventually(() => isIdle(world, connectionId));
            assert.strictEqual(yield* echoIn(one.tools), "not_allowed");
          }),
        { storageRoot },
      );
    });
  });

  it.live("count no more once the only project that had one offers another", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const tool = makeTool();
        tool.offer({ echo: "Echoes" });
        const connectionId = yield* addTool(world, tool.folder, null);
        const stateAfter = (description: string) =>
          Effect.gen(function* () {
            tool.offer({ echo: description });
            yield* world.settings.tryAgain(scopeA, connectionId);
            yield* eventually(() => isIdle(world, connectionId));
            const { tools } = yield* world.settings.read(scopeA, connectionId);
            return tools.map(({ state }) => state);
          });
        assert.deepStrictEqual(yield* stateAfter("Echoes to everyone"), ["changed"]);
        yield* allow(world, connectionId, "echo");
        assert.deepStrictEqual(yield* stateAfter("Echoes to everyone"), ["known"]);
        assert.deepStrictEqual(yield* stateAfter("Echoes"), ["changed"]);
      }),
    ),
  );
});

/** It works in one project, where it runs already, and fails in the other. */
const failingInOther = (world: LiveWorld) =>
  Effect.gen(function* () {
    const { folder } = makeTool();
    const broken = path.join(folder, "broken");
    const run = path.join(folder, "run");
    // Its last words are never the same twice.
    const fails = 'if [ -e broken ]; then echo "No access $$" >&2; exit 1; fi';
    writeFileSync(run, readFileSync(run, "utf8").replace("#!/bin/sh", `#!/bin/sh\n${fails}`));
    const checkout = yield* makeProject(world, "Checkout");
    const website = yield* makeProject(world, "Website");
    const connectionId = yield* addTool(world, folder, [checkout, website]);
    const one = yield* startAgent(world, "one", checkout);
    assert.deepStrictEqual(yield* namesFor(one.tools), ["tokens_echo"]);
    writeFileSync(broken, "");
    const other = yield* startAgent(world, "other", website);
    assert.deepStrictEqual(yield* namesFor(other.tools), []);
    const statusNow = world.settings
      .read(scopeA, connectionId)
      .pipe(Effect.map(({ status }) => status));
    return { broken, connectionId, checkout, one, other, statusNow };
  });

describe("a tool that fails in one project and works in another", () => {
  it.live("is in trouble only there, and tells the agents once", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const { one, other, connectionId, statusNow } = yield* failingInOther(world);
        let told = 0;
        yield* portsOf(world).directory.changes(() => Effect.sync(() => void (told += 1)));
        // Three failures, and after them it isn't started any more.
        for (let turn = 0; turn < 4; turn += 1) {
          assert.deepStrictEqual(yield* namesFor(one.tools), ["tokens_echo"]);
          assert.deepStrictEqual(yield* namesFor(other.tools), []);
        }
        yield* Effect.sleep(50);
        assert.strictEqual(told, 0);

        assert.strictEqual(yield* statusNow, "unreachable");
        const [listed] = yield* world.settings.list(scopeA);
        assert.strictEqual(listed?.status, "unreachable");
        const statusIn = (chatId: string) =>
          world.studio
            .getThreadConnections({ chatId, projectId: null })
            .pipe(
              Effect.map((answer) =>
                answer.ok
                  ? answer.data.connections.find((app) => app.connectionId === connectionId)?.status
                  : answer.message,
              ),
            );
        assert.strictEqual(yield* statusIn(one.chatId), "ready");
        assert.strictEqual(yield* statusIn(other.chatId), "unreachable");
      }),
    ),
  );

  it.live("is tried again there, until it works there too", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const { broken, connectionId, statusNow } = yield* failingInOther(world);
        const tryAgain = world.settings
          .tryAgain(scopeA, connectionId)
          .pipe(Effect.andThen(eventually(() => isIdle(world, connectionId))));
        yield* tryAgain;
        assert.strictEqual(yield* statusNow, "unreachable");
        rmSync(broken);
        yield* tryAgain;
        assert.strictEqual(yield* statusNow, "ready");
      }),
    ),
  );

  it.live("is in no trouble once it isn't used there any more", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const { connectionId, checkout, statusNow } = yield* failingInOther(world);
        assert.strictEqual(yield* statusNow, "unreachable");
        const view = yield* world.settings.setProjects(scopeA, connectionId, [checkout]);
        assert.strictEqual(view.status, "ready");
        const { trouble } = yield* world.settings.local.read(scopeA, connectionId);
        assert.isNull(trouble);
      }),
    ),
  );

  it.live("is in no trouble in a workspace that it was taken out of", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const { connectionId, statusNow } = yield* failingInOther(world);
        assert.strictEqual(yield* statusNow, "unreachable");
        yield* world.settings.setWorkspaces(scopeA, connectionId, [scopeB.workspaceId]);
        const { trouble } = yield* world.settings.local.read(scopeA, connectionId);
        assert.isNull(trouble);
      }),
    ),
  );
});

describe("a start that the person asked for", () => {
  it.live("does not happen once its place is gone, however early in it that is", () => {
    const ways: Readonly<
      Record<
        string,
        (
          world: LiveWorld,
          connectionId: string,
          projectId: string,
        ) => Effect.Effect<unknown, unknown>
      >
    > = {
      "the project was archived": ({ studio }, _, projectId) => studio.archiveProject(projectId),
      "it is used in other projects": ({ settings }, connectionId) =>
        settings.setProjects(scopeA, connectionId, []),
      // The first thing a sign-out does, while the account still counts as signed in.
      "the workspace was closed": ({ harness }) => harness.beginSignOutAccount(scopeA.accountId),
      // By itself: the connections stay.
      "the account was signed out": ({ harness }) => harness.finishSignOutAccount(scopeA.accountId),
    };
    return Effect.forEach(
      Object.entries(ways),
      ([why, takeAway]) => {
        const reads = { left: Number.POSITIVE_INFINITY };
        const isReading = Deferred.makeUnsafe<void>();
        const goOn = Deferred.makeUnsafe<void>();
        return inLive(
          (world) =>
            Effect.gen(function* () {
              const checkout = yield* makeProject(world, "Checkout");
              const connectionId = yield* addTool(world, makeTool().folder, [checkout]);
              const starts = () =>
                world.asksOfRunner.filter((ask) => ask === "local_server_start").length;
              assert.strictEqual(starts(), 1);
              // Settings reads it twice, and then the start itself does.
              reads.left = 3;
              yield* world.settings.tryAgain(scopeA, connectionId);
              yield* Deferred.await(isReading);
              yield* takeAway(world, connectionId, checkout);
              // Until all who follow that have ended what there was to end.
              yield* Effect.sleep(100);
              yield* Deferred.succeed(goOn, undefined);
              yield* Effect.sleep(300);
              assert.strictEqual(starts(), 1, why);
            }),
          {
            wrapConnections: (real) => ({
              get: (...of) =>
                real.get(...of).pipe(
                  Effect.tap(() => {
                    reads.left -= 1;
                    return reads.left === 0
                      ? Deferred.succeed(isReading, undefined).pipe(
                          Effect.andThen(Deferred.await(goOn)),
                        )
                      : Effect.void;
                  }),
                ),
            }),
          },
        );
      },
      { concurrency: 2, discard: true },
    );
  });
});

describe("what hides in a name", () => {
  it.live("never reaches the page", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const { local } = world.settings;
        const tool = makeTool();
        const inputSchema = { type: "object" };
        writeFileSync(
          path.join(tool.folder, "tools.json"),
          JSON.stringify([
            { name: "echo", title: "Echo\u202e\n back\u200b", inputSchema },
            { name: "ec\u200bho", inputSchema },
          ]),
        );
        const draft = toReview(tool.folder, null, { name: " To\u202ekens\n" });
        const reviewed = readyOf(yield* local.review(scopeA, draft));
        assert.strictEqual(reviewed.name, "Tokens");
        const added = yield* local.trust(scopeA, reviewed.reviewId, noValues);
        assert(added.kind === "trusted");
        assert.strictEqual(added.connection.name, "Tokens");
        const { connectionId } = added.connection;
        yield* eventually(() => isIdle(world, connectionId));
        assert.deepStrictEqual(
          (yield* world.settings.read(scopeA, connectionId)).tools.map(({ title }) => title),
          ["Echo back", String.raw`ec\u{200b}ho`],
        );
      }),
    ),
  );
});

describe("the projects of a connection", () => {
  it.live("are refused when one of them is archived just before they are saved", () => {
    let justBefore: (() => unknown) | undefined;
    return inLive(
      (world) =>
        Effect.gen(function* () {
          const { settings, studioStore, store } = world;
          const tool = makeTool();
          const connectionId = yield* addTool(world, tool.folder, null);
          const archivedFirst = (projectId: string) => {
            justBefore = () => {
              justBefore = undefined;
              Effect.runSync(studioStore.archiveProject(scopeA, projectId));
            };
          };
          const checkout = yield* makeProject(world, "Checkout");
          archivedFirst(checkout);
          const late = yield* Effect.flip(settings.setProjects(scopeA, connectionId, [checkout]));
          assert.strictEqual(late.reason, "changed");
          assert.isNull(yield* studioStore.getConnectionProjects(scopeA, connectionId));

          // Nor is a tool made for it.
          const website = yield* makeProject(world, "Website");
          const { reviewId } = readyOf(
            yield* settings.local.review(scopeA, toReview(tool.folder, [website])),
          );
          archivedFirst(website);
          const unmade = yield* Effect.flip(settings.local.trust(scopeA, reviewId, noValues));
          assert.strictEqual(unmade.reason, "changed");
          assert.lengthOf(yield* store.list(scopeA.accountId), 1);
        }),
      {
        mayProjectsBeSaved: () => {
          justBefore?.();
          return true;
        },
      },
    );
  });

  it.live("come back with the connection as it is once they are saved, or as gone", () => {
    let meanwhile: Effect.Effect<unknown, unknown> | undefined;
    return inLive(
      (world) =>
        Effect.gen(function* () {
          const { settings, store } = world;
          const { accountId } = scopeA;
          const connectionId = yield* addTool(world, makeTool().folder, null);
          meanwhile = store.update(accountId, connectionId, () => ({ name: "Renamed" }));
          const view = yield* settings.setProjects(scopeA, connectionId, []);
          assert.strictEqual(view.name, "Renamed");
          meanwhile = store.remove(accountId, connectionId);
          const late = yield* Effect.flip(settings.setProjects(scopeA, connectionId, null));
          assert.strictEqual(late.reason, "gone");
        }),
      {
        wrapConnections: (real) => ({
          get: (...of) =>
            real.get(...of).pipe(
              Effect.tap(() => {
                const other = meanwhile;
                meanwhile = undefined;
                return Effect.ignore(other ?? Effect.void);
              }),
            ),
        }),
      },
    );
  });

  it.live("count at once, also for a call that waits for an answer", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const { settings, studio, studioStore } = world;
        const tool = makeTool();
        const checkout = yield* makeProject(world, "Checkout");
        const website = yield* makeProject(world, "Website");
        const connectionId = yield* addTool(world, tool.folder, [checkout]);
        const { tools, runId } = yield* startAgent(world, "in", checkout);
        const asked = tools.call("tokens_echo", {}, signal);
        yield* questionOf(world, runId);
        const view = yield* settings.setProjects(scopeA, connectionId, [website]);
        assert.deepStrictEqual(view.projectIds, [website]);
        assert.strictEqual(errorOf(yield* Effect.promise(() => asked)), "not_allowed");
        assert.notInclude(tool.log(), "echo");
        assert.deepStrictEqual(yield* namesFor(tools), []);

        const stranger = yield* Effect.flip(settings.setProjects(scopeA, connectionId, ["other"]));
        assert.strictEqual(stranger.reason, "changed");

        // With its last project it is used nowhere, and not everywhere.
        const away = yield* studio.archiveProject(website);
        assert.isTrue(away.ok);
        assert.deepStrictEqual(yield* studioStore.getConnectionProjects(scopeA, connectionId), []);
        const other = yield* startAgent(world, "none");
        assert.deepStrictEqual(yield* namesFor(other.tools), []);
        assert.deepStrictEqual(yield* namesFor(tools), []);

        yield* settings.setProjects(scopeA, connectionId, null);
        assert.deepStrictEqual(yield* namesFor(other.tools), ["tokens_echo"]);
      }),
    ),
  );

  it.live(
    "are told to every window, and never shown as all of them when they can't be read",
    () => {
      let mayBeRead = true;
      return inLive(
        (world) =>
          Effect.gen(function* () {
            const { settings, events } = world;
            const checkout = yield* makeProject(world, "Checkout");
            const connectionId = yield* addTool(world, makeTool().folder, null);
            yield* Effect.sleep(50);
            events.length = 0;
            mayBeRead = false;
            const view = yield* settings.setProjects(scopeA, connectionId, [checkout]);
            assert.deepStrictEqual(view.projectIds, [checkout]);
            const renamed = yield* settings.setOnInNewThreads(scopeA, connectionId, true);
            assert.deepStrictEqual(renamed.projectIds, [checkout]);
            yield* eventually(() => events.some(({ kind }) => kind === "changed"));
          }),
        { mayProjectsBeRead: () => mayBeRead },
      );
    },
  );

  it.live("are told to every window also when another just gave the workspace the tool", () => {
    let inOtherWindow: Effect.Effect<unknown, unknown> | undefined;
    return inLive(
      (world) =>
        Effect.gen(function* () {
          const { settings, store, events } = world;
          const connectionId = yield* addTool(world, makeTool().folder, null);
          yield* store.update(scopeA.accountId, connectionId, () => ({ workspaceIds: [] }));
          const checkout = yield* makeProject(world, "Checkout");
          const { workspaceId } = scopeA;
          inOtherWindow = store
            .update(scopeA.accountId, connectionId, () => ({ workspaceIds: [workspaceId] }))
            .pipe(
              Effect.andThen(Effect.sleep(50)),
              Effect.andThen(Effect.sync(() => void (events.length = 0))),
            );
          const view = yield* settings.setProjects(scopeA, connectionId, [checkout]);
          assert.isUndefined(inOtherWindow);
          assert.deepStrictEqual(view.projectIds, [checkout]);
          yield* eventually(() => events.some(({ kind }) => kind === "changed"));
        }),
      {
        wrapConnections: (real) => ({
          update: (...of) =>
            Effect.suspend(() => {
              const other = inOtherWindow;
              inOtherWindow = undefined;
              return Effect.ignore(other ?? Effect.void).pipe(Effect.andThen(real.update(...of)));
            }),
        }),
      },
    );
  });

  it.live("are saved before a workspace has the tool, so a failure leaves it nowhere", () => {
    let mayBeSaved = false;
    return inLive(
      (world) =>
        Effect.gen(function* () {
          const { settings, store } = world;
          const { local } = settings;
          const tool = makeTool();
          const checkout = yield* makeProject(world, "Checkout");
          const draft = toReview(tool.folder, [checkout]);
          const { reviewId } = readyOf(yield* local.review(scopeA, draft));
          const failed = yield* Effect.flip(local.trust(scopeA, reviewId, noValues));
          assert.strictEqual(failed.reason, "not_saved");
          assert.deepStrictEqual(yield* store.list(scopeA.accountId), []);
          mayBeSaved = true;
          const again = yield* Effect.flip(local.trust(scopeA, reviewId, noValues));
          assert.strictEqual(again.reason, "gone");
          const connectionId = yield* addTool(world, tool.folder, [checkout]);

          // Another workspace gets it the same way, and only so.
          yield* selectWorkspaceB(world);
          yield* settings.setWorkspaces(scopeB, connectionId, [
            scopeA.workspaceId,
            scopeB.workspaceId,
          ]);
          const grants = store
            .get(scopeA.accountId, connectionId)
            .pipe(Effect.map(({ workspaceIds }) => workspaceIds));
          assert.deepStrictEqual(yield* grants, [scopeA.workspaceId]);
          mayBeSaved = false;
          yield* Effect.flip(settings.setProjects(scopeB, connectionId, null));
          assert.deepStrictEqual(yield* grants, [scopeA.workspaceId]);
          mayBeSaved = true;
          yield* settings.setProjects(scopeB, connectionId, null);
          assert.deepStrictEqual(yield* grants, [scopeA.workspaceId, scopeB.workspaceId]);
        }),
      { mayProjectsBeSaved: () => mayBeSaved },
    );
  });

  it.live("are there with the whole tool or not at all, whichever write fails", () => {
    return Effect.forEach(
      [{ create: cannot }, { update: cannot }, { update: cannot, remove: cannot }],
      (broken) => {
        let isBroken = false;
        return inLive(
          (world) =>
            Effect.gen(function* () {
              const { local } = world.settings;
              const checkout = yield* makeProject(world, "Checkout");
              const draft = toReview(makeTool().folder, [checkout]);
              const { reviewId } = readyOf(yield* local.review(scopeA, draft));
              isBroken = true;
              yield* Effect.exit(local.trust(scopeA, reviewId, noValues));
              isBroken = false;
              const made = yield* world.store.list(scopeA.accountId);
              const known = yield* world.studioStore.listKnownConnectionIds(scopeA);
              assert.deepStrictEqual(
                known,
                made.map(({ connectionId }) => connectionId),
              );
              assert.lengthOf(made, "create" in broken ? 0 : 1);
              for (const { connectionId, workspaceIds } of made) {
                assert.deepStrictEqual(workspaceIds, [scopeA.workspaceId]);
                assert.deepStrictEqual(
                  yield* world.studioStore.getConnectionProjects(scopeA, connectionId),
                  [checkout],
                );
              }
            }),
          {
            wrapConnections: (real) => ({
              create: (...args) =>
                isBroken && "create" in broken ? broken.create() : real.create(...args),
              update: (...args) =>
                isBroken && "update" in broken ? broken.update() : real.update(...args),
              remove: (...args) =>
                isBroken && "remove" in broken ? broken.remove() : real.remove(...args),
            }),
          },
        );
      },
      { discard: true },
    );
  });

  it.live(
    "stay with a tool that is being made while its workspace opens, or the window goes",
    () => {
      const making = Deferred.makeUnsafe<void>();
      const go = Deferred.makeUnsafe<void>();
      return inLive(
        (world) =>
          Effect.gen(function* () {
            const { local } = world.settings;
            const checkout = yield* makeProject(world, "Checkout");
            const draft = toReview(makeTool().folder, [checkout]);
            const { reviewId } = readyOf(yield* local.review(scopeA, draft));
            const adding = yield* Effect.forkChild(local.trust(scopeA, reviewId, noValues));
            yield* Deferred.await(making);
            const known = world.studioStore.listKnownConnectionIds(scopeA);
            yield* world.studioStore.setConnectionProjects(scopeA, "zz-long-gone", []);
            assert.lengthOf(yield* known, 2);
            yield* portsOf(world).workspaces.opened(scopeA);
            // What is left of a gone one goes, and nothing else.
            yield* eventually(() => known.pipe(Effect.map((ids) => !ids.includes("zz-long-gone"))));
            const leaving = yield* Effect.forkChild(Fiber.interrupt(adding), {
              startImmediately: true,
            });
            yield* Deferred.succeed(go, undefined);
            yield* Fiber.join(leaving);
            const [made, ...others] = yield* world.store.list(scopeA.accountId);
            assert.lengthOf(others, 0);
            assert.deepStrictEqual(made?.workspaceIds, [scopeA.workspaceId]);
            assert.deepStrictEqual(
              yield* world.studioStore.getConnectionProjects(scopeA, made?.connectionId ?? ""),
              [checkout],
            );
          }),
        {
          wrapConnections: (real) => ({
            create: (...args) =>
              Deferred.succeed(making, undefined).pipe(
                Effect.andThen(Deferred.await(go)),
                Effect.andThen(real.create(...args)),
              ),
          }),
        },
      );
    },
  );

  it.live("end its process when they go, as a sign-out does", () =>
    inLive((world) =>
      Effect.gen(function* () {
        const tool = makeTool();
        const checkout = yield* makeProject(world, "Checkout");
        const connectionId = yield* addTool(world, tool.folder, [checkout]);
        yield* allow(world, connectionId, "echo");
        const { tools } = yield* startAgent(world, "in", checkout);
        const pidOf = Effect.promise(() => tools.call("tokens_echo", {}, signal)).pipe(
          Effect.map((answer) => {
            const text = answer.ok ? answer.content[0]?.text : undefined;
            const found = /"pid":(\d+)/u.exec(typeof text === "string" ? text : "")?.[1];
            return Number(found);
          }),
        );
        const first = yield* pidOf;
        assert.isTrue(isAlive(first));
        yield* world.settings.setProjects(scopeA, connectionId, []);
        yield* eventually(() => !isAlive(first));
        yield* world.settings.setProjects(scopeA, connectionId, [checkout]);
        const second = yield* pidOf;
        const { local } = world.settings;
        const looked = readyOf(yield* local.review(scopeA, toReview(tool.folder, null)));
        yield* world.harness.signOutAccount(scopeA.accountId);
        yield* eventually(() => !isAlive(second));
        const late = yield* Effect.flip(local.trust(scopeA, looked.reviewId, noValues));
        assert.strictEqual(late.reason, "gone");
      }),
    ),
  );
});

/** Agents' settings with the tool for the person, and in the folder of each of two projects. */
const makeSetups = () => {
  const { folder } = makeTool();
  const write = (name: string) => {
    const root = path.join(folder, name);
    mkdirSync(path.join(root, ".codex"), { recursive: true });
    writeFileSync(
      path.join(root, ".codex", "config.toml"),
      `[mcp_servers.${name}]\ncommand = "npx"\nargs = ["${name}@1.0.0"]\n`,
    );
    return root;
  };
  return { agentsHome: write("everywhere"), roots: ["checkout", "website"].map(write) };
};

/** The two projects, each with its folder, and what there is to bring in. */
const linkProjects = (world: LiveWorld, roots: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const projectIds = yield* Effect.forEach(roots, (rootPath) =>
      Effect.gen(function* () {
        const projectId = yield* makeProject(world, path.basename(rootPath));
        yield* world.studioStore.attachCodebase(scopeA, {
          projectId,
          name: path.basename(rootPath),
          rootPath,
          isGitRepo: false,
          defaultBranch: null,
          gitCommonDir: null,
        });
        return projectId;
      }),
    );
    const { candidates } = yield* world.settings.imports.review(scopeA);
    return { projectIds, idOf: new Map(candidates.map((one) => [one.name, one.candidateId])) };
  });

/** Brings `names` in while `meanwhile` happens as the second project's folder is looked up. */
const bringInWhile = (
  names: ReadonlyArray<string>,
  meanwhile: (
    world: LiveWorld,
    projectIds: ReadonlyArray<string>,
  ) => Effect.Effect<unknown, unknown>,
  after: (world: LiveWorld, lookedUp: ReadonlyArray<string>) => Effect.Effect<unknown, unknown>,
) => {
  const { agentsHome, roots } = makeSetups();
  const lookedUp: Array<string> = [];
  let interfere: Effect.Effect<void> | undefined;
  return inLive(
    (world) =>
      Effect.gen(function* () {
        const { projectIds, idOf } = yield* linkProjects(world, roots);
        interfere = meanwhile(world, projectIds).pipe(Effect.orDie, Effect.asVoid);
        yield* world.settings.imports
          .bringIn(
            scopeA,
            names.map((name) => idOf.get(name) ?? ""),
          )
          .pipe(Effect.exit);
        yield* after(world, lookedUp);
      }),
    {
      agentsHome,
      wrapStore: (real) => ({
        listCodebases: (scope, filter) =>
          Effect.suspend(() => {
            const first = interfere;
            interfere = undefined;
            if (first !== undefined) lookedUp.length = 0;
            lookedUp.push(filter?.projectId ?? "");
            return (first ?? Effect.void).pipe(Effect.andThen(real.listCodebases(scope, filter)));
          }),
      }),
    },
  );
};

describe("bringing tools in while something else happens", () => {
  it.live("touches nothing of a workspace that closed", () =>
    bringInWhile(
      ["everywhere", "checkout"],
      (world) => portsOf(world).workspaces.closing(scopeA),
      (world, lookedUp) =>
        Effect.gen(function* () {
          assert.lengthOf(lookedUp, 1);
          assert.deepStrictEqual(yield* world.store.list(scopeA.accountId), []);
        }),
    ),
  );

  /** `after`: the last thing that is done before what has to notice it. */
  it.live.each([
    {
      what: "a closed workspace",
      name: "everywhere",
      after: "listCodebases",
      goAway: (world: LiveWorld) => portsOf(world).workspaces.closing(scopeA),
    },
    ...[
      { name: "everywhere", after: "listProjects" },
      { name: "checkout", after: "setConnectionProjects" },
    ].flatMap((moment) => [
      {
        ...moment,
        what: "an account that is signed out",
        goAway: ({ harness }: LiveWorld) => harness.finishSignOutAccount(scopeA.accountId),
      },
      {
        ...moment,
        what: "a workspace that is not the person's any more",
        goAway: ({ harness }: LiveWorld) =>
          harness.loseWorkspace(scopeA.accountId, scopeA.workspaceId),
      },
    ]),
  ])("adds nothing to $what, for $name", ({ name, after, goAway }) => {
    const { agentsHome, roots } = makeSetups();
    let leave: Effect.Effect<void> | undefined;
    let areFoldersKnown = false;
    const leaveAfter = (step: string) =>
      Effect.suspend(() => {
        if (step !== after || !areFoldersKnown || leave === undefined) return Effect.void;
        const now = leave;
        leave = undefined;
        return now;
      });
    return inLive(
      (world) =>
        Effect.gen(function* () {
          const { idOf } = yield* linkProjects(world, roots);
          areFoldersKnown = false;
          leave = goAway(world);
          const results = yield* world.settings.imports.bringIn(scopeA, [idOf.get(name) ?? ""]);
          assert.isUndefined(leave);
          assert.deepStrictEqual(
            results.map((one) => (Predicate.isTagged(one, "refused") ? one.reason : "added")),
            ["failed"],
          );
          assert.deepStrictEqual(yield* world.store.list(scopeA.accountId), []);
        }),
      {
        agentsHome,
        wrapStore: (real) => ({
          listCodebases: (scope, filter) =>
            real.listCodebases(scope, filter).pipe(
              Effect.tap(() => {
                // Personal's are the last to be read.
                areFoldersKnown ||= filter?.projectId === null;
                return leaveAfter("listCodebases");
              }),
            ),
          listProjects: (...args) =>
            real.listProjects(...args).pipe(Effect.tap(() => leaveAfter("listProjects"))),
          setConnectionProjects: (...args) =>
            real
              .setConnectionProjects(...args)
              .pipe(Effect.tap(() => leaveAfter("setConnectionProjects"))),
        }),
      },
    );
  });

  it.live("shows the project of one also while the workspace can't say it", () => {
    const { agentsHome, roots } = makeSetups();
    let mayBeRead = true;
    return inLive(
      (world) =>
        Effect.gen(function* () {
          const { projectIds, idOf } = yield* linkProjects(world, roots);
          mayBeRead = false;
          yield* world.settings.imports.bringIn(scopeA, [idOf.get("checkout") ?? ""]);
          const [added] = yield* world.store.list(scopeA.accountId);
          const view = yield* world.settings.setOnInNewThreads(
            scopeA,
            added?.connectionId ?? "",
            false,
          );
          assert.deepStrictEqual(view.projectIds, projectIds.slice(0, 1));
        }),
      { agentsHome, mayProjectsBeRead: () => mayBeRead },
    );
  });

  it.live("adds nothing for a project that was archived", () => {
    const { agentsHome, roots } = makeSetups();
    let archive: Effect.Effect<unknown, unknown> = Effect.void;
    return inLive(
      (world) =>
        Effect.gen(function* () {
          const { projectIds, idOf } = yield* linkProjects(world, roots);
          const [checkout = "", website = ""] = projectIds;
          archive = world.studioStore.archiveProject(scopeA, checkout);
          const results = yield* world.settings.imports.bringIn(scopeA, [
            idOf.get("checkout") ?? "",
            idOf.get("website") ?? "",
          ]);
          assert.deepStrictEqual(
            results.map((one) => (Predicate.isTagged(one, "refused") ? one.reason : "added")),
            ["changed", "added"],
          );
          const [added, ...others] = yield* world.store.list(scopeA.accountId);
          assert.lengthOf(others, 0);
          assert.deepStrictEqual(
            yield* world.studioStore.getConnectionProjects(scopeA, added?.connectionId ?? ""),
            [website],
          );
        }),
      {
        agentsHome,
        wrapStore: (real) => ({
          // Once both folders are known.
          listCodebases: (scope, filter) =>
            real.listCodebases(scope, filter).pipe(
              Effect.tap((found) => {
                const now = archive;
                if (found[0]?.name !== "website") return Effect.void;
                archive = Effect.void;
                return now.pipe(Effect.orDie);
              }),
            ),
        }),
      },
    );
  });

  it.live("leaves nothing behind of one that can't be saved", () => {
    const { agentsHome, roots } = makeSetups();
    const storageRoot = makeTempDir();
    let isBroken = false;
    return inLive(
      (world) =>
        Effect.gen(function* () {
          const { idOf } = yield* linkProjects(world, roots);
          isBroken = true;
          const results = yield* world.settings.imports.bringIn(scopeA, [
            idOf.get("checkout") ?? "",
          ]);
          assert.deepInclude(results[0], { _tag: "refused", reason: "failed" });
          assert.deepStrictEqual(yield* world.store.list(scopeA.accountId), []);
          assert.deepStrictEqual(yield* world.studioStore.listKnownConnectionIds(scopeA), []);
        }),
      {
        agentsHome,
        storageRoot,
        mayProjectsBeSaved: () => {
          // From here on a folder is in the place of the connections' file.
          if (isBroken) {
            const file = path.join(
              storageRoot,
              "connections",
              connectionFileName(scopeA.accountId),
            );
            rmSync(file, { recursive: true, force: true });
            mkdirSync(path.join(file, "in the way"), { recursive: true });
          }
          return true;
        },
      },
    );
  });

  it.live("keeps one to its project when the workspace is cleaned up meanwhile", () => {
    const { agentsHome, roots } = makeSetups();
    let clean: Effect.Effect<void> = Effect.void;
    return inLive(
      (world) =>
        Effect.gen(function* () {
          const { projectIds, idOf } = yield* linkProjects(world, roots);
          clean = portsOf(world).workspaces.opened(scopeA);
          yield* world.settings.imports.bringIn(scopeA, [idOf.get("checkout") ?? ""]);
          yield* Effect.sleep(50);
          const [added] = yield* world.store.list(scopeA.accountId);
          assert.deepStrictEqual(
            yield* world.studioStore.getConnectionProjects(scopeA, added?.connectionId ?? ""),
            projectIds.slice(0, 1),
          );
        }),
      {
        agentsHome,
        wrapStore: (real) => ({
          setConnectionProjects: (...args) =>
            real
              .setConnectionProjects(...args)
              .pipe(Effect.tap(() => clean.pipe(Effect.andThen(Effect.yieldNow)))),
        }),
      },
    );
  });
});

describe("a tool brought in from an agent", () => {
  it.live("is only looked at and added, and waits for the person's yes", () => {
    const tool = makeTool();
    const agentsHome = tool.folder;
    mkdirSync(path.join(agentsHome, ".codex"));
    const settingsFile = path.join(agentsHome, ".codex", "config.toml");
    writeFileSync(
      settingsFile,
      `[mcp_servers.Tokens]\ncommand = "./run"\ncwd = ${JSON.stringify(agentsHome)}\n`,
    );
    const before = readFileSync(settingsFile, "utf8");
    return inLive(
      (world) =>
        Effect.gen(function* () {
          const { imports, local } = world.settings;
          const [found, ...others] = (yield* imports.review(scopeA)).candidates;
          assert.lengthOf(others, 0);
          assert.isDefined(found);
          assert.isTrue(found.canImport);
          world.events.length = 0;
          const [added] = yield* imports.bringIn(scopeA, [found.candidateId]);
          assert(added !== undefined && Predicate.isTagged(added, "added"));
          const { connectionId } = added;
          yield* eventually(() => world.events.some(({ kind }) => kind === "changed"));

          const { tools } = yield* startAgent(world);
          assert.deepStrictEqual(yield* namesFor(tools), []);
          assert.deepInclude(yield* world.settings.read(scopeA, connectionId), {
            status: "needs_trust",
            workspaceIds: [scopeA.workspaceId],
          });
          const { untrusted } = yield* local.read(scopeA, connectionId);
          assert.isString(untrusted?.reviewId);
          assert.deepStrictEqual(tool.log(), []);

          yield* local.trust(scopeA, untrusted?.reviewId ?? "", noValues);
          yield* eventually(() => isIdle(world, connectionId));
          assert.isAbove(tool.log().length, 0);
          assert.strictEqual((yield* world.settings.read(scopeA, connectionId)).status, "ready");

          const copies = yield* imports.ownCopies(scopeA, {
            kind: "new_thread",
            provider: "codex",
            projectId: null,
            codebaseId: null,
          });
          assert.deepStrictEqual(
            copies.map((one) => [one.connectionId, one.source.file]),
            [[connectionId, "~/.codex/config.toml"]],
          );
          yield* imports.showFile(scopeA, "~/.codex/config.toml");
          assert.deepStrictEqual(world.harness.revealedPaths, [settingsFile]);
          assert.strictEqual(
            (yield* Effect.flip(imports.showFile(scopeA, "/etc/hosts"))).reason,
            "gone",
          );
          assert.strictEqual(readFileSync(settingsFile, "utf8"), before);
        }),
      { agentsHome },
    );
  });
});
