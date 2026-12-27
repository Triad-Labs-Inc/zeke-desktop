// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  RunTarget,
  StudioAttachmentRef,
  StudioChat,
  StudioProject,
  StudioProjectCodebase,
  StudioRun,
  StudioScope,
} from "@zeke/shared";
import { topLevelStudioChatPlace } from "@zeke/shared/studioState";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioPage } from "../src/renderer/components/studio/studio-page.tsx";
import { StudioSidebar } from "../src/renderer/components/studio/studio-sidebar.tsx";
import { studioThreadDetail, studioThreadsAtRest } from "../src/renderer/lib/studioProjects.ts";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import {
  growStudioThreadForest,
  isStudioTreeAtWork,
} from "../src/renderer/lib/studioThreadTree.ts";
import type { StudioAnswer, StudioChatSummary, StudioSnapshot } from "../src/studioIpc.ts";
import { emptyStudioSnapshot } from "./fakeStudio.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";

/** Studio's sidebar and page header: what each row says, folds and keeps in sight. */

installDialogShims();

afterEach(() => {
  cleanup();
  studioStore.getState().actions.resetForTests();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const scope: StudioScope = { accountId: adaAccount.id, workspaceId: "w-engine" };
// Read once: threads of the same age must not differ by how long the fixtures took.
const startedMs = Date.now();
const minutesAgo = (minutes: number) => new Date(startedMs - minutes * 60_000).toISOString();

const target: RunTarget = {
  providerInstanceId: "claude-code:default",
  provider: "claude-code",
  model: "claude-sonnet-4-6",
  options: { permissionMode: "supervised" },
};

const launch: StudioProject = {
  projectId: "p-launch",
  name: "Spring launch",
  tintIndex: 0,
  instructions: "",
  createdAt: minutesAgo(900),
  updatedAt: minutesAgo(900),
  archivedAt: null,
};

const hiring: StudioProject = { ...launch, projectId: "p-hiring", name: "Hiring" };

const site: StudioProjectCodebase = {
  codebaseId: "cb-site",
  projectId: launch.projectId,
  name: "marketing-site",
  rootPath: "/Users/ada/marketing-site",
  isGitRepo: true,
  defaultBranch: "main",
  gitCommonDir: "/Users/ada/marketing-site/.git",
  defaultMode: "worktree",
  setupCommand: null,
  setupApprovedAt: null,
  trustedAt: minutesAgo(900),
  createdAt: minutesAgo(900),
  updatedAt: minutesAgo(900),
};

const makeChat = (
  chatId: string,
  title: string,
  overrides: Partial<StudioChat> = {},
): StudioChat => ({
  ...topLevelStudioChatPlace,
  chatId,
  title,
  titleSource: "auto",
  projectId: launch.projectId,
  codebaseId: null,
  executionMode: "project_only",
  worktreePath: null,
  worktreeBranch: null,
  status: "active",
  workDir: null,
  draftText: "",
  lastTarget: target,
  createdAt: minutesAgo(600),
  updatedAt: minutesAgo(125),
  deletedAt: null,
  ...overrides,
});

const summaryOf = (
  chat: StudioChat,
  overrides: Partial<StudioChatSummary> = {},
): StudioChatSummary => ({
  chat,
  activeRunStatus: null,
  pendingApprovalCount: 0,
  hasInterruptedRun: false,
  ...overrides,
});

const runOf = (chatId: string): StudioRun => ({
  runId: `run-${chatId}`,
  chatId,
  userMessageId: "m-1",
  assistantMessageId: null,
  clientRequestId: `req-${chatId}`,
  requestHash: "hash",
  target,
  origin: "studio",
  parentRunId: null,
  recoveryOfRunId: null,
  providerSessionId: null,
  status: "running",
  plan: null,
  errorCode: null,
  errorMessage: null,
  createdAt: minutesAgo(2),
  startedAt: minutesAgo(2),
  finishedAt: null,
  suspendedAt: null,
});

const worktree = (branch: string | null): Partial<StudioChat> => ({
  codebaseId: site.codebaseId,
  executionMode: "worktree",
  worktreeBranch: branch,
});

const mount = async (
  overrides: Partial<StudioSnapshot>,
  settled: ReadonlyArray<StudioChat> = [],
) => {
  const zeke = stubZeke({
    studioHandlers: {
      listArchivedStudioChats: (_scope, view) =>
        Promise.resolve({
          ok: true,
          data: settled
            .filter((chat) => view?.projectId == null || chat.projectId === view.projectId)
            .filter((chat) => chat.title.toLowerCase().includes(view?.text ?? ""))
            .slice(0, view?.limit),
        }),
    },
    studioSnapshot: {
      ...emptyStudioSnapshot(scope),
      scopeRevision: 1,
      projects: [launch],
      codebases: [site],
      ...overrides,
    },
  });
  const user = userEvent.setup();
  render(
    <div className="flex">
      <StudioSidebar />
      <StudioPage />
    </div>,
  );
  act(() => {
    studioStore.getState().actions.setScope(scope);
    studioStore.getState().actions.setVisible(true);
  });
  await waitFor(() => expect(studioStore.getState().snapshotLoaded).toBe(true));
  return { zeke, user };
};

/** What a screen reader adds after the button's name. */
const describedBy = (button: HTMLElement) =>
  (button.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .map((id) => document.getElementById(id)?.textContent ?? "")
    .join(" ");

const detailOf = (overrides: Partial<StudioChat>, model: string | null = "Sonnet") =>
  studioThreadDetail(makeChat("c", "T", overrides), [site], model)?.text ?? null;

/** The needs-you counts on screen, from the top. */
const marks = () => [...document.querySelectorAll('[data-variant="count"]')];

const settledIn = (projectId: string | null, ...titles: ReadonlyArray<string>) =>
  titles.map((title, index) =>
    makeChat(`s-${title}`, title, {
      projectId,
      status: "archived",
      updatedAt: minutesAgo(125 + index),
    }),
  );

const manyThreads = (count: number) =>
  Array.from({ length: count }, (_, index) => summaryOf(makeChat(`c-${index}`, `Thread ${index}`)));

describe("Studio's thread rows", () => {
  it("name themselves by title, and tell where they are and how old as a description", async () => {
    await mount({
      chats: [
        summaryOf(makeChat("c-fix", "Fix signup redirect", worktree("fix/signup-redirect"))),
        summaryOf(makeChat("c-ideas", "Pricing ideas")),
      ],
    });
    const fix = screen.getByRole("button", { name: "Fix signup redirect" });
    expect(describedBy(fix)).toBe("fix/signup-redirect 2h");
    expect(describedBy(screen.getByRole("button", { name: "Pricing ideas" }))).toBe(
      "Claude Sonnet 4.6 2h",
    );
  });

  it("say what is unusual: at work with a live timer, waiting on the person, interrupted", async () => {
    await mount({
      chats: [
        summaryOf(makeChat("c-page", "Landing page", worktree("feat/landing")), {
          activeRunStatus: "running",
        }),
        summaryOf(makeChat("c-mail", "Launch email"), {
          activeRunStatus: "waiting_approval",
          pendingApprovalCount: 2,
        }),
        summaryOf(makeChat("c-old", "Old plan"), { hasInterruptedRun: true }),
      ],
      activeRuns: [runOf("c-page")],
    });
    const working = screen.getByRole("button", { name: "Landing page" });
    expect(working.textContent).toContain("Working · marketing-site");
    expect(working.querySelector("[data-studio-thread-working]")).not.toBeNull();
    expect(working.querySelector("[data-studio-elapsed]")?.textContent).toMatch(/^2m/);

    const waiting = screen.getByRole("button", { name: /^Launch email ?, 2 pending approvals$/ });
    expect(waiting.textContent).toContain("Needs approval");
    expect(waiting.querySelector('[data-variant="count"]')?.textContent).toBe("2");

    const interrupted = screen.getByRole("button", { name: /^Old plan ?, interrupted$/ });
    expect(interrupted.textContent).toContain("Interrupted");
  });

  it("rename in place and keep the menu's other actions", async () => {
    const { zeke, user } = await mount({ chats: [summaryOf(makeChat("c-1", "Launch plan"))] });
    await user.click(screen.getByRole("button", { name: "Actions for Launch plan" }));
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "Rename",
      "Copy ID",
      "Settle",
      "Move to project",
      "Delete",
    ]);
    await user.click(screen.getByRole("menuitem", { name: "Rename" }));
    const field = await screen.findByRole("textbox", { name: "Rename Launch plan" });
    await user.clear(field);
    await user.type(field, "Spring plan{Enter}");
    expect(zeke.studioCalls.some((call) => call.name === "renameStudioChat")).toBe(true);
  });
});

describe("Show N more", () => {
  it("folds a long project in place and opens it again", async () => {
    const { user } = await mount({ chats: manyThreads(13) });
    act(() => studioStore.getState().actions.selectProject(launch.projectId));
    const list = screen.getByRole("list", { name: "Spring launch threads" });
    expect(screen.getByRole("radio", { name: "Threads 13" })).toHaveProperty("ariaChecked", "true");
    expect(within(list).getAllByRole("listitem")).toHaveLength(10);
    const more = screen.getByRole("button", { name: "Show 3 more, Spring launch threads" });
    expect(more.getAttribute("aria-expanded")).toBe("false");
    await user.click(more);
    expect(within(list).getAllByRole("listitem")).toHaveLength(13);
    await user.click(screen.getByRole("button", { name: "Show less, Spring launch threads" }));
    expect(within(list).getAllByRole("listitem")).toHaveLength(10);
  });

  it("starts folded again in the next project", async () => {
    const { user } = await mount({
      projects: [launch, hiring],
      chats: [
        ...manyThreads(12),
        ...Array.from({ length: 12 }, (_, index) =>
          summaryOf(makeChat(`h-${index}`, `Candidate ${index}`, { projectId: hiring.projectId })),
        ),
      ],
    });
    act(() => studioStore.getState().actions.selectProject(launch.projectId));
    await user.click(screen.getByRole("button", { name: "Show 2 more, Spring launch threads" }));
    act(() => studioStore.getState().actions.selectProject(hiring.projectId));
    const list = screen.getByRole("list", { name: "Hiring threads" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(10);
    expect(screen.getByRole("button", { name: "Show 2 more, Hiring threads" })).toBeTruthy();
  });

  it("never folds away a thread that is open, at work, or waiting on the person", () => {
    const threads = manyThreads(9).map((summary, index) =>
      index === 5
        ? { ...summary, activeRunStatus: "running" as const }
        : index === 6
          ? { ...summary, pendingApprovalCount: 1 }
          : index === 7
            ? { ...summary, hasInterruptedRun: true }
            : summary,
    );
    const { mains } = growStudioThreadForest(threads);
    const inSight = studioThreadsAtRest(
      mains,
      2,
      (thread) => thread.summary.chat.chatId === "c-8" || isStudioTreeAtWork(thread),
    );
    expect(inSight.map(({ summary }) => summary.chat.chatId)).toEqual([
      "c-0",
      "c-1",
      "c-5",
      "c-6",
      "c-7",
      "c-8",
    ]);
  });

  it("keeps the row being renamed, and what was typed, when newer threads push it down", async () => {
    const { zeke, user } = await mount({ chats: manyThreads(6) });
    await user.click(screen.getByRole("button", { name: "Actions for Thread 4" }));
    await user.click(screen.getByRole("menuitem", { name: "Rename" }));
    const field = await screen.findByRole("textbox", { name: "Rename Thread 4" });
    await user.clear(field);
    await user.type(field, "Spring pl");
    const [last, ...others] = studioStore.getState().chats.toReversed();
    const moved = { ...last!, chat: { ...last!.chat, updatedAt: minutesAgo(0) } };
    act(() => studioStore.setState({ chats: [moved, ...others.toReversed()] }));
    expect(screen.queryByRole("button", { name: "Thread 5" })).not.toBeNull();
    await user.type(screen.getByRole("textbox", { name: "Rename Thread 4" }), "an{Enter}");
    expect(
      zeke.studioCalls.find((call) => call.name === "renameStudioChat")?.args[0],
    ).toMatchObject({ chatId: "c-4", title: "Spring plan" });
    await waitFor(() => expect(screen.queryByRole("textbox", { name: /^Rename/ })).toBeNull());
  });
});

describe("studioThreadDetail", () => {
  it("picks the branch, then the place, then the model, then No repo", () => {
    expect(detailOf(worktree("feat/x"))).toBe("feat/x");
    expect(detailOf(worktree(null))).toBe("marketing-site · worktree");
    expect(detailOf({})).toBe("Sonnet");
    expect(detailOf({}, null)).toBe("No repo");
    expect(detailOf({ projectId: null }, null)).toBeNull();
  });
});

const settled = () => screen.queryByRole("region", { name: "Settled threads" });

describe("All projects", () => {
  it("starts a thread in the group whose + was pressed, and folds No project", async () => {
    const { user } = await mount({
      chats: [summaryOf(makeChat("c-quick", "Design crit", { projectId: null }))],
    });
    await user.click(screen.getByRole("button", { name: "New thread in Spring launch" }));
    expect(studioStore.getState().newChatProjectId).toBe(launch.projectId);
    // Threads in no project start from New thread, not from a + of their own.
    expect(screen.queryByRole("button", { name: "New thread in no project" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "New thread" }));
    expect(studioStore.getState().newChatProjectId).toBeNull();
    await user.click(screen.getByRole("button", { name: "Hide threads in no project" }));
    expect(screen.queryByRole("button", { name: "Design crit" })).toBeNull();
  });

  it("tells on a folded group what the threads inside need from the person", async () => {
    const { user } = await mount({
      chats: [
        summaryOf(makeChat("c-1", "Launch email"), { pendingApprovalCount: 2 }),
        summaryOf(makeChat("c-2", "Landing page"), { pendingApprovalCount: 1 }),
        summaryOf(makeChat("c-3", "Old plan"), { hasInterruptedRun: true }),
        summaryOf(makeChat("c-4", "Design crit", { projectId: null }), {
          hasInterruptedRun: true,
        }),
      ],
    });
    expect(marks().map((mark) => mark.textContent)).toEqual(["2", "1"]);
    await user.click(screen.getByRole("button", { name: "Hide Spring launch threads" }));
    expect(
      screen.getByRole("button", {
        name: "Show Spring launch threads, 3 pending approvals, 1 interrupted thread",
      }),
    ).toBeTruthy();
    expect(marks().map((mark) => mark.textContent)).toEqual(["3"]);
    await user.click(screen.getByRole("button", { name: "Hide threads in no project" }));
    expect(
      screen.getByRole("button", { name: "Show threads in no project, 1 interrupted thread" }),
    ).toBeTruthy();
  });

  it("starts no thread while Studio is busy, from any +", async () => {
    await mount({
      chats: [summaryOf(makeChat("c-quick", "Design crit", { projectId: null }))],
    });
    act(() => studioStore.setState({ busyAction: true }));
    for (const name of ["New thread", "New thread in Spring launch"]) {
      expect(screen.getByRole("button", { name })).toHaveProperty("disabled", true);
    }
  });

  it("leaves Settled by its way back, and for a new thread", async () => {
    const { user } = await mount({ chats: manyThreads(1), archivedChatCount: 1 });
    await user.click(screen.getByRole("button", { name: /^Settled/ }));
    await user.click(screen.getByRole("button", { name: "Active" }));
    expect(settled()).toBeNull();
    await user.click(screen.getByRole("button", { name: /^Settled/ }));
    expect(settled()).not.toBeNull();
    await user.click(screen.getByRole("button", { name: "New thread" }));
    expect(settled()).toBeNull();
  });
});

const pressN = (user: ReturnType<typeof userEvent.setup>) => user.keyboard("{Control>}n{/Control}");
const openThread = async () => {
  act(() => studioStore.getState().actions.selectProject(launch.projectId));
  await act(() => studioStore.getState().actions.selectChat("c-0"));
};

describe("the new thread key", () => {
  it("starts one in the open project, ready to type", async () => {
    const { user } = await mount({ chats: manyThreads(1) });
    await openThread();
    await pressN(user);
    expect(studioStore.getState().selectedChatId).toBeNull();
    expect(studioStore.getState().newChatProjectId).toBe(launch.projectId);
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("aria-label")).toBe("Message Studio"),
    );
  });

  it("keeps the project and repo of a new thread that is open already", async () => {
    const { user } = await mount({ chats: manyThreads(1) });
    act(() =>
      studioStore.getState().actions.startNewChat(launch.projectId, {
        codebaseId: site.codebaseId,
        executionMode: "worktree",
      }),
    );
    await pressN(user);
    expect(studioStore.getState().newChatProjectId).toBe(launch.projectId);
    expect(studioStore.getState().newChatCodebaseId).toBe(site.codebaseId);
  });

  it("leaves unsaved words in another field alone", async () => {
    const { user } = await mount({ chats: manyThreads(1) });
    act(() => studioStore.getState().actions.selectProject(launch.projectId));
    const instructions = screen.getByRole("textbox", { name: /instructions/i });
    await user.type(instructions, "Use the board's numbers.");
    await pressN(user);
    expect(document.activeElement).toBe(instructions);
    // Nor once the focus has moved on.
    await user.tab();
    await pressN(user);
    expect(screen.getByRole("textbox", { name: "Project instructions" })).toHaveProperty(
      "value",
      "Use the board's numbers.",
    );
  });

  it("does nothing while Studio is busy, or under a dialog", async () => {
    const { user } = await mount({ chats: manyThreads(1) });
    await openThread();
    act(() => studioStore.setState({ busyAction: true }));
    await pressN(user);
    act(() => studioStore.setState({ busyAction: false, sending: true }));
    await pressN(user);
    act(() => studioStore.setState({ sending: false }));
    await user.click(screen.getByRole("button", { name: "Actions for Thread 0" }));
    await user.click(screen.getByRole("menuitem", { name: "Delete" }));
    await screen.findByRole("alertdialog");
    await pressN(user);
    expect(studioStore.getState().selectedChatId).toBe("c-0");
  });

  it("does nothing under Settings", async () => {
    const { user } = await mount({ chats: manyThreads(1) });
    await openThread();
    cleanup();
    render(<StudioPage coveredBySettings />);
    await pressN(user);
    expect(studioStore.getState().selectedChatId).toBe("c-0");
  });
});

/** A store with more settled threads than one read brings: `launch`'s are the oldest. */
const mountLongSettled = async () => {
  const all = [
    ...Array.from({ length: 620 }, (_, index) =>
      makeChat(`n-${index}`, `Newer ${index}`, {
        projectId: null,
        status: "archived",
        updatedAt: minutesAgo(1_000 + index),
      }),
    ),
    ...settledIn(launch.projectId, "Old recap", "Logo ideas").map((chat) => ({
      ...chat,
      updatedAt: minutesAgo(9_000),
    })),
  ];
  return mount({ chats: manyThreads(1), archivedChatCount: all.length }, all);
};

const settledRows = () =>
  within(screen.getByRole("list", { name: "Settled threads" })).getAllByRole("listitem");

const box = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message Studio" });

describe("Settled", () => {
  it("counts and lists every project's threads, or the chosen project's own", async () => {
    const { user } = await mount(
      { projects: [launch, hiring], chats: manyThreads(1), archivedChatCount: 3 },
      [...settledIn(launch.projectId, "Old recap", "Logo ideas"), ...settledIn(null, "Lunch")],
    );
    await user.click(screen.getByRole("button", { name: /^Settled ?3$/ }));
    const list = await screen.findByRole("list", { name: "Settled threads" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(3);

    act(() => studioStore.getState().actions.selectProject(launch.projectId));
    await user.click(await screen.findByRole("button", { name: /^Settled in Spring launch ?2$/ }));
    expect(
      within(await screen.findByRole("list", { name: "Settled threads" }))
        .getAllByRole("button", { name: /^Reopen/ })
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual(["Reopen Old recap", "Reopen Logo ideas"]);

    act(() => studioStore.getState().actions.selectProject(hiring.projectId));
    expect(await screen.findByRole("button", { name: /^Settled in Hiring ?0$/ })).toBeTruthy();
  });

  it("counts again when the total changes, and is quiet when the count cannot be read", async () => {
    const { zeke, user } = await mount(
      { archivedChatCount: 1 },
      settledIn(launch.projectId, "Recap"),
    );
    act(() => studioStore.getState().actions.selectProject(launch.projectId));
    await screen.findByRole("button", { name: /^Settled in Spring launch ?1$/ });
    const reads = () =>
      zeke.studioCalls.filter((call) => call.name === "countArchivedStudioChats").length;
    const before = reads();
    act(() => studioStore.setState({ archivedChatCount: 2 }));
    await waitFor(() => expect(reads()).toBe(before + 1));

    vi.spyOn(window.zeke, "countArchivedStudioChats").mockRejectedValue(new Error("offline"));
    vi.spyOn(window.zeke, "listArchivedStudioChats").mockRejectedValue(new Error("offline"));
    act(() => studioStore.setState({ archivedChatCount: 3 }));
    await user.click(await screen.findByRole("button", { name: "Settled in Spring launch" }));
    expect(await screen.findByText("Could not load settled threads.")).toBeTruthy();
  });

  it("counts and lists a project's threads though many of other projects are newer", async () => {
    const { user } = await mountLongSettled();
    act(() => studioStore.getState().actions.selectProject(launch.projectId));
    await user.click(await screen.findByRole("button", { name: /^Settled in Spring launch ?2$/ }));
    const list = await screen.findByRole("list", { name: "Settled threads" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  });

  it("finds an old thread by its title, and shows more of a long list on request", async () => {
    const { user } = await mountLongSettled();
    await user.click(screen.getByRole("button", { name: /^Settled ?622$/ }));
    await screen.findByRole("button", { name: "Show more" });
    expect(settledRows()).toHaveLength(500);
    const search = screen.getByRole("searchbox", { name: "Search settled threads" });
    await user.type(search, "old recap");
    await waitFor(() => expect(settledRows()).toHaveLength(1));
    expect(screen.getByRole("button", { name: "Reopen Old recap" })).toBeTruthy();
    await user.clear(search);
    await user.click(await screen.findByRole("button", { name: "Show more" }));
    await waitFor(() => expect(settledRows()).toHaveLength(622));
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  });
});

describe("An unsent new thread", () => {
  const twoProjects = {
    projects: [launch, hiring],
    chats: [summaryOf(makeChat("c-quick", "Design crit", { projectId: null }))],
  };

  it("stays in its own project, words and files, and is there on the way back", async () => {
    const { zeke, user } = await mount(twoProjects);
    const picked = Promise.withResolvers<StudioAnswer<ReadonlyArray<StudioAttachmentRef>>>();
    vi.spyOn(window.zeke, "pickStudioAttachments").mockReturnValue(picked.promise);
    await user.click(screen.getByRole("button", { name: "New thread in Spring launch" }));
    await user.type(box(), "Launch secrets");
    await user.click(screen.getByRole("button", { name: "Attach files" }));

    // The file picker answers only after the person went on to another project.
    await user.click(screen.getByRole("button", { name: "New thread in Hiring" }));
    await act(async () =>
      picked.resolve({
        ok: true,
        data: [
          {
            name: "plan.pdf",
            relativePath: "in/plan.pdf",
            mimeType: "application/pdf",
            sizeBytes: 9,
          },
        ],
      }),
    );
    expect(box().value).toBe("");
    expect(screen.queryByText("plan.pdf")).toBeNull();
    await user.type(box(), "Interview plan");
    await user.click(screen.getByRole("button", { name: "New thread" }));
    expect(box().value).toBe("");

    // A project's home has the same box as its new thread.
    await user.click(screen.getByRole("button", { name: "Spring launch" }));
    expect(box().value).toBe("Launch secrets");
    expect(screen.getByText("plan.pdf")).toBeTruthy();

    act(() => studioStore.getState().actions.startNewChat(hiring.projectId));
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() =>
      expect(zeke.studioCalls.some((call) => call.name === "startStudioRun")).toBe(true),
    );
    const argsOf = (name: string) => zeke.studioCalls.find((call) => call.name === name)?.args[0];
    expect(argsOf("createStudioChat")).toMatchObject({ projectId: hiring.projectId });
    expect(argsOf("startStudioRun")).toMatchObject({ prompt: "Interview plan" });
    expect(argsOf("startStudioRun")).not.toHaveProperty("attachments");
  });

  it("moves to no project, still unsent, when its project goes away", async () => {
    const { user } = await mount(twoProjects);
    await user.click(screen.getByRole("button", { name: "New thread" }));
    await user.type(box(), "Lunch");
    await user.click(screen.getByRole("button", { name: "New thread in Hiring" }));
    await user.type(box(), "Interview plan");
    await act(() => studioStore.getState().actions.archiveProject(hiring.projectId));
    expect(studioStore.getState().newChatProjectId).toBeNull();
    expect(box().value).toBe("Lunch\n\nInterview plan");
  });
});

describe("Studio's header", () => {
  it("reads as Project, then Thread, and names every action it folds", async () => {
    const { user, zeke } = await mount({
      chats: [summaryOf(makeChat("c-fix", "Fix redirect", worktree("fix/redirect")))],
    });
    await user.click(screen.getByRole("button", { name: "Fix redirect" }));
    const header = within(screen.getByRole("main")).getAllByRole("banner")[0];
    if (header === undefined) {
      throw new Error("The Studio page has no header");
    }
    const inHeader = within(header);
    expect(inHeader.getByRole("heading", { level: 1 }).textContent).toBe(
      "Spring launchFix redirect",
    );
    for (const name of ["Copy branch name fix/redirect", "Open in Terminal", "Open in editor"]) {
      expect(inHeader.getByRole("button", { name })).toBeTruthy();
    }
    // A very narrow one keeps them in a menu instead.
    await user.click(inHeader.getByRole("button", { name: "More thread actions" }));
    const items = (await screen.findAllByRole("menuitem")).map((item) => item.textContent);
    expect(items).toEqual([
      "Commit & PR",
      "Copy branch name",
      "Open in Terminal",
      "Open in editor",
    ]);
    await user.click(screen.getByRole("menuitem", { name: "Open in Terminal" }));
    expect(zeke.studioCalls.map((call) => call.name)).toContain("openStudioChatInTerminal");

    await user.click(inHeader.getByRole("button", { name: "Spring launch" }));
    expect(studioStore.getState().activeView).toBe("project");
  });
});
