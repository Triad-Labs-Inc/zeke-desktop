// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { StudioRun, StudioThreadMessage } from "@zeke/shared";
import type { StudioThreadQuestion } from "@zeke/shared/studioQuestions";
import {
  type StudioSpaceEdit,
  studioSpaceEditQuestion,
  studioSpaceEditQuestionPayload,
} from "@zeke/shared/studioSpaceEdits";
import { docKinds } from "@zeke/shared/docRules";
import { topLevelStudioChatPlace } from "@zeke/shared/studioState";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioQuestionCard } from "../src/renderer/components/studio/studio-question-card.tsx";
import {
  StudioEditedSpaces,
  StudioSpaceEditOutcome,
} from "../src/renderer/components/studio/studio-space-edit.tsx";
import { clearStudioPlaces, studioPlaces } from "../src/renderer/lib/studioPlaces.ts";
import { resetQuestionAnsweringForTests } from "../src/renderer/lib/studioQuestionAnswers.ts";
import { resetStudioQuestionFocusForTests } from "../src/renderer/lib/studioQuestionFocus.ts";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import {
  type StudioAnswerSpaceEditRequest,
  type StudioChatPage,
  studioChatStream,
  type StudioZekeApi,
} from "../src/studioIpc.ts";
import { emptyStudioSnapshot } from "./fakeStudio.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";
import { fakeRun } from "./studioThreadFixtures.ts";

// The guard against a second press has its own tests; these press at once.
vi.mock("../src/renderer/lib/pressInPlace.ts", () => ({ usePressInPlace: () => undefined }));

installDialogShims();

afterEach(() => {
  cleanup();
  studioStore.getState().actions.resetForTests();
  resetQuestionAnsweringForTests();
  resetStudioQuestionFocusForTests();
  clearStudioPlaces();
  window.sessionStorage.clear();
  vi.unstubAllGlobals();
});

const scope = { accountId: adaAccount.id, workspaceId: "w-engine" };
const now = "2026-01-01T10:24:00.000Z";

const editOf = (more: Partial<StudioSpaceEdit> = {}): StudioSpaceEdit => ({
  id: "e1",
  chatId: "main",
  runId: "r1",
  status: "waiting",
  isAsked: true,
  docId: "d-plan",
  docKind: "doc",
  title: "Launch plan",
  spaceName: "Fernhill",
  agent: "Claude Code",
  changedBy: [],
  isUnsure: false,
  failure: null,
  createdAt: now,
  settledAt: null,
  ...more,
});
const questionOf = (
  edit: StudioSpaceEdit,
  more: Partial<StudioThreadMessage> = {},
): StudioThreadMessage => ({
  id: edit.id,
  fromChatId: "main",
  fromLabel: "Launch",
  fromRunId: edit.runId,
  toChatId: null,
  kind: "question",
  body: studioSpaceEditQuestion(edit),
  payload: studioSpaceEditQuestionPayload,
  inReplyTo: null,
  state: "pending",
  createdAt: now,
  deliveredRunId: null,
  deliveredAt: null,
  ...more,
});

const openCard = async (
  edit: StudioSpaceEdit,
  options: {
    readonly answer?: StudioZekeApi["answerStudioSpaceEdit"];
    readonly entry?: Partial<StudioThreadQuestion>;
  } = {},
) => {
  const calls: Array<StudioAnswerSpaceEditRequest> = [];
  const chat = {
    chatId: "main",
    title: "Launch",
    titleSource: "auto",
    ...topLevelStudioChatPlace,
    parentChatId: null,
    rootChatId: null,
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
  } as const;
  const page: StudioChatPage = {
    scope,
    chatId: "main",
    chatRevision: 1,
    chat,
    messages: [],
    runs: [],
    approvals: [],
    activities: {},
    handoffReceipts: {},
    spaceEdits: [edit],
  };
  stubZeke({
    studioHandlers: {
      getStudioSnapshot: () =>
        Promise.resolve({
          ...emptyStudioSnapshot(scope),
          chats: [
            { chat, activeRunStatus: null, pendingApprovalCount: 0, hasInterruptedRun: false },
          ],
        }),
      getStudioChatPage: () => Promise.resolve({ ok: true, data: page }),
      answerStudioSpaceEdit: (request) => {
        calls.push(request);
        return options.answer?.(request) ?? Promise.resolve({ ok: true, data: { edit } });
      },
    },
  });
  const { actions } = studioStore.getState();
  act(() => {
    actions.setScope(scope);
    actions.setVisible(true);
  });
  await waitFor(() => expect(studioStore.getState().snapshotLoaded).toBe(true));
  await act(() => actions.selectChat("main"));
  const entry = { question: questionOf(edit), answer: null, closedBy: null, ...options.entry };
  const { container } = render(<StudioQuestionCard entry={entry} />);
  return { calls, container, user: userEvent.setup() };
};

const button = (name: string) => screen.getByRole("button", { name });

describe("the card of a change an agent wants to make in a Space", () => {
  it("says which doc, where, why it asks and what happens", async () => {
    const { container } = await openCard(editOf());
    expect(screen.getByText("Waiting for your reply")).toBeTruthy();
    expect(screen.getByText("Doc in Fernhill")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Edit Launch plan?" })).toBeTruthy();
    expect(
      screen.getByText(
        "You didn’t tag Fernhill. Changes go live for everyone there, and you can undo them.",
      ),
    ).toBeTruthy();
    expect(screen.getAllByRole("button").map(({ textContent }) => textContent)).toEqual([
      "Allow",
      "Decline",
    ]);
    expect(container.innerHTML).not.toMatch(/border-l-/);
  });

  it("says of one in Personal that it is there, and who sees the change", async () => {
    const { container } = await openCard(editOf({ spaceName: null }));
    expect(screen.getByText("Doc in Personal")).toBeTruthy();
    expect(
      screen.getByText(
        "You didn’t tag Launch plan. Changes show at once, also for anyone you shared it with, and you can undo them.",
      ),
    ).toBeTruthy();
    expect(container.textContent).not.toContain("everyone there");
  });

  it.each([
    ["whiteboard", "Whiteboard in Fernhill"],
    ["slides", "Slides in Fernhill"],
    ["sheets", "Sheet in Fernhill"],
  ] as const)("says that it is one of kind %s", async (docKind, place) => {
    await openCard(editOf({ docKind, title: "Onboarding ideas" }));
    expect(screen.getByText(place)).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Edit Onboarding ideas?" })).toBeTruthy();
    expect(screen.queryByText(/^Doc in/)).toBeNull();
  });

  it.each([
    ["Allow", "allow", "Allowing…"],
    ["Decline", "decline", "Declining…"],
  ] as const)("on %s, tells main once and waits for it", async (name, action, saving) => {
    const { calls, user } = await openCard(editOf(), { answer: () => new Promise(() => {}) });
    await user.click(button(name));
    expect(calls).toEqual([{ editId: "e1", action, expectedScope: scope }]);
    expect(button(saving).hasAttribute("disabled")).toBe(true);
    for (const each of screen.getAllByRole("button")) await user.click(each);
    expect(calls).toHaveLength(1);
  });

  it("says why it did not work, and that it may have been changed", async () => {
    const { user } = await openCard(editOf({ isUnsure: true }), {
      answer: () =>
        Promise.resolve({ ok: false, error: "invalid_state", message: "Zeke is offline." }),
    });
    expect(screen.getByText(/it is never changed twice/)).toBeTruthy();
    await user.click(button("Allow"));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Zeke is offline."));
    expect(button("Allow").hasAttribute("disabled")).toBe(false);
  });

  it("turns into one line once main tells what became of it", async () => {
    await openCard(editOf());
    act(() => {
      studioStore.getState().actions.applyChangedEvent({
        ...scope,
        stream: studioChatStream("main"),
        baseRevision: 1,
        nextRevision: 2,
        patches: [
          {
            kind: "space_edit_changed",
            chatId: "main",
            edit: editOf({ status: "changed_first", changedBy: ["Jonah Reyes"], settledAt: now }),
          },
        ],
      });
    });
    await waitFor(() => expect(screen.getByText("Jonah changed it first")).toBeTruthy());
    expect(screen.queryByText("Waiting for your reply")).toBeNull();
    expect(screen.queryAllByRole("button")).toEqual([]);
  });

  it.each([
    ["went_on", "Closed when you went on without answering"],
    ["stopped", "Closed when the thread was stopped"],
  ] as const)("can't be pressed once its question closed (%s)", async (closedBy, words) => {
    const edit = editOf();
    const { container } = await openCard(edit, {
      entry: { question: questionOf(edit, { state: "cancelled" }), closedBy },
    });
    expect(container.textContent).toBe(`Didn’t edit Launch plan${words}`);
    expect(screen.queryAllByRole("button")).toEqual([]);
  });
});

/** What a turn did in Spaces, under its reply. */
const rows = () =>
  within(screen.getByRole("list", { name: "Changes in your Spaces and Personal" }))
    .getAllByRole("listitem")
    .map(({ textContent }) => textContent);

describe("what became of a change", () => {
  it.each(docKinds)("opens what was edited: %s", async (docKind) => {
    const open = vi.fn<(target: unknown) => void>();
    studioPlaces.setState({ open });
    render(<StudioSpaceEditOutcome edit={editOf({ docKind, status: "edited", settledAt: now })} />);
    expect(screen.getByText(/^Edited/).textContent).toBe("Edited Launch plan");
    await userEvent.setup().click(button("Open Launch plan"));
    expect(open).toHaveBeenCalledWith({ kind: "doc", id: "d-plan" });
  });

  it.each<[Partial<StudioSpaceEdit>, string]>([
    [{ status: "declined" }, "Didn’t edit Launch planYou declined it"],
    [
      { status: "changed_first", changedBy: ["Jonah Reyes"] },
      "Read Launch plan againJonah changed it first",
    ],
    [{ status: "changed_first" }, "Read Launch plan againSomeone changed it first"],
    [{ status: "changed_first", changedBy: ["you"] }, "Read Launch plan againYou changed it first"],
    [
      { status: "view_only", failure: "You can only view this Space" },
      "Couldn’t edit Launch planYou can only view this Space",
    ],
    [
      { status: "no_access", docId: null, title: "", spaceName: "" },
      "Couldn’t open a tagged SpaceYou no longer have access",
    ],
    [
      { status: "editing", isAsked: false },
      "May not have edited Launch planZeke got no answer, so look there first",
    ],
    [{ status: "refused" }, ""],
  ])("says so in one line: %o", (more, words) => {
    const { container } = render(<StudioSpaceEditOutcome edit={editOf(more)} />);
    expect(container.textContent).toBe(words);
  });

  it("names a doc once under the reply, however often its agent changed it", () => {
    const run: StudioRun = { ...fakeRun("main", "running"), runId: "r1" };
    const edits = [
      editOf({ id: "1", status: "edited", isAsked: false }),
      editOf({ id: "2", status: "refused", isAsked: false }),
      editOf({ id: "3", status: "edited", isAsked: false }),
      editOf({ id: "4", status: "edited", isAsked: false, docId: "d-notes", title: "Notes" }),
      editOf({ id: "5", status: "editing", isAsked: false }),
    ];
    const { rerender } = render(<StudioEditedSpaces run={run} edits={edits} />);
    expect(rows()).toEqual(["Edited Launch plan", "Edited Notes", "Editing Launch plan…"]);
    rerender(<StudioEditedSpaces run={{ ...run, status: "completed" }} edits={edits} />);
    expect(rows()[2]).toMatch(/^May not have edited Launch plan/);
  });
});
