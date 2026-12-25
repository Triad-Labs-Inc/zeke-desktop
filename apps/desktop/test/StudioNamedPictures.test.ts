import { assert, describe, it } from "@effect/vitest";
import type { StudioAttachmentRef, StudioScope, ZekeToolResponse } from "@zeke/shared";
import { readSavedGeneratedUi } from "@zeke/shared/generatedUi";
import { savedStudioQuestion } from "@zeke/shared/studioQuestions";
import { Effect } from "effect";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { studioQuestionLimits } from "../src/main/studio/store/studioQuestionOps.ts";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import { git, gitBinary, makeGitRepo } from "./studioGitTestHelpers.ts";
import { makeHeldAgent } from "./studioHeldAgent.ts";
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

/** Pictures an agent names in a question, through the whole of Main and real files. */
const redPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const bluePng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"></svg>';

type Agent = ReturnType<typeof makeHeldAgent>;

const withApp = <A, E>(
  work: (
    agent: Agent,
    harness: StudioServiceHarness,
  ) => Effect.Effect<A, E, Studio | StudioStore | StudioDirectories>,
  options?: Parameters<typeof makeStudioHarness>[0],
) => {
  const agent = makeHeldAgent();
  const harness = makeStudioHarness({
    adapters: () => [agent.adapter],
    mailboxDelays: { wakeMillis: 20, retryMillis: [20] },
    ...options,
  });
  return work(agent, harness).pipe(Effect.provide(harness.layer));
};

const pause = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 200)));

/** Starts a run in a thread and answers its folder. */
const begin = (agent: Agent, chatId: string, attachments?: ReadonlyArray<StudioAttachmentRef>) =>
  Effect.gen(function* () {
    const index = agent.inputs.length;
    const started = yield* (yield* Studio).startRun({
      chatId,
      clientRequestId: `request-${index}`,
      prompt: "Go",
      target: makeBaseTarget(),
      ...(attachments === undefined ? {} : { attachments }),
    });
    assert.isTrue(started.ok);
    yield* waitForEffect(() => Effect.sync(() => agent.inputs.length > index), 15_000);
    return { index, workDir: agent.inputs[index]!.workDir };
  });

/** Ends it and lets the capture of its files finish. */
const end = (agent: Agent, index: number, chatId: string) =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    // The capture takes every file, so once it has this one it had all before it by name.
    const { runId, workDir } = agent.inputs[index]!;
    const last = `zz-${index}.txt`;
    writeFileSync(path.join(workDir, last), "last");
    agent.finish(index);
    yield* waitForEffect(
      () => store.getRun(scopeA, runId).pipe(Effect.map((run) => run?.status === "completed")),
      15_000,
    );
    yield* waitForEffect(
      () =>
        store
          .getLibraryFileByChatPath(scopeA, chatId, last)
          .pipe(Effect.map((file) => file !== undefined)),
      15_000,
    );
  });

const makeThread = (title: string, projectId?: string, scope: StudioScope = scopeA) =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    const chat = yield* store.createChat(scope, {
      title,
      ...(projectId === undefined ? {} : { projectId }),
    });
    return chat.chatId;
  });

const askWith = (
  agent: Agent,
  index: number,
  preview: Readonly<Record<string, unknown>>,
  more: Readonly<Record<string, unknown>> = {},
  other?: Readonly<Record<string, unknown>>,
) =>
  Effect.promise(() =>
    agent.inputs[index]!.zekeTools!.execute("zeke_ask_user", {
      ...more,
      layout: {
        root: "look",
        elements: {
          look: {
            type: "Compare",
            props: {
              id: "look",
              label: "Look",
              options: [
                { label: "A", preview: { kind: "image", ...preview } },
                {
                  label: "B",
                  preview:
                    other === undefined ? { kind: "text", text: "b" } : { kind: "image", ...other },
                },
              ],
            },
          },
        },
      },
    }),
  );
const messageOf = (answer: ZekeToolResponse) => (answer.ok ? "" : answer.message);

/** The picture the newest open question was saved with. */
const savedPicture = Effect.gen(function* () {
  const question = (yield* (yield* StudioStore).listOpenQuestionsForPerson(scopeA)).at(-1)!;
  const reading = readSavedGeneratedUi(savedStudioQuestion(question));
  const look = reading.status === "ready" ? reading.spec.elements["look"] : undefined;
  const preview = look?.type === "Compare" ? look.props.options[0]?.preview : undefined;
  if (preview?.kind !== "image") return yield* Effect.die(new Error("No picture was saved"));
  const { fileId, versionNumber } = preview;
  return { questionId: question.id, picture: { fileId, versionNumber } };
});
/** The numbers of the versions a file has, its latest first. */
const versionsOf = (fileId: string) =>
  Effect.gen(function* () {
    const versions = yield* (yield* StudioStore).listLibraryFileVersions(scopeA, fileId);
    return versions.map(({ versionNumber }) => versionNumber);
  });
const waitUntilOnlyLatest = (fileId: string) =>
  waitForEffect(() => versionsOf(fileId).pipe(Effect.map((versions) => versions.length === 1)));
const shown = (picture: { readonly fileId: string; readonly versionNumber: number }) =>
  Effect.gen(function* () {
    const read = yield* (yield* Studio).readLibraryFilePreview(picture);
    return read.ok ? Buffer.from(read.data.bytes) : null;
  });

/** Asks and checks that exactly `bytes` are what the card gets. */
const askAndSee = (agent: Agent, index: number, file: string, bytes: Buffer) =>
  Effect.gen(function* () {
    const asked = yield* askWith(agent, index, { file });
    assert.isTrue(asked.ok, messageOf(asked));
    const saved = yield* savedPicture;
    assert.deepStrictEqual(yield* shown(saved.picture), bytes);
    return saved;
  });

describe("a picture the run just made", () => {
  it.live("is taken into the library once, by any path to it, also when the run ends", () =>
    withApp((agent) =>
      Effect.gen(function* () {
        const store = yield* StudioStore;
        const chatId = yield* makeThread("Layouts");
        const { index, workDir } = yield* begin(agent, chatId);
        mkdirSync(path.join(workDir, "drafts"));
        const file = path.join(workDir, "drafts", "a b.png");
        writeFileSync(file, redPng);
        const found = [];
        // No address, for all its colon.
        writeFileSync(path.join(workDir, "v2:final.png"), bluePng);
        yield* askAndSee(agent, index, "v2:final.png", bluePng);
        for (const name of [
          "drafts/a b.png",
          "./drafts/../drafts/a b.png",
          file,
          realpathSync(file),
        ]) {
          found.push((yield* askAndSee(agent, index, name, redPng)).picture);
        }
        assert.strictEqual(new Set(found.map((picture) => JSON.stringify(picture))).size, 1);
        yield* end(agent, index, chatId);
        const { fileId } = found[0]!;
        const files = yield* store.listLibraryFiles(scopeA, { sourceChatId: chatId });
        assert.sameMembers(
          files.map(({ relativePath }) => relativePath),
          ["drafts/a b.png", "v2:final.png", `zz-${index}.txt`],
        );
        const versions = yield* store.listLibraryFileVersions(scopeA, fileId);
        assert.deepStrictEqual(
          versions.map(({ runId }) => runId),
          [agent.inputs[index]!.runId],
        );
      }),
    ),
  );

  it.live("stays as it was asked about until it is answered, whatever becomes of the file", () =>
    withApp((agent) =>
      Effect.gen(function* () {
        const chatId = yield* makeThread("Layouts");
        const { index, workDir } = yield* begin(agent, chatId);
        const file = path.join(workDir, "a.png");
        writeFileSync(file, redPng);
        const { questionId, picture } = yield* askAndSee(agent, index, "a.png", redPng);
        writeFileSync(file, bluePng);
        yield* end(agent, index, chatId);
        assert.deepStrictEqual(yield* versionsOf(picture.fileId), [2, 1]);
        assert.deepStrictEqual(yield* shown(picture), redPng);

        // Nobody needs it once the agent has worked with the answer.
        const answered = yield* (yield* Studio).answerQuestion({
          questionId,
          reply: { kind: "answers", answers: { look: "A" } },
        });
        assert.isTrue(answered.ok);
        yield* waitForEffect(() => Effect.sync(() => agent.inputs.length === 2));
        assert.deepStrictEqual(yield* versionsOf(picture.fileId), [2, 1]);
        agent.finish(1);
        yield* waitUntilOnlyLatest(picture.fileId);
        assert.deepStrictEqual(yield* versionsOf(picture.fileId), [2]);
        assert.isNull(yield* shown(picture));
      }),
    ),
  );

  it.live("is still there when the run that went past its question never reached the agent", () =>
    withApp((agent) =>
      Effect.gen(function* () {
        const store = yield* StudioStore;
        const chatId = yield* makeThread("Layouts");
        const { index, workDir } = yield* begin(agent, chatId);
        const file = path.join(workDir, "a.png");
        writeFileSync(file, redPng);
        const { questionId, picture } = yield* askAndSee(agent, index, "a.png", redPng);
        writeFileSync(file, bluePng);
        yield* end(agent, index, chatId);
        const openNow = store
          .listOpenQuestionsForPerson(scopeA)
          .pipe(Effect.map((open) => open.map(({ id }) => id)));

        agent.control.holdsPrompt = true;
        const failing = yield* begin(agent, chatId);
        yield* waitForEffect(() => openNow.pipe(Effect.map((open) => open.length === 0)));
        yield* pause;
        assert.deepStrictEqual(yield* versionsOf(picture.fileId), [2, 1]);
        agent.refuse(failing.index);
        yield* waitForEffect(() => openNow.pipe(Effect.map((open) => open.length === 1)));
        assert.deepStrictEqual(yield* openNow, [questionId]);
        yield* pause;
        assert.deepStrictEqual(yield* shown(picture), redPng);

        // One that does reach it lets go of the picture.
        agent.control.holdsPrompt = false;
        const working = yield* begin(agent, chatId);
        yield* end(agent, working.index, chatId);
        yield* waitUntilOnlyLatest(picture.fileId);
        assert.deepStrictEqual(yield* versionsOf(picture.fileId), [2]);
      }),
    ),
  );

  it.live("is still there when its question's answer is taken back before the agent read it", () =>
    withApp((agent) =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const store = yield* StudioStore;
        const chatId = yield* makeThread("Layouts");
        const { index, workDir } = yield* begin(agent, chatId);
        const file = path.join(workDir, "a.png");
        writeFileSync(file, redPng);
        const { questionId, picture } = yield* askAndSee(agent, index, "a.png", redPng);
        writeFileSync(file, bluePng);
        assert.isTrue((yield* askWith(agent, index, { file: "a.png" }, { repeat: 2 })).ok);
        // Given while the agent is at work, so it waits for the thread's next run.
        const answered = yield* studio.answerQuestion({
          questionId,
          reply: { kind: "answers", answers: { look: "A" } },
        });
        assert.isTrue(answered.ok);
        yield* pause;
        assert.deepStrictEqual(yield* versionsOf(picture.fileId), [2, 1]);
        const answer = answered.ok ? answered.data.question.answer : null;
        yield* store.cancelPendingThreadMessages(scopeA, { ids: [answer!.id] });
        const open = yield* store.listOpenQuestionsForPerson(scopeA);
        assert.include(
          open.map(({ id }) => id),
          questionId,
        );
        assert.deepStrictEqual(yield* shown(picture), redPng);
      }),
    ),
  );

  it.live.each(["stopped", "deleted"])("is let go of when its thread is %s", (how) =>
    withApp((agent) =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const store = yield* StudioStore;
        const chatId = yield* makeThread("Layouts");
        const { index, workDir } = yield* begin(agent, chatId);
        const file = path.join(workDir, "a.png");
        writeFileSync(file, redPng);
        const { picture } = yield* askAndSee(agent, index, "a.png", redPng);
        writeFileSync(file, bluePng);
        const versions = store
          .listLibraryFileVersions(scopeA, picture.fileId)
          .pipe(Effect.map((all) => all.map(({ versionNumber }) => versionNumber)));
        if (how === "stopped") {
          assert.isTrue((yield* askWith(agent, index, { file: "a.png" }, { repeat: 2 })).ok);
          assert.deepStrictEqual(yield* versions, [2, 1]);
          yield* studio.cancelRun({ runId: agent.inputs[index]!.runId });
        } else {
          yield* end(agent, index, chatId);
          assert.deepStrictEqual(yield* versions, [2, 1]);
          assert.isTrue((yield* studio.deleteChat(chatId)).ok);
        }
        yield* waitForEffect(() => versions.pipe(Effect.map((all) => all.length === 1)));
        assert.deepStrictEqual(yield* versions, [2]);
        assert.lengthOf(yield* store.listOpenQuestionsForPerson(scopeA), 0);
      }),
    ),
  );

  it.live("is shown as this thread has it when another moved its shared copy on", () =>
    withApp((agent) =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const store = yield* StudioStore;
        const source = path.join(makeTempDir("zeke-photo-"), "photo.png");
        writeFileSync(source, redPng);
        const imported = yield* studio.importAttachments({ chatId: null, filePaths: [source] });
        assert.isTrue(imported.ok);
        if (!imported.ok) return;
        const sharedId = imported.data[0]!.fileId!;
        const one = yield* makeThread("One");
        const first = yield* begin(agent, one, imported.data);
        yield* end(agent, first.index, one);
        const two = yield* makeThread("Two");
        const second = yield* begin(agent, two, imported.data);
        writeFileSync(path.join(second.workDir, "photo.png"), bluePng);
        yield* end(agent, second.index, two);
        const sharedVersions = store
          .listLibraryFileVersions(scopeA, sharedId)
          .pipe(Effect.map((all) => all.map(({ versionNumber }) => versionNumber)));
        assert.deepStrictEqual(yield* sharedVersions, [2]);

        const again = yield* begin(agent, one);
        const { picture } = yield* askAndSee(agent, again.index, "photo.png", redPng);
        assert.notStrictEqual(picture.fileId, sharedId);
        const repeated = yield* askWith(agent, again.index, { file: "./photo.png" });
        assert.isTrue(repeated.ok, messageOf(repeated));
        assert.deepStrictEqual((yield* savedPicture).picture, picture);
        yield* end(agent, again.index, one);
        assert.deepStrictEqual(yield* sharedVersions, [2]);
        assert.deepStrictEqual(yield* shown({ fileId: sharedId, versionNumber: 2 }), bluePng);
        const file = yield* store.getLibraryFile(scopeA, picture.fileId);
        assert.deepInclude(file, { sourceChatId: one, displayName: "photo.png" });
      }),
    ),
  );

  it.live("is not taken in for a question that is refused, for its other pictures or a limit", () =>
    withApp((agent) =>
      Effect.gen(function* () {
        const store = yield* StudioStore;
        const chatId = yield* makeThread("Layouts");
        const { index, workDir } = yield* begin(agent, chatId);
        writeFileSync(path.join(workDir, "a.png"), redPng);
        const taken = store
          .listLibraryFiles(scopeA, { sourceChatId: chatId })
          .pipe(Effect.map((files) => files.length));
        const missing = yield* askWith(agent, index, { file: "a.png" }, {}, { file: "b.png" });
        assert.include(messageOf(missing), 'No picture "b.png"');
        assert.strictEqual(yield* taken, 0);
        for (let number = 0; number < studioQuestionLimits.open; number += 1) {
          const asked = yield* Effect.promise(() =>
            agent.inputs[index]!.zekeTools!.execute("zeke_ask_user", { question: `${number}?` }),
          );
          assert.isTrue(asked.ok);
        }
        const tooMany = yield* askWith(agent, index, { file: "a.png" });
        assert.include(messageOf(tooMany), "still wait for an answer");
        assert.strictEqual(yield* taken, 0);
      }),
    ),
  );

  it.live("must still be there as the question is saved, also one given by its ID", () =>
    withApp((agent) =>
      Effect.gen(function* () {
        const store = yield* StudioStore;
        const chatId = yield* makeThread("Layouts");
        const { index, workDir } = yield* begin(agent, chatId);
        const file = path.join(workDir, "a.png");
        writeFileSync(file, redPng);
        yield* end(agent, index, chatId);
        const { fileId } = (yield* store.getLibraryFileByChatPath(scopeA, chatId, "a.png"))!;
        const picture = { fileId, versionNumber: 1 };
        // Taking in the new `a.png` lets go of the version the other option was given by ID.
        const next = yield* begin(agent, chatId);
        writeFileSync(file, bluePng);
        const refused = yield* askWith(agent, next.index, picture, {}, { file: "a.png" });
        assert.include(messageOf(refused), "Call again");
        assert.lengthOf(yield* store.listOpenQuestionsForPerson(scopeA), 0);
        const gone = yield* store.askQuestion(scopeA, {
          id: "gone",
          fromRunId: agent.inputs[next.index]!.runId,
          onlyPerson: true,
          body: "Which?",
          pictures: [picture],
        });
        assert.deepStrictEqual(gone, { kind: "picture_gone" });
      }),
    ),
  );

  it.live("is refused with what to do instead, and nothing is asked or kept", () =>
    withApp((agent) =>
      Effect.gen(function* () {
        const store = yield* StudioStore;
        const chatId = yield* makeThread("Layouts");
        const { index, workDir } = yield* begin(agent, chatId);
        const elsewhere = path.join(makeTempDir("zeke-elsewhere-"), "secret.png");
        writeFileSync(elsewhere, redPng);
        const put = (name: string, bytes: string | Buffer) => {
          mkdirSync(path.dirname(path.join(workDir, name)), { recursive: true });
          writeFileSync(path.join(workDir, name), bytes);
        };
        symlinkSync(elsewhere, path.join(workDir, "link.png"));
        symlinkSync(path.dirname(elsewhere), path.join(workDir, "linked"));
        put("drawing.svg", svg);
        put("drawing.png", svg);
        put("picture.txt", redPng);
        put("cut.png", redPng.subarray(0, 12));
        put("node_modules/pkg/a.png", redPng);
        put(".gitignore", "hidden/\n");
        put("hidden/a.png", redPng);
        put("large.png", Buffer.concat([redPng, Buffer.alloc(16 * 1024 * 1024)]));
        put("closed/a.png", redPng);
        // Its names can be listed, and nothing in it looked at.
        chmodSync(path.join(workDir, "closed"), 0o600);
        const isRoot = process.getuid?.() === 0;
        const cases: ReadonlyArray<readonly [string, string]> = [
          ...(isRoot ? [] : [["closed/a.png", "can't be read"] as const]),
          ["layout-a.png", 'No picture "layout-a.png" in this thread\'s folder'],
          ["Drawing.png", "No picture"],
          ["node_modules", "No picture"],
          [elsewhere, "outside this thread's folder"],
          ["../secret.png", "outside this thread's folder"],
          ["link.png", "is a link"],
          ["linked/secret.png", "is a link"],
          ["drawing.svg", "is not a picture"],
          ["drawing.png", "is not a picture"],
          ["picture.txt", "needs the ending"],
          ["cut.png", "is damaged"],
          ["node_modules/pkg/a.png", "a place Studio leaves out"],
          ["hidden/a.png", "a place Studio leaves out"],
          ["large.png", "larger than 16 MB"],
          ["https://example.com/a.png", "is an address"],
          ["data:image/png;base64,AAAA", "is an address"],
        ];
        for (const [file, words] of cases) {
          const refused = yield* askWith(agent, index, { file });
          assert.include(messageOf(refused), words, file);
        }
        chmodSync(path.join(workDir, "closed"), 0o700);
        for (const preview of [{ file: 5 }, { file: " " }, { file: "a.png", fileId: "f" }]) {
          const refused = yield* askWith(agent, index, preview);
          assert.strictEqual(refused.ok ? "" : refused.error, "invalid_payload");
        }
        assert.lengthOf(yield* store.listOpenQuestionsForPerson(scopeA), 0);
        assert.lengthOf(yield* store.listLibraryFiles(scopeA, { sourceChatId: chatId }), 0);
      }),
    ),
  );
});

describe("a picture of the library", () => {
  it.live("is found by its name in the thread's, then the project's, and nowhere else", () =>
    withApp((agent, harness) =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const store = yield* StudioStore;
        const project = yield* studio.createProject({ name: "Launch" });
        assert.isTrue(project.ok);
        if (!project.ok) return;
        const { projectId } = project.data;
        const makeIn = (title: string, bytes: Buffer, name: string, inProject?: string) =>
          Effect.gen(function* () {
            const chatId = yield* makeThread(title, inProject);
            const { index, workDir } = yield* begin(agent, chatId);
            writeFileSync(path.join(workDir, name), bytes);
            yield* end(agent, index, chatId);
          });
        yield* makeIn("Elsewhere", redPng, "other.png");
        yield* makeIn("First", redPng, "hero.png", projectId);

        const chatId = yield* makeThread("Asks", projectId);
        const { index } = yield* begin(agent, chatId);
        const { picture } = yield* askAndSee(agent, index, "hero.png", redPng);
        assert.include(
          messageOf(yield* askWith(agent, index, { file: "other.png" })),
          "No picture",
        );
        // By ID it still works, as before.
        assert.isTrue((yield* askWith(agent, index, picture)).ok);

        yield* makeIn("Second", bluePng, "hero.png", projectId);
        const unclear = messageOf(
          yield* askWith(agent, index, { file: "hero.png" }, { repeat: 2 }),
        );
        assert.include(unclear, '2 files named "hero.png"');
        assert.include(unclear, JSON.stringify(picture));
        assert.lengthOf(yield* store.listOpenQuestionsForPerson(scopeA), 2);

        yield* harness.selectWorkspace(scopeB.accountId, scopeB.workspaceId);
        const there = yield* makeThread("There", undefined, scopeB);
        const other = yield* begin(agent, there);
        for (const preview of [{ file: "hero.png" }, picture]) {
          assert.isFalse((yield* askWith(agent, other.index, preview)).ok);
        }
      }),
    ),
  );
});

describe("a picture given by its ID", () => {
  it.live("goes by the same rules as one named by its path", () =>
    withApp((agent) =>
      Effect.gen(function* () {
        const store = yield* StudioStore;
        const chatId = yield* makeThread("Layouts");
        const made = yield* begin(agent, chatId);
        const cases: ReadonlyArray<readonly [string, string | Buffer, string]> = [
          ["drawing.svg", svg, "is not a picture that can be shown"],
          ["drawing.png", svg, "is not a picture that can be shown"],
          ["cut.png", redPng.subarray(0, 12), "is damaged"],
          [
            "large.png",
            Buffer.concat([redPng, Buffer.alloc(16 * 1024 * 1024)]),
            "larger than 16 MB",
          ],
          ["lost.png", bluePng, "its file is missing"],
        ];
        writeFileSync(path.join(made.workDir, "good.png"), redPng);
        for (const [name, bytes] of cases) writeFileSync(path.join(made.workDir, name), bytes);
        yield* end(agent, made.index, chatId);
        const idOf = (name: string) =>
          store
            .getLibraryFileByChatPath(scopeA, chatId, name)
            .pipe(Effect.map((file) => ({ fileId: file!.fileId, versionNumber: 1 })));
        const lost = yield* idOf("lost.png");
        rmSync((yield* StudioDirectories).libraryFilePaths(scopeA, lost.fileId).versionsDir, {
          recursive: true,
          force: true,
        });

        const { index } = yield* begin(agent, chatId);
        const good = yield* idOf("good.png");
        for (const [name, , words] of cases) {
          const given = yield* idOf(name);
          const refused = yield* askWith(agent, index, good, {}, given);
          assert.include(messageOf(refused), words, name);
          assert.include(messageOf(refused), given.fileId);
          assert.notInclude(messageOf(refused), good.fileId);
        }
        assert.lengthOf(yield* store.listOpenQuestionsForPerson(scopeA), 0);
        const asked = yield* askWith(agent, index, good);
        assert.isTrue(asked.ok, messageOf(asked));
      }),
    ),
  );
});

describe("a sub-thread's question", () => {
  it.live("goes straight to the person when it shows a picture, and says why", () =>
    withApp((agent) =>
      Effect.gen(function* () {
        const store = yield* StudioStore;
        const parentChatId = yield* makeThread("Parent");
        const { chat } = yield* store.createChildChat(scopeA, {
          parentChatId,
          title: "Child",
          lastTarget: makeBaseTarget(),
        });
        const { index, workDir } = yield* begin(agent, chat.chatId);
        writeFileSync(path.join(workDir, "a.png"), redPng);
        const asked = yield* askWith(agent, index, { file: "a.png" });
        assert.isTrue(asked.ok, messageOf(asked));
        const why =
          "It shows pictures, which the thread above can't see, so it went straight to the person.";
        assert.deepNestedInclude(asked, { "data.asked": { who: "person", why } });
        // A retry hears the same.
        assert.deepStrictEqual(yield* askWith(agent, index, { file: "a.png" }), asked);
        assert.lengthOf(yield* store.listOpenQuestionsForPerson(scopeA), 1);
        // An agent that chose the person itself needs no reason.
        const chosen = yield* askWith(agent, index, { file: "a.png" }, { onlyPerson: true });
        assert.deepNestedInclude(chosen, { "data.asked": { who: "person" } });
        yield* end(agent, index, chat.chatId);
        yield* pause;
        assert.lengthOf(yield* store.listRuns(scopeA, parentChatId), 0);

        // In words it can be compared by the thread above.
        const again = yield* begin(agent, chat.chatId);
        const words = yield* askWith(agent, again.index, { kind: "text", text: "a" });
        assert.deepNestedInclude(words, {
          "data.asked": { who: "thread_above", id: parentChatId, title: "Parent" },
        });
      }),
    ),
  );
});

/** Another thread of the project with pictures of these names, newer than all there is. */
const addPictures = (projectId: string, names: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    const sourceChatId = yield* makeThread("Pictures", projectId);
    const at = new Date(Date.now() + 60_000).toISOString();
    for (const [index, name] of names.entries()) {
      const { fileId } = yield* store.upsertLibraryFile(scopeA, {
        sourceChatId,
        projectId,
        displayName: name,
        relativePath: `${index}/${name}`,
        storagePath: `none/${index}`,
        origin: "generated",
        mimeType: "image/png",
        sizeBytes: 1,
        at,
      });
      yield* store.recordLibraryFileVersion(scopeA, {
        fileId,
        versionNumber: 1,
        snapshotPath: `none/${fileId}`,
        sha256: "0".repeat(64),
        sizeBytes: 1,
      });
    }
  });

describe("a picture of a large library", () => {
  it.live(
    "is found, and told apart from its namesakes, however many newer files there are",
    () =>
      withApp((agent) =>
        Effect.gen(function* () {
          const project = yield* (yield* Studio).createProject({ name: "Launch" });
          assert.isTrue(project.ok);
          if (!project.ok) return;
          const { projectId } = project.data;
          const first = yield* makeThread("First", projectId);
          const made = yield* begin(agent, first);
          // As a Mac names it, with the accent apart.
          const hero = "h\u00e9ro.png";
          writeFileSync(path.join(made.workDir, hero.normalize("NFD")), redPng);
          yield* end(agent, made.index, first);
          const newer = Array.from({ length: 1_001 }, (_, index) => `other-${index}.png`);
          yield* addPictures(projectId, newer);

          const { index } = yield* begin(agent, yield* makeThread("Asks", projectId));
          const { picture } = yield* askAndSee(agent, index, hero, redPng);
          yield* addPictures(projectId, [hero, ...newer]);
          const unclear = messageOf(yield* askWith(agent, index, { file: hero }, { repeat: 2 }));
          assert.include(unclear, "has 2 files named");
          assert.include(unclear, JSON.stringify(picture));
          yield* addPictures(projectId, [hero, hero, hero, hero]);
          const many = messageOf(yield* askWith(agent, index, { file: hero }, { repeat: 3 }));
          assert.include(many, "has more than 5 files named");
          assert.lengthOf(many.match(/"versionNumber":1/g) ?? [], 5);
        }),
      ),
    30_000,
  );
});

describe.skipIf(gitBinary === null)("a picture in a coding thread's worktree", () => {
  it.live(
    "is taken from there, but never a private file copied into it",
    () => {
      const repo = makeGitRepo("shop");
      writeFileSync(path.join(repo, ".gitignore"), "secret.png\n");
      writeFileSync(path.join(repo, ".worktreeinclude"), "secret.png\n");
      git(repo, "add", "--all");
      git(repo, "commit", "--quiet", "-m", "Leave the secret out");
      writeFileSync(path.join(repo, "secret.png"), bluePng);
      return withApp(
        (agent) =>
          Effect.gen(function* () {
            const studio = yield* Studio;
            const store = yield* StudioStore;
            yield* studio.pickCodebaseFolder({ expectedScope: scopeA });
            const attached = yield* studio.attachProjectCodebase({
              projectId: null,
              rootPath: repo,
              trustConfirmed: true,
              privateFiles: { files: ["secret.png"], skipped: [], addsNew: false },
            });
            assert.isTrue(attached.ok, attached.ok ? "" : attached.message);
            if (!attached.ok) return;
            const chat = yield* studio.createChat({ codebaseId: attached.data.codebaseId });
            assert.isTrue(chat.ok);
            if (!chat.ok) return;
            const { chatId } = chat.data;
            const { index, workDir } = yield* begin(agent, chatId);
            assert.include(workDir, path.join("worktrees", chatId));
            assert.isNotEmpty(yield* store.listChatPrivateFiles(scopeA, chatId));

            writeFileSync(path.join(workDir, "layout.png"), redPng);
            const first = yield* askAndSee(agent, index, "layout.png", redPng);
            const again = yield* askWith(agent, index, { file: path.join(workDir, "layout.png") });
            assert.isTrue(again.ok);
            const [file, ...others] = yield* store.listLibraryFiles(scopeA, {
              sourceChatId: chatId,
            });
            assert.deepStrictEqual(others, []);
            assert.deepInclude(file, {
              fileId: first.picture.fileId,
              displayName: "layout.png",
              relativePath: "checkout/layout.png",
            });

            copyFileSync(path.join(workDir, "secret.png"), path.join(workDir, "copy.png"));
            for (const [name, words] of [
              ["secret.png", "leaves out"],
              ["copy.png", "a private file"],
              [path.join(repo, "secret.png"), "outside"],
            ] as const) {
              assert.include(messageOf(yield* askWith(agent, index, { file: name })), words);
            }
            assert.lengthOf(yield* store.listLibraryFiles(scopeA, { sourceChatId: chatId }), 1);
          }),
        { pickFolder: () => Effect.succeed(repo) },
      );
    },
    30_000,
  );
});
