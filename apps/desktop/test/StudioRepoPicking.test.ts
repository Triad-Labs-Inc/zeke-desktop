import { assert, describe, it } from "@effect/vitest";
import {
  type RunTarget,
  type StudioPermissionMode,
  type StudioProvider,
  studioProviders,
  type ZekeToolResponse,
} from "@zeke/shared";
import {
  isStudioRepositoryQuestion,
  readStudioAnswer,
  studioRepositoryQuestionText,
} from "@zeke/shared/studioQuestions";
import { Effect } from "effect";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { RunnerSupervisor } from "../src/main/studio/RunnerSupervisor.ts";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import type { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import { findPersonsWords } from "../src/main/studio/studioPersonsWords.ts";
import { chatWorktreeDir } from "../src/main/studio/studioWorktrees.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { AdapterRunInput, HarnessAdapter } from "../src/runner/HarnessAdapter.ts";
import type { StudioQuestionReply } from "../src/studioIpc.ts";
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
 * Picking the repository a thread works in, by an agent or by the person,
 * through the whole of Main with a real store and real Git. The test plays
 * every agent; every run is held until it ends it.
 */

/** Versions `readOnlyAgents.ts` lets work in a repository its parent has nothing to do with. */
const versions: Readonly<Record<StudioProvider, string>> = {
  "claude-code": "2.1.358",
  codex: "0.180.0",
  antigravity: "99.0.0",
  opencode: "1.17.0",
  pi: "1.11.0",
};

const makeAgent = (codexHome = makeTempDir()) => {
  const inputs: Array<AdapterRunInput> = [];
  const endings = new Map<string, () => void>();
  const adapterFor = (provider: StudioProvider): HarnessAdapter => {
    const fake = makeFakeAdapter({ provider, generateTitle: null });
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
    call: (chatId: string, tool: string, args: Readonly<Record<string, unknown>> = {}) =>
      Effect.promise(() => inputOf(chatId)!.zekeTools!.execute(tool, args)),
    finish: (chatId: string) => endings.get(inputOf(chatId)?.runId ?? "")?.(),
  };
};
type Agent = ReturnType<typeof makeAgent>;

/** What the system's folder dialog answers next. */
const dialog = { folder: null as string | null };

const withApp = <A, E>(
  agent: Agent,
  work: (
    harness: StudioServiceHarness,
  ) => Effect.Effect<A, E, Studio | StudioStore | RunnerSupervisor | StudioDirectories>,
  options?: Parameters<typeof makeStudioHarness>[0],
) => {
  const harness = makeStudioHarness({
    adapters: () => agent.adapters,
    mailboxDelays: { wakeMillis: 20, retryMillis: [20, 20] },
    pickFolder: () => Effect.succeed(dialog.folder),
    ...options,
  });
  return Effect.gen(function* () {
    yield* (yield* RunnerSupervisor).waitUntilReady();
    yield* (yield* Studio).getCapabilities(true);
    return yield* work(harness);
  }).pipe(Effect.provide(harness.layer));
};

const dataOf = (answer: ZekeToolResponse): Record<string, unknown> => {
  if (!answer.ok) throw new Error(answer.message);
  return Object.fromEntries(Object.entries(answer.data ?? {}));
};
const refusal = (answer: ZekeToolResponse): string => {
  assert.isFalse(answer.ok);
  return answer.ok ? "" : answer.message;
};
const got = <A>(
  answer:
    { readonly ok: true; readonly data: A } | { readonly ok: false; readonly message: string },
): A => {
  if (!answer.ok) throw new Error(answer.message);
  return answer.data;
};

const makeProject = (name: string) =>
  Effect.gen(function* () {
    return got(yield* (yield* Studio).createProject({ name })).projectId;
  });
const link = (projectId: string | null, folder: string, privateFiles?: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    dialog.folder = folder;
    got(yield* studio.pickCodebaseFolder());
    return got(
      yield* studio.attachProjectCodebase({
        projectId,
        rootPath: folder,
        trustConfirmed: true,
        ...(privateFiles === undefined
          ? {}
          : { privateFiles: { files: privateFiles, skipped: [], addsNew: false } }),
      }),
    );
  });

const targetOf = (
  provider: StudioProvider = "claude-code",
  permissionMode: StudioPermissionMode = "allow_edits",
): RunTarget => {
  const target = makeBaseTarget(undefined, provider);
  return { ...target, options: { ...target.options, permissionMode } };
};
const waitForWork = (agent: Agent, chatId: string, runs = 1) =>
  waitForEffect(
    () => Effect.sync(() => agent.inputs.filter((input) => input.chatId === chatId).length >= runs),
    15_000,
  );
/** A thread of the person's with its agent at work. */
const makeThread = (
  agent: Agent,
  place: { readonly projectId?: string; readonly codebaseId?: string } = {},
  target = targetOf(),
) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const { chatId } = got(yield* studio.createChat({ title: "Launch plan", ...place }));
    got(yield* studio.startRun({ chatId, clientRequestId: `go-${chatId}`, prompt: "Go", target }));
    yield* waitForWork(agent, chatId);
    return chatId;
  });
const start = (agent: Agent, chatId: string, repository: string, more = {}) =>
  agent.call(chatId, "zeke_start_thread", {
    title: "Landing page",
    brief: "Build the landing page.",
    repository,
    ...more,
  });
/** The folder a started thread works in, once its agent is there. */
const workFolder = (agent: Agent, answer: ZekeToolResponse) =>
  Effect.gen(function* () {
    const chatId = String(dataOf(answer).threadId);
    yield* waitForWork(agent, chatId);
    return { chatId, folder: agent.inputOf(chatId)!.workDir };
  });

/** Whether a thread's last run went without what its repository or the person set up. */
const held = (agent: Agent, chatId: string) => agent.inputOf(chatId)!.withoutOwnSetup;
const say = (agent: Agent, chatId: string, target: RunTarget) =>
  Effect.gen(function* () {
    const runs = agent.inputs.filter((input) => input.chatId === chatId).length;
    const clientRequestId = `say-${chatId}-${runs}-${target.options.permissionMode}`;
    const request = { chatId, clientRequestId, prompt: "Go on", target };
    got(yield* (yield* Studio).startRun(request));
    yield* waitForWork(agent, chatId, runs + 1);
  });
const ended = (chatId: string) =>
  waitForEffect(() =>
    Effect.gen(function* () {
      const runs = yield* (yield* StudioStore).listRuns(scopeA, chatId);
      return runs.at(-1)?.status === "completed";
    }),
  );

const askWhich = (agent: Agent, chatId: string) =>
  agent
    .call(chatId, "zeke_ask_user", { about: "repository", onlyPerson: true })
    .pipe(Effect.map((answer) => String(dataOf(answer).questionId)));
const reply = (questionId: string, given: StudioQuestionReply) =>
  Effect.gen(function* () {
    return yield* (yield* Studio).answerQuestion({ questionId, reply: given });
  });
const choose = (questionId: string, codebaseId: string) =>
  reply(questionId, { kind: "repository", codebaseId });
const openQuestions = Effect.gen(function* () {
  return (yield* (yield* Studio).getSnapshot).questionsForPerson ?? [];
});

describe("the repositories an agent hears of", () => {
  it.live.skipIf(gitBinary === null)(
    "are its project's, and by name only those of other projects",
    () => {
      const agent = makeAgent();
      const site = makeGitRepo("triad-site");
      const web = makeGitRepo("zeke-web");
      const notes = realpathSync.native(makeTempDir("notes-"));
      return withApp(agent, ({ selectWorkspace }) =>
        Effect.gen(function* () {
          const studio = yield* Studio;
          yield* selectWorkspace(scopeB.accountId, scopeB.workspaceId);
          const hidden = yield* link(yield* makeProject("Hidden"), makeGitRepo("hidden-repo"));
          yield* selectWorkspace(scopeA.accountId, scopeA.workspaceId);

          const launch = yield* makeProject("Launch");
          const other = yield* makeProject("Web");
          const own = yield* link(launch, site);
          const folder = yield* link(launch, notes);
          const away = yield* link(other, web);
          // One folder linked twice is no repository "elsewhere".
          yield* link(other, site);
          const chatId = yield* makeThread(agent, { projectId: launch });
          const answer = yield* agent.call(chatId, "zeke_list_repositories");
          const { linked, ...rest } = dataOf(answer);
          if (!Array.isArray(linked)) throw new Error("No list of linked repositories");
          // Linked in the same millisecond, the two come in the order of their random IDs.
          assert.sameDeepMembers(linked, [
            {
              id: own.codebaseId,
              name: "triad-site",
              kind: "git_repository",
              defaultBranch: "main",
              folder: "triad-site",
              isThisThreads: false,
            },
            {
              id: folder.codebaseId,
              name: path.basename(notes),
              kind: "plain_folder",
              defaultBranch: null,
              folder: path.basename(notes),
              isThisThreads: false,
            },
          ]);
          assert.deepStrictEqual(rest, {
            elsewhere: [
              {
                name: "zeke-web",
                kind: "git_repository",
                defaultBranch: "main",
                folder: "zeke-web",
                linkedTo: "Web",
              },
            ],
          });
          const words = JSON.stringify(answer);
          for (const repo of [site, web, notes]) assert.notInclude(words, path.dirname(repo));

          // Neither its name, its ID nor its path opens one that isn't linked here.
          for (const wanted of ["zeke-web", away.codebaseId]) {
            const said = refusal(yield* start(agent, chatId, wanted));
            assert.include(said, "zeke-web isn't linked to this thread's project");
            assert.include(said, "only the person can link it");
          }
          for (const wanted of [web, "hidden-repo", hidden.codebaseId, "../zeke-web"]) {
            const said = refusal(yield* start(agent, chatId, wanted));
            assert.include(said, "No repository with that name or ID");
          }
          assert.lengthOf((yield* studio.getSnapshot).chats, 1);
        }),
      );
    },
    30_000,
  );
});

describe.skipIf(gitBinary === null)("a thread started in a repository its agent named", () => {
  it.live(
    "gets its own copy of the latest there, with that repository's private files, and never the parent's work",
    () => {
      const agent = makeAgent();
      const site = makeGitRepo("triad-site");
      const web = makeGitRepo("zeke-web");
      for (const repo of [site, web]) {
        writeFileSync(path.join(repo, ".gitignore"), ".env\n");
        git(repo, "add", ".gitignore");
        git(repo, "commit", "--quiet", "-m", "Ignore");
        writeFileSync(path.join(repo, ".env"), `REPO=${path.basename(repo)}\n`);
      }
      const { latest } = addRemoteAhead(web);
      return withApp(agent, () =>
        Effect.gen(function* () {
          const store = yield* StudioStore;
          const projectId = yield* makeProject("Launch");
          const { codebaseId } = yield* link(projectId, site, [".env"]);
          const target = yield* link(projectId, web, [".env"]);

          // The main thread has no repository, and stays that way.
          const plain = yield* makeThread(
            agent,
            { projectId },
            targetOf("claude-code", "supervised"),
          );
          const answer = yield* start(agent, plain, "Zeke-Web", { permissionMode: "full_access" });
          const data = dataOf(answer);
          assert.include(String(data.worksIn), "repository you named");
          assert.include(String(data.notes), "latest default branch of zeke-web");
          assert.strictEqual(data.permissionMode, "supervised");
          const { chatId, folder } = yield* workFolder(agent, answer);
          assert.strictEqual(git(folder, "rev-parse", "HEAD"), latest);
          assert.strictEqual(readFileSync(path.join(folder, ".env"), "utf8"), "REPO=zeke-web\n");
          assert.deepInclude(yield* store.getChat(scopeA, chatId), {
            parentChatId: plain,
            codebaseId: target.codebaseId,
            executionMode: "worktree",
          });
          assert.deepInclude(yield* store.getChat(scopeA, plain), {
            codebaseId: null,
            executionMode: "project_only",
          });

          // From a coding thread the same: not its commit, and not its private files.
          const coding = yield* makeThread(agent, { projectId, codebaseId });
          const own = agent.inputOf(coding)!.workDir;
          const work = commitFile(own, "work.md", "Mine");
          const second = yield* workFolder(agent, yield* start(agent, coding, target.codebaseId));
          assert.strictEqual(git(second.folder, "rev-parse", "HEAD"), latest);
          assert.deepStrictEqual(
            [
              ...new Set(
                (yield* store.listChatPrivateFiles(scopeA, second.chatId)).map(
                  (file) => file.codebaseId,
                ),
              ),
            ],
            [target.codebaseId],
          );
          // Naming its own is still a copy of its work.
          const third = yield* workFolder(agent, yield* start(agent, coding, "triad-site"));
          assert.strictEqual(git(third.folder, "rev-parse", "HEAD"), work);
        }),
      );
    },
    60_000,
  );

  it.live(
    "is told apart by ID when two share a name, and is the folder itself without Git",
    () => {
      const agent = makeAgent();
      const [one, two] = [makeGitRepo("site"), makeGitRepo("site")];
      const notes = realpathSync.native(makeTempDir("notes-"));
      return withApp(agent, ({ studioRoot }) =>
        Effect.gen(function* () {
          const projectId = yield* makeProject("Launch");
          yield* link(projectId, one);
          const second = yield* link(projectId, two);
          const folder = yield* link(projectId, notes);
          const chatId = yield* makeThread(agent, { projectId });
          const said = refusal(yield* start(agent, chatId, "site"));
          assert.include(said, "More than one linked repository has that name");
          assert.include(said, `${second.codebaseId} (${path.basename(path.dirname(two))}/site)`);
          const named = yield* workFolder(agent, yield* start(agent, chatId, second.codebaseId));
          assert.strictEqual(
            git(named.folder, "rev-parse", "--path-format=absolute", "--git-common-dir"),
            path.join(two, ".git"),
          );

          const answer = yield* start(agent, chatId, folder.codebaseId);
          assert.include(String(dataOf(answer).worksIn), "isn't a Git repository");
          const plain = yield* workFolder(agent, answer);
          assert.strictEqual(plain.folder, notes);
          assert.isFalse(existsSync(chatWorktreeDir(studioRoot, plain.chatId)));
        }),
      );
    },
    60_000,
  );

  it.live(
    "runs without what that repository sets up, in every run until the person gives it Full access",
    () => {
      const dirs = { storageRoot: makeTempDir("own-db-"), studioRoot: makeTempDir("own-root-") };
      const site = makeGitRepo("triad-site");
      // Its rules are on the remote only: nothing in the linked checkout tells of them.
      const { bare } = addRemoteAhead(site);
      const teammate = path.join(path.dirname(site), "rules");
      git(path.dirname(site), "clone", "--quiet", bare, teammate);
      mkdirSync(path.join(teammate, ".codex", "rules"), { recursive: true });
      commitFile(teammate, ".codex/rules/a.rules", 'prefix_rule(pattern=["npm"])');
      git(teammate, "push", "--quiet", "origin", "main");
      const before = makeAgent();
      const after = makeAgent();
      const codex = targetOf("codex");
      return Effect.gen(function* () {
        const chatId = yield* withApp(
          before,
          () =>
            Effect.gen(function* () {
              const projectId = yield* makeProject("Launch");
              yield* link(projectId, site);
              const parent = yield* makeThread(before, { projectId }, codex);
              const made = yield* workFolder(before, yield* start(before, parent, "triad-site"));
              assert.isTrue(existsSync(path.join(made.folder, ".codex", "rules", "a.rules")));
              assert.isFalse(existsSync(path.join(site, ".codex")));
              assert.isFalse(held(before, parent));
              assert.isTrue(held(before, made.chatId));
              // So does what it starts, there in its own repository.
              const inner = yield* workFolder(
                before,
                yield* before.call(made.chatId, "zeke_start_thread", { title: "In", brief: "Do" }),
              );
              assert.isTrue(held(before, inner.chatId));

              // An answer wakes it, and the person writes to it: the same.
              const questionId = yield* askWhich(before, made.chatId);
              before.finish(made.chatId);
              got(yield* reply(questionId, { kind: "words", text: "This one" }));
              yield* waitForWork(before, made.chatId, 2);
              assert.isTrue(held(before, made.chatId));
              before.finish(made.chatId);
              yield* ended(made.chatId);
              return made.chatId;
            }),
          dirs,
        );
        yield* withApp(
          after,
          () =>
            Effect.gen(function* () {
              yield* say(after, chatId, targetOf("codex", "supervised"));
              assert.isTrue(held(after, chatId));
              after.finish(chatId);
              yield* ended(chatId);
              yield* say(after, chatId, targetOf("codex", "full_access"));
              assert.isFalse(held(after, chatId));
            }),
          dirs,
        );
      });
    },
    60_000,
  );

  it.live("is held from the run after the person pointed it at one its parent isn't in", () => {
    const agent = makeAgent();
    const site = makeGitRepo("triad-site");
    const web = makeGitRepo("zeke-web");
    return withApp(agent, () =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const projectId = yield* makeProject("Launch");
        const { codebaseId } = yield* link(projectId, site);
        const other = yield* link(projectId, web);
        const codex = targetOf("codex");
        const parent = yield* makeThread(agent, { projectId, codebaseId }, codex);
        for (const [title, target, isHeld] of [
          ["Same", codebaseId, false],
          ["Other", other.codebaseId, true],
        ] as const) {
          const made = yield* start(agent, parent, "none", { title });
          const { chatId } = yield* workFolder(agent, made);
          assert.isFalse(held(agent, chatId));
          agent.finish(chatId);
          yield* ended(chatId);
          got(
            yield* studio.setChatExecutionTarget({
              chatId,
              codebaseId: target,
              executionMode: "worktree",
            }),
          );
          yield* say(agent, chatId, codex);
          assert.strictEqual(held(agent, chatId), isHeld, title);
        }
      }),
    );
  });

  it.live(
    "isn't started on an agent that can't be run without its own setup",
    () => {
      const home = makeTempDir();
      mkdirSync(path.join(home, "rules"));
      writeFileSync(path.join(home, "rules", "a.rules"), 'prefix_rule(pattern=["npm"])');
      const agent = makeAgent(home);
      const site = makeGitRepo("triad-site");
      return withApp(agent, () =>
        Effect.gen(function* () {
          const projectId = yield* makeProject("Launch");
          const { codebaseId } = yield* link(projectId, site);
          // The person's own rules allow things, also where the parent works in a repository.
          for (const place of [{ projectId }, { projectId, codebaseId }]) {
            const other = yield* link(projectId, makeGitRepo(`web-${Object.keys(place).length}`));
            const asked = yield* makeThread(agent, place, targetOf("codex"));
            assert.include(
              refusal(yield* start(agent, asked, other.codebaseId)),
              "Codex's own rules let some commands run without asking",
            );
          }
          const agy = yield* makeThread(agent, { projectId }, targetOf("antigravity"));
          assert.include(
            refusal(yield* start(agent, agy, "triad-site")),
            "Antigravity runs the hooks and plugins in a folder without asking",
          );
          const open = yield* makeThread(agent, { projectId }, targetOf("codex", "full_access"));
          assert.isTrue((yield* start(agent, open, "triad-site")).ok);
          const claude = yield* makeThread(agent, { projectId });
          assert.isTrue((yield* start(agent, claude, "triad-site")).ok);
        }),
      );
    },
    30_000,
  );
});

describe.skipIf(gitBinary === null)("asking the person which repository", () => {
  it.live(
    "is Zeke's own question, answered only with one linked to the project, and starts one thread",
    () => {
      const agent = makeAgent();
      const site = makeGitRepo("triad-site");
      const web = makeGitRepo("zeke-web");
      return withApp(agent, () =>
        Effect.gen(function* () {
          const studio = yield* Studio;
          const store = yield* StudioStore;
          const projectId = yield* makeProject("Launch");
          const linked = yield* link(projectId, site);
          const elsewhere = yield* link(yield* makeProject("Web"), web);
          const top = yield* makeThread(agent, { projectId });
          // In a sub-thread too it goes past the thread above, whatever the agent says.
          const chatId = String(
            dataOf(
              yield* agent.call(top, "zeke_start_thread", { title: "Page", brief: "Build it" }),
            ).threadId,
          );
          yield* waitForWork(agent, chatId);
          for (const extra of [{ question: "Pick" }, { options: ["a", "b"] }, { other: false }]) {
            const said = refusal(
              yield* agent.call(chatId, "zeke_ask_user", { about: "repository", ...extra }),
            );
            assert.include(said, "asks in Zeke's own words");
          }
          const asked = dataOf(
            yield* agent.call(chatId, "zeke_ask_user", { about: "repository", onlyPerson: false }),
          );
          assert.deepStrictEqual(asked.asked, { who: "person" });
          const questionId = String(asked.questionId);
          const [question] = yield* openQuestions;
          assert.isTrue(isStudioRepositoryQuestion(question!));
          assert.strictEqual(question?.body, studioRepositoryQuestionText);

          for (const wrong of [elsewhere.codebaseId, "made-up"]) {
            const no = yield* choose(questionId, wrong);
            assert.include(no.ok ? "" : no.message, "no longer linked to this project");
          }
          const drawn = yield* reply(questionId, { kind: "answers", answers: { answer: "x" } });
          assert.isFalse(drawn.ok);

          agent.finish(chatId);
          const chosen = got(yield* choose(questionId, linked.codebaseId)).question.answer!;
          assert.strictEqual(chosen.body, "triad-site");
          assert.deepStrictEqual(readStudioAnswer(chosen), {
            outcome: "repository",
            codebaseId: linked.codebaseId,
          });
          assert.isFalse((yield* choose(questionId, linked.codebaseId)).ok);
          assert.lengthOf(yield* openQuestions, 0);
          // The name of what they picked is not something they asked for.
          assert.isUndefined(
            yield* findPersonsWords(store, scopeA, chatId, { quote: "triad-site", questionId }),
          );

          yield* waitForWork(agent, chatId, 2);
          const { prompt } = agent.inputOf(chatId)!;
          assert.include(prompt, `{"repository":"${linked.codebaseId}","name":"triad-site"}`);
          // Its own project's folders it may read; no other's path ever reaches it.
          assert.notInclude(prompt, web);
          const first = dataOf(yield* start(agent, chatId, linked.codebaseId));
          const again = dataOf(yield* start(agent, chatId, linked.codebaseId));
          assert.strictEqual(first.threadId, again.threadId);
          assert.lengthOf(yield* store.listChatChildren(scopeA, chatId), 1);

          // An ordinary question takes no repository, and this one takes the person's words.
          agent.finish(top);
          const plain = String(
            dataOf(
              yield* agent.call(chatId, "zeke_ask_user", { question: "Colour?", onlyPerson: true }),
            ).questionId,
          );
          assert.isFalse((yield* choose(plain, linked.codebaseId)).ok);
          const words = yield* askWhich(agent, chatId);
          const typed = got(yield* reply(words, { kind: "words", text: "The marketing one" }));
          assert.strictEqual(typed.question.answer?.body, "The marketing one");
          assert.deepInclude(
            yield* findPersonsWords(store, scopeA, chatId, { quote: "the marketing one" }),
            { askedFor: "The marketing one", question: studioRepositoryQuestionText },
          );
          assert.lengthOf((yield* studio.getSnapshot).questionsForPerson ?? [], 1);
        }),
      );
    },
    60_000,
  );

  it.live(
    "offers no repository that was unlinked or moved since, and starts none",
    () => {
      const agent = makeAgent();
      const site = makeGitRepo("triad-site");
      const web = makeGitRepo("zeke-web");
      return withApp(agent, () =>
        Effect.gen(function* () {
          const studio = yield* Studio;
          const projectId = yield* makeProject("Launch");
          const gone = yield* link(projectId, site);
          const moved = yield* link(projectId, web);
          const chatId = yield* makeThread(agent, { projectId });
          const questionId = yield* askWhich(agent, chatId);
          got(yield* studio.detachProjectCodebase({ codebaseId: gone.codebaseId }));
          renameSync(web, `${web}-2`);
          const first = yield* choose(questionId, gone.codebaseId);
          assert.include(first.ok ? "" : first.message, "no longer linked");
          const second = yield* choose(questionId, moved.codebaseId);
          assert.include(second.ok ? "" : second.message, "isn't where it was linked");
          assert.lengthOf(yield* openQuestions, 1);

          assert.include(
            refusal(yield* start(agent, chatId, gone.codebaseId)),
            "No repository with that name or ID",
          );
          assert.include(
            refusal(yield* start(agent, chatId, moved.codebaseId)),
            "isn't where the person linked it any more",
          );
          // Another repository in its place is not the one the person trusted.
          renameSync(makeGitRepo("zeke-web"), web);
          renameSync(path.join(web, ".git"), path.join(web, "git"));
          assert.isFalse((yield* start(agent, chatId, moved.codebaseId)).ok);
          const third = yield* choose(questionId, moved.codebaseId);
          assert.include(third.ok ? "" : third.message, "isn't where it was linked");
          assert.lengthOf(yield* openQuestions, 1);
          assert.lengthOf((yield* studio.getSnapshot).chats, 1);
        }),
      );
    },
    30_000,
  );

  it.live(
    "waits through a restart, and takes a repository the person links then",
    () => {
      const dirs = { storageRoot: makeTempDir("repo-db-"), studioRoot: makeTempDir("repo-root-") };
      const site = makeGitRepo("triad-site");
      const web = makeGitRepo("zeke-web");
      const before = makeAgent();
      const after = makeAgent();
      return Effect.gen(function* () {
        const { chatId, questionId, projectId, elsewhere } = yield* withApp(
          before,
          () =>
            Effect.gen(function* () {
              const project = yield* makeProject("Launch");
              const codebase = yield* link(yield* makeProject("Web"), web);
              const chat = yield* makeThread(before, { projectId: project });
              const asked = yield* askWhich(before, chat);
              before.finish(chat);
              yield* waitForEffect(() =>
                Effect.gen(function* () {
                  const runs = yield* (yield* StudioStore).listRuns(scopeA, chat);
                  return runs.at(-1)?.status === "completed";
                }),
              );
              return {
                chatId: chat,
                questionId: asked,
                projectId: project,
                elsewhere: codebase.codebaseId,
              };
            }),
          dirs,
        );
        yield* withApp(
          after,
          () =>
            Effect.gen(function* () {
              const studio = yield* Studio;
              assert.deepStrictEqual(
                (yield* openQuestions).map(({ id }) => id),
                [questionId],
              );
              // A folder only counts as picked once the person picked it, or a linked repo it is.
              const unpicked = yield* studio.attachProjectCodebase({
                projectId,
                rootPath: web,
                trustConfirmed: true,
              });
              assert.isFalse(unpicked.ok);
              dialog.folder = site;
              const picked = got(yield* studio.pickCodebaseFolder({ linkedCodebaseId: elsewhere }));
              assert.strictEqual(picked?.rootPath, web);
              assert.isFalse((yield* studio.pickCodebaseFolder({ linkedCodebaseId: "nope" })).ok);
              // Picking alone, or closing the drawer, links nothing and answers nothing.
              assert.lengthOf((yield* studio.getSnapshot).codebases, 1);
              assert.lengthOf(yield* openQuestions, 1);
              const linked = got(
                yield* studio.attachProjectCodebase({
                  projectId,
                  rootPath: web,
                  trustConfirmed: true,
                }),
              );
              got(yield* choose(questionId, linked.codebaseId));
              yield* waitForWork(after, chatId);
              const answer = yield* start(after, chatId, linked.codebaseId);
              const { folder } = yield* workFolder(after, answer);
              assert.strictEqual(git(folder, "rev-parse", "HEAD"), git(web, "rev-parse", "HEAD"));
            }),
          dirs,
        );
      });
    },
    60_000,
  );
});
