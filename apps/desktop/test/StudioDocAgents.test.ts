import { assert, describe, it } from "@effect/vitest";
import { decodeYDocFromUpdate, docYjsFragmentName } from "@zeke/doc-format";
import { mergeIntoOpenDoc } from "@zeke/doc-format/docMerge";
import { markdownToDoc } from "@zeke/doc-format/markdown";
import {
  type StudioChat,
  type StudioDocumentAssetRef,
  type StudioDocumentOpResponse,
  StudioDocumentOpResponseSchema,
  studioPermissionModes,
  studioProviders,
} from "@zeke/shared";
import { studioDocBodyOf } from "@zeke/shared/studioDocs";
import { Effect, Schema } from "effect";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import * as Y from "yjs";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { StudioStoreIOError } from "../src/main/studio/store/studioStoreErrors.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { makeAgentViews } from "../src/main/studio/studioAgentViews.ts";
import { makeStudioDocAgents } from "../src/main/studio/studioDocAgents.ts";
import { refuseWritesOfReaders } from "../src/main/studio/studioReaderDocuments.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import type { HarnessAdapter } from "../src/runner/HarnessAdapter.ts";
import { makeTestDocumentOps } from "./studioCheckpointTestHelpers.ts";
import { cleanupTempDirs, makeBaseTarget, waitForEffect } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA, scopeB } from "./studioServiceTestHelpers.ts";

/**
 * Agents on private prose docs: what they read, the blocks they change while
 * the person types and other agents are on it too, what they are refused and
 * how they go on from there, and calls sent twice.
 */

afterEach(cleanupTempDirs);

const decodeAnswer = Schema.decodeUnknownSync(StudioDocumentOpResponseSchema);

const bodyOf = (answer: StudioDocumentOpResponse): Readonly<Record<string, unknown>> => {
  // What reaches the harness has been through the runner's wire.
  const wired = decodeAnswer(JSON.parse(JSON.stringify(answer)));
  if (!wired.ok) throw new Error(wired.message);
  if (!("document" in wired.data)) throw new Error("no document");
  return wired.data.document.body ?? {};
};
const Shown = Schema.Struct({
  id: Schema.String,
  markdown: Schema.String,
  onlyMoveOrDelete: Schema.optionalKey(Schema.Boolean),
  standsFor: Schema.optionalKey(Schema.Unknown),
});
const Written = Schema.Struct({
  id: Schema.String,
  wasId: Schema.optionalKey(Schema.String),
  start: Schema.String,
});
const decodeBody = Schema.decodeUnknownSync(
  Schema.Struct({
    blocks: Schema.optionalKey(Schema.Array(Shown)),
    changed: Schema.optionalKey(Schema.Array(Written)),
    notes: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
);
const shownIn = (answer: StudioDocumentOpResponse) => decodeBody(bodyOf(answer)).blocks ?? [];
const writtenIn = (answer: StudioDocumentOpResponse) => decodeBody(bodyOf(answer)).changed ?? [];
const notesIn = (answer: StudioDocumentOpResponse) =>
  (decodeBody(bodyOf(answer)).notes ?? []).join(" ");
const replace = (id: string | undefined, markdown: string) => ({
  op: "replace_blocks",
  blocks: [id],
  markdown,
});
const refusalOf = (answer: StudioDocumentOpResponse) => {
  if (answer.ok) throw new Error("not refused");
  const wired = decodeAnswer(JSON.parse(JSON.stringify(answer)));
  if (wired.ok) throw new Error("not refused");
  return wired;
};
const fileOf = (answer: StudioDocumentOpResponse) => {
  if (!answer.ok || !("file" in answer.data)) throw new Error(answer.ok ? "" : answer.message);
  return answer.data.file;
};

/** Private docs over a store, as an agent's runs and the person's window reach them. */
const openDesk = Effect.gen(function* () {
  const store = yield* StudioStore;
  const studio = yield* Studio;
  const directories = yield* StudioDirectories;
  const docOps = makeTestDocumentOps(store, directories);

  const startRun = (
    options: { readonly chatId?: string; readonly isActive?: () => boolean } = {},
  ) =>
    Effect.gen(function* () {
      const chatId = options.chatId ?? (yield* store.createChat(scopeA, { title: "Chat" })).chatId;
      const { run } = yield* store.startRun(scopeA, {
        chatId,
        clientRequestId: randomUUID(),
        prompt: "Write",
        target: makeBaseTarget(),
      });
      yield* store.transitionRun(scopeA, { runId: run.runId, to: "starting" });
      yield* store.transitionRun(scopeA, { runId: run.runId, to: "running" });
      const { runId } = run;
      const isActive = options.isActive;
      const ctx = {
        scope: scopeA,
        chatId,
        runId,
        caller: "agent",
        ...(isActive === undefined ? {} : { isActive }),
      } as const;
      const ask = (request: Record<string, unknown>) => docOps.execute(ctx, request);
      return {
        ctx,
        chatId,
        ask,
        read: (fileId: string, more: Record<string, unknown> = {}) =>
          ask({ operation: "read", fileId, ...more }),
        patch: (fileId: string, ...ops: ReadonlyArray<unknown>) =>
          ask({ operation: "patch", fileId, ops }),
        create: (title: string, markdown: string) =>
          ask({ operation: "create", kind: "doc", title, initialBody: { markdown } }),
        finish: store.finishRun(scopeA, { runId, status: "completed" }),
      };
    }).pipe(Effect.orDie);

  const load = (fileId: string) =>
    Effect.gen(function* () {
      const answer = yield* studio.readDocument({ expectedScope: scopeA, fileId });
      if (!answer.ok) return yield* Effect.die(new Error(answer.message));
      return answer.data;
    });
  /** A new thread's view of the doc, block by block. */
  const markdown = (fileId: string) =>
    docOps
      .execute(
        { scope: scopeA, chatId: randomUUID(), caller: "agent" },
        {
          operation: "read",
          fileId,
        },
      )
      .pipe(Effect.map((answer) => shownIn(answer).map((block) => block.markdown)));
  /** The doc as the person's window opens it, and how that window saves. */
  const openEditor = (fileId: string) =>
    Effect.gen(function* () {
      const stateNow = load(fileId).pipe(
        Effect.map(
          ({ document }) =>
            new Uint8Array(Buffer.from(studioDocBodyOf(document.body)!.snapshot, "base64")),
        ),
      );
      const ydoc = decodeYDocFromUpdate(yield* stateNow);
      return {
        /** Types `words` after the first block that holds `after`. */
        type: (after: string, words: string) => {
          for (const block of ydoc.getXmlFragment(docYjsFragmentName).toArray()) {
            const text = block instanceof Y.XmlElement ? block.get(0) : undefined;
            if (text instanceof Y.XmlText && text.toJSON().includes(after)) {
              text.insert(text.length, words);
              return;
            }
          }
          throw new Error(`Nothing holds ${after}.`);
        },
        /** Deletes the first block that holds `words`. */
        remove: (words: string) => {
          const fragment = ydoc.getXmlFragment(docYjsFragmentName);
          const at = fragment.toArray().findIndex((block) => JSON.stringify(block).includes(words));
          if (at === -1) throw new Error(`Nothing holds ${words}.`);
          fragment.delete(at, 1);
        },
        hear: stateNow.pipe(
          Effect.map((state) => {
            mergeIntoOpenDoc(ydoc, state, "saved elsewhere");
          }),
        ),
        save: Effect.gen(function* () {
          const snapshot = Buffer.from(Y.encodeStateAsUpdate(ydoc)).toString("base64");
          const saved = yield* studio.patchDocument({
            expectedScope: scopeA,
            fileId,
            expectedBaseVersionNumber: 1,
            ops: [{ op: "merge_body", body: { snapshot, formatVersion: 3 } }],
          });
          assert.isTrue(saved.ok, saved.ok ? "" : saved.message);
        }),
      };
    });
  /** Saves words typed after `after` at once. */
  const personTypes = (fileId: string, after: string, words: string) =>
    Effect.gen(function* () {
      const editor = yield* openEditor(fileId);
      editor.type(after, words);
      yield* editor.save;
    });
  const versionOf = (fileId: string) =>
    load(fileId).pipe(Effect.map(({ version }) => version.versionNumber));
  return {
    store,
    studio,
    directories,
    docOps,
    startRun,
    load,
    markdown,
    openEditor,
    personTypes,
    versionOf,
  };
});
type Desk = Effect.Success<typeof openDesk>;

const atDesk = <A, E>(test: (desk: Desk) => Effect.Effect<A, E, Studio>) =>
  Effect.gen(function* () {
    const harness = makeStudioHarness();
    return yield* Effect.gen(function* () {
      yield* (yield* StudioStore).openScope(scopeA);
      return yield* test(yield* openDesk);
    }).pipe(Effect.provide(harness.layer));
  });

const plan = "## Goals\n\nShip it\n\n- one\n- two";

describe("an agent on a private doc", () => {
  it.effect("makes one from Markdown, and goes on with the ids it is told", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        const made = yield* agent.create("Launch plan", `# Launch  Plan\n\n${plan}`);
        assert.strictEqual(fileOf(made).displayName, "Launch-plan.doc.json");
        const { fileId } = fileOf(made);
        assert.deepStrictEqual(
          writtenIn(made).map(({ start }) => start),
          ["## Goals", "Ship it", "- one"],
        );
        assert.notInclude(JSON.stringify(made), '"snapshot":');
        const [goals, ship, list] = writtenIn(made).map(({ id }) => id);

        const patched = yield* agent.patch(
          fileId,
          { op: "set_title", title: "Launch in May" },
          { op: "replace_blocks", blocks: [ship], markdown: "Ship **it**\n\n> Soon" },
          { op: "insert_blocks", after: null, markdown: "Read me first" },
          { op: "delete_blocks", blocks: [list] },
        );
        assert.deepStrictEqual(
          writtenIn(patched).map(({ start }) => start),
          ["Read me first", "Ship **it**", "> Soon"],
        );
        assert.strictEqual(writtenIn(patched)[1]?.id, ship);
        assert.strictEqual(fileOf(patched).displayName, "Launch in May.doc.json");
        assert.deepStrictEqual(yield* desk.markdown(fileId), [
          "Read me first",
          "## Goals",
          "Ship **it**",
          "> Soon",
        ]);

        // Turned into a list it is another block, whose new id is told and good at once.
        const turned = yield* agent.patch(fileId, {
          op: "replace_blocks",
          blocks: [goals],
          markdown: "- Goals",
        });
        const [block] = writtenIn(turned);
        assert.strictEqual(block?.start, "- Goals");
        assert.notStrictEqual(block?.id, goals);
        const again = yield* agent.patch(fileId, {
          op: "replace_blocks",
          blocks: [block?.id],
          markdown: "- Goals\n- More",
        });
        assert.isTrue(again.ok);
        const history = yield* agent.ask({ operation: "history_list", fileId });
        assert.isTrue(history.ok);
        if (!history.ok || !("checkpoints" in history.data)) return;
        assert.deepStrictEqual(
          history.data.checkpoints.map(({ summary }) => summary),
          ["Changed by the agent", "Created by the agent"],
        );
      }),
    ),
  );

  it.effect("may start from an empty one, and sends nothing but Markdown", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        const empty = yield* agent.ask({ operation: "create", kind: "doc", title: "Notes" });
        const [line] = writtenIn(empty);
        const { fileId } = fileOf(empty);
        yield* agent.patch(fileId, {
          op: "replace_blocks",
          blocks: [line?.id],
          markdown: "First",
        });
        assert.deepStrictEqual(yield* desk.markdown(fileId), ["First"]);

        const { document } = yield* desk.load(fileId);
        const create = { operation: "create", kind: "doc", title: "Mine" };
        const asset = { assetId: "p", libraryFileId: "elsewhere" };
        for (const more of [
          { initialBody: document.body },
          { initialBody: { markdown: "x", snapshot: "y" } },
          { initialBody: { markdown: 7 } },
          { initialBody: { markdown: "x" }, initialAssets: [asset] },
          { initialDocument: document },
          { initialBody: { markdown: "![Picture](zeke:1.2)" } },
          { initialBody: { markdown: "x" }, relativePath: "notes.txt" },
        ]) {
          assert.isFalse((yield* agent.ask({ ...create, ...more })).ok, JSON.stringify(more));
        }
        const before = yield* desk.versionOf(fileId);
        for (const op of [
          { op: "merge_body", body: document.body },
          { op: "replace_body", body: document.body },
          { op: "replace_body", body: { markdown: "x" } },
          { op: "upsert_asset", asset },
          { op: "remove_asset", assetId: "p" },
        ]) {
          const refused = refusalOf(yield* agent.patch(fileId, op));
          assert.strictEqual(refused.error, "invalid_payload");
          assert.include(refused.message, "replace_blocks");
          assert.include(refused.message, "studio_document_guide");
        }
        assert.isFalse((yield* agent.ask({ operation: "patch", fileId })).ok);
        assert.strictEqual(yield* desk.versionOf(fileId), before);
        const files = yield* desk.studio.listLibraryFiles({ expectedScope: scopeA });
        assert.strictEqual(files.ok ? files.data.length : -1, 1);
      }),
    ),
  );

  it.effect("hears in words what a doc could not take", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        const made = yield* agent.create(
          "Notes",
          "![A cat](cat.png)\n\nSee [the file](./notes.md)",
        );
        assert.include(notesIn(made), "agents can't add pictures");
        assert.include(notesIn(made), "Links that are not to a web page");
      }),
    ),
  );

  it.effect("reads it in blocks and pages, and never gets its file", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        const long = Array.from({ length: 60 }, (_, at) => `${at} ${"word ".repeat(200)}`);
        const { fileId } = fileOf(yield* agent.create("Long", long.join("\n\n")));
        const first = yield* agent.read(fileId);
        const pages = Number(bodyOf(first)["pages"]);
        assert.isAbove(pages, 1);
        const all = [...shownIn(first)];
        for (let page = 2; page <= pages; page += 1) {
          all.push(...shownIn(yield* agent.read(fileId, { page })));
        }
        assert.strictEqual(all.length, 60);
        const some = yield* agent.read(fileId, { itemIds: [all[40]?.id, "gone.1"] });
        assert.deepStrictEqual(shownIn(some), [all[40]!]);
        assert.deepStrictEqual(bodyOf(some)["notInTheDoc"], ["gone.1"]);
        assert.notInclude(JSON.stringify(first), '"snapshot":');
        for (const format of ["json", "svg"]) {
          const refused = refusalOf(yield* agent.ask({ operation: "export", fileId, format }));
          assert.include(refused.message, "studio_document_read");
        }
        const preview = refusalOf(yield* agent.ask({ operation: "preview", fileId }));
        assert.include(preview.message, "studio_document_read");
        // The person's own window still gets the doc itself.
        assert.isNotNull(studioDocBodyOf((yield* desk.load(fileId)).document.body));
      }),
    ),
  );

  it.effect("moves and deletes a picture whole, and can't rewrite or drop it unsaid", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const png = new Uint8Array(33);
        png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82]);
        png[19] = 4;
        png[23] = 4;
        const imported = yield* desk.studio.importDocImage({
          expectedScope: scopeA,
          name: "cat.png",
          bytes: png,
        });
        if (!imported.ok) throw new Error(imported.message);
        const ydoc = new Y.Doc();
        const [text, image] = [new Y.XmlElement("paragraph"), new Y.XmlElement("docImage")];
        ydoc.getXmlFragment(docYjsFragmentName).push([image, text]);
        image.setAttribute("imageId", "cat");
        image.setAttribute("alt", "A cat");
        const run = new Y.XmlText();
        text.push([run]);
        run.insert(0, "Below");
        const assets: ReadonlyArray<StudioDocumentAssetRef> = [
          { assetId: "cat", libraryFileId: imported.data.libraryFileId, mimeType: "image/png" },
        ];
        const snapshot = Buffer.from(Y.encodeStateAsUpdate(ydoc)).toString("base64");
        const created = yield* desk.studio.createDocument({
          expectedScope: scopeA,
          kind: "doc",
          title: "Cats",
          initialBody: { snapshot, formatVersion: 3 },
          initialAssets: assets,
        });
        if (!created.ok) throw new Error(created.message);
        const { fileId } = created.data.file;

        const agent = yield* desk.startRun();
        const [picture, below] = shownIn(yield* agent.read(fileId));
        assert.match(picture?.markdown ?? "", /^!\[Picture: A cat\]\(zeke:/);
        assert.isTrue(picture?.onlyMoveOrDelete);
        const rewritten = refusalOf(
          yield* agent.patch(fileId, {
            op: "replace_blocks",
            blocks: [picture?.id],
            markdown: "A dog",
          }),
        );
        assert.include(rewritten.message, "cannot be rewritten");

        const moved = yield* agent.patch(fileId, {
          op: "insert_blocks",
          after: below?.id,
          markdown: `And here:\n\n${picture?.markdown}`,
        });
        const written = writtenIn(moved).find(({ wasId }) => wasId === picture?.id);
        assert.isDefined(written);
        const { document } = yield* desk.load(fileId);
        assert.deepStrictEqual(document.assets, assets);
        assert.strictEqual((yield* desk.markdown(fileId)).length, 3);
        yield* agent.patch(fileId, { op: "delete_blocks", blocks: [written?.id] });
        assert.deepStrictEqual(yield* desk.markdown(fileId), ["Below", "And here:"]);
      }),
    ),
  );

  it.effect("changes all it asked for or nothing, and hears of each mistake", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        const made = yield* agent.create("Plan", plan);
        const { fileId } = fileOf(made);
        const [goals] = writtenIn(made).map(({ id }) => id);
        const refused = refusalOf(
          yield* agent.patch(
            fileId,
            { op: "replace_blocks", blocks: [goals], markdown: "x" },
            { op: "delete_blocks", blocks: ["1.2"] },
            { op: "insert_blocks", markdown: "x" },
          ),
        );
        assert.include(refused.message, "Nothing was changed. ops[2] (insert_blocks): ");
        const missing = refusalOf(
          yield* agent.patch(
            fileId,
            { op: "replace_blocks", blocks: [goals], markdown: "x" },
            { op: "delete_blocks", blocks: ["1.2"] },
            { op: "insert_blocks", after: "3.4", markdown: "x" },
          ),
        );
        assert.strictEqual(missing.error, "not_found");
        assert.include(missing.message, "ops[1] (delete_blocks): ");
        assert.strictEqual(missing.validationIssues?.length, 2);
        assert.strictEqual(yield* desk.versionOf(fileId), 1);
      }),
    ),
  );

  it.effect("sends each kind its own operations", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        const board = yield* agent.ask({ operation: "create", kind: "whiteboard", title: "Risks" });
        const refused = refusalOf(
          yield* agent.ask({
            operation: "patch",
            fileId: fileOf(board).fileId,
            expectedBaseVersionNumber: 1,
            ops: [{ op: "insert_blocks", after: null, markdown: "x" }],
          }),
        );
        assert.include(refused.message, "change a doc only");
      }),
    ),
  );
});

describe("what somebody else changed", () => {
  it.effect("is refused with the block as it is now, and may then be changed knowingly", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        const made = yield* agent.create("Plan", plan);
        const { fileId } = fileOf(made);
        const [, ship, list] = writtenIn(made).map(({ id }) => id);
        yield* desk.personTypes(fileId, "Ship it", " by May");

        const op = { op: "replace_blocks", blocks: [ship], markdown: "Ship it by June" };
        const refused = refusalOf(yield* agent.patch(fileId, op));
        assert.strictEqual(refused.error, "version_conflict");
        assert.include(refused.message, "changed since you read it");
        assert.deepStrictEqual(refused.blocks, [{ id: ship, markdown: "Ship it by May" }]);
        // Another block is no concern of that.
        const beside = yield* agent.patch(fileId, {
          op: "replace_blocks",
          blocks: [list],
          markdown: "- one",
        });
        assert.isTrue(beside.ok);
        assert.isFalse((yield* agent.patch(fileId, op)).ok);
        yield* agent.read(fileId, { itemIds: [ship] });
        assert.isTrue((yield* agent.patch(fileId, op)).ok);
        assert.deepStrictEqual(yield* desk.markdown(fileId), [
          "## Goals",
          "Ship it by June",
          "- one",
        ]);
      }),
    ),
  );

  it.effect("goes by what this thread read, also over an old version and in a new app", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const { fileId } = fileOf(yield* (yield* desk.startRun()).create("Plan", plan));
        const agent = yield* desk.startRun();
        const ids = shownIn(yield* (yield* desk.startRun()).read(fileId)).map(({ id }) => id);
        const title = { op: "set_title", title: "Better" };
        const renamed = refusalOf(yield* agent.patch(fileId, title));
        assert.include(renamed.message, '"Plan"');
        assert.isFalse((yield* agent.patch(fileId, title)).ok);
        yield* agent.read(fileId, { itemIds: [ids[0]] });
        assert.isTrue((yield* agent.patch(fileId, title)).ok);

        const op = { op: "delete_blocks", blocks: [ids[2]] };
        // A look at an earlier version says nothing of the doc as it is.
        yield* agent.read(fileId, { versionNumber: 1 });
        const unread = refusalOf(yield* agent.patch(fileId, op));
        assert.include(unread.message, "no record of you reading block");
        assert.deepStrictEqual(unread.blocks, [{ id: ids[2], markdown: "- one\n- two" }]);
        yield* agent.read(fileId, { itemIds: [ids[2]] });
        assert.isTrue((yield* agent.patch(fileId, op)).ok);

        // The next run of the same thread knows what the last one read.
        yield* agent.finish.pipe(Effect.orDie);
        const next = yield* desk.startRun({ chatId: agent.chatId });
        const known = yield* next.patch(fileId, { op: "set_title", title: "Best" });
        assert.isTrue(known.ok);
      }),
    ),
  );

  it.effect("shows as much of what changed as fits, and takes the rest once it is read", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const long = Array.from({ length: 8 }, (_, at) => `${at} ${"word ".repeat(1_000)}`);
        const made = yield* (yield* desk.startRun()).create("Long", long.join("\n\n"));
        const { fileId } = fileOf(made);
        const ids = writtenIn(made).map(({ id }) => id);
        const agent = yield* desk.startRun();
        const ops = ids.map((id) => ({ op: "delete_blocks", blocks: [id] }));
        const refused = refusalOf(yield* agent.patch(fileId, ...ops));
        const notShown = (refused.blocks ?? []).flatMap((block) =>
          "note" in block ? [block.id] : [],
        );
        assert.isAbove(notShown.length, 0);
        assert.isBelow(notShown.length, ids.length);
        assert.isBelow(JSON.stringify(refused.blocks).length, 30_000);
        yield* agent.read(fileId, { itemIds: ids.slice(0, 4) });
        yield* agent.read(fileId, { itemIds: ids.slice(4) });
        const answer = yield* agent.patch(fileId, ...ops);
        assert.isTrue(answer.ok, answer.ok ? "" : answer.message);
      }),
    ),
  );

  it.effect("stays with what an open editor holds unsaved, whichever is saved first", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        const made = yield* agent.create("Plan", "One\n\nTwo\n\nThree");
        const { fileId } = fileOf(made);
        const [one, two] = writtenIn(made).map(({ id }) => id);
        const editor = yield* desk.openEditor(fileId);
        editor.type("One", " typed");
        editor.type("Three", " typed");
        const ops = [
          { op: "replace_blocks", blocks: [two], markdown: "Two, better" },
          { op: "insert_blocks", after: one, markdown: "Between" },
        ];
        assert.isTrue((yield* agent.patch(fileId, ...ops)).ok);
        yield* editor.save;
        yield* editor.hear;
        const both = ["One typed", "Between", "Two, better", "Three typed"];
        assert.deepStrictEqual(yield* desk.markdown(fileId), both);
        editor.type("Between", " us");
        yield* editor.save;
        assert.deepStrictEqual((yield* desk.markdown(fileId))[1], "Between us");
      }),
    ),
  );

  it.effect("lets two threads work at once, and turns away only the second at one block", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const [first, second] = [yield* desk.startRun(), yield* desk.startRun()];
        const { fileId } = fileOf(yield* first.create("Plan", "One\n\nTwo"));
        const [one, two] = shownIn(yield* second.read(fileId)).map(({ id }) => id);
        const answers = yield* Effect.all(
          [first.patch(fileId, replace(one, "1")), second.patch(fileId, replace(two, "2"))],
          { concurrency: "unbounded" },
        );
        assert.deepStrictEqual(
          answers.map(({ ok }) => ok),
          [true, true],
        );
        const late = refusalOf(yield* second.patch(fileId, replace(one, "I")));
        assert.deepStrictEqual(late.blocks, [{ id: one, markdown: "1" }]);
        assert.deepStrictEqual(yield* desk.markdown(fileId), ["1", "2"]);
      }),
    ),
  );
});

/** A doc an agent made, and the person typed in since. */
const typedOn = (desk: Desk) =>
  Effect.gen(function* () {
    const agent = yield* desk.startRun();
    const made = yield* agent.create("Plan", "One\n\nTwo");
    const { fileId } = fileOf(made);
    const [one, two] = writtenIn(made).map(({ id }) => id);
    yield* desk.personTypes(fileId, "One", " of the person");
    return { agent, fileId, one, two };
  });

describe("calls decided before an answer came", () => {
  const kept = ["One of the person", "Two"];

  it.effect("never overwrite what the person wrote, sent at once or one after another", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const { agent, fileId, one, two } = yield* typedOn(desk);
        const patches = [
          replace(one, "Agent"),
          replace(one, "Agent"),
          replace(one, "Another"),
          { op: "delete_blocks", blocks: [one] },
          { op: "delete_blocks", blocks: [one, two] },
        ].map((op) => agent.patch(fileId, op));
        const atOnce = yield* Effect.all(patches, { concurrency: "unbounded" });
        const inTurn = yield* Effect.all(patches);
        for (const answer of [...atOnce, ...inTurn]) {
          assert.strictEqual(refusalOf(answer).error, "version_conflict");
        }
        assert.deepStrictEqual(yield* desk.markdown(fileId), kept);
      }),
    ),
  );

  it.effect("go by what was seen when they arrived, whatever is read meanwhile", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const { agent, fileId, one } = yield* typedOn(desk);
        const list = yield* agent.ask({ operation: "history_list", fileId });
        if (!list.ok || list.operation !== "history_list") throw new Error("not listed");
        const { checkpointId } = list.data.checkpoints.at(-1)!;
        const [read, patched, restored] = yield* Effect.all(
          [
            agent.read(fileId),
            agent.patch(fileId, replace(one, "Agent")),
            agent.ask({ operation: "history_restore", fileId, checkpointId }),
          ],
          { concurrency: "unbounded" },
        );
        assert.isTrue(read.ok);
        assert.strictEqual(refusalOf(patched).error, "version_conflict");
        assert.strictEqual(refusalOf(restored).error, "version_conflict");
        assert.deepStrictEqual(yield* desk.markdown(fileId), kept);
        assert.isTrue((yield* agent.patch(fileId, replace(one, "Agent"))).ok);
      }),
    ),
  );

  it.effect("never undo the person's new title after a change of a block", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const { agent, fileId, two } = yield* typedOn(desk);
        const { document } = yield* desk.load(fileId);
        const renamed = yield* desk.studio.patchDocument({
          expectedScope: scopeA,
          fileId,
          expectedBaseVersionNumber: 1,
          ops: [
            { op: "set_title", title: "The person's" },
            { op: "merge_body", body: document.body! },
          ],
        });
        assert.isTrue(renamed.ok);
        assert.isTrue((yield* agent.patch(fileId, replace(two, "2"))).ok);
        const title = { op: "set_title", title: "The agent's" };
        for (const _ of [1, 2]) {
          assert.include(refusalOf(yield* agent.patch(fileId, title)).message, "The person's");
        }
        assert.strictEqual((yield* desk.load(fileId)).document.title, "The person's");
        yield* agent.read(fileId);
        assert.isTrue((yield* agent.patch(fileId, title)).ok);
      }),
    ),
  );

  it.effect("are not helped by a create sent again", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const { agent, fileId, one } = yield* typedOn(desk);
        const again = yield* agent.create("Plan", "One\n\nTwo");
        assert.strictEqual(shownIn(again)[0]?.markdown, kept[0]);
        refusalOf(yield* agent.patch(fileId, replace(one, "Agent")));
        assert.deepStrictEqual(yield* desk.markdown(fileId), kept);
      }),
    ),
  );
});

const pointsOf = (agent: Effect.Success<ReturnType<Desk["startRun"]>>, fileId: string) =>
  agent.ask({ operation: "history_list", fileId, limit: 25 }).pipe(
    Effect.map((answer) => {
      if (!answer.ok || answer.operation !== "history_list") throw new Error("not listed");
      return answer.data.checkpoints;
    }),
  );

describe("a doc's history", () => {
  it.effect("goes back only over what the agent has read, all of it and the title", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        const { fileId } = fileOf(yield* agent.create("Plan", "One\n\nTwo"));
        const [{ checkpointId } = { checkpointId: "" }] = yield* pointsOf(agent, fileId);
        const restore = { operation: "history_restore", fileId, checkpointId };
        yield* desk.personTypes(fileId, "Two", " typed");
        for (const _ of [1, 2]) {
          const refused = refusalOf(yield* agent.ask(restore));
          assert.strictEqual(refused.error, "version_conflict");
          assert.deepStrictEqual(
            refused.blocks?.map(({ markdown }) => markdown),
            ["Two typed"],
          );
        }
        assert.deepStrictEqual(yield* desk.markdown(fileId), ["One", "Two typed"]);
        yield* agent.read(fileId);
        const restored = yield* agent.ask(restore);
        assert.isTrue(restored.ok, restored.ok ? "" : restored.message);
        assert.deepStrictEqual(yield* desk.markdown(fileId), ["One", "Two"]);
        // Another thread has read nothing of it.
        yield* desk.personTypes(fileId, "One", " typed");
        const other = refusalOf(yield* (yield* desk.startRun()).ask(restore));
        assert.include(other.message, 'The title is now "Plan"');
        assert.strictEqual(other.blocks?.length, 2);
      }),
    ),
  );

  it.effect("never brings back what the person deleted, nor their old order, unseen", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        const { fileId } = fileOf(yield* agent.create("Plan", "One\n\nTwo\n\nThree"));
        const [{ checkpointId } = { checkpointId: "" }] = yield* pointsOf(agent, fileId);
        const restore = { operation: "history_restore", fileId, checkpointId };
        const editor = yield* desk.openEditor(fileId);
        editor.remove("Two");
        yield* editor.save;
        const refused = refusalOf(yield* agent.ask(restore));
        assert.strictEqual(refused.error, "version_conflict");
        assert.include(refused.message, "added, deleted or moved");
        assert.isUndefined(refused.blocks);
        // One block of it, or its own change beside it, does not show what is gone.
        const [one] = shownIn(yield* (yield* desk.startRun()).read(fileId));
        yield* agent.read(fileId, { itemIds: [one?.id] });
        assert.isTrue((yield* agent.patch(fileId, replace(one?.id, "1"))).ok);
        refusalOf(yield* agent.ask(restore));
        assert.deepStrictEqual(yield* desk.markdown(fileId), ["1", "Three"]);

        yield* agent.read(fileId);
        assert.isTrue((yield* agent.ask(restore)).ok);
        assert.deepStrictEqual(yield* desk.markdown(fileId), ["One", "Two", "Three"]);
        // The same call sent again changes nothing, so it is no news that the doc was not read since.
        const version = yield* desk.versionOf(fileId);
        assert.isTrue((yield* agent.ask(restore)).ok);
        assert.strictEqual(yield* desk.versionOf(fileId), version);
      }),
    ),
  );

  it.effect(
    "goes back once every page was read as it is now, and over the agent's own changes",
    () =>
      atDesk((desk) =>
        Effect.gen(function* () {
          const agent = yield* desk.startRun();
          const long = Array.from({ length: 50 }, (_, at) => `${at} ${"word ".repeat(150)}`);
          const made = yield* agent.create("Long", long.join("\n\n"));
          const { fileId } = fileOf(made);
          const [first] = writtenIn(made);
          const [{ checkpointId } = { checkpointId: "" }] = yield* pointsOf(agent, fileId);
          const restore = { operation: "history_restore", fileId, checkpointId };
          yield* agent.patch(
            fileId,
            { op: "delete_blocks", blocks: [first?.id] },
            { op: "insert_blocks", after: null, markdown: "Mine" },
          );
          // It knows what it did itself.
          assert.isTrue((yield* agent.ask(restore)).ok);

          const other = yield* desk.startRun();
          const pages = Number(bodyOf(yield* other.read(fileId))["pages"]);
          assert.strictEqual(pages, 2);
          yield* other.read(fileId, { page: 2 });
          const editor = yield* desk.openEditor(fileId);
          editor.remove("49 word");
          yield* editor.save;
          yield* other.read(fileId, { page: 1 });
          // Page 2 was read with a block that is gone.
          refusalOf(yield* other.ask(restore));
          yield* other.read(fileId, { page: 2 });
          assert.isTrue((yield* other.ask(restore)).ok);
        }),
      ),
  );

  it.effect("keeps a run's point once somebody saved after it, and each of its restores", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        const made = yield* agent.create("Plan", "One\n\nTwo");
        const { fileId } = fileOf(made);
        const [, two] = writtenIn(made).map(({ id }) => id);
        const newest = pointsOf(agent, fileId).pipe(Effect.map(([point]) => point!.checkpointId));
        const restore = (checkpointId: string) =>
          Effect.gen(function* () {
            yield* agent.read(fileId);
            const answer = yield* agent.ask({ operation: "history_restore", fileId, checkpointId });
            assert.isTrue(answer.ok, answer.ok ? "" : answer.message);
          });
        yield* agent.patch(fileId, replace(two, "A"));
        const a = yield* newest;
        yield* desk.personTypes(fileId, "One", " typed");
        const b = yield* newest;
        yield* restore(a);
        const restoredA = yield* newest;
        yield* agent.patch(fileId, { op: "insert_blocks", after: null, markdown: "C" });
        const c = yield* newest;
        yield* restore(b);
        const restoredB = yield* newest;
        yield* agent.patch(fileId, { op: "insert_blocks", after: null, markdown: "D" });
        yield* agent.patch(fileId, { op: "insert_blocks", after: null, markdown: "E" });
        const points = yield* pointsOf(agent, fileId);
        assert.deepStrictEqual(
          points.slice(1, -1).map(({ checkpointId }) => checkpointId),
          [restoredB, c, restoredA, b, a],
        );
        assert.strictEqual(points.length, 7);
      }),
    ),
  );

  it.effect("keeps the person's points however often one run saves", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const first = yield* desk.startRun();
        const { fileId } = fileOf(yield* first.create("Plan", "One"));
        yield* desk.personTypes(fileId, "One", " typed");
        yield* desk.personTypes(fileId, "typed", " more");
        const agent = yield* desk.startRun();
        const before = yield* pointsOf(agent, fileId);
        for (let at = 0; at < 30; at += 1) {
          yield* agent.patch(fileId, { op: "insert_blocks", after: null, markdown: `${at}` });
        }
        const after = yield* pointsOf(agent, fileId);
        assert.deepStrictEqual(
          after.map(({ summary, isCurrent }) => [summary, isCurrent]),
          [
            ["Changed by the agent", true],
            ["Edited in Docs", false],
            ["Edited in Docs", false],
            ["Created by the agent", false],
          ],
        );
        assert.deepStrictEqual(
          after.slice(1).map((point) => point.checkpointId),
          before.map((point) => point.checkpointId),
        );

        // A restore is a point of its own, so it can be taken back within the run.
        yield* agent.read(fileId);
        const back = { operation: "history_restore", fileId };
        yield* agent.ask({ ...back, checkpointId: before[0]?.checkpointId });
        assert.deepStrictEqual(yield* desk.markdown(fileId), ["One typed more"]);
        yield* agent.read(fileId);
        const undone = yield* agent.ask({ ...back, checkpointId: after[0]?.checkpointId });
        assert.isTrue(undone.ok, undone.ok ? "" : undone.message);
        assert.strictEqual((yield* desk.markdown(fileId)).length, 31);
        assert.strictEqual((yield* pointsOf(agent, fileId)).length, 6);

        const next = yield* desk.startRun();
        yield* next.patch(fileId, { op: "insert_blocks", after: null, markdown: "Next" });
        assert.strictEqual((yield* pointsOf(next, fileId)).length, 7);
      }),
    ),
  );
});

describe("what is too much", () => {
  it.effect("is told with the way to go on: a long text in parts, a huge block left alone", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        const line = `${"word ".repeat(100).trim()}\n\n`;
        const long = refusalOf(yield* agent.create("Long", line.repeat(210)));
        assert.strictEqual(long.error, "limit_exceeded");
        assert.include(long.message, "insert_blocks after the last block");
        const made = yield* agent.create("Long", `${line.repeat(50)}${"x".repeat(60_000)}`);
        const { fileId } = fileOf(made);
        const huge = writtenIn(made).at(-1)?.id;
        const more = { op: "insert_blocks", after: huge, markdown: line.repeat(190) };
        assert.isTrue((yield* agent.patch(fileId, more)).ok);
        refusalOf(yield* agent.patch(fileId, { ...more, markdown: line.repeat(210) }));

        const other = yield* desk.startRun();
        const read = yield* other.read(fileId, { itemIds: [huge] });
        assert.isBelow(JSON.stringify(bodyOf(read)).length, 26_000);
        assert.include(JSON.stringify(bodyOf(read)), "too large to read in full");
        const op = { op: "delete_blocks", blocks: [huge] };
        const refused = refusalOf(yield* other.patch(fileId, op));
        assert.strictEqual(refused.error, "limit_exceeded");
        assert.include(refused.message, "before or after it");
        const beside = yield* other.patch(fileId, { ...more, markdown: "Beside" });
        assert.isTrue(beside.ok);
      }),
    ),
  );
});

describe("a library that can't be read", () => {
  it.effect("is no empty one: a repeated create never replaces the doc", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        const { fileId } = fileOf(yield* agent.create("Plan", "One"));
        yield* desk.personTypes(fileId, "One", " typed");
        const failing = makeTestDocumentOps(
          {
            ...desk.store,
            getLibraryFile: () =>
              Effect.fail(new StudioStoreIOError({ dbPath: "x", operation: "get" })),
          },
          desk.directories,
        );
        for (const request of [
          { operation: "create", kind: "doc", title: "Plan", initialBody: { markdown: "One" } },
          { operation: "patch", fileId, ops: [{ op: "set_title", title: "New" }] },
        ]) {
          const refused = refusalOf(yield* failing.execute(agent.ctx, request));
          assert.strictEqual(refused.error, "storage_error");
        }
        assert.deepStrictEqual(yield* desk.markdown(fileId), ["One typed"]);
        assert.strictEqual(yield* desk.versionOf(fileId), 2);
      }),
    ),
  );
});

describe("a call sent again", () => {
  it.effect("does nothing twice, also while the first is at work, unless it was undone", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        const made = yield* agent.create("Plan", "One\n\nTwo");
        const { fileId } = fileOf(made);
        const [one, two] = writtenIn(made).map(({ id }) => id);
        const insert = { op: "insert_blocks", after: one, markdown: "New" };
        const [first, second] = yield* Effect.all(
          [agent.patch(fileId, insert), agent.patch(fileId, insert)],
          { concurrency: "unbounded" },
        );
        const [added] = writtenIn(first);
        assert.deepStrictEqual(writtenIn(second), [added!]);
        assert.notStrictEqual(notesIn(first), notesIn(second));
        // Another call and the person's words come between.
        yield* agent.patch(fileId, { op: "delete_blocks", blocks: [two] });
        yield* desk.personTypes(fileId, "New", " typed");
        const third = yield* agent.patch(fileId, insert);
        assert.include(notesIn(third), "nothing was done again");
        const gone = yield* agent.patch(fileId, { op: "delete_blocks", blocks: [two] });
        assert.include(notesIn(gone), "nothing was done again");
        assert.deepStrictEqual(yield* desk.markdown(fileId), ["One", "New typed"]);

        yield* agent.read(fileId);
        yield* agent.patch(fileId, { op: "delete_blocks", blocks: [added?.id] });
        yield* agent.patch(fileId, insert);
        assert.deepStrictEqual(yield* desk.markdown(fileId), ["One", "New"]);
        // A later run may mean the same once more.
        const next = yield* desk.startRun();
        yield* next.patch(fileId, insert);
        assert.deepStrictEqual(yield* desk.markdown(fileId), ["One", "New", "New"]);
      }),
    ),
  );

  it.effect("is told it was saved, for blocks and a title it only rewrote", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        const made = yield* agent.create("Plan", "One\n\nTwo");
        const { fileId } = fileOf(made);
        const [one, two] = writtenIn(made).map(({ id }) => id);
        const twice = (...ops: ReadonlyArray<unknown>) =>
          Effect.all([agent.patch(fileId, ...ops), agent.patch(fileId, ...ops)], {
            concurrency: "unbounded",
          });
        const ops = [replace(one, "1 ![cat](cat.png)"), { op: "set_title", title: "Better" }];
        for (const calls of [ops, [{ op: "set_title", title: "Best" }], [replace(two, "2")]]) {
          const [first, second] = yield* twice(...calls);
          assert.notInclude(notesIn(first), "saved before");
          assert.include(notesIn(second), "saved before");
          assert.notInclude(notesIn(second), "read the doc before");
          assert.deepStrictEqual(writtenIn(second), writtenIn(first));
        }
        assert.strictEqual(yield* desk.versionOf(fileId), 4);
        // Its other words of the first answer arrive too, and the doc's title is the one of now.
        const [first] = ops;
        const again = yield* agent.patch(fileId, first);
        assert.include(notesIn(again), "read like this already");
        assert.deepStrictEqual(writtenIn(again), []);

        // Changed since, the same call is a new wish: refused unread, and done once read.
        yield* desk.personTypes(fileId, "2", " typed");
        const refused = refusalOf(yield* agent.patch(fileId, replace(two, "2")));
        assert.strictEqual(refused.error, "version_conflict");
        assert.match(
          refused.message,
          /^This same call was saved before, but .* Nothing was changed\./,
        );
        yield* agent.read(fileId);
        const meant = yield* agent.patch(fileId, replace(two, "2"));
        assert.strictEqual(notesIn(meant), "");
        assert.strictEqual((yield* desk.markdown(fileId))[1], "2");
      }),
    ),
  );

  it.effect("is known for as long as its run works, whatever other chats save meanwhile", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        const { fileId } = fileOf(yield* agent.create("Plan", "One"));
        const insert = { op: "insert_blocks", after: null, markdown: "New" };
        yield* agent.patch(fileId, insert);
        const other = yield* desk.startRun();
        const theirs = fileOf(yield* other.create("Other", "x")).fileId;
        for (let at = 0; at < 101; at += 1) {
          yield* other.patch(theirs, { op: "set_title", title: `${at}` });
        }
        const again = yield* agent.patch(fileId, insert);
        assert.include(notesIn(again), "nothing was done again");
        assert.deepStrictEqual(yield* desk.markdown(fileId), ["New", "One"]);
      }),
    ),
  );

  it.effect("is known also when saving failed once the doc had it", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        const { fileId } = fileOf(yield* agent.create("Plan", "One"));
        let failures = 0;
        const { store } = desk;
        // Old copies that can't be cleared away are no reason to say it was not saved.
        const cannotPrune = makeTestDocumentOps(
          {
            ...store,
            deleteLibraryFileVersions: () => {
              failures += 1;
              return Effect.fail(new StudioStoreIOError({ dbPath: "x", operation: "delete" }));
            },
          },
          desk.directories,
        );
        const patch = (words: string) => ({
          operation: "patch",
          fileId,
          ops: [{ op: "insert_blocks", after: null, markdown: words }],
        });
        for (const _ of [1, 2]) {
          const answer = yield* cannotPrune.execute(agent.ctx, patch("New"));
          assert.isTrue(answer.ok, answer.ok ? "" : answer.message);
        }
        assert.isAbove(failures, 0);
        assert.deepStrictEqual(yield* desk.markdown(fileId), ["New", "One"]);

        // Main stopped the call right after SQLite had the version.
        let isStopped = true;
        const stopped = makeTestDocumentOps(
          {
            ...store,
            recordLibraryCheckpoint: (...args) =>
              isStopped ? Effect.die(new Error("stopped")) : store.recordLibraryCheckpoint(...args),
          },
          desk.directories,
        );
        const exit = yield* Effect.exit(stopped.execute(agent.ctx, patch("Newer")));
        assert.strictEqual(exit["_tag"], "Failure");
        isStopped = false;
        const again = yield* stopped.execute(agent.ctx, patch("Newer"));
        assert.include(notesIn(again), "nothing was done again");
        assert.deepStrictEqual(yield* desk.markdown(fileId), ["Newer", "New", "One"]);
      }),
    ),
  );

  it.effect("does it once more when what it deleted is back as it was", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        const made = yield* agent.create("Plan", "One\n\nTwo");
        const { fileId } = fileOf(made);
        const [, two] = writtenIn(made).map(({ id }) => id);
        const file = path.join(
          desk.directories.scopeDir(scopeA),
          ...fileOf(made).storagePath.split("/"),
        );
        const before = readFileSync(file);
        const remove = { op: "delete_blocks", blocks: [two] };
        yield* agent.patch(fileId, remove);
        // An earlier copy of the file put in its place has the very same blocks.
        writeFileSync(file, before);
        assert.deepStrictEqual(yield* desk.markdown(fileId), ["One", "Two"]);
        const again = yield* agent.patch(fileId, remove);
        assert.isTrue(again.ok, again.ok ? "" : again.message);
        assert.notInclude(notesIn(again), "saved before");
        assert.deepStrictEqual(yield* desk.markdown(fileId), ["One"]);
      }),
    ),
  );

  it("is refused when its run changed too much since to tell, and forgotten once the run ended", () => {
    const agents = makeStudioDocAgents();
    const update = markdownToDoc("One")!.update;
    const document = {
      docId: "plan",
      metadata: {},
      schemaVersion: 1,
      kind: "doc",
      title: "Plan",
      assets: [],
      elements: [],
      charts: [],
    } as const;
    const agent = { scope: scopeA, chatId: "chat" };
    let isActive = true;
    const call = (key: string) => ({ runId: "run", key, isRunActive: () => isActive });
    const seen = agents.seenNow();
    const ops = [{ op: "insert_blocks", after: null, markdown: "New" }];
    const edit = (key: string) =>
      agents.edit(agent, "file", { document, update }, { call: call(key), ops, seen });
    const first = edit("first");
    if (!first.ok || "again" in first) throw new Error("not applied");
    const { work, changes } = first;
    const large = Array.from({ length: 10_000 }, () => work.written[0]!);
    agents.remember(call("first"), work, changes);
    agents.remember(call("second"), { ...work, written: large }, changes);
    // What it made is not in this doc, so it is meant once more.
    assert.isTrue(edit("first").ok);
    agents.remember(call("third"), { ...work, written: large }, changes);
    const refused = edit("first");
    assert.isTrue(!refused.ok && refused.message.includes("too many changes ago"));
    isActive = false;
    agents.remember({ runId: "next", key: "x", isRunActive: () => true }, work, changes);
    assert.isTrue(edit("first").ok);
    // A call that ends after its run leaves nothing behind.
    agents.remember(call("late"), work, changes);
    isActive = true;
    const late = edit("late");
    assert.isTrue(late.ok && !("again" in late));
  });

  it.effect("is told how the doc is now, not how it was", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        const made = yield* agent.create("Plan", "One");
        const { fileId } = fileOf(made);
        const [one] = writtenIn(made).map(({ id }) => id);
        const markdown = "A\n\nB ![cat](cat.png)";
        const insert = { op: "insert_blocks", after: one, markdown };
        const [a, b] = writtenIn(yield* agent.patch(fileId, insert));
        yield* agent.patch(
          fileId,
          { op: "delete_blocks", blocks: [a?.id] },
          { op: "set_title", title: "Renamed" },
        );
        const again = yield* agent.patch(fileId, insert);
        assert.deepStrictEqual(writtenIn(again), [b!]);
        assert.include(notesIn(again), "read the doc before you go on");
        assert.include(notesIn(again), "agents can't add pictures");
        assert.isTrue(again.ok && again.operation === "patch");
        if (!again.ok || again.operation !== "patch") return;
        assert.strictEqual(again.data.document.title, "Renamed");
        assert.strictEqual(again.data.version.versionNumber, 3);
      }),
    ),
  );

  it.effect("makes one doc, whose blocks it can go on with", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        const [first, second] = yield* Effect.all(
          [agent.create("Plan", plan), agent.create("Plan", plan)],
          { concurrency: "unbounded" },
        );
        const { fileId } = fileOf(first);
        assert.strictEqual(fileOf(second).fileId, fileId);
        const again = [first, second].find((answer) => notesIn(answer) !== "")!;
        assert.include(notesIn(again), "no other was made");
        assert.strictEqual(shownIn(again).length, 3);
        assert.notStrictEqual(fileOf(yield* agent.create("Plan 2", plan)).fileId, fileId);
        const next = yield* (yield* desk.startRun()).create("Plan", plan);
        assert.notStrictEqual(fileOf(next).fileId, fileId);

        yield* desk.studio.deleteLibraryFile({ expectedScope: scopeA, fileId });
        const gone = refusalOf(yield* agent.create("Plan", plan));
        assert.strictEqual(gone.error, "not_found");
        assert.include(gone.message, "change the title or the text");
        const anew = yield* agent.create("Plan (new)", plan);
        assert.strictEqual(writtenIn(anew).length, 3);
      }),
    ),
  );
});

describe("what an agent may reach", () => {
  it.effect("is its own workspace's library: no other's, no Space's and nothing deleted", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        yield* desk.store.openScope(scopeB);
        const foreign = yield* desk.docOps.execute(
          { scope: scopeB, chatId: null, caller: "agent" },
          { operation: "create", kind: "doc", title: "Theirs", initialBody: { markdown: "x" } },
        );
        const agent = yield* desk.startRun();
        const gone = fileOf(yield* agent.create("Gone", "x")).fileId;
        yield* desk.studio.deleteLibraryFile({ expectedScope: scopeA, fileId: gone });
        const spaceDocId = "0190a8f0-0000-7000-8000-000000000001";
        for (const fileId of [fileOf(foreign).fileId, "Theirs.doc.json", spaceDocId, gone]) {
          for (const request of [
            { operation: "read" },
            { operation: "patch", ops: [{ op: "set_title", title: "Mine" }] },
            {
              operation: "patch",
              expectedBaseVersionNumber: 1,
              ops: [{ op: "set_title", title: "Mine" }],
            },
            { operation: "export", format: "pdf" },
            { operation: "history_list" },
            { operation: "history_restore", checkpointId: "x" },
          ]) {
            const refused = refusalOf(yield* agent.ask({ ...request, fileId }));
            assert.strictEqual(refused.error, "not_found", `${fileId} ${request.operation}`);
          }
        }
      }),
    ),
  );

  it.effect("is for reading only in a thread that may only read", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const agent = yield* desk.startRun();
        const { fileId } = fileOf(yield* agent.create("Plan", "One"));
        const { store, docOps } = desk;
        const asReader = (request: Record<string, unknown>) =>
          refuseWritesOfReaders(
            {
              getChat: (scope, chatId) =>
                store
                  .getChat(scope, chatId)
                  .pipe(
                    Effect.map((chat): StudioChat | undefined =>
                      chat === undefined ? undefined : { ...chat, access: "read_only" },
                    ),
                  ),
            },
            { scope: scopeA, chatId: agent.chatId, request },
            docOps.execute(agent.ctx, request),
          );
        assert.isTrue((yield* asReader({ operation: "read", fileId })).ok);
        const ops = [{ op: "insert_blocks", after: null, markdown: "x" }];
        for (const request of [
          { operation: "patch", fileId, ops },
          { operation: "create", kind: "doc", title: "New" },
        ]) {
          assert.include(refusalOf(yield* asReader(request)).message, "may only read");
        }
        assert.deepStrictEqual(yield* desk.markdown(fileId), ["One"]);
      }),
    ),
  );

  it.effect("counts no answer as seen that came after its run ended", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const { fileId } = fileOf(yield* (yield* desk.startRun()).create("Plan", "One"));
        const [one] = shownIn(yield* (yield* desk.startRun()).read(fileId));
        const { store } = desk;
        let isAtWork = true;
        // The run ends while its read is on the way, after Main last looked whether it is at work.
        const docOps = makeTestDocumentOps(
          {
            ...store,
            listLibraryFileVersions: (...args) => {
              isAtWork = false;
              return store.listLibraryFileVersions(...args);
            },
          },
          desk.directories,
        );
        const { ctx } = yield* desk.startRun({ isActive: () => isAtWork });
        assert.isFalse((yield* docOps.execute(ctx, { operation: "read", fileId })).ok);
        const next = { scope: scopeA, chatId: ctx.chatId, runId: "next", caller: "agent" } as const;
        const patch = { operation: "patch", fileId, ops: [replace(one?.id, "Mine")] };
        assert.include(refusalOf(yield* docOps.execute(next, patch)).message, "no record of you");
      }),
    ),
  );

  it("counts what a chat read as seen however many docs another reads", () => {
    const views = makeAgentViews<number>();
    const mine = { scope: scopeA, chatId: "mine" };
    views.remember(mine, "file", 1);
    for (let at = 0; at < 200; at += 1) {
      views.remember({ scope: scopeA, chatId: "other" }, `${at}`, at);
    }
    assert.strictEqual(views.get(mine, "file"), 1);
    assert.isUndefined(views.get({ scope: scopeB, chatId: "mine" }, "file"));
  });

  it.effect("is nothing any more once its run ends, however far a call has come", () =>
    atDesk((desk) =>
      Effect.gen(function* () {
        const { fileId } = fileOf(yield* (yield* desk.startRun()).create("Plan", "One"));
        let left = Infinity;
        const agent = yield* desk.startRun({
          isActive: () => {
            left -= 1;
            return left >= 0;
          },
        });
        const insert = { op: "insert_blocks", after: null, markdown: "New" };
        let [checks, wasSaved] = [0, false];
        // Stopped at the first look at the run, at the second, and so on until it gets through.
        for (; !wasSaved && checks < 40; checks += 1) {
          left = checks;
          const answer = yield* agent.patch(fileId, insert);
          left = Infinity;
          wasSaved = answer.ok;
          assert.deepStrictEqual(yield* desk.markdown(fileId), wasSaved ? ["New", "One"] : ["One"]);
        }
        assert.isTrue(wasSaved);
        assert.isAbove(checks, 2);
        left = 0;
        assert.isFalse((yield* agent.create("Late", "x")).ok);
      }),
    ),
  );
});

describe("Studio's own handler of a run's calls", () => {
  it.live("goes by what the thread had seen when a call arrived", () =>
    Effect.gen(function* () {
      const answers: Array<StudioDocumentOpResponse> = [];
      const typed = Promise.withResolvers<void>();
      const adapter: HarnessAdapter = {
        ...makeFakeAdapter({ provider: "claude-code" }),
        startRun: async (input) => {
          input.emitter.emitStarted();
          const ask = (request: Record<string, unknown>) => input.documentOps!.execute(request);
          const work = async () => {
            const body = { markdown: "One" };
            const create = { operation: "create", kind: "doc", title: "Plan", initialBody: body };
            const made = await ask(create);
            answers.push(made);
            await typed.promise;
            const { fileId } = fileOf(made);
            const [one] = writtenIn(made).map(({ id }) => id);
            const patch = { operation: "patch", fileId, ops: [replace(one, "Agent")] };
            answers.push(
              ...(await Promise.all([ask({ operation: "read", fileId }), ask(patch), ask(patch)])),
            );
            input.emitter.emitTerminal({ status: "completed" });
          };
          return { cancel: async () => {}, done: work() };
        },
      };
      const harness = makeStudioHarness({ adapters: () => [adapter] });
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const chat = yield* studio.createChat({ title: "Chat" });
        if (!chat.ok) throw new Error(chat.message);
        yield* studio.startRun({
          chatId: chat.data.chatId,
          clientRequestId: randomUUID(),
          prompt: "Write",
          target: makeBaseTarget(undefined, "claude-code"),
        });
        yield* waitForEffect(() => Effect.sync(() => answers.length === 1));
        const desk = yield* openDesk;
        yield* desk.personTypes(fileOf(answers[0]!).fileId, "One", " typed");
        typed.resolve();
        yield* waitForEffect(() => Effect.sync(() => answers.length === 4));
        assert.deepStrictEqual(
          answers.map(({ ok }) => ok),
          [true, true, false, false],
        );
        assert.deepStrictEqual(yield* desk.markdown(fileOf(answers[0]!).fileId), ["One typed"]);
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});

describe("every harness", () => {
  // What each harness itself lets through is in `StudioBoardPermissions.test.ts`.
  it.live("has its runs make, read and change a doc, in every permission mode", () =>
    Effect.gen(function* () {
      const checks = [
        ...studioProviders.map((provider) => [provider, studioPermissionModes[0]] as const),
        ...studioPermissionModes.slice(1).map((mode) => [studioProviders[0], mode] as const),
      ];
      const answers: Array<StudioDocumentOpResponse> = [];
      const adapters = studioProviders.map((provider): HarnessAdapter => ({
        ...makeFakeAdapter({ provider }),
        startRun: async (input) => {
          input.emitter.emitStarted();
          const ask = async (request: Record<string, unknown>) => {
            const answer = await input.documentOps!.execute(request);
            answers.push(answer);
            return answer;
          };
          const work = async () => {
            const made = await ask({
              operation: "create",
              kind: "doc",
              title: "Report",
              initialBody: { markdown: "One" },
            });
            const { fileId } = fileOf(made);
            const [block] = shownIn(await ask({ operation: "read", fileId }));
            const ops = [{ op: "insert_blocks", after: block?.id, markdown: `By ${provider}` }];
            await ask({ operation: "patch", fileId, ops });
            input.emitter.emitTerminal({ status: "completed" });
          };
          return { cancel: async () => {}, done: work() };
        },
      }));
      const harness = makeStudioHarness({ adapters: () => adapters });
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        for (const [at, [provider, permissionMode]] of checks.entries()) {
          const chat = yield* studio.createChat({ title: "Chat" });
          if (!chat.ok) throw new Error(chat.message);
          const target = makeBaseTarget(undefined, provider);
          const started = yield* studio.startRun({
            chatId: chat.data.chatId,
            clientRequestId: randomUUID(),
            prompt: "Write a report",
            target: { ...target, options: { ...target.options, permissionMode } },
          });
          assert.isTrue(started.ok, `${provider} ${permissionMode}`);
          yield* waitForEffect(() => Effect.sync(() => answers.length === (at + 1) * 3));
          const last = answers.at(-1)!;
          assert.isTrue(last.ok, `${provider} ${permissionMode}`);
          assert.deepStrictEqual(
            writtenIn(last).map(({ start }) => start),
            [`By ${provider}`],
          );
        }
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});
