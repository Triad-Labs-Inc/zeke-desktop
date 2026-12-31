import { assert, describe, it } from "@effect/vitest";
import type { ConnectionActivityEntry } from "@zeke/shared";
import { Effect } from "effect";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  studioDbPath,
  StudioNotFoundError,
  studioSchemaVersion,
} from "../src/main/studio/store/StudioStore.ts";
import { studioMigrations } from "../src/main/studio/store/studioMigrations.ts";
import {
  assertInvalidInput,
  createTempRootTracker,
  scopeA,
  scopeB,
  scopeC,
  startTestRun,
  withStudioStore,
} from "./studioStoreTestHelpers.ts";

const makeTempRoot = createTempRootTracker();
const fingerprint = "b".repeat(64);
const dayMillis = 24 * 60 * 60 * 1000;
const daysAgo = (days: number, millis = 0) =>
  new Date(Date.now() - days * dayMillis + millis).toISOString();

const activity = (
  activityId: string,
  extra: Partial<ConnectionActivityEntry> = {},
): ConnectionActivityEntry => ({
  activityId,
  connectionId: "conn-1",
  appName: "Tracker",
  toolName: "create_issue",
  title: "Create an issue",
  group: "write",
  outcome: "approved",
  details: [{ label: "Title", value: "Broken link" }],
  link: null,
  provider: "codex",
  chatId: null,
  runId: "run-1",
  approvalId: null,
  startedAt: daysAgo(0),
  finishedAt: null,
  ...extra,
});

describe("StudioStore connections", () => {
  it.effect("migrates a database from the version before, with all that is in it", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      const dbPath = studioDbPath(root, scopeA);
      mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
      const seed = new DatabaseSync(dbPath);
      try {
        for (const [version, migrate] of studioMigrations.slice(0, 23).entries()) {
          migrate(seed, dbPath);
          seed.exec(`PRAGMA user_version = ${version + 1};`);
        }
        const at = daysAgo(1);
        seed
          .prepare(
            `INSERT INTO chats (chat_id, title, status, created_at, updated_at, root_chat_id)
             VALUES ('chat-old', 'Old thread', 'active', ?, ?, 'chat-old')`,
          )
          .run(at, at);
        seed
          .prepare(
            `INSERT INTO messages (message_id, chat_id, seq, role, content, created_at, updated_at)
             VALUES ('message-old', 'chat-old', 0, 'user', 'Hello', ?, ?)`,
          )
          .run(at, at);
        seed
          .prepare("INSERT INTO studio_settings VALUES ('full_access_may_send', 'true', ?)")
          .run(at);
      } finally {
        seed.close();
      }

      yield* withStudioStore(root, (studio) =>
        Effect.gen(function* () {
          yield* studio.openScope(scopeA);
          assert.strictEqual((yield* studio.getChat(scopeA, "chat-old"))?.title, "Old thread");
          assert.deepStrictEqual(
            (yield* studio.listMessages(scopeA, "chat-old")).map((message) => message.content),
            ["Hello"],
          );
          const settings = yield* studio.getSettings(scopeA);
          assert.isTrue(settings.fullAccessMaySend);
          assert.isFalse(settings.fullAccessMayUseApps);
          assert.isNull(yield* studio.getConnectionProjects(scopeA, "conn-1"));
          yield* studio.setConnectionChoice(scopeA, "chat-old", "conn-1", true);
        }),
      );
      const after = new DatabaseSync(dbPath, { readOnly: true });
      try {
        assert.strictEqual(
          after.prepare("PRAGMA user_version").get()?.user_version,
          studioSchemaVersion,
        );
      } finally {
        after.close();
      }
    }),
  );

  it.effect("keeps a connection's projects, choices and allowances to their own workspace", () =>
    withStudioStore(makeTempRoot(), (studio) =>
      Effect.gen(function* () {
        const chat = yield* studio.createChat(scopeA, { title: "Here" });
        const { chatId } = chat;
        yield* studio.setConnectionProjects(scopeA, "conn-1", ["p-1", "p-1", "p-2"]);
        yield* studio.setConnectionProjects(scopeA, "conn-2", []);
        yield* studio.setConnectionChoice(scopeA, chatId, "conn-1", true);
        yield* studio.setConnectionChoice(scopeA, chatId, "conn-1", false);
        const allowed = { chatId, connectionId: "conn-1", toolName: "create_issue" };
        yield* studio.allowConnectionTool(scopeA, { ...allowed, fingerprint: "a".repeat(64) });
        yield* studio.allowConnectionTool(scopeA, { ...allowed, fingerprint });
        yield* studio.recordConnectionActivity(scopeA, activity("act-1", { chatId }));

        assert.deepStrictEqual(yield* studio.getConnectionProjects(scopeA, "conn-1"), [
          "p-1",
          "p-2",
        ]);
        // None is not the same as all.
        assert.deepStrictEqual(yield* studio.getConnectionProjects(scopeA, "conn-2"), []);
        assert.deepStrictEqual(yield* studio.listConnectionChoices(scopeA, chatId), [
          { connectionId: "conn-1", isOn: false },
        ]);
        assert.deepStrictEqual(yield* studio.listConnectionAllowances(scopeA, chatId), [
          { connectionId: "conn-1", toolName: "create_issue", fingerprint },
        ]);

        for (const other of [scopeB, scopeC]) {
          assert.isNull(yield* studio.getConnectionProjects(other, "conn-1"));
          assert.deepStrictEqual(yield* studio.listConnectionChoices(other, chatId), []);
          assert.deepStrictEqual(yield* studio.listConnectionAllowances(other, chatId), []);
          const { entries } = yield* studio.listConnectionActivity(other, { limit: 10 });
          assert.deepStrictEqual(entries, []);
          const refused = yield* studio
            .setConnectionChoice(other, chatId, "conn-1", true)
            .pipe(Effect.flip);
          assert.instanceOf(refused, StudioNotFoundError);
        }

        yield* studio.setConnectionProjects(scopeA, "conn-1", null);
        assert.isNull(yield* studio.getConnectionProjects(scopeA, "conn-1"));
        yield* assertInvalidInput(
          studio.allowConnectionTool(scopeA, { ...allowed, fingerprint: "short" }),
          "connection",
          "fingerprint",
        );
      }),
    ),
  );

  it.effect("deleting a thread takes its choices and allowances, and keeps what was done", () =>
    withStudioStore(makeTempRoot(), (studio) =>
      Effect.gen(function* () {
        const { chatId } = yield* studio.createChat(scopeA, { title: "Gone soon" });
        const { chatId: keptId } = yield* studio.createChat(scopeA, { title: "Stays" });
        const run = yield* startTestRun(studio, scopeA, chatId, "request-1", "Go");
        for (const id of [chatId, keptId]) {
          yield* studio.setConnectionChoice(scopeA, id, "conn-1", true);
          yield* studio.allowConnectionTool(scopeA, {
            chatId: id,
            connectionId: "conn-1",
            toolName: "create_issue",
            fingerprint,
          });
        }
        const { runId } = run.run;
        yield* studio.recordConnectionActivity(scopeA, activity("act-1", { chatId, runId }));
        yield* studio.deleteChat(scopeA, chatId);

        assert.deepStrictEqual(yield* studio.listConnectionChoices(scopeA, chatId), []);
        assert.deepStrictEqual(yield* studio.listConnectionAllowances(scopeA, chatId), []);
        assert.lengthOf(yield* studio.listConnectionChoices(scopeA, keptId), 1);
        assert.lengthOf(yield* studio.listConnectionAllowances(scopeA, keptId), 1);
        const { entries } = yield* studio.listConnectionActivity(scopeA, { limit: 10 });
        assert.deepStrictEqual(
          entries.map((entry) => [entry.activityId, entry.chatId, entry.runId]),
          [["act-1", null, runId]],
        );
      }),
    ),
  );

  it.effect("records a call once, and its first end counts", () =>
    withStudioStore(makeTempRoot(), (studio) =>
      Effect.gen(function* () {
        const begun = activity("act-1");
        assert.deepStrictEqual(yield* studio.recordConnectionActivity(scopeA, begun), begun);
        const again = yield* studio.recordConnectionActivity(scopeA, { ...begun, title: "Other" });
        assert.strictEqual(again.title, begun.title);

        const finishedAt = daysAgo(0);
        const finished = yield* studio.finishConnectionActivity(scopeA, {
          activityId: "act-1",
          outcome: "failed",
          link: "https://example.com/issues/1",
          finishedAt,
        });
        assert.deepStrictEqual(finished, {
          ...begun,
          outcome: "failed",
          link: "https://example.com/issues/1",
          finishedAt,
        });
        const late = yield* studio.finishConnectionActivity(scopeA, {
          activityId: "act-1",
          outcome: "approved",
        });
        assert.deepStrictEqual(late, finished);
        const cleared = yield* studio.finishConnectionActivity(scopeA, {
          activityId: "act-none",
          outcome: "approved",
        });
        assert.isUndefined(cleared);
        yield* assertInvalidInput(
          studio.recordConnectionActivity(scopeA, activity("act-2", { title: "" })),
          "connection_activity",
          "entry",
        );
      }),
    ),
  );

  it.effect("pages through activity, newest first, also of the same instant", () =>
    withStudioStore(makeTempRoot(), (studio) =>
      Effect.gen(function* () {
        const instant = daysAgo(1);
        for (const id of ["a", "b", "c"]) {
          yield* studio.recordConnectionActivity(scopeA, activity(id, { startedAt: instant }));
        }
        const other = { connectionId: "conn-2", startedAt: daysAgo(0) };
        yield* studio.recordConnectionActivity(scopeA, activity("other", other));

        const first = yield* studio.listConnectionActivity(scopeA, {
          connectionId: "conn-1",
          limit: 2,
        });
        assert.deepStrictEqual(
          first.entries.map((entry) => entry.activityId),
          ["c", "b"],
        );
        assert.isNotNull(first.next);
        const second = yield* studio.listConnectionActivity(scopeA, {
          connectionId: "conn-1",
          limit: 2,
          ...(first.next === null ? {} : { before: first.next }),
        });
        assert.deepStrictEqual(
          second.entries.map((entry) => entry.activityId),
          ["a"],
        );
        assert.isNull(second.next);
        const all = yield* studio.listConnectionActivity(scopeA, { limit: 10 });
        assert.deepStrictEqual(
          all.entries.map((entry) => entry.activityId),
          ["other", "c", "b", "a"],
        );
      }),
    ),
  );

  it.effect("keeps activity for 30 days", () =>
    withStudioStore(makeTempRoot(), (studio) =>
      Effect.gen(function* () {
        const minute = 60_000;
        const inTime = { startedAt: daysAgo(30, minute) };
        yield* studio.recordConnectionActivity(scopeA, activity("in time", inTime));
        const tooOld = { startedAt: daysAgo(30, -minute) };
        yield* studio.recordConnectionActivity(scopeA, activity("too old", tooOld));
        const { entries } = yield* studio.listConnectionActivity(scopeA, { limit: 10 });
        assert.deepStrictEqual(
          entries.map((entry) => entry.activityId),
          ["in time"],
        );
        assert.strictEqual(yield* studio.pruneConnectionActivity(scopeA), 1);
        assert.strictEqual(yield* studio.pruneConnectionActivity(scopeA), 0);
        const later = new Date(Date.now() + dayMillis).toISOString();
        assert.strictEqual(yield* studio.pruneConnectionActivity(scopeA, later), 1);
      }),
    ),
  );

  it.effect("says of a call the app closed on that nobody knows what became of it", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      const done = activity("done", { finishedAt: daysAgo(0) });
      yield* withStudioStore(root, (studio) =>
        Effect.gen(function* () {
          yield* studio.recordConnectionActivity(scopeA, activity("under way"));
          yield* studio.recordConnectionActivity(scopeA, done);
        }),
      );
      yield* withStudioStore(root, (studio) =>
        Effect.gen(function* () {
          const { entries } = yield* studio.listConnectionActivity(scopeA, { limit: 10 });
          const lost = entries.find((entry) => entry.activityId === "under way");
          assert.strictEqual(lost?.outcome, "unknown");
          assert.isNotNull(lost?.finishedAt);
          assert.deepStrictEqual(
            entries.find((entry) => entry.activityId === "done"),
            done,
          );
        }),
      );
    }),
  );

  it.effect("clears a connection's activity, or everything about it, and no other's", () =>
    withStudioStore(makeTempRoot(), (studio) =>
      Effect.gen(function* () {
        const { chatId } = yield* studio.createChat(scopeA, { title: "Thread" });
        for (const connectionId of ["conn-1", "conn-2"]) {
          yield* studio.setConnectionProjects(scopeA, connectionId, ["p-1"]);
          yield* studio.setConnectionChoice(scopeA, chatId, connectionId, true);
          yield* studio.allowConnectionTool(scopeA, {
            chatId,
            connectionId,
            toolName: "create_issue",
            fingerprint,
          });
          yield* studio.recordConnectionActivity(
            scopeA,
            activity(`act-${connectionId}`, { connectionId }),
          );
        }
        const idsLeft = Effect.gen(function* () {
          const { entries } = yield* studio.listConnectionActivity(scopeA, { limit: 10 });
          return {
            activity: entries.map((entry) => entry.connectionId),
            choices: (yield* studio.listConnectionChoices(scopeA, chatId)).map(
              (choice) => choice.connectionId,
            ),
            allowances: (yield* studio.listConnectionAllowances(scopeA, chatId)).map(
              (allowance) => allowance.connectionId,
            ),
          };
        });
        yield* studio.clearConnectionActivity(scopeA, "conn-1");
        assert.deepStrictEqual(yield* idsLeft, {
          activity: ["conn-2"],
          choices: ["conn-1", "conn-2"],
          allowances: ["conn-1", "conn-2"],
        });
        yield* studio.removeConnection(scopeA, "conn-1");
        assert.deepStrictEqual(yield* idsLeft, {
          activity: ["conn-2"],
          choices: ["conn-2"],
          allowances: ["conn-2"],
        });
        assert.isNull(yield* studio.getConnectionProjects(scopeA, "conn-1"));
        assert.deepStrictEqual(yield* studio.getConnectionProjects(scopeA, "conn-2"), ["p-1"]);
      }),
    ),
  );
});
