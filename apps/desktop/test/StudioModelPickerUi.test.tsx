// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  RunnerModelInfo,
  RunnerProviderCapability,
  StudioChat,
  StudioProvider,
  StudioReasoningEffort,
  StudioScope,
} from "@zeke/shared";
import { topLevelStudioChatPlace } from "@zeke/shared/studioState";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioComposer } from "../src/renderer/components/studio/studio-composer.tsx";
import { StudioModelPicker } from "../src/renderer/components/studio/studio-model-picker.tsx";
import {
  buildRunTarget,
  readLastModels,
  readStickyModelOptions,
  studioModelKey,
} from "../src/renderer/lib/studioModels.ts";
import { createStudioStore, studioStore } from "../src/renderer/lib/studioStore.ts";
import type { StudioZekeApi } from "../src/studioIpc.ts";
import { emptyStudioSnapshot, fakeStudioApi } from "./fakeStudio.ts";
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
const scopeB: StudioScope = { accountId: adaAccount.id, workspaceId: "w-other" };
const now = "2026-01-01T00:00:00.000Z";

const makeCap = (
  provider: StudioProvider,
  modelInfos: ReadonlyArray<RunnerModelInfo>,
  overrides: Partial<RunnerProviderCapability> = {},
): RunnerProviderCapability => ({
  provider,
  status: "ready",
  binaryPath: `/usr/local/bin/${provider}`,
  version: "1.0.0",
  minimumVersion: null,
  configDir: null,
  models: modelInfos.map((m) => m.id),
  modelInfos,
  authCommand: null,
  installCommand: null,
  detail: null,
  ...overrides,
});

const richCapabilities: ReadonlyArray<RunnerProviderCapability> = [
  makeCap("codex", [
    {
      id: "gpt-5.4",
      label: "GPT-5.4",
      description: "Flagship reasoning model",
      isDefault: true,
      supportsEffort: true,
      supportedEfforts: ["low", "medium", "high", "max"],
      options: [
        {
          id: "reasoning_effort",
          label: "Reasoning",
          values: [
            { id: "minimal", label: "Minimal" },
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra High" },
          ],
          default: "medium",
        },
        {
          id: "service_tier",
          label: "Speed",
          values: [
            { id: "standard", label: "Standard" },
            { id: "fast", label: "Fast" },
          ],
          default: "standard",
        },
      ],
    },
    {
      id: "gpt-4.1-mini",
      label: "GPT-4.1 Mini",
      description: "Older compact model",
      isDefault: false,
      overflow: true,
      supportsEffort: false,
      supportedEfforts: [],
    },
  ]),
  makeCap("antigravity", [
    {
      id: "gemini-3.1-pro",
      label: "Gemini 3.1 Pro",
      description: "Deep thinking model",
      isDefault: true,
      supportsEffort: true,
      supportedEfforts: ["low", "medium", "high"],
      options: [
        {
          id: "thought_level",
          label: "Thinking Level",
          values: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
          ],
          default: "medium",
        },
      ],
    },
    {
      id: "gemini-3-flash",
      label: "Gemini 3 Flash",
      description: null,
      isDefault: false,
      supportsEffort: false,
      supportedEfforts: [],
    },
  ]),
  makeCap("claude-code", [
    {
      id: "claude-opus-4-6",
      label: "Claude Opus 4.6",
      description: null,
      isDefault: true,
      supportsEffort: true,
      supportedEfforts: ["low", "medium", "high", "max"],
      options: [
        {
          id: "effort",
          label: "Effort",
          values: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
            { id: "max", label: "Max" },
          ],
          default: "medium",
        },
        {
          id: "fast_mode",
          label: "Speed",
          values: [
            { id: "standard", label: "Standard" },
            { id: "fast", label: "Fast" },
          ],
          default: "standard",
        },
      ],
    },
    {
      id: "claude-haiku-4-5",
      label: "Claude Haiku 4.5",
      description: null,
      isDefault: false,
      supportsEffort: false,
      supportedEfforts: [],
    },
  ]),
  makeCap("pi", [
    {
      id: "anthropic/claude-sonnet-4-6",
      label: "Pi Sonnet 4.6",
      description: null,
      isDefault: true,
      supportsEffort: true,
      supportedEfforts: ["low", "medium", "high", "max"],
      options: [
        {
          id: "thinking_level",
          label: "Thinking Level",
          values: [
            { id: "off", label: "Off" },
            { id: "minimal", label: "Minimal" },
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra High" },
          ],
          default: "medium",
        },
        {
          id: "verbosity",
          label: "Verbosity",
          values: [
            { id: "concise", label: "Concise" },
            { id: "detailed", label: "Detailed" },
          ],
          default: "concise",
        },
      ],
    },
  ]),
  makeCap("opencode", [
    {
      id: "openai/gpt-5.4",
      label: "OpenCode GPT-5.4",
      description: null,
      isDefault: true,
      supportsEffort: true,
      supportedEfforts: ["low", "medium", "high"],
      options: [
        {
          id: "variant",
          label: "Variant",
          values: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
          ],
          default: "medium",
        },
      ],
    },
  ]),
];

const mountComposerWithRichCaps = async (
  chats: ReadonlyArray<StudioChat> = [],
  handlers: Partial<StudioZekeApi> = {},
) => {
  const zeke = stubZeke({
    studioSnapshot: {
      ...emptyStudioSnapshot(scopeA),
      scopeRevision: 1,
      capabilities: richCapabilities,
      chats: chats.map((chat) => ({
        chat,
        activeRunStatus: null,
        pendingApprovalCount: 0,
        hasInterruptedRun: false,
      })),
    },
    studioHandlers: handlers,
  });

  render(<StudioComposer />);
  act(() => {
    studioStore.getState().actions.setScope(scopeA);
    studioStore.getState().actions.setVisible(true);
  });
  await waitFor(() => expect(studioStore.getState().snapshotLoaded).toBe(true));
  return zeke;
};

const loadingChatOn = (model: string): StudioChat => ({
  chatId: "chat-loading",
  title: "Loading thread",
  titleSource: "auto",
  ...topLevelStudioChatPlace,
  projectId: null,
  codebaseId: null,
  executionMode: "project_only",
  worktreePath: null,
  worktreeBranch: null,
  status: "active",
  workDir: "/tmp/studio/chat-loading/work",
  draftText: "",
  lastTarget: {
    providerInstanceId: "codex:default",
    provider: "codex",
    model,
    options: { permissionMode: "supervised" },
  },
  createdAt: now,
  updatedAt: now,
  deletedAt: null,
});

describe("StudioModelPicker 3-column UI & native options", () => {
  it("renders native 3-column options (all thinking levels, secondary options), says so when a model has none, and shows Standard | Fast ONLY for eligible models", async () => {
    const user = userEvent.setup();
    await mountComposerWithRichCaps();

    // Start on Codex GPT-5.4 (5 reasoning levels + eligible for Fast mode).
    act(() => {
      studioStore.getState().actions.setModelSelection("codex", "gpt-5.4");
    });

    const trigger = screen.getByRole("button", { name: /GPT-5\.4/ });
    expect(trigger.textContent).toContain("GPT-5.4");
    expect(trigger.textContent).toContain("GPT-5.4 Medium");
    expect(trigger.getAttribute("data-fast-mode")).toBe("false");

    await user.click(trigger);
    const picker = await screen.findByRole("dialog");

    // Never duplicates permissions inside the model picker.
    expect(within(picker).queryByText("Supervised")).toBeNull();
    expect(within(picker).queryByText("Full access")).toBeNull();
    expect(picker.querySelector("[data-permission-mode]")).toBeNull();

    // Right column shows native label "Reasoning" + all 5 advertised levels + Default badge.
    const optionsColumn = picker.querySelector<HTMLElement>("[data-studio-model-options]");
    expect(optionsColumn).not.toBeNull();
    expect(optionsColumn!.textContent).toContain("Reasoning");
    expect(optionsColumn!.textContent).toContain("GPT-5.4");
    const reasoningGroup = within(optionsColumn!).getByRole("radiogroup", { name: "Reasoning" });
    const radios = within(reasoningGroup).getAllByRole("radio");
    expect(radios).toHaveLength(5);
    expect(radios.map((r) => r.getAttribute("data-option-value"))).toEqual([
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    expect(within(reasoningGroup).getByText("Default")).toBeTruthy();

    // Standard | Fast sits under the levels for GPT-5.4.
    const fastMode = picker.querySelector<HTMLElement>("[data-studio-fast-mode]");
    expect(fastMode).not.toBeNull();
    expect(within(fastMode!).getByRole("radio", { name: "Standard" })).toBeTruthy();
    const fastButton = within(fastMode!).getByRole("radio", { name: "Fast" });
    expect(fastButton).toBeTruthy();

    // Click Extra High and Fast — picker stays open and trigger updates to show Extra High + Fast.
    await user.click(within(reasoningGroup).getByRole("radio", { name: /Extra High/ }));
    await user.click(fastButton);
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(trigger.textContent).toContain("GPT-5.4 Extra High Fast");
    expect(trigger.getAttribute("data-fast-mode")).toBe("true");

    // Overflow disclosure reads "Show 1 more".
    const showMore = within(picker).getByRole("button", { name: "Show 1 more" });
    await user.click(showMore);
    expect(within(picker).getByRole("button", { name: /^GPT-4\.1 Mini/ })).toBeTruthy();

    // Switch to Pi tab and click Pi Sonnet 4.6 -> picker STAYS OPEN, shows all 6 Thinking Levels + Verbosity secondary option, and NO Fast mode!
    await user.click(within(picker).getByRole("tab", { name: /^Pi\b/ }));
    await user.click(within(picker).getByRole("button", { name: /^Pi Sonnet 4\.6/ }));

    expect(screen.getByRole("dialog")).toBeTruthy();
    const piOptions = picker.querySelector<HTMLElement>("[data-studio-model-options]");
    expect(piOptions).not.toBeNull();
    const piThinking = within(piOptions!).getByRole("radiogroup", { name: "Thinking Level" });
    expect(within(piThinking).getAllByRole("radio")).toHaveLength(6);
    const piVerbosity = within(piOptions!).getByRole("radiogroup", { name: "Verbosity" });
    expect(within(piVerbosity).getAllByRole("radio")).toHaveLength(2);
    await user.click(within(piVerbosity).getByRole("radio", { name: /Detailed/ }));
    expect(studioStore.getState().selectedModelOptions).toMatchObject({
      thinking_level: "medium",
      verbosity: "detailed",
    });
    expect(picker.querySelector("[data-studio-fast-mode]")).toBeNull();

    // Switch to Antigravity -> Gemini 3.1 Pro (Thinking Level, NO Fast mode).
    await user.click(within(picker).getByRole("tab", { name: /^Antigravity\b/ }));
    await user.click(within(picker).getByRole("button", { name: /^Gemini 3\.1 Pro/ }));
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(picker.querySelector("[data-studio-model-options]")).not.toBeNull();
    expect(picker.querySelector("[data-studio-fast-mode]")).toBeNull();
    expect(trigger.getAttribute("data-fast-mode")).toBe("false");

    // Click Gemini 3 Flash (declares no options at all) -> the column stays, and says there are none.
    await user.click(within(picker).getByRole("button", { name: /^Gemini 3 Flash/ }));
    expect(screen.getByRole("dialog")).toBeTruthy();
    const emptyOptions = picker.querySelector<HTMLElement>("[data-studio-model-options]");
    expect(emptyOptions?.textContent).toContain("Gemini 3 Flash");
    expect(emptyOptions?.textContent).toContain("No options for this model");
    expect(picker.querySelector("[data-studio-fast-mode]")).toBeNull();
    expect(trigger.textContent).not.toContain("·");
  });

  it("keeps picker open on model click and closes on Esc, Enter, or click-outside", async () => {
    const user = userEvent.setup();
    await mountComposerWithRichCaps();

    const trigger = screen.getByRole("button", { name: /Claude Opus 4\.6/ });
    await user.click(trigger);
    const picker = await screen.findByRole("dialog");

    // Clicking a model keeps picker open.
    await user.click(within(picker).getByRole("button", { name: /^Claude Haiku 4\.5/ }));
    expect(screen.getByRole("dialog")).toBeTruthy();

    // Pressing Enter confirms and closes the picker.
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Reopen, search across providers, press Enter in search -> selects match and closes.
    await user.click(screen.getByRole("button", { name: /Claude Haiku 4\.5/ }));
    const picker2 = await screen.findByRole("dialog");
    const search = within(picker2).getByRole("searchbox", { name: "Search models…" });
    await user.type(search, "Gemini 3.1");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(studioStore.getState().selectedProvider).toBe("antigravity");
    expect(studioStore.getState().selectedModel).toBe("gemini-3.1-pro");

    // Reopen, search with zero matches, press Enter -> closes picker without changing model.
    await user.click(screen.getByRole("button", { name: /Gemini 3\.1 Pro/ }));
    const pickerNoMatch = await screen.findByRole("dialog");
    const searchNoMatch = within(pickerNoMatch).getByRole("searchbox", { name: "Search models…" });
    await user.type(searchNoMatch, "nonexistent-model-xyz");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(studioStore.getState().selectedProvider).toBe("antigravity");
    expect(studioStore.getState().selectedModel).toBe("gemini-3.1-pro");

    // Reopen and close with Escape.
    await user.click(screen.getByRole("button", { name: /Gemini 3\.1 Pro/ }));
    await screen.findByRole("dialog");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Reopen and close with click-outside.
    await user.click(screen.getByRole("button", { name: /Gemini 3\.1 Pro/ }));
    await screen.findByRole("dialog");
    await user.click(screen.getByRole("textbox", { name: "Message Studio" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("shows the browsed provider's last-used model without selecting it, and picking an option selects it", async () => {
    const user = userEvent.setup();
    await mountComposerWithRichCaps();
    act(() => {
      const { actions } = studioStore.getState();
      actions.setModelSelection("antigravity", "gemini-3-flash");
      actions.setModelSelection("antigravity", "gemini-3.1-pro");
      actions.setModelOption("thought_level", "high");
      actions.setModelSelection("claude-code", "claude-opus-4-6");
    });
    expect(readLastModels(scopeA)).toEqual({
      antigravity: "gemini-3.1-pro",
      "claude-code": "claude-opus-4-6",
    });
    expect(readLastModels(scopeB)).toEqual({});

    await user.click(screen.getByRole("button", { name: /Claude Opus 4\.6/ }));
    const picker = await screen.findByRole("dialog");
    const column = picker.querySelector<HTMLElement>("[data-studio-model-options]")!;
    expect(within(picker).getByRole("group", { name: "Claude Opus 4.6" })).toBe(column);
    expect(column.textContent).toContain("Claude Opus 4.6");

    // Browsing changes the column, never the selection.
    await user.click(within(picker).getByRole("tab", { name: /^Antigravity\b/ }));
    expect(column.textContent).toContain("Gemini 3.1 Pro");
    expect(within(column).getByRole("radio", { name: "High" }).getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(studioStore.getState().selectedModel).toBe("claude-opus-4-6");

    // A provider never used shows its first model.
    await user.click(within(picker).getByRole("tab", { name: /^ChatGPT|^Codex/ }));
    expect(column.textContent).toContain("GPT-5.4");
    expect(studioStore.getState().selectedModel).toBe("claude-opus-4-6");

    // Even the level already shown as chosen selects the model.
    await user.click(within(column).getByRole("radio", { name: /^Medium/ }));
    expect(studioStore.getState()).toMatchObject({
      selectedProvider: "codex",
      selectedModel: "gpt-5.4",
      selectedModelOptions: { reasoning_effort: "medium", service_tier: "standard" },
    });

    // A search shows what Enter would pick, then whichever result was clicked.
    const search = within(picker).getByRole("searchbox", { name: "Search models…" });
    await user.type(search, "claude");
    expect(column.textContent).toContain("Claude Opus 4.6");
    await user.click(within(picker).getByRole("button", { name: /^Claude Haiku 4\.5/ }));
    expect(column.textContent).toContain("Claude Haiku 4.5");
    await user.click(search);
    await user.keyboard("{Enter}");
    expect(studioStore.getState().selectedModel).toBe("claude-haiku-4-5");
  });

  it("remembers models that were picked or sent to, not ones from a chat only opened, and keeps a reopened chat's options when its model is picked again", async () => {
    const user = userEvent.setup();
    const chat: StudioChat = {
      chatId: "chat-old",
      title: "Old thread",
      titleSource: "auto",
      ...topLevelStudioChatPlace,
      projectId: null,
      codebaseId: null,
      executionMode: "project_only",
      worktreePath: null,
      worktreeBranch: null,
      status: "active",
      workDir: "/tmp/studio/chat-old/work",
      draftText: "",
      lastTarget: {
        providerInstanceId: "codex:default",
        provider: "codex",
        model: "gpt-5.4",
        options: {
          permissionMode: "supervised",
          extra: { reasoning_effort: "xhigh", service_tier: "standard" },
        },
      },
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };
    await mountComposerWithRichCaps([chat], {
      getStudioChatPage: async () => ({
        ok: true,
        data: {
          scope: scopeA,
          chatId: chat.chatId,
          chatRevision: 1,
          chat,
          messages: [],
          runs: [],
          approvals: [],
          activities: {},
          handoffReceipts: {},
        },
      }),
    });
    const { actions } = studioStore.getState();
    act(() => actions.setModelSelection("codex", "gpt-4.1-mini"));
    await act(async () => {
      await actions.selectChat(chat.chatId);
    });
    act(() => actions.setModelSelection("codex", "gpt-5.4"));
    expect(studioStore.getState().selectedModelOptions).toMatchObject({
      reasoning_effort: "xhigh",
    });

    act(() => actions.setModelSelection("codex", "gpt-4.1-mini"));
    await act(async () => {
      await actions.selectChat(chat.chatId);
    });
    act(() => actions.setModelSelection("claude-code", "claude-haiku-4-5"));
    expect(readLastModels(scopeA).codex).toBe("gpt-4.1-mini");

    await act(async () => {
      await actions.selectChat(chat.chatId);
    });
    await user.type(screen.getByRole("textbox", { name: "Message Studio" }), "Go{Enter}");
    await waitFor(() => expect(readLastModels(scopeA).codex).toBe("gpt-5.4"));
  });

  it("restores sticky per-(provider, model) options across switches, sends options.extra, restores chat lastTarget cleanly, and clamps permissions", async () => {
    const user = userEvent.setup();
    const existingChat: StudioChat = {
      chatId: "chat-existing",
      title: "Saved Thread",
      titleSource: "auto",
      ...topLevelStudioChatPlace,
      projectId: null,
      codebaseId: null,
      executionMode: "project_only",
      worktreePath: null,
      worktreeBranch: null,
      status: "active",
      workDir: "/tmp/studio/chat-existing/work",
      draftText: "",
      lastTarget: {
        providerInstanceId: "codex:default",
        provider: "codex",
        model: "gpt-5.4",
        options: {
          permissionMode: "supervised",
          reasoningEffort: "low",
          extra: { reasoning_effort: "low", service_tier: "standard" },
        },
      },
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };

    const zeke = await mountComposerWithRichCaps([existingChat], {
      getStudioChatPage: async () => ({
        ok: true,
        data: {
          scope: scopeA,
          chatId: existingChat.chatId,
          chatRevision: 1,
          chat: existingChat,
          messages: [],
          runs: [],
          approvals: [],
          activities: {},
          handoffReceipts: {},
        },
      }),
    });

    // Configure GPT-5.4 with High + Fast and Codex Auto permission mode.
    act(() => {
      studioStore.getState().actions.setModelSelection("codex", "gpt-5.4");
      studioStore.getState().actions.setModelOption("reasoning_effort", "high");
      studioStore.getState().actions.setModelOption("service_tier", "fast");
      studioStore.getState().actions.setPermissionMode("auto");
    });

    expect(screen.getByRole("button", { name: "Permissions: Auto" })).toBeTruthy();

    // Switch to Gemini 3.1 Pro -> gets default medium, NO fast mode, and clamps Auto -> Allow edits.
    act(() => {
      studioStore.getState().actions.setModelSelection("antigravity", "gemini-3.1-pro");
    });
    expect(studioStore.getState().selectedModelOptions).toEqual({ thought_level: "medium" });
    expect(studioStore.getState().selectedPermissionMode).toBe("allow_edits");
    expect(screen.getByRole("button", { name: "Permissions: Allow edits" })).toBeTruthy();

    // Set Gemini to High.
    act(() => {
      studioStore.getState().actions.setModelOption("thought_level", "high");
    });

    // Switch back to GPT-5.4 -> restores High + Fast intact!
    act(() => {
      studioStore.getState().actions.setModelSelection("codex", "gpt-5.4");
    });
    expect(studioStore.getState().selectedModelOptions).toEqual({
      reasoning_effort: "high",
      service_tier: "fast",
    });
    expect(studioStore.getState().selectedReasoningEffort).toBe("high");
    expect(screen.getByRole("button", { name: /GPT-5\.4/ }).getAttribute("data-fast-mode")).toBe(
      "true",
    );

    // Sticky options are isolated to scopeA only.
    expect(readStickyModelOptions(scopeA)[studioModelKey("codex", "gpt-5.4")]).toEqual({
      reasoning_effort: "high",
      service_tier: "fast",
    });
    expect(readStickyModelOptions(scopeB)).toEqual({});

    // Sending passes resolved options.extra into createStudioChat + startStudioRun.
    const box = screen.getByRole("textbox", { name: "Message Studio" });
    await user.type(box, "Ship it");
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(zeke.studioCalls.some((c) => c.name === "startStudioRun")).toBe(true),
    );
    const startCall = zeke.studioCalls.find((c) => c.name === "startStudioRun");
    expect(startCall?.args[0]).toMatchObject({
      target: {
        provider: "codex",
        model: "gpt-5.4",
        options: {
          reasoningEffort: "high",
          extra: {
            reasoning_effort: "high",
            service_tier: "fast",
          },
        },
      },
    });

    // Selecting an existing chat restores its lastTarget options cleanly (Low + Standard, NOT Fast!).
    await act(async () => {
      await studioStore.getState().actions.selectChat(existingChat.chatId);
    });
    expect(studioStore.getState().selectedModelOptions).toEqual({
      reasoning_effort: "low",
      service_tier: "standard",
    });
    expect(studioStore.getState().selectedReasoningEffort).toBe("low");
  });

  it("defaults to Favorites tab when favorites exist, shows shortcut hints, and switches directly via mod+1..mod+5 restoring sticky options", async () => {
    const user = userEvent.setup();
    await mountComposerWithRichCaps();

    // Pre-configure sticky options for two favorite models.
    act(() => {
      studioStore.getState().actions.setModelSelection("codex", "gpt-5.4");
      studioStore.getState().actions.setModelOption("reasoning_effort", "xhigh");
      studioStore.getState().actions.setModelOption("service_tier", "fast");
      studioStore.getState().actions.toggleFavorite("codex", "gpt-5.4");

      studioStore.getState().actions.setModelSelection("antigravity", "gemini-3.1-pro");
      studioStore.getState().actions.setModelOption("thought_level", "low");
      studioStore.getState().actions.toggleFavorite("antigravity", "gemini-3.1-pro");

      studioStore.getState().actions.setModelSelection("claude-code", "claude-opus-4-6");
    });

    // Opening picker defaults to Favorites tab since favorites exist.
    await user.click(screen.getByRole("button", { name: /Claude Opus 4\.6/ }));
    const picker = await screen.findByRole("dialog");
    const favTab = within(picker).getByRole("tab", { name: "Favorites" });
    expect(favTab.getAttribute("aria-selected")).toBe("true");

    // Top favorites display shortcut hints (⌘1 / Ctrl+1, ⌘2 / Ctrl+2).
    const gptFavButton = within(picker).getByRole("button", { name: /^GPT-5\.4/ });
    const geminiFavButton = within(picker).getByRole("button", { name: /^Gemini 3\.1 Pro/ });
    expect(gptFavButton.getAttribute("aria-keyshortcuts")).toMatch(/1$/);
    expect(geminiFavButton.getAttribute("aria-keyshortcuts")).toMatch(/2$/);

    // Close picker before using shortcuts directly.
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Trigger mod+1 (Control+1 in jsdom) -> switches directly to GPT-5.4 and restores sticky options.
    await user.keyboard("{Control>}1{/Control}");
    expect(studioStore.getState().selectedProvider).toBe("codex");
    expect(studioStore.getState().selectedModel).toBe("gpt-5.4");
    expect(studioStore.getState().selectedModelOptions).toEqual({
      reasoning_effort: "xhigh",
      service_tier: "fast",
    });
    // Picker stayed closed.
    expect(screen.queryByRole("dialog")).toBeNull();

    // Trigger mod+2 -> switches to Gemini 3.1 Pro and restores its sticky "low" thinking level.
    await user.keyboard("{Control>}2{/Control}");
    expect(studioStore.getState().selectedProvider).toBe("antigravity");
    expect(studioStore.getState().selectedModel).toBe("gemini-3.1-pro");
    expect(studioStore.getState().selectedModelOptions).toEqual({
      thought_level: "low",
    });

    // Toggle picker with mod+shift+m, then close it again.
    await user.keyboard("{Control>}{Shift>}m{/Shift}{/Control}");
    await screen.findByRole("dialog");
    await user.keyboard("{Control>}{Shift>}m{/Shift}{/Control}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // When a modal dialog is open, mod+1 does NOT fire.
    const modal = document.createElement("div");
    modal.setAttribute("role", "alertdialog");
    modal.setAttribute("aria-modal", "true");
    document.body.append(modal);
    try {
      await user.keyboard("{Control>}1{/Control}");
      expect(studioStore.getState().selectedProvider).toBe("antigravity");
    } finally {
      modal.remove();
    }

    // When Studio is hidden (`visible = false`), mod+1 does NOT fire.
    act(() => {
      studioStore.getState().actions.setVisible(false);
    });
    await user.keyboard("{Control>}1{/Control}");
    expect(studioStore.getState().selectedProvider).toBe("antigravity");
  });

  it("rehydrates sticky native options across store reload and late capability discovery, and forwards options.extra in handoff previews", async () => {
    const fake1 = fakeStudioApi({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        capabilities: richCapabilities,
      },
    });
    const store1 = createStudioStore(() => fake1.api);
    store1.getState().actions.setScope(scopeA);
    await waitFor(() => expect(store1.getState().snapshotLoaded).toBe(true));

    // Save sticky native options on Claude Opus 4.6 (default ready provider's default model).
    store1.getState().actions.setModelSelection("claude-code", "claude-opus-4-6");
    store1.getState().actions.setModelOption("effort", "max");
    store1.getState().actions.setModelOption("fast_mode", "fast");

    // Simulate reload: fresh store receives late capabilities before any manual model pick.
    const chatOnCodex: StudioChat = {
      chatId: "chat-codex",
      title: "Codex thread",
      titleSource: "auto",
      ...topLevelStudioChatPlace,
      projectId: null,
      codebaseId: null,
      executionMode: "project_only",
      worktreePath: null,
      worktreeBranch: null,
      status: "active",
      workDir: "/tmp/studio/chat-codex/work",
      draftText: "",
      lastTarget: {
        providerInstanceId: "codex:default",
        provider: "codex",
        model: "gpt-5.4",
        options: {
          permissionMode: "supervised",
          reasoningEffort: "medium",
          extra: { reasoning_effort: "medium", service_tier: "standard" },
        },
      },
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };

    const previewTargets: Array<unknown> = [];
    const fake2 = fakeStudioApi({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        capabilities: [],
        chats: [
          {
            chat: chatOnCodex,
            activeRunStatus: null,
            pendingApprovalCount: 0,
            hasInterruptedRun: false,
          },
        ],
      },
      studioHandlers: {
        getStudioCapabilities: async () => richCapabilities,
        getStudioChatPage: async () => ({
          ok: true as const,
          data: {
            scope: scopeA,
            chatId: chatOnCodex.chatId,
            chatRevision: 1,
            chat: chatOnCodex,
            messages: [
              {
                messageId: "m-1",
                chatId: chatOnCodex.chatId,
                runId: "r-1",
                role: "assistant" as const,
                content: "Codex reply",
                attachments: [],
                finalized: true,
                createdAt: now,
                updatedAt: now,
              },
            ],
            runs: [
              {
                runId: "r-1",
                chatId: chatOnCodex.chatId,
                userMessageId: "m-0",
                assistantMessageId: "m-1",
                clientRequestId: "req-1",
                requestHash: "h-1",
                target: chatOnCodex.lastTarget!,
                origin: "studio" as const,
                parentRunId: null,
                recoveryOfRunId: null,
                providerSessionId: null,
                status: "completed" as const,
                plan: null,
                errorCode: null,
                errorMessage: null,
                createdAt: now,
                startedAt: now,
                finishedAt: now,
                suspendedAt: null,
              },
            ],
            approvals: [],
            activities: {},
            handoffReceipts: {},
          },
        }),
        previewStudioHandoff: async (input) => {
          previewTargets.push(input.target);
          return {
            ok: true as const,
            data: {
              required: false,
              fromProvider: "codex" as const,
              fromModel: "gpt-5.4",
              toProvider: input.target.provider,
              toModel: input.target.model,
              includedMessageCount: 1,
              totalMessageCount: 1,
              includedCharCount: 11,
              includedActivityRunCount: 0,
              omittedDetails: [],
              summaryExcerpt: "",
              previousPermissionMode: "supervised" as const,
              requestedPermissionMode: input.target.options.permissionMode,
              effectivePermissionMode: input.target.options.permissionMode,
              permissionNarrowed: false,
              omittedMessageCount: 0,
              truncatedMessageCount: 0,
              charBudget: 8_000,
            },
          };
        },
      },
    });

    const store2 = createStudioStore(() => fake2.api);
    store2.getState().actions.setScope(scopeA);
    await waitFor(() => expect(store2.getState().capabilities.length).toBeGreaterThan(0));

    // Late capabilities preserved Claude Opus 4.6's sticky Max + Fast instead of clobbering with default!
    expect(store2.getState().selectedProvider).toBe("claude-code");
    expect(store2.getState().selectedModel).toBe("claude-opus-4-6");
    expect(store2.getState().selectedModelOptions).toEqual({
      effort: "max",
      fast_mode: "fast",
    });

    // Cross-provider handoff preview carries resolved options.extra.
    await store2.getState().actions.selectChat(chatOnCodex.chatId);
    store2.getState().actions.setModelSelection("claude-code", "claude-opus-4-6");
    await store2.getState().actions.requestHandoffOrSend("Continue with Claude");
    expect(previewTargets).toHaveLength(1);
    expect(previewTargets[0]).toMatchObject({
      provider: "claude-code",
      model: "claude-opus-4-6",
      options: {
        reasoningEffort: "max",
        extra: { effort: "max", fast_mode: "fast" },
      },
    });
  });

  it("supports roving tabIndex + arrow-key navigation in option groups, closes when disabled, blocks shortcuts while inert, and strips ineligible options in setRunTarget", async () => {
    const user = userEvent.setup();
    const onSelectOption = vi.fn<(optionId: string, valueId: string) => void>();

    const { rerender } = render(
      <StudioModelPicker
        target={buildRunTarget(
          {
            provider: "codex",
            model: "gpt-5.4",
            reasoningEffort: "medium",
            extra: { reasoning_effort: "medium", service_tier: "standard" },
          },
          "supervised",
          richCapabilities,
        )}
        capabilities={richCapabilities}
        favorites={[studioModelKey("codex", "gpt-5.4")]}
        disabled={false}
        onSelectModel={() => undefined}
        onSelectOption={onSelectOption}
        onToggleFavorite={() => undefined}
      />,
    );

    await user.click(screen.getByRole("button", { name: /GPT-5\.4/ }));
    const picker = await screen.findByRole("dialog");

    // Roving tabIndex: only checked radio ("medium") has tabIndex=0; ArrowDown moves focus & selects "high".
    const reasoningGroup = within(picker).getByRole("radiogroup", { name: "Reasoning" });
    const radios = within(reasoningGroup).getAllByRole("radio");
    expect(radios.map((radio) => radio.tabIndex)).toEqual([-1, -1, 0, -1, -1]);
    radios[2]!.focus();
    await user.keyboard("{ArrowDown}");
    expect(onSelectOption).toHaveBeenCalledWith("reasoning_effort", "high");
    expect(document.activeElement).toBe(radios[3]);

    // Fast mode also supports roving tabIndex + ArrowRight.
    const speedGroup = within(picker).getByRole("radiogroup", { name: "Speed" });
    const speedRadios = within(speedGroup).getAllByRole("radio");
    expect(speedRadios.map((radio) => radio.tabIndex)).toEqual([0, -1]);
    speedRadios[0]!.focus();
    await user.keyboard("{ArrowRight}");
    expect(onSelectOption).toHaveBeenCalledWith("service_tier", "fast");
    expect(document.activeElement).toBe(speedRadios[1]);

    // Flipping `disabled` to true closes the open picker and keeps it closed when re-enabled.
    rerender(
      <StudioModelPicker
        target={buildRunTarget(
          {
            provider: "codex",
            model: "gpt-5.4",
            reasoningEffort: "medium",
            extra: { reasoning_effort: "medium", service_tier: "standard" },
          },
          "supervised",
          richCapabilities,
        )}
        capabilities={richCapabilities}
        favorites={[studioModelKey("codex", "gpt-5.4")]}
        disabled={true}
        onSelectModel={() => undefined}
        onSelectOption={onSelectOption}
        onToggleFavorite={() => undefined}
      />,
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    rerender(
      <div inert>
        <StudioModelPicker
          target={buildRunTarget(
            { provider: "codex", model: "gpt-5.4", reasoningEffort: "medium" },
            "supervised",
            richCapabilities,
          )}
          capabilities={richCapabilities}
          favorites={[studioModelKey("codex", "gpt-5.4")]}
          disabled={false}
          onSelectModel={() => undefined}
          onSelectOption={onSelectOption}
          onToggleFavorite={() => undefined}
        />
      </div>,
    );
    // While inside an inert container (folded behind expanded preview), mod+shift+m must not open picker.
    await user.keyboard("{Control>}{Shift>}m{/Shift}{/Control}");
    expect(screen.queryByRole("dialog")).toBeNull();

    // setRunTarget strips ineligible extra options on known zero-option models (never leaks to store or localStorage).
    const fake = fakeStudioApi({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        capabilities: richCapabilities,
      },
    });
    const store = createStudioStore(() => fake.api);
    store.getState().actions.setScope(scopeA);
    await waitFor(() => expect(store.getState().snapshotLoaded).toBe(true));
    store.getState().actions.setRunTarget({
      providerInstanceId: "claude-code:default",
      provider: "claude-code",
      model: "claude-haiku-4-5",
      options: {
        permissionMode: "supervised",
        extra: { service_tier: "fast", reasoning_effort: "high" },
      },
    });
    expect(store.getState().selectedModelOptions).toEqual({});
    expect(
      readStickyModelOptions(scopeA)[studioModelKey("claude-code", "claude-haiku-4-5")],
    ).toBeUndefined();
  });

  it("preserves reopened chat Fast mode through partial/late capability discovery and prevents global sticky Fast mode from spilling into legacy chats", async () => {
    const fastChat: StudioChat = {
      chatId: "chat-fast",
      title: "Fast Codex Thread",
      titleSource: "auto",
      ...topLevelStudioChatPlace,
      projectId: null,
      codebaseId: null,
      executionMode: "project_only",
      worktreePath: null,
      worktreeBranch: null,
      status: "active",
      workDir: "/tmp/studio/chat-fast/work",
      draftText: "",
      lastTarget: {
        providerInstanceId: "codex:default",
        provider: "codex",
        model: "gpt-5.4",
        options: {
          permissionMode: "supervised",
          reasoningEffort: "high",
          extra: { reasoning_effort: "high", service_tier: "fast" },
        },
      },
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };
    const legacyChat: StudioChat = {
      chatId: "chat-legacy",
      title: "Legacy Codex Thread",
      titleSource: "auto",
      ...topLevelStudioChatPlace,
      projectId: null,
      codebaseId: null,
      executionMode: "project_only",
      worktreePath: null,
      worktreeBranch: null,
      status: "active",
      workDir: "/tmp/studio/chat-legacy/work",
      draftText: "",
      lastTarget: {
        providerInstanceId: "codex:default",
        provider: "codex",
        model: "gpt-5.4",
        options: {
          permissionMode: "supervised",
          reasoningEffort: "low",
        },
      },
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };

    const claudeOnlyCap = richCapabilities.filter((c) => c.provider === "claude-code");
    const codexLiveCap = richCapabilities.filter(
      (c) => c.provider === "claude-code" || c.provider === "codex",
    );

    // 1. Reopening a Fast chat when capabilities are non-empty (Claude ready, Codex not probed yet)
    // preserves `service_tier: "fast"` and keeps it once live Codex descriptors arrive.
    const fake1 = fakeStudioApi({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        capabilities: claudeOnlyCap,
        chats: [
          {
            chat: fastChat,
            activeRunStatus: null,
            pendingApprovalCount: 0,
            hasInterruptedRun: false,
          },
        ],
      },
      studioHandlers: {
        getStudioChatPage: async () => ({
          ok: true as const,
          data: {
            scope: scopeA,
            chatId: fastChat.chatId,
            chatRevision: 1,
            chat: fastChat,
            messages: [],
            runs: [],
            approvals: [],
            activities: {},
            handoffReceipts: {},
          },
        }),
      },
    });
    const store1 = createStudioStore(() => fake1.api);
    store1.getState().actions.setScope(scopeA);
    await waitFor(() => expect(store1.getState().snapshotLoaded).toBe(true));

    await store1.getState().actions.selectChat(fastChat.chatId);
    expect(store1.getState().selectedModelOptions).toEqual({
      reasoning_effort: "high",
      service_tier: "fast",
    });

    // Editing Reasoning in the fallback picker before live Codex descriptors arrive must keep
    // `service_tier: "fast"` intact AND apply the new Reasoning level once live descriptors arrive.
    store1.getState().actions.setModelOption("reasoningEffort", "low");
    expect(store1.getState().selectedModelOptions).toEqual({
      service_tier: "fast",
      reasoningEffort: "low",
    });

    // Live Codex capabilities arrive later: new Low reasoning AND preserved Fast mode both survive!
    store1.getState().actions.applyChangedEvent({
      accountId: scopeA.accountId,
      workspaceId: scopeA.workspaceId,
      stream: "scope",
      baseRevision: 1,
      nextRevision: 2,
      patches: [{ kind: "capabilities_updated", capabilities: codexLiveCap }],
    });
    expect(store1.getState().selectedModelOptions).toEqual({
      reasoning_effort: "low",
      service_tier: "fast",
    });
    expect(store1.getState().selectedReasoningEffort).toBe("low");

    // 2. Save global sticky Fast mode for GPT-5.4 in localStorage, then open a legacy chat (no Fast)
    // while capabilities are still empty. When live Codex capabilities arrive, global Fast MUST NOT spill in.
    store1.getState().actions.setModelSelection("codex", "gpt-5.4");
    store1.getState().actions.setModelOption("service_tier", "fast");

    let resolveCaps: ((caps: ReadonlyArray<RunnerProviderCapability>) => void) | undefined;
    const fake2 = fakeStudioApi({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        capabilities: [],
        chats: [
          {
            chat: legacyChat,
            activeRunStatus: null,
            pendingApprovalCount: 0,
            hasInterruptedRun: false,
          },
        ],
      },
      studioHandlers: {
        getStudioCapabilities: () =>
          new Promise((resolve) => {
            resolveCaps = resolve;
          }),
        getStudioChatPage: async () => ({
          ok: true as const,
          data: {
            scope: scopeA,
            chatId: legacyChat.chatId,
            chatRevision: 1,
            chat: legacyChat,
            messages: [],
            runs: [],
            approvals: [],
            activities: {},
            handoffReceipts: {},
          },
        }),
      },
    });
    const store2 = createStudioStore(() => fake2.api);
    store2.getState().actions.setScope(scopeA);
    await waitFor(() => expect(store2.getState().snapshotLoaded).toBe(true));

    await store2.getState().actions.selectChat(legacyChat.chatId);
    expect(store2.getState().selectedReasoningEffort).toBe("low");
    expect(store2.getState().selectedModelOptions).toEqual({});

    resolveCaps?.(codexLiveCap);
    await waitFor(() => expect(store2.getState().capabilities.length).toBeGreaterThan(0));
    expect(store2.getState().selectedModelOptions).toEqual({
      reasoning_effort: "low",
      service_tier: "standard",
    });
    expect(store2.getState().selectedReasoningEffort).toBe("low");
  });

  it("keeps the current model picked again while a chat's page is still loading", async () => {
    const loading = Promise.withResolvers<void>();
    await mountComposerWithRichCaps([loadingChatOn("gpt-5.4")], {
      getStudioChatPage: async () => {
        await loading.promise;
        return {
          ok: true,
          data: {
            scope: scopeA,
            chatId: "chat-loading",
            chatRevision: 1,
            chat: loadingChatOn("gpt-4.1-mini"),
            messages: [],
            runs: [],
            approvals: [],
            activities: {},
            handoffReceipts: {},
          },
        };
      },
    });
    const { actions } = studioStore.getState();
    await act(async () => {
      const opened = actions.selectChat("chat-loading");
      expect(studioStore.getState().selectedModel).toBe("gpt-5.4");
      actions.setModelSelection("codex", "gpt-5.4");
      loading.resolve();
      await opened;
    });
    expect(studioStore.getState().chatPages["chat-loading"]).toBeDefined();
    expect(studioStore.getState().selectedModel).toBe("gpt-5.4");
  });

  it("supports legacy onSelectEffort callback when onSelectOption is omitted", async () => {
    const user = userEvent.setup();
    const onSelectEffort = vi.fn<(effort: StudioReasoningEffort) => void>();
    render(
      <StudioModelPicker
        target={buildRunTarget(
          { provider: "codex", model: "gpt-5.4", reasoningEffort: "medium" },
          "supervised",
          richCapabilities,
        )}
        capabilities={richCapabilities}
        favorites={[]}
        disabled={false}
        onSelectModel={() => undefined}
        onSelectEffort={onSelectEffort}
        onToggleFavorite={() => undefined}
      />,
    );

    await user.click(screen.getByRole("button", { name: /GPT-5\.4/ }));
    const picker = await screen.findByRole("dialog");
    await user.click(within(picker).getByRole("radio", { name: /Extra High/ }));
    expect(onSelectEffort).toHaveBeenCalledWith("max");
  });
});
