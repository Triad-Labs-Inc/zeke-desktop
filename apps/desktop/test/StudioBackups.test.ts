import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { keptStudioBackups, listStudioBackups } from "../src/main/studio/store/studioBackups.ts";
import {
  studioBackupsFolder,
  studioDbFileName,
  studioDbPath,
} from "../src/main/studio/store/studioStoreFiles.ts";
import {
  createTempRootTracker,
  scopeA,
  scopeB,
  scopeC,
  startTestRun,
  withStudioStore,
} from "./studioStoreTestHelpers.ts";

const makeRoot = createTempRootTracker();

const nameOn = (scope: typeof scopeA, day: string) =>
  studioDbFileName(scope).replace(/\.sqlite$/, `.${day}.sqlite`);

const titlesIn = (file: string) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db
      .prepare("SELECT title FROM chats")
      .all()
      .map((row) => row.title);
  } finally {
    db.close();
  }
};

describe("Studio backups", () => {
  it.effect("copies each open database once a day, readable by its owner only", () => {
    const root = makeRoot();
    return withStudioStore(root, (store) =>
      Effect.gen(function* () {
        yield* store.createChat(scopeA, { chatId: "chat-1", title: "First" });
        yield* store.openScope(scopeB);
        yield* store.backUpAll;
        const [copy, ...others] = listStudioBackups(root, scopeA);
        assert.isDefined(copy);
        assert.deepEqual(others, []);
        assert.deepEqual(titlesIn(copy), ["First"]);
        assert.strictEqual(statSync(copy).mode & 0o777, 0o600);
        assert.strictEqual(listStudioBackups(root, scopeB).length, 1);

        yield* store.createChat(scopeA, { chatId: "chat-2", title: "Second" });
        yield* store.backUpAll;
        assert.deepEqual(listStudioBackups(root, scopeA), [copy]);
        assert.deepEqual(titlesIn(copy), ["First"]);
      }),
    );
  });

  it.effect("keeps the newest copies, and leaves other workspaces' alone", () => {
    const root = makeRoot();
    const folder = studioBackupsFolder(root);
    mkdirSync(folder, { recursive: true });
    for (let day = 1; day <= keptStudioBackups; day += 1) {
      writeFileSync(path.join(folder, nameOn(scopeA, `2020-01-0${day}`)), "old");
    }
    writeFileSync(path.join(folder, nameOn(scopeB, "2020-01-01")), "old");
    return withStudioStore(root, (store) =>
      Effect.gen(function* () {
        yield* store.openScope(scopeA);
        yield* store.backUpAll;
        assert.strictEqual(listStudioBackups(root, scopeA).length, keptStudioBackups);
        assert.isFalse(existsSync(path.join(folder, nameOn(scopeA, "2020-01-01"))));
        assert.isTrue(existsSync(path.join(folder, nameOn(scopeB, "2020-01-01"))));
      }),
    );
  });

  it.effect("removes an account's copies with the account", () => {
    const root = makeRoot();
    return withStudioStore(root, (store) =>
      Effect.gen(function* () {
        yield* store.openScope(scopeA);
        yield* store.openScope(scopeB);
        yield* store.openScope(scopeC);
        yield* store.backUpAll;
        yield* store.closeScope(scopeA);
        yield* store.closeScope(scopeB);
        rmSync(studioDbPath(root, scopeA));
        rmSync(studioDbPath(root, scopeB));
        assert.isTrue(yield* store.hasAccountData(scopeA.accountId));
        yield* store.deleteAccountData(scopeA.accountId);
        assert.isFalse(yield* store.hasAccountData(scopeA.accountId));
        assert.deepEqual(readdirSync(studioBackupsFolder(root)), [
          path.basename(listStudioBackups(root, scopeC)[0]!),
        ]);
      }),
    );
  });

  it.effect("keeps the good copies when the database has lost its messages", () => {
    const root = makeRoot();
    const folder = studioBackupsFolder(root);
    mkdirSync(folder, { recursive: true });
    const before = nameOn(scopeA, "2020-01-01");
    writeFileSync(path.join(folder, before), "old");
    writeFileSync(path.join(folder, `${nameOn(scopeA, "2020-01-02")}.partial`), "cut off");
    return withStudioStore(root, (store) =>
      Effect.gen(function* () {
        yield* store.openScope(scopeA);
        const other = new DatabaseSync(studioDbPath(root, scopeA));
        other.exec("PRAGMA foreign_keys = OFF; DROP TABLE messages;");
        other.close();
        yield* store.backUpAll;
        assert.deepEqual(readdirSync(folder), [before]);
      }),
    );
  });

  it.effect("removes nothing through a linked backups folder", () => {
    const root = makeRoot();
    const elsewhere = makeRoot();
    writeFileSync(path.join(elsewhere, nameOn(scopeA, "2020-01-01")), "not ours");
    return withStudioStore(root, (store) =>
      Effect.gen(function* () {
        yield* store.openScope(scopeA);
        symlinkSync(elsewhere, studioBackupsFolder(root));
        yield* store.deleteAccountData(scopeA.accountId);
        assert.lengthOf(readdirSync(elsewhere), 1);
      }),
    );
  });

  it.effect("saves no copy of an account removed while it was being copied", () => {
    const root = makeRoot();
    return withStudioStore(root, (store) =>
      Effect.gen(function* () {
        yield* store.openScope(scopeA);
        yield* Effect.all([store.backUpAll, store.deleteAccountData(scopeA.accountId)], {
          concurrency: 2,
        });
        assert.deepEqual(readdirSync(studioBackupsFolder(root)), []);
      }),
    );
  });

  it.effect("clears held_runs from the backup copy and serializes concurrent backup runs", () => {
    const root = makeRoot();
    return withStudioStore(root, (store) =>
      Effect.gen(function* () {
        yield* store.createChat(scopeA, { chatId: "chat-held", title: "Held" });
        const started = yield* startTestRun(store, scopeA, "chat-held", "req-held-1", "hi");
        yield* store.holdRuns(scopeA, [started.run.runId], {
          provider: "codex",
          account: "acct-1",
          upstream: "openai",
          limitedAt: "2026-01-01T00:00:00.000Z",
          waitUntil: "2026-01-01T01:00:00.000Z",
          resetsAt: null,
          tries: 1,
          model: "gpt-5.4",
        });
        assert.lengthOf(yield* store.listHeldRuns(scopeA), 1);
        yield* Effect.all([store.backUpAll, store.backUpAll], { concurrency: 2 });
        const [copy] = listStudioBackups(root, scopeA);
        assert.isDefined(copy);
        const restored = new DatabaseSync(copy, { readOnly: true });
        try {
          const heldCount = restored.prepare("SELECT COUNT(*) AS count FROM held_runs").get();
          assert.strictEqual(heldCount?.count, 0);
        } finally {
          restored.close();
        }
      }),
    );
  });
});
