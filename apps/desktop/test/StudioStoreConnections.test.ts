import { assert, describe, it } from "@effect/vitest";
import type { ConnectionActivityEntry } from "@zeke/shared";
import { Deferred, Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  studioDbPath,
  StudioNotFoundError,
  studioSchemaVersion,
  type StudioStoreService,
} from "../src/main/studio/store/StudioStore.ts";
import { detailsOfFailure } from "../src/connectionActivity.ts";
import { connectionApprovalRecord } from "../src/connectionApproval.ts";
import type { UpstreamAnswer } from "../src/main/connections/connectionPorts.ts";
import { ConnectionStore } from "../src/main/connections/ConnectionStore.ts";
import { makeStudioConnectionPorts } from "../src/main/connections/studioConnectionPorts.ts";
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

/** For a test that reaches no app. */
const unused = () => Effect.die(new Error("No app is asked"));
const noApps = {
  apps: {
    listTools: unused,
    callTool: unused,
    isTurnedAway: () => false,
    statusOf: () => "ready" as const,
  },
  local: {
    upstream: {
      listTools: () => Promise.reject(new Error("unused")),
      callTool: () => Promise.reject(new Error("unused")),
    },
    statusOf: () => "ready" as const,
    acceptedAt: () => ({}),
    catalogAt: () => [],
    endIn: unused,
  },
  projectsChanged: unused,
};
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

/** Asks the person about a tool, as a call does before it leaves. */
const askAbout = (studio: StudioStoreService, runId: string, toolName: string) =>
  studio.createApproval(scopeA, {
    runId,
    kind: "tool",
    title: toolName,
    plainSummary: toolName,
    technicalDetails: connectionApprovalRecord({
      connection: { id: "conn-1", appId: null, name: "Tracker", accountLabel: null },
      tool: { name: toolName, title: toolName, group: "write", fingerprint },
      argumentsHash: "c".repeat(64),
      arguments: { text: "quiet-words" },
      argumentsBytes: 22,
      needsFullAccessConsent: false,
      canAllowForThread: true,
    }),
  });

const askingIn = (studio: StudioStoreService) =>
  Effect.gen(function* () {
    const { chatId } = yield* studio.createChat(scopeA, { title: "Thread" });
    const { run } = yield* startTestRun(studio, scopeA, chatId, "request", "Go");
    return {
      ask: (toolName: string) =>
        askAbout(studio, run.runId, toolName).pipe(Effect.map(({ approvalId }) => approvalId)),
    };
  });

/** How each tool's line ends. */
const endsIn = (studio: StudioStoreService) =>
  studio.listConnectionActivity(scopeA, { limit: 10 }).pipe(
    Effect.map(({ entries }) => {
      assert.notInclude(JSON.stringify(entries), "quiet-words");
      return Object.fromEntries(
        entries.map(({ toolName, outcome, finishedAt }) => [
          toolName,
          finishedAt === null ? "under way" : outcome,
        ]),
      );
    }),
  );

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

  it.effect("uses a connection in no project that is gone or archived", () =>
    withStudioStore(makeTempRoot(), (studio) =>
      Effect.gen(function* () {
        const [here, away] = [
          yield* studio.createProject(scopeA, { name: "Here" }),
          yield* studio.createProject(scopeA, { name: "Away" }),
        ];
        yield* studio.setConnectionProjects(scopeA, "conn-1", [here.projectId]);
        yield* studio.archiveProject(scopeA, away.projectId);
        for (const id of [away.projectId, "never-made"]) {
          const refused = yield* studio
            .setConnectionProjects(scopeA, "conn-1", [here.projectId, id])
            .pipe(Effect.flip);
          assert.instanceOf(refused, StudioNotFoundError);
        }
        assert.deepStrictEqual(yield* studio.getConnectionProjects(scopeA, "conn-1"), [
          here.projectId,
        ]);
      }),
    ),
  );

  it.effect("keeps a connection's projects, choices and allowances to their own workspace", () =>
    withStudioStore(makeTempRoot(), (studio) =>
      Effect.gen(function* () {
        const chat = yield* studio.createChat(scopeA, { title: "Here" });
        const { chatId } = chat;
        for (const projectId of ["p-1", "p-2"]) {
          yield* studio.createProject(scopeA, { projectId, name: projectId });
        }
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
        const inTime = { startedAt: daysAgo(30, minute), finishedAt: daysAgo(30, minute) };
        yield* studio.recordConnectionActivity(scopeA, activity("in time", inTime));
        const tooOld = { startedAt: daysAgo(30, -minute), finishedAt: daysAgo(30, -minute) };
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

  it.effect("deletes what gets too old while the workspace stays open", () =>
    // Before the store opens, so that what it does now and then isn't due for all the years since 1970.
    Effect.andThen(
      TestClock.setTime(Date.now()),
      withStudioStore(makeTempRoot(), (studio) =>
        Effect.gen(function* () {
          const almost = { startedAt: daysAgo(30, 90 * 60_000), finishedAt: daysAgo(29) };
          yield* studio.recordConnectionActivity(scopeA, activity("almost", almost));
          yield* studio.recordConnectionActivity(scopeA, activity("new"));
          const { ports } = yield* makeStudioConnectionPorts({
            store: yield* ConnectionStore,
            studio,
            ...noApps,
            hasSetAside: () => Effect.succeed(false),
            activityEnded: () => Effect.void,
          });
          yield* ports.workspaces.opened(scopeA);
          const left = studio
            .listConnectionActivity(scopeA, { limit: 10 })
            .pipe(Effect.map(({ entries }) => entries.map((entry) => entry.activityId)));
          yield* TestClock.adjust("1 hour");
          assert.deepStrictEqual(yield* left, ["new", "almost"]);
          yield* TestClock.adjust("1 hour");
          assert.deepStrictEqual(yield* left, ["new"]);
        }).pipe(Effect.provide(Layer.mock(ConnectionStore, { endsWithApp: true })), Effect.scoped),
      ),
    ),
  );

  it.effect("lets Studio go on when a project is archived, whatever the agents' side takes", () =>
    withStudioStore(makeTempRoot(), (studio) =>
      Effect.gen(function* () {
        const seen: Array<string> = [];
        const keychain = yield* Deferred.make<void>();
        const { ports } = yield* makeStudioConnectionPorts({
          store: yield* ConnectionStore,
          studio,
          ...noApps,
          local: { ...noApps.local, endIn: () => Effect.sync(() => void seen.push("ended")) },
          projectsChanged: () => Effect.sync(() => void seen.push("told")),
          hasSetAside: () => Effect.succeed(false),
          activityEnded: () => Effect.void,
        });
        yield* ports.directory.changes(() => Deferred.await(keychain));
        yield* ports.workspaces.projectGone?.(scopeA, "project") ?? Effect.void;
        assert.deepStrictEqual(seen, ["ended"]);
        yield* Deferred.succeed(keychain, undefined);
        yield* Effect.yieldNow;
        assert.deepStrictEqual(seen, ["ended", "told"]);
      }).pipe(Effect.provide(Layer.mock(ConnectionStore, { endsWithApp: true })), Effect.scoped),
    ),
  );

  it.effect("reads no more of a workspace that closes while it is asked", () =>
    withStudioStore(makeTempRoot(), (studio) =>
      Effect.gen(function* () {
        let close: Effect.Effect<void> = Effect.void;
        let listed = 0;
        const { projectId } = yield* studio.createProject(scopeA, { name: "Checkout" });
        const { ports, isUsedIn } = yield* makeStudioConnectionPorts({
          store: yield* ConnectionStore,
          studio: {
            ...studio,
            getConnectionProjects: (...of) =>
              studio.getConnectionProjects(...of).pipe(Effect.tap(() => close)),
            listProjects: (...of) =>
              Effect.suspend(() => {
                listed += 1;
                return studio.listProjects(...of);
              }),
          },
          ...noApps,
          local: { ...noApps.local, endIn: () => Effect.void },
          hasSetAside: () => Effect.succeed(false),
          activityEnded: () => Effect.void,
        });
        yield* ports.workspaces.opened(scopeA);
        assert.isTrue(yield* isUsedIn(scopeA, projectId, "conn-1"));
        assert.strictEqual(listed, 1);
        close = ports.workspaces.closing(scopeA);
        assert.isFalse(yield* isUsedIn(scopeA, projectId, "conn-1"));
        assert.strictEqual(listed, 1);
      }).pipe(Effect.provide(Layer.mock(ConnectionStore, { endsWithApp: true })), Effect.scoped),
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

  it.effect("keeps the line of a call under way through a clean-up and a clear", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      const old = { startedAt: daysAgo(31) };
      yield* withStudioStore(root, (studio) =>
        Effect.gen(function* () {
          yield* studio.recordConnectionActivity(scopeA, activity("old", old));
          yield* studio.recordConnectionActivity(scopeA, activity("under way"));
          const done = { finishedAt: daysAgo(0) };
          yield* studio.recordConnectionActivity(scopeA, activity("done", done));
          assert.strictEqual(yield* studio.pruneConnectionActivity(scopeA), 0);
          yield* studio.clearConnectionActivity(scopeA, "conn-1");
          assert.isDefined(
            yield* studio.finishConnectionActivity(scopeA, {
              activityId: "old",
              outcome: "approved",
            }),
          );
          yield* studio.recordConnectionActivity(scopeA, activity("old too", old));
        }),
      );
      yield* withStudioStore(root, (studio) =>
        Effect.gen(function* () {
          const { entries } = yield* studio.listConnectionActivity(scopeA, { limit: 10 });
          assert.deepStrictEqual(
            entries.map((entry) => [entry.activityId, entry.outcome]),
            [["under way", "unknown"]],
          );
          // The start ended the old one before it cleaned up.
          assert.strictEqual(yield* studio.pruneConnectionActivity(scopeA), 0);
        }),
      );
    }),
  );

  it.effect("keeps why a call failed that never left, but an answer says it better", () =>
    withStudioStore(makeTempRoot(), (studio) =>
      Effect.gen(function* () {
        const { ports } = yield* makeStudioConnectionPorts({
          store: yield* ConnectionStore,
          studio,
          ...noApps,
          hasSetAside: () => Effect.succeed(false),
          activityEnded: () => Effect.void,
        });
        yield* ports.workspaces.opened(scopeA);
        const endOf = (activityId: string, answer: UpstreamAnswer | null) =>
          Effect.gen(function* () {
            yield* studio.recordConnectionActivity(scopeA, activity(activityId, { details: [] }));
            yield* ports.activity.finishConnectionActivity(
              scopeA,
              {
                activityId,
                outcome: "failed",
                finishedAt: daysAgo(0),
                details: detailsOfFailure("signed_out"),
              },
              answer,
            );
            const { entries } = yield* studio.listConnectionActivity(scopeA, { limit: 10 });
            return entries.find((entry) => entry.activityId === activityId)?.details;
          });
        assert.deepStrictEqual(yield* endOf("a", null), detailsOfFailure("signed_out"));
        assert.deepStrictEqual(
          yield* endOf("b", { kind: "answered", content: [], isError: true }),
          detailsOfFailure("app_error"),
        );
      }).pipe(Effect.provide(Layer.mock(ConnectionStore, { endsWithApp: true })), Effect.scoped),
    ),
  );

  it.effect("says of a question the app closed on that nothing was sent", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      yield* withStudioStore(root, (studio) =>
        Effect.gen(function* () {
          const { chatId } = yield* studio.createChat(scopeA, { title: "Thread" });
          const { run } = yield* startTestRun(studio, scopeA, chatId, "request", "Go");
          yield* askAbout(studio, run.runId, "never_answered");
          const denied = yield* askAbout(studio, run.runId, "denied");
          yield* studio.decideApproval(scopeA, {
            approvalId: denied.approvalId,
            decision: "denied",
          });
          const { approvalId } = yield* askAbout(studio, run.runId, "left");
          yield* studio.recordConnectionActivity(
            scopeA,
            activity("left", { toolName: "left", approvalId }),
          );
        }),
      );
      const outcomes = withStudioStore(root, (studio) =>
        studio.listConnectionActivity(scopeA, { limit: 10 }).pipe(
          Effect.map(({ entries }) => {
            assert.notInclude(JSON.stringify(entries), "quiet-words");
            return Object.fromEntries(entries.map((entry) => [entry.toolName, entry.outcome]));
          }),
        ),
      );
      const expected = {
        never_answered: "expired",
        denied: "declined",
        left: "unknown",
      } as const;
      assert.deepStrictEqual(yield* outcomes, expected);
      // The next start adds nothing.
      assert.deepStrictEqual(yield* outcomes, expected);
    }),
  );

  it.effect("gives a question Zeke quit on before its line was saved one at the next start", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      yield* withStudioStore(root, (studio) =>
        Effect.gen(function* () {
          const { ask } = yield* askingIn(studio);
          for (const decision of ["approved", "denied"] as const) {
            const approvalId = yield* ask(decision);
            yield* studio.decideApproval(scopeA, { approvalId, decision });
            yield* studio.settleApproval(scopeA, approvalId);
          }
          yield* studio.expireApproval(scopeA, yield* ask("expired"));
          yield* studio.cancelApproval(scopeA, yield* ask("cancelled"));
          assert.deepStrictEqual(yield* endsIn(studio), {});
        }),
      );
      const expected = {
        // Nobody knows whether the call left after the yes.
        approved: "unknown",
        denied: "declined",
        expired: "expired",
        cancelled: "expired",
      };
      assert.deepStrictEqual(yield* withStudioStore(root, endsIn), expected);
      // The next start adds nothing, and what was cleared stays so.
      yield* withStudioStore(root, (studio) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(yield* endsIn(studio), expected);
          yield* studio.clearConnectionActivity(scopeA, "conn-1");
        }),
      );
      assert.deepStrictEqual(yield* withStudioStore(root, endsIn), {});
    }),
  );

  it.effect("has no call under way for a yes that was cancelled before the call could go on", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      yield* withStudioStore(root, (studio) =>
        Effect.gen(function* () {
          const { ask } = yield* askingIn(studio);
          for (const end of ["cancelApproval", "orphanApproval"] as const) {
            const approvalId = yield* ask(end);
            yield* studio.decideApproval(scopeA, { approvalId, decision: "approved" });
            yield* studio[end](scopeA, approvalId);
          }
          assert.deepStrictEqual(yield* endsIn(studio), {});
        }),
      );
      assert.deepStrictEqual(yield* withStudioStore(root, endsIn), {
        cancelApproval: "expired",
        orphanApproval: "expired",
      });
    }),
  );

  // The settle failed at first and is tried again, or a run that was stopped winds down.
  it.effect.each([
    ["settleApproval", "clearConnectionActivity"],
    ["settleApproval", "removeConnection"],
    ["cancelApproval", "clearConnectionActivity"],
    ["cancelApproval", "removeConnection"],
  ] as const)("brings no line back with a late %s after %s", ([close, take]) =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      yield* withStudioStore(root, (studio) =>
        Effect.gen(function* () {
          const { ask } = yield* askingIn(studio);
          const approvalId = yield* ask("late");
          if (close === "settleApproval") {
            yield* studio.decideApproval(scopeA, { approvalId, decision: "approved" });
          }
          yield* studio.recordConnectionActivity(
            scopeA,
            activity("ended", { approvalId, finishedAt: daysAgo(0) }),
          );
          yield* studio[take](scopeA, "conn-1");
          yield* studio[close](scopeA, approvalId);
          assert.deepStrictEqual(yield* endsIn(studio), {});
        }),
      );
      assert.deepStrictEqual(yield* withStudioStore(root, endsIn), {});
    }),
  );

  it.effect("keeps what closed before a clear away, and no question that was still open then", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      yield* withStudioStore(root, (studio) =>
        Effect.gen(function* () {
          const { ask } = yield* askingIn(studio);
          const open = yield* ask("open");
          yield* studio.expireApproval(scopeA, yield* ask("before"));
          yield* studio.clearConnectionActivity(scopeA, "conn-2");
          assert.deepStrictEqual(yield* endsIn(studio), {});
          yield* studio.clearConnectionActivity(scopeA, "conn-1");
          yield* studio.expireApproval(scopeA, open);
        }),
      );
      assert.deepStrictEqual(yield* withStudioStore(root, endsIn), { open: "expired" });
    }),
  );

  it.effect("brings no line back that got too old just before its question does", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      yield* withStudioStore(root, (studio) =>
        Effect.gen(function* () {
          const approvalId = yield* (yield* askingIn(studio)).ask("old");
          yield* studio.decideApproval(scopeA, { approvalId, decision: "approved" });
          yield* studio.settleApproval(scopeA, approvalId);
          const old = { approvalId, startedAt: daysAgo(31), finishedAt: daysAgo(0) };
          yield* studio.recordConnectionActivity(scopeA, activity("old", old));
          assert.strictEqual(yield* studio.pruneConnectionActivity(scopeA), 1);
        }),
      );
      assert.deepStrictEqual(yield* withStudioStore(root, endsIn), {});
    }),
  );

  it.effect("forgets what was cleared after 30 days, also while the workspace stays open", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      const remembered = () => {
        const db = new DatabaseSync(studioDbPath(root, scopeA), { readOnly: true });
        try {
          return db.prepare("SELECT approval_id FROM connection_activity_gone").all().length;
        } finally {
          db.close();
        }
      };
      yield* withStudioStore(root, (studio) =>
        Effect.gen(function* () {
          yield* studio.expireApproval(scopeA, yield* (yield* askingIn(studio)).ask("cleared"));
          yield* studio.clearConnectionActivity(scopeA, "conn-1");
          yield* studio.pruneConnectionActivity(scopeA);
          assert.strictEqual(remembered(), 1);
          const later = new Date(Date.now() + 31 * dayMillis).toISOString();
          yield* studio.pruneConnectionActivity(scopeA, later);
          assert.strictEqual(remembered(), 0);
        }),
      );
    }),
  );

  it.effect("gives a question that was still open when its app was disconnected no line", () =>
    Effect.gen(function* () {
      const root = makeTempRoot();
      yield* withStudioStore(root, (studio) =>
        Effect.gen(function* () {
          const { ask } = yield* askingIn(studio);
          const approvalId = yield* ask("open");
          yield* studio.removeConnection(scopeA, "conn-1");
          yield* studio.expireApproval(scopeA, approvalId);
        }),
      );
      assert.deepStrictEqual(yield* withStudioStore(root, endsIn), {});
    }),
  );

  it.effect("clears a connection's activity, or everything about it, and no other's", () =>
    withStudioStore(makeTempRoot(), (studio) =>
      Effect.gen(function* () {
        const { chatId } = yield* studio.createChat(scopeA, { title: "Thread" });
        yield* studio.createProject(scopeA, { projectId: "p-1", name: "Checkout" });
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
            activity(`act-${connectionId}`, { connectionId, finishedAt: daysAgo(0) }),
          );
          yield* studio.recordConnectionActivity(
            scopeA,
            activity(`under-way-${connectionId}`, { connectionId }),
          );
        }
        const idsLeft = Effect.gen(function* () {
          const { entries } = yield* studio.listConnectionActivity(scopeA, { limit: 10 });
          return {
            activity: entries.map((entry) => entry.activityId).toSorted(),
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
          activity: ["act-conn-2", "under-way-conn-1", "under-way-conn-2"],
          choices: ["conn-1", "conn-2"],
          allowances: ["conn-1", "conn-2"],
        });
        yield* studio.removeConnection(scopeA, "conn-1");
        assert.deepStrictEqual(yield* idsLeft, {
          activity: ["act-conn-2", "under-way-conn-2"],
          choices: ["conn-2"],
          allowances: ["conn-2"],
        });
        assert.isNull(yield* studio.getConnectionProjects(scopeA, "conn-1"));
        assert.deepStrictEqual(yield* studio.getConnectionProjects(scopeA, "conn-2"), ["p-1"]);
      }),
    ),
  );
});
