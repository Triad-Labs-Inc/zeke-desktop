import { assert, describe, it } from "@effect/vitest";
import type { StudioScope } from "@zeke/shared";
import { Deferred, Effect, Exit, Fiber, Scope } from "effect";
import { randomUUID } from "node:crypto";
import fs, { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { RunnerSupervisor } from "../src/main/studio/RunnerSupervisor.ts";
import { StudioStore, type StudioStoreService } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import { makeStudioFileCaptureController } from "../src/main/studio/studioFileCapture.ts";
import { StudioStagedAttachmentTracker } from "../src/main/studio/studioFileImport.ts";
import { makeLibraryFileLock } from "../src/main/studio/studioLibraryPromotion.ts";
import { makeStudioProjection, scopeKeyOf } from "../src/main/studio/studioProjection.ts";
import { makeStudioRecoveryGate } from "../src/main/studio/studioRecoveryGate.ts";
import { recoverInterruptedScopeStorage } from "../src/main/studio/studioScopeRecovery.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { HarnessAdapter } from "../src/runner/HarnessAdapter.ts";
import {
  cleanupTempDirs,
  makeBaseTarget,
  makeTempDir,
  waitForEffect,
} from "./studioRunnerTestHelpers.ts";
import {
  countCalls,
  filesRecovered,
  makeStudioHarness,
  scopeA,
  scopeB,
} from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

/** Starts a call, which has its place in the line for Studio's lock once this returns. */
const ask = <A, E, R>(call: Effect.Effect<A, E, R>) =>
  Effect.forkChild(call, { startImmediately: true });

/**
 * Returns once every call asked before had its turn at Studio's lock, which is
 * given in order: one that did not wait for recovery has done its work by then,
 * however slow the computer.
 */
const everyoneHadATurn = Effect.flatMap(Studio, (studio) => studio.getSnapshot);

/** Recovery of `scopeA` stops at its first read of the library until `release`. */
const makeHeldRecovery = () => {
  const reached = Deferred.makeUnsafe<void>();
  const released = Deferred.makeUnsafe<void>();
  const control = { failures: 0 };
  return {
    control,
    reached: Deferred.await(reached),
    release: Deferred.succeed(released, undefined),
    wrapStore: (real: StudioStoreService): Partial<StudioStoreService> => ({
      listLibraryFiles: (scope, options) =>
        scope.workspaceId === scopeA.workspaceId && options?.limit === 500
          ? Effect.gen(function* () {
              yield* Deferred.succeed(reached, undefined);
              if (control.failures > 0) {
                control.failures -= 1;
                return yield* Effect.die(new Error("recovery broke"));
              }
              yield* Deferred.await(released);
              return yield* real.listLibraryFiles(scope, options);
            })
          : real.listLibraryFiles(scope, options),
    }),
  };
};

const makeRoots = () => ({
  storageRoot: makeTempDir("zeke-startup-db-"),
  studioRoot: makeTempDir("zeke-startup-root-"),
});

const must = <A>(
  answer:
    { readonly ok: true; readonly data: A } | { readonly ok: false; readonly message: string },
): A => {
  if (!answer.ok) throw new Error(answer.message);
  return answer.data;
};

const createChat = (title: string) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    return must(yield* studio.createChat({ title, lastTarget: makeBaseTarget() })).chatId;
  });

/** Saves `names` to the library as outputs of a thread, as a run's end does. */
const saveOutputs = (chatId: string, names: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    const directories = yield* StudioDirectories;
    const { workDir } = yield* directories.ensureChatWorkDir(scopeA, chatId);
    for (const name of names) writeFileSync(path.join(workDir, name), `Saved ${name}`);
    yield* recoverInterruptedScopeStorage(store, directories, scopeA);
    return workDir;
  });

const libraryFile = (name: string) =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    const directories = yield* StudioDirectories;
    const file = (yield* store.listLibraryFiles(scopeA)).find((item) => item.displayName === name)!;
    const versions = yield* store.listLibraryFileVersions(scopeA, file.fileId);
    const { currentDir } = directories.libraryFilePaths(scopeA, file.fileId);
    return { fileId: file.fileId, versions, currentDir, current: path.join(currentDir, name) };
  });

/** What a crash, and a person who edits files while Zeke is closed, leave behind. */
const leaveBehind = Effect.gen(function* () {
  const directories = yield* StudioDirectories;
  const chatId = yield* createChat("Left behind");
  const workDir = yield* saveOutputs(chatId, ["missing.md", "edited.md", "backed-up.md"]);
  const missing = yield* libraryFile("missing.md");
  const edited = yield* libraryFile("edited.md");
  const backedUp = yield* libraryFile("backed-up.md");
  rmSync(missing.current);
  writeFileSync(edited.current, "Edited while Zeke was closed");
  const backup = path.join(backedUp.currentDir, ".preserve-prev-crash");
  writeFileSync(backup, "Kept from an interrupted restore");
  const orphan = path.join(directories.libraryRootDir(scopeA), `.tmp-${randomUUID()}`);
  writeFileSync(orphan, "junk");
  writeFileSync(path.join(workDir, "uncaptured.md"), "Never saved");
  return { chatId, missing, edited, backedUp, backup, orphan };
});

type LeftBehind = Effect.Success<typeof leaveBehind>;

const assertRecovered = (left: LeftBehind) =>
  Effect.gen(function* () {
    assert.strictEqual(readFileSync(left.missing.current, "utf8"), "Saved missing.md");
    assert.strictEqual(readFileSync(left.edited.current, "utf8"), "Edited while Zeke was closed");
    // One copy is kept of each file, unless a newer one waits; earlier states are checkpoints.
    assert.deepStrictEqual(
      (yield* libraryFile("edited.md")).versions.map(({ versionNumber }) => versionNumber),
      [2],
    );
    assert.lengthOf((yield* libraryFile("backed-up.md")).versions, 2);
    assert.strictEqual(readFileSync(left.backedUp.current, "utf8"), "Saved backed-up.md");
    assert.isFalse(existsSync(left.backup));
    assert.isFalse(existsSync(left.orphan));
    assert.lengthOf((yield* libraryFile("uncaptured.md")).versions, 1);
  });

const makeAgent = () => {
  const prompts: Array<string> = [];
  const adapter: HarnessAdapter = {
    ...makeFakeAdapter({ provider: "claude-code", generateTitle: null }),
    startRun: async (input) => {
      prompts.push(input.prompt);
      input.emitter.emitStarted();
      input.emitter.emitPromptHandedOver();
      input.emitter.emitTerminal({ status: "completed" });
      return { cancel: async () => {}, done: Promise.resolve() };
    },
  };
  return { prompts, adapters: () => [adapter] };
};

const isPending = (fiber: Fiber.Fiber<unknown, unknown>) => fiber.pollUnsafe() === undefined;

const sendTo = (scope: StudioScope, toChatId: string, body: string) =>
  Effect.flatMap(Studio, ({ mailbox }) =>
    mailbox.send(scope, { fromChatId: null, toChatId, kind: "message", body }),
  );

describe("Studio while it recovers a workspace's files", () => {
  it.live("opens and shows threads and files at once, and lets nothing overtake recovery", () =>
    Effect.gen(function* () {
      const roots = makeRoots();
      const { left, idleChatId } = yield* Effect.gen(function* () {
        return { left: yield* leaveBehind, idleChatId: yield* createChat("Has mail") };
      }).pipe(Effect.provide(makeStudioHarness(roots).layer));

      const held = makeHeldRecovery();
      const agent = makeAgent();
      const harness = makeStudioHarness({
        ...roots,
        adapters: agent.adapters,
        wrapStore: held.wrapStore,
        mailboxDelays: { wakeMillis: 5, retryMillis: [5, 5] },
      });
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const store = yield* StudioStore;
        const supervisor = yield* RunnerSupervisor;
        yield* held.reached;

        const snapshot = yield* studio.getSnapshot;
        assert.isNull(snapshot.notice);
        assert.lengthOf(snapshot.chats, 2);
        assert.isTrue((yield* studio.getChatPage(left.chatId, scopeA)).ok);
        assert.lengthOf(must(yield* studio.listLibraryFiles({ expectedScope: scopeA })), 3);
        assert.isTrue((yield* studio.getSettings(scopeA)).ok);
        assert.isTrue((yield* studio.findChat(left.chatId, scopeA)).ok);
        assert.isTrue((yield* studio.countArchivedChats("no project", scopeA)).ok);

        yield* supervisor.start;
        yield* supervisor.waitUntilReady();
        yield* harness.selectWorkspace(scopeB.accountId, scopeB.workspaceId);
        const otherChatId = yield* createChat("In a workspace that is ready");
        yield* harness.selectWorkspace(scopeA.accountId, scopeA.workspaceId);
        yield* sendTo(scopeA, idleChatId, "Wake up");
        // Sent later and woken the same way, so the first would have been woken before it.
        yield* sendTo(scopeB, otherChatId, "Wake up over there");
        yield* waitForEffect(() => Effect.sync(() => agent.prompts.length > 0));
        assert.lengthOf(agent.prompts, 1);
        assert.include(agent.prompts[0], "Wake up over there");
        const run = yield* ask(
          studio.startRun({
            chatId: left.chatId,
            clientRequestId: "req-early",
            prompt: "Early run",
            target: makeBaseTarget(),
          }),
        );
        const restore = yield* ask(
          studio.restoreLibraryFileVersion({
            fileId: left.backedUp.fileId,
            versionNumber: 1,
            expectedScope: scopeA,
          }),
        );
        const source = path.join(makeTempDir("zeke-startup-ext-"), "added.md");
        writeFileSync(source, "Added early");
        const added = yield* ask(
          studio.importAttachments({ chatId: left.chatId, filePaths: [source] }),
        );
        const deleted = yield* ask(studio.deleteChat(idleChatId, scopeB));
        yield* everyoneHadATurn;
        for (const fiber of [run, restore, added]) assert.isTrue(isPending(fiber));
        // Asked for in another workspace: refused at once.
        assert.isFalse((yield* Fiber.join(deleted)).ok);
        assert.lengthOf(agent.prompts, 1);
        assert.isEmpty(yield* store.listRuns(scopeA, idleChatId));
        assert.lengthOf(yield* store.listPendingThreadMessages(scopeA, idleChatId), 1);
        assert.isTrue(existsSync(left.orphan));
        assert.isFalse(existsSync(left.missing.current));

        yield* held.release;
        must(yield* Fiber.join(run));
        must(yield* Fiber.join(restore));
        must(yield* Fiber.join(added));
        yield* waitForEffect(() => Effect.sync(() => agent.prompts.length === 3));
        assert.isFalse(existsSync(left.orphan));
        assert.isTrue(existsSync(left.missing.current));
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.live("recovers what a crash left exactly as before, then tells the window", () =>
    Effect.gen(function* () {
      const roots = makeRoots();
      const left = yield* leaveBehind.pipe(Effect.provide(makeStudioHarness(roots).layer));
      const harness = makeStudioHarness(roots);
      yield* Effect.gen(function* () {
        yield* waitForEffect(() =>
          Effect.sync(() => harness.invalidated.some(({ reason }) => reason === "reconciled")),
        );
        yield* assertRecovered(left);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.live("stops for a quit, and the next start does the whole of it", () =>
    Effect.gen(function* () {
      const roots = makeRoots();
      const left = yield* leaveBehind.pipe(Effect.provide(makeStudioHarness(roots).layer));
      const held = makeHeldRecovery();
      yield* held.reached.pipe(
        Effect.provide(makeStudioHarness({ ...roots, wrapStore: held.wrapStore }).layer),
      );
      assert.isTrue(existsSync(left.orphan));
      yield* Effect.gen(function* () {
        yield* filesRecovered(scopeA);
        yield* assertRecovered(left);
      }).pipe(Effect.provide(makeStudioHarness(roots).layer));
    }),
  );

  it.live("stops for a sign-out, and answers what waited for it", () =>
    Effect.gen(function* () {
      const roots = makeRoots();
      yield* leaveBehind.pipe(Effect.provide(makeStudioHarness(roots).layer));
      const held = makeHeldRecovery();
      const harness = makeStudioHarness({ ...roots, wrapStore: held.wrapStore });
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        yield* held.reached;
        const waiting = yield* ask(studio.createChat({ title: "Too late" }));
        yield* everyoneHadATurn;
        assert.isTrue(isPending(waiting));
        yield* harness.signOutAccount(scopeA.accountId);
        const answer = yield* Fiber.join(waiting);
        assert.isTrue(!answer.ok && answer.error === "not_signed_in");
        assert.isNull((yield* studio.getSnapshot).scope);

        // Signed in again, it starts over.
        yield* harness.signInAccount(scopeA.accountId, scopeA.workspaceId);
        yield* held.release;
        assert.isTrue((yield* studio.createChat({ expectedScope: scopeA })).ok);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.live("holds up only its own workspace", () =>
    Effect.gen(function* () {
      const roots = makeRoots();
      yield* leaveBehind.pipe(Effect.provide(makeStudioHarness(roots).layer));
      const held = makeHeldRecovery();
      const harness = makeStudioHarness({ ...roots, wrapStore: held.wrapStore });
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const store = yield* StudioStore;
        yield* held.reached;
        const waiting = yield* ask(studio.createChat({ title: "For the first" }));
        yield* everyoneHadATurn;
        yield* harness.selectWorkspace(scopeB.accountId, scopeB.workspaceId);
        assert.isTrue((yield* studio.createChat({ expectedScope: scopeB })).ok);
        assert.isTrue(isPending(waiting));

        yield* held.release;
        const answer = yield* Fiber.join(waiting);
        assert.isTrue(!answer.ok && answer.error === "scope_mismatch");
        assert.lengthOf(yield* store.listChats(scopeA), 1);
        assert.lengthOf(yield* store.listChats(scopeB), 1);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.live("says when it failed, changes nothing until then, and tries again when asked", () =>
    Effect.gen(function* () {
      const roots = makeRoots();
      const left = yield* leaveBehind.pipe(Effect.provide(makeStudioHarness(roots).layer));
      const held = makeHeldRecovery();
      held.control.failures = 2;
      yield* held.release;
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const isNoticeShown = () =>
          studio.getSnapshot.pipe(Effect.map(({ notice }) => notice !== null));
        yield* waitForEffect(isNoticeShown);
        assert.lengthOf((yield* studio.getSnapshot).chats, 1);

        const refused = yield* studio.createChat({ title: "Refused" });
        assert.isTrue(!refused.ok && refused.error === "storage_recovery_required");
        assert.isTrue(existsSync(left.orphan));

        const store = yield* StudioStore;
        yield* store.appendUserMessage(scopeA, { chatId: left.chatId, content: "lighthouse" });
        assert.isTrue((yield* studio.createChat({ title: "Works" })).ok);
        // By itself, and not only once someone searches.
        yield* waitForEffect(() =>
          store.isThreadSearchBehind(scopeA).pipe(Effect.map((isBehind) => !isBehind)),
        );
        const search = yield* store.searchThreads(scopeA, "lighthouse", { limit: 5 });
        assert.deepStrictEqual(
          search?.hits.map(({ chatId }) => chatId),
          [left.chatId],
        );
        assert.isFalse(yield* isNoticeShown());
        yield* assertRecovered(left);
      }).pipe(Effect.provide(makeStudioHarness({ ...roots, wrapStore: held.wrapStore }).layer));
    }),
  );

  it.live("keeps every capture and prune of a scope until its files are recovered", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const store = yield* StudioStore;
        const directories = yield* StudioDirectories;
        const chatId = yield* createChat("Captured late");
        yield* store.openScope(scopeB);
        const ready = yield* store.createChat(scopeB, { title: "Captured at once" });
        for (const [scope, id] of [[scopeA, chatId] as const, [scopeB, ready.chatId] as const]) {
          const { workDir } = yield* directories.ensureChatWorkDir(scope, id);
          writeFileSync(path.join(workDir, "output.md"), "Made by an agent");
        }
        const recovered = Deferred.makeUnsafe<void>();
        const pruned: Array<string> = [];
        const capture = makeStudioFileCaptureController({
          store: {
            ...store,
            listLibraryFileVersions: (scope, fileId) =>
              Effect.suspend(() => {
                if (fileId === "some-file") pruned.push(scope.workspaceId);
                return store.listLibraryFileVersions(scope, fileId);
              }),
          },
          directories,
          projection: makeStudioProjection({
            store,
            listener: { changed: () => Effect.void, invalidated: () => Effect.void },
            getCurrentScope: () => scopeA,
            getVisibleChatId: () => null,
            isScopeOpen: () => true,
          }),
          serviceScope: yield* Effect.scope,
          stagedTracker: new StudioStagedAttachmentTracker(),
          isScopeOpen: () => true,
          awaitRecovery: ({ workspaceId }) =>
            workspaceId === scopeA.workspaceId ? Deferred.await(recovered) : Effect.void,
          isChatDeleting: () => false,
          hasActiveRunForChat: () => false,
        });
        const work = (scope: StudioScope, id: string) =>
          Effect.gen(function* () {
            yield* capture.schedulePostRunCapture(scope, id, null);
            yield* capture.freeOldVersions(scope, ["some-file"]);
            return yield* ask(capture.drainAndVerifyBeforeDelete(scope, id));
          });
        const drained = yield* work(scopeA, chatId);
        // The same work, begun later in a workspace that is ready, is over first.
        assert.isTrue((yield* Fiber.join(yield* work(scopeB, ready.chatId))).ok);
        yield* waitForEffect(() => Effect.sync(() => pruned.length > 0));
        assert.lengthOf(yield* store.listLibraryFiles(scopeB), 1);
        assert.deepStrictEqual(pruned, [scopeB.workspaceId]);
        assert.isEmpty(yield* store.listLibraryFiles(scopeA));
        assert.isTrue(isPending(drained));

        yield* Deferred.succeed(recovered, undefined);
        assert.isTrue((yield* Fiber.join(drained)).ok);
        assert.lengthOf(yield* store.listLibraryFiles(scopeA), 1);
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.live("is not stopped halfway through one file's copies", () =>
    Effect.gen(function* () {
      const roots = makeRoots();
      const left = yield* leaveBehind.pipe(Effect.provide(makeStudioHarness(roots).layer));
      yield* Effect.gen(function* () {
        const real = yield* StudioStore;
        const directories = yield* StudioDirectories;
        yield* real.openScope(scopeA);
        const inside = Deferred.makeUnsafe<void>();
        const goOn = Deferred.makeUnsafe<void>();
        const touched: Array<string> = [];
        const store: StudioStoreService = {
          ...real,
          listLibraryFileVersions: (scope, fileId) =>
            Effect.gen(function* () {
              touched.push(`${fileId} began`);
              yield* Deferred.succeed(inside, undefined);
              yield* Deferred.await(goOn);
              touched.push(`${fileId} went on`);
              return yield* real.listLibraryFileVersions(scope, fileId);
            }),
        };
        const recovery = yield* Effect.forkChild(
          recoverInterruptedScopeStorage(store, directories, scopeA, {
            fileLock: makeLibraryFileLock(),
          }),
        );
        yield* Deferred.await(inside);
        const stopping = yield* ask(Fiber.interrupt(recovery));
        yield* Deferred.succeed(goOn, undefined);
        yield* Fiber.join(stopping);
        assert.isTrue(Exit.isFailure(yield* Fiber.await(recovery)));
        // It was told to stop before it could go on, and did go on with that one file.
        const [fileId] = touched[0]!.split(" ");
        assert.deepStrictEqual(touched, [`${fileId} began`, `${fileId} went on`]);
        assert.isTrue(existsSync(left.orphan));
      }).pipe(Effect.provide(makeStudioHarness({ ...roots, enabled: false }).layer));
    }),
  );
});

const makeGate = (serviceScope: Scope.Scope) =>
  makeStudioRecoveryGate({
    serviceScope,
    withScopeLock: (work) => work,
    onFailed: () => Effect.void,
  });

describe("the gate of a scope's recovery", () => {
  it.live("lets go of what waits when the scope closes, even before recovery began", () =>
    Effect.gen(function* () {
      const gate = makeGate(yield* Effect.scope);
      yield* gate.start(scopeA, Effect.never, () => Effect.void);
      const waiting = yield* ask(gate.awaitFiles(scopeA));
      assert.isTrue(isPending(waiting));
      yield* gate.stop(scopeKeyOf(scopeA));
      yield* Fiber.join(waiting);
      yield* gate.awaitFiles(scopeA);
    }).pipe(Effect.scoped),
  );

  it.live("never makes a call wait for a recovery that can't begin, as Studio is closing", () =>
    Effect.gen(function* () {
      const closed = yield* Scope.make();
      yield* Scope.close(closed, Exit.void);
      const gate = makeGate(closed);
      yield* gate.start(scopeA, Effect.never, () => Effect.void);
      yield* gate.awaitFiles(scopeA);
      assert.strictEqual(gate.phaseOf(scopeKeyOf(scopeA)), "failed");
    }),
  );
});

describe("Studio recovery cost", () => {
  it.live("looks at a bounded number of paths for each file", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const store = yield* StudioStore;
        const directories = yield* StudioDirectories;
        const recover = recoverInterruptedScopeStorage(store, directories, scopeA);
        const chatId = yield* createChat("Many files");
        yield* saveOutputs(
          chatId,
          Array.from({ length: 5 }, (_, index) => `first-${index}.md`),
        );
        const few = yield* countCalls(fs, "lstatSync", recover);
        yield* saveOutputs(
          chatId,
          Array.from({ length: 20 }, (_, index) => `more-${index}.md`),
        );
        const many = yield* countCalls(fs, "lstatSync", recover);
        assert.lengthOf(readdirSync(directories.libraryRootDir(scopeA)), 25);
        assert.isAbove(few, 0);
        assert.isAtMost((many - few) / 20, 160);
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});
