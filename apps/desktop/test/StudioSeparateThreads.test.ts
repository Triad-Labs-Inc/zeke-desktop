import { assert, describe, it } from "@effect/vitest";
import type { RunTarget, ZekeToolResponse } from "@zeke/shared";
import { Effect, Schema } from "effect";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { git, gitBinary, makeGitRepo } from "./studioGitTestHelpers.ts";
import { cleanupTempDirs, makeBaseTarget, waitForEffect } from "./studioRunnerTestHelpers.ts";
import { scopeA } from "./studioServiceTestHelpers.ts";
import { runStudioSqlForTests } from "./studioStoreTestHelpers.ts";
import {
  type Agent,
  callTool,
  idOf,
  makeAgent,
  makeDirs,
  makeMain,
  openIn,
  say,
  startIn,
  statusOf,
  stop,
  waitForRun,
  waitForStatus,
  withApp,
} from "./studioThreadsTestApp.ts";

afterEach(cleanupTempDirs);

/** Threads an agent starts on their own, and threads the person moves, through the whole of Main. */

const wish = "Please kick this off as a brand new thread, apart from this one.";
const askedFor = "a brand new thread";

const startOnItsOwn = (
  agent: Agent,
  chatId: string,
  title: string,
  args: Readonly<Record<string, unknown>> = { askedFor },
) =>
  callTool(agent, chatId, "zeke_start_thread", {
    title,
    brief: `Do ${title}.`,
    where: "on_its_own",
    ...args,
  });
const separateIn = (agent: Agent, chatId: string, title: string) =>
  Effect.gen(function* () {
    const id = idOf(yield* startOnItsOwn(agent, chatId, title));
    yield* waitForRun(agent, id);
    return id;
  });
const refusalOf = (answer: ZekeToolResponse) =>
  answer.ok ? "started" : `${answer.error}: ${answer.message}`;

const chatOf = (chatId: string) =>
  Effect.gen(function* () {
    return (yield* (yield* StudioStore).getChat(scopeA, chatId))!;
  });
/** The thread's row, as every view of the window has it. */
const rowOf = (chatId: string) =>
  Effect.gen(function* () {
    const { chats } = yield* (yield* Studio).getSnapshot;
    return chats.find(({ chat }) => chat.chatId === chatId);
  });
/** Saved with the end of the work they tell of, so none here means none will come. */
const reportsTo = (chatId: string) =>
  Effect.gen(function* () {
    const messages = yield* (yield* StudioStore).listThreadMessages(scopeA, chatId);
    return messages.filter(({ kind, toChatId }) => kind === "report" && toChatId === chatId);
  });
const move = (chatId: string, parentChatId: string | null) =>
  Effect.gen(function* () {
    const answer = yield* (yield* Studio).moveThread({ chatId, parentChatId });
    return answer.ok ? answer.data.moved : `${answer.error}: ${answer.message}`;
  });
const runSql = (storageRoot: string, text: string) =>
  runStudioSqlForTests(storageRoot, scopeA, text);
const withMode = (permissionMode: "supervised" | "full_access"): RunTarget => {
  const target = makeBaseTarget();
  return { ...target, options: { ...target.options, permissionMode } };
};
const setMode = (chatId: string, permissionMode: "supervised" | "full_access") =>
  Effect.gen(function* () {
    yield* (yield* StudioStore).updateChat(scopeA, {
      chatId,
      lastTarget: withMode(permissionMode),
    });
  });

describe("a thread an agent starts on its own", () => {
  it.live("is a main thread that reports to nobody and outlives this one's Stop", () => {
    const agent = makeAgent();
    return withApp(
      agent,
      Effect.gen(function* () {
        const store = yield* StudioStore;
        const main = yield* makeMain(agent, undefined, wish);
        const own = yield* separateIn(agent, main, "Prices");
        const chat = yield* chatOf(own);
        assert.include(chat, { parentChatId: null, rootChatId: null, createdBy: "agent" });
        assert.strictEqual((yield* rowOf(own))?.startedInChatId, main);
        assert.strictEqual(yield* openIn(main), 0);
        const prompt = agent.promptOf(own);
        assert.include(prompt, "Do Prices.");
        assert.include(prompt, "nothing you write goes back to that thread");
        assert.notInclude(prompt, "as your report");
        assert.include(
          prompt,
          `because the person said, in that thread or one above it:\n${askedFor}`,
        );

        // The same call again is the same thread.
        assert.strictEqual(idOf(yield* startOnItsOwn(agent, main, "Prices")), own);

        assert.deepStrictEqual(yield* stop(main), { stopped: true, stoppedInside: 0 });
        assert.strictEqual(yield* statusOf(own), "working");
        agent.finish(own, "Prices are ready.");
        yield* waitForStatus(own, "done");
        assert.lengthOf(yield* store.listThreadMessages(scopeA, main), 1);
      }),
    );
  });

  it.live("needs the person's own words, and none of an agent's do", () => {
    const agent = makeAgent();
    return withApp(
      agent,
      Effect.gen(function* () {
        const main = yield* makeMain(agent, undefined, "Look at the prices");
        const tryIn = (chatId: string, args: Readonly<Record<string, unknown>>) =>
          startOnItsOwn(agent, chatId, "Prices", args).pipe(Effect.map(refusalOf));
        assert.match(yield* tryIn(main, {}), /^not_allowed: .*needs the person's own words/);
        assert.match(yield* tryIn(main, { askedFor }), /^not_allowed: .*does not match anything/);
        // Its brief is an agent's, whatever it says about the person.
        const below = yield* startIn(agent, main, `Start ${askedFor}`);
        assert.match(yield* tryIn(below, { askedFor }), /^not_allowed: /);

        const asked = yield* callTool(agent, main, "zeke_ask_user", {
          question: "Where should this thread go?",
          options: ["Under Main", "On its own"],
        });
        const { questionId } = Schema.decodeUnknownSync(
          Schema.Struct({ questionId: Schema.String }),
        )(asked.ok ? asked.data : asked);
        const choose = { askedFor: "Separate", questionId };
        assert.match(yield* tryIn(main, choose), /^not_allowed: /);
        const question = (yield* (yield* StudioStore).listOpenQuestionsForPerson(scopeA))[0]!;
        assert.strictEqual(question.id, questionId);
        const answered = yield* (yield* Studio).answerQuestion({
          questionId,
          reply: { kind: "words", text: "Separate" },
        });
        assert.isTrue(answered.ok);
        agent.finish(main, "I asked.");
        yield* waitForRun(agent, main, 2);
        assert.match(yield* tryIn(main, { askedFor: "Separate" }), /too short to stand alone/);
        assert.match(
          yield* tryIn(main, { askedFor: "Together", questionId }),
          /does not match what the person answered/,
        );
        assert.strictEqual(yield* tryIn(main, choose), "started");
      }),
    );
  });

  it.live("can't be a review, nor be started by a reviewer", () => {
    const agent = makeAgent();
    return withApp(
      agent,
      Effect.gen(function* () {
        const store = yield* StudioStore;
        const main = yield* makeMain(agent, undefined, wish);
        assert.match(
          refusalOf(yield* startOnItsOwn(agent, main, "Check", { askedFor, reviewOf: main })),
          /^invalid_payload: A review reports back/,
        );
        const reviewer = yield* store.createChildChat(scopeA, {
          parentChatId: main,
          access: "read_only",
          readsChatId: main,
          lastTarget: makeBaseTarget(),
          title: "Reviewer",
        });
        yield* say(agent, reviewer.chat.chatId, wish);
        assert.match(
          refusalOf(yield* startOnItsOwn(agent, reviewer.chat.chatId, "More")),
          /^not_allowed: This thread may only read/,
        );
      }),
    );
  });

  it.live.skipIf(gitBinary === null)(
    "starts from the repository's own newest work, not from this thread's",
    () => {
      const agent = makeAgent();
      const repo = makeGitRepo();
      return withApp(
        agent,
        Effect.gen(function* () {
          const studio = yield* Studio;
          const project = yield* studio.createProject({ name: "Site" });
          if (!project.ok) return yield* Effect.die(new Error(project.message));
          const { projectId } = project.data;
          yield* studio.pickCodebaseFolder({ expectedScope: scopeA });
          const attached = yield* studio.attachProjectCodebase({
            projectId,
            rootPath: repo,
            trustConfirmed: true,
          });
          if (!attached.ok) return yield* Effect.die(new Error(attached.message));
          const { codebaseId } = attached.data;
          const main = yield* makeMain(agent, { projectId, codebaseId }, wish);
          const { workDir } = agent.inputOf(main)!;
          writeFileSync(path.join(workDir, "mine.txt"), "Mine");
          git(workDir, "add", ".");
          git(workDir, "commit", "--quiet", "-m", "Mine");

          const own = yield* separateIn(agent, main, "Prices");
          assert.include(yield* chatOf(own), { projectId, codebaseId, executionMode: "worktree" });
          const folder = agent.inputOf(own)!.workDir;
          assert.notStrictEqual(folder, workDir);
          return assert.strictEqual(
            git(folder, "rev-parse", "HEAD"),
            git(repo, "rev-parse", "HEAD"),
          );
        }),
        { pickFolder: () => Effect.succeed(repo) },
      );
    },
  );
});

describe("a thread the person moves", () => {
  it.live("takes everything inside it along, and reports where it is now", () => {
    const agent = makeAgent();
    return withApp(
      agent,
      Effect.gen(function* () {
        const main = yield* makeMain(agent, undefined, wish);
        const own = yield* separateIn(agent, main, "Prices");
        const inner = yield* startIn(agent, own, "Inner");
        assert.isTrue(yield* move(own, main));
        assert.isFalse(yield* move(own, main));
        assert.include(yield* chatOf(own), { parentChatId: main, rootChatId: main });
        assert.include(yield* chatOf(inner), { parentChatId: own, rootChatId: main });
        assert.isUndefined((yield* rowOf(own))?.startedInChatId);
        assert.strictEqual(yield* openIn(main), 2);

        agent.finish(main, "Waiting.");
        yield* waitForStatus(main, "waiting_for_threads");
        agent.finish(own, "Waiting too.");
        agent.finish(inner, "Inner is ready.");
        yield* waitForRun(agent, own, 2);
        agent.finish(own, "Prices are ready.");
        yield* waitForRun(agent, main, 2);
        assert.include(agent.promptOf(main), "Prices are ready.");

        // Out and back again, one piece of work is still told once.
        assert.isTrue(yield* move(own, null));
        assert.include(yield* chatOf(inner), { parentChatId: own, rootChatId: own });
        assert.strictEqual((yield* rowOf(own))?.startedInChatId, main);
        assert.isTrue(yield* move(own, main));
        assert.lengthOf(yield* reportsTo(main), 1);
        agent.finish(main, "Done.");
        yield* waitForStatus(main, "done");
      }),
    );
  });

  it.live("keeps working on its own, and nobody waits for it any more", () => {
    const agent = makeAgent();
    return withApp(
      agent,
      Effect.gen(function* () {
        const main = yield* makeMain(agent);
        const outer = yield* startIn(agent, main, "Outer");
        const inner = yield* startIn(agent, outer, "Inner");
        agent.finish(main, "Waiting.");
        agent.finish(outer, "I wait for Inner.");
        yield* waitForStatus(outer, "waiting_for_threads");
        // It was all `outer` waited for, so that is done now and says so.
        assert.isTrue(yield* move(inner, null));
        yield* waitForRun(agent, main, 2);
        assert.include(agent.promptOf(main), "I wait for Inner.");
        assert.strictEqual(yield* statusOf(inner), "working");

        // Stop there no longer reaches it.
        yield* stop(main);
        agent.finish(inner, "Inner is ready.");
        yield* waitForStatus(inner, "done");
        assert.deepStrictEqual(yield* reportsTo(outer), []);
      }),
    );
  });

  it.live("has what it asked its old parent answered by the person", () => {
    const agent = makeAgent();
    return withApp(
      agent,
      Effect.gen(function* () {
        const store = yield* StudioStore;
        const main = yield* makeMain(agent);
        const child = yield* startIn(agent, main, "Child");
        yield* callTool(agent, child, "zeke_ask_user", { question: "Which colour?" });
        agent.finish(child, "I asked.");
        yield* waitForStatus(child, "waiting_for_parent");
        assert.lengthOf(yield* store.listOpenQuestionsForPerson(scopeA), 0);
        assert.isTrue(yield* move(child, null));
        const [question] = yield* store.listOpenQuestionsForPerson(scopeA);
        assert.strictEqual(yield* statusOf(child), "waiting_for_person");
        const answered = yield* (yield* Studio).answerQuestion({
          questionId: question!.id,
          reply: { kind: "words", text: "Blue" },
        });
        assert.isTrue(answered.ok);
        yield* waitForRun(agent, child, 2);
        assert.include(agent.promptOf(child), "Blue");
        // The parent is at work still, and has nothing of it left to read.
        assert.deepStrictEqual(yield* store.listPendingThreadMessages(scopeA, main), []);
      }),
    );
  });

  it.live("never goes where it could do more than the thread above, or in a circle", () => {
    const agent = makeAgent();
    return withApp(
      agent,
      Effect.gen(function* () {
        const store = yield* StudioStore;
        const main = yield* makeMain(agent, undefined, wish);
        const own = yield* separateIn(agent, main, "Prices");
        const inner = yield* startIn(agent, own, "Inner");
        yield* setMode(main, "supervised");
        yield* setMode(own, "full_access");
        assert.strictEqual(
          yield* move(own, main),
          "invalid_state: “Prices” has more access than “Main”, so it can’t go under it. Give it less access first.",
        );
        assert.isNull((yield* chatOf(own)).parentChatId);
        // What it is at work with counts, though it was given less since.
        yield* store.startRun(scopeA, {
          chatId: own,
          clientRequestId: "wide",
          prompt: "Next",
          target: withMode("full_access"),
        });
        yield* setMode(own, "supervised");
        assert.match(`${yield* move(own, main)}`, /has more access than/);
        for (const chatId of [main, own, inner]) yield* setMode(chatId, "full_access");
        assert.match(`${yield* move(own, inner)}`, /^invalid_request/);
        assert.match(`${yield* move(own, own)}`, /^invalid_request/);
        assert.match(`${yield* move(own, "missing")}`, /^not_found/);
        yield* store.updateChat(scopeA, { chatId: main, status: "archived" });
        assert.strictEqual(
          yield* move(own, main),
          "invalid_state: “Main” is settled. Reopen it first.",
        );
      }),
    );
  });

  it.live("doesn't bring in a thread that may do more than the one it goes under", () => {
    const agent = makeAgent();
    return withApp(
      agent,
      Effect.gen(function* () {
        const store = yield* StudioStore;
        const main = yield* makeMain(agent, undefined, wish);
        const own = yield* separateIn(agent, main, "Prices");
        const inner = yield* startIn(agent, own, "Inner");
        const deep = yield* startIn(agent, inner, "Deep");
        const refusal =
          "invalid_state: “Deep”, inside “Prices”, has more access than “Main”, so “Prices” can’t go under it. Give “Deep” less access first.";
        yield* setMode(deep, "full_access");
        assert.strictEqual(yield* move(own, main), refusal);
        // Given less since, but the message in its queue still has it.
        yield* store.startRun(scopeA, {
          chatId: deep,
          clientRequestId: "wide",
          prompt: "Next",
          target: withMode("full_access"),
        });
        yield* setMode(deep, "supervised");
        assert.strictEqual(yield* move(own, main), refusal);
        // Out of there it goes, and the rest may.
        assert.isTrue(yield* move(deep, null));
        assert.isTrue(yield* move(own, main));

        // The other way round: the thread above is at work with less than was chosen for it since.
        yield* setMode(main, "full_access");
        assert.match(`${yield* move(deep, main)}`, /“Deep” has more access than “Main”/);

        // One that never ran says by its access alone what it could do.
        const { chat: reviewer } = yield* store.createChildChat(scopeA, {
          parentChatId: main,
          access: "read_only",
          readsChatId: main,
          lastTarget: makeBaseTarget(),
          title: "Reviewer",
        });
        const fresh = yield* store.createChat(scopeA, { title: "Fresh" });
        assert.isNull(fresh.lastTarget);
        assert.match(
          `${yield* move(fresh.chatId, reviewer.chatId)}`,
          /“Fresh” has more access than “Reviewer”/,
        );
        assert.isTrue(yield* move(fresh.chatId, main));
      }),
    );
  });

  it.live("doesn't go under a thread inside one that may do less than it", () => {
    const agent = makeAgent();
    return withApp(
      agent,
      Effect.gen(function* () {
        const store = yield* StudioStore;
        const make = (title: string, parentChatId?: string) =>
          (parentChatId === undefined
            ? store.createChat(scopeA, { title, lastTarget: withMode("full_access") })
            : store
                .createChildChat(scopeA, {
                  title,
                  parentChatId,
                  lastTarget: withMode("full_access"),
                })
                .pipe(Effect.map(({ chat }) => chat))
          ).pipe(Effect.map(({ chatId }) => chatId));
        const main = yield* make("Main");
        const outer = yield* make("Outer", main);
        const inner = yield* make("Inner", outer);
        const own = yield* make("Prices");
        const deep = yield* make("Deep", own);
        yield* setMode(main, "supervised");
        assert.strictEqual(
          yield* move(own, inner),
          "invalid_state: “Prices” has more access than “Main”, which “Inner” is inside, so it can’t go under “Inner”. Give it less access first.",
        );
        yield* setMode(own, "supervised");
        assert.strictEqual(
          yield* move(own, inner),
          "invalid_state: “Deep”, inside “Prices”, has more access than “Main”, which “Inner” is inside, so “Prices” can’t go under “Inner”. Give “Deep” less access first.",
        );
        // The nearest one is named.
        yield* setMode(outer, "supervised");
        assert.match(`${yield* move(own, inner)}`, /more access than “Outer”, which “Inner”/);
        assert.isNull((yield* chatOf(own)).parentChatId);

        // Given more since, but one above is at work with less.
        yield* store.startRun(scopeA, {
          chatId: main,
          clientRequestId: "narrow",
          prompt: "Next",
          target: withMode("supervised"),
        });
        for (const chatId of [main, outer]) yield* setMode(chatId, "full_access");
        assert.match(`${yield* move(own, inner)}`, /“Deep”.* more access than “Main”/);
        yield* setMode(deep, "supervised");
        assert.isTrue(yield* move(own, inner));
      }),
    );
  });

  it.live.each([
    ["goes under a stopped one, which ends what waited there", true],
    ["joins its tree, where what separate threads did together holds nothing up", false],
  ])("lets the thread that wrote to it report once it %s", ([, isStopped]) => {
    const agent = makeAgent();
    const dirs = makeDirs();
    return withApp(
      agent,
      Effect.gen(function* () {
        const top = yield* makeMain(agent);
        const receiver = yield* startIn(agent, top, "Receiver");
        const main = yield* makeMain(agent, undefined, wish);
        const sender = yield* startIn(agent, main, "Sender");
        const write = (message: string) =>
          callTool(agent, sender, "zeke_send_message", { thread: receiver, message, askedFor });
        assert.isTrue((yield* write("Look at this.")).ok);
        agent.finish(receiver, "Ready for more.");
        yield* waitForRun(agent, receiver, 2);
        // As if separate threads had started many of each other's runs.
        runSql(dirs.storageRoot, "UPDATE thread_wakes SET outside_runs = 100");
        assert.include(JSON.stringify(yield* write("And this.")), "waiting_for_person");
        agent.finish(main, "Waiting.");
        agent.finish(sender, "I asked the other one.");
        yield* waitForStatus(sender, "waiting_for_person");

        if (isStopped) {
          const stopped = yield* makeMain(agent);
          runSql(
            dirs.storageRoot,
            `INSERT INTO thread_wakes (chat_id, is_tree_stopped) VALUES ('${stopped}', 3)`,
          );
          assert.isTrue(yield* move(receiver, stopped));
        } else {
          assert.isTrue(yield* move(receiver, main));
        }
        yield* waitForRun(agent, main, 2);
        assert.include(agent.promptOf(main), "I asked the other one.");
        assert.strictEqual(yield* statusOf(sender), "done");
        // Nobody waits for the person's word any more.
        assert.deepStrictEqual(yield* (yield* StudioStore).listPausedTalks(scopeA), []);
        if (isStopped) return;
        agent.finish(receiver, "I read the first.");
        yield* waitForRun(agent, receiver, 3);
        assert.include(agent.promptOf(receiver), "And this.");
      }),
      dirs,
    );
  });

  it.live("stays where it is after a restart, and tells its new parent then", () => {
    const agent = makeAgent();
    const dirs = makeDirs();
    return Effect.gen(function* () {
      const { main, own } = yield* withApp(
        agent,
        Effect.gen(function* () {
          const mainId = yield* makeMain(agent, undefined, wish);
          const ownId = yield* separateIn(agent, mainId, "Prices");
          assert.isTrue(yield* move(ownId, mainId));
          agent.finish(mainId, "Waiting.");
          yield* waitForStatus(mainId, "waiting_for_threads");
          return { main: mainId, own: ownId };
        }),
        dirs,
      );
      yield* withApp(
        agent,
        Effect.gen(function* () {
          yield* (yield* Studio).getSnapshot;
          yield* waitForEffect(() =>
            statusOf(own).pipe(Effect.map((now) => now === "interrupted")),
          );
          assert.strictEqual(yield* statusOf(main), "waiting_for_threads");
          yield* say(agent, own, "Go on");
          agent.finish(own, "Prices are ready.");
          yield* waitForRun(agent, main, 2);
          assert.include(agent.promptOf(main), "Prices are ready.");
        }),
        dirs,
      );
    });
  });
});
