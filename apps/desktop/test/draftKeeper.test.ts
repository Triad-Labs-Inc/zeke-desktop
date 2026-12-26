import { assert, describe, it } from "@effect/vitest";
import { draftKeyOf } from "@zeke/shared/draftKeys";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { afterEach, vi } from "vitest";
import { Cache } from "../src/main/cache/Cache.ts";
import { draftFileName } from "../src/main/cache/cacheFiles.ts";
import { makeDraftKeeper as makeKeeper } from "../src/main/cache/draftKeeper.ts";
import type { UnsentMessage } from "../src/main/cache/unsentMessages.ts";
import { emptyDraftBook, withQueue, withTyped } from "../src/main/drafts/draftBook.ts";
import { makeCacheFolder, removeCacheFolders } from "./cacheFakes.ts";

/** The drafts' file on the disk (`draftKeeper.ts`): what it survives, and when it goes. */

const box = (channelId: string, workspaceId = "w-1", accountId = "u-ada") => ({
  accountId,
  workspaceId,
  channelId,
  parentMessageId: null,
});
const typed =
  (place: ReturnType<typeof box>, text: string) => (book: Parameters<typeof withTyped>[0]) =>
    withTyped(
      book,
      {
        box: place,
        draftId: `00000000-0000-4000-8000-${place.channelId.replace(/\D/g, "").padStart(12, "0")}`,
        text,
        picked: [{ userId: "u-1", name: "Linus" }],
      },
      { newId: "id-new", changedAt: "2026-01-01T10:00:00.000Z", isOver: () => false },
    );
const photo = {
  id: "00000000-0000-4000-8000-000000000500",
  name: "photo.png",
  size: 1234,
  kind: "png" as const,
  width: 640,
  height: 480,
  hasPreview: true,
};
const filesIn = (folder: string) => readdirSync(folder);
const makeDraftKeeper = (folder: string) => makeKeeper(folder, () => false);
/** One run of the app's cache in `folder`. */
const withCache = <A>(folder: string, use: (cache: Cache["Service"]) => Effect.Effect<A>) =>
  Effect.flatMap(Cache, use).pipe(Effect.provide(Cache.layer({ folder })), Effect.scoped);
const textsIn = (book: Parameters<typeof withTyped>[0]) =>
  [...book.drafts.values()].map(({ text }) => text);

afterEach(removeCacheFolders);

describe("the drafts' file", () => {
  it.effect("holds each account's own, readable by this user only, and is read back whole", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const first = yield* makeDraftKeeper(folder);
      assert.isTrue(yield* first.change("u-ada", typed(box("c-1"), "Ada's")));
      assert.isTrue(yield* first.change("u-grace", typed(box("c-1", "w-1", "u-grace"), "Grace's")));
      assert.lengthOf(filesIn(folder), 2);
      for (const name of filesIn(folder)) {
        assert.strictEqual(statSync(path.join(folder, name)).mode & 0o777, 0o600);
        assert.notInclude(name, "u-");
      }
      const next = yield* makeDraftKeeper(folder);
      const [was] = (yield* first.of("u-ada")).drafts.values();
      // What it was to the server is not on the disk: it may be there by now.
      assert.deepEqual(
        [...(yield* next.of("u-ada")).drafts.values()],
        [{ ...was, mayBeOnServer: true }],
      );
      assert.strictEqual(
        (yield* next.of("u-ada")).drafts.get(draftKeyOf(box("c-1")))?.text,
        "Ada's",
      );
    }),
  );

  it.effect("goes with the sign-out, takes nothing after it, and starts anew at a sign-in", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const file = path.join(folder, draftFileName("u-ada"));
      yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* cache.drafts.change("u-ada", typed(box("c-1"), "Words"));
          yield* cache.forgetAccount("u-ada");
          assert.isFalse(yield* cache.drafts.change("u-ada", typed(box("c-1"), "Late words")));
          assert.isFalse(existsSync(file));
          yield* cache.allowAccount("u-ada");
          assert.strictEqual((yield* cache.drafts.of("u-ada")).drafts.size, 0);
          assert.isTrue(yield* cache.drafts.change("u-ada", typed(box("c-1"), "New words")));
          // A sign-in lost by itself keeps them, and what a box still on screen tells last.
          yield* cache.forgetAccount("u-ada", { keepUnsent: true });
          assert.isTrue(yield* cache.drafts.change("u-ada", typed(box("c-1"), "Last words")));
        }),
      );
      assert.include(readFileSync(file, "utf8"), "Last words");
    }),
  );

  it.effect(
    "that cannot go at the sign-out goes once it can, before the account has new ones",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        const file = path.join(folder, draftFileName("u-ada"));
        yield* withCache(folder, (cache) =>
          Effect.gen(function* () {
            yield* cache.drafts.change("u-ada", typed(box("c-1"), "Words"));
            chmodSync(folder, 0o500);
            yield* cache.forgetAccount("u-ada");
            assert.isTrue(existsSync(file));
            // Signed in again meanwhile: the old words are not theirs to see any more.
            yield* cache.allowAccount("u-ada");
            assert.isFalse(yield* cache.drafts.change("u-ada", typed(box("c-2"), "Too early")));
            assert.strictEqual((yield* cache.drafts.of("u-ada")).drafts.size, 0);
            chmodSync(folder, 0o700);
            yield* TestClock.adjust("1 minute");
            assert.isFalse(existsSync(file));
            assert.isTrue(yield* cache.drafts.change("u-ada", typed(box("c-2"), "New words")));
            assert.deepEqual(textsIn(yield* cache.drafts.of("u-ada")), ["New words"]);
          }),
        );
      }),
  );

  it.effect("leaves nothing of a sign-out or of a write that stopped after the next start", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const file = path.join(folder, draftFileName("u-ada"));
      yield* withCache(folder, (cache) => cache.drafts.change("u-ada", typed(box("c-1"), "Words")));
      // Zeke stopped: after moving a file to deletion, and halfway through a write.
      writeFileSync(`${file}.1234.deleted`, "Secret words");
      writeFileSync(`${file}.5678.tmp`, "Secret words");
      yield* withCache(folder, (cache) =>
        Effect.gen(function* () {
          yield* cache.keepOnlyAccounts([]);
          yield* Effect.promise(() =>
            vi.waitFor(() => assert.deepEqual(filesIn(folder), [path.basename(file)])),
          );
          // The sign-in may only have been lost: its drafts wait for it.
          assert.deepEqual(textsIn(yield* cache.drafts.of("u-ada")), ["Words"]);
        }),
      );
    }),
  );

  it.effect("keeps a workspace's only while the person is in it", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const keeper = yield* makeDraftKeeper(folder);
      yield* keeper.keepOnlyWorkspaces("u-ada", new Set(["w-1", "w-2", "w-3"]));
      for (const id of ["w-1", "w-2", "w-3"]) {
        yield* keeper.change("u-ada", typed(box("c", id), `In ${id}`));
      }
      yield* keeper.leaveWorkspace("u-ada", "w-1");
      yield* keeper.keepOnlyWorkspaces("u-ada", new Set(["w-3"]));
      for (const id of ["w-1", "w-2"]) {
        yield* keeper.change("u-ada", typed(box("c", id), `Late, in ${id}`));
      }
      const contents = readFileSync(path.join(folder, filesIn(folder)[0] ?? ""), "utf8");
      assert.include(contents, "In w-3");
      assert.notMatch(contents, /w-1|w-2/);
      // Back in it, as after a new invite.
      yield* keeper.keepOnlyWorkspaces("u-ada", new Set(["w-1", "w-3"]));
      yield* keeper.change("u-ada", typed(box("c", "w-1"), "Back"));
      assert.strictEqual((yield* keeper.of("u-ada")).drafts.size, 2);
    }),
  );

  it.effect("gives a draft whose id is damaged another, one the server can take", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      yield* (yield* makeDraftKeeper(folder)).change("u-ada", typed(box("c-1"), "One"));
      const file = path.join(folder, draftFileName("u-ada"));
      const contents = readFileSync(file, "utf8");
      writeFileSync(file, contents.replace(/"draftId":"[^"]*"/, '"draftId":"not an id"'));
      const [draft] = (yield* (yield* makeDraftKeeper(folder)).of("u-ada")).drafts.values();
      assert.strictEqual(draft?.text, "One");
      assert.match(draft?.draftId ?? "", /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    }),
  );

  it.effect("keeps the messages the queue's file did not take, in place of their drafts", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const keeper = yield* makeDraftKeeper(folder);
      yield* keeper.change("u-ada", typed(box("c-1"), "Caption"));
      const [draft] = (yield* keeper.of("u-ada")).drafts.values();
      const message: UnsentMessage = {
        accountId: "u-ada",
        workspaceId: "w-1",
        channelId: "c-1",
        clientMessageId: "m-1",
        text: "Caption, and more",
        status: "waiting",
        problem: null,
        workspaceName: "Analytical Engine",
        channelName: "general",
        reply: null,
        files: [photo],
        draftId: draft?.draftId ?? "",
      };
      const reply: UnsentMessage = {
        accountId: "u-ada",
        workspaceId: "w-1",
        channelId: "c-1",
        clientMessageId: "m-2",
        text: "A reply",
        status: "not-sent",
        problem: "archived",
        workspaceName: "",
        channelName: "",
        reply: {
          parentMessageId: "m-parent",
          parentExcerpt: "The plan",
          parentExcerptCut: true,
          alsoInChannel: true,
        },
      };
      assert.isTrue(
        yield* keeper.change("u-ada", (book) => withQueue(book, [message, reply], false)),
      );
      const file = path.join(folder, draftFileName("u-ada"));
      // One that does not read costs only itself.
      const contents = readFileSync(file, "utf8");
      writeFileSync(file, contents.replace('"messages":[', '"messages":[null,7,{"text":"Half"},'));
      const next = yield* makeDraftKeeper(folder);
      const book = yield* next.of("u-ada");
      assert.strictEqual(book.drafts.size, 0);
      assert.deepEqual(book.messages, [message, reply]);
      assert.isTrue(yield* next.change("u-ada", (held) => withQueue(held, [message, reply], true)));
      assert.isFalse(existsSync(file));
    }),
  );

  it.effect("takes what was only noted at a quit", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const file = path.join(folder, draftFileName("u-ada"));
      const keeper = yield* makeDraftKeeper(folder);
      yield* keeper.change("u-ada", typed(box("c-1"), "One"));
      yield* keeper.note("u-ada", typed(box("c-2"), "Three"));
      assert.notInclude(readFileSync(file, "utf8"), "Three");
      yield* keeper.writeAll;
      assert.include(readFileSync(file, "utf8"), "Three");
    }),
  );

  it.effect("takes no late words of a workspace left while Zeke was closed", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      yield* (yield* makeDraftKeeper(folder)).change("u-ada", typed(box("c"), "In w-1"));
      const next = yield* makeDraftKeeper(folder);
      assert.strictEqual((yield* next.of("u-ada")).drafts.size, 1);
      yield* next.keepOnlyWorkspaces("u-ada", new Set(["w-2"]));
      yield* next.change("u-ada", typed(box("c"), "In w-1, late"));
      assert.deepEqual(filesIn(folder), []);
    }),
  );

  it.effect("of a newer version is left as it is", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      mkdirSync(folder, { recursive: true });
      const file = path.join(folder, draftFileName("u-ada"));
      const newer = '{"version":2,"drafts":[],"more":"words"}';
      writeFileSync(file, newer);
      const keeper = yield* makeDraftKeeper(folder);
      assert.isFalse(yield* keeper.change("u-ada", typed(box("c-1"), "Words")));
      yield* keeper.change("u-ada", () => emptyDraftBook);
      yield* TestClock.adjust("1 minute");
      assert.strictEqual(readFileSync(file, "utf8"), newer);
    }),
  );

  it.effect("costs a draft no words when its time is broken, nor the others when a list is", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const keeper = yield* makeDraftKeeper(folder);
      yield* keeper.change("u-ada", typed(box("c-1"), "One"));
      yield* keeper.change("u-ada", typed(box("c-2"), "Two"));
      const file = path.join(folder, draftFileName("u-ada"));
      writeFileSync(
        file,
        readFileSync(file, "utf8")
          .replace('"changedAt":"2026-01-01T10:00:00.000Z"', '"changedAt":"yesterday"')
          .replace('"ended":[]', '"ended":"none"'),
      );
      const { drafts } = yield* (yield* makeDraftKeeper(folder)).of("u-ada");
      assert.deepEqual(
        [...drafts.values()].map(({ text, changedAt }) => [text, changedAt]),
        [
          ["One", "1970-01-01T00:00:00.000Z"],
          ["Two", "2026-01-01T10:00:00.000Z"],
        ],
      );
    }),
  );

  it.effect(
    "starts anew from one it does not understand, and leaves out only what is damaged",
    () =>
      Effect.gen(function* () {
        const folder = makeCacheFolder();
        const keeper = yield* makeDraftKeeper(folder);
        yield* keeper.change("u-ada", typed(box("c-1"), "One"));
        yield* keeper.change("u-ada", typed(box("c-2"), "Two"));
        const file = path.join(folder, filesIn(folder)[0] ?? "");
        writeFileSync(file, readFileSync(file, "utf8").replace('"text":"One"', '"text":1'));
        assert.deepEqual(
          [...(yield* (yield* makeDraftKeeper(folder)).of("u-ada")).drafts.values()].map(
            ({ text }) => text,
          ),
          ["Two"],
        );
        writeFileSync(file, "{ not json");
        const next = yield* makeDraftKeeper(folder);
        assert.strictEqual((yield* next.of("u-ada")).drafts.size, 0);
        assert.isTrue(yield* next.change("u-ada", typed(box("c-1"), "Again")));
      }),
  );

  it.effect("says when the words are not on the disk, and writes them once it can", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      mkdirSync(folder, { recursive: true, mode: 0o500 });
      const keeper = yield* makeDraftKeeper(folder);
      assert.isFalse(yield* keeper.change("u-ada", typed(box("c-1"), "Words")));
      assert.isFalse(yield* keeper.write("u-ada"));
      assert.strictEqual((yield* keeper.of("u-ada")).drafts.size, 1);
      yield* TestClock.adjust("1 minute");
      chmodSync(folder, 0o700);
      // No other call: it tries again by itself.
      yield* TestClock.adjust("10 seconds");
      assert.include(readFileSync(path.join(folder, draftFileName("u-ada")), "utf8"), "Words");
      assert.isTrue(yield* keeper.write("u-ada"));
    }),
  );
});
