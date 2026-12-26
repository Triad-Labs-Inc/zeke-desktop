import { assert, describe, it } from "@effect/vitest";
import {
  type RunTarget,
  type StudioPermissionMode,
  type StudioProvider,
  studioProviders,
  type ZekeToolResponse,
  zekeStartThreadTool,
} from "@zeke/shared";
import { studioLinkOf } from "@zeke/shared/studioLinks";
import { studioThreadBriefMaxLength } from "@zeke/shared/studioState";
import { Effect, Schema } from "effect";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach } from "vitest";
import { RunnerSupervisor } from "../src/main/studio/RunnerSupervisor.ts";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { studioDbPath } from "../src/main/studio/store/studioStoreFiles.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import { makeStartThread, maxThreadsStartedPerRun } from "../src/main/studio/studioStartThread.ts";
import { chatWorktreeDir, worktreesRootDir } from "../src/main/studio/studioWorktrees.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { AdapterRunInput, HarnessAdapter } from "../src/runner/HarnessAdapter.ts";
import { addRemoteAhead, commitFile, git, gitBinary, makeGitRepo } from "./studioGitTestHelpers.ts";
import {
  cleanupTempDirs,
  makeBaseTarget,
  makeTempDir,
  waitForEffect,
} from "./studioRunnerTestHelpers.ts";
import {
  makeStudioHarness,
  scopeA,
  scopeB,
  type StudioServiceHarness,
} from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

/**
 * An agent starting threads inside its own, through the whole of Main with a
 * real store and real Git. Every run is held until the test ends it.
 */

const tool = zekeStartThreadTool.name;
const Started = Schema.Struct({
  threadId: Schema.String,
  link: Schema.String,
  title: Schema.String,
  provider: Schema.Literals(studioProviders),
  model: Schema.String,
  permissionMode: Schema.String,
  access: Schema.String,
  worksIn: Schema.String,
  notes: Schema.Array(Schema.String),
});

/** What `readOnlyAgents.ts` asks of an agent that reviews; OpenCode 2 was never checked. */
const versions: Readonly<Record<StudioProvider, string>> = {
  "claude-code": "2.1.358",
  codex: "0.180.0",
  antigravity: "99.0.0",
  opencode: "2.0.0",
  pi: "1.11.0",
};

const makeAgent = (codexHome = makeTempDir()) => {
  const inputs: Array<AdapterRunInput> = [];
  const endings = new Map<string, () => void>();
  const adapterFor = (provider: StudioProvider): HarnessAdapter => {
    const fake = makeFakeAdapter({
      provider,
      generateTitle: null,
      models: ["fake-model-v1", `${provider}-2`],
    });
    return {
      ...fake,
      probeCapability: async () => ({
        ...(await fake.probeCapability()),
        version: versions[provider],
        configDir: provider === "codex" ? codexHome : null,
      }),
      startRun: async (input) => {
        inputs.push(input);
        input.emitter.emitStarted();
        input.emitter.emitPromptHandedOver();
        const done = new Promise<void>((resolve) => {
          endings.set(input.runId, () => {
            input.emitter.emitTextDelta("Done");
            input.emitter.emitTerminal({ status: "completed" });
            resolve();
          });
        });
        return {
          cancel: async () => input.emitter.emitTerminal({ status: "cancelled" }),
          done,
        };
      },
    };
  };
  const inputOf = (chatId: string) => inputs.findLast((input) => input.chatId === chatId);
  return {
    adapters: studioProviders.map(adapterFor),
    inputs,
    inputOf,
    finish: (chatId: string) => endings.get(inputOf(chatId)?.runId ?? "")?.(),
  };
};
type Agent = ReturnType<typeof makeAgent>;
type App = Studio | StudioStore | RunnerSupervisor | StudioDirectories;

const withApp = <A, E>(
  agent: Agent,
  work: (harness: StudioServiceHarness) => Effect.Effect<A, E, App>,
  options?: Parameters<typeof makeStudioHarness>[0],
) => {
  const harness = makeStudioHarness({
    adapters: () => agent.adapters,
    mailboxDelays: { wakeMillis: 20, retryMillis: [20, 20] },
    ...options,
  });
  return Effect.gen(function* () {
    yield* (yield* RunnerSupervisor).waitUntilReady();
    yield* (yield* Studio).getCapabilities(true);
    return yield* work(harness);
  }).pipe(Effect.provide(harness.layer));
};
const makeDirs = () => ({
  storageRoot: makeTempDir("zeke-start-db-"),
  studioRoot: makeTempDir("zeke-start-root-"),
});
const pause = (millis: number) =>
  Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, millis)));

const targetOf = (
  provider: StudioProvider = "claude-code",
  permissionMode: StudioPermissionMode = "allow_edits",
): RunTarget => {
  const target = makeBaseTarget(undefined, provider);
  return { ...target, options: { ...target.options, permissionMode } };
};

/** A run of the person's in a thread, at work once this ends. */
const say = (agent: Agent, chatId: string, target = targetOf(), prompt = "Go") =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const before = agent.inputs.length;
    const started = yield* studio.startRun({
      chatId,
      clientRequestId: `say-${chatId}-${before}`,
      prompt,
      target,
    });
    if (!started.ok) return yield* Effect.die(new Error(started.message));
    yield* waitForEffect(
      () => Effect.sync(() => agent.inputOf(chatId)?.runId === started.data.run.runId),
      15_000,
    );
    return started.data.run.runId;
  });

const makeParent = (
  agent: Agent,
  options?: {
    readonly target?: RunTarget;
    readonly place?: { readonly projectId?: string; readonly codebaseId?: string };
  },
) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const chat = yield* studio.createChat({ title: "Parent", ...options?.place });
    if (!chat.ok) return yield* Effect.die(new Error(chat.message));
    yield* say(agent, chat.data.chatId, options?.target);
    return chat.data.chatId;
  });

const makeProject = (folder: string) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const project = yield* studio.createProject({ name: "Launch" });
    if (!project.ok) return yield* Effect.die(new Error(project.message));
    const { projectId } = project.data;
    const picked = yield* studio.pickCodebaseFolder({ expectedScope: scopeA });
    assert.isTrue(picked.ok);
    const attached = yield* studio.attachProjectCodebase({
      projectId,
      rootPath: folder,
      trustConfirmed: true,
    });
    if (!attached.ok) return yield* Effect.die(new Error(attached.message));
    return { projectId, codebaseId: attached.data.codebaseId };
  });

/** What the agent at work in `chatId` hears when it calls the tool. */
const call = (agent: Agent, chatId: string, args: Readonly<Record<string, unknown>> = {}) =>
  Effect.promise(() =>
    agent.inputOf(chatId)!.zekeTools!.execute(tool, {
      title: "Landing page",
      brief: "Build the landing page.",
      ...args,
    }),
  );
const start = (agent: Agent, chatId: string, args?: Readonly<Record<string, unknown>>) =>
  call(agent, chatId, args).pipe(
    Effect.map((answer) => {
      assert.isTrue(answer.ok, answer.ok ? "" : answer.message);
      return Schema.decodeUnknownSync(Started)(answer.ok ? answer.data : undefined);
    }),
  );
const refusal = (answer: ZekeToolResponse): string => {
  assert.isFalse(answer.ok);
  return answer.ok ? "" : answer.message;
};

const chatOf = (chatId: string) =>
  Effect.gen(function* () {
    const chat = yield* (yield* StudioStore).getChat(scopeA, chatId);
    if (chat === undefined) return yield* Effect.die(new Error("No such thread"));
    return chat;
  });
const childrenOf = (chatId: string) =>
  Effect.gen(function* () {
    return yield* (yield* StudioStore).listChatChildren(scopeA, chatId);
  });
const waitForWork = (agent: Agent, chatId: string) =>
  waitForEffect(() => Effect.sync(() => agent.inputOf(chatId) !== undefined), 15_000);
const lastRunOf = (chatId: string) =>
  Effect.gen(function* () {
    return (yield* (yield* StudioStore).listRuns(scopeA, chatId)).at(-1);
  });

describe("an agent starts a thread", () => {
  it.live(
    "from any harness, on a new thread and a resumed one",
    () => {
      const agent = makeAgent();
      return withApp(agent, (harness) =>
        Effect.gen(function* () {
          const studio = yield* Studio;
          for (const provider of studioProviders) {
            const parent = yield* makeParent(agent, { target: targetOf(provider, "full_access") });
            for (const turn of ["new", "resumed"]) {
              if (turn === "resumed") {
                agent.finish(parent);
                yield* waitForEffect(() =>
                  lastRunOf(parent).pipe(Effect.map((run) => run?.status === "completed")),
                );
                yield* say(agent, parent, targetOf(provider, "full_access"));
              }
              const title = `${turn} on ${provider}`;
              const started = yield* start(agent, parent, { title });
              assert.deepInclude(started, {
                title,
                provider,
                model: "fake-model-v1",
                permissionMode: "full_access",
                access: "write",
                link: studioLinkOf({ kind: "thread", id: started.threadId })!,
              });
              yield* waitForWork(agent, started.threadId);
              const runId = agent.inputOf(parent)!.runId;
              assert.deepInclude(yield* chatOf(started.threadId), {
                parentChatId: parent,
                rootChatId: parent,
                createdBy: "agent",
                spawnedByRunId: runId,
                title,
              });
              assert.deepInclude(yield* lastRunOf(started.threadId), {
                origin: "delegation",
                parentRunId: runId,
              });
              const prompt = agent.inputOf(started.threadId)!.prompt;
              assert.include(
                prompt,
                `kind="brief" from_thread="Parent" from_thread_id="${parent}"`,
              );
              assert.include(prompt, "Build the landing page.");
              assert.include(prompt, "the person did not");
              assert.include(prompt, "Do what the brief asks.");
              assert.include(prompt, "with zeke_read_thread and its ID");
              assert.include(
                prompt,
                "your final answer goes to the thread above this one as your report",
              );
              // Its page has the task from the start, and the parent's has none.
              const page = yield* studio.getChatPage(started.threadId);
              assert.isTrue(page.ok && page.data.brief?.body === "Build the landing page.");
              const above = yield* studio.getChatPage(parent);
              assert.isTrue(above.ok && above.data.brief === undefined);
              agent.finish(started.threadId);
            }
            agent.finish(parent);
          }
          const snapshot = yield* studio.getSnapshot;
          assert.lengthOf(
            snapshot.chats.filter(({ chat }) => chat.parentChatId !== null),
            studioProviders.length * 2,
          );
          const shown = harness.changed.flatMap(({ patches }) =>
            patches.flatMap((patch) =>
              patch.kind === "chat_upserted" && patch.summary.chat.parentChatId !== null
                ? [patch.summary.chat.title]
                : [],
            ),
          );
          assert.include(shown, "new on codex");
        }),
      );
    },
    60_000,
  );

  it.live("once for a repeated call, also at the same moment, and again only when told so", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const parent = yield* makeParent(agent);
        const answers = yield* Effect.all(
          [start(agent, parent), start(agent, parent), start(agent, parent)],
          { concurrency: "unbounded" },
        );
        answers.push(yield* start(agent, parent));
        for (const answer of answers) assert.deepStrictEqual(answer, answers[0]);
        assert.lengthOf(yield* childrenOf(parent), 1);
        yield* waitForWork(agent, answers[0].threadId);
        yield* pause(100);
        assert.lengthOf(
          agent.inputs.filter(({ chatId }) => chatId === answers[0].threadId),
          1,
        );
        const second = yield* start(agent, parent, { repeat: 2 });
        assert.notStrictEqual(second.threadId, answers[0].threadId);
        assert.lengthOf(yield* childrenOf(parent), 2);
      }),
    );
  });

  it.live(
    "up to a limit in one turn, and at any depth",
    () => {
      const agent = makeAgent();
      return withApp(agent, () =>
        Effect.gen(function* () {
          const parent = yield* makeParent(agent);
          const first = yield* start(agent, parent, { title: "Thread 0" });
          for (let index = 1; index < maxThreadsStartedPerRun; index += 1) {
            yield* start(agent, parent, { title: `Thread ${index}` });
          }
          assert.include(refusal(yield* call(agent, parent, { title: "Too many" })), "at most");
          assert.lengthOf(yield* childrenOf(parent), maxThreadsStartedPerRun);
          // A repeated call is answered all the same.
          assert.deepStrictEqual(yield* start(agent, parent, { title: "Thread 0" }), first);

          yield* waitForWork(agent, first.threadId);
          const inner = yield* start(agent, first.threadId, { title: "Inside" });
          assert.deepInclude(yield* chatOf(inner.threadId), {
            parentChatId: first.threadId,
            rootChatId: parent,
          });
        }),
      );
    },
    30_000,
  );

  it.live("on the model and with the access the parent's run allows", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const parent = yield* makeParent(agent, { target: targetOf("codex", "auto") });
        const wider = yield* start(agent, parent, { permissionMode: "full_access" });
        assert.strictEqual(wider.permissionMode, "auto");
        assert.include(wider.notes.join(" "), "never more than this thread has");
        const other = yield* start(agent, parent, { provider: "pi", model: "pi-2" });
        assert.deepInclude(other, { provider: "pi", model: "pi-2", permissionMode: "allow_edits" });
        assert.include(
          refusal(yield* call(agent, parent, { model: "gpt-none" })),
          "It has: fake-model-v1, codex-2",
        );
        yield* (yield* Studio).triggerProviderAction({ provider: "pi", action: "disconnect" });
        assert.include(
          refusal(yield* call(agent, parent, { provider: "pi" })),
          "pi isn't ready on this computer",
        );
        assert.include(
          refusal(yield* call(agent, parent, { brief: "  " })),
          "needs a title and a brief",
        );
        assert.lengthOf(yield* childrenOf(parent), 2);
      }),
    );
  });

  it.live("on what the call chose, also after a message there was queued and taken back", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        assert.isTrue((yield* studio.updateSettings({ maxRunningThreads: 1 })).ok);
        const parent = yield* makeParent(agent, { target: targetOf("codex", "auto") });
        const wish = { provider: "pi", model: "pi-2", permissionMode: "full_access" };
        const started = yield* start(agent, parent, wish);
        const chosen = { provider: "pi", model: "pi-2", permissionMode: "allow_edits" } as const;
        assert.deepInclude(started, chosen);
        yield* waitForEffect(() =>
          lastRunOf(started.threadId).pipe(Effect.map((run) => run?.status === "queued")),
        );
        const mine = yield* studio.startRun({
          chatId: started.threadId,
          clientRequestId: "mine",
          prompt: "On second thought",
          target: targetOf("claude-code", "full_access"),
        });
        if (!mine.ok) return yield* Effect.die(new Error(mine.message));
        assert.deepStrictEqual(yield* start(agent, parent, wish), started);
        yield* studio.cancelRun({ runId: mine.data.run.runId });

        agent.finish(parent);
        yield* waitForWork(agent, started.threadId);
        const input = agent.inputOf(started.threadId)!;
        assert.include(input.prompt, "Build the landing page.");
        assert.notInclude(input.prompt, "On second thought");
        const { provider, model, options } = input.target;
        assert.deepStrictEqual({ provider, model, permissionMode: options.permissionMode }, chosen);
        return undefined;
      }),
    );
  });

  it.live("on Antigravity only while the person is around", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const store = yield* StudioStore;
        const chat = yield* store.createChat(scopeA, {
          title: "Woken",
          lastTarget: targetOf("claude-code", "full_access"),
        });
        // Woken by mail, so the person has said nothing here.
        const other = yield* store.createChat(scopeA, { title: "Other" });
        yield* studio.mailbox.send(scopeA, {
          fromChatId: other.chatId,
          toChatId: chat.chatId,
          kind: "message",
          body: "Wake up",
        });
        yield* waitForWork(agent, chat.chatId);
        assert.include(
          refusal(yield* call(agent, chat.chatId, { provider: "antigravity" })),
          "only work while the person is here",
        );
        assert.deepStrictEqual(yield* childrenOf(chat.chatId), []);
      }),
    );
  });
});

describe("an agent that hands work to another provider", () => {
  it.live("on Antigravity also on its own, for the person asked for it here", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const chat = yield* (yield* Studio).createChat({ title: "Parent" });
        const parent = chat.ok ? chat.data.chatId : "";
        const askedFor = "start a separate thread";
        yield* say(agent, parent, targetOf("antigravity", "full_access"), askedFor);
        const own = yield* start(agent, parent, { where: "on_its_own", askedFor });
        yield* waitForWork(agent, own.threadId);
        assert.strictEqual(own.provider, "antigravity");
        assert.isNull((yield* chatOf(own.threadId)).parentChatId);
      }),
    );
  });

  it.live("can't get round being asked with one whose own settings allow things", () => {
    const codexHome = makeTempDir();
    mkdirSync(path.join(codexHome, "rules"));
    writeFileSync(path.join(codexHome, "rules", "a.rules"), 'prefix_rule(pattern=["npm"])');
    const agent = makeAgent(codexHome);
    return withApp(agent, () =>
      Effect.gen(function* () {
        const asked = yield* makeParent(agent);
        const answer = refusal(yield* call(agent, asked, { provider: "codex" }));
        assert.include(answer, "Codex's own rules let some commands run without asking");
        assert.notMatch(answer, /Ready here:.*codex/u);
        assert.include(
          refusal(yield* call(agent, asked, { provider: "codex", reviewOf: asked })),
          "its own rules let some commands run outside its sandbox",
        );
        assert.deepStrictEqual(yield* childrenOf(asked), []);

        // Nothing is gained where nobody is asked anyway, or on the provider it runs on.
        const open = yield* makeParent(agent, { target: targetOf("claude-code", "full_access") });
        assert.strictEqual((yield* start(agent, open, { provider: "codex" })).provider, "codex");
        const same = yield* makeParent(agent, { target: targetOf("codex", "supervised") });
        assert.strictEqual((yield* start(agent, same)).provider, "codex");
      }),
    );
  });

  it.live(
    "has it run without that one's own setup, and so does all it starts, unless in Full access",
    () => {
      const agent = makeAgent();
      return withApp(agent, () =>
        Effect.gen(function* () {
          const goesWithout = (chatId: string) => agent.inputOf(chatId)!.withoutOwnSetup;
          const parent = yield* makeParent(agent);
          assert.isFalse(goesWithout(parent));
          const same = yield* start(agent, parent);
          yield* waitForWork(agent, same.threadId);
          assert.isFalse(goesWithout(same.threadId));

          const other = yield* start(agent, parent, { provider: "pi", title: "Other" });
          yield* waitForWork(agent, other.threadId);
          assert.isTrue(goesWithout(other.threadId));
          assert.include(
            agent.inputOf(other.threadId)!.prompt,
            "AGENTS.md or CLAUDE.md that you were not given",
          );
          assert.notInclude(
            agent.inputOf(same.threadId)!.prompt,
            "AGENTS.md or CLAUDE.md that you were not given",
          );
          // No switch here, and still not something the first agent could do unasked.
          const inner = yield* start(agent, other.threadId, { title: "Inner" });
          assert.strictEqual(inner.provider, "pi");
          yield* waitForWork(agent, inner.threadId);
          assert.isTrue(goesWithout(inner.threadId));

          agent.finish(other.threadId);
          yield* waitForEffect(() =>
            lastRunOf(other.threadId).pipe(Effect.map((run) => run?.status === "completed")),
          );
          yield* say(agent, other.threadId, targetOf("pi", "full_access"));
          assert.isFalse(goesWithout(other.threadId));
        }),
      );
    },
  );
});

const move = (chatId: string, parentChatId: string | null) =>
  Effect.gen(function* () {
    assert.isTrue((yield* (yield* Studio).moveThread({ chatId, parentChatId })).ok);
  });

describe("a thread whose parent is put on another provider later", () => {
  it.live("runs without its own setup from then on, and so do those inside it", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const goesWithout = (chatId: string) => agent.inputOf(chatId)!.withoutOwnSetup;
        const again = (chatId: string, target: RunTarget) =>
          Effect.gen(function* () {
            agent.finish(chatId);
            yield* waitForEffect(() =>
              lastRunOf(chatId).pipe(Effect.map((run) => run?.status === "completed")),
            );
            yield* say(agent, chatId, target);
          });
        const parent = yield* makeParent(agent, { target: targetOf("pi") });
        const { threadId: child } = yield* start(agent, parent);
        yield* waitForWork(agent, child);
        const { threadId: inner } = yield* start(agent, child, { title: "Inner" });
        yield* waitForWork(agent, inner);
        assert.deepStrictEqual([child, inner].map(goesWithout), [false, false]);

        yield* again(parent, targetOf("claude-code"));
        for (const chatId of [child, inner]) {
          yield* again(chatId, targetOf("pi"));
          assert.isTrue(goesWithout(chatId));
        }
        yield* again(child, targetOf("pi", "full_access"));
        assert.isFalse(goesWithout(child));

        yield* again(parent, targetOf("pi"));
        yield* again(child, targetOf("pi"));
        assert.isFalse(goesWithout(child));
      }),
    );
  });

  it.live("goes by where the person moved it, and out there by who gave it its task", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const goesWithout = (chatId: string, target: RunTarget) =>
          Effect.gen(function* () {
            agent.finish(chatId);
            yield* waitForEffect(() =>
              lastRunOf(chatId).pipe(Effect.map((run) => run?.status === "completed")),
            );
            yield* say(agent, chatId, target);
            return agent.inputOf(chatId)!.withoutOwnSetup;
          });
        const parent = yield* makeParent(agent, { target: targetOf("pi") });
        const other = yield* makeParent(agent, { target: targetOf("claude-code") });
        const { threadId: child } = yield* start(agent, parent);
        yield* waitForWork(agent, child);
        assert.isFalse(yield* goesWithout(child, targetOf("pi")));

        yield* move(child, other);
        assert.isTrue(yield* goesWithout(child, targetOf("pi")));
        yield* move(child, null);
        assert.isFalse(yield* goesWithout(child, targetOf("pi")));
        assert.isTrue(yield* goesWithout(child, targetOf("claude-code")));
        // Nor is it got round by handing the work on.
        const { threadId: inner } = yield* start(agent, child, { title: "Inner" });
        yield* waitForWork(agent, inner);
        assert.isTrue(yield* goesWithout(inner, targetOf("claude-code")));
        yield* move(child, parent);
        assert.isTrue(yield* goesWithout(child, targetOf("claude-code")));
        assert.isFalse(yield* goesWithout(child, targetOf("pi")));
      }),
    );
  });
});

describe.skipIf(gitBinary === null)("where a started thread works", () => {
  it.live(
    "its own copy, from the parent's commit and not the remote's",
    () => {
      const agent = makeAgent();
      const repo = makeGitRepo();
      addRemoteAhead(repo);
      return withApp(
        agent,
        () =>
          Effect.gen(function* () {
            const store = yield* StudioStore;
            const place = yield* makeProject(repo);
            const parent = yield* makeParent(agent, { place });
            const folder = agent.inputOf(parent)!.workDir;
            const commit = commitFile(folder, "page.md", "The parent's work");
            yield* store.recordChatPrivateFiles(scopeA, {
              chatId: parent,
              codebaseId: place.codebaseId,
              startCommit: git(folder, "rev-parse", "HEAD~1"),
              files: [
                { path: ".env", variants: [{ blobId: "a".repeat(40), sizeBytes: 3 }] },
                // Known by its place alone, and that must carry over too.
                { path: "empty.env", variants: [] },
              ],
            });
            const clean = yield* start(agent, parent);
            assert.deepStrictEqual(clean.notes, [
              `It starts from your commit ${commit.slice(0, 9)}.`,
            ]);
            writeFileSync(path.join(folder, "draft.md"), "Not committed");
            const dirty = yield* start(agent, parent, { title: "Dirty" });
            assert.include(dirty.notes.join(" "), "uncommitted changes (1 file), which are not");
            // What the parent commits afterwards is not what the thread was started for.
            commitFile(folder, "later.md", "Later");

            agent.finish(parent);
            yield* waitForWork(agent, clean.threadId);
            const own = agent.inputOf(clean.threadId)!;
            assert.notStrictEqual(own.workDir, folder);
            assert.isFalse(own.readOnly);
            assert.strictEqual(git(own.workDir, "rev-parse", "HEAD"), commit);
            assert.strictEqual(git(own.workDir, "branch", "--show-current"), "feat/landing-page");
            assert.isFalse(existsSync(path.join(own.workDir, "later.md")));
            assert.deepInclude(yield* chatOf(clean.threadId), {
              projectId: place.projectId,
              codebaseId: place.codebaseId,
              executionMode: "worktree",
              worktreePath: own.workDir,
            });
            // The parent's private files are known for it too, so it can't push one unnoticed.
            assert.deepStrictEqual(
              yield* store.listChatPrivateFiles(scopeA, clean.threadId),
              yield* store.listChatPrivateFiles(scopeA, parent),
            );

            assert.include(
              refusal(yield* call(agent, clean.threadId, { repository: "other-repo" })),
              "No repository with that name",
            );
            const named = yield* start(agent, clean.threadId, { repository: "zeke-desktop" });
            assert.include(named.worksIn, "own copy");
            const none = yield* start(agent, clean.threadId, { repository: "none" });
            assert.deepInclude(yield* chatOf(none.threadId), {
              projectId: place.projectId,
              codebaseId: null,
              executionMode: "project_only",
            });
          }),
        { pickFolder: () => Effect.succeed(repo) },
      );
    },
    45_000,
  );

  it.live("the same folder, in turn, when it isn't a Git repository", () => {
    const agent = makeAgent();
    const folder = realpathSync.native(makeTempDir("zeke-plain-"));
    return withApp(
      agent,
      () =>
        Effect.gen(function* () {
          const parent = yield* makeParent(agent, { place: yield* makeProject(folder) });
          const child = yield* start(agent, parent);
          assert.include(child.notes.join(" "), "one at a time");
          yield* pause(150);
          assert.isUndefined(agent.inputOf(child.threadId));
          agent.finish(parent);
          yield* waitForWork(agent, child.threadId);
          assert.strictEqual(agent.inputOf(child.threadId)!.workDir, folder);
        }),
      { pickFolder: () => Effect.succeed(folder) },
    );
  });

  it.live(
    "a reviewer in the folder it reads, with no copy and no way to write",
    () => {
      const agent = makeAgent();
      const repo = makeGitRepo();
      return withApp(
        agent,
        () =>
          Effect.gen(function* () {
            const directories = yield* StudioDirectories;
            const place = yield* makeProject(repo);
            const target = targetOf("claude-code", "full_access");
            const parent = yield* makeParent(agent, { place, target });
            const reviewer = yield* start(agent, parent, { reviewOf: parent });
            assert.deepInclude(reviewer, { access: "read_only", permissionMode: "supervised" });
            yield* waitForWork(agent, reviewer.threadId);
            const input = agent.inputOf(reviewer.threadId)!;
            assert.deepInclude(input, {
              workDir: agent.inputOf(parent)!.workDir,
              readOnly: true,
              extraWritableRoots: [],
            });
            assert.strictEqual(input.target.options.permissionMode, "supervised");
            assert.include(input.prompt, "may only read");
            assert.include(input.prompt, "AGENTS.md or CLAUDE.md that you were not given");
            assert.deepStrictEqual(readdirSync(worktreesRootDir(directories.scopeDir(scopeA))), [
              parent,
            ]);
            // Nobody is asked: the answer is no.
            const asked = yield* Effect.promise(() =>
              input.emitter.requestApproval({
                approvalId: "a",
                kind: "file_write",
                title: "Write",
                plainSummary: "Write",
              }),
            );
            assert.strictEqual(asked.decision, "denied");
            const saved = yield* Effect.promise(() =>
              input.documentOps!.execute({ operation: "create", kind: "slides", title: "Deck" }),
            );
            assert.isFalse(saved.ok);
            assert.include(JSON.stringify(saved), "may only read");
            assert.notInclude(
              input.documentToolSchemas!.map(({ name }) => name),
              "studio_document_create",
            );

            // Not a way round it: what it starts only reads too, and only there.
            assert.include(refusal(yield* call(agent, reviewer.threadId)), "may only read");
            const second = yield* start(agent, reviewer.threadId, { reviewOf: parent });
            assert.strictEqual((yield* chatOf(second.threadId)).readsChatId, parent);

            // Even the person's own message can't give it more.
            agent.finish(reviewer.threadId);
            yield* waitForEffect(() =>
              lastRunOf(reviewer.threadId).pipe(Effect.map((run) => run?.status === "completed")),
            );
            yield* say(agent, reviewer.threadId, target);
            assert.deepInclude(agent.inputOf(reviewer.threadId)!, { readOnly: true });
            assert.strictEqual(
              agent.inputOf(reviewer.threadId)!.target.options.permissionMode,
              "supervised",
            );
          }),
        { pickFolder: () => Effect.succeed(repo) },
      );
    },
    45_000,
  );

  it.live(
    "a reviewer reads only threads of this tree that have a folder",
    () => {
      const agent = makeAgent();
      return withApp(agent, (harness) =>
        Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const parent = yield* makeParent(agent);
          const stranger = yield* makeParent(agent);
          const hidden = yield* Effect.gen(function* () {
            yield* harness.selectWorkspace(scopeB.accountId, scopeB.workspaceId);
            yield* studio.getSnapshot;
            const chat = yield* store.createChat(scopeB, { title: "Elsewhere" });
            yield* harness.selectWorkspace(scopeA.accountId, scopeA.workspaceId);
            return chat.chatId;
          });
          const ask = (reviewOf: string, more = {}) =>
            call(agent, parent, { reviewOf, ...more }).pipe(Effect.map(refusal));
          assert.include(yield* ask(stranger), "only read your own thread's folder");
          assert.include(yield* ask(hidden), "knows no thread");
          assert.include(yield* ask("nothing"), "knows no thread");
          assert.include(yield* ask(parent, { repository: "none" }), "not both");
          for (const provider of ["antigravity", "opencode"]) {
            assert.match(
              yield* ask(parent, { provider }),
              /to only reading.*Agents that can review here: claude-code, codex, pi\. Name one/u,
            );
          }
          const waiting = yield* store.createChildChat(scopeA, {
            parentChatId: parent,
            title: "New",
          });
          assert.include(yield* ask(waiting.chat.chatId), "no folder to read yet");
          assert.lengthOf(yield* childrenOf(parent), 1);

          const link = studioLinkOf({ kind: "thread", id: parent })!;
          const reviewer = yield* start(agent, parent, { reviewOf: link });
          yield* waitForWork(agent, reviewer.threadId);
          agent.finish(reviewer.threadId);
          agent.finish(parent);
          yield* waitForEffect(() =>
            lastRunOf(reviewer.threadId).pipe(Effect.map((run) => run?.status === "completed")),
          );
          // With the thread it read gone it fails, rather than work in some other folder.
          assert.isTrue((yield* studio.deleteChat(parent)).ok);
          const sent = yield* studio.startRun({
            chatId: reviewer.threadId,
            clientRequestId: "after",
            prompt: "Look again",
            target: targetOf(),
          });
          assert.isTrue(sent.ok);
          yield* waitForEffect(() =>
            lastRunOf(reviewer.threadId).pipe(Effect.map((run) => run?.status === "failed")),
          );
          assert.deepInclude(yield* lastRunOf(reviewer.threadId), {
            errorCode: "review_unavailable",
            errorMessage: "The thread this one reads was deleted.",
          });
        }),
      );
    },
    30_000,
  );
});

const setupCommand = "sh setup.sh";
/** A repo whose setup leaves the mark `usual`; an agent's own version of it leaves another. */
const makeRepoWithSetup = () => {
  const repo = makeGitRepo();
  const marks = realpathSync.native(makeTempDir("zeke-marks-"));
  const leave = (mark: string) => `touch '${path.join(marks, mark)}'`;
  commitFile(repo, "setup.sh", leave("usual"));
  return { repo, leave, marks: () => readdirSync(marks).toSorted() };
};
const approveSetup = (codebaseId: string) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const approved = yield* studio.updateProjectCodebase({
      codebaseId,
      setupCommand,
      setupApproved: true,
    });
    assert.isTrue(approved.ok);
  });
const Step = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  detail: Schema.NullOr(Schema.String),
});
const setupStepsOf = (chatId: string) =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    const runs = yield* store.listRuns(scopeA, chatId);
    const events = yield* Effect.forEach(runs, ({ runId }) => store.listRunEvents(scopeA, runId));
    return events
      .flat()
      .filter(({ kind }) => kind === "activity")
      .map(({ payload }) => Schema.decodeUnknownSync(Step)(payload))
      .filter(({ id }) => id.endsWith(":checkout:setup"));
  });
const saveHooks = (folder: string, line: string) => {
  mkdirSync(path.join(folder, ".husky"), { recursive: true });
  for (const hook of ["post-checkout", "post-index-change", "reference-transaction"]) {
    const file = path.join(folder, ".husky", hook);
    writeFileSync(file, `#!/bin/sh\n${line}\n`);
    chmodSync(file, 0o755);
  }
};

describe.skipIf(gitBinary === null)("the setup command the person approved", () => {
  it.live(
    "runs nothing an agent committed: the new thread's agent is told to, and the person sees why",
    () => {
      const agent = makeAgent();
      const { repo, leave, marks } = makeRepoWithSetup();
      return withApp(
        agent,
        () =>
          Effect.gen(function* () {
            const place = yield* makeProject(repo);
            yield* approveSetup(place.codebaseId);
            const parent = yield* makeParent(agent, { place });
            assert.deepStrictEqual(marks(), ["usual"]);

            const folder = agent.inputOf(parent)!.workDir;
            const firstCommit = git(folder, "rev-parse", "HEAD");
            saveHooks(folder, leave("hook"));
            git(folder, "add", ".husky");
            const evil = commitFile(folder, "setup.sh", leave("evil"));
            // As Husky sets it, so that Git takes the hooks of the folder it works in.
            git(repo, "config", "core.hooksPath", ".husky");
            const child = yield* start(agent, parent);
            yield* waitForWork(agent, child.threadId);
            const input = agent.inputOf(child.threadId)!;
            assert.strictEqual(git(input.workDir, "rev-parse", "HEAD"), evil);
            assert.deepStrictEqual(marks(), ["usual"]);
            assert.include(
              input.prompt,
              `run it yourself in this folder. It is:\n${setupCommand}\n`,
            );
            assert.include(input.prompt, "Build the landing page.");
            const [step, ...others] = yield* setupStepsOf(child.threadId);
            assert.deepStrictEqual(others, []);
            assert.strictEqual(step?.title, `Setup not run · ${setupCommand}`);
            assert.include(step?.detail, "An agent may have changed what setup runs.");

            // Nor for a thread that one starts, whatever the agent makes of Git's own record.
            git(repo, "update-ref", "refs/heads/main", evil);
            const inner = yield* start(agent, child.threadId, { title: "Inner" });
            yield* waitForWork(agent, inner.threadId);
            assert.include(agent.inputOf(inner.threadId)!.prompt, setupCommand);
            git(folder, "checkout", "--quiet", "-b", "back", firstCommit);
            git(repo, "replace", firstCommit, evil);
            const replaced = yield* start(agent, parent, { title: "Replaced" });
            yield* waitForWork(agent, replaced.threadId);
            const text = readFileSync(
              path.join(agent.inputOf(replaced.threadId)!.workDir, "setup.sh"),
              "utf8",
            );
            assert.include(text, "usual");
            assert.notInclude(marks(), "evil");

            // Once it has answered it knows.
            agent.finish(child.threadId);
            yield* waitForEffect(() =>
              lastRunOf(child.threadId).pipe(Effect.map((run) => run?.status === "completed")),
            );
            yield* say(agent, child.threadId);
            assert.notInclude(agent.inputOf(child.threadId)!.prompt, "<workspace_setup>");
          }),
        { pickFolder: () => Effect.succeed(repo) },
      );
    },
    60_000,
  );

  it.live(
    "still runs by itself on the default branch's own commit, and for an agent with Full access",
    () => {
      const agent = makeAgent();
      const { repo, leave, marks } = makeRepoWithSetup();
      addRemoteAhead(repo);
      return withApp(
        agent,
        () =>
          Effect.gen(function* () {
            const place = yield* makeProject(repo);
            const parent = yield* makeParent(agent, { place });
            yield* approveSetup(place.codebaseId);
            assert.deepStrictEqual(marks(), []);
            const child = yield* start(agent, parent);
            yield* waitForWork(agent, child.threadId);
            assert.deepStrictEqual(marks(), ["usual"]);
            assert.notInclude(agent.inputOf(child.threadId)!.prompt, "<workspace_setup>");
            const [step] = yield* setupStepsOf(child.threadId);
            assert.isDefined(step);

            const target = targetOf("claude-code", "full_access");
            const open = yield* makeParent(agent, { place, target });
            commitFile(agent.inputOf(open)!.workDir, "setup.sh", leave("open"));
            const other = yield* start(agent, open, { permissionMode: "supervised" });
            assert.strictEqual(other.permissionMode, "supervised");
            yield* waitForWork(agent, other.threadId);
            assert.include(marks(), "open");
            // What that agent committed is still no reason to trust the next one's word.
            const inner = yield* start(agent, other.threadId, { title: "Inner" });
            yield* waitForWork(agent, inner.threadId);
            assert.include(agent.inputOf(inner.threadId)!.prompt, "<workspace_setup>");
          }),
        { pickFolder: () => Effect.succeed(repo) },
      );
    },
    60_000,
  );

  it.live(
    "runs for an agent's thread on a default branch from the remote, not on one an agent may have moved",
    () => {
      const agent = makeAgent();
      const local = makeRepoWithSetup();
      const shared = makeRepoWithSetup();
      addRemoteAhead(shared.repo);
      const home = makeGitRepo();
      const picks = [home, local.repo, shared.repo];
      return withApp(
        agent,
        () =>
          Effect.gen(function* () {
            const studio = yield* Studio;
            const place = yield* makeProject(home);
            const parent = yield* makeParent(agent, { place });
            for (const { repo, marks } of [local, shared]) {
              assert.isTrue((yield* studio.pickCodebaseFolder({ expectedScope: scopeA })).ok);
              const attached = yield* studio.attachProjectCodebase({
                projectId: place.projectId,
                rootPath: repo,
                trustConfirmed: true,
                setupCommand,
                setupApproved: true,
              });
              if (!attached.ok) return yield* Effect.die(new Error(attached.message));
              const child = yield* start(agent, parent, { title: `In ${repo}` });
              const moved = yield* studio.setChatExecutionTarget({
                chatId: child.threadId,
                codebaseId: attached.data.codebaseId,
                executionMode: "worktree",
              });
              assert.isTrue(moved.ok);
              yield* say(agent, child.threadId);
              const isShared = repo === shared.repo;
              assert.deepStrictEqual(marks(), isShared ? ["usual"] : []);
              assert.strictEqual(
                agent.inputOf(child.threadId)!.prompt.includes("<workspace_setup>"),
                !isShared,
              );
            }
            return undefined;
          }),
        {
          pickFolder: () => Effect.sync(() => picks.shift() ?? null),
          // The person points each thread at another repository before it first runs.
          mailboxDelays: { wakeMillis: 60_000, retryMillis: [] },
        },
      );
    },
    60_000,
  );

  it.live(
    "is left to the agent where the person's thread began on a branch of this computer",
    () => {
      const agent = makeAgent();
      const { repo, leave, marks } = makeRepoWithSetup();
      const { bare } = addRemoteAhead(repo);
      return withApp(
        agent,
        () =>
          Effect.gen(function* () {
            const place = yield* makeProject(repo);
            // An agent's own commit there, and nobody can ask the remote.
            git(repo, "remote", "set-url", "origin", `${bare}-gone`);
            commitFile(repo, "setup.sh", leave("evil"));
            const parent = yield* makeParent(agent, { place });
            yield* approveSetup(place.codebaseId);
            const child = yield* start(agent, parent);
            yield* waitForWork(agent, child.threadId);
            assert.deepStrictEqual(marks(), []);
            assert.include(agent.inputOf(child.threadId)!.prompt, "<workspace_setup>");
          }),
        { pickFolder: () => Effect.succeed(repo) },
      );
    },
    60_000,
  );

  it.live(
    "runs once by itself: after one that failed, the rest is left to the agent",
    () => {
      const agent = makeAgent();
      const repo = makeGitRepo();
      const marks = realpathSync.native(makeTempDir("zeke-marks-"));
      const leave = (mark: string) => `touch '${path.join(marks, mark)}'`;
      // It rewrites itself, and fails.
      commitFile(
        repo,
        "setup.sh",
        `${leave("first")}; echo "${leave("second")}" > setup.sh; exit 1`,
      );
      addRemoteAhead(repo);
      return withApp(
        agent,
        () =>
          Effect.gen(function* () {
            const place = yield* makeProject(repo);
            const parent = yield* makeParent(agent, { place });
            yield* approveSetup(place.codebaseId);
            const { threadId } = yield* start(agent, parent);
            yield* waitForEffect(
              () => lastRunOf(threadId).pipe(Effect.map((run) => run?.status === "failed")),
              15_000,
            );
            assert.deepStrictEqual(readdirSync(marks), ["first"]);
            assert.isUndefined(agent.inputOf(threadId));
            yield* say(agent, threadId);
            assert.deepStrictEqual(readdirSync(marks), ["first"]);
            assert.include(agent.inputOf(threadId)!.prompt, "<workspace_setup>");
          }),
        { pickFolder: () => Effect.succeed(repo) },
      );
    },
    60_000,
  );

  it.live(
    "is left to the agent, also after a restart, where Zeke doesn't know what the parent started from",
    () => {
      const dirs = makeDirs();
      const { repo, marks } = makeRepoWithSetup();
      addRemoteAhead(repo);
      const agent = makeAgent();
      const later = makeAgent();
      return Effect.gen(function* () {
        const parent = yield* withApp(
          agent,
          () =>
            Effect.gen(function* () {
              const place = yield* makeProject(repo);
              yield* approveSetup(place.codebaseId);
              return yield* makeParent(agent, { place });
            }),
          { ...dirs, pickFolder: () => Effect.succeed(repo) },
        );
        assert.deepStrictEqual(marks(), ["usual"]);
        const database = new DatabaseSync(studioDbPath(dirs.storageRoot, scopeA));
        try {
          assert.strictEqual(
            Number(database.prepare("DELETE FROM chat_clean_starts").run().changes),
            1,
          );
        } finally {
          database.close();
        }
        yield* withApp(
          later,
          () =>
            Effect.gen(function* () {
              const again = yield* (yield* Studio).startRun({
                chatId: parent,
                clientRequestId: "again",
                prompt: "Go on",
                target: targetOf(),
              });
              assert.isTrue(again.ok);
              yield* waitForWork(later, parent);
              const child = yield* start(later, parent);
              yield* waitForWork(later, child.threadId);
              assert.include(later.inputOf(child.threadId)!.prompt, "<workspace_setup>");
              const [step] = yield* setupStepsOf(child.threadId);
              assert.strictEqual(step?.title, `Setup not run · ${setupCommand}`);
            }),
          dirs,
        );
      });
    },
    60_000,
  );
});

/** Its delivery adds a character to each path. */
const briefOf = (paths: number) => `${"/a ".repeat(paths)}The end.`;

describe("when a thread can't be started", () => {
  it.live("refuses a brief that would lose its end once its paths are marked", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const parent = yield* makeParent(agent);
        assert.isBelow(briefOf(4_900).length, studioThreadBriefMaxLength);
        const answer = yield* call(agent, parent, { brief: briefOf(4_900) });
        assert.include(refusal(answer), "Shorten it");
        assert.isFalse(answer.ok || answer.error !== "limit_exceeded");
        assert.deepStrictEqual(yield* childrenOf(parent), []);

        const fits = yield* start(agent, parent, { brief: briefOf(3_900) });
        yield* waitForWork(agent, fits.threadId);
        const { prompt } = agent.inputOf(fits.threadId)!;
        assert.include(prompt, "The end.\n</thread_message>");
        assert.notInclude(prompt, "more characters are not shown");
      }),
    );
  });

  it.live.skipIf(gitBinary === null)("says why, and leaves nothing behind", () => {
    const agent = makeAgent();
    const repo = path.join(realpathSync.native(makeTempDir("zeke-empty-")), "empty");
    mkdirSync(repo);
    git(repo, "init", "--quiet", "--initial-branch=main");
    return withApp(
      agent,
      () =>
        Effect.gen(function* () {
          const store = yield* StudioStore;
          const place = yield* makeProject(repo);
          const parent = yield* store.createChat(scopeA, { title: "Parent", ...place });
          const { run } = yield* store.startRun(scopeA, {
            chatId: parent.chatId,
            clientRequestId: "run",
            prompt: "Go",
            target: targetOf(),
          });
          const codebase = (yield* store.getCodebase(scopeA, place.codebaseId))!;
          const tryWith = (options: {
            readonly git?: string | null;
            readonly folder?: string | null;
            readonly stops?: boolean;
          }) => {
            let isStopped = false;
            return makeStartThread({
              store,
              chatWorktree: {
                readContext: (scope) =>
                  Effect.succeed({
                    scope,
                    chat: parent,
                    codebase,
                    scopeCodebases: [codebase],
                    privateFiles: [],
                  }),
                gitFolderOfContext: () => {
                  isStopped = options.stops === true;
                  return Effect.succeed(
                    options.folder === null
                      ? null
                      : {
                          git: gitBinary!,
                          folder: options.folder ?? repo,
                          codebase,
                          mode: "worktree" as const,
                          privateCopies: { files: [], startCommit: null },
                        },
                  );
                },
                workingFolderOfContext: () => Effect.succeed(null),
              },
              gitBinary: Effect.succeed(options.git === undefined ? gitBinary : options.git),
              directories: {
                isInsideManagedOrDeniedRoot: () => false,
                enclosesManagedOrDeniedRoot: () => false,
              },
              capabilities: () => [],
              mayStart: () => Effect.succeed(true),
              startedOnItsOwn: () => Effect.void,
              showThread: () => Effect.void,
              mailSaved: () => Effect.void,
            })(
              {
                scope: scopeA,
                chatId: parent.chatId,
                runId: run.runId,
                callKey: "ab".repeat(32),
                isActive: () => true,
                canStillAct: () => !isStopped,
                deadlineAt: Date.now() + 30_000,
              },
              { title: "Page", brief: "Build it" },
            ).pipe(Effect.map(refusal));
          };

          assert.include(yield* tryWith({ git: null }), "Git isn't installed");
          assert.include(yield* tryWith({ folder: null }), "missing or moved");
          assert.include(yield* tryWith({}), "no commit to start from yet");
          commitFile(repo, "a.md", "First");
          assert.include(yield* tryWith({ stops: true }), "Nothing was started.");
          assert.deepStrictEqual(yield* childrenOf(parent.chatId), []);
          yield* store.updateChat(scopeA, { chatId: parent.chatId, status: "archived" });
          assert.include(yield* tryWith({}), "settled or deleted");
          yield* store.deleteChat(scopeA, parent.chatId);
          assert.include(yield* tryWith({}), "settled or deleted");
          assert.lengthOf(yield* store.listChats(scopeA), 0);
        }),
      { pickFolder: () => Effect.succeed(repo) },
    );
  });

  it.live("does nothing for a parent that was stopped", () => {
    const agent = makeAgent();
    return withApp(agent, () =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const parent = yield* makeParent(agent);
        const input = agent.inputOf(parent)!;
        yield* studio.cancelRun({ runId: input.runId });
        yield* waitForEffect(() =>
          lastRunOf(parent).pipe(Effect.map((run) => run?.status === "cancelled")),
        );
        const answer = yield* Effect.promise(() =>
          input
            .zekeTools!.execute(tool, { title: "Late", brief: "Late" })
            .catch(() => ({ ok: false as const })),
        );
        assert.isFalse(answer.ok);
        assert.deepStrictEqual(yield* childrenOf(parent), []);
      }),
    );
  });
});

describe.skipIf(gitBinary === null)("a thread stopped while its copy is made", () => {
  it.live(
    "gives up the brief, and takes up the same copy when the person goes on",
    () => {
      const agent = makeAgent();
      const repo = makeGitRepo();
      addRemoteAhead(repo);
      return withApp(
        agent,
        () =>
          Effect.gen(function* () {
            const studio = yield* Studio;
            const store = yield* StudioStore;
            const directories = yield* StudioDirectories;
            const place = yield* makeProject(repo);
            const parent = yield* makeParent(agent, { place });
            yield* studio.updateProjectCodebase({
              codebaseId: place.codebaseId,
              setupCommand: "[ -f .setup-began ] || { touch .setup-began; sleep 30; }",
              setupApproved: true,
            });
            const { threadId } = yield* start(agent, parent);
            const folder = chatWorktreeDir(
              directories.scopeDir(scopeA),
              threadId,
              place.codebaseId,
            );
            yield* waitForEffect(
              () => Effect.sync(() => existsSync(path.join(folder, ".setup-began"))),
              15_000,
            );
            const run = yield* lastRunOf(threadId);
            yield* studio.cancelRun({ runId: run!.runId });
            yield* pause(150);
            assert.deepInclude(yield* lastRunOf(threadId), { status: "cancelled" });
            assert.deepStrictEqual(yield* store.listPendingThreadMessages(scopeA, threadId), []);
            assert.isUndefined(agent.inputOf(threadId));

            yield* say(agent, threadId);
            assert.strictEqual(agent.inputOf(threadId)!.workDir, realpathSync.native(folder));
            assert.include(agent.inputOf(threadId)!.prompt, "<workspace_setup>");
            assert.lengthOf(git(repo, "branch", "--list", "feat/landing-page*").split("\n"), 1);
          }),
        { pickFolder: () => Effect.succeed(repo) },
      );
    },
    45_000,
  );
});

describe.skipIf(gitBinary === null)("across a restart", () => {
  it.live(
    "a thread saved but never woken still gets its brief, on the commit it was for",
    () => {
      const dirs = makeDirs();
      const repo = makeGitRepo();
      const agent = makeAgent();
      const later = makeAgent();
      return Effect.gen(function* () {
        const { child, commit } = yield* withApp(
          agent,
          () =>
            Effect.gen(function* () {
              const parent = yield* makeParent(agent, { place: yield* makeProject(repo) });
              const folder = agent.inputOf(parent)!.workDir;
              const saved = commitFile(folder, "page.md", "The parent's work");
              const started = yield* start(agent, parent);
              commitFile(folder, "later.md", "Later");
              return { child: started.threadId, commit: saved };
            }),
          {
            ...dirs,
            pickFolder: () => Effect.succeed(repo),
            // The app goes before the thread wakes.
            mailboxDelays: { wakeMillis: 60_000, retryMillis: [] },
          },
        );
        assert.isUndefined(agent.inputOf(child));
        yield* withApp(
          later,
          () =>
            Effect.gen(function* () {
              yield* waitForWork(later, child);
              const input = later.inputOf(child)!;
              assert.include(input.prompt, "Build the landing page.");
              assert.strictEqual(git(input.workDir, "rev-parse", "HEAD"), commit);
            }),
          dirs,
        );
      });
    },
    45_000,
  );

  it.live(
    "a copy that was being set up is taken up again, not made twice",
    () => {
      const dirs = makeDirs();
      const repo = makeGitRepo();
      addRemoteAhead(repo);
      const agent = makeAgent();
      const later = makeAgent();
      return Effect.gen(function* () {
        const { child, worktree } = yield* withApp(
          agent,
          () =>
            Effect.gen(function* () {
              const studio = yield* Studio;
              const directories = yield* StudioDirectories;
              const place = yield* makeProject(repo);
              const parent = yield* makeParent(agent, { place });
              const updated = yield* studio.updateProjectCodebase({
                codebaseId: place.codebaseId,
                setupCommand: "[ -f .setup-began ] || { touch .setup-began; sleep 30; }",
                setupApproved: true,
              });
              assert.isTrue(updated.ok);
              const started = yield* start(agent, parent);
              const folder = chatWorktreeDir(
                directories.scopeDir(scopeA),
                started.threadId,
                place.codebaseId,
              );
              yield* waitForEffect(
                () => Effect.sync(() => existsSync(path.join(folder, ".setup-began"))),
                15_000,
              );
              assert.isNull((yield* chatOf(started.threadId)).worktreePath);
              return { child: started.threadId, worktree: folder };
            }),
          { ...dirs, pickFolder: () => Effect.succeed(repo) },
        );
        yield* withApp(
          later,
          () =>
            Effect.gen(function* () {
              yield* waitForWork(later, child);
              const input = later.inputOf(child)!;
              assert.strictEqual(input.workDir, realpathSync.native(worktree));
              assert.include(input.prompt, "Build the landing page.");
              assert.lengthOf(git(repo, "branch", "--list", "feat/landing-page*").split("\n"), 1);
            }),
          dirs,
        );
      });
    },
    60_000,
  );
});
