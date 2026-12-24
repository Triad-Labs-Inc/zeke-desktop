import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import {
  StudioChat,
  StudioExecutionMode,
  StudioProject,
  StudioProjectCodebase,
  StudioTitleModelSetting,
} from "../src/DesktopStudio.ts";
import {
  deriveStudioChatTitle,
  lightestStudioTitleModel,
  resolveStudioChatTitleModel,
  resolveStudioTitleModel,
  sameStudioTitleModelSetting,
  sanitizeGeneratedTitle,
  studioTitleModelChoices,
  studioTitlePrompt,
} from "../src/studioTitles.ts";
import { type StudioProvider, topLevelStudioChatPlace } from "../src/studioState.ts";

const ready = (provider: StudioProvider, models: ReadonlyArray<string>, status = "ready") => ({
  provider,
  status,
  models,
});

describe("Phase 1 titles", () => {
  it("drops conversational filler and end punctuation", () => {
    expect(deriveStudioChatTitle("Can you please help me draft the Q3 memo?")).toBe(
      "Draft the Q3 memo",
    );
    expect(deriveStudioChatTitle("Hey, could you summarize revenue")).toBe("Summarize revenue");
    expect(deriveStudioChatTitle("I'd like you to plan the offsite...")).toBe("Plan the offsite");
    expect(deriveStudioChatTitle("please")).toBe("Please");
    expect(deriveStudioChatTitle("")).toBe("New conversation");
    expect(deriveStudioChatTitle("ok")).toBe("ok");
    expect(deriveStudioChatTitle("a".repeat(200))).toHaveLength(72);
  });
});

describe("Phase 2 titles", () => {
  it("cleans a model's reply into a short title", () => {
    expect(sanitizeGeneratedTitle('"Board revenue summary."')).toBe("Board revenue summary");
    expect(sanitizeGeneratedTitle("Title: **Q3 hiring plan**\nextra")).toBe("Q3 hiring plan");
    expect(sanitizeGeneratedTitle("# offsite agenda")).toBe("Offsite agenda");
    expect(sanitizeGeneratedTitle("   \n ")).toBeNull();
    expect(sanitizeGeneratedTitle('""')).toBeNull();
    expect(sanitizeGeneratedTitle("x".repeat(100))?.length).toBe(60);
  });

  it("bounds the prompt it sends", () => {
    const prompt = studioTitlePrompt("m".repeat(5_000), "r".repeat(5_000));
    expect(prompt.length).toBeLessThan(3_000);
    expect(prompt).toContain("First message:");
  });

  it("picks the lightest ready model for auto, honours a chosen one, and skips when off", () => {
    const caps = [
      ready("claude-code", ["claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5"]),
      ready("codex", ["gpt-5-mini"]),
    ];
    // Codex cannot title without saving a thread, so only Claude Code's models count.
    expect(studioTitleModelChoices(caps).map((c) => c.model)).toEqual([
      "claude-opus-4-6",
      "claude-sonnet-4-6",
      "claude-haiku-4-5",
    ]);
    expect(resolveStudioTitleModel("auto", caps)?.model).toBe("claude-haiku-4-5");
    expect(resolveStudioTitleModel("auto", caps)?.label).toBe("Claude Haiku 4.5");
    expect(
      resolveStudioTitleModel({ provider: "claude-code", model: "claude-sonnet-4-6" }, caps)?.model,
    ).toBe("claude-sonnet-4-6");
    expect(resolveStudioTitleModel("off", caps)).toBeNull();
    expect(resolveStudioTitleModel("auto", [ready("claude-code", ["x"], "signed_out")])).toBeNull();
    // A chosen model whose harness is disconnected falls back to auto's pick.
    expect(resolveStudioTitleModel({ provider: "codex", model: "gpt-5-mini" }, caps)?.model).toBe(
      "claude-haiku-4-5",
    );
    expect(lightestStudioTitleModel([])).toBeNull();
  });

  it("titles a chat only with the provider that ran it, whatever the setting names", () => {
    const caps = [
      ready("claude-code", ["claude-sonnet-4-6", "claude-haiku-4-5"]),
      ready("codex", ["gpt-5-mini"]),
      ready("antigravity", ["gemini-3-flash"]),
      ready("opencode", ["anthropic/claude-haiku-4-5"]),
      ready("pi", ["anthropic/claude-haiku-4-5"]),
    ];
    const claudeModel = { provider: "claude-code", model: "claude-sonnet-4-6" } as const;
    for (const provider of ["codex", "antigravity", "opencode", "pi"] as const) {
      expect(resolveStudioChatTitleModel("auto", provider, caps)).toBeNull();
      expect(resolveStudioChatTitleModel(claudeModel, provider, caps)).toBeNull();
    }
    expect(resolveStudioChatTitleModel("auto", "claude-code", caps)?.model).toBe(
      "claude-haiku-4-5",
    );
    expect(resolveStudioChatTitleModel(claudeModel, "claude-code", caps)?.model).toBe(
      "claude-sonnet-4-6",
    );
    expect(resolveStudioChatTitleModel("off", "claude-code", caps)).toBeNull();
  });

  it("compares settings by value", () => {
    expect(sameStudioTitleModelSetting("auto", "auto")).toBe(true);
    expect(sameStudioTitleModelSetting("auto", "off")).toBe(false);
    expect(
      sameStudioTitleModelSetting(
        { provider: "claude-code", model: "a" },
        { provider: "claude-code", model: "a" },
      ),
    ).toBe(true);
  });
});

describe("Studio project and title contracts", () => {
  it("decodes projects, title sources, and title settings, refusing unknown values", () => {
    const decodeProject = Schema.decodeUnknownSync(StudioProject);
    const base = {
      projectId: "p-1",
      name: "Q3 Board Prep",
      tintIndex: 5,
      instructions: "",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      archivedAt: null,
    };
    expect(decodeProject(base).name).toBe("Q3 Board Prep");
    const isProject = Schema.is(StudioProject);
    expect(isProject({ ...base, tintIndex: 6 })).toBe(false);
    expect(isProject({ ...base, name: "  " })).toBe(false);

    const isSetting = Schema.is(StudioTitleModelSetting);
    expect(isSetting("auto")).toBe(true);
    expect(isSetting("off")).toBe(true);
    expect(isSetting({ provider: "claude-code", model: "claude-haiku-4-5" })).toBe(true);
    expect(isSetting("cheapest")).toBe(false);

    const decodeChat = Schema.decodeUnknownSync(StudioChat);
    const chat = {
      chatId: "c-1",
      title: "T",
      titleSource: "generated",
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
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      deletedAt: null,
    };
    expect(decodeChat(chat).titleSource).toBe("generated");
    expect(Schema.is(StudioChat)({ ...chat, titleSource: "model" })).toBe(false);
    expect(Schema.is(StudioChat)({ ...chat, executionMode: "sandbox" })).toBe(false);
  });

  it("decodes attached codebases, refusing unknown modes and blank setup commands", () => {
    const codebase = {
      codebaseId: "cb-1",
      projectId: "p-1",
      name: "zeke-desktop",
      rootPath: "/work/zeke-desktop",
      isGitRepo: true,
      defaultBranch: "main",
      gitCommonDir: "/work/zeke-desktop/.git",
      defaultMode: "worktree",
      setupCommand: "pnpm install --frozen-lockfile",
      setupApprovedAt: "2026-01-01T00:00:00.000Z",
      trustedAt: "2026-01-01T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const isCodebase = Schema.is(StudioProjectCodebase);
    expect(isCodebase(codebase)).toBe(true);
    expect(isCodebase({ ...codebase, defaultMode: "project_only" })).toBe(false);
    expect(isCodebase({ ...codebase, setupCommand: "   " })).toBe(false);
    expect(isCodebase({ ...codebase, setupCommand: null, setupApprovedAt: null })).toBe(true);
    expect(Schema.is(StudioExecutionMode)("worktree")).toBe(true);
    expect(Schema.is(StudioExecutionMode)("sandbox")).toBe(false);
  });
});
