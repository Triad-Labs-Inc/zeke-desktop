// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { StudioChat, StudioProjectCodebase, StudioThreadMessage } from "@zeke/shared";
import { studioRepositoryQuestionPayload } from "@zeke/shared/studioQuestions";
import { topLevelStudioChatPlace } from "@zeke/shared/studioState";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioQuestionCard } from "../src/renderer/components/studio/studio-question-card.tsx";
import { resetQuestionAnsweringForTests } from "../src/renderer/lib/studioQuestionAnswers.ts";
import { resetStudioQuestionFocusForTests } from "../src/renderer/lib/studioQuestionFocus.ts";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import type {
  StudioAnswerQuestionRequest,
  StudioPublishProblem,
  StudioZekeApi,
} from "../src/studioIpc.ts";
import { emptyStudioSnapshot } from "./fakeStudio.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";

// The guard against a second press has its own tests; these press at once.
vi.mock("../src/renderer/lib/pressInPlace.ts", () => ({ usePressInPlace: () => undefined }));

installDialogShims();

afterEach(() => {
  cleanup();
  studioStore.getState().actions.resetForTests();
  resetQuestionAnsweringForTests();
  resetStudioQuestionFocusForTests();
  vi.unstubAllGlobals();
});

const scope = { accountId: adaAccount.id, workspaceId: "w-engine" };
const now = "2026-01-01T00:00:00.000Z";

const repoOf = (
  name: string,
  projectId: string | null,
  more: Partial<StudioProjectCodebase> = {},
): StudioProjectCodebase => ({
  codebaseId: `cb-${name}`,
  projectId,
  name,
  rootPath: `/Users/ada/Code/${name}`,
  origin: "attached",
  isGitRepo: true,
  defaultBranch: "main",
  gitCommonDir: `/Users/ada/Code/${name}/.git`,
  defaultMode: "worktree",
  setupCommand: null,
  setupApprovedAt: null,
  trustedAt: now,
  createdAt: now,
  updatedAt: now,
  ...more,
});
const projectOf = (projectId: string, name: string) => ({
  projectId,
  name,
  tintIndex: 0,
  instructions: "",
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
});
const chat: StudioChat = {
  chatId: "c-plan",
  title: "Launch plan",
  titleSource: "auto",
  ...topLevelStudioChatPlace,
  projectId: "p-launch",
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
const question: StudioThreadMessage = {
  id: "q-1",
  fromChatId: chat.chatId,
  fromLabel: chat.title,
  fromRunId: "run",
  toChatId: null,
  kind: "question",
  body: "Which repo is this for?",
  payload: studioRepositoryQuestionPayload,
  inReplyTo: null,
  state: "pending",
  createdAt: now,
  deliveredRunId: null,
  deliveredAt: null,
};

const site = repoOf("triad-site", "p-launch");
const web = repoOf("zeke-web", "p-web");

const setUp = async (
  codebases: ReadonlyArray<StudioProjectCodebase>,
  handlers: Partial<StudioZekeApi> = {},
) => {
  const zeke = stubZeke({
    studioSnapshot: {
      ...emptyStudioSnapshot(scope),
      projects: [projectOf("p-launch", "Spring launch"), projectOf("p-web", "Web")],
      codebases,
      chats: [{ chat, activeRunStatus: null, pendingApprovalCount: 0, hasInterruptedRun: false }],
    },
    studioHandlers: {
      answerStudioQuestion: async () => ({
        ok: true,
        data: { question: { question, answer: null, closedBy: null } },
      }),
      ...handlers,
    },
  });
  studioStore.getState().actions.setScope(scope);
  await act(() => studioStore.getState().actions.loadSnapshot());
  const view = render(<StudioQuestionCard entry={{ question, answer: null, closedBy: null }} />);
  /** The question closed, or its thread was left. */
  const goAway = () => view.rerender(<p>Elsewhere</p>);
  const callsTo = (name: string) =>
    zeke.studioCalls.filter((call) => call.name === name).map((call) => call.args[0]);
  const answers = () =>
    zeke.studioCalls.flatMap((call) =>
      call.name === "answerStudioQuestion"
        ? // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- what the window sent, as it is typed to
          [(call.args[0] as StudioAnswerQuestionRequest).reply]
        : [],
    );
  return { user: userEvent.setup(), callsTo, answers, goAway };
};
const row = (name: string | RegExp) => screen.getByRole("button", { name });
const rows = () =>
  within(screen.getByRole("group", { name: "Which repo is this for?" }))
    .getAllByRole("button")
    .map((button) => button.textContent);

describe("Which repo is this for?", () => {
  it("offers the project's repos, others marked, and answers with the one clicked, once", async () => {
    const { user, answers } = await setUp([
      site,
      repoOf("notes", "p-launch", { isGitRepo: false, defaultBranch: null }),
      web,
      // Zeke's own folders and one linked here already are no other project's to offer.
      repoOf("made", "p-web", { origin: "created" }),
      repoOf("same", "p-web", { rootPath: site.rootPath }),
    ]);
    expect(rows()).toEqual([
      "notesFolder",
      "triad-sitemain",
      "zeke-webIn Web",
      "Link an existing repo…",
      "Create a new repo…",
      "Skip",
    ]);
    await user.dblClick(row(/^triad-site/));
    expect(answers()).toEqual([{ kind: "repository", codebaseId: "cb-triad-site" }]);
  });

  it("tells two repos with one name apart by their folder, and asks without a list when none fits", async () => {
    await setUp([
      repoOf("site", "p-launch", { codebaseId: "a", rootPath: "/Users/ada/work/site" }),
      repoOf("site", "p-launch", { codebaseId: "b", rootPath: "/Users/ada/old/site" }),
    ]);
    expect(rows().slice(0, 2)).toEqual(["sitework/site", "siteold/site"]);
    cleanup();
    studioStore.getState().actions.resetForTests();
    resetStudioQuestionFocusForTests();
    await setUp([]);
    expect(rows()).toEqual(["Link an existing repo…", "Create a new repo…", "Skip"]);
    expect(screen.queryByRole("separator")).toBeNull();
  });

  it("shows as much of a path as tells repos with one name apart, here and in other projects", async () => {
    const at = (codebaseId: string, projectId: string, rootPath: string) =>
      repoOf("site", projectId, { codebaseId, rootPath });
    await setUp([
      at("a", "p-launch", "/Users/ada/client-a/work/site"),
      at("b", "p-launch", "/Users/ada/client-b/work/site"),
      at("c", "p-web", "/Users/ada/web/new/site"),
      at("d", "p-web", "/Users/ada/web/old/site"),
      repoOf("docs", "p-web"),
    ]);
    expect(rows().slice(0, 5)).toEqual([
      "siteclient-a/work/site",
      "siteclient-b/work/site",
      "siteIn Web · new/site",
      "docsIn Web",
      "siteIn Web · old/site",
    ]);
    expect(row("site, client-b/work/site").title).toBe("/Users/ada/client-b/work/site");
  });

  it("can be skipped when no repo fits", async () => {
    const { user, answers } = await setUp([site]);
    await user.click(row("Skip"));
    expect(answers()).toEqual([{ kind: "skip" }]);
  });

  it("links one through the drawer, and answers nothing when that is cancelled", async () => {
    const { codebaseId: _id, ...folder } = repoOf("launch-site", null);
    const { user, answers, callsTo } = await setUp([site], {
      pickStudioCodebaseFolder: async () => ({ ok: true, data: folder }),
    });
    await user.click(row("Link an existing repo…"));
    let drawer = await screen.findByRole("dialog", { name: "Link launch-site" });
    await user.click(within(drawer).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(answers()).toEqual([]);
    expect(callsTo("attachStudioProjectCodebase")).toEqual([]);

    await user.click(row("Link an existing repo…"));
    drawer = await screen.findByRole("dialog", { name: "Link launch-site" });
    const trust = within(drawer).getByRole<HTMLButtonElement>("button", { name: "Trust and link" });
    await waitFor(() => expect(trust.disabled).toBe(false));
    await user.click(trust);
    await waitFor(() =>
      expect(answers()).toEqual([{ kind: "repository", codebaseId: "codebase-launch-site" }]),
    );
    expect(callsTo("attachStudioProjectCodebase")).toMatchObject([
      { projectId: "p-launch", rootPath: folder.rootPath, trustConfirmed: true },
    ]);
  });

  it("answers nothing for a question that is gone once the repo is linked", async () => {
    const { codebaseId: _id, ...folder } = repoOf("launch-site", null);
    const linking = Promise.withResolvers<void>();
    const { user, answers, goAway } = await setUp([], {
      pickStudioCodebaseFolder: async () => ({ ok: true, data: folder }),
      attachStudioProjectCodebase: async () => {
        await linking.promise;
        return { ok: true, data: repoOf("launch-site", "p-launch") };
      },
    });
    await user.click(row("Link an existing repo…"));
    const trust = await screen.findByRole<HTMLButtonElement>("button", { name: "Trust and link" });
    await waitFor(() => expect(trust.disabled).toBe(false));
    await user.click(trust);
    goAway();
    await act(async () => linking.resolve());
    expect(studioStore.getState().codebases).toHaveLength(1);
    expect(answers()).toEqual([]);
  });

  it("keeps its place when the folder dialog is cancelled, and takes no click meanwhile", async () => {
    let cancel: (() => void) | undefined;
    const { user, answers, callsTo } = await setUp([site], {
      pickStudioCodebaseFolder: () =>
        new Promise((resolve) => {
          cancel = () => resolve({ ok: true, data: null });
        }),
    });
    await user.click(row("Link an existing repo…"));
    expect(row("Link an existing repo…").getAttribute("aria-disabled")).toBe("true");
    await user.click(row(/^triad-site/));
    row("Link an existing repo…").focus();
    await user.keyboard("{Enter}");
    await act(async () => cancel?.());
    expect(document.activeElement).toBe(row("Link an existing repo…"));
    expect(answers()).toEqual([]);
    expect(callsTo("pickStudioCodebaseFolder")).toHaveLength(1);
    await user.click(row(/^triad-site/));
    expect(answers()).toHaveLength(1);
  });

  it("can't be left while a repo is being linked, so nothing is answered behind it", async () => {
    const { codebaseId: _id, ...folder } = repoOf("launch-site", null);
    let finish: (() => void) | undefined;
    const { user, answers } = await setUp([], {
      pickStudioCodebaseFolder: async () => ({ ok: true, data: folder }),
      attachStudioProjectCodebase: () =>
        new Promise((resolve) => {
          finish = () => resolve({ ok: true, data: repoOf("launch-site", "p-launch") });
        }),
    });
    await user.click(row("Link an existing repo…"));
    const drawer = await screen.findByRole("dialog", { name: "Link launch-site" });
    const trust = within(drawer).getByRole<HTMLButtonElement>("button", { name: "Trust and link" });
    await waitFor(() => expect(trust.disabled).toBe(false));
    await user.click(trust);
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog", { name: "Link launch-site" })).toBeTruthy();
    expect(answers()).toEqual([]);
    await act(async () => finish?.());
    await waitFor(() => expect(answers()).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("asks for trust before another project's repo is used here", async () => {
    const { codebaseId: _id, ...folder } = web;
    const { user, answers, callsTo } = await setUp([web], {
      pickStudioCodebaseFolder: async () => ({ ok: true, data: folder }),
    });
    await user.click(row(/^zeke-web/));
    await screen.findByRole("dialog", { name: "Link zeke-web" });
    expect(callsTo("pickStudioCodebaseFolder")).toMatchObject([
      { linkedCodebaseId: "cb-zeke-web" },
    ]);
    expect(answers()).toEqual([]);
  });

  it("stays open and says why when an answer isn't taken", async () => {
    const { user, answers } = await setUp([site], {
      answerStudioQuestion: async () => ({
        ok: false,
        error: "invalid_request",
        message: "That repo is no longer linked to this project. Choose another one.",
      }),
    });
    await user.click(row(/^triad-site/));
    expect((await screen.findByRole("alert")).textContent).toContain("no longer linked");
    await user.click(row(/^triad-site/));
    await waitFor(() => expect(answers()).toHaveLength(2));
  });
});

const openNewRepo = async (
  github: "ready" | "no_gh",
  publishProblem: StudioPublishProblem | null = null,
) => {
  const made = repoOf("launch-site", "p-launch");
  const given = await setUp([], {
    getNewStudioRepositoryOptions: async () => ({ ok: true, data: { github } }),
    pickNewStudioRepositoryPlace: async () => ({
      ok: true,
      data: { parentPath: "/Users/ada/Code" },
    }),
    createStudioRepository: async () => ({ ok: true, data: { codebase: made, publishProblem } }),
  });
  await given.user.click(row("Create a new repo…"));
  const dialog = await screen.findByRole("dialog", { name: "Create a new repo" });
  return { ...given, dialog };
};

describe("Create a new repo", () => {
  it("needs a name and a place, and publishes only by the button that says so", async () => {
    const { user, dialog, callsTo, answers } = await openNewRepo("ready");
    const create = await within(dialog).findByRole<HTMLButtonElement>("button", {
      name: "Create on GitHub",
    });
    expect(create.disabled).toBe(true);
    const name = within(dialog).getByRole("textbox", { name: "Name" });
    await user.type(name, "launch site");
    expect(within(dialog).getByText(/Use letters, numbers/)).toBeTruthy();
    await user.clear(name);
    await user.type(name, "launch-site");
    await user.click(within(dialog).getByRole("button", { name: "Choose…" }));
    expect(within(dialog).getByText("/Users/ada/Code/launch-site")).toBeTruthy();
    expect(callsTo("createStudioRepository")).toEqual([]);

    await user.click(within(dialog).getByRole("radio", { name: "Only on this computer" }));
    await user.click(within(dialog).getByRole("button", { name: "Create repo" }));
    await waitFor(() =>
      expect(answers()).toEqual([{ kind: "repository", codebaseId: "cb-launch-site" }]),
    );
    expect(callsTo("createStudioRepository")).toMatchObject([
      {
        projectId: "p-launch",
        name: "launch-site",
        parentPath: "/Users/ada/Code",
        publishTo: "nowhere",
      },
    ]);
  });

  it.each([
    ["not_sent", "Permission denied.", /launch-site is on GitHub, but your files weren’t sent/],
    ["unknown", null, "GitHub took too long to answer"],
  ] as const)("tells a repo that is %s from one that isn't there", async (kind, detail, title) => {
    const { user, dialog, answers } = await openNewRepo("ready", { kind, detail });
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "launch-site");
    await user.click(within(dialog).getByRole("button", { name: "Choose…" }));
    await user.click(await within(dialog).findByRole("button", { name: "Create on GitHub" }));
    const told = await screen.findByRole("dialog", { name: title });
    expect(within(told).queryByRole("alert")?.textContent ?? null).toBe(detail);
    expect(within(told).queryByText(/isn’t on GitHub/)).toBeNull();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(answers()).toHaveLength(1));
  });

  it("offers only this computer without GitHub CLI", async () => {
    const { dialog } = await openNewRepo("no_gh");
    await within(dialog).findByText(/Needs GitHub CLI/);
    expect(within(dialog).getByRole("button", { name: "Create repo" })).toBeTruthy();
    expect(
      within(dialog).getByRole<HTMLButtonElement>("radio", { name: /Private on GitHub/ }).disabled,
    ).toBe(true);
  });

  it("says when GitHub refused, then goes on with the repo that was made", async () => {
    const { user, dialog, answers } = await openNewRepo("ready", {
      kind: "not_there",
      detail: "Name already exists.",
    });
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "launch-site");
    await user.click(within(dialog).getByRole("button", { name: "Choose…" }));
    await user.click(await within(dialog).findByRole("button", { name: "Create on GitHub" }));
    const told = await screen.findByRole("dialog", { name: /launch-site isn’t on GitHub/ });
    expect(within(told).getByRole("alert").textContent).toBe("Name already exists.");
    expect(answers()).toEqual([]);
    await user.click(within(told).getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(answers()).toHaveLength(1));
  });
});
