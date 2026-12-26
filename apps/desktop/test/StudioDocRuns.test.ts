import { assert, describe, it } from "@effect/vitest";
import { decodeYDocFromUpdate, docYjsFragmentName } from "@zeke/doc-format";
import { mergeIntoOpenDoc } from "@zeke/doc-format/docMerge";
import { markdownToDoc } from "@zeke/doc-format/markdown";
import { readStudioDocBlocks } from "@zeke/doc-format/studioDocAgents";
import type { StudioDocumentOpResponse } from "@zeke/shared";
import { studioDocRunWords, studioDocUndoWords } from "@zeke/shared/studioDocRuns";
import { studioDocBodyOf } from "@zeke/shared/studioDocs";
import { Effect } from "effect";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach } from "vitest";
import * as Y from "yjs";
import {
  studioMaxDocRunBytes,
  studioMaxDocRunRecords,
} from "../src/main/studio/store/studioDocRunOps.ts";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { makeStudioSourceDeps } from "../src/main/studio/studioPublish.ts";
import { makeTestDocumentOps } from "./studioCheckpointTestHelpers.ts";
import { cleanupTempDirs, makeBaseTarget, makeTempDir } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

/**
 * What agents changed in a private doc: kept with each version, told to the
 * person, and taken back but for what changed again since.
 */

afterEach(cleanupTempDirs);

const plan = "One\n\nTwo\n\nThree\n\nFour";

const ok = <T>(answer: { readonly ok: true; readonly data: T } | { readonly ok: false }): T => {
  if (!answer.ok) throw new Error(JSON.stringify(answer));
  return answer.data;
};

/** A doc the person has, in a library that can be closed and opened again. */
const deskAt = (fileId: string) =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    const studio = yield* Studio;
    const docOps = makeTestDocumentOps(store, yield* StudioDirectories);
    const at = { expectedScope: scopeA, fileId } as const;

    const load = Effect.map(studio.readDocument(at), ok);
    const stateNow = Effect.map(
      load,
      ({ document }) =>
        new Uint8Array(Buffer.from(studioDocBodyOf(document.body)!.snapshot, "base64")),
    );
    const blocks = Effect.map(
      Effect.all([load, stateNow]),
      ([{ document }, update]) => readStudioDocBlocks({ title: document.title, update }).blocks,
    );
    const markdown = Effect.map(blocks, (all) => all.map((block) => block.markdown));
    const idOf = (words: string) =>
      Effect.map(blocks, (all) => {
        const block = all.find((each) => each.markdown.includes(words));
        if (block === undefined) throw new Error(`Nothing holds ${words}.`);
        return block.id;
      });

    const startRun = (options: { readonly chatId?: string } = {}) =>
      Effect.gen(function* () {
        const chatId = options.chatId ?? (yield* store.createChat(scopeA, { title: "T" })).chatId;
        const { run } = yield* store.startRun(scopeA, {
          chatId,
          clientRequestId: randomUUID(),
          prompt: "Write",
          target: makeBaseTarget(),
        });
        const { runId } = run;
        yield* store.transitionRun(scopeA, { runId, to: "starting" });
        yield* store.transitionRun(scopeA, { runId, to: "running" });
        const ctx = { scope: scopeA, chatId, runId, caller: "agent" } as const;
        const ask = (request: Record<string, unknown>) =>
          docOps.execute(ctx, { fileId, ...request });
        const patch = (...ops: ReadonlyArray<unknown>) =>
          Effect.gen(function* () {
            yield* ask({ operation: "read" });
            const answer: StudioDocumentOpResponse = yield* ask({ operation: "patch", ops });
            assert.isTrue(answer.ok, answer.ok ? "" : answer.message);
          });
        return {
          runId,
          chatId,
          ctx,
          ask,
          patch,
          /** Writes `text` over the block that holds `words`. */
          rewrite: (words: string, text: string) =>
            Effect.flatMap(idOf(words), (id) =>
              patch({ op: "replace_blocks", blocks: [id], markdown: text }),
            ),
          remove: (words: string) =>
            Effect.flatMap(idOf(words), (id) => patch({ op: "delete_blocks", blocks: [id] })),
          finish: store.finishRun(scopeA, { runId, status: "completed" }),
        };
      }).pipe(Effect.orDie);

    /** Changes the doc as the person's window does, by its Yjs state. */
    const edit = (change: (fragment: Y.XmlFragment) => void) =>
      Effect.gen(function* () {
        const ydoc = decodeYDocFromUpdate(yield* stateNow);
        change(ydoc.getXmlFragment(docYjsFragmentName));
        const snapshot = Buffer.from(Y.encodeStateAsUpdate(ydoc)).toString("base64");
        ok(
          yield* studio.patchDocument({
            ...at,
            ops: [{ op: "merge_body", body: { snapshot, formatVersion: 3 } }],
          }),
        );
      });
    const typeAfter = (words: string, more: string) =>
      edit((fragment) => {
        for (const block of fragment.toArray()) {
          const text = block instanceof Y.XmlElement ? block.get(0) : undefined;
          if (text instanceof Y.XmlText && text.toJSON().includes(words)) {
            text.insert(text.length, more);
            return;
          }
        }
        throw new Error(`Nothing holds ${words}.`);
      });

    const runs = Effect.map(studio.listDocRuns(at), ok);
    const wordsOf = (runId: string) =>
      Effect.map(runs, (all) => {
        const run = all.find((each) => each.runId === runId);
        return run === undefined ? null : studioDocRunWords(run.summary, run.limit);
      });
    const undo = (runId: string) => studio.undoDocRun({ ...at, runId });
    const undoneWords = (runId: string) =>
      Effect.map(undo(runId), (answer) => studioDocUndoWords(ok(answer)));
    return {
      store,
      studio,
      docOps,
      at,
      load,
      stateNow,
      markdown,
      idOf,
      startRun,
      edit,
      typeAfter,
      runs,
      wordsOf,
      undo,
      undoneWords,
    };
  });
type Desk = Effect.Success<ReturnType<typeof deskAt>>;

const madeDoc = (markdown: string) =>
  Effect.gen(function* () {
    yield* (yield* StudioStore).openScope(scopeA);
    const snapshot = Buffer.from(markdownToDoc(markdown)!.update).toString("base64");
    const created = yield* (yield* Studio).createDocument({
      expectedScope: scopeA,
      kind: "doc",
      title: "Plan",
      initialBody: { snapshot, formatVersion: 3 },
    });
    return ok(created).file.fileId;
  });

const atDesk = <A, E>(
  test: (desk: Desk) => Effect.Effect<A, E, Studio | StudioStore | StudioDirectories>,
  markdown = plan,
) =>
  Effect.flatMap(Effect.flatMap(madeDoc(markdown), deskAt), test).pipe(
    Effect.provide(makeStudioHarness().layer),
  );

/** Works on the database file itself, as nothing in the app does. */
const inDatabase = (desk: Desk, work: (db: DatabaseSync) => void) => {
  const db = new DatabaseSync(desk.store.scopeDbPath(scopeA));
  try {
    work(db);
  } finally {
    db.close();
  }
};

describe("what is kept of a run's changes", () => {
  it.effect("tells all its calls as one change, and forgets what it undid itself", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        yield* agent.rewrite("One", "First");
        yield* agent.rewrite("First", "The first");
        yield* agent.remove("Two");
        yield* agent.patch({ op: "insert_blocks", after: null, markdown: "Draft" });
        assert.strictEqual(
          yield* desk.wordsOf(agent.runId),
          "added 1 paragraph, changed 1 and removed 1",
        );
        yield* agent.remove("Draft");
        yield* agent.rewrite("Three", "3");
        yield* agent.rewrite("3", "Three");
        const [run] = yield* desk.runs;
        assert.strictEqual(yield* desk.wordsOf(agent.runId), "changed 1 paragraph and removed 1");
        assert.deepStrictEqual(
          run?.marks.map(({ kind }) => kind),
          ["changed", "removed"],
        );
        assert.isTrue(run?.isActive);
        assert.include(JSON.stringify(run?.marks[0]?.before), '"One"');
        assert.strictEqual(run?.marks[0]?.blockId, yield* desk.idOf("The first"));
        assert.strictEqual(run?.marks[1]?.above[0], yield* desk.idOf("The first"));
        assert.strictEqual(run?.marks[1]?.below[0], yield* desk.idOf("Three"));
      }),
    ),
  );

  it.effect("adds nothing for a call sent again, or one that changes nothing", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        const one = yield* desk.idOf("One");
        yield* agent.patch({ op: "replace_blocks", blocks: [one], markdown: "One" });
        assert.deepStrictEqual(yield* desk.runs, []);
        const call = {
          operation: "patch",
          ops: [{ op: "insert_blocks", after: one, markdown: "New" }],
        };
        assert.isTrue((yield* agent.ask(call)).ok);
        assert.isTrue((yield* agent.ask(call)).ok);
        const { records } = yield* desk.store.listDocRuns(scopeA, desk.at.fileId);
        assert.strictEqual(records[0]?.calls.length, 1);
        assert.strictEqual(yield* desk.wordsOf(agent.runId), "added 1 paragraph");
      }),
    ),
  );

  it.effect("keeps nothing for a doc the run made itself, and says it is still at it", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        const made = yield* agent.ask({
          operation: "create",
          kind: "doc",
          title: "New",
          initialBody: { markdown: "A\n\nB" },
        });
        if (!made.ok || !("file" in made.data)) throw new Error("not made");
        const { fileId } = made.data.file;
        const theirs = yield* deskAt(fileId);
        const a = yield* theirs.idOf("A");
        const ops = [{ op: "replace_blocks", blocks: [a], markdown: "Changed" }];
        assert.isTrue((yield* agent.ask({ operation: "patch", fileId, ops })).ok);
        const [run, ...others] = yield* theirs.runs;
        assert.deepStrictEqual(others, []);
        assert.include(run, { runId: agent.runId, isMaker: true, isActive: true });
        yield* agent.finish;
        assert.deepStrictEqual(yield* theirs.runs, []);
        // The next message is a change of a doc that was there.
        const next = yield* desk.startRun({ chatId: agent.chatId });
        yield* next.ask({ operation: "read", fileId });
        const b = [{ op: "delete_blocks", blocks: [yield* theirs.idOf("B")] }];
        assert.isTrue((yield* next.ask({ operation: "patch", fileId, ops: b })).ok);
        assert.strictEqual(yield* theirs.wordsOf(next.runId), "removed 1 paragraph");
      }),
    ),
  );

  it.effect("closes a run's line with the next message in its thread, not one queued before", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        yield* agent.remove("Two");
        yield* desk.store.startRun(scopeA, {
          chatId: agent.chatId,
          clientRequestId: randomUUID(),
          prompt: "Queued meanwhile",
          target: makeBaseTarget(),
        });
        yield* agent.finish;
        const isClosed = Effect.map(desk.runs, ([run]) => run?.isClosed);
        assert.isFalse(yield* isClosed);
        yield* desk.startRun();
        assert.isFalse(yield* isClosed);
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 5)));
        yield* desk.store.startRun(scopeA, {
          chatId: agent.chatId,
          clientRequestId: randomUUID(),
          prompt: "Next",
          target: makeBaseTarget(),
        });
        assert.isTrue(yield* isClosed);
        // Its reply still offers Undo, which shows its line again.
        assert.strictEqual(yield* desk.undoneWords(agent.runId), "Put back 1 paragraph.");
        assert.isFalse(yield* isClosed);
        ok(yield* desk.studio.closeDocRun({ ...desk.at, runId: agent.runId }));
        assert.isTrue(yield* isClosed);
      }),
    ),
  );

  it.effect("is there after a restart, with its line, its card and Undo", () =>
    Effect.gen(function* () {
      const roots = {
        storageRoot: makeTempDir("zeke-doc-runs-db-"),
        studioRoot: makeTempDir("zeke-doc-runs-root-"),
      };
      const { fileId, runId } = yield* Effect.gen(function* () {
        const desk = yield* deskAt(yield* madeDoc(plan));
        const agent = yield* desk.startRun();
        yield* agent.rewrite("One", "First");
        yield* agent.remove("Two");
        yield* agent.finish;
        // Only the newest version of a file is kept, which is no longer the agent's.
        for (const words of [" and", " more", " words"]) yield* desk.typeAfter("Four", words);
        return { fileId: desk.at.fileId, runId: agent.runId };
      }).pipe(Effect.provide(makeStudioHarness(roots).layer));
      yield* Effect.gen(function* () {
        yield* (yield* StudioStore).openScope(scopeA);
        const desk = yield* deskAt(fileId);
        assert.strictEqual(yield* desk.wordsOf(runId), "changed 1 paragraph and removed 1");
        assert.isFalse((yield* desk.runs)[0]?.isClosed);
        const touched = yield* desk.store.listActiveLibraryFilesTouchedByRuns(scopeA, [runId]);
        assert.deepStrictEqual(
          touched.map(({ file }) => file.fileId),
          [fileId],
        );
        assert.strictEqual(yield* desk.undoneWords(runId), "Put back 2 paragraphs.");
        assert.deepStrictEqual(yield* desk.markdown, [
          "One",
          "Two",
          "Three",
          "Four and more words",
        ]);
      }).pipe(Effect.provide(makeStudioHarness(roots).layer));
    }),
  );

  it.effect("goes with the thread, and with the doc", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const [first, second] = [yield* desk.startRun(), yield* desk.startRun()];
        yield* first.remove("One");
        yield* second.remove("Two");
        yield* first.finish;
        yield* second.finish;
        yield* desk.store.deleteChat(scopeA, second.chatId);
        assert.deepStrictEqual(
          (yield* desk.runs).map(({ runId }) => runId),
          [first.runId],
        );
        assert.strictEqual((yield* desk.undo(second.runId)).ok, false);
        yield* desk.store.deleteLibraryFile(scopeA, desk.at.fileId);
        const left = yield* desk.store.listDocRuns(scopeA, desk.at.fileId);
        assert.deepStrictEqual(left.records, []);
      }),
    ),
  );

  it.effect("keeps only so many runs, the newest, and never drops one at work", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const desk = yield* deskAt(yield* madeDoc(plan));
        const working = yield* desk.startRun();
        yield* working.rewrite("One", "0");
        const oldest = yield* desk.startRun();
        yield* oldest.rewrite("Two", "00");
        yield* oldest.finish;
        // As many more as fit, without a version of the doc for each.
        for (let made = 0; made < studioMaxDocRunRecords - 1; made += 1) {
          const { runId, finish } = yield* desk.startRun();
          yield* finish;
          inDatabase(desk, (db) =>
            db
              .prepare(
                `INSERT INTO doc_run_changes (run_id, file_id, calls_json, size_bytes, changed_at)
                 VALUES (?, ?, '[]', 2, ?)`,
              )
              .run(runId, desk.at.fileId, new Date().toISOString()),
          );
        }
        const last = yield* desk.startRun();
        yield* last.rewrite("Three", "000");
        const { records } = yield* desk.store.listDocRuns(scopeA, desk.at.fileId);
        const kept = records.map(({ run }) => run.runId);
        // The one at work is kept over the limit.
        assert.strictEqual(kept.length, studioMaxDocRunRecords + 1);
        assert.strictEqual(kept[0], last.runId);
        assert.include(kept, working.runId);
        assert.notInclude(kept, oldest.runId);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("says so, and offers no Undo, when one run changed more than is kept", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const desk = yield* deskAt(yield* madeDoc(plan));
        const agent = yield* desk.startRun();
        yield* agent.rewrite("One", "First");
        inDatabase(desk, (db) =>
          db.prepare("UPDATE doc_run_changes SET size_bytes = ?").run(studioMaxDocRunBytes),
        );
        yield* agent.rewrite("Two", "Second");
        yield* agent.rewrite("Three", "Third");
        const { records } = yield* desk.store.listDocRuns(scopeA, desk.at.fileId);
        assert.deepStrictEqual(records[0]?.calls, []);
        assert.strictEqual(yield* desk.wordsOf(agent.runId), "changed much of this doc");
        yield* agent.finish;
        assert.isFalse((yield* desk.undo(agent.runId)).ok);
        assert.deepStrictEqual(yield* desk.markdown, ["First", "Second", "Third", "Four"]);
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});

describe("taking back what a run changed", () => {
  it.effect("puts back what nobody edited since, and shows the rest with its old wording", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        // Typed before the agent came: no part of what it did.
        yield* desk.typeAfter("Four", " typed before");
        const agent = yield* desk.startRun();
        yield* agent.rewrite("One", "First");
        yield* agent.remove("Two");
        yield* agent.rewrite("Three", "Third");
        yield* agent.patch({ op: "set_title", title: "Renamed" });
        yield* agent.finish;
        yield* desk.typeAfter("Third", " and mine");
        assert.strictEqual(
          yield* desk.undoneWords(agent.runId),
          "Put back 2 paragraphs and the doc’s name. You edited 1 since, so it stays as you left it.",
        );
        assert.deepStrictEqual(yield* desk.markdown, [
          "One",
          "Two",
          "Third and mine",
          "Four typed before",
        ]);
        const { document, file, version } = yield* desk.load;
        assert.strictEqual(document.title, "Plan");
        assert.strictEqual(file.displayName, "Plan.doc.json");
        const [run] = yield* desk.runs;
        assert.deepStrictEqual(run?.marks, []);
        assert.strictEqual(run?.undone?.marks.length, 1);
        assert.strictEqual(run?.undone?.marks[0]?.blockId, yield* desk.idOf("Third"));
        assert.include(JSON.stringify(run?.undone?.marks[0]?.before), '"Three"');
        // Asked again, by another window maybe, it does nothing more.
        const again = yield* desk.undo(agent.runId);
        assert.deepStrictEqual(ok(again), run?.undone);
        assert.strictEqual((yield* desk.load).version.versionNumber, version.versionNumber);
        // It is a version like any other.
        const history = yield* agent.ask({ operation: "history_list" });
        if (!history.ok || !("checkpoints" in history.data)) throw new Error("no history");
        assert.strictEqual(history.data.checkpoints[0]?.summary, "Took back the agent's changes");
      }),
    ),
  );

  it.effect("saves no version when all of it stays, and remembers that it was asked", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        yield* agent.rewrite("One", "First");
        yield* agent.finish;
        yield* desk.typeAfter("First", " of mine");
        const before = (yield* desk.load).version.versionNumber;
        assert.strictEqual(
          yield* desk.undoneWords(agent.runId),
          "You edited 1 paragraph since, so it stays as you left it.",
        );
        assert.strictEqual((yield* desk.load).version.versionNumber, before);
        assert.isNotNull((yield* desk.runs)[0]?.undone);
      }),
    ),
  );

  it.effect("says why a block nobody edited stays: its words are nowhere else", () =>
    atDesk(
      (desk) =>
        Effect.gen(function* () {
          const agent = yield* desk.startRun();
          const [first, second] = [yield* desk.idOf("unusual"), yield* desk.idOf("Plain")];
          yield* agent.patch({
            op: "replace_blocks",
            blocks: [first, second],
            markdown: "Short\n\nPlain and unusual",
          });
          yield* agent.finish;
          yield* desk.typeAfter("Short", " of mine");
          assert.strictEqual(
            yield* desk.undoneWords(agent.runId),
            "You edited 1 paragraph since, so it stays as you left it. 1 more stays, because it holds something that is nowhere else now.",
          );
          assert.deepStrictEqual(yield* desk.markdown, ["Short of mine", "Plain and unusual"]);
        }),
      "An unusual word\n\nPlain",
    ),
  );

  it.effect("tells where a block was that the person deleted since", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        yield* agent.rewrite("Two", "Second");
        yield* agent.finish;
        yield* desk.edit((fragment) => fragment.delete(1, 1));
        assert.strictEqual(
          yield* desk.undoneWords(agent.runId),
          "You edited 1 paragraph since, so it stays as you left it.",
        );
        const [mark] = (yield* desk.runs)[0]?.undone?.marks ?? [];
        assert.isNull(mark?.blockId);
        assert.deepStrictEqual(yield* desk.markdown, ["One", "Three", "Four"]);
      }),
    ),
  );

  it.effect("waits for the run to end, and merges with what is typed at that moment", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        yield* agent.rewrite("One", "First");
        const early = yield* desk.undo(agent.runId);
        assert.isTrue(!early.ok && early.message.includes("Stop it first"));
        assert.deepStrictEqual(yield* desk.markdown, ["First", "Two", "Three", "Four"]);
        yield* agent.finish;

        // An open editor holds words that Main has not heard of.
        const open = decodeYDocFromUpdate(yield* desk.stateNow);
        const last = open.getXmlFragment(docYjsFragmentName).get(3);
        const text = last instanceof Y.XmlElement ? last.get(0) : undefined;
        if (!(text instanceof Y.XmlText)) throw new Error("No text there.");
        text.insert(4, " typing");
        assert.strictEqual(yield* desk.undoneWords(agent.runId), "Put back 1 paragraph.");
        mergeIntoOpenDoc(open, yield* desk.stateNow, "saved elsewhere");
        const snapshot = Buffer.from(Y.encodeStateAsUpdate(open)).toString("base64");
        const ops = [{ op: "merge_body", body: { snapshot, formatVersion: 3 } }] as const;
        ok(yield* desk.studio.patchDocument({ ...desk.at, ops }));
        assert.deepStrictEqual(yield* desk.markdown, ["One", "Two", "Three", "Four typing"]);
      }),
    ),
  );

  it.effect("keeps two runs apart, newest first, and blames nobody for the other's change", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const [first, second] = [yield* desk.startRun(), yield* desk.startRun()];
        yield* first.rewrite("One", "First");
        yield* first.rewrite("Two", "Second");
        yield* second.rewrite("Second", "Second, better");
        yield* second.rewrite("Four", "Fourth");
        assert.deepStrictEqual(
          (yield* desk.runs).map(({ runId }) => runId),
          [second.runId, first.runId],
        );
        // One may be undone while the other still works.
        yield* first.finish;
        assert.strictEqual(
          yield* desk.undoneWords(first.runId),
          "Put back 1 paragraph. Another agent changed 1 since, so it stays.",
        );
        assert.deepStrictEqual(yield* desk.markdown, ["One", "Second, better", "Three", "Fourth"]);
        yield* second.finish;
        assert.strictEqual(yield* desk.undoneWords(second.runId), "Put back 2 paragraphs.");
        assert.deepStrictEqual(yield* desk.markdown, ["One", "Second", "Three", "Four"]);
      }),
    ),
  );
});

describe("when the doc is another one than the runs left", () => {
  it.effect("says that an agent restored a version, with nothing of it to undo", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const first = yield* desk.startRun();
        yield* first.remove("Two");
        yield* first.finish;
        const agent = yield* desk.startRun();
        const history = yield* agent.ask({ operation: "history_list" });
        if (!history.ok || !("checkpoints" in history.data)) throw new Error("no history");
        const { checkpointId } = history.data.checkpoints.at(-1)!;
        // It may only replace what it has read.
        yield* agent.ask({ operation: "read" });
        assert.isTrue((yield* agent.ask({ operation: "history_restore", checkpointId })).ok);
        assert.deepStrictEqual(yield* desk.markdown, ["One", "Two", "Three", "Four"]);
        // "Two" is back already: undoing the first run would put it in twice.
        assert.deepStrictEqual(
          (yield* desk.runs).map(({ runId, limit }) => [runId, limit]),
          [[agent.runId, "restored"]],
        );
        yield* agent.rewrite("One", "First");
        yield* agent.finish;
        assert.strictEqual(
          yield* desk.wordsOf(agent.runId),
          "restored an earlier version and changed 1 paragraph",
        );
        assert.isFalse((yield* desk.undo(agent.runId)).ok);
        assert.deepStrictEqual(yield* desk.markdown, ["First", "Two", "Three", "Four"]);
      }),
    ),
  );

  it.effect("forgets what runs changed once another app wrote the file", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const desk = yield* deskAt(yield* madeDoc(plan));
        const [done, working] = [yield* desk.startRun(), yield* desk.startRun()];
        yield* done.remove("One");
        yield* done.finish;
        yield* working.remove("Two");
        const { file, document } = yield* desk.load;
        const directories = yield* StudioDirectories;
        const live = path.join(directories.scopeDir(scopeA), ...file.storagePath.split("/"));
        const snapshot = Buffer.from(markdownToDoc("Else")!.update).toString("base64");
        writeFileSync(live, JSON.stringify({ ...document, body: { snapshot, formatVersion: 3 } }));
        assert.deepStrictEqual(yield* desk.markdown, ["Else"]);
        assert.deepStrictEqual(
          (yield* desk.runs).map(({ runId, isActive, marks }) => [runId, isActive, marks]),
          [[working.runId, true, []]],
        );
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});

describe("publishing a doc agents work on", () => {
  it.effect("sends the version that was shown, without marks, or none", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        yield* agent.rewrite("One", "First");
        const { readSource } = makeStudioSourceDeps(desk.studio, desk.store);
        const { version } = yield* desk.load;
        const read = (sha256: string) => readSource(desk.at.fileId, scopeA, sha256);
        const shown = yield* read(version.sha256);
        if (!shown.ok) throw new Error(shown.message);
        const sent = JSON.stringify(shown.envelope);
        for (const ours of [agent.runId, "doc_run", "marks"]) assert.notInclude(sent, ours);
        const state = Buffer.from(studioDocBodyOf(shown.envelope.body)!.snapshot, "base64");
        assert.notInclude(
          decodeYDocFromUpdate(new Uint8Array(state)).getXmlFragment(docYjsFragmentName).toJSON(),
          "One",
        );
        yield* agent.remove("Two");
        assert.include(yield* read(version.sha256), { ok: false, reason: "changed" });
      }),
    ),
  );
});
