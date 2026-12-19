import { assert, describe, it } from "@effect/vitest";
import type { StudioActivityItem } from "@zeke/shared";
import { Effect } from "effect";
import { commitRunPayload, type CommitTarget } from "../src/main/studio/runnerEventCommitter.ts";
import { extractActivitiesForRun } from "../src/main/studio/studioProjection.ts";
import {
  createTempRootTracker,
  scopeA,
  startTestRun,
  withStudioStore,
} from "./studioStoreTestHelpers.ts";

const makeTempRoot = createTempRootTracker();

const at = "2026-12-16T08:00:00.000Z";

const step = (
  id: string,
  status: StudioActivityItem["status"],
  extra: Partial<StudioActivityItem> = {},
): StudioActivityItem => ({
  id,
  kind: "command",
  title: `Run ${id}`,
  detail: null,
  status,
  startedAt: at,
  finishedAt: status === "running" ? null : "2026-12-16T08:00:03.000Z",
  ...extra,
});

describe("runnerEventCommitter contentOffset", () => {
  it.effect("stamps each step with the assistant text length so far and keeps the first one", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        const chat = yield* store.createChat(scopeA, { title: "Offsets" });
        const started = yield* startTestRun(store, scopeA, chat.chatId, "req-offset", "Go");
        const target: CommitTarget = {
          scope: scopeA,
          runId: started.run.runId,
          chatId: chat.chatId,
        };
        const text = (delta: string) =>
          commitRunPayload(store, target, {
            _tag: "TextDelta",
            runId: target.runId,
            delta,
            createdAt: at,
          });
        const activity = (item: StudioActivityItem) =>
          commitRunPayload(store, target, { _tag: "ActivityEvent", runId: target.runId, item });

        // Before any text: offset 0, even with no assistant message yet.
        const first = yield* activity(step("think", "completed"));
        assert.strictEqual(first.outcome, "committed");
        assert.deepStrictEqual(
          first.detail?.kind === "activity_appended" ? first.detail.item.contentOffset : null,
          0,
        );

        // UTF-16 length, so "🚀" counts as 2.
        yield* text("Let me look 🚀.");
        const lookOffset = "Let me look 🚀.".length;
        const running = yield* activity(step("ls", "running"));
        assert.strictEqual(
          running.detail?.kind === "activity_appended" ? running.detail.item.contentOffset : null,
          lookOffset,
        );

        // A runner-sent offset never wins over Main's own count.
        yield* text("\n\nFound two files.");
        const finished = yield* activity(step("ls", "completed", { contentOffset: 9999 }));
        assert.strictEqual(
          finished.detail?.kind === "activity_appended" ? finished.detail.item.contentOffset : null,
          lookOffset + "\n\nFound two files.".length,
        );

        // The projection keeps where the step first appeared, not where it finished.
        const events = yield* store.listRunEvents(scopeA, target.runId);
        const items = extractActivitiesForRun(events);
        assert.deepStrictEqual(
          items.map((item) => [item.id, item.status, item.contentOffset]),
          [
            ["think", "completed", 0],
            ["ls", "completed", lookOffset],
          ],
        );
      }),
    ),
  );

  it.effect("decodes steps saved before offsets existed", () =>
    withStudioStore(makeTempRoot(), (store) =>
      Effect.gen(function* () {
        const chat = yield* store.createChat(scopeA, { title: "Legacy" });
        const started = yield* startTestRun(store, scopeA, chat.chatId, "req-legacy", "Go");
        const legacy = step("old", "completed");
        yield* store.appendRunEvent(scopeA, {
          runId: started.run.runId,
          kind: "activity",
          payload: legacy,
        });
        const items = extractActivitiesForRun(
          yield* store.listRunEvents(scopeA, started.run.runId),
        );
        assert.lengthOf(items, 1);
        assert.strictEqual(items[0]?.id, "old");
        assert.isFalse(items[0] !== undefined && "contentOffset" in items[0]);
      }),
    ),
  );

  it.effect(
    "tracks exact UTF-16 offsets across multiple chunks, surrogate pairs, and store reopen cache miss",
    () =>
      Effect.gen(function* () {
        const root = makeTempRoot();
        let runId = "";
        let expectedLen = 0;

        yield* withStudioStore(root, (store) =>
          Effect.gen(function* () {
            const chat = yield* store.createChat(scopeA, { title: "Cache miss" });
            const started = yield* startTestRun(store, scopeA, chat.chatId, "req-cache", "Go");
            runId = started.run.runId;
            const target: CommitTarget = { scope: scopeA, runId, chatId: chat.chatId };

            const chunk1 = "Part 1 🚀 ";
            const chunk2 = "Part 2 ✨";
            yield* commitRunPayload(store, target, {
              _tag: "TextDelta",
              runId,
              delta: chunk1,
              createdAt: at,
            });
            yield* commitRunPayload(store, target, {
              _tag: "TextDelta",
              runId,
              delta: chunk2,
              createdAt: at,
            });
            expectedLen = chunk1.length + chunk2.length;
            assert.strictEqual(yield* store.getAssistantContentLength(scopeA, runId), expectedLen);
          }),
        );

        // Reopen the SQLite store on the same root (fresh in-memory cache).
        // Startup reconciliation finalizes the partial message; getAssistantContentLength must
        // still return the exact UTF-16 length on cache miss.
        yield* withStudioStore(root, (store) =>
          Effect.gen(function* () {
            assert.strictEqual(yield* store.getAssistantContentLength(scopeA, runId), expectedLen);
          }),
        );
      }),
  );
});
