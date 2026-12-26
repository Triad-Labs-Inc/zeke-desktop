import { assert } from "@effect/vitest";
import { decodeYDocFromUpdate, docYjsFragmentName } from "@zeke/doc-format";
import { markdownToDoc } from "@zeke/doc-format/markdown";
import { readStudioDocBlocks } from "@zeke/doc-format/studioDocAgents";
import type { StudioDocumentOpResponse } from "@zeke/shared";
import { studioDocRunWords, studioDocUndoWords } from "@zeke/shared/studioDocRuns";
import { studioDocBodyOf } from "@zeke/shared/studioDocs";
import { Effect } from "effect";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import * as Y from "yjs";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { makeTestDocumentOps } from "./studioCheckpointTestHelpers.ts";
import { makeBaseTarget } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

/** A private doc in a real Studio, changed by agents' runs and by the person's window. */

export const plan = "One\n\nTwo\n\nThree\n\nFour";

export const ok = <T>(
  answer: { readonly ok: true; readonly data: T } | { readonly ok: false },
): T => {
  if (!answer.ok) throw new Error(JSON.stringify(answer));
  return answer.data;
};

/** A doc the person has, in a library that can be closed and opened again. */
export const deskAt = (fileId: string) =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    const studio = yield* Studio;
    const directories = yield* StudioDirectories;
    const docOps = makeTestDocumentOps(store, directories);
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

    /** What a run that is at work does to the doc. */
    const agentOf = ({ chatId, runId }: { readonly chatId: string; readonly runId: string }) => {
      const ctx = { scope: scopeA, chatId, runId, caller: "agent" } as const;
      const ask = (request: Record<string, unknown>) => docOps.execute(ctx, { fileId, ...request });
      const patch = (...ops: ReadonlyArray<unknown>) =>
        Effect.gen(function* () {
          yield* ask({ operation: "read" });
          const answer: StudioDocumentOpResponse = yield* ask({ operation: "patch", ops });
          assert.isTrue(answer.ok, answer.ok ? "" : answer.message);
        });
      return {
        runId,
        chatId,
        ask,
        patch,
        /** Writes `text` over the block that holds `words`. */
        rewrite: (words: string, text: string) =>
          Effect.flatMap(idOf(words), (id) =>
            patch({ op: "replace_blocks", blocks: [id], markdown: text }),
          ),
        remove: (words: string) =>
          Effect.flatMap(idOf(words), (id) => patch({ op: "delete_blocks", blocks: [id] })),
        add: (text: string) => patch({ op: "insert_blocks", after: null, markdown: text }),
        finish: store.finishRun(scopeA, { runId, status: "completed" }),
      };
    };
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
        return agentOf({ chatId, runId });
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

    /** The doc's file, as another app finds it on the disk. */
    const liveFile = Effect.map(load, ({ file }) => {
      const live = path.join(directories.scopeDir(scopeA), ...file.storagePath.split("/"));
      return {
        read: () => readFileSync(live, "utf8"),
        write: (text: string) => writeFileSync(live, text),
      };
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
      directories,
      at,
      load,
      stateNow,
      markdown,
      idOf,
      agentOf,
      startRun,
      edit,
      typeAfter,
      liveFile,
      runs,
      wordsOf,
      undo,
      undoneWords,
    };
  });
export type Desk = Effect.Success<ReturnType<typeof deskAt>>;

export const madeDoc = (markdown: string) =>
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

export const atDesk = <A, E>(
  test: (desk: Desk) => Effect.Effect<A, E, Studio | StudioStore | StudioDirectories>,
  markdown = plan,
) =>
  Effect.flatMap(Effect.flatMap(madeDoc(markdown), deskAt), test).pipe(
    Effect.provide(makeStudioHarness().layer),
  );
