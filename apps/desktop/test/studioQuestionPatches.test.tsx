import type { StudioChat, StudioThreadMessage } from "@zeke/shared";
import { topLevelStudioChatPlace } from "@zeke/shared/studioState";
import { describe, expect, it, vi } from "vitest";
import { applyChatPatches } from "../src/renderer/lib/studioPatches.ts";
import { createStudioStore } from "../src/renderer/lib/studioStore.ts";
import type { StudioChatPage, StudioPatch } from "../src/studioIpc.ts";
import { emptyStudioSnapshot, fakeStudioApi } from "./fakeStudio.ts";

const scope = { accountId: "acct-ada", workspaceId: "w-engine" };

const question = (id: string, minute: number, fromChatId = "chat"): StudioThreadMessage => ({
  id,
  fromChatId,
  fromLabel: "Launch",
  fromRunId: "run",
  toChatId: null,
  kind: "question",
  body: `${id}?`,
  payload: null,
  inReplyTo: null,
  state: "pending",
  createdAt: `2026-01-01T00:0${minute}:00.000Z`,
  deliveredRunId: null,
  deliveredAt: null,
});

const openStore = async (answer?: Parameters<typeof fakeStudioApi>[0]["studioHandlers"]) => {
  const fake = fakeStudioApi({
    studioSnapshot: { ...emptyStudioSnapshot(scope), questionsForPerson: [question("b", 2)] },
    ...(answer === undefined ? {} : { studioHandlers: answer }),
  });
  const store = createStudioStore(() => fake.api);
  store.getState().actions.setScope(scope);
  await vi.waitFor(() => expect(store.getState().snapshotLoaded).toBe(true));
  const apply = (...patches: ReadonlyArray<StudioPatch>) => {
    const { scopeRevision } = store.getState();
    store.getState().actions.applyChangedEvent({
      ...scope,
      stream: "scope",
      baseRevision: scopeRevision,
      nextRevision: scopeRevision + 1,
      patches,
    });
  };
  const ids = () => store.getState().questionsForPerson.map(({ id }) => id);
  return { fake, store, apply, ids };
};

describe("the window's open questions", () => {
  it("follow what Main sends, oldest first and each once", async () => {
    const { apply, ids } = await openStore();
    expect(ids()).toEqual(["b"]);
    const added = [question("a", 1), question("b", 2), question("c", 3, "other")];
    apply({ kind: "questions_for_person", questions: added });
    expect(ids()).toEqual(["a", "b", "c"]);
    apply({ kind: "questions_closed", questionIds: ["b", "unknown"] });
    expect(ids()).toEqual(["a", "c"]);
    apply({ kind: "chat_deleted", chatId: "chat" });
    expect(ids()).toEqual(["c"]);
  });

  it("say whether an answer counted, and why not", async () => {
    const taken = { question: question("b", 2), answer: null, closedBy: null };
    let isOpen = true;
    const { store, fake } = await openStore({
      answerStudioQuestion: async () => {
        if (!isOpen) {
          return { ok: false, error: "invalid_state", message: "Already answered." };
        }
        isOpen = false;
        return { ok: true, data: { question: taken } };
      },
    });
    const { answerQuestion } = store.getState().actions;
    expect(await answerQuestion("b", { kind: "skip" })).toEqual({ kind: "saved" });
    expect(await answerQuestion("b", { kind: "skip" })).toEqual({
      kind: "failed",
      reason: "Already answered.",
    });
    expect(store.getState().actionError).toBeNull();
    // Refused once the window is elsewhere: that is no word on the answer.
    const leaving = answerQuestion("b", { kind: "skip" });
    store.getState().actions.setScope({ ...scope, workspaceId: "w-other" });
    expect(await leaving).toEqual({ kind: "left" });
    const [call] = fake.studioCalls.filter(({ name }) => name === "answerStudioQuestion");
    expect(call?.args).toEqual([
      { questionId: "b", reply: { kind: "skip" }, expectedScope: scope },
    ]);
  });

  it("change in the thread that asked, in place", () => {
    const now = "2026-01-01T00:00:00.000Z";
    const chat: StudioChat = {
      chatId: "chat",
      title: "Launch",
      titleSource: "auto",
      ...topLevelStudioChatPlace,
      projectId: null,
      codebaseId: null,
      executionMode: "project_only",
      worktreePath: null,
      worktreeBranch: null,
      status: "active",
      workDir: null,
      draftText: "",
      lastTarget: null,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };
    const page: StudioChatPage = {
      scope,
      chatId: "chat",
      chatRevision: 0,
      chat,
      messages: [],
      runs: [],
      approvals: [],
      activities: {},
      handoffReceipts: {},
    };
    const change = (from: StudioChatPage, id: string, answer: StudioThreadMessage | null) =>
      applyChatPatches(
        from,
        [
          {
            kind: "thread_question_changed",
            chatId: "chat",
            question: { question: question(id, 1), answer, closedBy: null },
          },
        ],
        from.chatRevision + 1,
      );
    const answer: StudioThreadMessage = { ...question("a1", 2), kind: "answer", inReplyTo: "a" };
    const asked = change(change(page, "a", null), "b", null);
    const answered = change(asked, "a", answer);
    expect(answered.questions?.map((each) => [each.question.id, each.answer?.id])).toEqual([
      ["a", "a1"],
      ["b", undefined],
    ]);
    const removed = applyChatPatches(
      answered,
      [{ kind: "thread_question_removed", chatId: "chat", questionId: "a" }],
      answered.chatRevision + 1,
    );
    expect(removed.questions?.map((each) => each.question.id)).toEqual(["b"]);
  });
});
