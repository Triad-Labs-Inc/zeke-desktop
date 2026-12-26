import { assert, describe, it } from "@effect/vitest";
import { decodeYDocFromUpdate, docYjsFragmentName } from "@zeke/doc-format";
import { mergeIntoOpenDoc } from "@zeke/doc-format/docMerge";
import { markdownToDoc } from "@zeke/doc-format/markdown";
import {
  applyStudioDocOps,
  readStudioDocBlocks,
  type StudioDocChanges,
  takeBackStudioDocChanges,
} from "@zeke/doc-format/studioDocAgents";
import { studioDocBodyOf } from "@zeke/shared/studioDocs";
import { Effect } from "effect";
import { afterEach } from "vitest";
import * as Y from "yjs";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { makeTestDocumentOps } from "./studioCheckpointTestHelpers.ts";
import { cleanupTempDirs } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

/**
 * An agent's operations on a private doc, saved by Main's own `changeDoc`,
 * while the person's editor holds words it has not saved: the ids an agent
 * read stay good through every save, and all of it can be taken back.
 */

const bodyOf = (update: Uint8Array) => ({
  snapshot: Buffer.from(update).toString("base64"),
  formatVersion: 3,
});

const typeAt = (ydoc: Y.Doc, at: number, words: string) => {
  const block = ydoc.getXmlFragment(docYjsFragmentName).get(at);
  const text = block instanceof Y.XmlElement ? block.get(0) : undefined;
  if (!(text instanceof Y.XmlText)) throw new Error("No text run there.");
  text.insert(text.length, words);
};

describe("An agent's operations through changeDoc", () => {
  it.effect("merge with what a person types, and are taken back but for what they edited", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const docOps = makeTestDocumentOps(yield* StudioStore, yield* StudioDirectories);
        const created = yield* studio.createDocument({
          expectedScope: scopeA,
          kind: "doc",
          title: "Plan",
          initialBody: bodyOf(markdownToDoc("One\n\nTwo\n\nThree\n\n- a\n- b")!.update),
        });
        if (!created.ok) throw new Error(created.message);
        const { fileId } = created.data.file;
        const read = Effect.gen(function* () {
          const answer = yield* studio.readDocument({ expectedScope: scopeA, fileId });
          if (!answer.ok) return yield* Effect.die(new Error(answer.message));
          const { document } = answer.data;
          const update = new Uint8Array(
            Buffer.from(studioDocBodyOf(document.body)!.snapshot, "base64"),
          );
          return { title: document.title, update };
        });
        const change = (make: (now: { title: string; update: Uint8Array }) => Uint8Array) =>
          docOps.changeDoc(
            { scope: scopeA, caller: "agent" },
            {
              fileId,
              checkpointSummary: "Changed by an agent",
              change: ({ document, update }) => ({
                ok: true,
                update: make({ title: document.title, update }),
              }),
            },
          );

        const shown = readStudioDocBlocks(yield* read);
        const seen = {
          title: shown.title,
          blocks: new Map(shown.blocks.map(({ id, mark }) => [id, mark!])),
        };
        const [one, two, three, list] = shown.blocks.map(({ id }) => id);

        // Open in the editor, with words in a changed, a neighbouring and a deleted block.
        const open = decodeYDocFromUpdate((yield* read).update);
        for (const at of [0, 1, 2]) typeAt(open, at, " typed");

        const calls: Array<StudioDocChanges> = [];
        const ops = [
          { op: "replace_blocks", blocks: [one], markdown: "**One** more" },
          { op: "delete_blocks", blocks: [three] },
          { op: "replace_blocks", blocks: [list], markdown: "- a\n- b\n- c" },
        ];
        const changed = yield* change((now) => {
          const answer = applyStudioDocOps(now, ops, seen);
          if (!answer.ok) throw new Error(answer.problems[0]?.message);
          calls.push(answer.changes);
          return answer.change;
        });
        assert.isTrue(changed.ok, changed.ok ? "" : changed.message);
        const markdown = Effect.map(read, (doc) =>
          readStudioDocBlocks(doc).blocks.map((block) => block.markdown),
        );
        assert.deepStrictEqual(yield* markdown, ["**One** more", "Two", "- a\n- b\n- c"]);
        assert.deepStrictEqual(
          readStudioDocBlocks(yield* read).blocks.map(({ id }) => id),
          [one, two, list],
        );

        // The editor hears of it, and saves what it holds.
        mergeIntoOpenDoc(open, (yield* read).update, "saved elsewhere");
        const saved = yield* studio.patchDocument({
          expectedScope: scopeA,
          fileId,
          expectedBaseVersionNumber: 1,
          ops: [{ op: "merge_body", body: bodyOf(Y.encodeStateAsUpdate(open)) }],
        });
        assert.isTrue(saved.ok, saved.ok ? "" : saved.message);
        const both = yield* markdown;
        assert.strictEqual(both.length, 4);
        for (const word of ["One", "more", "typed"]) assert.include(both[0], word);
        assert.strictEqual(both[1], "Two typed");
        assert.strictEqual(both[2], "typed");

        // The person edited the first since: it stays, and all else goes back.
        const undone = yield* change((now) => {
          const back = takeBackStudioDocChanges(now, calls);
          assert.strictEqual(back.restored, 2);
          assert.deepStrictEqual(
            back.kept.map((each) => each.kind),
            ["changed"],
          );
          return back.change;
        });
        assert.isTrue(undone.ok, undone.ok ? "" : undone.message);
        const after = yield* markdown;
        assert.strictEqual(after[0], both[0]);
        assert.sameMembers(after.slice(1), ["Two typed", "Three", "typed", "- a\n- b"]);
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});
