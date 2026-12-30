import { assert, describe, it } from "@effect/vitest";
import { decodeYDocFromUpdate, docYjsFragmentName } from "@zeke/doc-format";
import { mergeIntoOpenDoc } from "@zeke/doc-format/docMerge";
import { markdownToDoc } from "@zeke/doc-format/markdown";
import { shownStudioDocChanges } from "@zeke/doc-format/studioDocAgents";
import { studioDocBodyOf } from "@zeke/shared/studioDocs";
import { Effect } from "effect";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach } from "vitest";
import * as Y from "yjs";
import {
  studioMaxDocRunBytes,
  studioMaxDocRunRecords,
} from "../src/main/studio/store/studioDocRunOps.ts";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { makeStudioSourceDeps } from "../src/main/studio/studioPublish.ts";
import { makeTestDocumentOps } from "./studioCheckpointTestHelpers.ts";
import { cleanupTempDirs, makeBaseTarget, makeTempDir } from "./studioRunnerTestHelpers.ts";
import { atDesk, type Desk, deskAt, madeDoc, ok, plan } from "./studioDocRunDesk.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

/**
 * What agents changed in a private doc: kept with each version, told to the
 * person, and taken back but for what changed again since.
 */

afterEach(cleanupTempDirs);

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
        const calls = (yield* desk.store.listDocRunCalls(scopeA, desk.at.fileId)).get(agent.runId);
        assert.strictEqual(calls?.length, 1);
        assert.strictEqual(yield* desk.wordsOf(agent.runId), "added 1 paragraph");
      }),
    ),
  );

  it.effect("lists the runs without reading a call, which only Undo needs", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const [first, second] = [yield* desk.startRun(), yield* desk.startRun()];
        yield* first.rewrite("One", "First");
        yield* second.remove("Two");
        yield* second.finish;
        ok(yield* desk.studio.closeDocRun({ ...desk.at, runId: second.runId }));
        const before = yield* desk.runs;
        assert.deepStrictEqual(
          before.map(({ marks }) => marks.length),
          [0, 1],
        );
        inDatabase(desk, (db) => db.exec("UPDATE doc_run_changes SET calls_json = 'unread'"));
        assert.deepStrictEqual(yield* desk.runs, before);
        yield* first.finish;
        assert.include(yield* desk.undo(first.runId), { ok: false, error: "storage_error" });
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
        const nothing = JSON.stringify(shownStudioDocChanges([]).summary);
        // As many more as fit, without a version of the doc for each.
        for (let made = 0; made < studioMaxDocRunRecords - 1; made += 1) {
          const { runId, finish } = yield* desk.startRun();
          yield* finish;
          inDatabase(desk, (db) =>
            db
              .prepare(
                `INSERT INTO doc_run_changes
                   (run_id, file_id, changed_at, summary_json, calls_json, marks_json, size_bytes)
                 VALUES (?, ?, ?, ?, '[]', '[]', 2)`,
              )
              .run(runId, desk.at.fileId, new Date().toISOString(), nothing),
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
        const calls = (yield* desk.store.listDocRunCalls(scopeA, desk.at.fileId)).get(agent.runId);
        assert.deepStrictEqual(calls, []);
        assert.deepStrictEqual((yield* desk.runs)[0]?.marks, []);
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

  it.effect("says that it failed when that could not be kept, as Undo is still offered then", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        yield* agent.rewrite("One", "First");
        yield* agent.finish;
        yield* desk.typeAfter("First", " of mine");
        const refuse = (sql: string) => inDatabase(desk, (db) => db.exec(sql));
        refuse(`CREATE TRIGGER full BEFORE UPDATE ON doc_run_changes
                BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
        assert.include(yield* desk.undo(agent.runId), { ok: false, error: "storage_error" });
        assert.isNull((yield* desk.runs)[0]?.undone);
        refuse("DROP TRIGGER full");
        assert.isTrue((yield* desk.undo(agent.runId)).ok);
        assert.isNotNull((yield* desk.runs)[0]?.undone);
      }),
    ),
  );

  it.effect("says of what the run only added that it is gone again", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const a = yield* desk.startRun();
        yield* a.add("New");
        yield* a.finish;
        assert.strictEqual(yield* desk.undoneWords(a.runId), "Removed 1 added paragraph.");
        const b = yield* desk.startRun();
        yield* b.add("Newer");
        yield* b.remove("Two");
        yield* b.finish;
        assert.strictEqual(
          yield* desk.undoneWords(b.runId),
          "Put back 1 paragraph and removed 1 that was added.",
        );
        assert.deepStrictEqual(yield* desk.markdown, ["One", "Two", "Three", "Four"]);
      }),
    ),
  );

  it.effect("says why a block nobody edited stays: its words are nowhere else", () =>
    atDesk(
      (desk) =>
        Effect.gen(function* () {
          const agent = yield* desk.startRun();
          yield* agent.rewrite("Plain", "Plain. An unusual word");
          const [first] = yield* desk.markdown;
          yield* agent.rewrite(first!, "Short");
          yield* agent.finish;
          yield* desk.typeAfter("Short", " of mine");
          assert.strictEqual(
            yield* desk.undoneWords(agent.runId),
            "You edited 1 paragraph since, so it stays as you left it. 1 more stays, because it holds something that is nowhere else now.",
          );
          assert.deepStrictEqual(yield* desk.markdown, ["Short of mine", "Plain. An unusual word"]);
        }),
      "An unusual word\n\nPlain",
    ),
  );

  it.effect("leaves a removed block out whose words are in one that stays", () =>
    atDesk(
      (desk) =>
        Effect.gen(function* () {
          const agent = yield* desk.startRun();
          const [first, second] = [yield* desk.idOf("Launch"), yield* desk.idOf("Ask")];
          yield* agent.patch({
            op: "replace_blocks",
            blocks: [first, second],
            markdown: "Launch the page. Ask two customers.",
          });
          yield* agent.finish;
          yield* desk.typeAfter("Launch", " On Monday.");
          assert.strictEqual(
            yield* desk.undoneWords(agent.runId),
            "You edited 1 paragraph since, so it stays as you left it. 1 more is not put back, because its earlier words are still in the doc.",
          );
          assert.deepStrictEqual(yield* desk.markdown, [
            "Launch the page. Ask two customers. On Monday.",
          ]);
          assert.lengthOf((yield* desk.runs)[0]?.undone?.marks ?? [], 2);
        }),
      "Launch the page.\n\nAsk two customers.",
    ),
  );

  it.effect("says the same of a rewritten block that lost a sentence to one that stays", () =>
    atDesk(
      (desk) =>
        Effect.gen(function* () {
          const agent = yield* desk.startRun();
          const [launch, ask] = [yield* desk.idOf("Launch"), yield* desk.idOf("Ask")];
          yield* agent.patch(
            { op: "replace_blocks", blocks: [launch], markdown: "Launch the page." },
            {
              op: "replace_blocks",
              blocks: [ask],
              markdown: "Ask two customers. Then tell the whole team.",
            },
          );
          yield* agent.finish;
          yield* desk.typeAfter("Ask", " On Monday.");
          assert.strictEqual(
            yield* desk.undoneWords(agent.runId),
            "You edited 1 paragraph since, so it stays as you left it. 1 more is not put back, because its earlier words are still in the doc.",
          );
          assert.deepStrictEqual(yield* desk.markdown, [
            "Launch the page.",
            "Ask two customers. Then tell the whole team. On Monday.",
          ]);
        }),
      "Launch the page. Then tell the whole team.\n\nAsk two customers.",
    ),
  );

  it.effect("puts back two of a plan's three changes when the person edited the third", () => {
    const guide =
      "Publish the guide to approval-controlled agents. It answers the question we get most from larger teams.";
    const quotes = "Ask two customers for a quote each.";
    const compare = "Publish Pricing and fit, and update the comparison table.";
    return atDesk(
      (desk) =>
        Effect.gen(function* () {
          const agent = yield* desk.startRun();
          yield* agent.rewrite(
            guide,
            "Launch week for the new pricing. Publish Pricing and fit on Monday, with the comparison table at the top.",
          );
          yield* agent.remove(quotes);
          yield* agent.rewrite(
            compare,
            "Publish the guide to approval-controlled agents, moved here from week 2.",
          );
          yield* agent.finish;
          assert.strictEqual(
            yield* desk.wordsOf(agent.runId),
            "changed 2 paragraphs and removed 1",
          );
          yield* desk.typeAfter("moved here", " Ask Priya to review it first.");
          assert.strictEqual(
            yield* desk.undoneWords(agent.runId),
            "Put back 2 paragraphs. You edited 1 since, so it stays as you left it.",
          );
          assert.deepStrictEqual((yield* desk.markdown).slice(0, 2), [guide, quotes]);
        }),
      [guide, quotes, compare].join("\n\n"),
    );
  });

  for (const [made, text] of [
    ["a heading", "## Second"],
    ["a list", "- Second"],
    ["two blocks", "Second\n\nMore"],
    ["other words", "Second, better"],
    ["nothing", null],
  ] as const) {
    it.effect(`can go on with the older run once a newer that made ${made} is undone`, () =>
      atDesk((desk) =>
        Effect.gen(function* () {
          const older = yield* desk.startRun();
          yield* older.rewrite("Two", "Second");
          yield* older.remove("Three");
          yield* older.finish;
          const newer = yield* desk.startRun();
          yield* text === null ? newer.remove("Second") : newer.rewrite("Second", text);
          yield* newer.finish;
          yield* desk.undo(newer.runId);
          assert.deepStrictEqual(yield* desk.markdown, ["One", "Second", "Four"]);

          const second = yield* desk.idOf("Second");
          const marks = (yield* desk.runs).find(({ runId }) => runId === older.runId)?.marks;
          assert.strictEqual(marks?.[0]?.blockId, second);
          assert.strictEqual(marks?.[1]?.above[0], second);
          // An agent after that is told apart by the new id too.
          const last = yield* desk.startRun();
          yield* last.rewrite("Second", "Last");
          assert.strictEqual(
            yield* desk.undoneWords(older.runId),
            "Put back 1 paragraph. Another agent changed 1 since, so it stays.",
          );
          assert.deepStrictEqual(yield* desk.markdown, ["One", "Last", "Three", "Four"]);
          yield* last.finish;
          yield* desk.undo(last.runId);
          // What the older run's Undo left is found again as well.
          const kept = (yield* desk.runs).find(({ runId }) => runId === older.runId)?.undone;
          assert.strictEqual(kept?.marks[0]?.blockId, yield* desk.idOf("Second"));
        }),
      ),
    );

    it.effect(`takes all back, the newer first, that made ${made}`, () =>
      atDesk((desk) =>
        Effect.gen(function* () {
          const older = yield* desk.startRun();
          yield* older.rewrite("Two", "Second");
          yield* older.finish;
          const newer = yield* desk.startRun();
          yield* text === null ? newer.remove("Second") : newer.rewrite("Second", text);
          yield* newer.finish;
          yield* desk.undo(newer.runId);
          assert.strictEqual(yield* desk.undoneWords(older.runId), "Put back 1 paragraph.");
          assert.deepStrictEqual(yield* desk.markdown, ["One", "Two", "Three", "Four"]);
        }),
      ),
    );
  }

  it.effect("puts blocks back in their order whichever of two runs is undone first", () =>
    atDesk(
      (desk) =>
        Effect.gen(function* () {
          const [older, newer] = [yield* desk.startRun(), yield* desk.startRun()];
          yield* older.remove("P6");
          const [p5, p7] = [yield* desk.idOf("P5"), yield* desk.idOf("P7")];
          yield* newer.patch({ op: "delete_blocks", blocks: [p5, p7] });
          yield* older.finish;
          yield* newer.finish;
          yield* desk.undo(older.runId);
          assert.deepStrictEqual(yield* desk.markdown, ["P4", "P6", "P8"]);
          // The notes of what is still gone are on either side of what is back.
          const p6 = yield* desk.idOf("P6");
          const marks = (yield* desk.runs).find(({ runId }) => runId === newer.runId)?.marks;
          assert.deepStrictEqual(
            marks?.map(({ above, below }) => [above[0], below[0]]),
            [
              [yield* desk.idOf("P4"), p6],
              [p6, yield* desk.idOf("P8")],
            ],
          );
          yield* desk.undo(newer.runId);
          assert.deepStrictEqual(yield* desk.markdown, ["P4", "P5", "P6", "P7", "P8"]);
        }),
      "P4\n\nP5\n\nP6\n\nP7\n\nP8",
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

describe("who changed a block since", () => {
  it.effect("goes by the block, not by which run was last at work", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const [a, b] = [yield* desk.startRun(), yield* desk.startRun()];
        yield* a.rewrite("One", "First");
        yield* b.rewrite("First", "First by B");
        yield* b.rewrite("Two", "Second by B");
        yield* a.rewrite("Second by B", "Second by A");
        yield* a.rewrite("Three", "Third");
        yield* b.rewrite("Four", "Fourth");
        yield* a.finish;
        // B was at this one before A, and only the person since.
        yield* desk.typeAfter("Second by A", " mine");
        assert.strictEqual(
          yield* desk.undoneWords(a.runId),
          "Put back 1 paragraph. You edited 1 since, so it stays as you left it. Another agent changed 1 since, so it stays.",
        );
        assert.deepStrictEqual(yield* desk.markdown, [
          "First by B",
          "Second by A mine",
          "Three",
          "Fourth",
        ]);
      }),
    ),
  );

  it.effect("is the person when they edited it between two calls of the run", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        yield* agent.rewrite("Two", "Second");
        yield* desk.typeAfter("Second", " mine");
        yield* agent.remove("Second mine");
        yield* agent.finish;
        assert.strictEqual(
          yield* desk.undoneWords(agent.runId),
          "You edited 1 paragraph since, so it stays as you left it.",
        );
        assert.deepStrictEqual(yield* desk.markdown, ["One", "Second mine", "Three", "Four"]);
      }),
    ),
  );

  it.effect("offers the person's own words of that moment, once Undo leaves them out", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        yield* agent.add("Draft");
        yield* agent.rewrite("Two", "Second");
        yield* desk.typeAfter("Second", " mine");
        yield* desk.typeAfter("Draft", " of mine");
        yield* agent.rewrite("Second mine", "Third version");
        yield* agent.remove("Draft of mine");
        // The draft was there for the person by then, with words of theirs.
        assert.strictEqual(yield* desk.wordsOf(agent.runId), "changed 1 paragraph and removed 1");
        const before = (yield* desk.runs)[0]?.marks.map((mark) => JSON.stringify(mark.before));
        assert.isTrue(before?.some((words) => words.includes("Second mine")));
        assert.isTrue(before?.some((words) => words.includes("Draft of mine")));
        yield* agent.finish;
        yield* desk.typeAfter("Third version", ", edited");
        yield* desk.undo(agent.runId);
        assert.deepStrictEqual(yield* desk.markdown, [
          "Draft of mine",
          "One",
          "Third version, edited",
          "Three",
          "Four",
        ]);
        const kept = (yield* desk.runs)[0]?.undone?.marks.map(({ before: words }) => words);
        assert.include(JSON.stringify(kept), "Second mine");
      }),
    ),
  );

  it.effect("is the person when they edited it beside an agent, before or after", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const a = yield* desk.startRun();
        yield* a.rewrite("One", "First");
        yield* a.rewrite("Two", "Second");
        yield* a.finish;
        yield* desk.typeAfter("First", " mine");
        const b = yield* desk.startRun();
        yield* b.rewrite("First mine", "First by B");
        yield* b.rewrite("Second", "## Second by B");
        yield* desk.typeAfter("Second by B", " and mine");
        assert.strictEqual(
          yield* desk.undoneWords(a.runId),
          "You edited 2 paragraphs since, so they stay as you left them.",
        );
      }),
    ),
  );

  it.effect(
    "is still known once the other thread is deleted, and nothing of its words is kept",
    () =>
      atDesk((desk) =>
        Effect.gen(function* () {
          const a = yield* desk.startRun();
          yield* a.rewrite("One", "First");
          yield* a.rewrite("Two", "Second");
          yield* a.finish;
          const b = yield* desk.startRun();
          yield* b.rewrite("First", "Secret words");
          yield* b.remove("Second");
          yield* b.finish;
          yield* desk.store.deleteChat(scopeA, b.chatId);
          inDatabase(desk, (db) => {
            const left = JSON.stringify([
              db.prepare("SELECT * FROM doc_call_traces").all(),
              db.prepare("SELECT * FROM doc_run_changes").all(),
            ]);
            assert.include(left, b.runId);
            assert.notInclude(left, "Secret");
          });
          assert.strictEqual(
            yield* desk.undoneWords(a.runId),
            "Another agent changed 2 paragraphs since, so they stay.",
          );
        }),
      ),
  );

  it.effect("forgets an agent that was undone meanwhile", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const [a, b, c] = [yield* desk.startRun(), yield* desk.startRun(), yield* desk.startRun()];
        yield* a.rewrite("One", "First");
        yield* b.rewrite("First", "First by B");
        yield* b.finish;
        assert.strictEqual(yield* desk.undoneWords(b.runId), "Put back 1 paragraph.");
        yield* c.rewrite("First", "First by C");
        yield* a.finish;
        assert.strictEqual(
          yield* desk.undoneWords(a.runId),
          "Another agent changed 1 paragraph since, so it stays.",
        );
      }),
    ),
  );

  it.effect("is not said when it is not known", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const a = yield* desk.startRun();
        yield* a.rewrite("One", "First");
        yield* a.finish;
        inDatabase(desk, (db) => db.exec("DELETE FROM doc_call_traces"));
        yield* desk.typeAfter("First", " mine");
        assert.strictEqual(
          yield* desk.undoneWords(a.runId),
          "1 paragraph changed since, so it stays.",
        );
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
        // It may only replace what it has read, and hears which blocks it has not.
        const refused = yield* agent.ask({ operation: "history_restore", checkpointId });
        assert.include(refused, { ok: false, error: "version_conflict" });
        assert.include(JSON.stringify(refused), "Three");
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
    atDesk((desk) =>
      Effect.gen(function* () {
        const [done, working] = [yield* desk.startRun(), yield* desk.startRun()];
        yield* done.remove("One");
        yield* done.finish;
        yield* working.remove("Two");
        const { document } = yield* desk.load;
        const snapshot = Buffer.from(markdownToDoc("Else")!.update).toString("base64");
        const body = { snapshot, formatVersion: 3 };
        (yield* desk.liveFile).write(JSON.stringify({ ...document, body }));
        assert.deepStrictEqual(yield* desk.markdown, ["Else"]);
        assert.deepStrictEqual(
          (yield* desk.runs).map(({ runId, isActive, marks }) => [runId, isActive, marks]),
          [[working.runId, true, []]],
        );
      }),
    ),
  );

  it.effect(
    "undoes nothing once another app put an earlier file back, though none heard of it",
    () =>
      atDesk((desk) =>
        Effect.gen(function* () {
          const live = yield* desk.liveFile;
          const earlier = live.read();
          const agent = yield* desk.startRun();
          yield* agent.remove("One");
          yield* agent.finish;
          live.write(earlier);
          const answer = yield* desk.undo(agent.runId);
          assert.include(answer, { ok: false, error: "not_found" });
          assert.deepStrictEqual(yield* desk.markdown, ["One", "Two", "Three", "Four"]);
          assert.deepStrictEqual(yield* desk.runs, []);
        }),
      ),
  );

  for (const moment of ["listDocTraces", "ensurePreviewsDir"] as const) {
    it.effect(`undoes nothing when the earlier file comes back meanwhile (${moment})`, () =>
      atDesk((desk) =>
        Effect.gen(function* () {
          const live = yield* desk.liveFile;
          const earlier = live.read();
          const agent = yield* desk.startRun();
          yield* agent.remove("One");
          yield* agent.finish;
          let isBack = false;
          /** Has the other app write just before `work`. */
          const after =
            <Args extends ReadonlyArray<unknown>, A, E>(
              work: (...args: Args) => Effect.Effect<A, E>,
            ) =>
            (...args: Args) =>
              Effect.suspend(() => {
                if (!isBack) live.write(earlier);
                isBack = true;
                return work(...args);
              });
          const { store, directories } = desk;
          const docOps = makeTestDocumentOps(
            moment === "listDocTraces"
              ? { ...store, listDocTraces: after(store.listDocTraces) }
              : store,
            moment === "ensurePreviewsDir"
              ? { ...directories, ensurePreviewsDir: after(directories.ensurePreviewsDir) }
              : directories,
          );
          const request = { ...desk.at, runId: agent.runId };
          const answer = yield* docOps.undoDocRun({ scope: scopeA }, request);
          assert.isTrue(isBack);
          assert.include(answer, { ok: false, error: "storage_error" });
          assert.deepStrictEqual(yield* desk.markdown, ["One", "Two", "Three", "Four"]);
          assert.include(yield* desk.undo(agent.runId), { ok: false, error: "not_found" });
        }),
      ),
    );
  }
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
