// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { StudioChat, StudioRun, StudioScope } from "@zeke/shared";
import { topLevelStudioChatPlace } from "@zeke/shared/studioState";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioSettings } from "../src/renderer/components/studio-settings.tsx";
import {
  StudioActiveBurstCard,
  StudioBurstReceipt,
} from "../src/renderer/components/studio/studio-activity-and-plan.tsx";
import { StudioPage } from "../src/renderer/components/studio/studio-page.tsx";
import { StudioThreadRow } from "../src/renderer/components/studio/studio-thread-row.tsx";
import { formatUntil } from "../src/renderer/lib/days.ts";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import { studioThreadForestOf } from "../src/renderer/lib/studioThreadTree.ts";
import type { StudioRunWaits, StudioZekeApi } from "../src/studioIpc.ts";
import { emptyStudioSnapshot } from "./fakeStudio.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";

const headerRenders = vi.hoisted(() => vi.fn<(meta: unknown) => void>());
vi.mock("../src/renderer/components/page-header.tsx", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/renderer/components/page-header.tsx")>();
  return {
    ...real,
    PageHeader: (props: ComponentProps<typeof real.PageHeader>) => {
      headerRenders(props.meta);
      return <real.PageHeader {...props} />;
    },
  };
});

installDialogShims();

afterEach(() => {
  cleanup();
  studioStore.getState().actions.resetForTests();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const scope: StudioScope = { accountId: adaAccount.id, workspaceId: "w-engine" };
const now = "2026-01-01T00:00:00.000Z";

const run: StudioRun = {
  runId: "run-1",
  chatId: "chat-1",
  userMessageId: "message-1",
  assistantMessageId: null,
  clientRequestId: "request-1",
  requestHash: "hash",
  target: {
    provider: "claude-code",
    providerInstanceId: "claude-code:local",
    model: "sonnet",
    options: { permissionMode: "supervised" },
  },
  origin: "studio",
  parentRunId: null,
  recoveryOfRunId: null,
  providerSessionId: null,
  status: "queued",
  plan: null,
  errorCode: null,
  errorMessage: null,
  createdAt: now,
  startedAt: null,
  finishedAt: null,
  suspendedAt: null,
};

const chat: StudioChat = {
  chatId: "chat-1",
  title: "Fix the header",
  titleSource: "auto",
  ...topLevelStudioChatPlace,
  projectId: null,
  codebaseId: null,
  executionMode: "project_only",
  worktreePath: null,
  worktreeBranch: null,
  status: "active",
  workDir: "/tmp/studio/chat-1/work",
  draftText: "",
  lastTarget: null,
  createdAt: now,
  updatedAt: now,
  deletedAt: null,
};

const setUp = async (options: {
  readonly runWaits?: StudioRunWaits;
  readonly maxRunningThreads?: number;
  readonly heldMail?: number;
  readonly handlers?: Partial<StudioZekeApi>;
}) => {
  const zeke = stubZeke({
    studioSnapshot: {
      ...emptyStudioSnapshot(scope),
      activeRuns: [run],
      ...(options.runWaits !== undefined ? { runWaits: options.runWaits } : {}),
      settings: {
        titleModel: "auto",
        ...(options.maxRunningThreads !== undefined
          ? { maxRunningThreads: options.maxRunningThreads }
          : {}),
      },
    },
    ...(options.handlers !== undefined ? { studioHandlers: options.handlers } : {}),
  });
  studioStore.getState().actions.setScope(scope);
  await act(() => studioStore.getState().actions.loadSnapshot());
  if (options.heldMail !== undefined) {
    studioStore.setState({ heldMailByChat: { "chat-1": options.heldMail } });
  }
  const saves = () =>
    zeke.studioCalls.filter((call) => call.name === "updateStudioSettings").map(({ args }) => args);
  const calls = (name: string) =>
    zeke.studioCalls.filter((call) => call.name === name).map(({ args }) => args);
  return { user: userEvent.setup(), saves, calls };
};

const picker = () => screen.getByRole("combobox", { name: "Threads running at once" });

describe("Settings › Studio: Threads running at once", () => {
  it("shows 6 at first, offers 1 to 12, and saves the one picked", async () => {
    const { user, saves } = await setUp({});
    render(<StudioSettings />);
    expect(within(screen.getByRole("region", { name: "Threads" })).getByRole("combobox")).toBe(
      picker(),
    );
    expect(picker().textContent).toContain("6");
    const describedBy = picker().getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(describedBy)?.textContent).toBe(
      "The number of the workspace you have open counts for all your workspaces together. Threads waiting for you don't count.",
    );
    await user.click(picker());
    const options = await screen.findAllByRole("option");
    expect(options.map(({ textContent }) => textContent)).toEqual(
      Array.from({ length: 12 }, (_, index) => String(index + 1)),
    );
    await user.click(screen.getByRole("option", { name: "9" }));
    await waitFor(() =>
      expect(saves()).toEqual([[expect.objectContaining({ maxRunningThreads: 9 })]]),
    );
    await waitFor(() => expect(picker().textContent).toContain("9"));
  });

  it("works with the keyboard alone, and keeps the focus", async () => {
    const { user, saves } = await setUp({ maxRunningThreads: 3 });
    render(<StudioSettings />);
    act(() => picker().focus());
    await user.keyboard("{Enter}");
    await screen.findByRole("option", { name: "4" });
    await user.keyboard("{ArrowDown}{Enter}");
    await waitFor(() =>
      expect(saves()).toEqual([[expect.objectContaining({ maxRunningThreads: 4 })]]),
    );
    await waitFor(() => expect(document.activeElement).toBe(picker()));
  });

  it("keeps the old number and says so when it could not be saved", async () => {
    const { user } = await setUp({
      maxRunningThreads: 3,
      handlers: {
        updateStudioSettings: async () => ({
          ok: false,
          error: "storage_error",
          message: "Studio could not save to local storage. Try again.",
        }),
      },
    });
    render(<StudioSettings />);
    await user.click(picker());
    await user.click(await screen.findByRole("option", { name: "8" }));
    expect(await screen.findByText(/could not save to local storage/)).toBeTruthy();
    expect(picker().textContent).toContain("3");
  });
});

const renderThread = () => {
  const queued = {
    chat,
    activeRunStatus: "queued",
    pendingApprovalCount: 0,
    hasInterruptedRun: false,
  } as const;
  const { mains } = studioThreadForestOf({ ...studioStore.getState(), chats: [queued] });
  return render(
    <ul>
      {mains.map((node) => (
        <li key={node.summary.chat.chatId}>
          <StudioThreadRow
            node={node}
            shape="main"
            current={undefined}
            strong={false}
            renaming={false}
            now={Date.parse(now)}
            context={{
              projects: [],
              codebasesOf: () => [],
              capabilities: [],
              onOpen: () => {},
              onDelete: () => {},
              onRename: () => {},
            }}
          />
        </li>
      ))}
      <li>
        <StudioActiveBurstCard run={run} items={[]} sinceMs={0} />
      </li>
    </ul>,
  );
};

const receiptOf = (errorCode: string) =>
  render(
    <StudioBurstReceipt
      run={{ ...run, status: "interrupted", errorCode }}
      items={[]}
      startMs={0}
      endMs={1_000}
      last
    />,
  ).container.textContent;

/** Changes the run in the open chat's page. */
const setRun = (change: Partial<StudioRun>) =>
  act(() =>
    studioStore.setState((s) => {
      const page = s.chatPages["chat-1"];
      return page === undefined
        ? {}
        : { chatPages: { "chat-1": { ...page, runs: [{ ...run, ...change }] } } };
    }),
  );

describe("a thread that waits its turn", () => {
  it("says why in the sidebar and the conversation", async () => {
    await setUp({ runWaits: { "run-1": "slot" } });
    renderThread();
    expect(screen.getByRole("status").textContent).toBe("Waiting for a free slot");
    expect(
      screen.getByRole("button", { name: /Fix the header.*waiting for a free slot/ }),
    ).toBeTruthy();
  });

  it("shows neither work nor waiting messages in the sidebar while it waits", async () => {
    await setUp({ runWaits: { "run-1": "slot" }, heldMail: 2 });
    const { container } = renderThread();
    expect(screen.getByTitle("Waiting for a free slot").textContent).toBe("Waiting");
    expect(container.querySelector("[data-studio-thread-working]")).toBeNull();
    expect(screen.queryByTitle(/Messages from other threads/)).toBeNull();
  });

  it("names the shared folder when that is what it waits for", async () => {
    await setUp({ runWaits: { "run-1": "folder" } });
    renderThread();
    expect(screen.getByRole("status").textContent).toBe(
      "Waiting for another thread in this folder",
    );
  });

  it("says which AI it waits for and until when, and tries now when asked", async () => {
    const until = new Date();
    until.setHours(23, 59, 59, 0);
    const { user, calls } = await setUp({
      runWaits: {
        "run-1": { kind: "limit", provider: "claude-code", until: until.toISOString() },
      },
    });
    renderThread();
    const words = `Waiting for Claude until ${formatUntil(until.toISOString(), Date.now())}`;
    expect(screen.getByRole("status").textContent).toBe(words);
    expect(screen.getByTitle(words).textContent).toBe(words);
    expect(screen.getByRole("button", { name: /Fix the header.*waiting for claude/ })).toBeTruthy();
    // It came in by itself, so a press meant for what was there before does nothing.
    const tryNow = screen.getByRole("button", { name: /^Try now/ });
    await user.click(tryNow);
    expect(calls("tryHeldStudioRunNow")).toEqual([]);
    const realNow = performance.now.bind(performance);
    const later = vi.spyOn(performance, "now").mockImplementation(() => realNow() + 1_000);
    await user.click(tryNow);
    later.mockRestore();
    expect(calls("tryHeldStudioRunNow")).toEqual([[{ runId: "run-1", expectedScope: scope }]]);
  });

  it("names no time it does not know, or that is past", async () => {
    for (const until of [null, "2025-01-01T00:00:00.000Z"]) {
      await setUp({ runWaits: { "run-1": { kind: "limit", provider: "codex", until } } });
      renderThread();
      expect(screen.getByRole("status").textContent).toBe("Waiting for Codex");
      cleanup();
    }
  });

  it("offers to try now only for a usage limit", async () => {
    await setUp({ runWaits: { "run-1": "slot" } });
    renderThread();
    expect(screen.queryByRole("button", { name: /^Try now/ })).toBeNull();
  });

  it("says that a cut-off turn paused, not that it was interrupted", async () => {
    await setUp({});
    expect(receiptOf("provider_limit")).toBe("Paused at the usage limit");
    expect(receiptOf("app_restarted")).toBe("Interrupted");
  });

  it("claims no wait for a run that already has its slot and is getting ready", async () => {
    await setUp({ runWaits: {} });
    renderThread();
    expect(screen.getByRole("status").textContent).toBe("Queued…");
    expect(screen.queryByText("Waiting")).toBeNull();
  });

  it("does not redraw the page when only the run's plan changes", async () => {
    await setUp({
      runWaits: { "run-1": "slot" },
      handlers: {
        getStudioChatPage: async () => ({
          ok: true,
          data: {
            scope,
            chatId: "chat-1",
            chatRevision: 1,
            chat,
            messages: [],
            runs: [run],
            approvals: [],
            activities: {},
            handoffReceipts: {},
          },
        }),
      },
    });
    await act(() => studioStore.getState().actions.selectChat("chat-1"));
    render(<StudioPage />);
    await waitFor(() => expect(headerRenders).toHaveBeenLastCalledWith("Waiting for a free slot"));
    headerRenders.mockClear();
    setRun({ plan: { steps: [], updatedAt: now } });
    expect(headerRenders).not.toHaveBeenCalled();
    setRun({ status: "running" });
    expect(headerRenders).toHaveBeenLastCalledWith("Working…");
  });
});
