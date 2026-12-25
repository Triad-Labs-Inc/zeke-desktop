// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  StudioApproval,
  StudioChat,
  StudioProjectCodebase,
  StudioRun,
  StudioScope,
  StudioThreadMessage,
} from "@zeke/shared";
import type { StudioChatDiffSummary } from "@zeke/shared/studioDiff";
import type { StudioChatPrStatus } from "@zeke/shared/studioPrLoop";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioPage } from "../src/renderer/components/studio/studio-page.tsx";
import { isStudioThreadSettled } from "../src/renderer/lib/studioSettled.ts";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import { resetStudioThreadOpenForTests } from "../src/renderer/lib/studioThreadOpen.ts";
import { useStudioBoardAsk } from "../src/renderer/lib/useStudioBoardAsk.ts";
import type { StudioChatPage, StudioPatch, StudioZekeApi } from "../src/studioIpc.ts";
import { emptyStudioSnapshot } from "./fakeStudio.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";
import { fakeRun, fakeThread, minuteOf } from "./studioThreadFixtures.ts";

/** The page of a settled thread: there to read, and quiet until it is reopened. */

installDialogShims();
afterEach(() => {
  cleanup();
  studioStore.getState().actions.resetForTests();
  resetStudioThreadOpenForTests();
  window.localStorage.clear();
  window.sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const scope: StudioScope = { accountId: adaAccount.id, workspaceId: "w-engine" };

const site: StudioProjectCodebase = {
  codebaseId: "cb-site",
  projectId: null,
  name: "example-site",
  rootPath: "/w/example-site",
  isGitRepo: true,
  defaultBranch: "main",
  gitCommonDir: "/w/example-site/.git",
  defaultMode: "worktree",
  setupCommand: null,
  setupApprovedAt: null,
  trustedAt: minuteOf(0),
  createdAt: minuteOf(0),
  updatedAt: minuteOf(0),
};

const pricing = fakeThread({
  id: "Pricing",
  chat: {
    codebaseId: site.codebaseId,
    executionMode: "worktree",
    worktreePath: "/wt/pricing",
    worktreeBranch: "feat/pricing",
    draftText: "And one more thing",
  },
}).chat;
const settledPricing: StudioChat = { ...pricing, status: "archived" };
const notes = fakeThread({ id: "Notes" }).chat;

const run: StudioRun = {
  ...fakeRun("Pricing", "interrupted"),
  origin: "studio",
  assistantMessageId: "said",
  finishedAt: minuteOf(2),
};
const messageOf = (messageId: string, role: "user" | "assistant", content: string) => ({
  messageId,
  chatId: "Pricing",
  runId: run.runId,
  role,
  content,
  attachments: [],
  finalized: true,
  createdAt: minuteOf(0),
  updatedAt: minuteOf(0),
});
const approval: StudioApproval = {
  approvalId: "approval",
  runId: run.runId,
  chatId: "Pricing",
  kind: "command",
  title: "Run the tests",
  plainSummary: "Run tests in this thread's folder.",
  technicalDetails: null,
  targetPath: null,
  status: "pending",
  decision: null,
  decisionNote: null,
  requestedAt: minuteOf(1),
  decidedAt: null,
  settledAt: null,
};
const question: StudioThreadMessage = {
  id: "question",
  fromChatId: "Pricing",
  fromLabel: "Pricing",
  fromRunId: run.runId,
  toChatId: null,
  kind: "question",
  body: "Which plan?",
  payload: null,
  inReplyTo: null,
  state: "pending",
  createdAt: minuteOf(1),
  deliveredRunId: null,
  deliveredAt: null,
};

const pageOf = (chat: StudioChat): StudioChatPage => ({
  scope,
  chatId: chat.chatId,
  chatRevision: 1,
  chat,
  messages:
    chat.chatId === "Pricing"
      ? [messageOf("asked", "user", "Compare the plans"), messageOf("said", "assistant", "Three.")]
      : [],
  runs: chat.chatId === "Pricing" ? [run] : [],
  approvals: chat.chatId === "Pricing" ? [approval] : [],
  questions: chat.chatId === "Pricing" ? [{ question, answer: null, closedBy: null }] : [],
  activities: {},
  handoffReceipts: {},
});

const diff: StudioChatDiffSummary = {
  hasGitRepo: true,
  workingFolder: "/wt/pricing",
  branch: "feat/pricing",
  baseBranch: "main",
  totalAdditions: 7,
  totalDeletions: 2,
  files: [
    {
      path: "src/page.tsx",
      oldPath: null,
      status: "modified",
      additions: 7,
      deletions: 2,
      binary: false,
      staged: false,
      unstaged: true,
    },
  ],
  truncated: false,
  clean: false,
  inspectedAt: minuteOf(0),
  hasRemote: true,
};
const prStatus: StudioChatPrStatus = {
  available: true,
  unavailableReason: null,
  branch: "feat/pricing",
  baseBranch: "main",
  hasUncommittedChanges: true,
  aheadCount: 2,
  behindCount: 0,
  hasUpstream: true,
  pr: {
    number: 7,
    title: "Compare plans",
    url: "https://github.com/example/site/pull/7",
    state: "open",
    isDraft: false,
    headSha: "abc",
    mergeable: "MERGEABLE",
    checks: [{ name: "lint", status: "failed", url: null }],
    comments: [],
  },
};

const mount = async ({
  isSettled = true,
  handlers = {},
}: { readonly isSettled?: boolean; readonly handlers?: Partial<StudioZekeApi> } = {}) => {
  /** As Main has it now. */
  const main = { pricing: isSettled ? settledPricing : pricing };
  const zeke = stubZeke({
    studioSnapshot: {
      ...emptyStudioSnapshot(scope),
      scopeRevision: 1,
      codebases: [site],
      archivedChatCount: isSettled ? 1 : 0,
      chats: [
        ...(isSettled ? [] : [fakeThread({ id: "Pricing", chat: pricing })]),
        fakeThread({ id: "Notes" }),
      ],
      heldMailByChat: { Pricing: 2 },
      questionsForPerson: isSettled ? [] : [question],
    },
    studioHandlers: {
      getStudioChatPage: (chatId) =>
        Promise.resolve({ ok: true, data: pageOf(chatId === "Pricing" ? main.pricing : notes) }),
      findStudioChat: (chatId) =>
        Promise.resolve({ ok: true, data: chatId === "Pricing" ? main.pricing : null }),
      archiveStudioChat: () => {
        main.pricing = { ...main.pricing, status: "archived" };
        return Promise.resolve({ ok: true, data: main.pricing });
      },
      reopenStudioChat: () => {
        main.pricing = { ...main.pricing, status: "active" };
        return Promise.resolve({ ok: true, data: main.pricing });
      },
      getStudioChatDiffSummary: () => Promise.resolve({ ok: true, data: diff }),
      getStudioChatPrStatus: () => Promise.resolve({ ok: true, data: prStatus }),
      listStudioChatTurnSnapshots: () =>
        Promise.resolve({
          ok: true,
          data: [{ runId: run.runId, changedFiles: true, restored: false, restoredAt: null }],
        }),
      ...handlers,
    },
  });
  const user = userEvent.setup();
  render(
    <>
      <button type="button">Elsewhere</button>
      <StudioPage />
    </>,
  );
  act(() => {
    studioStore.getState().actions.setScope(scope);
    studioStore.getState().actions.setVisible(true);
  });
  await waitFor(() => expect(studioStore.getState().snapshotLoaded).toBe(true));
  await go("Pricing");
  return { zeke, user };
};

const go = (chatId: string) => act(() => studioStore.getState().actions.selectChat(chatId));
const push = (...patches: ReadonlyArray<StudioPatch>) =>
  act(async () => {
    const { scopeRevision } = studioStore.getState();
    studioStore.getState().actions.applyChangedEvent({
      ...scope,
      stream: "scope",
      baseRevision: scopeRevision,
      nextRevision: scopeRevision + 1,
      patches,
    });
  });
const settle: StudioPatch = {
  kind: "chat_deleted",
  chatId: "Pricing",
  detachLibraryFiles: false,
};
const reopened: StudioPatch = {
  kind: "chat_upserted",
  summary: fakeThread({ id: "Pricing", chat: pricing }),
};

const settledNow = () => isStudioThreadSettled(studioStore.getState(), "Pricing");
const box = () => screen.queryByRole<HTMLTextAreaElement>("textbox", { name: "Message Studio" });
const bar = () => document.querySelector<HTMLElement>("[data-studio-settled-bar]");
const reopen = () => screen.getByRole("button", { name: "Reopen" });
const button = (name: string | RegExp) => screen.queryByRole("button", { name });
const callsOf = (zeke: Awaited<ReturnType<typeof mount>>["zeke"], name: string) =>
  zeke.studioCalls.filter((call) => call.name === name);

/** A settled thread in the tree of Launch. */
const settledInLaunch = (id: string, parentChatId: string): StudioChat => ({
  ...fakeThread({ id, parent: parentChatId, root: "Launch" }).chat,
  status: "archived",
});

/** As Main says where the settled thread was. */
const putInside = (parentChatId: string, rootChatId: string) =>
  act(() =>
    studioStore.setState(({ chatPages }) => ({
      chatPages: {
        ...chatPages,
        Pricing: { ...pageOf({ ...settledPricing, parentChatId, rootChatId }), chatRevision: 2 },
      },
    })),
  );

/** Everything on the page that would make the thread go on. */
const doings = [
  "Send message",
  "Attach files",
  /^Stop/,
  "Allow",
  "Decline",
  "Continue",
  "Retry",
  "Undo turn",
  "Commit & PR",
  "Show question",
];

describe("a settled thread", () => {
  it("says so in place of the message box, and stays there to read", async () => {
    await mount();
    expect(box()).toBeNull();
    expect(bar()?.textContent).toBe("This thread is settled.Reopen");
    expect(within(bar()!).getByRole("status").textContent).toBe("This thread is settled.");
    expect(screen.getByText("Three.")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /^Copy/ }).length).toBeGreaterThan(0);
    expect(await screen.findByRole("button", { name: "Review diff →" })).toBeTruthy();
  });

  it("says so from the first moment its list of settled threads knows it, and no box shows before", async () => {
    const { user } = await mount({ isSettled: true });
    await go("Notes");
    act(() => studioStore.setState({ chatPages: {}, settledChats: null }));
    act(() => void studioStore.getState().actions.selectChat("Pricing"));
    // Not read yet: neither a box to type in, which would go again, nor a word too much.
    expect(box()).toBeNull();
    expect(bar()).toBeNull();
    await waitFor(() => expect(bar()).toBeTruthy());
    await user.click(reopen());
    expect(box()).toBeTruthy();
  });

  it("does nothing that only an active one does", async () => {
    const { zeke } = await mount({ isSettled: false });
    await screen.findByRole("button", { name: "Undo turn" });
    const offered = () => doings.filter((name) => screen.queryAllByRole("button", { name }).length);
    // Its task is over, so there is nothing to stop.
    expect(offered()).toEqual(doings.filter((name) => typeof name === "string"));
    expect(document.querySelector("[data-studio-question]")).toBeTruthy();
    expect(screen.getByRole("region", { name: "Messages waiting for you" })).toBeTruthy();
    await push(settle);
    expect(offered()).toEqual([]);
    expect(document.querySelector("[data-studio-question]")).toBeNull();
    expect(screen.queryByRole("region", { name: "Messages waiting for you" })).toBeNull();
    expect(screen.getAllByText(/^Not answered/)).toHaveLength(2);
    expect(screen.getByText("This task was interrupted before it finished.")).toBeTruthy();
    // Nowhere on the page takes a file.
    const files = [new File(["x"], "x.txt")];
    for (const part of [screen.getByText("Three."), bar()!, screen.getByRole("main")]) {
      expect(fireEvent.dragOver(part, { dataTransfer: { types: ["Files"], files } })).toBe(true);
      fireEvent.drop(part, { dataTransfer: { types: ["Files"], files } });
    }
    expect(callsOf(zeke, "importStudioAttachments")).toEqual([]);
  });

  it("only shows how its pull request is doing", async () => {
    const { user } = await mount({ isSettled: false });
    act(() => studioStore.getState().actions.openPrPanel("Pricing"));
    expect(await screen.findByRole("button", { name: "Merge PR" })).toBeTruthy();
    expect(button("Commit")).toBeTruthy();
    await push(settle);
    expect(screen.queryByRole("complementary", { name: "Commit and PR" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "PR #7 · Open" }));
    const panel = screen.getByRole("complementary", { name: "Pull request" });
    expect(within(panel).getByText("lint")).toBeTruthy();
    expect(
      within(panel)
        .getAllByRole("button")
        .map((each) => each.getAttribute("aria-label") ?? each.textContent),
    ).toEqual(["Refresh", "Close pull request", "PR #7"]);
    expect(within(panel).queryAllByRole("textbox")).toEqual([]);
  });

  it("leads to its pull request before that was read, as after a restart, and to none after", async () => {
    const { user } = await mount();
    expect(studioStore.getState().prStatuses).toEqual({});
    await user.click(screen.getByRole("button", { name: "Pull request" }));
    const panel = screen.getByRole("complementary", { name: "Pull request" });
    expect(await within(panel).findByText("lint")).toBeTruthy();
    expect(button("PR #7 · Open")).toBeTruthy();
    act(() =>
      studioStore.setState((s) => ({
        prStatuses: { Pricing: { ...s.prStatuses.Pricing!, pr: null } },
      })),
    );
    expect(button("Pull request")).toBeNull();
    expect(button("Commit & PR")).toBeNull();
  });

  it("leads back to the thread it was inside, while that one is there to go to", async () => {
    const { user } = await mount();
    expect(button(/^Back to/)).toBeNull();
    // Settled or gone with its main thread.
    putInside("Research", "Launch");
    expect(button(/^Back to/)).toBeNull();
    // Its parent is, but not its main thread.
    putInside("Research", "Notes");
    expect(await screen.findByRole("button", { name: "Back to Notes" })).toBeTruthy();
    putInside("Notes", "Notes");
    await user.click(screen.getByRole("button", { name: "Back to Notes" }));
    expect(studioStore.getState().selectedChatId).toBe("Notes");
  });

  it("leads back to the nearest active thread above it, past settled ones", async () => {
    // Launch › Notes › Research › Sources › Pricing, the last three settled.
    const settled = [settledInLaunch("Research", "Notes"), settledInLaunch("Sources", "Research")];
    const { zeke, user } = await mount({
      handlers: {
        findStudioChat: (chatId) =>
          Promise.resolve({
            ok: true,
            data: settled.find((each) => each.chatId === chatId) ?? null,
          }),
      },
    });
    await push(
      { kind: "chat_upserted", summary: fakeThread({ id: "Launch" }) },
      { kind: "chat_upserted", summary: fakeThread({ id: "Notes", parent: "Launch" }) },
    );
    putInside("Sources", "Launch");
    expect(await screen.findByRole("button", { name: "Back to Notes" })).toBeTruthy();
    expect(callsOf(zeke, "findStudioChat")).toHaveLength(2);
    // Settled as well, the one above it is next.
    await push({ kind: "chat_deleted", chatId: "Notes", detachLibraryFiles: false });
    await user.click(await screen.findByRole("button", { name: "Back to Launch" }));
    expect(studioStore.getState().selectedChatId).toBe("Launch");
  });

  it("gets no work from a whiteboard beside it", async () => {
    const asked: Array<string | null> = [];
    const Ask = () => {
      asked.push(useStudioBoardAsk().chatId);
      return null;
    };
    await mount();
    act(() => {
      studioStore.setState({
        capabilities: [
          {
            provider: "claude-code",
            status: "ready",
            binaryPath: "/bin/agent",
            version: "1",
            minimumVersion: null,
            configDir: null,
            models: ["m"],
            authCommand: null,
            installCommand: null,
            detail: null,
          },
        ],
      });
    });
    render(<Ask />);
    expect(asked.at(-1)).toBeNull();
    await push(reopened);
    expect(asked.at(-1)).toBe("Pricing");
    await push(settle);
    expect(asked.at(-1)).toBeNull();
  });
});

describe("reopening a settled thread", () => {
  it("brings the box back in place with what was typed, and the focus in it", async () => {
    const { zeke, user } = await mount();
    reopen().focus();
    await user.keyboard("{Enter}{Enter}");
    expect(callsOf(zeke, "reopenStudioChat")).toHaveLength(1);
    expect(bar()).toBeNull();
    expect(box()?.value).toBe("And one more thing");
    expect(document.activeElement).toBe(box());
    // Where the person goes on with it, not before its first word.
    expect(box()?.selectionStart).toBe("And one more thing".length);
    // The second of two quick presses is not meant for what the box held.
    expect(callsOf(zeke, "startStudioRun")).toEqual([]);
    expect(button("Retry")).toBeTruthy();
    expect(studioStore.getState().chats.map(({ chat }) => chat.chatId)).toContain("Pricing");
  });

  it("keeps the focus in the box through the second of two quick clicks", async () => {
    const { user } = await mount();
    await user.click(reopen());
    expect(document.activeElement).toBe(box());
    await user.click(screen.getByText("Private to you"));
    expect(document.activeElement).toBe(box());
  });

  it("stays settled, with the focus on Reopen, when it could not be", async () => {
    const { user } = await mount({
      handlers: {
        reopenStudioChat: () =>
          Promise.resolve({ ok: false, error: "invalid_state", message: "Not now." }),
      },
    });
    await user.click(reopen());
    expect(screen.getByText("Not now.")).toBeTruthy();
    expect(box()).toBeNull();
    expect(document.activeElement).toBe(reopen());
  });

  it("shows at once when it was reopened elsewhere, and takes no focus from there", async () => {
    await mount();
    expect(bar()).toBeTruthy();
    screen.getByRole("button", { name: "Elsewhere" }).focus();
    await push(reopened);
    expect(bar()).toBeNull();
    expect(box()?.value).toBe("And one more thing");
    expect(document.activeElement?.textContent).toBe("Elsewhere");
  });
});

describe("settling the open thread", () => {
  it.each([
    ["here", () => act(() => studioStore.getState().actions.archiveChat("Pricing"))],
    ["elsewhere", () => push(settle)],
  ])("stays on it, as settled, and keeps what was typed: %s", async (_, settleIt) => {
    const { zeke } = await mount({ isSettled: false });
    const attached = [
      { name: "a.png", relativePath: "in/a.png", sizeBytes: 1, mimeType: "image/png" },
    ];
    act(() => {
      studioStore.getState().actions.setDraft("Pricing", "Half a thought");
      studioStore.setState({ pendingAttachmentsByChat: { Pricing: attached } });
    });
    await settleIt();
    expect(studioStore.getState().selectedChatId).toBe("Pricing");
    expect(box()).toBeNull();
    expect(bar()?.textContent).toContain("This thread is settled.");
    // Saved too, for the next time the app opens.
    await waitFor(() =>
      expect(callsOf(zeke, "updateStudioDraft").at(-1)?.args[0]).toMatchObject({
        draftText: "Half a thought",
      }),
    );
    await push(reopened);
    expect(box()?.value).toBe("Half a thought");
    expect(screen.getByRole("button", { name: /^Remove a/ })).toBeTruthy();
  });

  it("stays on it through a full read of the list, which leaves only for a deleted one", async () => {
    const { zeke } = await mount();
    await act(() => studioStore.getState().actions.loadSnapshot());
    expect(bar()).toBeTruthy();
    zeke.studioCalls.length = 0;
    vi.spyOn(window.zeke, "findStudioChat").mockResolvedValue({ ok: true, data: null });
    await act(() => studioStore.getState().actions.loadSnapshot());
    expect(studioStore.getState().selectedChatId).toBeNull();
  });
});

describe("isStudioThreadSettled", () => {
  it("goes by the list of active threads before what was read of one", async () => {
    await mount();
    expect(settledNow()).toBe(true);
    act(() =>
      studioStore.setState((s) => ({
        chats: [...s.chats, fakeThread({ id: "Pricing", chat: pricing })],
      })),
    );
    expect(settledNow()).toBe(false);
    act(() => studioStore.setState({ chats: [], chatPages: {}, settledChats: [settledPricing] }));
    expect(settledNow()).toBe(true);
    act(() => studioStore.setState({ settledChats: null }));
    expect(settledNow()).toBe(false);
    expect(isStudioThreadSettled(studioStore.getState(), null)).toBe(false);
  });
});
