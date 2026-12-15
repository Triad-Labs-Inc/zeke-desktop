import { assert } from "@effect/vitest";
import type { RunTarget, StudioScope } from "@zeke/shared";
import { Effect } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach } from "vitest";
import {
  type StartRunInput,
  StudioInvalidInputError,
  StudioStore,
  type StudioStoreService,
} from "../src/main/studio/store/StudioStore.ts";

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
  }).pipe(Effect.provide(StudioStore.layer({ storageRoot })));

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
