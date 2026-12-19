// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  StudioActivityItem,
  StudioChat,
  StudioMessage,
  StudioRun,
  StudioScope,
} from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioPage } from "../src/renderer/components/studio/studio-page.tsx";
import { StudioSidebar } from "../src/renderer/components/studio/studio-sidebar.tsx";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import { type StudioChatPage, studioChatStream, type StudioChatSummary } from "../src/studioIpc.ts";
import { emptyStudioSnapshot } from "./fakeStudio.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";

// Counts every `useNow` call, so a test can prove idle screens start no 1s timer.
const useNowCalls = vi.hoisted(() => ({ count: 0 }));
vi.mock("../src/renderer/lib/useNow.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/renderer/lib/useNow.ts")>();
  return {
    useNow: (intervalMs: number) => {
      useNowCalls.count += 1;
      return actual.useNow(intervalMs);
    },
  };
});

installDialogShims();

afterEach(() => {
  cleanup();
  studioStore.getState().actions.resetForTests();
  window.localStorage.clear();
  useNowCalls.count = 0;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const scopeA: StudioScope = { accountId: adaAccount.id, workspaceId: "w-engine" };
const isoAgo = (ms: number) => new Date(Date.now() - ms).toISOString();

const makeChat = (chatId: string, title: string): StudioChat => ({
  chatId,
  title,
  titleSource: "auto",
  projectId: null,
  codebaseId: null,
  executionMode: "project_only" as const,
  worktreePath: null,
  worktreeBranch: null,
  status: "active",
  workDir: `/tmp/studio/${chatId}/work`,
  draftText: "",
  lastTarget: null,
  createdAt: isoAgo(600_000),
  updatedAt: isoAgo(600_000),
  deletedAt: null,
});

const makeSummary = (
  chat: StudioChat,
  overrides: Partial<StudioChatSummary> = {},
): StudioChatSummary => ({
  chat,
  activeRunStatus: null,
  pendingApprovalCount: 0,
  hasInterruptedRun: false,
  ...overrides,
});

const makeRun = (
  runId: string,
  chatId: string,
  status: StudioRun["status"],
  overrides: Partial<StudioRun> = {},
): StudioRun => ({
  runId,
  chatId,
  userMessageId: `u-${runId}`,
  assistantMessageId: null,
  clientRequestId: `req-${runId}`,
  requestHash: "hash",
  target: {
    providerInstanceId: "claude-code:default",
    provider: "claude-code",
    model: "claude-sonnet-4-6",
    options: { permissionMode: "supervised", reasoningEffort: "medium" },
  },
  origin: "studio",
  parentRunId: null,
  recoveryOfRunId: null,
  providerSessionId: null,
  status,
  plan: null,
  errorCode: null,
  errorMessage: null,
  createdAt: isoAgo(38_000),
  startedAt: isoAgo(38_000),
  finishedAt: null,
  suspendedAt: null,
  ...overrides,
});

const makeMessage = (
  messageId: string,
  chatId: string,
  role: StudioMessage["role"],
  content: string,
  runId: string,
  overrides: Partial<StudioMessage> = {},
): StudioMessage => ({
  messageId,
  chatId,
  runId,
  role,
  content,
  attachments: [],
  finalized: true,
  createdAt: isoAgo(38_000),
  updatedAt: isoAgo(38_000),
  ...overrides,
});

const makeStep = (
  id: string,
  status: StudioActivityItem["status"],
  overrides: Partial<StudioActivityItem> = {},
): StudioActivityItem => ({
  id,
  kind: "command",
  title: `Run ${id}`,
  detail: null,
  status,
  startedAt: isoAgo(30_000),
  finishedAt: status === "running" ? null : isoAgo(27_000),
  ...overrides,
});

const makeChatPage = (
  chat: StudioChat,
  overrides: Partial<StudioChatPage> = {},
): StudioChatPage => ({
  scope: scopeA,
  chatId: chat.chatId,
  chatRevision: 1,
  chat,
  messages: [],
  runs: [],
  approvals: [],
  activities: {},
  handoffReceipts: {},
  ...overrides,
});

const openChat = async (
  chat: StudioChat,
  page: StudioChatPage,
  options: { readonly activeRuns?: ReadonlyArray<StudioRun>; readonly withSidebar?: boolean } = {},
) => {
  stubZeke({
    studioSnapshot: {
      ...emptyStudioSnapshot(scopeA),
      scopeRevision: 1,
      chats: [makeSummary(chat)],
      activeRuns: options.activeRuns ?? [],
    },
    studioHandlers: {
      getStudioChatPage: async () => ({ ok: true, data: page }),
    },
  });
  const view = render(
    options.withSidebar === true ? (
      <div className="flex">
        <StudioSidebar />
        <StudioPage />
      </div>
    ) : (
      <StudioPage />
    ),
  );
  act(() => {
    studioStore.getState().actions.setScope(scopeA);
    studioStore.getState().actions.setVisible(true);
  });
  await act(async () => {
    await studioStore.getState().actions.selectChat(chat.chatId);
  });
  return view;
};

const applyChatPatches = (
  chat: StudioChat,
  revision: number,
  patches: Parameters<
    ReturnType<typeof studioStore.getState>["actions"]["applyChangedEvent"]
  >[0]["patches"],
) => {
  act(() => {
    studioStore.getState().actions.applyChangedEvent({
      accountId: scopeA.accountId,
      workspaceId: scopeA.workspaceId,
      stream: studioChatStream(chat.chatId),
      baseRevision: revision,
      nextRevision: revision + 1,
      patches,
    });
  });
};

const inOrder = (a: Element, b: Element) =>
  Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

const activeCards = (container: HTMLElement) =>
  Array.from(container.querySelectorAll<HTMLElement>("[data-studio-active-burst]"));

describe("Studio working indicator and activity bursts", () => {
  it("shows a pure thinking turn as the warm card with scanner, Thinking… and a live timer, but no steps pill", async () => {
    const chat = makeChat("chat-think", "Thinking");
    const run = makeRun("run-think", chat.chatId, "running");
    const { container } = await openChat(
      chat,
      makeChatPage(chat, {
        runs: [run],
        messages: [makeMessage("u-1", chat.chatId, "user", "Plan my week", run.runId)],
      }),
    );

    const cards = activeCards(container);
    expect(cards).toHaveLength(1);
    const card = cards[0]!;
    expect(card.className).toContain("rounded-xl");
    expect(card.className).toContain("bg-sidebar");
    expect(card.className).not.toMatch(/border-l-/);
    expect(within(card).getByRole("status").textContent).toBe("Thinking…");
    expect(card.querySelector("[data-clay-scanner]")?.getAttribute("aria-hidden")).toBe("true");
    expect(card.querySelectorAll("[data-clay-scanner] > span")).toHaveLength(7);
    expect(card.querySelector("[data-studio-elapsed]")?.textContent).toMatch(/^0:3[89]$/);
    expect(within(card).queryByRole("button")).toBeNull();
    // No plan was reported, so none is shown.
    expect(screen.queryByRole("region", { name: "Plan" })).toBeNull();
  });

  it("keeps an active burst collapsed to N steps with one live detail line, and opens the steps in place", async () => {
    const chat = makeChat("chat-active", "Active");
    const run = makeRun("run-active", chat.chatId, "running", {
      plan: {
        updatedAt: isoAgo(10_000),
        steps: [{ id: "p-1", label: "Check the tests", status: "in_progress" }],
      },
    });
    const { container } = await openChat(
      chat,
      makeChatPage(chat, {
        runs: [run],
        messages: [makeMessage("u-1", chat.chatId, "user", "Run the tests", run.runId)],
        activities: {
          [run.runId]: [
            makeStep("read", "completed", { title: "Read package.json", contentOffset: 0 }),
            makeStep("test", "running", {
              title: "Bash · pnpm test",
              detail: "pnpm test --run\nRUN v5",
              contentOffset: 0,
            }),
          ],
        },
      }),
    );
    const user = userEvent.setup();

    const card = activeCards(container)[0]!;
    expect(within(card).getByRole("status").textContent).toBe("Bash · pnpm test");
    const pill = within(card).getByRole("button", { name: "2 steps" });
    expect(pill.getAttribute("aria-expanded")).toBe("false");
    const detail = card.querySelector("[data-studio-live-activity-detail]");
    expect(detail?.textContent).toBe("pnpm test --run");
    expect(detail?.className).toContain("line-clamp-1");
    expect(card.querySelector("[data-studio-step-list]")).toBeNull();

    await user.click(pill);
    expect(pill.getAttribute("aria-expanded")).toBe("true");
    const list = card.querySelector<HTMLElement>("[data-studio-step-list]")!;
    expect(list.className).toContain("max-h-56");
    expect(list.className).toContain("overflow-y-auto");
    expect(pill.getAttribute("aria-controls")).toBe(list.id);
    expect(within(list).getByText("Read package.json")).toBeTruthy();
    expect(within(list).getByText("Completed:")).toBeTruthy();
    expect(within(list).getByText("Running:")).toBeTruthy();
    expect(within(list).getByText("live")).toBeTruthy();
    expect(within(list).getByText("3s")).toBeTruthy();
    expect(card.querySelector("[data-studio-live-activity-detail]")).toBeNull();

    // The harness's plan stays its own card, outside the burst.
    const plan = screen.getByRole("region", { name: "Plan" });
    expect(card.contains(plan)).toBe(false);
    expect(within(plan).getByText("Check the tests")).toBeTruthy();
    expect(within(plan).queryByText("Read package.json")).toBeNull();
  });

  it("melts a finished burst into a flat receipt that still opens on demand", async () => {
    const chat = makeChat("chat-done", "Done");
    const run = makeRun("run-done", chat.chatId, "completed", {
      startedAt: "2026-12-16T08:00:00.000Z",
      finishedAt: "2026-12-16T08:01:48.000Z",
    });
    const { container } = await openChat(
      chat,
      makeChatPage(chat, {
        runs: [run],
        messages: [
          makeMessage("u-1", chat.chatId, "user", "Tidy up", run.runId),
          makeMessage("a-1", chat.chatId, "assistant", "All tidy.", run.runId),
        ],
        activities: {
          [run.runId]: [
            makeStep("a", "completed", {
              startedAt: "2026-12-16T08:00:10.000Z",
              finishedAt: "2026-12-16T08:00:40.000Z",
              contentOffset: 0,
            }),
            makeStep("b", "failed", {
              startedAt: "2026-12-16T08:00:40.000Z",
              finishedAt: "2026-12-16T08:01:00.000Z",
              contentOffset: 0,
            }),
          ],
        },
      }),
    );
    const user = userEvent.setup();

    expect(activeCards(container)).toHaveLength(0);
    // Nothing was written before the steps, so the receipt counts from the run's start;
    // prose follows, so it ends at the last step rather than the run's end.
    const receipt = screen.getByRole("button", { name: "Worked for 1m · 2 steps" });
    expect(receipt.getAttribute("aria-expanded")).toBe("false");
    expect(receipt.closest("[data-studio-burst-receipt]")?.className).not.toMatch(/border/);
    await user.click(receipt);
    const list = container.querySelector<HTMLElement>("[data-studio-step-list]")!;
    expect(list.className).toContain("max-h-56");
    expect(within(list).getByText("Failed:")).toBeTruthy();
    expect(within(list).getByText("30s")).toBeTruthy();
    expect(container.querySelector("[data-studio-elapsed]")).toBeNull();
    expect(useNowCalls.count).toBe(0);
  });

  it("interleaves receipts and prose, with only the bottom burst live, and all receipts once finished", async () => {
    const chat = makeChat("chat-multi", "Multi");
    const content = "Let me look.\n\nFound two files.";
    const run = makeRun("run-multi", chat.chatId, "running", { assistantMessageId: "a-1" });
    const { container } = await openChat(
      chat,
      makeChatPage(chat, {
        runs: [run],
        messages: [
          makeMessage("u-1", chat.chatId, "user", "Look around", run.runId),
          makeMessage("a-1", chat.chatId, "assistant", content, run.runId, { finalized: false }),
        ],
        activities: {
          [run.runId]: [
            makeStep("ls", "completed", { title: "List files", contentOffset: 12 }),
            makeStep("cat", "running", { title: "Read notes.md", contentOffset: content.length }),
          ],
        },
      }),
    );

    const article = screen.getByRole("article", { name: "Studio response" });
    const first = within(article).getByText("Let me look.");
    const receipt = within(article).getByRole("button", { name: /^Worked for .* · 1 step$/ });
    const second = within(article).getByText("Found two files.");
    expect(second.textContent).toBe("Found two files.");
    const cards = activeCards(container);
    expect(cards).toHaveLength(1);
    expect(within(cards[0]!).getByRole("status").textContent).toBe("Read notes.md");
    expect(inOrder(first, receipt)).toBe(true);
    expect(inOrder(receipt, second)).toBe(true);
    expect(inOrder(second, cards[0]!)).toBe(true);

    // The run finishes after its last step: every burst is now a receipt, in place.
    applyChatPatches(chat, 1, [
      {
        kind: "run_upserted",
        run: { ...run, status: "completed", finishedAt: new Date().toISOString() },
      },
      {
        kind: "message_upserted",
        message: makeMessage("a-1", chat.chatId, "assistant", content, run.runId),
      },
    ]);
    await waitFor(() => expect(activeCards(container)).toHaveLength(0));
    const receipts = within(article).getAllByRole("button", { name: /^Worked for .* · 1 step$/ });
    expect(receipts).toHaveLength(2);
    expect(inOrder(second, receipts[1]!)).toBe(true);
  });

  it("shows a non-completed Running indicator when an earlier burst still has a running step", async () => {
    const chat = makeChat("chat-bg", "Background");
    const content = "Started background search.\n\nMeanwhile drafting notes.";
    const run = makeRun("run-bg", chat.chatId, "running", { assistantMessageId: "a-1" });
    await openChat(
      chat,
      makeChatPage(chat, {
        runs: [run],
        messages: [
          makeMessage("u-1", chat.chatId, "user", "Check everything", run.runId),
          makeMessage("a-1", chat.chatId, "assistant", content, run.runId, { finalized: false }),
        ],
        activities: {
          [run.runId]: [
            makeStep("bg-subagent", "running", {
              title: "Search workspace",
              contentOffset: "Started background search.".length,
              finishedAt: null,
            }),
          ],
        },
      }),
    );

    const article = screen.getByRole("article", { name: "Studio response" });
    expect(within(article).getByRole("button", { name: "Running · 1 step" })).toBeTruthy();
    expect(within(article).queryByRole("button", { name: /^Worked/ })).toBeNull();
  });

  it("shows the floating live pill only while scrolled up during a run, and Jump to live returns to the bottom", async () => {
    const chat = makeChat("chat-pill", "Pill");
    const run = makeRun("run-pill", chat.chatId, "running");
    const { container } = await openChat(
      chat,
      makeChatPage(chat, {
        runs: [run],
        messages: [makeMessage("u-1", chat.chatId, "user", "Write it", run.runId)],
        activities: { [run.runId]: [makeStep("draft", "running", { title: "Write draft.md" })] },
      }),
    );
    const user = userEvent.setup();
    const viewport = container.querySelector<HTMLDivElement>("[data-studio-scroll-viewport]")!;
    Object.defineProperty(viewport, "clientHeight", { value: 400, configurable: true });
    Object.defineProperty(viewport, "scrollHeight", { value: 1400, configurable: true });

    // At the bottom: no pill.
    viewport.scrollTop = 1000;
    fireEvent.scroll(viewport);
    expect(container.querySelector("[data-studio-live-pill]")).toBeNull();

    viewport.scrollTop = 100;
    fireEvent.scroll(viewport);
    const pill = await waitFor(() => {
      const found = container.querySelector<HTMLElement>("[data-studio-live-pill]");
      expect(found).not.toBeNull();
      return found!;
    });
    expect(within(pill).getByText("Write draft.md")).toBeTruthy();
    expect(pill.querySelector("[data-clay-scanner]")).not.toBeNull();
    expect(pill.querySelector("[data-studio-elapsed]")?.textContent).toMatch(/^0:3[89]$/);

    await user.click(within(pill).getByRole("button", { name: /Jump to live/ }));
    expect(viewport.scrollTop).toBe(1400);
    await waitFor(() => expect(container.querySelector("[data-studio-live-pill]")).toBeNull());

    // Scrolled up again, then the run finishes: the pill goes, Jump to latest stays.
    viewport.scrollTop = 100;
    fireEvent.scroll(viewport);
    await waitFor(() => expect(container.querySelector("[data-studio-live-pill]")).not.toBeNull());
    applyChatPatches(chat, 1, [
      {
        kind: "run_upserted",
        run: { ...run, status: "completed", finishedAt: new Date().toISOString() },
      },
    ]);
    await waitFor(() => expect(container.querySelector("[data-studio-live-pill]")).toBeNull());
    expect(screen.getByRole("button", { name: /Jump to latest/ })).toBeTruthy();
  });

  it("shows a running sidebar row's scanner and timer from activeRuns, and idle rows start no timer", async () => {
    const working = makeChat("chat-working", "Working chat");
    const idle = makeChat("chat-idle", "Idle chat");
    const run = makeRun("run-side", working.chatId, "running");
    stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        chats: [makeSummary(working, { activeRunStatus: "running" }), makeSummary(idle)],
        activeRuns: [run],
      },
    });
    render(<StudioSidebar />);
    act(() => {
      studioStore.getState().actions.setScope(scopeA);
      studioStore.getState().actions.setVisible(true);
    });

    // The indicator is decorative, so the row's name stays the title.
    const workingRow = await screen.findByRole("button", { name: "Working chat" });
    const idleRow = screen.getByRole("button", { name: "Idle chat" });
    expect(workingRow.querySelector("[data-clay-scanner]")).not.toBeNull();
    expect(workingRow.querySelectorAll("[data-clay-scanner] > span")).toHaveLength(5);
    expect(workingRow.querySelector("[data-studio-elapsed]")?.textContent).toMatch(/^0:3[89]$/);
    expect(idleRow.querySelector("[data-clay-scanner]")).toBeNull();
    expect(idleRow.querySelector("[data-studio-elapsed]")).toBeNull();
    expect(document.querySelectorAll("[data-studio-elapsed]")).toHaveLength(1);
  });

  it("renders an idle sidebar and finished chat without any 1s timer", async () => {
    const chat = makeChat("chat-idle-only", "Quiet");
    const run = makeRun("run-quiet", chat.chatId, "completed", {
      finishedAt: isoAgo(10_000),
    });
    await openChat(
      chat,
      makeChatPage(chat, {
        runs: [run],
        messages: [
          makeMessage("u-1", chat.chatId, "user", "Hi", run.runId),
          makeMessage("a-1", chat.chatId, "assistant", "Hello.", run.runId),
        ],
      }),
      { withSidebar: true },
    );
    expect(await screen.findByText("Hello.")).toBeTruthy();
    // A finished turn with no steps still says how long it took.
    expect(screen.getByText("Worked for 28s")).toBeTruthy();
    expect(useNowCalls.count).toBe(0);
  });

  it("stands the scanner still with reduced motion", async () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        matches: query === "(prefers-reduced-motion: reduce)",
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      })),
    );
    const chat = makeChat("chat-still", "Still");
    const run = makeRun("run-still", chat.chatId, "running");
    const { container } = await openChat(
      chat,
      makeChatPage(chat, {
        runs: [run],
        messages: [makeMessage("u-1", chat.chatId, "user", "Go", run.runId)],
      }),
    );
    const scanner = container.querySelector<HTMLElement>("[data-clay-scanner]")!;
    expect(scanner.hasAttribute("data-static")).toBe(true);
    const bars = Array.from(scanner.querySelectorAll<HTMLElement>(":scope > span"));
    expect(bars).toHaveLength(7);
    // Brightest in the middle, fading to the ends.
    const strengths = bars.map((bar) =>
      Number(/(\d+)%/.exec(bar.style.getPropertyValue("--scan-static"))?.[1]),
    );
    expect(strengths[3]).toBe(100);
    expect(strengths[0]).toBe(35);
    expect(strengths[6]).toBe(35);
  });
});
