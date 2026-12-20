// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  StudioChat,
  StudioLibraryFile,
  StudioMessage,
  StudioRun,
  StudioScope,
} from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkdownContent } from "../src/renderer/components/file-preview/markdown-content.tsx";
import { StudioPage } from "../src/renderer/components/studio/studio-page.tsx";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import type { StudioChatPage, StudioChatSummary, StudioSnapshot } from "../src/studioIpc.ts";
import { emptyStudioSnapshot } from "./fakeStudio.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";

installDialogShims();

afterEach(() => {
  cleanup();
  studioStore.getState().actions.resetForTests();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const scopeA: StudioScope = { accountId: adaAccount.id, workspaceId: "w-engine" };
const now = "2026-01-01T00:00:00.000Z";

const chat: StudioChat = {
  chatId: "c-md",
  title: "Markdown check",
  titleSource: "auto",
  projectId: null,
  codebaseId: null,
  executionMode: "project_only",
  worktreePath: null,
  worktreeBranch: null,
  status: "active",
  workDir: "/tmp/studio/c-md/work",
  draftText: "",
  lastTarget: null,
  createdAt: now,
  updatedAt: now,
  deletedAt: null,
};

const notesFile: StudioLibraryFile = {
  fileId: "file-notes",
  sourceChatId: chat.chatId,
  projectId: null,
  sourceChatTitle: chat.title,
  origin: "generated",
  relativePath: "docs/notes.md",
  storagePath: "/tmp/studio/library/file-notes/current/notes.md",
  originalPath: null,
  displayName: "notes.md",
  mimeType: "text/markdown",
  sizeBytes: 120,
  latestVersionId: null,
  createdAt: now,
  updatedAt: now,
  deletedAt: null,
};

const makeMessage = (
  messageId: string,
  role: "user" | "assistant",
  content: string,
  runId: string,
  finalized = true,
): StudioMessage => ({
  messageId,
  chatId: chat.chatId,
  runId,
  role,
  content,
  attachments: [],
  finalized,
  createdAt: now,
  updatedAt: now,
});

const makeRun = (runId: string, status: StudioRun["status"] = "completed"): StudioRun => ({
  runId,
  chatId: chat.chatId,
  userMessageId: `u-${runId}`,
  assistantMessageId: `a-${runId}`,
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
  createdAt: now,
  startedAt: now,
  finishedAt: status === "completed" ? now : null,
  suspendedAt: null,
});

const summaryOf = (item: StudioChat): StudioChatSummary => ({
  chat: item,
  activeRunStatus: null,
  pendingApprovalCount: 0,
  hasInterruptedRun: false,
});

describe("Studio Markdown rendering", () => {
  it("renders assistant replies and user messages with formatted Markdown, code blocks, links, and local file previews", async () => {
    const userPrompt = [
      "Check **PR details** for `README.md` at https://github.com/Triad-Labs-Inc/zeke-desktop/pull/525.",
      "",
      "```sh",
      "pnpm check",
      "```",
    ].join("\n");

    const assistantReply = [
      "The README PR is up: https://github.com/Triad-Labs-Inc/zeke-desktop/pull/525",
      "",
      "**How I got around the earlier errors:** your `gh` token worked on `feat/fix_doc_room_alarm`.",
      "",
      "See [Board Notes](docs/notes.md) for the summary.",
      "",
      "```sh",
      "git branch -f feat/fix-doc-room-alarm-zero e9ca5f47",
      "git push --force-with-lease origin feat/fix-doc-room-alarm-zero",
      "```",
    ].join("\n");

    const run = makeRun("run-1");
    const snapshot: StudioSnapshot = {
      ...emptyStudioSnapshot(scopeA),
      scopeRevision: 1,
      chats: [summaryOf(chat)],
      libraryFiles: [notesFile],
    };
    const page: StudioChatPage = {
      scope: scopeA,
      chatId: chat.chatId,
      chatRevision: 1,
      chat,
      messages: [
        makeMessage("u-run-1", "user", userPrompt, run.runId),
        makeMessage("a-run-1", "assistant", assistantReply, run.runId),
      ],
      runs: [run],
      approvals: [],
      activities: {},
      handoffReceipts: {},
      libraryFiles: [notesFile],
    };

    const zeke = stubZeke({
      studioSnapshot: snapshot,
      studioHandlers: {
        getStudioChatPage: () => Promise.resolve({ ok: true, data: page }),
      },
    });
    const user = userEvent.setup();
    render(
      <div className="flex h-[700px] w-[1200px]">
        <StudioPage />
      </div>,
    );
    act(() => {
      studioStore.getState().actions.setScope(scopeA);
      studioStore.getState().actions.setVisible(true);
      void studioStore.getState().actions.selectChat(chat.chatId);
    });

    const response = await screen.findByRole("article", { name: "Studio response" });

    // Assistant reply: bold, inline code, snake_case preserved, bare URL, local link, fenced code block with language & Copy.
    expect(response.querySelector("strong")?.textContent).toBe(
      "How I got around the earlier errors:",
    );
    const inlineCodes = Array.from(response.querySelectorAll("p code")).map((el) => el.textContent);
    expect(inlineCodes).toEqual(["gh", "feat/fix_doc_room_alarm"]);
    expect(response.querySelector("em")).toBeNull();
    expect(response.textContent).not.toContain("**");
    expect(response.textContent).not.toContain("```sh");

    const prLink = within(response).getByRole("link", {
      name: "https://github.com/Triad-Labs-Inc/zeke-desktop/pull/525",
    });
    await user.click(prLink);
    expect(
      zeke.messageCalls.some(
        (call) =>
          call.name === "openMessageLink" &&
          call.arguments[0] === "https://github.com/Triad-Labs-Inc/zeke-desktop/pull/525",
      ),
    ).toBe(true);

    const codeBlock = response.querySelector("pre code");
    expect(codeBlock?.textContent).toContain("git branch -f feat/fix-doc-room-alarm-zero e9ca5f47");
    expect(within(response).getByText("sh")).toBeTruthy();
    expect(within(response).getByRole("button", { name: "Copy code" })).toBeTruthy();

    // Local link matching a Studio library file opens its preview.
    await user.click(within(response).getByRole("button", { name: "Board Notes" }));
    await waitFor(() =>
      expect(studioStore.getState().previewTarget).toEqual({
        fileId: notesFile.fileId,
        versionNumber: null,
      }),
    );

    // User message bubble (sent from chat input) also renders Markdown cleanly.
    const userBold = screen.getByText("PR details");
    expect(userBold.tagName).toBe("STRONG");
    const userBubble = userBold.closest<HTMLElement>(".rounded-2xl");
    expect(userBubble).not.toBeNull();
    if (userBubble === null) return;
    expect(userBubble.querySelector("p code")?.textContent).toBe("README.md");
    expect(userBubble.querySelector("pre code")?.textContent).toBe("pnpm check");
    expect(
      within(userBubble).getByRole("link", {
        name: "https://github.com/Triad-Labs-Inc/zeke-desktop/pull/525",
      }),
    ).toBeTruthy();
  });

  it("renders tables, task lists, ordered starts, strikethrough, nested backticks, and rejects unsafe links/HTML", async () => {
    const openLink = vi.fn<(url: string) => void>();
    const text = [
      "| File | Status |",
      "| :--- | ---: |",
      "| `studio-page.tsx` | **ready** |",
      "",
      "- [x] Render replies",
      "- [ ] Keep `_snake_case_` plain and _italic_ styled",
      "",
      "3. Third step with ~~old~~ and ***bold italic*** and ``a ` b``",
      "4. Balanced URL (https://en.wikipedia.org/wiki/Markdown_(markup)).",
      "",
      "[bad](javascript:alert(1)) <script>alert(1)</script>",
    ].join("\n");

    const user = userEvent.setup();
    const { container } = render(
      <MarkdownContent text={text} showCopyButton onOpenLink={openLink} />,
    );

    // GFM table
    const table = container.querySelector("table");
    expect(table).not.toBeNull();
    expect(table!.querySelectorAll("thead th").length).toBe(2);
    expect(table!.querySelector("tbody td code")?.textContent).toBe("studio-page.tsx");
    expect(table!.querySelector("tbody td strong")?.textContent).toBe("ready");

    // Ordered list start preserved
    const ol = container.querySelector("ol");
    expect(ol?.getAttribute("start")).toBe("3");

    // Inline formatting
    expect(container.querySelector("s")?.textContent).toBe("old");
    expect(container.querySelector("em")?.textContent).toBe("italic");
    expect(container.querySelector("li code")?.textContent).toBe("_snake_case_");
    expect(
      Array.from(container.querySelectorAll("code")).some((el) => el.textContent === "a ` b"),
    ).toBe(true);

    // Balanced bare URL strips outer parens/period while preserving inner `(markup)`
    const wikiLink = screen.getByRole("link", {
      name: "https://en.wikipedia.org/wiki/Markdown_(markup)",
    });
    await user.click(wikiLink);
    expect(openLink).toHaveBeenCalledWith("https://en.wikipedia.org/wiki/Markdown_(markup)");

    // Unsafe scheme and raw HTML stay inert text
    expect(container.querySelector("script")).toBeNull();
    expect(screen.queryByRole("link", { name: "bad" })).toBeNull();
    expect(container.textContent).toContain("<script>alert(1)</script>");
  });

  it("handles pathological URL brackets, huge tables, distinct backticks, multi-backtick table cells, task a11y, list starts, and snake_case inside underscore emphasis", () => {
    // 1. Multi-backtick pipe in table + accessible task status + ordered list starts (0 and 1000) + underscore emphasis around snake_case.
    const text = [
      "| Expr | Value |",
      "| --- | --- |",
      "| ``a|b`` | ok |",
      "",
      "- [x] Done item",
      "- [ ] Open item",
      "",
      "0. Zero item",
      "",
      "1000. Thousand item",
      "",
      "_use snake_case here_ and __keep foo__bar bold__",
    ].join("\n");
    const { container } = render(<MarkdownContent text={text} />);

    const cells = Array.from(container.querySelectorAll("tbody td")).map((el) => el.textContent);
    expect(cells).toEqual(["a|b", "ok"]);
    expect(container.textContent).toContain("Completed task: ");
    expect(container.textContent).toContain("Incomplete task: ");

    const ols = Array.from(container.querySelectorAll("ol"));
    expect(ols.map((el) => el.getAttribute("start"))).toEqual(["0", "1000"]);
    expect(container.querySelector("em")?.textContent).toBe("use snake_case here");
    expect(container.querySelector("strong")?.textContent).toBe("keep foo__bar bold");

    // 2. Pathological inputs stay linear and bounded (zero hang / cell explosion).
    const start = performance.now();
    const adversarial = [
      `https://example.com/${")".repeat(50_000)}`,
      Array.from({ length: 200 }, (_, n) => "`".repeat(n + 1)).join(" x "),
      `| ${Array.from({ length: 120 }, (_, n) => `c${n}`).join(" | ")} |`,
      `| ${Array.from({ length: 120 }, () => "---").join(" | ")} |`,
      ...Array.from({ length: 200 }, () => "|"),
    ].join("\n");
    const { container: advContainer } = render(<MarkdownContent text={adversarial} />);
    expect(advContainer.querySelector("table")).toBeNull();
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});
