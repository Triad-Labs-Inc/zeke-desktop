import { assert, describe, it } from "@effect/vitest";
import {
  collectDocImageIdsFromYjsUpdate,
  commentMarkAttrKey,
  decodeYDocFromUpdate,
  docYjsFragmentName,
  extractDocBlocks,
  readProseMirrorDocFromYDoc,
} from "@zeke/doc-format";
import {
  PublishToSpaceRequest,
  type StudioDocumentAssetRef,
  type StudioDocumentOpResponse,
  type StudioDocumentPatchOp,
  StudioDocumentOpResponseSchema,
  studioDocumentToolSchemas,
} from "@zeke/shared";
import { studioDocBodyOf } from "@zeke/shared/studioDocs";
import { Effect, Schema } from "effect";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import * as Y from "yjs";
import { makeSpacesApi } from "../src/main/serverApi/spacesApi.ts";
import { makeServerApiTransport } from "../src/main/serverApi/transport.ts";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { StudioDirectories } from "../src/main/studio/StudioDirectories.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { makeStudioPrivateCopier } from "../src/main/studio/studioPrivateCopy.ts";
import {
  makeStudioPublisher,
  makeStudioSourceDeps,
  type StudioPublisherDeps,
} from "../src/main/studio/studioPublish.ts";
import { buildStudioPublishSeed } from "../src/main/studio/studioPublishSeeds.ts";
import { makeFakeAdapter } from "../src/runner/FakeAdapter.ts";
import { makeTestDocumentOps } from "./studioCheckpointTestHelpers.ts";
import { cleanupTempDirs, makeBaseTarget, waitForEffect } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA, wsAId } from "./studioServiceTestHelpers.ts";

afterEach(cleanupTempDirs);

/**
 * Private prose docs in Studio (`.doc.json`): saved, reopened and restored
 * with their images, found by Studio's search by their words (never their
 * stored state), never created or edited by an agent, and published to a
 * Space and copied back with their content and images, with nothing of
 * this computer in what is sent and nothing of the Space's in the copy.
 */

/** A PNG's signature and `IHDR` chunk, `width` by `height`, and `tag` after it. */
const png = (width: number, height: number, tag = "") => {
  const bytes = new Uint8Array(33 + tag.length);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  bytes.set(new TextEncoder().encode(tag), 33);
  return bytes;
};

type Block =
  | { readonly paragraph: string }
  | { readonly heading: string }
  | { readonly image: string; readonly caption?: string };

/** A doc's state holding `blocks`, written as the editor writes them. */
const docState = (blocks: ReadonlyArray<Block>, edit?: (ydoc: Y.Doc) => void) => {
  const ydoc = new Y.Doc();
  const fragment = ydoc.getXmlFragment(docYjsFragmentName);
  for (const block of blocks) {
    if ("image" in block) {
      const image = new Y.XmlElement("docImage");
      fragment.push([image]);
      image.setAttribute("imageId", block.image);
      if (block.caption !== undefined) image.setAttribute("caption", block.caption);
      continue;
    }
    // A title line is a paragraph here: Yjs types attributes as text, a heading's level is a number.
    const element = new Y.XmlElement("paragraph");
    fragment.push([element]);
    const text = new Y.XmlText();
    element.push([text]);
    text.insert(0, "heading" in block ? block.heading : block.paragraph);
  }
  edit?.(ydoc);
  const update = Y.encodeStateAsUpdate(ydoc);
  ydoc.destroy();
  return update;
};

/** The text run of the block at `index`. */
const textAt = (fragment: Y.XmlFragment, index: number): Y.XmlText => {
  const block = fragment.get(index);
  const text = block instanceof Y.XmlElement ? block.get(0) : undefined;
  if (!(text instanceof Y.XmlText)) throw new Error("No text run there.");
  return text;
};

const bodyOf = (update: Uint8Array, formatVersion = 2) => ({
  snapshot: Buffer.from(update).toString("base64"),
  formatVersion,
});

/** The blocks' text of a base64 state. */
const textOf = (snapshot: string) => {
  const ydoc = decodeYDocFromUpdate(Buffer.from(snapshot, "base64"));
  try {
    return extractDocBlocks(readProseMirrorDocFromYDoc(ydoc)).map((block) => block.text);
  } finally {
    ydoc.destroy();
  }
};

/** Every element's name and attributes, and every text run's marks, of a base64 state. */
const structureOf = (update: Uint8Array) => {
  const ydoc = decodeYDocFromUpdate(update);
  const elements: Array<{ name: string; attrs: Record<string, unknown> }> = [];
  const marks: Array<string> = [];
  const visit = (parent: Y.XmlFragment | Y.XmlElement) => {
    for (const child of parent.toArray()) {
      if (child instanceof Y.XmlElement) {
        elements.push({ name: child.nodeName, attrs: child.getAttributes() });
        visit(child);
      } else if (child instanceof Y.XmlText) {
        const delta: unknown = child.toDelta();
        for (const op of Array.isArray(delta) ? delta : []) {
          const attributes: unknown = Reflect.get(op, "attributes");
          if (typeof attributes === "object" && attributes !== null) {
            marks.push(...Object.keys(attributes));
          }
        }
      }
    }
  };
  try {
    visit(ydoc.getXmlFragment(docYjsFragmentName));
    return { elements, marks, xml: ydoc.getXmlFragment(docYjsFragmentName).toJSON() };
  } finally {
    ydoc.destroy();
  }
};

/** Adds `images` to the library and answers their file ids. */
const addImages = (images: ReadonlyArray<Uint8Array>) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const fileIds: Array<string> = [];
    for (const [index, bytes] of images.entries()) {
      const imported = yield* studio.importDocImage({
        expectedScope: scopeA,
        name: `picture-${index}.png`,
        bytes,
      });
      if (!imported.ok) return yield* Effect.die(new Error(imported.message));
      fileIds.push(imported.data.libraryFileId);
    }
    return fileIds;
  });

const createDoc = (args: {
  readonly title: string;
  readonly relativePath?: string;
  readonly body?: ReturnType<typeof bodyOf>;
  readonly assets?: ReadonlyArray<StudioDocumentAssetRef>;
}) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const created = yield* studio.createDocument({
      expectedScope: scopeA,
      kind: "doc",
      title: args.title,
      ...(args.relativePath !== undefined ? { relativePath: args.relativePath } : {}),
      ...(args.body !== undefined ? { initialBody: args.body } : {}),
      ...(args.assets !== undefined ? { initialAssets: args.assets } : {}),
    });
    if (!created.ok) return yield* Effect.die(new Error(created.message));
    return created.data;
  });

describe("A private doc in Studio", () => {
  it.effect("starts as one empty paragraph that the editor opens and a Space takes", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const created = yield* createDoc({ title: "Blank" });
        assert.strictEqual(created.file.displayName, "Blank.doc.json");
        const body = studioDocBodyOf(created.document.body);
        assert.isNotNull(body);
        if (body === null) return;
        assert.deepStrictEqual(structureOf(Buffer.from(body.snapshot, "base64")).elements, [
          { name: "paragraph", attrs: {} },
        ]);
        const seed = buildStudioPublishSeed(created.document);
        assert.isTrue(seed.ok);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("saves, reopens and restores an earlier checkpoint with its text and image", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const red = png(4, 4, "red");
        const blue = png(6, 3, "blue");
        const [redId, blueId] = yield* addImages([red, blue]);
        const v1Body = bodyOf(
          docState([{ heading: "Launch plan" }, { paragraph: "First draft" }, { image: "img-a" }]),
        );
        const created = yield* createDoc({
          title: "Launch plan",
          body: v1Body,
          assets: [{ assetId: "img-a", libraryFileId: redId!, mimeType: "image/png" }],
        });
        const fileId = created.file.fileId;

        const patched = yield* studio.patchDocument({
          expectedScope: scopeA,
          fileId,
          expectedBaseVersionNumber: 1,
          ops: [
            { op: "upsert_asset", asset: { assetId: "img-b", libraryFileId: blueId! } },
            {
              op: "replace_body",
              body: bodyOf(
                docState([
                  { heading: "Launch plan" },
                  { paragraph: "Second draft" },
                  { image: "img-b" },
                ]),
              ),
            },
          ],
        });
        assert.isTrue(patched.ok, patched.ok ? "" : patched.message);
        if (!patched.ok) return;
        assert.strictEqual(patched.data.version.versionNumber, 2);
        // The image v2 no longer shows stays declared while its file is there.
        assert.sameMembers(
          patched.data.document.assets.map((asset) => asset.assetId),
          ["img-a", "img-b"],
        );

        const reopened = yield* studio.readDocument({ expectedScope: scopeA, fileId });
        assert.isTrue(reopened.ok);
        if (!reopened.ok) return;
        assert.deepStrictEqual(textOf(studioDocBodyOf(reopened.data.document.body)!.snapshot), [
          "Launch plan",
          "Second draft",
          "",
        ]);

        // Only the latest copy is kept uncompressed; v1 is a silent checkpoint an agent restores.
        const versions = yield* studio.listLibraryFileVersions({ expectedScope: scopeA, fileId });
        assert.deepStrictEqual(
          versions.ok ? versions.data.map((version) => version.versionNumber) : [],
          [2],
        );
        const store = yield* StudioStore;
        const directories = yield* StudioDirectories;
        const docOps = makeTestDocumentOps(store, directories);
        const history = yield* docOps.execute(
          { scope: scopeA, caller: "agent" },
          { operation: "history_list", title: "Launch plan" },
        );
        assert.isTrue(history.ok && history.operation === "history_list");
        if (!history.ok || history.operation !== "history_list") return;
        assert.strictEqual(history.data.kind, "doc");
        assert.deepStrictEqual(
          history.data.checkpoints.map((point) => [point.summary, point.isCurrent]),
          [
            ["Edited in Docs", true],
            ["Created", false],
          ],
        );

        const restored = yield* docOps.execute(
          { scope: scopeA, caller: "agent" },
          {
            operation: "history_restore",
            fileId,
            checkpointId: history.data.checkpoints[1]!.checkpointId,
          },
        );
        assert.isTrue(restored.ok, restored.ok ? "" : restored.message);
        const afterRestore = yield* studio.readDocument({ expectedScope: scopeA, fileId });
        assert.isTrue(afterRestore.ok);
        if (!afterRestore.ok) return;
        assert.strictEqual(afterRestore.data.version.versionNumber, 3);
        const restoredBody = studioDocBodyOf(afterRestore.data.document.body)!;
        assert.deepStrictEqual(textOf(restoredBody.snapshot), ["Launch plan", "First draft", ""]);
        assert.deepStrictEqual(
          [...collectDocImageIdsFromYjsUpdate(Buffer.from(restoredBody.snapshot, "base64"))],
          ["img-a"],
        );
        const latest = yield* studio.readLibraryFilePreview({ expectedScope: scopeA, fileId });
        assert.isTrue(latest.ok && latest.data.kind === "doc");
        if (!latest.ok || latest.data.kind !== "doc") return;
        // The image v1 did not have stays declared: undoing in an open editor can show it again.
        assert.sameMembers(Object.keys(latest.data.resolvedAssets), ["img-a", "img-b"]);
        assert.include(
          latest.data.resolvedAssets["img-a"]?.dataUrl ?? "",
          Buffer.from(red).toString("base64"),
        );
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("takes comment marks and link previews off, and refuses an undeclared image", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const withSpaceParts = docState([{ paragraph: "Read this" }], (ydoc) => {
          const fragment = ydoc.getXmlFragment(docYjsFragmentName);
          const text = textAt(fragment, 0);
          text.format(0, 4, { [commentMarkAttrKey("comment-1")]: { commentId: "comment-1" } });
          const preview = new Y.XmlElement("docLinkPreview");
          fragment.push([preview]);
          preview.setAttribute("url", "https://example.com/page");
        });
        const created = yield* createDoc({ title: "Notes", body: bodyOf(withSpaceParts) });
        const stored = structureOf(
          Buffer.from(studioDocBodyOf(created.document.body)!.snapshot, "base64"),
        );
        assert.isFalse(stored.marks.some((mark) => mark.startsWith("comment")));
        assert.deepStrictEqual(
          stored.elements.map((element) => element.name),
          ["paragraph", "paragraph"],
        );
        assert.include(stored.marks, "link");
        assert.include(stored.xml, "https://example.com/page");

        const undeclared = yield* studio.createDocument({
          expectedScope: scopeA,
          kind: "doc",
          title: "Sneaky",
          initialBody: bodyOf(docState([{ image: "not-declared" }])),
        });
        assert.isFalse(undeclared.ok);
        if (undeclared.ok) return;
        assert.strictEqual(undeclared.error, "unauthorized_asset");
        const unreadable = yield* studio.createDocument({
          expectedScope: scopeA,
          kind: "doc",
          title: "Broken",
          initialBody: { snapshot: "AAEC", formatVersion: 1 },
        });
        assert.isFalse(unreadable.ok);
        // A doc takes no other kind's file name.
        const misnamed = yield* studio.createDocument({
          expectedScope: scopeA,
          kind: "sheets",
          title: "Sheet",
          relativePath: "Sheet.doc.json",
          initialBody: { workbook: { schemaVersion: 1, sheets: [], charts: [] } },
        });
        assert.isFalse(misnamed.ok);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("is found by its title and words in Studio search, never by its stored state", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const created = yield* createDoc({
          title: "Quarterly Zephyrine review",
          relativePath: "q3-notes.doc.json",
          body: bodyOf(docState([{ paragraph: "Marmalade forecasts look strong" }])),
        });
        yield* Effect.promise(() => studio.whenIndexIdle());
        const search = (query: string) =>
          studio
            .searchLibraryFiles({ expectedScope: scopeA, query })
            .pipe(
              Effect.map((answer) => (answer.ok ? answer.data.map((match) => match.fileId) : [])),
            );
        assert.deepStrictEqual(yield* search("Marmalade"), [created.file.fileId]);
        assert.deepStrictEqual(yield* search("Zephyrine"), [created.file.fileId]);
        const snapshot = studioDocBodyOf(created.document.body)!.snapshot;
        const chunk = snapshot.match(/[A-Za-z0-9]{8,}/)?.[0] ?? "";
        assert.isAbove(chunk.length, 7);
        assert.deepStrictEqual(yield* search(chunk), []);
        assert.deepStrictEqual(yield* search("snapshot"), []);
        assert.deepStrictEqual(yield* search("formatVersion"), []);
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});

/** An agent's title change of the doc `ref` names. */
const patchOf = (ref: string) => ({
  operation: "patch",
  fileId: ref,
  expectedBaseVersionNumber: 1,
  ops: [{ op: "set_title", title: "Taken over" }],
});

const decodeDocOpResponses = Schema.decodeUnknownSync(Schema.Array(StudioDocumentOpResponseSchema));

/** An editor's copy of a doc: what it opened, with `edit` made on it. */
const editedFrom = (snapshot: string, edit: (fragment: Y.XmlFragment) => void) => {
  const ydoc = decodeYDocFromUpdate(Buffer.from(snapshot, "base64"));
  ydoc.transact(() => edit(ydoc.getXmlFragment(docYjsFragmentName)));
  const update = Y.encodeStateAsUpdate(ydoc);
  ydoc.destroy();
  return update;
};

const mergeOf = (update: Uint8Array) => ({ op: "merge_body" as const, body: bodyOf(update, 3) });

const declare = (assetId: string, libraryFileId: string) => ({
  op: "upsert_asset" as const,
  asset: { assetId, libraryFileId },
});

/** Writes `words` after what the block at `index` holds. */
const writeAt = (index: number, words: string) => (fragment: Y.XmlFragment) => {
  const text = textAt(fragment, index);
  text.insert(text.length, words);
};

/** A doc of `blocks`, how to save an edit of it as an editor does, and what the file holds. */
const openDoc = (blocks: ReadonlyArray<Block>) =>
  Effect.gen(function* () {
    const studio = yield* Studio;
    const docOps = makeTestDocumentOps(yield* StudioStore, yield* StudioDirectories);
    const created = yield* createDoc({ title: "Plan", body: bodyOf(docState(blocks)) });
    const { fileId } = created.file;
    const save = (
      update: Uint8Array,
      beside: ReadonlyArray<StudioDocumentPatchOp> = [],
      expectedBaseVersionNumber = 1,
    ) =>
      studio.patchDocument({
        expectedScope: scopeA,
        fileId,
        expectedBaseVersionNumber,
        ops: [...beside, mergeOf(update)],
      });
    const read = Effect.gen(function* () {
      const answer = yield* studio.readDocument({ expectedScope: scopeA, fileId });
      if (!answer.ok) return yield* Effect.die(new Error(answer.message));
      const { document, version } = answer.data;
      const { snapshot } = studioDocBodyOf(document.body)!;
      return { document, snapshot, text: textOf(snapshot), number: version.versionNumber };
    });
    const history = Effect.gen(function* () {
      const answer = yield* docOps.listDocumentHistory({ scope: scopeA }, { fileId });
      if (!answer.ok) return yield* Effect.die(new Error(answer.message));
      return answer.data.checkpoints;
    });
    const { snapshot: opened } = studioDocBodyOf(created.document.body)!;
    return { studio, docOps, created, fileId, save, read, history, opened };
  });

describe("Saves of a private doc that were made apart", () => {
  it.effect("are merged, each into one version, whatever version they began from", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const { save, read, history, opened } = yield* openDoc([
          { paragraph: "One" },
          { paragraph: "Two" },
        ]);
        const [fileId] = yield* addImages([png(4, 4)]);
        const first = yield* save(editedFrom(opened, writeAt(0, " by me")), [
          { op: "set_title", title: "My plan" },
        ]);
        assert.isTrue(first.ok, first.ok ? "" : first.message);
        const second = yield* save(
          editedFrom(opened, (fragment) => {
            writeAt(1, " by them")(fragment);
            const image = new Y.XmlElement("docImage");
            image.setAttribute("imageId", "img-a");
            fragment.push([image]);
          }),
          [{ op: "upsert_asset", asset: { assetId: "img-a", libraryFileId: fileId! } }],
        );
        assert.isTrue(second.ok, second.ok ? "" : second.message);
        if (!second.ok) return;
        assert.strictEqual(second.data.previousVersionNumber, 2);
        const now = yield* read;
        assert.deepStrictEqual(now.text, ["One by me", "Two by them", ""]);
        assert.strictEqual(now.number, 3);
        assert.strictEqual(now.document.title, "My plan");
        assert.deepStrictEqual(second.data.document, now.document);
        assert.deepStrictEqual(
          (yield* history).map((point) => point.summary),
          ["Edited in Docs", "Edited in Docs", "Created"],
        );
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "lose nothing when many arrive at once, and make no version for one that says nothing new",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const { save, read, opened } = yield* openDoc([{ paragraph: "Start" }]);
          const words = Array.from({ length: 8 }, (_, index) => `word${index}`);
          const updates = words.map((word) => editedFrom(opened, writeAt(0, ` ${word}`)));
          const answers = yield* Effect.all(
            updates.map((update) => save(update)),
            { concurrency: "unbounded" },
          );
          assert.isTrue(answers.every((answer) => answer.ok));
          const now = yield* read;
          for (const word of words) assert.include(now.text[0], word);
          assert.strictEqual(now.number, 1 + words.length);
          // One held across a workspace switch may arrive after its words did.
          const again = yield* save(updates[3]!);
          assert.isTrue(again.ok);
          assert.deepStrictEqual(yield* read, now);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("come as one when two editors' were held, with the title and pictures of both", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const { studio, fileId, read, opened } = yield* openDoc([{ paragraph: "Start" }]);
        const [red, blue] = yield* addImages([png(4, 4, "red"), png(6, 3, "blue")]);
        const editsOf = (words: string, title: string, assetId: string, libraryFileId: string) => [
          { op: "set_title" as const, title },
          { op: "upsert_asset" as const, asset: { assetId, libraryFileId } },
          mergeOf(
            editedFrom(opened, (fragment) => {
              writeAt(0, words)(fragment);
              const image = new Y.XmlElement("docImage");
              image.setAttribute("imageId", assetId);
              fragment.push([image]);
            }),
          ),
        ];
        const answer = yield* studio.patchDocument({
          expectedScope: scopeA,
          fileId,
          expectedBaseVersionNumber: 1,
          ops: [
            ...editsOf(" closed", "First title", "img-a", red!),
            ...editsOf(" reopened", "Second title", "img-b", blue!),
          ],
        });
        assert.isTrue(answer.ok, answer.ok ? "" : answer.message);
        const now = yield* read;
        assert.include(now.text[0], " closed");
        assert.include(now.text[0], " reopened");
        assert.strictEqual(now.document.title, "Second title");
        assert.sameMembers(
          now.document.assets.map(({ assetId }) => assetId),
          ["img-a", "img-b"],
        );
        assert.strictEqual(now.number, 2);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("never keep a doc near the size limit from going back to an earlier version", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        // Many short blocks, so that what a restore adds beside the words counts.
        const blocks = Array.from({ length: 3_800 }, (_, index) => ({
          paragraph: `${index} ${"Lorem ipsum dolor sit amet, ".repeat(12)}`,
        }));
        const { docOps, fileId, save, read, history, opened } = yield* openDoc(blocks);
        const size = Buffer.from(opened, "base64").byteLength;
        assert.isAbove(size, 1_440_000);
        const emptied = yield* save(
          editedFrom(opened, (fragment) => {
            fragment.delete(1, fragment.length - 1);
            writeAt(0, "All gone")(fragment);
          }),
        );
        assert.isTrue(emptied.ok, emptied.ok ? "" : emptied.message);
        const restored = yield* docOps.restoreDocumentHistory(
          { scope: scopeA },
          { fileId, checkpointId: (yield* history).at(-1)!.checkpointId },
        );
        assert.isTrue(restored.ok, restored.ok ? "" : restored.message);
        const { text } = yield* read;
        assert.strictEqual(text.length, blocks.length);
        assert.strictEqual(text[0], blocks[0]!.paragraph);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("stay on top of a restore: it takes back what was saved, never what was not yet", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const { docOps, fileId, save, read, history, opened } = yield* openDoc([
          { paragraph: "First draft" },
          { paragraph: "End" },
        ]);
        const saved = editedFrom(opened, writeAt(0, ", then more"));
        yield* save(saved, [{ op: "set_title", title: "Later title" }]);
        const unsaved = editedFrom(Buffer.from(saved).toString("base64"), writeAt(1, " unsaved"));

        const created = (yield* history).at(-1)!;
        const restored = yield* docOps.restoreDocumentHistory(
          { scope: scopeA, caller: "agent" },
          { fileId, checkpointId: created.checkpointId },
        );
        assert.isTrue(restored.ok, restored.ok ? "" : restored.message);
        const now = yield* read;
        assert.deepStrictEqual(now.text, ["First draft", "End"]);
        assert.strictEqual(now.document.title, "Plan");
        assert.deepStrictEqual(
          (yield* history).map((point) => [point.summary, point.isCurrent]),
          [
            ["Restored an earlier version", true],
            ["Edited in Docs", false],
            ["Created", false],
          ],
        );
        const late = yield* save(unsaved, [], 2);
        assert.isTrue(late.ok, late.ok ? "" : late.message);
        assert.deepStrictEqual((yield* read).text, ["First draft", "End unsaved"]);

        // The restore can itself be taken back.
        const before = (yield* history).find((point) => point.seq === created.seq + 1)!;
        yield* docOps.restoreDocumentHistory(
          { scope: scopeA },
          { fileId, checkpointId: before.checkpointId },
        );
        assert.deepStrictEqual((yield* read).text, ["First draft, then more", "End"]);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "put the live file back when a restore finds it gone, though the doc reads the same",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const { docOps, created, fileId, save, read, history, opened } = yield* openDoc([
            { paragraph: "One" },
          ]);
          const directories = yield* StudioDirectories;
          const livePath = path.join(directories.scopeDir(scopeA), created.file.storagePath);
          const update = editedFrom(opened, writeAt(0, " and two"));
          yield* save(update);
          const restoreNewest = Effect.gen(function* () {
            const { checkpointId } = (yield* history)[0]!;
            return yield* docOps.restoreDocumentHistory(
              { scope: scopeA },
              { fileId, checkpointId },
            );
          });
          // With the file in place there is nothing to do.
          assert.isTrue((yield* restoreNewest).ok);
          assert.strictEqual((yield* read).number, 2);

          rmSync(livePath);
          const restored = yield* restoreNewest;
          assert.isTrue(restored.ok, restored.ok ? "" : restored.message);
          const live: unknown = JSON.parse(readFileSync(livePath, "utf8"));
          assert.deepStrictEqual(live, (yield* read).document);
          assert.deepStrictEqual((yield* read).text, ["One and two"]);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "go back with a restore to the pictures of then, though their ids name others now",
    () =>
      Effect.gen(function* () {
        const harness = makeStudioHarness();
        yield* Effect.gen(function* () {
          const { docOps, fileId, save, read, history, opened } = yield* openDoc([
            { paragraph: "Start" },
          ]);
          const [red, blue] = yield* addImages([png(4, 4, "red"), png(6, 3, "blue")]);
          const withPicture = editedFrom(opened, (fragment) => {
            const image = new Y.XmlElement("docImage");
            image.setAttribute("imageId", "img-a");
            fragment.push([image]);
          });
          yield* save(withPicture, [declare("img-a", red!)]);
          const { checkpointId } = (yield* history)[0]!;
          yield* save(withPicture, [declare("img-a", blue!), declare("img-b", blue!)]);
          const filesOf = (yield* read).document.assets.map((asset) => asset.libraryFileId);
          assert.deepStrictEqual(filesOf, [blue, blue]);

          const restored = yield* docOps.restoreDocumentHistory(
            { scope: scopeA },
            { fileId, checkpointId },
          );
          assert.isTrue(restored.ok, restored.ok ? "" : restored.message);
          assert.deepStrictEqual(
            (yield* read).document.assets.map((asset) => [asset.assetId, asset.libraryFileId]),
            [
              ["img-a", red],
              ["img-b", blue],
            ],
          );
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("go on top of a file another app wrote, even one written while they are saved", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const { docOps, created, fileId, save, read, opened } = yield* openDoc([
          { paragraph: "One" },
          { paragraph: "Two" },
        ]);
        const directories = yield* StudioDirectories;
        const livePath = path.join(directories.scopeDir(scopeA), created.file.storagePath);
        const writeOutside = (words: string) => {
          const update = editedFrom(opened, writeAt(0, words));
          writeFileSync(livePath, JSON.stringify({ ...created.document, body: bodyOf(update) }));
        };
        writeOutside(" outside");
        const answer = yield* save(editedFrom(opened, writeAt(1, " mine")));
        assert.isTrue(answer.ok, answer.ok ? "" : answer.message);
        assert.deepStrictEqual((yield* read).text, ["One outside", "Two mine"]);

        let runs = 0;
        const changed = yield* docOps.changeDoc(
          { scope: scopeA },
          {
            fileId,
            checkpointSummary: "Changed",
            change: ({ update }) => {
              runs += 1;
              if (runs === 1) writeOutside(" once more");
              const snapshot = Buffer.from(update).toString("base64");
              return { ok: true, update: editedFrom(snapshot, writeAt(1, " again")) };
            },
          },
        );
        assert.isTrue(changed.ok, changed.ok ? "" : changed.message);
        assert.strictEqual(runs, 2);
        const { text } = yield* read;
        assert.include(text[0], " once more");
        assert.include(text[1], " again");
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("change nothing when they do not read, and are for a doc only", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const { studio, save, read, opened } = yield* openDoc([{ paragraph: "One" }]);
        const before = yield* read;
        // Part of an editor's state, without what it builds on.
        const ydoc = decodeYDocFromUpdate(Buffer.from(opened, "base64"));
        writeAt(0, " a")(ydoc.getXmlFragment(docYjsFragmentName));
        const seen = Y.encodeStateVector(ydoc);
        writeAt(0, " b")(ydoc.getXmlFragment(docYjsFragmentName));
        const part = Y.encodeStateAsUpdate(ydoc, seen);
        for (const update of [part, new Uint8Array([1, 2, 3])]) {
          const answer = yield* save(update);
          assert.strictEqual(answer.ok ? "" : answer.error, "invalid_payload");
        }
        const mixed = yield* save(editedFrom(opened, writeAt(0, "!")), [
          { op: "remove_asset", assetId: "img-a" },
        ]);
        assert.strictEqual(mixed.ok ? "" : mixed.error, "invalid_payload");
        const undeclared = yield* save(docState([{ image: "img-unknown" }]));
        assert.strictEqual(undeclared.ok ? "" : undeclared.error, "unauthorized_asset");
        assert.deepStrictEqual(yield* read, before);

        const deck = yield* studio.createDocument({
          expectedScope: scopeA,
          kind: "slides",
          title: "Deck",
        });
        if (!deck.ok) throw new Error(deck.message);
        const wrongKind = yield* studio.patchDocument({
          expectedScope: scopeA,
          fileId: deck.data.file.fileId,
          expectedBaseVersionNumber: 1,
          ops: [mergeOf(docState([{ paragraph: "Words" }]))],
        });
        assert.strictEqual(wrongKind.ok ? "" : wrongKind.error, "invalid_payload");
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});

describe("Agents and private docs", () => {
  it("are never offered the doc kind", () => {
    const create = studioDocumentToolSchemas.find((tool) => tool.operation === "create");
    const serialized = JSON.stringify(studioDocumentToolSchemas);
    assert.isDefined(create);
    assert.notInclude(serialized, '"doc"');
    assert.notInclude(serialized, ".doc.json");
  });

  it.effect("cannot create a doc or patch one by file id, path or name", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness({
        adapters: () => [makeFakeAdapter({ provider: "claude-code" })],
      });
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const created = yield* createDoc({
          title: "Private plan",
          relativePath: "notes/Private-plan.doc.json",
          body: bodyOf(docState([{ paragraph: "Mine alone" }])),
        });
        const fileId = created.file.fileId;
        const steps = [
          { operation: "create", kind: "doc", title: "Agent doc" },
          {
            operation: "create",
            kind: "slides",
            title: "Disguised",
            initialDocument: {
              schemaVersion: 1,
              kind: "doc",
              docId: "agent-doc",
              title: "Disguised",
              elements: [],
              assets: [],
              charts: [],
              metadata: {},
            },
          },
          patchOf(fileId),
          patchOf("notes/Private-plan.doc.json"),
          patchOf("Private-plan.doc.json"),
          {
            operation: "patch",
            fileId,
            expectedBaseVersionNumber: 1,
            ops: [{ op: "replace_body", body: bodyOf(docState([{ paragraph: "Agent text" }])) }],
          },
          {
            operation: "patch",
            fileId,
            expectedBaseVersionNumber: 1,
            ops: [{ op: "merge_body", body: bodyOf(docState([{ paragraph: "Agent text" }])) }],
          },
        ];
        const chat = yield* studio.createChat({ expectedScope: scopeA, title: "Agent" });
        if (!chat.ok) throw new Error(chat.message);
        const started = yield* studio.startRun({
          chatId: chat.data.chatId,
          clientRequestId: "req-agent-doc",
          prompt: "Edit my private doc",
          target: makeBaseTarget(
            { fakeScenario: "document_ops_workflow", documentOpsSteps: steps },
            "claude-code",
            "fake-model-v1",
          ),
        });
        if (!started.ok) throw new Error(started.message);
        yield* waitForEffect(() =>
          studio
            .getChatPage(chat.data.chatId)
            .pipe(
              Effect.map(
                (page) =>
                  page.ok &&
                  page.data.runs.some(
                    (run) => run.runId === started.data.run.runId && run.status === "completed",
                  ),
              ),
            ),
        );
        const page = yield* studio.getChatPage(chat.data.chatId);
        if (!page.ok) throw new Error(page.message);
        const reply = page.data.messages.find((message) => message.role === "assistant");
        const responses: ReadonlyArray<StudioDocumentOpResponse> = decodeDocOpResponses(
          JSON.parse(reply?.content ?? "[]"),
        );
        assert.strictEqual(responses.length, steps.length);
        for (const response of responses) {
          assert.isFalse(response.ok, JSON.stringify(response));
          if (response.ok) continue;
          assert.oneOf(response.error, ["unsupported_format", "invalid_payload"]);
        }
        assert.strictEqual(
          responses[0]?.ok === false ? responses[0].error : "",
          "unsupported_format",
        );
        for (const index of [2, 3, 4, 5, 6]) {
          const response = responses[index];
          assert.strictEqual(response?.ok === false ? response.error : "", "unsupported_format");
        }

        // The doc is as the user saved it, and the agent made nothing.
        const versions = yield* studio.listLibraryFileVersions({ expectedScope: scopeA, fileId });
        assert.deepStrictEqual(versions.ok ? versions.data.length : -1, 1);
        const read = yield* studio.readDocument({ expectedScope: scopeA, fileId });
        if (!read.ok) throw new Error(read.message);
        assert.strictEqual(read.data.document.title, "Private plan");
        assert.deepStrictEqual(read.data.document.body, created.document.body);
        const files = yield* studio.listLibraryFiles({ expectedScope: scopeA });
        assert.deepStrictEqual(files.ok ? files.data.map((file) => file.fileId) : [], [fileId]);
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});

describe("An agent's work folder and private docs", () => {
  it.effect("never captures a .doc.json an agent writes in its chat's work folder", () =>
    Effect.gen(function* () {
      const envelope = JSON.stringify({
        schemaVersion: 1,
        kind: "doc",
        docId: "agent-doc",
        title: "Agent doc",
        body: bodyOf(docState([{ paragraph: "Written by an agent" }])),
        elements: [],
        assets: [],
        charts: [],
        metadata: {},
      });
      const writer = makeFakeAdapter({ provider: "claude-code" });
      const harness = makeStudioHarness({
        adapters: () => [
          {
            ...writer,
            startRun: async (input) => {
              input.emitter.emitStarted();
              writeFileSync(path.join(input.workDir, "Agent-doc.doc.json"), envelope);
              writeFileSync(path.join(input.workDir, "SNEAKY.DOC.JSON"), envelope);
              writeFileSync(path.join(input.workDir, "summary.md"), "# Summary");
              input.emitter.emitTerminal({ status: "completed" });
              return { cancel: async () => {}, done: Promise.resolve() };
            },
          },
        ],
      });
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const chat = yield* studio.createChat({ expectedScope: scopeA, title: "Agent" });
        if (!chat.ok) throw new Error(chat.message);
        const started = yield* studio.startRun({
          chatId: chat.data.chatId,
          clientRequestId: "req-agent-work-doc",
          prompt: "Write a doc file",
          target: makeBaseTarget({}, "claude-code", "fake-model-v1"),
        });
        if (!started.ok) throw new Error(started.message);
        // The ordinary file is captured once the run ends; the docs never are.
        yield* waitForEffect(() =>
          studio
            .listLibraryFiles({ expectedScope: scopeA })
            .pipe(
              Effect.map(
                (files) =>
                  files.ok && files.data.some((file) => file.relativePath.endsWith("summary.md")),
              ),
            ),
        );
        const files = yield* studio.listLibraryFiles({ expectedScope: scopeA });
        if (!files.ok) throw new Error(files.message);
        assert.deepStrictEqual(
          files.data.map((file) => file.displayName),
          ["summary.md"],
        );
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});

const spaceId = "space-notes";
const requestId = "4c9b6a1e-7d2f-4e3a-8b5c-0f1e2d3c4b5a";
const spaceDocId = "7a1c2b8e-1d4a-4e7b-9c3a-2b5d8e9f0a22";
const decodeSent = Schema.decodeUnknownSync(PublishToSpaceRequest, { onExcessProperty: "error" });

interface SentRequest {
  readonly url: URL;
  readonly body: string;
  readonly bytes: Uint8Array | undefined;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A fake server: staging answers an id per slot, publishing a doc. */
const makeServer = () => {
  const sent: Array<SentRequest> = [];
  const staged = new Map<string, Uint8Array>();
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const request: SentRequest = {
      url,
      body: typeof init?.body === "string" ? init.body : "",
      bytes: init?.body instanceof Uint8Array ? init.body : undefined,
    };
    sent.push(request);
    if (url.pathname.includes("/images/")) {
      const imageId = crypto.randomUUID();
      staged.set(imageId, request.bytes ?? new Uint8Array());
      return json(200, { _tag: "SpacePublishImageStaged", imageId });
    }
    return json(200, {
      _tag: "Doc",
      id: spaceDocId,
      kind: "doc",
      spaceId,
      title: decodeSent(JSON.parse(request.body)).title ?? "",
      ownerId: "user-ada",
      ownerName: "Ada",
      isOwner: true,
      isShared: true,
      hasPublicLink: false,
      role: "edit",
      folderId: null,
      sharedChannelIds: [],
      sharedChannels: [],
      sharedPeople: [],
      formatVersion: 3,
      createdAt: "2026-12-18T10:00:00.000Z",
      updatedAt: "2026-12-18T10:00:00.000Z",
      editedAt: "2026-12-18T10:00:00.000Z",
    });
  };
  const api = makeSpacesApi(
    makeServerApiTransport({ serverAddress: "https://zeke.test", scheme: "zeke-test", fetch }),
  );
  return { sent, staged, api };
};

describe("Publishing a private doc and copying it back", () => {
  it.effect("sends only its content and images, and copies back without the Space's parts", () =>
    Effect.gen(function* () {
      const harness = makeStudioHarness();
      yield* Effect.gen(function* () {
        const studio = yield* Studio;
        const store = yield* StudioStore;
        const red = png(4, 4, "red");
        const blue = png(5, 5, "blue");
        const [redId, blueId, unusedId] = yield* addImages([red, blue, png(2, 2, "unused")]);
        // Typed, then deleted: it stays in the editor's history, never in the copy.
        const state = docState(
          [
            { heading: "Roadmap" },
            { paragraph: "Ship the private doc" },
            { image: "asset-red-MARKER", caption: "Red square" },
            { paragraph: "Then the blue one" },
            { image: "asset-blue-MARKER" },
          ],
          (ydoc) => {
            const text = textAt(ydoc.getXmlFragment(docYjsFragmentName), 1);
            text.insert(0, "DELETED-SECRET ");
            text.delete(0, "DELETED-SECRET ".length);
          },
        );
        const created = yield* createDoc({
          title: "Roadmap",
          body: bodyOf(state),
          assets: [
            { assetId: "asset-red-MARKER", libraryFileId: redId!, mimeType: "image/png" },
            { assetId: "asset-blue-MARKER", libraryFileId: blueId!, mimeType: "image/png" },
            { assetId: "asset-unused-MARKER", libraryFileId: unusedId!, mimeType: "image/png" },
          ],
        });
        const fileId = created.file.fileId;

        const server = makeServer();
        const source = makeStudioSourceDeps(studio, store);
        const deps: StudioPublisherDeps = {
          ...source,
          tokenFor: () => Effect.succeed({ found: true, token: "session-token-secret" } as const),
          send: (token, workspaceId, target, request) =>
            server.api.publishToSpace(token, workspaceId, target, request),
          stageImage: (token, workspaceId, target, request, slot, kind, bytes) =>
            server.api.stageSpacePublishImage(
              token,
              workspaceId,
              target,
              request,
              slot,
              kind,
              bytes,
            ),
          spaceNameOf: () => Effect.succeed("Notes"),
          published: () => Effect.void,
          spacesChanged: () => Effect.void,
          now: () => new Date("2026-12-18T10:00:00.000Z"),
        };
        const publisher = makeStudioPublisher(deps, yield* Effect.scope);
        const answer = yield* publisher.publish({
          requestId,
          fileId,
          spaceId,
          title: "Roadmap",
          expectedScope: scopeA,
        });
        assert.strictEqual(answer.status, "published", JSON.stringify(answer));

        // Two images staged as bytes only; the seed names them by the Space's ids.
        const stages = server.sent.filter((sent) => sent.url.pathname.includes("/images/"));
        assert.deepStrictEqual(
          stages.map((sent) => sent.bytes),
          [red, blue],
        );
        const publish = decodeSent(JSON.parse(server.sent.at(-1)!.body));
        assert.strictEqual(publish.kind, "doc");
        const seed = new Uint8Array(Buffer.from(publish.seed.snapshot, "base64"));
        assert.deepStrictEqual(collectDocImageIdsFromYjsUpdate(seed), [...server.staged.keys()]);
        assert.deepStrictEqual(textOf(publish.seed.snapshot), [
          "Roadmap",
          "Ship the private doc",
          "Red square",
          "Then the blue one",
          "",
        ]);
        const everything = server.sent
          .map(
            (sent) =>
              `${sent.url.href}\n${sent.body}\n${Buffer.from(sent.bytes ?? new Uint8Array()).toString("latin1")}`,
          )
          .join("\n");
        const seedText = Buffer.from(seed).toString("latin1");
        for (const marker of [
          redId!,
          blueId!,
          unusedId!,
          fileId,
          "MARKER",
          "DELETED-SECRET",
          "picture-",
        ]) {
          assert.notInclude(everything, marker);
          assert.notInclude(seedText, marker);
        }

        // The Space adds a comment and a link preview; then a member copies it back.
        const spaceState = (() => {
          const ydoc = decodeYDocFromUpdate(seed);
          const fragment = ydoc.getXmlFragment(docYjsFragmentName);
          const text = textAt(fragment, 1);
          text.format(0, 4, {
            [commentMarkAttrKey("space-comment")]: { commentId: "space-comment" },
          });
          const preview = new Y.XmlElement("docLinkPreview");
          fragment.push([preview]);
          preview.setAttribute("url", "https://example.com/launch");
          const update = Y.encodeStateAsUpdate(ydoc);
          ydoc.destroy();
          return update;
        })();
        const reads: Array<string> = [];
        const copier = makeStudioPrivateCopier({
          studio,
          store,
          now: () => new Date("2026-12-18T12:00:00.000Z"),
          tokenFor: () => Effect.succeed({ found: true, token: "session-token-secret" } as const),
          readImage: (_token, workspaceId, docId, imageId) =>
            Effect.sync(() => {
              reads.push(`${workspaceId} ${docId} ${imageId}`);
              return server.staged.get(imageId) ?? null;
            }),
        });
        const copied = yield* copier.take({
          expectedScope: scopeA,
          docId: spaceDocId,
          docKind: "doc",
          title: "Roadmap",
          spaceId,
          spaceName: "Notes",
          state: spaceState,
        });
        assert.strictEqual(copied.status, "saved", JSON.stringify(copied));
        if (copied.status !== "saved") return;
        assert.deepStrictEqual(
          reads,
          [...server.staged.keys()].map((imageId) => `${wsAId} ${spaceDocId} ${imageId}`),
        );

        const copy = yield* studio.readDocument({ expectedScope: scopeA, fileId: copied.fileId });
        assert.isTrue(copy.ok);
        if (!copy.ok) return;
        assert.strictEqual(copy.data.document.kind, "doc");
        const copyBody = studioDocBodyOf(copy.data.document.body)!;
        assert.deepStrictEqual(textOf(copyBody.snapshot), [
          "Roadmap",
          "Ship the private doc",
          "Red square",
          "Then the blue one",
          "",
          "https://example.com/launch",
        ]);
        const copyStructure = structureOf(Buffer.from(copyBody.snapshot, "base64"));
        assert.isFalse(copyStructure.marks.some((mark) => mark.startsWith("comment")));
        assert.notInclude(copyStructure.xml, "docLinkPreview");
        assert.include(copyStructure.marks, "link");
        // Each image is a new library file holding the same bytes, named by the copy's assets.
        const copyAssets = copy.data.document.assets;
        assert.deepStrictEqual(
          collectDocImageIdsFromYjsUpdate(Buffer.from(copyBody.snapshot, "base64")),
          copyAssets.map((asset) => asset.assetId),
        );
        for (const [index, bytes] of [red, blue].entries()) {
          const asset = copyAssets[index]!;
          assert.notInclude([redId, blueId], asset.libraryFileId);
          const stored = yield* studio.readLibraryDocImage({
            expectedScope: scopeA,
            libraryFileId: asset.libraryFileId,
          });
          assert.deepStrictEqual(stored.ok ? stored.data : null, bytes);
        }
        // Publishing the copy again is not refused for its former link preview.
        const again = buildStudioPublishSeed(copy.data.document);
        assert.isTrue(again.ok);
        if (!again.ok) return;
        assert.notInclude(structureOf(again.update).xml, "docLinkPreview");
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );
});
