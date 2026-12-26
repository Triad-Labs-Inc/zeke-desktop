import { assert, describe, it } from "@effect/vitest";
import { draftKeyOf } from "@zeke/shared/draftKeys";
import { Effect } from "effect";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach } from "vitest";
import { makeDraftKeeper } from "../src/main/cache/draftKeeper.ts";
import { withTyped } from "../src/main/drafts/draftBook.ts";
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
        draftId: `id-${place.channelId}`,
        text,
        picked: [{ userId: "u-1", name: "Linus" }],
      },
      { newId: "id-new", changedAt: "2026-01-01T10:00:00.000Z", isOver: () => false },
    );
const filesIn = (folder: string) => readdirSync(folder);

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
      assert.deepEqual(yield* next.of("u-ada"), yield* first.of("u-ada"));
      assert.strictEqual(
        (yield* next.of("u-ada")).drafts.get(draftKeyOf(box("c-1")))?.text,
        "Ada's",
      );
    }),
  );

  it.effect("goes with the sign-out, takes nothing after it, and starts anew at a sign-in", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      const keeper = yield* makeDraftKeeper(folder);
      yield* keeper.change("u-ada", typed(box("c-1"), "Words"));
      yield* keeper.forget("u-ada", false);
      assert.isFalse(yield* keeper.change("u-ada", typed(box("c-1"), "Late words")));
      assert.deepEqual(filesIn(folder), []);
      yield* keeper.allow("u-ada");
      assert.strictEqual((yield* keeper.of("u-ada")).drafts.size, 0);
      assert.isTrue(yield* keeper.change("u-ada", typed(box("c-1"), "New words")));
      // A sign-in lost by itself keeps them.
      yield* keeper.forget("u-ada", true);
      assert.lengthOf(filesIn(folder), 1);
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

  it.effect("says when the words are not on the disk, and writes them with the next change", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      // A file where the folder should be: nothing can be written.
      writeFileSync(folder, "");
      const keeper = yield* makeDraftKeeper(folder);
      assert.isFalse(yield* keeper.change("u-ada", typed(box("c-1"), "Words")));
      assert.strictEqual((yield* keeper.of("u-ada")).drafts.size, 1);
    }),
  );

  it.effect("leaves no half-written copy behind after a crash", () =>
    Effect.gen(function* () {
      const folder = makeCacheFolder();
      mkdirSync(folder, { recursive: true });
      writeFileSync(path.join(folder, "abc.drafts.json.1234.tmp"), "Secret words");
      yield* makeDraftKeeper(folder);
      assert.deepEqual(filesIn(folder), []);
    }),
  );
});
