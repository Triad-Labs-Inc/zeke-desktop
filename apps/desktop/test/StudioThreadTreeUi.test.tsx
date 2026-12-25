// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { StudioProject, StudioScope } from "@zeke/shared";
import { studioThreadInsideStaysMessage } from "@zeke/shared/studioState";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioSidebar } from "../src/renderer/components/studio/studio-sidebar.tsx";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import {
  resetStudioThreadFoldsForTests,
  setStudioThreadFold,
} from "../src/renderer/lib/studioThreadFolds.ts";
import type { StudioSnapshot } from "../src/studioIpc.ts";
import { emptyStudioSnapshot } from "./fakeStudio.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";
import {
  asksPerson,
  completed,
  fakeRun,
  type FakeThread,
  fakeThread,
  running,
} from "./studioThreadFixtures.ts";

/** Threads inside threads in Studio's sidebar: what shows, folds, counts and can be reached. */

installDialogShims();

afterEach(() => {
  cleanup();
  studioStore.getState().actions.resetForTests();
  resetStudioThreadFoldsForTests();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const scope: StudioScope = { accountId: adaAccount.id, workspaceId: "w-engine" };
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

const launch: StudioProject = {
  projectId: "p-launch",
  name: "Spring launch",
  tintIndex: 0,
  instructions: "",
  createdAt: daysAgo(9),
  updatedAt: daysAgo(9),
  archivedAt: null,
};
const hiring: StudioProject = { ...launch, projectId: "p-hiring", name: "Hiring" };
const inLaunch = { chat: { projectId: launch.projectId } };

const mount = async (
  threads: ReadonlyArray<FakeThread>,
  overrides: Partial<StudioSnapshot> = {},
  studioHandlers: NonNullable<Parameters<typeof stubZeke>[0]>["studioHandlers"] = {},
) => {
  const zeke = stubZeke({
    studioHandlers,
    studioSnapshot: {
      ...emptyStudioSnapshot(scope),
      scopeRevision: 1,
      chats: threads.map(fakeThread),
      ...overrides,
    },
  });
  const user = userEvent.setup();
  render(<StudioSidebar />);
  act(() => {
    studioStore.getState().actions.setScope(scope);
    studioStore.getState().actions.setVisible(true);
  });
  await waitFor(() => expect(studioStore.getState().snapshotLoaded).toBe(true));
  return { zeke, user };
};

const open = (chatId: string | null) =>
  act(() => studioStore.getState().actions.selectChat(chatId));

const update = (id: string, change: Partial<FakeThread>, threads: ReadonlyArray<FakeThread>) =>
  act(() => {
    studioStore.setState((state) => ({
      chats: state.chats.map((summary) => {
        const thread = threads.find((entry) => entry.id === id);
        return summary.chat.chatId === id && thread !== undefined
          ? fakeThread({ ...thread, ...change })
          : summary;
      }),
    }));
  });

const mainList = (name = "Recent Studio conversations") => screen.getByRole("list", { name });
const inside = (title: string) => screen.queryByRole("list", { name: `Threads inside ${title}` });
/** The rows inside a main thread, by their button's name. */
const rowsInside = (title: string) => {
  const list = inside(title);
  return list === null
    ? []
    : within(list)
        .getAllByRole("listitem")
        .map((item) => {
          const row = item.querySelector("[data-studio-thread-row]");
          return (
            row?.getAttribute("aria-label") ?? row?.querySelector("span.truncate")?.textContent
          );
        });
};
const row = (name: string | RegExp) => screen.getByRole("button", { name });
const fold = (title: string) => row(new RegExp(`^(Show|Hide) threads inside ${title}$`));

/** The row with the focus, by its label or title. */
const focused = () =>
  document.activeElement?.getAttribute("aria-label") ??
  document.activeElement?.querySelector("span.truncate")?.textContent;

const launchPlan: ReadonlyArray<FakeThread> = [
  { id: "Launch plan", ...completed },
  { id: "Landing page", parent: "Launch plan", started: 1, ...completed },
  { id: "Code review", parent: "Landing page", root: "Launch plan", started: 2, ...running },
  { id: "Audience", parent: "Launch plan", started: 3, ...running },
  { id: "Name ideas", parent: "Launch plan", started: 4, changed: 5, ...completed },
  { id: "Date check", parent: "Launch plan", started: 5, changed: 9, ...completed },
  { id: "Pricing", ...completed },
];

describe("threads inside a main thread", () => {
  it("show one level, with deeper ones only counted", async () => {
    await mount(launchPlan);
    expect(rowsInside("Launch plan")).toEqual([
      "Landing page",
      "Audience",
      "2 done, threads inside Launch plan",
    ]);
    const main = row(/^Launch plan ?, 2 threads working inside$/);
    expect(main.textContent).toContain("2 working");
    expect(row(/^Landing page ?, 1 thread working inside$/).textContent).toContain(
      "1 working inside",
    );
    expect(screen.queryByText("Code review")).toBeNull();
    // Nothing to fold, nothing to press.
    expect(screen.queryByRole("button", { name: "Show threads inside Pricing" })).toBeNull();
  });

  it("open finished ones in place, the last to finish first", async () => {
    const { user } = await mount(launchPlan);
    const done = row("2 done, threads inside Launch plan");
    expect(done.getAttribute("aria-expanded")).toBe("false");
    await user.click(done);
    expect(done.getAttribute("aria-expanded")).toBe("true");
    expect(rowsInside("Launch plan").slice(2)).toEqual([
      "2 done, threads inside Launch plan",
      "Date check",
      "Name ideas",
    ]);
  });

  it("fold and unfold, remembered when the sidebar comes back", async () => {
    const { user } = await mount(launchPlan);
    expect(fold("Launch plan").getAttribute("aria-expanded")).toBe("true");
    await user.click(fold("Launch plan"));
    expect(inside("Launch plan")).toBeNull();
    expect(row(/^Launch plan/).textContent).toContain("2 working");
    cleanup();
    render(<StudioSidebar />);
    expect(inside("Launch plan")).toBeNull();
    await user.click(fold("Launch plan"));
    expect(rowsInside("Launch plan")).toHaveLength(3);
  });

  it("start folded, and without a count, once everything is done", async () => {
    await mount([
      { id: "Quotes", ...completed },
      { id: "Interviews", parent: "Quotes", ...completed },
    ]);
    expect(inside("Quotes")).toBeNull();
    expect(fold("Quotes").getAttribute("aria-expanded")).toBe("false");
    expect(row("Quotes").textContent).not.toMatch(/working|Waiting/);
    // Going into the main thread shows them, and leaving it keeps them there.
    await open("Quotes");
    expect(rowsInside("Quotes")).toEqual(["1 done, thread inside Quotes"]);
    await open(null);
    expect(rowsInside("Quotes")).toEqual(["1 done, thread inside Quotes"]);
  });

  it.each([
    ["asks the person", asksPerson, "1 needs an answer", "1 question to answer inside"],
    [
      "needs an approval",
      { activeRunStatus: "waiting_approval", pendingApprovalCount: 1 },
      "1 needs approval",
      "1 pending approval inside",
    ],
    [
      "was interrupted",
      { lastRunStatus: "interrupted" },
      "1 interrupted",
      "1 interrupted thread inside",
    ],
    ["failed", { lastRunStatus: "failed" }, "1 failed", "1 failed thread inside"],
  ] satisfies ReadonlyArray<readonly [string, Partial<FakeThread>, string, string]>)(
    "stay in sight when folded while one, however deep, %s",
    async (_, state, words, spoken) => {
      const { user } = await mount(
        launchPlan.map((thread) =>
          thread.id === "Code review"
            ? { ...thread, activeRunStatus: null, lastRunStatus: null, ...state }
            : thread,
        ),
      );
      await user.click(fold("Launch plan"));
      expect(rowsInside("Launch plan")).toEqual(["Landing page"]);
      expect(row(new RegExp(`^Launch plan ?, ${spoken}`)).textContent).toContain(words);
      expect(row(/^Landing page/).textContent).toContain(`${words} inside`);
    },
  );

  it("tell a folded project what one deep inside needs", async () => {
    const { user } = await mount(
      launchPlan.map((thread) => ({
        ...thread,
        ...inLaunch,
        ...(thread.id === "Code review" ? asksPerson : {}),
        ...(thread.id === "Code review" ? { activeRunStatus: null } : {}),
      })),
      { projects: [launch] },
    );
    await user.click(row("Hide Spring launch threads"));
    expect(row("Show Spring launch threads, 1 question to answer")).toBeTruthy();
  });
});

/** Everything inside the main thread is done, while the person looks on. */
const finishAll = () =>
  act(() => {
    studioStore.setState((state) => ({
      chats: state.chats.map((summary) => {
        const thread = launchPlan.find(({ id }) => id === summary.chat.chatId);
        return thread === undefined
          ? summary
          : fakeThread({ ...thread, ...completed, activeRunStatus: null });
      }),
    }));
  });

describe("a branch that shows, once its last thread finishes", () => {
  it("stays open, with the focus and the finished threads the person looks at", async () => {
    const { user } = await mount(launchPlan);
    await user.click(row("2 done, threads inside Launch plan"));
    const read = row("Date check");
    act(() => read.focus());
    finishAll();
    expect(document.activeElement).toBe(read);
    expect(rowsInside("Launch plan")).toHaveLength(5);
    // Only the person folds it, and that holds.
    await user.click(fold("Launch plan"));
    expect(inside("Launch plan")).toBeNull();
  });

  it("stays open untouched, so no row under it moves", async () => {
    await mount(launchPlan);
    finishAll();
    expect(rowsInside("Launch plan")).toEqual(["4 done, threads inside Launch plan"]);
  });

  it("is still open when the list comes back, if its done line was opened", async () => {
    const { user } = await mount(launchPlan);
    await user.click(row("2 done, threads inside Launch plan"));
    finishAll();
    cleanup();
    render(<StudioSidebar />);
    expect(rowsInside("Launch plan")).toHaveLength(5);
  });
});

describe("the open thread", () => {
  it("marks its row, or the one it is deep inside of, even folded or done", async () => {
    const { user } = await mount(launchPlan);
    await user.click(fold("Launch plan"));
    await open("Code review");
    expect(rowsInside("Launch plan")).toEqual(["Landing page"]);
    expect(row(/^Landing page/).getAttribute("aria-current")).toBe("true");
    expect(row(/^Launch plan/).getAttribute("aria-current")).toBeNull();

    await open("Name ideas");
    expect(rowsInside("Launch plan")).toEqual(["Name ideas"]);
    expect(row("Name ideas").getAttribute("aria-current")).toBe("page");

    await open("Launch plan");
    expect(inside("Launch plan")).toBeNull();
    expect(row(/^Launch plan/).getAttribute("aria-current")).toBe("page");
  });

  it("unfolds the project it is in", async () => {
    const { user } = await mount(
      launchPlan.map((thread) => ({ ...thread, ...inLaunch })),
      { projects: [launch] },
    );
    await user.click(row("Hide Spring launch threads"));
    expect(screen.queryByRole("button", { name: /^Audience/ })).toBeNull();
    await open("Audience");
    expect(row("Audience").getAttribute("aria-current")).toBe("page");
  });

  it("opens from its row", async () => {
    const { user } = await mount(launchPlan);
    await user.click(row("Audience"));
    expect(studioStore.getState().selectedChatId).toBe("Audience");
  });
});

/** The titles of the main threads, from the top. */
const titles = () =>
  [...mainList().children].map((item) => item.querySelector("span.truncate")?.textContent);

describe("lists and limits", () => {
  it("count main threads only, and never fold away one with work deep inside", async () => {
    const many = Array.from({ length: 14 }, (_, index) => ({
      id: `Thread ${index}`,
      changed: 100 - index,
      ...completed,
    }));
    const { user } = await mount([
      ...many,
      { id: "sub", parent: "Thread 13", ...completed },
      { id: "deep", parent: "sub", root: "Thread 13", ...running },
      ...Array.from({ length: 5 }, (_, index) => ({ id: `s${index}`, parent: "Thread 0" })),
    ]);
    expect(screen.getByRole("heading", { name: "Recent · 14" })).toBeTruthy();
    expect(row(/^Thread 13/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Thread 11" })).toBeNull();
    await user.click(row("Show 3 more, Recent Studio conversations"));
    expect(row("Thread 11")).toBeTruthy();
  });

  it("move a main thread up when something inside it changes", async () => {
    const threads: ReadonlyArray<FakeThread> = [
      { id: "Old", changed: 1 },
      { id: "Inside", parent: "Old", changed: 1 },
      { id: "Recent", changed: 5 },
    ];
    await mount(threads);
    expect(titles()).toEqual(["Recent", "Old"]);
    update("Inside", { changed: 9 }, threads);
    expect(titles()).toEqual(["Old", "Recent"]);
  });

  it("keep a thread under its main one, whatever project each is in", async () => {
    await mount(
      [
        { id: "Plan", ...inLaunch },
        { id: "Helper", parent: "Plan", ...running, chat: { projectId: hiring.projectId } },
      ],
      { projects: [launch, hiring] },
    );
    expect(within(mainList("Spring launch threads")).getByText("Helper")).toBeTruthy();
    expect(screen.getByText("No threads yet")).toBeTruthy();
  });

  it("redraw only the row of a thread that changed, and its main one", async () => {
    const drawn: Array<string> = [];
    await mount(launchPlan);
    act(() => {
      studioStore.setState((state) => ({
        chats: state.chats.map((summary) => {
          const chat = { ...summary.chat };
          // A row reads its title each time it is drawn.
          Object.defineProperty(chat, "title", {
            enumerable: true,
            get: () => {
              drawn.push(chat.chatId);
              return chat.chatId;
            },
          });
          return { ...summary, chat };
        }),
      }));
    });
    expect(new Set(drawn)).toContain("Pricing");
    drawn.length = 0;
    update("Audience", { activeRunStatus: null, lastRunStatus: "failed" }, launchPlan);
    expect(row(/^Audience ?, failed$/)).toBeTruthy();
    expect([...new Set(drawn)]).toEqual(["Launch plan"]);
  });
});

const menuOf = async (user: ReturnType<typeof userEvent.setup>, title: string) => {
  await user.click(row(`Actions for ${title}`));
  return screen.getAllByRole("menuitem").map((item) => item.textContent);
};

describe("a thread's actions", () => {
  it("say what settling a main thread leaves in the list", async () => {
    const { user } = await mount(launchPlan);
    expect(await menuOf(user, "Launch plan")).toEqual([
      "Rename",
      "Copy ID",
      "SettleThe 5 threads inside it stay in the list.",
      "Move to project",
      "Delete",
    ]);
  });

  it("keep one inside another where it is, and rename it in place", async () => {
    const { zeke, user } = await mount(launchPlan);
    expect(await menuOf(user, "Audience")).toEqual([
      "Rename",
      "Copy ID",
      "Settle",
      `Move to project${studioThreadInsideStaysMessage}`,
      "Make it a separate threadIt keeps working, but no longer reports back.",
      "Delete",
    ]);
    await user.click(screen.getByRole("menuitem", { name: "Rename" }));
    const field = await screen.findByRole("textbox", { name: "Rename Audience" });
    // Arrow keys belong to the field while it is there.
    await user.type(field, "{ArrowLeft}{ArrowDown}");
    expect(document.activeElement).toBe(field);
    await user.clear(field);
    await user.type(field, "Readers{Enter}");
    expect(zeke.studioCalls.some((call) => call.name === "renameStudioChat")).toBe(true);
  });

  it("take a thread out of the one it is in, and back, with the keyboard going along", async () => {
    const place = (parentChatId: string | null, startedInChatId: string) =>
      update(
        "Audience",
        { startedInChatId, chat: { parentChatId, rootChatId: parentChatId } },
        launchPlan,
      );
    const { zeke, user } = await mount(
      launchPlan,
      {},
      {
        moveStudioThread: ({ parentChatId }) => {
          place(parentChatId, "Launch plan");
          return Promise.resolve({ ok: true, data: { moved: true } });
        },
      },
    );
    const moved = () =>
      zeke.studioCalls.filter(({ name }) => name === "moveStudioThread").map(({ args }) => args[0]);

    await menuOf(user, "Audience");
    await user.click(screen.getByRole("menuitem", { name: "Make it a separate thread" }));
    await waitFor(() => expect(focused()).toBe("Audience"));
    expect(rowsInside("Launch plan")).not.toContain("Audience");

    expect(await menuOf(user, "Audience")).toContain(
      "Move under Launch planIt reports back there when it’s done.",
    );
    await user.click(screen.getByRole("menuitem", { name: "Move under Launch plan" }));
    await waitFor(() => expect(rowsInside("Launch plan")).toContain("Audience"));
    await waitFor(() => expect(focused()).toBe("Audience"));
    expect(moved()).toMatchObject([
      { chatId: "Audience", parentChatId: null },
      { chatId: "Audience", parentChatId: "Launch plan" },
    ]);

    // The thread that started it is settled, so there is nowhere to go.
    place(null, "Gone");
    expect((await menuOf(user, "Audience")).join()).not.toContain("Move under");
  });

  it("say what deleting a main thread does to the ones inside", async () => {
    const { user } = await mount(launchPlan);
    await menuOf(user, "Launch plan");
    await user.click(screen.getByRole("menuitem", { name: "Delete" }));
    const dialog = await screen.findByRole("alertdialog");
    // The direct ones; each keeps what is inside it.
    expect(dialog.textContent).toContain("The 4 threads inside it stay, as main threads.");
  });
});

it("cuts a right-to-left title at its end, not its start", async () => {
  const title = "خطة إطلاق المنتج الجديد في الأسواق العربية خلال الربع القادم";
  await mount([{ id: title, ...completed }]);
  expect(row(title).querySelector("span.truncate")?.getAttribute("dir")).toBe("auto");
});

describe("the keyboard", () => {
  it("walks, opens and folds the list with arrow keys", async () => {
    const { user } = await mount(launchPlan);
    act(() => row(/^Launch plan/).focus());
    await user.keyboard("{ArrowDown}");
    expect(focused()).toBe("Landing page");
    await user.keyboard("{ArrowLeft}");
    expect(focused()).toBe("Launch plan");
    await user.keyboard("{ArrowLeft}");
    expect(inside("Launch plan")).toBeNull();
    await user.keyboard("{ArrowRight}");
    expect(rowsInside("Launch plan")).toHaveLength(3);
    await user.keyboard("{ArrowRight}{ArrowDown}{ArrowDown}{ArrowRight}");
    expect(focused()).toBe("2 done, threads inside Launch plan");
    expect(rowsInside("Launch plan")).toHaveLength(5);
    await user.keyboard("{ArrowRight}");
    expect(focused()).toBe("Date check");
    await user.keyboard("{End}");
    expect(focused()).toBe("Pricing");
    await user.keyboard("{Home}");
    expect(focused()).toBe("Launch plan");
  });
});

const finishAudience = () =>
  update("Audience", { ...completed, activeRunStatus: null, changed: 20 }, launchPlan);

const nameField = () => screen.getByRole("textbox", { name: "Rename Audience" });

describe("a row that finishes while the person is on it", () => {
  it("keeps a half-typed name, and the row with it, until the name is saved", async () => {
    const { zeke, user } = await mount(launchPlan);
    await user.click(row("Actions for Audience"));
    await user.click(screen.getByRole("menuitem", { name: "Rename" }));
    const before = await screen.findByRole("textbox", { name: "Rename Audience" });
    await user.clear(before);
    await user.type(before, "Rea");
    finishAudience();
    expect(nameField()).toBe(before);
    expect(document.activeElement).toBe(before);
    await user.type(before, "ders");
    expect(before).toHaveProperty("value", "Readers");
    // Folding the main thread leaves it in sight too.
    act(() => setStudioThreadFold("threads", "Launch plan", false));
    expect(nameField()).toBe(before);
    expect(zeke.studioCalls.some((call) => call.name === "renameStudioChat")).toBe(false);

    act(() => setStudioThreadFold("threads", "Launch plan", true));
    await user.type(before, "{Enter}");
    expect(zeke.studioCalls.some((call) => call.name === "renameStudioChat")).toBe(true);
    // Now it goes behind the line, and the keyboard with it.
    expect(rowsInside("Launch plan")).toEqual([
      "Landing page",
      "3 done, threads inside Launch plan",
    ]);
    expect(document.activeElement).toBe(row("3 done, threads inside Launch plan"));
  });

  it.each([
    [
      "settled threads",
      () => studioStore.getState().actions.openSettled(),
      () => studioStore.getState().actions.closeSettled(),
    ],
    [
      "the project's files",
      () => studioStore.getState().actions.setSidebarPane("files"),
      () => studioStore.getState().actions.setSidebarPane("threads"),
    ],
  ])("stops renaming when the list gives way to %s", async (_, leave, comeBack) => {
    const { user } = await mount(
      launchPlan.map((thread) => ({ ...thread, ...inLaunch })),
      { projects: [launch] },
    );
    act(() => studioStore.getState().actions.selectProject(launch.projectId));
    await user.click(row("Actions for Audience"));
    await user.click(screen.getByRole("menuitem", { name: "Rename" }));
    await screen.findByRole("textbox", { name: "Rename Audience" });
    await act(async () => leave());
    expect(screen.queryByRole("textbox", { name: "Rename Audience" })).toBeNull();
    await act(async () => comeBack());
    expect(row("Audience")).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "Rename Audience" })).toBeNull();
  });

  it("keeps a main thread in sight past the limit while it is renamed", async () => {
    const many: ReadonlyArray<FakeThread> = Array.from({ length: 12 }, (_, index) => ({
      id: `Thread ${index}`,
      changed: 100 - index,
    }));
    const { user } = await mount(many);
    await user.click(row("Actions for Thread 9"));
    await user.click(screen.getByRole("menuitem", { name: "Rename" }));
    const name = await screen.findByRole("textbox", { name: "Rename Thread 9" });
    update("Thread 11", { changed: 200 }, many);
    expect(screen.getByRole("textbox", { name: "Rename Thread 9" })).toBe(name);
    expect(document.activeElement).toBe(name);
  });

  it("moves the focus to the done line when its row goes behind it", async () => {
    await mount(launchPlan);
    act(() => row("Audience").focus());
    finishAudience();
    expect(document.activeElement).toBe(row("3 done, threads inside Launch plan"));
  });

  it("keeps the same row, with the focus on it, when the done line is open", async () => {
    const { user } = await mount(launchPlan);
    await user.click(row("2 done, threads inside Launch plan"));
    const before = row("Audience");
    act(() => before.focus());
    finishAudience();
    expect(row("Audience")).toBe(before);
    expect(document.activeElement).toBe(before);
  });

  it("moves the focus to the main row when a folded one no longer needs the person", async () => {
    const threads = launchPlan.map((thread) =>
      thread.id === "Audience" ? { ...thread, activeRunStatus: null, ...asksPerson } : thread,
    );
    const { user } = await mount(threads);
    await user.click(fold("Launch plan"));
    act(() => row(/^Audience/).focus());
    act(() => {
      studioStore.setState((state) => ({
        chats: state.chats.map((summary) =>
          summary.chat.chatId === "Audience"
            ? fakeThread({ id: "Audience", parent: "Launch plan", ...completed })
            : summary,
        ),
      }));
    });
    expect(document.activeElement).toBe(row(/^Launch plan/));
  });
});

describe("opening a thread from elsewhere", () => {
  it("scrolls its row, or the one it is deep inside of, into view once", async () => {
    const scrolled: Array<string | undefined> = [];
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function record(
      this: Element,
    ) {
      scrolled.push(this.querySelector("[data-studio-thread-row] span.truncate")?.textContent);
    });
    await mount(launchPlan);
    expect(scrolled).toEqual([]);
    await open("Code review");
    expect(scrolled).toEqual(["Landing page"]);
    expect(scroll).toHaveBeenLastCalledWith({ block: "nearest" });
    await open("Date check");
    expect(scrolled).toEqual(["Landing page", "Date check"]);
    // News of the open thread leaves the list where the person put it.
    update("Date check", { ...running, changed: 30 }, launchPlan);
    expect(scrolled).toHaveLength(2);
  });
});

const spinners = () => document.querySelectorAll("[data-studio-thread-working]");

describe("threads that wait", () => {
  const waiting = launchPlan.map((thread) =>
    thread.id === "Audience" || thread.id === "Code review"
      ? { ...thread, activeRunStatus: "queued" as const, lastRunStatus: "queued" as const }
      : thread,
  );

  it("for their turn say why, at both levels, and nothing spins or counts as working", async () => {
    await mount([...waiting, { id: "Solo", activeRunStatus: "queued", lastRunStatus: "queued" }], {
      activeRuns: ["Audience", "Code review", "Solo"].map((id) => fakeRun(id, "queued")),
      runWaits: { "run-Audience": "slot", "run-Code review": "slot", "run-Solo": "folder" },
    });
    expect(spinners()).toHaveLength(0);
    expect(row(/^Launch plan/).textContent).toContain("Waiting for 2 threads");
    const audience = row(/^Audience ?, waiting for a free slot$/);
    expect(within(audience).getByTitle("Waiting for a free slot").textContent).toBe("Waiting");
    expect(row(/^Solo ?, waiting for another thread in this folder$/)).toBeTruthy();
    act(() => studioStore.setState({ runWaits: {} }));
    expect(spinners()).toHaveLength(3);
  });

  it("for the person to read messages stay in sight when folded", async () => {
    const { user } = await mount(
      launchPlan.map((thread) => ({
        ...thread,
        ...completed,
        activeRunStatus: null,
        ...(thread.id === "Code review"
          ? {
              mail: {
                questionsForPerson: 0,
                hasPending: true,
                awaitsThread: false,
                hasPausedMessage: false,
              },
            }
          : {}),
      })),
      { heldMailByChat: { "Code review": 1 } },
    );
    await user.click(fold("Launch plan"));
    expect(rowsInside("Launch plan")).toEqual(["Landing page"]);
    expect(row(/^Launch plan ?, 1 message waiting for you inside$/).textContent).toContain(
      "1 message waiting",
    );
    const page = row(/^Landing page/);
    expect(within(page).getByTitle(/waiting for you$/)).toBeTruthy();
  });
});

describe("damaged data", () => {
  it("still lists every thread when parents go in a circle", async () => {
    await mount([
      { id: "One", parent: "Two", started: 1, ...running },
      { id: "Two", parent: "One", started: 2, ...running },
    ]);
    expect(row(/^One/)).toBeTruthy();
    expect(rowsInside("One")).toEqual(["Two"]);
  });
});

describe("timers", () => {
  it("tick only on the rows of threads at work themselves", async () => {
    await mount(
      [
        ...launchPlan,
        { id: "Next", activeRunStatus: "queued" },
        { id: "Asks", activeRunStatus: "waiting_approval", pendingApprovalCount: 1 },
      ],
      {
        activeRuns: [
          fakeRun("Audience"),
          fakeRun("Code review"),
          fakeRun("Next", "queued"),
          fakeRun("Asks", "waiting_approval"),
        ],
      },
    );
    const ticking = [...document.querySelectorAll("[data-studio-elapsed]")];
    expect(ticking).toHaveLength(1);
    expect(row("Audience").contains(ticking[0] ?? null)).toBe(true);
    // Unfolded, its fold button must not hide its age as an open menu does.
    const age = [...row(/^Launch plan/).querySelectorAll("span")].find(
      (span) => span.textContent === "now",
    );
    expect(age?.className).toContain("[aria-haspopup]");
  });
});
