import { assert } from "@effect/vitest";
import {
  type StudioPermissionMode,
  type StudioRun,
  studioPermissionModes,
  type ZekeToolResponse,
} from "@zeke/shared";
import type { StudioLinkTarget } from "@zeke/shared/studioLinks";
import { studioMentionText } from "@zeke/shared/studioMentions";
import { Effect } from "effect";
import { RunnerSupervisor } from "../src/main/studio/RunnerSupervisor.ts";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { SpaceWriteFailed } from "../src/main/studio/StudioSpaceWriting.ts";
import type { StudioAnswerSpaceEditRequest } from "../src/studioIpc.ts";
import { type Agent, makeAgent } from "./studioQuestionTestHelpers.ts";
import { makeBaseTarget, waitForEffect } from "./studioRunnerTestHelpers.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";
import { makeSpaceWorld, type SpaceWorld } from "./studioSpaceWorld.ts";

/** Agents at work in Spaces, through the whole of Main, with a real store and docs in memory. */

export type Services = Studio | StudioStore | RunnerSupervisor;
export interface App {
  readonly agent: Agent;
  readonly world: SpaceWorld;
  readonly signOut: Effect.Effect<void>;
}

export const inApp = <A, E>(
  work: (app: App) => Effect.Effect<A, E, Services>,
  options: {
    /** Whether the person agreed that Full access edits their Spaces and Personal, or Spaces only. */
    readonly hasAgreed?: boolean | "spaces only";
    readonly world?: SpaceWorld;
    readonly storageRoot?: string;
    readonly studioRoot?: string;
  } = {},
) => {
  const { world = makeSpaceWorld(), hasAgreed = true, ...dirs } = options;
  const agent = makeAgent();
  const harness = makeStudioHarness({
    ...dirs,
    adapters: () => agent.adapters,
    mailboxDelays: { wakeMillis: 40, retryMillis: [40, 40] },
    workspace: world.workspace,
    spaceWriting: world.writing,
    notices: world.notices,
  });
  return Effect.gen(function* () {
    yield* (yield* RunnerSupervisor).waitUntilReady();
    if (hasAgreed !== false) {
      const fullAccessMayEditPersonal = hasAgreed === true;
      const saved = yield* (yield* Studio).updateSettings({
        fullAccessMayEditSpaces: true,
        fullAccessMayEditPersonal,
      });
      assert.isTrue(saved.ok && saved.data.fullAccessMayEditSpaces);
      assert.strictEqual(saved.ok && saved.data.fullAccessMayEditPersonal, hasAgreed === true);
    }
    return yield* work({ agent, world, signOut: harness.signOutAccount("acct-a") });
  }).pipe(Effect.provide(harness.layer));
};

export const failed = (reason: SpaceWriteFailed["reason"]) => new SpaceWriteFailed({ reason });
export const asking = studioPermissionModes.filter((mode) => mode !== "full_access");

export const tag = (kind: StudioLinkTarget["kind"], id: string) =>
  studioMentionText({ kind, id }, "It")!;

export const inMode = (permissionMode: StudioPermissionMode) => {
  const target = makeBaseTarget();
  return { ...target, options: { ...target.options, permissionMode } };
};

export const makeChat = (more: { parentChatId?: string; access?: "read_only" } = {}) =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    const { parentChatId, access } = more;
    const input = { title: "Launch", lastTarget: makeBaseTarget() };
    return parentChatId === undefined
      ? (yield* store.createChat(scopeA, input)).chatId
      : (yield* store.createChildChat(scopeA, {
          ...input,
          parentChatId,
          ...(access === undefined ? {} : { access }),
        })).chat.chatId;
  });

export const startTurn = (chatId: string, prompt: string, mode: StudioPermissionMode) =>
  Effect.gen(function* () {
    const started = yield* (yield* Studio).startRun({
      chatId,
      clientRequestId: crypto.randomUUID(),
      prompt,
      target: inMode(mode),
    });
    assert.isTrue(started.ok, JSON.stringify(started));
  });
/** Starts a turn as the person, and gives its place in `agent.inputs`. */
export const say = (
  agent: Agent,
  chatId: string,
  prompt: string,
  mode: StudioPermissionMode = "full_access",
) =>
  Effect.gen(function* () {
    const index = agent.inputs.length;
    yield* startTurn(chatId, prompt, mode);
    yield* waitForEffect(() => Effect.sync(() => agent.inputs.length > index));
    return index;
  });
/** A thread of its own with a turn at work. */
export const begin = (agent: Agent, mode?: StudioPermissionMode, prompt = "Fix the plan") =>
  Effect.gen(function* () {
    const chatId = yield* makeChat();
    return { chatId, index: yield* say(agent, chatId, prompt, mode) };
  });

export const listOf = (value: unknown): ReadonlyArray<unknown> =>
  Array.isArray(value) ? value : [];
export const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
export const dataOf = (response: ZekeToolResponse) => (response.ok ? response.data : undefined);
export const stateOf = (response: ZekeToolResponse) =>
  response.ok ? field(response.data, "state") : response.error;
export const wordsOf = (response: ZekeToolResponse) => (response.ok ? "" : response.message);

export const editsOf = (chatId: string) =>
  Effect.gen(function* () {
    const page = yield* (yield* Studio).getChatPage(chatId);
    return page.ok ? (page.data.spaceEdits ?? []) : [];
  });
export const onlyEdit = (chatId: string) =>
  editsOf(chatId).pipe(
    Effect.map((edits) => {
      assert.lengthOf(edits, 1);
      return edits[0]!;
    }),
  );
export const waitingIds = Effect.gen(function* () {
  return ((yield* (yield* Studio).getSnapshot).questionsForPerson ?? []).map(({ id }) => id);
});
export const press = (editId: string, action: StudioAnswerSpaceEditRequest["action"]) =>
  Effect.gen(function* () {
    return yield* (yield* Studio).answerSpaceEdit({ editId, action, expectedScope: scopeA });
  });
export const finish = (agent: Agent, index: number, chatId: string) =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    const { runId } = agent.inputs[index]!;
    agent.finish(index);
    yield* waitForEffect(() =>
      store
        .listRuns(scopeA, chatId)
        .pipe(
          Effect.map((runs: ReadonlyArray<StudioRun>) =>
            runs.some((run) => run.runId === runId && run.status === "completed"),
          ),
        ),
    );
  });
/** The prompt of the turn that comes next by itself. */
export const nextPrompt = (agent: Agent, index: number) =>
  Effect.gen(function* () {
    yield* waitForEffect(() => Effect.sync(() => agent.inputs.length > index));
    return agent.inputs[index]!.prompt;
  });
