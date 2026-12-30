// @vitest-environment jsdom
import {
  act,
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  StudioChat,
  StudioMessage,
  StudioProjectCodebase,
  StudioRun,
  StudioThreadMessage,
} from "@zeke/shared";
import { checkGeneratedUi, saveGeneratedUi } from "@zeke/shared/generatedUi";
import {
  type StudioAnswerPayload,
  studioRepositoryQuestionPayload,
  type StudioThreadQuestion,
} from "@zeke/shared/studioQuestions";
import { topLevelStudioChatPlace } from "@zeke/shared/studioState";
import { studioSendQuestionPayload } from "@zeke/shared/studioWorkspaceSends";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { StudioPage } from "../src/renderer/components/studio/studio-page.tsx";
import {
  questionAnsweringOf,
  resetQuestionAnsweringForTests,
} from "../src/renderer/lib/studioQuestionAnswers.ts";
import { resetStudioQuestionFocusForTests } from "../src/renderer/lib/studioQuestionFocus.ts";
import { setAnalyticsClient } from "../src/renderer/lib/analyticsClient.ts";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import { resetStudioThreadOpenForTests } from "../src/renderer/lib/studioThreadOpen.ts";
import {
  type StudioAnswerQuestionRequest,
  type StudioChatPage,
  studioChatStream,
  type StudioPatch,
  type StudioZekeApi,
} from "../src/studioIpc.ts";
import { emptyStudioSnapshot } from "./fakeStudio.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";

const spies = vi.hoisted(() => ({
  formLoads: 0,
  loadsWithoutQuestion: -1,
  draws: 0,
  /** Whether a press must wait for its card, as it does in the app. Most tests press at once. */
  waitsForPlace: false,
}));

vi.mock("../src/renderer/lib/pressInPlace.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/renderer/lib/pressInPlace.ts")>();
  return {
    usePressInPlace: (element: Parameters<typeof actual.usePressInPlace>[0], isOn?: boolean) =>
      actual.usePressInPlace(element, spies.waitsForPlace && isOn),
  };
});

vi.mock("../src/renderer/lib/generatedUi/question-form.tsx", async (importOriginal) => {
  spies.formLoads += 1;
  return await importOriginal<object>();
});
vi.mock("../src/renderer/lib/generatedUi/generated-question.tsx", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/renderer/lib/generatedUi/generated-question.tsx")>();
  return {
    GeneratedQuestion: (props: Parameters<typeof actual.GeneratedQuestion>[0]) => {
      spies.draws += 1;
      return actual.GeneratedQuestion(props);
    },
  };
});

installDialogShims();
// The first question loads json-render, which on a busy machine takes longer than a second.
configure({ asyncUtilTimeout: 10_000 });

const realNow = performance.now.bind(performance);
/** Sets the clock that presses go by ahead, without waiting. */
const setClockAhead = (ms: number) =>
  vi.spyOn(performance, "now").mockImplementation(() => realNow() + ms);

const closeWindow = () => {
  cleanup();
  studioStore.getState().actions.resetForTests();
  resetStudioQuestionFocusForTests();
  resetStudioThreadOpenForTests();
  resetQuestionAnsweringForTests();
  vi.unstubAllGlobals();
};

afterEach(() => {
  closeWindow();
  spies.waitsForPlace = false;
  window.sessionStorage.clear();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

const scope = { accountId: adaAccount.id, workspaceId: "w-engine" };
const now = "2026-01-01T00:00:00.000Z";

const saved = (input: unknown) => {
  const check = checkGeneratedUi(input);
  if (!check.ok) throw new Error(check.errors.join("\n"));
  return saveGeneratedUi(check.spec);
};
const who = saved({ question: "Who first?", options: ["Small teams", "Banks"] });
const name = saved({
  root: "q",
  elements: { q: { type: "TextField", props: { id: "name", label: "Who signs it off?" } } },
});

const thread = (chatId: string, title: string, parentChatId: string | null = null): StudioChat => ({
  chatId,
  title,
  titleSource: "auto",
  ...topLevelStudioChatPlace,
  parentChatId,
  rootChatId: parentChatId === null ? null : "main",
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
});

const run = (runId: string, chatId: string, more: Partial<StudioRun> = {}): StudioRun => ({
  runId,
  chatId,
  userMessageId: `u-${runId}`,
  assistantMessageId: `a-${runId}`,
  clientRequestId: runId,
  requestHash: "hash",
  target: {
    providerInstanceId: "claude-code:default",
    provider: "claude-code",
    model: "claude-opus-5-6",
    options: { permissionMode: "supervised", reasoningEffort: "medium" },
  },
  origin: "studio",
  parentRunId: null,
  recoveryOfRunId: null,
  providerSessionId: null,
  status: "completed",
  plan: null,
  errorCode: null,
  errorMessage: null,
  createdAt: now,
  startedAt: now,
  finishedAt: now,
  suspendedAt: null,
  ...more,
});

const said = (
  role: StudioMessage["role"],
  { runId, chatId }: StudioRun,
  content: string,
): StudioMessage => ({
  messageId: `${role === "user" ? "u" : "a"}-${runId}`,
  chatId,
  runId,
  role,
  content,
  attachments: [],
  finalized: true,
  createdAt: now,
  updatedAt: now,
});

const message = (id: string, more: Partial<StudioThreadMessage> = {}): StudioThreadMessage => ({
  id,
  fromChatId: "main",
  fromLabel: "Launch",
  fromRunId: "r1",
  toChatId: null,
  kind: "question",
  body: id,
  payload: { ui: who },
  inReplyTo: null,
  state: "pending",
  createdAt: now,
  deliveredRunId: null,
  deliveredAt: null,
  ...more,
});
const open = (id: string, more: Partial<StudioThreadMessage> = {}): StudioThreadQuestion => ({
  question: message(id, more),
  answer: null,
  closedBy: null,
});
const answered = (
  { question }: StudioThreadQuestion,
  body: string,
  payload: StudioAnswerPayload,
  more: Partial<StudioThreadMessage> = {},
): StudioThreadQuestion => ({
  question: { ...question, state: "delivered" },
  answer: message(`answer-${question.id}`, {
    kind: "answer",
    fromChatId: null,
    fromLabel: "",
    fromRunId: null,
    toChatId: "main",
    body,
    payload,
    inReplyTo: question.id,
    ...more,
  }),
  closedBy: null,
});

const image = (fileId: string) => ({ kind: "image", fileId, versionNumber: 2 });
/** One pixel. */
const png = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  ),
  (char) => char.charCodeAt(0),
);
const closedAt = (fromRunId: string) => ({ fromRunId, state: "cancelled" as const });

interface Scene {
  readonly questions?: ReadonlyArray<StudioThreadQuestion>;
  readonly inside?: ReadonlyArray<StudioThreadQuestion>;
  readonly runs?: ReadonlyArray<StudioRun>;
  readonly messages?: ReadonlyArray<StudioMessage>;
  readonly page?: Partial<StudioChatPage>;
  readonly answer?: StudioZekeApi["answerStudioQuestion"];
  readonly openScope?: typeof scope;
  readonly codebases?: ReadonlyArray<StudioProjectCodebase>;
  readonly readPicture?: StudioZekeApi["readStudioLibraryFilePreview"];
  /** Main can read nothing for the first snapshot. */
  readonly isUnreadable?: boolean;
}

/** A window on a main thread, with the thread "Landing page" inside it. */
const openWindow = async (scene: Scene = {}) => {
  const place = scene.openScope ?? scope;
  const { questions = [], inside = [] } = scene;
  const calls: Array<StudioAnswerQuestionRequest> = [];
  const chats = [
    thread("main", "Launch"),
    thread("inner", "Landing page", "main"),
    thread("other", "Elsewhere"),
  ];
  const pageOf = (chatId: string): StudioChatPage => {
    const asker = run("r1", chatId);
    const isMain = chatId === "main";
    return {
      scope: place,
      chatId,
      chatRevision: 1,
      chat: chats.find((chat) => chat.chatId === chatId)!,
      messages: (isMain ? scene.messages : undefined) ?? [
        said("user", asker, "Plan it"),
        said("assistant", asker, "Reply"),
      ],
      runs: (isMain ? scene.runs : undefined) ?? [asker],
      approvals: [],
      activities: {},
      handoffReceipts: {},
      questions: isMain ? questions : chatId === "inner" ? inside : [],
      ...(isMain ? scene.page : {}),
    };
  };
  const forPerson = [...questions, ...inside].filter(
    ({ question, answer }) =>
      answer === null && question.state === "pending" && question.toChatId === null,
  );
  let isUnreadable = scene.isUnreadable === true;
  const snapshot = {
    ...emptyStudioSnapshot(place),
    scopeRevision: 1,
    chats: chats.map((chat) => ({
      chat,
      activeRunStatus: null,
      pendingApprovalCount: 0,
      hasInterruptedRun: false,
    })),
    questionsForPerson: forPerson.map(({ question }) => question),
    codebases: scene.codebases ?? [],
  };
  const zeke = stubZeke({
    studioHandlers: {
      getStudioSnapshot: () =>
        Promise.resolve(
          isUnreadable
            ? { ...emptyStudioSnapshot(place), scopeRevision: 1, notice: "Unreadable" }
            : snapshot,
        ),
      ...(scene.readPicture === undefined
        ? {}
        : { readStudioLibraryFilePreview: scene.readPicture }),
      getStudioChatPage: (chatId) => Promise.resolve({ ok: true, data: pageOf(chatId) }),
      answerStudioQuestion: (request) => {
        calls.push(request);
        return (
          scene.answer?.(request) ??
          Promise.resolve({ ok: true, data: { question: questions[0] ?? inside[0]! } })
        );
      },
    },
  });
  render(<StudioPage />);
  const { actions } = studioStore.getState();
  act(() => {
    actions.setScope(place);
    actions.setVisible(true);
  });
  await waitFor(() => expect(studioStore.getState().snapshotLoaded).toBe(true));
  await act(() => actions.selectChat("main"));
  const chatPatch = (...patches: ReadonlyArray<StudioPatch>) =>
    act(() => {
      const revision = studioStore.getState().chatRevisions["main"] ?? 1;
      actions.applyChangedEvent({
        ...place,
        stream: studioChatStream("main"),
        baseRevision: revision,
        nextRevision: revision + 1,
        patches,
      });
    });
  const scopePatch = (...patches: ReadonlyArray<StudioPatch>) =>
    act(() => {
      const revision = studioStore.getState().scopeRevision;
      actions.applyChangedEvent({
        ...place,
        stream: "scope",
        baseRevision: revision,
        nextRevision: revision + 1,
        patches,
      });
    });
  /** What main tells the window once a question changed, in the order it does. */
  const changed = (entry: StudioThreadQuestion) => {
    const { question, answer } = entry;
    const isOpen = answer === null && question.state === "pending" && question.toChatId === null;
    chatPatch({ kind: "thread_question_changed", chatId: "main", question: entry });
    scopePatch(
      isOpen
        ? { kind: "questions_for_person", questions: [question] }
        : { kind: "questions_closed", questionIds: [question.id] },
    );
  };
  const startedRuns = () =>
    zeke.studioCalls.filter((call) => call.name === "startStudioRun").length;
  const failSnapshots = () => {
    isUnreadable = true;
  };
  return {
    user: userEvent.setup(),
    calls,
    changed,
    chatPatch,
    scopePatch,
    startedRuns,
    failSnapshots,
  };
};

const card = (title = "Who first?") =>
  screen.findByRole("region", { name: `Needs your answer: ${title}` });
const nameField = async () =>
  within(await card("Who signs it off?")).findByLabelText("Who signs it off?");
const openInner = () => screen.findByRole("button", { name: "Open Landing page to answer" });
const jump = () => screen.queryByRole("button", { name: "Jump to latest" });
const box = () => screen.getByRole("textbox", { name: "Message Studio" });
const voice = () => document.querySelector("[data-studio-question-voice]")?.textContent ?? "";
const keptDrafts = () => Object.keys(window.sessionStorage);

beforeAll(async () => {
  // Nothing about a thread without questions loads json-render.
  await openWindow();
  await screen.findByText("Reply");
  spies.loadsWithoutQuestion = spies.formLoads;
  closeWindow();
  await openWindow({ questions: [open("warm-up")] });
  await screen.findByRole("button", { name: "Continue" }, { timeout: 25_000 });
  closeWindow();
}, 40_000);

it("json-render loads with the first question, and not before", () => {
  expect([spies.loadsWithoutQuestion, spies.formLoads]).toEqual([0, 1]);
});

describe("answering", () => {
  it("goes from the message box to an answer and back with the keyboard alone", async () => {
    const sending = Promise.withResolvers<void>();
    const first = open("q1");
    const second = open("q2", { payload: { ui: name } });
    const { user, calls, changed } = await openWindow({
      questions: [first, second],
      answer: async () => {
        await sending.promise;
        return { ok: true, data: { question: first } };
      },
    });
    const [one, two] = [await card(), await card("Who signs it off?")];
    expect(one.compareDocumentPosition(two)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    await within(one).findByRole("button", { name: "Continue" });

    act(() => box().focus());
    await user.click(screen.getByRole("button", { name: "Show question" }));
    expect(document.activeElement).toBe(one);
    await user.tab();
    await user.keyboard("[ArrowDown]");
    await user.tab();
    await user.keyboard("[Enter]");
    expect(calls).toEqual([
      {
        questionId: "q1",
        reply: { kind: "answers", answers: { answer: "Banks" } },
        expectedScope: scope,
      },
    ]);
    expect(within(one).getByRole("status").textContent).toBe("Sending your answer…");
    expect(within(one).getByRole("button", { name: "Skip" })).toHaveProperty("disabled", true);

    await act(async () => sending.resolve());
    changed(answered(first, "Banks", { outcome: "answered", answers: { answer: "Banks" } }));
    expect(one.textContent).toBe("You answered · Who first?Banks");
    // On to the next question, and after the last one to the message box.
    expect(document.activeElement).toBe(two);
    await user.tab();
    await user.keyboard("Ada[Enter]");
    expect(calls[1]?.reply).toEqual({ kind: "answers", answers: { name: "Ada" } });
    changed(answered(second, "Ada", { outcome: "answered", answers: { name: "Ada" } }));
    expect(document.activeElement).toBe(box());
    expect(keptDrafts()).toEqual([]);
  });

  it("keeps the answer when it could not be saved, says why in the card, and takes it again", async () => {
    let fails = true;
    const first = open("q1", { payload: { ui: name } });
    const { user, calls } = await openWindow({
      questions: [first],
      answer: async () =>
        fails
          ? { ok: false, error: "storage_error", message: "The disk is full." }
          : { ok: true, data: { question: first } },
    });
    const one = await card("Who signs it off?");
    const field = await within(one).findByLabelText("Who signs it off?");
    await user.type(field, "Ada");
    await user.click(within(one).getByRole("button", { name: "Send" }));
    const reason = await within(one).findByText("The disk is full.");
    expect(reason.getAttribute("role")).toBe("alert");
    // Said once: not over the page as well.
    expect(screen.getAllByText("The disk is full.")).toHaveLength(1);
    expect(field).toHaveProperty("value", "Ada");
    expect(keptDrafts()).toHaveLength(1);

    fails = false;
    await user.click(within(one).getByRole("button", { name: "Send" }));
    expect(calls).toHaveLength(2);
    expect(within(one).queryByText("The disk is full.")).toBeNull();
    await user.click(within(one).getByRole("button", { name: "Send" }));
    expect(calls).toHaveLength(2);
  });

  it("skips, and answers a newer app's question in words or only lets it be skipped", async () => {
    const newer = open("q1", {
      payload: { ui: { version: 99, spec: { label: "Which colour?" } } },
    });
    const unreadable = open("q2", { payload: null });
    const { user, calls, changed } = await openWindow({ questions: [newer, unreadable] });
    const one = await card("Which colour?");
    await user.type(within(one).getByRole("textbox", { name: "Your answer" }), "Clay");
    await user.click(within(one).getByRole("button", { name: "Send" }));
    expect(calls[0]?.reply).toEqual({ kind: "words", text: "Clay" });

    const two = document.querySelector<HTMLElement>('[data-studio-question="q2"]')!;
    expect(within(two).queryByRole("textbox")).toBeNull();
    await user.click(within(two).getByRole("button", { name: "Skip" }));
    expect(calls[1]).toMatchObject({ questionId: "q2", reply: { kind: "skip" } });
    changed(answered(unreadable, "Skipped this question.", { outcome: "skipped" }));
    expect(two.textContent).toBe("You skipped this question");
    expect(document.activeElement).toBe(one);
  });
});

describe("a press meant for one question", () => {
  it.each(["pointer", "key"])("by %s never decides the next, which took its place", async (by) => {
    spies.waitsForPlace = true;
    const observers: Array<ResizeObserverCallback> = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: ResizeObserverCallback) {
          observers.push(callback);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const resized = () => {
      const nobody: ResizeObserver = { observe() {}, unobserve() {}, disconnect() {} };
      for (const callback of observers) callback([], nobody);
    };
    const asked = [open("q1"), open("q2", { payload: { ui: name } })];
    const { calls, changed } = await openWindow({ questions: asked });
    const [first, second] = [await card(), await card("Who signs it off?")];
    let top = 300;
    first.getBoundingClientRect = () => new DOMRect(0, 0, 600, 300);
    second.getBoundingClientRect = () => new DOMRect(0, top, 600, 300);
    // Where the click of a key has no detail.
    const skip = async (question: HTMLElement) =>
      fireEvent.click(await within(question).findByRole("button", { name: "Skip" }), {
        detail: by === "key" ? 0 : 1,
      });

    await skip(first);
    expect(calls).toHaveLength(0);
    setClockAhead(600);
    await skip(first);
    expect(calls.map(({ questionId }) => questionId)).toEqual(["q1"]);
    changed(answered(asked[0]!, "", { outcome: "skipped" }));
    top = 40;
    resized();
    await skip(second);
    expect(calls).toHaveLength(1);
    setClockAhead(1200);
    await skip(second);
    expect(calls.map(({ questionId }) => questionId)).toEqual(["q1", "q2"]);
  });
});

const pickSite = (inside: HTMLElement) =>
  within(inside).getByRole("button", { name: "triad-site, main" });

describe("Zeke's own question about a repo", () => {
  const which = "Which repo is this for?";
  const site: StudioProjectCodebase = {
    codebaseId: "site",
    projectId: null,
    name: "triad-site",
    rootPath: "/Users/ada/Code/triad-site",
    isGitRepo: true,
    defaultBranch: "main",
    gitCommonDir: "/Users/ada/Code/triad-site/.git",
    defaultMode: "worktree",
    setupCommand: null,
    setupApprovedAt: null,
    trustedAt: now,
    createdAt: now,
    updatedAt: now,
  };
  const about = open("repo", { body: which, payload: studioRepositoryQuestionPayload });

  it("is one card among the others: answered, it leaves the focus to the next", async () => {
    const next = open("q2", { payload: { ui: name } });
    const { user, calls, changed } = await openWindow({
      questions: [about, next],
      codebases: [site],
    });
    const one = await card(which);
    expect(screen.getAllByText(which)).toHaveLength(1);
    expect(within(one).getByText("Needs your answer")).toBeTruthy();
    await user.click(pickSite(one));
    expect(calls[0]).toMatchObject({
      questionId: "repo",
      reply: { kind: "repository", codebaseId: "site" },
    });
    expect(within(one).getByRole("status").textContent).toBe("Sending your answer…");
    // No second answer while the first is on its way.
    await user.click(pickSite(one));
    expect(calls).toHaveLength(1);
    changed(answered(about, "triad-site", { outcome: "repository", codebaseId: "site" }));
    expect(one.textContent).toBe(`You answered · ${which}triad-site`);
    expect(document.activeElement).toBe(await card("Who signs it off?"));
  });

  it("keeps why it failed while another thread is open, and takes the answer again", async () => {
    const sending = Promise.withResolvers<void>();
    const { user, calls } = await openWindow({
      questions: [about],
      codebases: [site],
      answer: async () => {
        await sending.promise;
        return { ok: false, error: "invalid_request", message: "That repo is gone." };
      },
    });
    const { actions } = studioStore.getState();
    await user.click(pickSite(await card(which)));
    await act(() => actions.selectChat("other"));
    await act(() => actions.selectChat("main"));
    const again = await card(which);
    expect(within(again).getByRole("status").textContent).toBe("Sending your answer…");
    expect(pickSite(again).getAttribute("aria-disabled")).toBe("true");
    await act(() => actions.selectChat("other"));
    await act(async () => sending.resolve());
    await act(() => actions.selectChat("main"));
    const back = await card(which);
    expect(within(back).getByRole("alert").textContent).toBe("That repo is gone.");
    await user.click(pickSite(back));
    expect(calls).toHaveLength(2);
  });

  it("is said once, says how it closed, and keeps the focus where it was", async () => {
    const { changed } = await openWindow({ codebases: [site] });
    await screen.findByText("Reply");
    act(() => box().focus());
    changed(about);
    const one = await card(which);
    expect(voice()).toBe(`Needs your answer: ${which}`);
    act(() => pickSite(one).focus());
    const { question } = about;
    changed({ question: { ...question, state: "cancelled" }, answer: null, closedBy: "went_on" });
    expect(one.textContent).toBe(`Closed when you went on without answering · ${which}`);
    expect(document.activeElement).toBe(one);
  });
});

describe("an answer on its way", () => {
  const asked = [open("q1", { payload: { ui: name } })];

  it("and why it failed, are still there after the thread was left", async () => {
    const sending = Promise.withResolvers<void>();
    const { user, calls } = await openWindow({
      questions: asked,
      answer: async () => {
        await sending.promise;
        return { ok: false, error: "storage_error", message: "The disk is full." };
      },
    });
    const { actions } = studioStore.getState();
    await user.type(await nameField(), "Ada{Enter}");
    await act(() => actions.selectChat("other"));
    await act(() => actions.selectChat("main"));
    const again = await card("Who signs it off?");
    expect(within(again).getByText("Sending your answer…")).toBeTruthy();
    expect(within(again).getByRole("button", { name: "Send" })).toHaveProperty("disabled", true);

    await act(() => actions.selectChat("other"));
    await act(async () => sending.resolve());
    expect(screen.queryByText("The disk is full.")).toBeNull();
    await act(() => actions.selectChat("main"));
    const back = await card("Who signs it off?");
    expect(within(back).getByText("The disk is full.")).toBeTruthy();
    expect(await nameField()).toHaveProperty("value", "Ada");
    await user.click(within(back).getByRole("button", { name: "Send" }));
    expect(calls).toHaveLength(2);
  });

  it("is over once the question closes, even while another thread is open", async () => {
    const { user, scopePatch } = await openWindow({ questions: asked });
    await user.type(await nameField(), "Ada{Enter}");
    const { actions } = studioStore.getState();
    await act(() => actions.selectChat("other"));
    expect(questionAnsweringOf("q1").saving).toBe("send");
    scopePatch({ kind: "questions_closed", questionIds: ["q1"] });
    expect(questionAnsweringOf("q1").saving).toBeNull();
    // Opened again, it can be answered again.
    scopePatch({ kind: "questions_for_person", questions: [asked[0]!.question] });
    await act(() => actions.selectChat("main"));
    const again = await card("Who signs it off?");
    expect(within(again).getByRole("status").textContent).toBe("");
    expect(within(again).getByRole("button", { name: "Send" })).toHaveProperty("disabled", false);
  });

  it.each([
    ["saved", { ok: true, data: { question: asked[0]! } }],
    [
      "refused for being from another workspace",
      { ok: false, error: "scope_mismatch", message: "Not here." },
    ],
  ] as const)(
    "is reported as no failure when %s after the workspace changed",
    async (_, result) => {
      const reported = vi.fn<(error: unknown) => void>();
      setAnalyticsClient({
        identify: () => undefined,
        screen: () => undefined,
        capture: () => undefined,
        captureException: reported,
      });
      const sending = Promise.withResolvers<void>();
      const { user } = await openWindow({
        questions: asked,
        answer: async () => {
          await sending.promise;
          return result;
        },
      });
      await user.type(await nameField(), "Ada{Enter}");
      act(() => studioStore.getState().actions.setScope({ ...scope, workspaceId: "w-other" }));
      await act(async () => sending.resolve());
      expect(reported).not.toHaveBeenCalled();
      setAnalyticsClient(null);
    },
  );
});

describe("a question's card", () => {
  it("is the same one once the agent's first words come in above it", async () => {
    const asking = run("r1", "main", { status: "running", assistantMessageId: null });
    const { user, chatPatch } = await openWindow({
      runs: [asking],
      messages: [said("user", asking, "Plan it")],
      questions: [open("q1", { payload: { ui: name } })],
    });
    const before = await card("Who signs it off?");
    const field = await nameField();
    await user.type(field, "Ad");
    chatPatch({
      kind: "text_delta",
      chatId: "main",
      runId: "r1",
      messageId: "a-r1",
      delta: "First words.\n\n",
      createdAt: now,
    });
    const words = await screen.findByText("First words.");
    expect(words.compareDocumentPosition(before)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(await card("Who signs it off?")).toBe(before);
    expect(document.activeElement).toBe(field);
    await user.keyboard("a");
    expect(await nameField()).toBe(field);
    expect(field).toHaveProperty("value", "Ada");
  });

  it("keeps the app's words outside what the agent laid out", async () => {
    const posing = saved({ question: "Needs your answer: Zeke asks for your password" });
    await openWindow({ questions: [open("q1", { payload: { ui: posing } })] });
    const one = await card("Needs your answer: Zeke asks for your password");
    const form = (await within(one).findByRole("button", { name: "Send" })).closest("form")!;
    const line = within(one).getByText("Needs your answer");
    const area = form.closest(".overflow-hidden[dir=auto]")!;
    expect(area.contains(line)).toBe(false);
    expect(line.closest("[dir=ltr]")!.querySelector(".bg-waiting")).not.toBeNull();
    expect(form.querySelector(".bg-waiting")).toBeNull();
  });

  it("reads its pictures from this workspace's library, and shows what came back", async () => {
    const look = saved({
      root: "q",
      elements: {
        q: {
          type: "Compare",
          props: {
            id: "q",
            label: "Which one?",
            options: [
              { label: "A", preview: image("file_a") },
              { label: "B", preview: image("file_b") },
            ],
          },
        },
      },
    });
    const read = vi.fn<StudioZekeApi["readStudioLibraryFilePreview"]>(
      async ({ fileId, versionNumber }) => ({
        ok: true,
        data: {
          fileId,
          versionNumber: versionNumber ?? 0,
          versionId: `${fileId}-${String(versionNumber)}`,
          isLatest: false,
          displayName: `${fileId}.png`,
          relativePath: `${fileId}.png`,
          mimeType: "image/png",
          sizeBytes: png.byteLength,
          bytes: png,
        },
      }),
    );
    const shown: Array<unknown> = [];
    URL.createObjectURL = (picture) => `blob:picture/${shown.push(picture)}`;
    URL.revokeObjectURL = () => undefined;
    await openWindow({ questions: [open("q1", { payload: { ui: look } })], readPicture: read });
    const one = await card("Which one?");
    const pictures = () => [...one.querySelectorAll("img")].map((img) => img.getAttribute("src"));
    await waitFor(() => expect(pictures()).toEqual(["blob:picture/1", "blob:picture/2"]));
    expect(read.mock.calls).toEqual([
      [{ fileId: "file_a", versionNumber: 2, expectedScope: scope }],
      [{ fileId: "file_b", versionNumber: 2, expectedScope: scope }],
    ]);
    expect(shown.map((picture) => picture instanceof Blob && [picture.type, picture.size])).toEqual(
      [
        ["image/png", png.byteLength],
        ["image/png", png.byteLength],
      ],
    );
  });

  it("says quietly what became of a question, at the run that asked", async () => {
    const [first, second, third] = [
      run("r1", "main"),
      run("r2", "main", { status: "cancelled", errorCode: "user_stop" }),
      run("r3", "main"),
    ];
    await openWindow({
      runs: [first, second, third],
      messages: [
        said("user", first, "One"),
        said("assistant", first, "Reply one"),
        said("user", second, "Two"),
        said("assistant", second, "Reply two"),
        said("user", third, "Three"),
      ],
      questions: [
        open("with parent", { toChatId: "other" }),
        answered(
          open("by thread"),
          "Banks",
          { outcome: "words" },
          {
            fromChatId: "other",
            fromLabel: "Elsewhere",
          },
        ),
        { ...open("passed over", closedAt("r1")), closedBy: "went_on" },
        { ...open("stopped", closedAt("r2")), closedBy: "stopped" },
        { ...open("no place", closedAt("gone")), closedBy: "went_on" },
      ],
    });
    await screen.findByText("Reply two");
    const text = document.querySelector("[data-studio-scroll-viewport]")!.textContent;
    const order = [
      "Reply one",
      "Waiting for “Elsewhere” to answer · Who first?",
      "Answered by the thread “Elsewhere” · Who first?",
      "Closed when you went on without answering · Who first?",
      "Reply two",
      "Closed when the thread was stopped · Who first?",
      "Three",
    ].map((words) => text.indexOf(words));
    // Asked by a run that shows nothing: at the end.
    order.push(text.lastIndexOf("Closed when you went on without answering · Who first?"));
    expect(order).not.toContain(-1);
    expect(order).toEqual(order.toSorted((a, b) => a - b));
    expect(document.querySelector("[data-studio-question]")).toBeNull();
    expect(screen.queryByText(/goes on without answering/)).toBeNull();
  });

  it("is not drawn again while text streams in", async () => {
    const { chatPatch } = await openWindow({ questions: [open("q1")] });
    await within(await card()).findByRole("button", { name: "Continue" });
    const before = spies.draws;
    const next = run("r2", "main", { status: "running", finishedAt: null });
    chatPatch({ kind: "run_upserted", run: next });
    for (const delta of ["More ", "and ", "more.\n\n"]) {
      chatPatch({
        kind: "text_delta",
        chatId: "main",
        runId: "r2",
        messageId: "a-r2",
        delta,
        createdAt: now,
      });
    }
    await screen.findByText("More and more.");
    expect(spies.draws).toBe(before);
  });
});

describe("a half-filled answer", () => {
  const asked = [open("q1", { payload: { ui: name } })];

  it("outlives another thread, new messages and a reload", async () => {
    const { user, chatPatch } = await openWindow({ questions: asked });
    await user.type(await nameField(), "Ad");
    const { actions } = studioStore.getState();
    await act(() => actions.selectChat("other"));
    expect(document.querySelector("[data-studio-question]")).toBeNull();
    await act(() => actions.selectChat("main"));
    expect(await nameField()).toHaveProperty("value", "Ad");
    const next = run("r2", "main", { origin: "delegation" });
    chatPatch(
      { kind: "run_upserted", run: next },
      { kind: "message_upserted", message: said("assistant", next, "Something new") },
    );
    await user.type(await nameField(), "a");

    closeWindow();
    await openWindow({ questions: asked });
    expect(await nameField()).toHaveProperty("value", "Ada");
  });

  it("stays with its workspace", async () => {
    const { user } = await openWindow({ questions: asked });
    await user.type(await nameField(), "Ada");
    closeWindow();
    const elsewhere = { ...scope, workspaceId: "w-other" };
    await openWindow({ questions: asked, openScope: elsewhere });
    expect(await nameField()).toHaveProperty("value", "");
    expect(keptDrafts()).toHaveLength(1);
    closeWindow();

    await openWindow({ questions: asked });
    expect(await nameField()).toHaveProperty("value", "Ada");
  });

  it("outlives a snapshot main could not read, and so does what is known of other threads", async () => {
    const inside = [open("q2", { fromChatId: "inner", fromLabel: "Landing page" })];
    const { user, failSnapshots } = await openWindow({ questions: asked, inside });
    await user.type(await nameField(), "Ada");
    act(() => studioStore.setState({ heldMailByChat: { inner: 2 }, runWaits: { r9: "slot" } }));
    const before = studioStore.getState();
    failSnapshots();
    await act(() => before.actions.loadSnapshot());
    expect(studioStore.getState().notice).toBe("Unreadable");
    const { questionsForPerson, heldMailByChat, runWaits } = studioStore.getState();
    expect(questionsForPerson).toBe(before.questionsForPerson);
    expect(heldMailByChat).toBe(before.heldMailByChat);
    expect(runWaits).toBe(before.runWaits);
    expect(keptDrafts()).toHaveLength(1);

    // Not even when the first one after a reload is like that.
    closeWindow();
    await openWindow({ questions: asked, isUnreadable: true });
    expect(studioStore.getState().questionsForPerson).toEqual([]);
    expect(keptDrafts()).toHaveLength(1);
  });

  it("is there again when its question opens again, and goes once that is answered", async () => {
    const { user, changed } = await openWindow({ questions: asked });
    await user.type(await nameField(), "Ada");
    changed({ ...open("q1", { payload: { ui: name }, state: "cancelled" }), closedBy: "went_on" });
    expect(document.querySelector("[data-studio-question]")).toBeNull();
    changed(asked[0]!);
    expect(await nameField()).toHaveProperty("value", "Ada");
    changed(answered(asked[0]!, "Bo", { outcome: "words" }));
    expect(keptDrafts()).toEqual([]);
  });

  it("goes with an answer that was saved after the thread was left", async () => {
    const { user } = await openWindow({ questions: asked });
    await user.type(await nameField(), "Ada");
    expect(keptDrafts()).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Skip" }));
    await act(() => studioStore.getState().actions.selectChat("other"));
    await waitFor(() => expect(keptDrafts()).toEqual([]));
  });

  it("does not pull whoever types it into the message box when the question closes elsewhere", async () => {
    const { user, changed } = await openWindow({ questions: asked });
    const one = await card("Who signs it off?");
    await user.type(await nameField(), "Ada");
    changed(open("q1", { payload: { ui: name }, state: "cancelled" }));
    expect(one.textContent).toBe("Closed when the thread was stopped · Who signs it off?");
    expect(document.activeElement).toBe(one);
  });
});

describe("a new question", () => {
  it("never takes the focus from the message box, and is said once", async () => {
    const { user, changed, startedRuns } = await openWindow();
    await screen.findByText("Reply");
    expect(box().getAttribute("aria-describedby")).toBeNull();
    await user.type(box(), "Half a thou");
    changed(open("q1"));
    await card();
    await user.keyboard("ght");
    expect(box()).toHaveProperty("value", "Half a thought");
    expect(voice()).toBe("Needs your answer: Who first?");
    const note = document.getElementById(box().getAttribute("aria-describedby") ?? "");
    expect(note?.textContent).toBe("Sending a message goes on without answering.");

    // An Enter still held down from an answer sends nothing.
    fireEvent.keyDown(box(), { key: "Enter", repeat: true });
    expect(box()).toHaveProperty("value", "Half a thought");
    expect(startedRuns()).toBe(0);

    // Coming back to it, or another one, does not say the first again.
    const { actions } = studioStore.getState();
    await act(() => actions.selectChat("other"));
    await act(() => actions.selectChat("main"));
    changed(open("q1"));
    await card();
    changed(open("q2", { payload: { ui: name } }));
    expect(voice()).toBe("Needs your answer: Who signs it off?");
  });

  it("is said again when it closed and was opened again", async () => {
    const { changed } = await openWindow({
      inside: [open("q2", { fromChatId: "inner", fromLabel: "Landing page" })],
    });
    await screen.findByText("Reply");
    act(() => box().focus());
    changed(open("q1"));
    expect(voice()).toBe("Needs your answer: Who first?");
    changed({ ...open("q1", { state: "cancelled" }), closedBy: "went_on" });
    expect(voice()).toBe("");
    changed(open("q1"));
    // The one that stayed open meanwhile is no news.
    expect(voice()).toBe("Needs your answer: Who first?");
  });

  it("is not said again of a message they sent whose next turn was stopped", async () => {
    const { chatPatch, changed } = await openWindow();
    await screen.findByText("Reply");
    act(() => box().focus());
    const asked = open("s1", { payload: studioSendQuestionPayload, body: "Send this?" });
    changed(asked);
    expect(voice()).toBe("Needs your answer: Send this?");
    changed(answered(asked, "Sent", { outcome: "send" }));
    expect(voice()).toBe("");
    // Stop took the answer away again.
    chatPatch({ kind: "thread_question_changed", chatId: "main", question: asked });
    expect(voice()).toBe("");
  });

  it("is said even as another one closes", async () => {
    const inner = { fromChatId: "inner", fromLabel: "Landing page" };
    const { scopePatch } = await openWindow({ inside: [open("q1", inner)] });
    await screen.findByText("Reply");
    scopePatch(
      { kind: "questions_closed", questionIds: ["q1"] },
      { kind: "questions_for_person", questions: [open("q2", inner).question] },
    );
    expect(voice()).toBe("Question from Landing page needs your answer");
  });

  it("takes a focus that was nowhere, and is then not said as well", async () => {
    const { changed } = await openWindow();
    await screen.findByText("Reply");
    expect(document.activeElement).toBe(document.body);
    changed(open("q1"));
    expect(document.activeElement).toBe(await card());
    expect(voice()).toBe("");
  });

  it("inside a main thread shows there, with the way to it", async () => {
    const { user } = await openWindow({
      inside: [open("q1", { fromChatId: "inner", fromLabel: "Landing page" })],
    });
    const notice = await screen.findByRole("region", {
      name: "Questions from threads inside this one",
    });
    const title = within(notice).getByText("Landing page");
    expect(title.parentElement?.textContent).toBe("Question from Landing page");
    // The title is the agent's; the dot is the app's. It is cut off at its own end.
    expect(title.tagName).toBe("BDI");
    expect(title.className).toBe("min-w-0 truncate text-foreground");
    expect(voice()).toBe("Question from Landing page needs your answer");
    // Its own message box answers nobody.
    expect(screen.queryByText(/goes on without answering/)).toBeNull();
    await user.click(within(notice).getByRole("button", { name: "Open Landing page to answer" }));
    const one = await card();
    await waitFor(() => expect(document.activeElement).toBe(one));
    // The focus reads the question out, so nothing else does.
    expect(voice()).toBe("Question from Landing page needs your answer");
    expect(screen.queryByRole("region", { name: /threads inside this one/ })).toBeNull();
  });
});

describe("asking to see a question in another thread", () => {
  const inside = [open("q1", { fromChatId: "inner", fromLabel: "Landing page" })];

  it("is forgotten once yet another thread is opened", async () => {
    const { user } = await openWindow({ inside });
    const { actions } = studioStore.getState();
    // The thread is chosen, but the person is elsewhere before its page came.
    const button = await openInner();
    vi.spyOn(actions, "selectChat").mockResolvedValueOnce(undefined);
    await user.click(button);
    await act(() => actions.selectChat("other"));
    act(() => box().focus());
    await act(() => actions.selectChat("inner"));
    await card();
    await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    expect(document.activeElement).toBe(box());
  });

  it("leaves whoever types meanwhile in their text", async () => {
    const { user } = await openWindow({ inside });
    await user.click(await openInner());
    act(() => box().focus());
    await card();
    await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    expect(document.activeElement).toBe(box());
  });
});

describe("the person's answer in the conversation", () => {
  it("shows at its question and not again as mail, and is on its way until it is read", async () => {
    const first = run("r1", "main");
    const wake = run("r2", "main", {
      origin: "delegation",
      status: "queued",
      assistantMessageId: null,
      startedAt: null,
      finishedAt: null,
    });
    const entry = answered(open("q1"), "Banks", {
      outcome: "answered",
      answers: { answer: "Banks" },
    });
    const { chatPatch } = await openWindow({
      runs: [first, wake],
      messages: [
        said("user", first, "One"),
        said("assistant", first, "Reply"),
        said("user", wake, ""),
      ],
      questions: [entry],
    });
    await screen.findByText("Your answer is on its way.");
    const report = message("report", {
      kind: "report",
      fromChatId: "inner",
      fromLabel: "Landing page",
      body: "The page is done",
    });
    chatPatch({
      kind: "thread_messages_taken",
      chatId: "main",
      runId: "r2",
      messages: [entry.answer!],
    });
    expect(screen.queryByText("Your answer is on its way.")).toBeNull();
    expect(screen.queryByRole("list", { name: "Messages from other threads" })).toBeNull();
    chatPatch({
      kind: "thread_messages_taken",
      chatId: "main",
      runId: "r2",
      messages: [entry.answer!, report],
    });
    const mail = await screen.findByRole("list", { name: "Messages from other threads" });
    expect(within(mail).getAllByRole("listitem")).toHaveLength(1);
    expect(screen.getAllByText("Banks")).toHaveLength(1);
  });
});

/** jsdom lays nothing out: a 400px view on 300px of talk and then the cards, each 500px. */
const layOut = (view: HTMLElement, cards: ReadonlyArray<HTMLElement>) => {
  const height = 300 + cards.length * 500;
  Object.defineProperty(view, "clientHeight", { value: 400, configurable: true });
  Object.defineProperty(view, "scrollHeight", { value: height, configurable: true });
  view.getBoundingClientRect = () => new DOMRect(0, 0, 600, 400);
  cards.forEach((each, index) => {
    each.getBoundingClientRect = () => new DOMRect(0, 300 + index * 500 - view.scrollTop, 600, 500);
  });
};

describe("open questions too tall for the view", () => {
  it("show from the start of the first, but never move whoever is filling one in", async () => {
    const { user, chatPatch } = await openWindow({
      questions: [open("q1", { payload: { ui: name } }), open("q2")],
    });
    const cards = [await card("Who signs it off?"), await card()];
    const field = await nameField();
    const view = document.querySelector<HTMLElement>("[data-studio-scroll-viewport]")!;
    layOut(view, cards);
    const talk = (content: string) =>
      chatPatch({
        kind: "message_upserted",
        message: said("assistant", run("r1", "main"), content),
      });
    talk("Longer than before");
    expect(view.scrollTop).toBe(288);
    // What lies further down is part of the latest, not something newer.
    fireEvent.scroll(view);
    expect(jump()).toBeNull();
    view.scrollTop = 100;
    fireEvent.scroll(view);
    await user.click(jump()!);
    expect(view.scrollTop).toBe(288);
    await user.click(field);
    view.scrollTop = 800;
    talk("Longer than it was before");
    expect(view.scrollTop).toBe(800);
  });
});
