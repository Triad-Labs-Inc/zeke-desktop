import { makeSpaceDocViews } from "../src/main/studio/studioSpaceDocViews.ts";
import { assert } from "@effect/vitest";
import type { RunTarget, StudioScope } from "@zeke/shared";
import { Effect } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach } from "vitest";
import {
  type StartRunInput,
  StudioInvalidInputError,
  StudioStore,
  studioDbPath,
  type StudioStoreService,
} from "../src/main/studio/store/StudioStore.ts";
import {
  type StudioNotices,
  type StudioSending,
  WorkspaceSendFailed,
} from "../src/main/studio/StudioSending.ts";
import {
  SpaceWriteFailed,
  type StudioSpaceWriting,
} from "../src/main/studio/StudioSpaceWriting.ts";
import {
  type StudioWorkspaceService,
  WorkspaceReadFailed,
} from "../src/main/studio/StudioWorkspace.ts";

export const defaultTarget: RunTarget = {
  providerInstanceId: "claude-code:default",
  provider: "claude-code",
  model: "claude-sonnet-4-6",
  options: {
    permissionMode: "supervised",
    reasoningEffort: "medium",
  },
};

export const scopeA: StudioScope = { accountId: "acct-1", workspaceId: "ws-1" };
export const scopeB: StudioScope = { accountId: "acct-1", workspaceId: "ws-2" };
export const scopeC: StudioScope = { accountId: "acct-2", workspaceId: "ws-1" };

export const createTempRootTracker = () => {
  const tempFolders: Array<string> = [];
  afterEach(() => {
    while (tempFolders.length > 0) {
      const folder = tempFolders.pop()!;
      rmSync(folder, { recursive: true, force: true });
    }
  });
  return () => {
    const folder = mkdtempSync(path.join(tmpdir(), "zeke-studio-store-test-"));
    tempFolders.push(folder);
    return folder;
  };
};

export const withStudioStore = <A, E>(
  storageRoot: string,
  work: (store: StudioStoreService) => Effect.Effect<A, E>,
): Effect.Effect<A, E> =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    return yield* work(store);
  }).pipe(Effect.provide(StudioStore.layer({ storageRoot, synchronous: "OFF" })));

/** Writes to a scope's database beside the open store, for rows only an older Zeke would have saved. */
export const runStudioSqlForTests = (
  storageRoot: string,
  scope: StudioScope,
  sql: string,
  ...params: ReadonlyArray<string>
): void => {
  const raw = new DatabaseSync(studioDbPath(storageRoot, scope));
  try {
    raw.exec("PRAGMA foreign_keys = ON;");
    raw.prepare(sql).run(...params);
  } finally {
    raw.close();
  }
};

/** Puts a thread in its codebase's main folder, as ones from before worktrees were always used are. */
export const moveToMainFolderForTests = (
  storageRoot: string,
  scope: StudioScope,
  chatId: string,
): void =>
  runStudioSqlForTests(
    storageRoot,
    scope,
    "UPDATE chats SET execution_mode = 'main' WHERE chat_id = ?",
    chatId,
  );

export const startTestRun = (
  store: StudioStoreService,
  scope: StudioScope,
  chatId: string,
  clientRequestId: string,
  prompt: string,
  extra?: Partial<Omit<StartRunInput, "chatId" | "clientRequestId" | "prompt">>,
) => store.startRun(scope, { chatId, clientRequestId, prompt, target: defaultTarget, ...extra });

export const assertInvalidInput = <A>(
  effect: Effect.Effect<A, unknown>,
  entity: string,
  field: string,
) =>
  Effect.gen(function* () {
    const err = yield* effect.pipe(Effect.flip);
    assert.instanceOf(err, StudioInvalidInputError);
    assert.strictEqual(err.entity, entity);
    assert.strictEqual(err.field, field);
  });

const refusedQuestion = () =>
  Effect.succeed({ ok: false, error: "not_found", message: "" } as const);

const unreachable = () => Effect.fail(new WorkspaceReadFailed({ reason: "unreachable" }));

/** A workspace whose server can't be reached, for tests that read nothing of it. */
export const noStudioWorkspace: StudioWorkspaceService = {
  origin: undefined,
  channels: unreachable,
  messages: unreachable,
  replies: unreachable,
  search: unreachable,
  members: unreachable,
  spaces: unreachable,
  docs: unreachable,
  doc: unreachable,
  docState: unreachable,
};

const unsent = () =>
  Effect.fail(new WorkspaceSendFailed({ reason: "unknown", message: "No server in this test." }));

/** For tests whose agents send nothing to the workspace. */
export const noStudioSending: StudioSending["Service"] = {
  channels: unsent,
  findDm: unsent,
  openDm: unsent,
  companiesIn: unsent,
  findSent: unsent,
  send: unsent,
};
export const noStudioSpaceWriting: StudioSpaceWriting["Service"] = {
  edit: () => Effect.fail(new SpaceWriteFailed({ reason: "unknown" })),
  editBoard: () => Effect.fail(new SpaceWriteFailed({ reason: "unknown" })),
  editDeck: () => Effect.fail(new SpaceWriteFailed({ reason: "unknown" })),
  editWorkbook: () => Effect.fail(new SpaceWriteFailed({ reason: "unknown" })),
  callState: () => Effect.fail(new SpaceWriteFailed({ reason: "unknown" })),
};

export const noStudioNotices: StudioNotices["Service"] = { show: () => Effect.void };

/** For tests of the other Zeke tools; `StudioQuestions.test.ts` has the real ones. */
export const noQuestionTools = {
  askUser: refusedQuestion,
  questionGuide: refusedQuestion,
  answerQuestion: refusedQuestion,
  passQuestion: refusedQuestion,
};

/** An agent that changes no Space, and has read none of their docs. */
export const noSpaceTools = () => ({
  spaceEditing: {
    editSpaceDoc: refusedQuestion,
    editSpaceWhiteboard: refusedQuestion,
    editSpaceSlides: refusedQuestion,
    editSpaceSheets: refusedQuestion,
    spaceLost: () => Effect.void,
  },
  spaceDocViews: makeSpaceDocViews(),
});
