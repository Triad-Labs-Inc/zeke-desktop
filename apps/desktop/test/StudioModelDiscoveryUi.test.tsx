// @vitest-environment jsdom
import type {
  RunnerProviderCapability,
  RunTarget,
  StudioProvider,
  StudioReasoningEffort,
} from "@zeke/shared";
import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioModelPicker } from "../src/renderer/components/studio/studio-model-picker.tsx";
import {
  defaultRunTarget,
  modelLabelFor,
  modelsForProvider,
  normalizeTargetEffort,
  reconcileInitialTarget,
  studioModelKey,
} from "../src/renderer/lib/studioModels.ts";
import { useStudio } from "../src/renderer/lib/useStudio.ts";
import { installDialogShims, stubZeke } from "./fakeZeke.tsx";

installDialogShims();

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

const liveCapabilities: ReadonlyArray<RunnerProviderCapability> = [
  {
    provider: "claude-code",
    status: "ready",
    binaryPath: "/Users/test/.local/bin/claude",
    version: "2.1.346",
    minimumVersion: "2.0.0",
    configDir: null,
    models: ["claude-opus-5-5", "claude-fable-5-2", "claude-opus-4-6"],
    modelInfos: [
      {
        id: "claude-opus-5-5",
        label: "Opus 5.5",
        isDefault: true,
        supportsEffort: true,
        supportedEfforts: ["low", "medium", "high", "max"],
      },
      {
        id: "claude-fable-5-2",
        label: "Fable 5.2",
        supportsEffort: true,
        supportedEfforts: ["low", "high"],
      },
      {
        id: "claude-opus-4-6",
        label: "Opus 4.6",
        overflow: true,
        supportsEffort: true,
        supportedEfforts: ["low", "medium", "high", "max"],
      },
    ],
    installCommand: "curl -fsSL https://claude.ai/install.sh | bash",
    authCommand: "claude auth login",
    detail: "Signed in to Claude Code.",
  },
  {
    provider: "codex",
    status: "ready",
    binaryPath: "/opt/homebrew/bin/codex",
    version: "0.177.4",
    minimumVersion: "0.100.0",
    configDir: null,
    models: ["gpt-6.3-astra", "gpt-6.2-sol"],
    modelInfos: [
      {
        id: "gpt-6.3-astra",
        label: "GPT-6.3-Astra",
        isDefault: true,
        supportsEffort: true,
        supportedEfforts: ["low", "medium", "high", "max"],
      },
      {
        id: "gpt-6.2-sol",
        label: "GPT-6.2-Sol",
        supportsEffort: false,
      },
    ],
    installCommand: "npm install -g @openai/codex",
    authCommand: "codex login",
    detail: "Signed in to Codex.",
  },
  {
    provider: "antigravity",
    status: "not_installed",
    binaryPath: null,
    version: null,
    minimumVersion: "1.5.1",
    configDir: null,
    models: ["gemini-3.1-pro", "gemini-3-flash"],
    installCommand: "Download Antigravity",
    authCommand: "agy login",
    detail: "agy CLI was not found on PATH.",
  },
];

describe("Studio live model catalog and picker UI", () => {
  it("replaces stale static models with live discovered modelInfos and upgrades initial bootstrap target", () => {
    const claudeChoices = modelsForProvider("claude-code", liveCapabilities);
    expect(claudeChoices.map((c) => c.model)).toEqual([
      "claude-opus-5-5",
      "claude-fable-5-2",
      "claude-opus-4-6",
    ]);
    expect(claudeChoices.map((c) => c.label)).toEqual(["Opus 5.5", "Fable 5.2", "Opus 4.6"]);

    const codexChoices = modelsForProvider("codex", liveCapabilities);
    expect(codexChoices.map((c) => c.model)).toEqual(["gpt-6.3-astra", "gpt-6.2-sol"]);
    expect(codexChoices.find((c) => c.model === "o4-mini")).toBeUndefined();

    expect(modelLabelFor("codex", "gpt-6.3-astra", liveCapabilities)).toBe("GPT-6.3-Astra");

    const bootstrapTarget = defaultRunTarget([], {});
    const reconciled = reconcileInitialTarget(bootstrapTarget, liveCapabilities, {});
    expect(reconciled.provider).toBe("claude-code");
    expect(reconciled.model).toBe("claude-opus-5-5");
    expect(reconciled.options.reasoningEffort).toBe("medium");
  });

  it("hides overflow models behind Older models toggle and scopes reasoning effort options per model", async () => {
    const user = userEvent.setup();
    let currentTarget: RunTarget = defaultRunTarget(liveCapabilities, {});
    const stickyEfforts: Record<string, StudioReasoningEffort> = {};
    const onChangeTarget = vi.fn<(next: RunTarget) => void>((next) => {
      currentTarget = next;
    });
    const onToggleFavorite = vi.fn<(provider: StudioProvider, model: string) => void>();

    const { rerender } = render(
      <StudioModelPicker
        target={currentTarget}
        capabilities={liveCapabilities}
        favorites={[]}
        stickyEfforts={stickyEfforts}
        disabled={false}
        onChangeTarget={onChangeTarget}
        onToggleFavorite={onToggleFavorite}
      />,
    );

    // Trigger displays live discovered label ("Opus 5.5") instead of stale static fallback.
    await user.click(screen.getByRole("button", { name: /Opus 5\.5/ }));
    expect(screen.getByRole("button", { name: "Opus 5.5" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(screen.getByRole("button", { name: "Fable 5.2" }).getAttribute("aria-pressed")).toBe(
      "false",
    );

    // Overflow model is hidden until expanded.
    expect(screen.queryByRole("button", { name: "Opus 4.6" })).toBeNull();
    await user.click(screen.getByRole("button", { name: /Older models \(1\)/ }));
    expect(screen.getByRole("button", { name: "Opus 4.6" })).toBeTruthy();

    // Selecting Fable 5.2 (supports only low/high) clamps "medium" to "low".
    await user.click(screen.getByRole("button", { name: "Fable 5.2" }));
    expect(onChangeTarget).toHaveBeenLastCalledWith({
      providerInstanceId: "claude-code:default",
      provider: "claude-code",
      model: "claude-fable-5-2",
      options: {
        permissionMode: "supervised",
        reasoningEffort: "low",
      },
    });

    rerender(
      <StudioModelPicker
        target={currentTarget}
        capabilities={liveCapabilities}
        favorites={[studioModelKey("claude-code", "claude-fable-5-2")]}
        stickyEfforts={stickyEfforts}
        disabled={false}
        onChangeTarget={onChangeTarget}
        onToggleFavorite={onToggleFavorite}
      />,
    );

    // Reasoning effort radio group now renders only Low and High (no Medium or Max).
    expect(screen.getByText("Low")).toBeTruthy();
    expect(screen.getByText("High")).toBeTruthy();
    expect(screen.queryByText("Medium")).toBeNull();
    expect(screen.queryByText("Max")).toBeNull();

    // Switching to Codex tab shows live Codex models and omits reasoningEffort for non-effort model.
    await user.click(screen.getByRole("tab", { name: /^Codex/ }));
    expect(screen.getByRole("button", { name: "GPT-6.3-Astra" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "o4-mini" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "GPT-6.2-Sol" }));
    expect(onChangeTarget).toHaveBeenLastCalledWith({
      providerInstanceId: "codex:default",
      provider: "codex",
      model: "gpt-6.2-sol",
      options: {
        permissionMode: "supervised",
      },
    });
  });

  it("preserves explicit user target when background capabilities arrive late and upgrades untouched target after sign-in recheck", async () => {
    const scope = { accountId: "acc-1", workspaceId: "ws-1" };
    const signedOutCaps: ReadonlyArray<RunnerProviderCapability> = liveCapabilities.map(
      ({ modelInfos: _omitted, ...rest }) => ({
        ...rest,
        status: "signed_out",
        models: rest.provider === "claude-code" ? ["claude-sonnet-4-6"] : ["gpt-5.4"],
      }),
    );

    let emitChanged:
      | ((event: {
          readonly revision: number;
          readonly scope: { readonly accountId: string; readonly workspaceId: string };
          readonly chatId: string | null;
          readonly capabilities?: ReadonlyArray<RunnerProviderCapability>;
        }) => void)
      | undefined;

    stubZeke();
    window.zeke = {
      ...window.zeke,
      getStudioSnapshot: vi.fn<typeof window.zeke.getStudioSnapshot>(async () => ({
        enabled: true,
        revision: 1,
        scope,
        chats: [],
        capabilities: signedOutCaps,
        activeRunIds: [],
        pendingApprovalCount: 0,
        runnerPhase: "ready" as const,
        notice: null,
      })),
      onStudioChanged: vi.fn<typeof window.zeke.onStudioChanged>((cb) => {
        emitChanged = cb;
        return () => undefined;
      }),
      onStudioInvalidated: vi.fn<typeof window.zeke.onStudioInvalidated>(() => () => undefined),
      setStudioVisibleChat: vi.fn<typeof window.zeke.setStudioVisibleChat>(async () => undefined),
    };

    // Case 1: Untouched bootstrap target starts signed_out, then upgrades on recheck ready+modelInfos.
    const untouched = renderHook(() => useStudio(scope, true));
    await act(async () => {
      await Promise.resolve();
    });
    expect(untouched.result.current.target.model).toBe("claude-sonnet-4-6");

    await act(async () => {
      emitChanged?.({
        revision: 2,
        scope,
        chatId: null,
        capabilities: liveCapabilities,
      });
    });
    expect(untouched.result.current.target.model).toBe("claude-opus-5-5");
    untouched.unmount();

    // Case 2: Explicit user choice before background capabilities arrive is NEVER clobbered,
    // and sendPrompt normalizes away unsupported reasoningEffort before startStudioRun.
    const startRunSpy = vi.fn<typeof window.zeke.startStudioRun>(async () => ({
      ok: false as const,
      error: "internal_error" as const,
      message: "Stopped in test",
    }));
    window.zeke = {
      ...window.zeke,
      createStudioChat: vi.fn<typeof window.zeke.createStudioChat>(async () => ({
        ok: true as const,
        data: {
          chatId: "chat-user-picked",
          title: "New conversation",
          status: "active" as const,
          workDir: "/tmp/work",
          draftText: "",
          lastTarget: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          deletedAt: null,
        },
      })),
      startStudioRun: startRunSpy,
    };
    const userPicked = renderHook(() => useStudio(scope, true));
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      userPicked.result.current.setTarget({
        providerInstanceId: "codex:default",
        provider: "codex",
        model: "gpt-6.2-sol",
        options: { permissionMode: "allow_edits", reasoningEffort: "high" },
      });
    });
    await act(async () => {
      emitChanged?.({
        revision: 3,
        scope,
        chatId: null,
        capabilities: liveCapabilities,
      });
    });
    expect(userPicked.result.current.target.provider).toBe("codex");
    expect(userPicked.result.current.target.model).toBe("gpt-6.2-sol");
    expect(
      normalizeTargetEffort(userPicked.result.current.target, liveCapabilities).options
        .reasoningEffort,
    ).toBeUndefined();
    await act(async () => {
      await userPicked.result.current.sendPrompt("Verify normalized effort");
    });
    expect(startRunSpy).toHaveBeenCalledTimes(1);
    expect(startRunSpy.mock.calls[0]?.[0]?.target.options.reasoningEffort).toBeUndefined();
    userPicked.unmount();

    // Case 3: If selected provider (Claude) is on fallback while another provider (Codex) has
    // live models, do NOT lock out a later successful Claude recheck from upgrading to Opus 5.5.
    const partialCaps: ReadonlyArray<RunnerProviderCapability> = liveCapabilities.map((c) => {
      if (c.provider === "claude-code") {
        const { modelInfos: _omitted, ...rest } = c;
        return { ...rest, status: "ready", models: ["claude-sonnet-4-6"] };
      }
      return c;
    });
    window.zeke = {
      ...window.zeke,
      getStudioSnapshot: vi.fn<typeof window.zeke.getStudioSnapshot>(async () => ({
        enabled: true,
        revision: 1,
        scope,
        chats: [],
        capabilities: partialCaps,
        activeRunIds: [],
        pendingApprovalCount: 0,
        runnerPhase: "ready" as const,
        notice: null,
      })),
    };
    const partialHook = renderHook(() => useStudio(scope, true));
    await act(async () => {
      await Promise.resolve();
    });
    expect(partialHook.result.current.target.model).toBe("claude-sonnet-4-6");

    await act(async () => {
      emitChanged?.({
        revision: 2,
        scope,
        chatId: null,
        capabilities: liveCapabilities,
      });
    });
    expect(partialHook.result.current.target.model).toBe("claude-opus-5-5");
    partialHook.unmount();

    // Case 4: Sending a prompt while capabilities are still loading commits the target so
    // late-arriving discovery never silently swaps the conversation to another model.
    window.zeke = {
      ...window.zeke,
      getStudioSnapshot: vi.fn<typeof window.zeke.getStudioSnapshot>(async () => ({
        enabled: true,
        revision: 1,
        scope,
        chats: [],
        capabilities: [],
        activeRunIds: [],
        pendingApprovalCount: 0,
        runnerPhase: "ready" as const,
        notice: null,
      })),
      createStudioChat: vi.fn<typeof window.zeke.createStudioChat>(async () => ({
        ok: true as const,
        data: {
          chatId: "chat-early",
          title: "New conversation",
          status: "active" as const,
          workDir: "/tmp/work",
          draftText: "",
          lastTarget: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          deletedAt: null,
        },
      })),
      startStudioRun: vi.fn<typeof window.zeke.startStudioRun>(async () => ({
        ok: false as const,
        error: "internal_error" as const,
        message: "Still starting",
      })),
    };
    const sentEarly = renderHook(() => useStudio(scope, true));
    await act(async () => {
      await Promise.resolve();
    });
    expect(sentEarly.result.current.target.model).toBe("claude-sonnet-4-6");
    await act(async () => {
      await sentEarly.result.current.sendPrompt("Hello before capabilities arrive");
    });
    await act(async () => {
      emitChanged?.({
        revision: 2,
        scope,
        chatId: null,
        capabilities: liveCapabilities,
      });
    });
    expect(sentEarly.result.current.target.model).toBe("claude-sonnet-4-6");
    sentEarly.unmount();
  });

  it("auto-retries missing live models when opening the picker and exposes a manual Refresh button", async () => {
    const user = userEvent.setup();
    const onChangeTarget = vi.fn<(next: RunTarget) => void>();
    const onToggleFavorite = vi.fn<(provider: StudioProvider, model: string) => void>();
    const onRefreshCapabilities = vi.fn<(force?: boolean) => Promise<void>>(async () => undefined);

    const fallbackReadyAgy: ReadonlyArray<RunnerProviderCapability> = liveCapabilities.map((c) =>
      c.provider === "antigravity"
        ? {
            ...c,
            status: "ready",
            binaryPath: "/Users/test/.local/bin/agy",
            version: "1.5.30",
            detail: "Signed in to Antigravity.",
          }
        : c,
    );

    const { rerender } = render(
      <StudioModelPicker
        target={defaultRunTarget(fallbackReadyAgy, {})}
        capabilities={fallbackReadyAgy}
        favorites={[]}
        stickyEfforts={{}}
        disabled={false}
        onChangeTarget={onChangeTarget}
        onToggleFavorite={onToggleFavorite}
        onRefreshCapabilities={onRefreshCapabilities}
      />,
    );

    // Opening the picker while Antigravity is ready without modelInfos triggers a non-forced refresh.
    await user.click(screen.getByRole("button", { name: /Opus 5\.5/ }));
    expect(onRefreshCapabilities).toHaveBeenCalledTimes(1);
    expect(onRefreshCapabilities).toHaveBeenLastCalledWith(false);

    // Clicking the manual Refresh button calls onRefreshCapabilities(true), keeps button focusable
    // via aria-disabled/aria-busy (never native disabled), and deduplicates rapid clicks while pending.
    let releaseManualRefresh!: () => void;
    onRefreshCapabilities.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseManualRefresh = resolve;
        }),
    );
    const refreshBtn = screen.getByRole("button", { name: "Refresh available models" });
    await user.click(refreshBtn);
    expect(onRefreshCapabilities).toHaveBeenCalledTimes(2);
    expect(onRefreshCapabilities).toHaveBeenLastCalledWith(true);
    expect(refreshBtn.hasAttribute("disabled")).toBe(false);
    expect(refreshBtn.getAttribute("aria-disabled")).toBe("true");
    expect(refreshBtn.getAttribute("aria-busy")).toBe("true");
    await user.click(refreshBtn);
    expect(onRefreshCapabilities).toHaveBeenCalledTimes(2);
    await act(async () => {
      releaseManualRefresh();
      await Promise.resolve();
    });
    expect(refreshBtn.getAttribute("aria-disabled")).toBeNull();

    // A rejecting onRefreshCapabilities callback is swallowed cleanly without breaking the picker.
    onRefreshCapabilities.mockRejectedValueOnce(new Error("probe failed"));
    await user.click(refreshBtn);
    expect(onRefreshCapabilities).toHaveBeenCalledTimes(3);
    expect(refreshBtn.getAttribute("aria-disabled")).toBeNull();

    // Close picker, then re-render with all ready providers having live modelInfos.
    await user.keyboard("{Escape}");
    rerender(
      <StudioModelPicker
        target={defaultRunTarget(liveCapabilities, {})}
        capabilities={liveCapabilities}
        favorites={[]}
        stickyEfforts={{}}
        disabled={false}
        onChangeTarget={onChangeTarget}
        onToggleFavorite={onToggleFavorite}
        onRefreshCapabilities={onRefreshCapabilities}
      />,
    );

    // Reopening when every ready provider already has live modelInfos does not auto-trigger refresh.
    await user.click(screen.getByRole("button", { name: /Opus 5\.5/ }));
    expect(onRefreshCapabilities).toHaveBeenCalledTimes(3);

    // Opening with empty capabilities triggers a non-forced refresh.
    await user.keyboard("{Escape}");
    rerender(
      <StudioModelPicker
        target={defaultRunTarget([], {})}
        capabilities={[]}
        favorites={[]}
        stickyEfforts={{}}
        disabled={false}
        onChangeTarget={onChangeTarget}
        onToggleFavorite={onToggleFavorite}
        onRefreshCapabilities={onRefreshCapabilities}
      />,
    );
    await user.click(screen.getByRole("button", { name: /Claude Sonnet 4\.6/ }));
    expect(onRefreshCapabilities).toHaveBeenCalledTimes(4);
    expect(onRefreshCapabilities).toHaveBeenLastCalledWith(false);
  });

  it("wires useStudio.refreshCapabilities to getStudioCapabilities and drops stale responses superseded by studioChanged", async () => {
    const scope = { accountId: "acc-1", workspaceId: "ws-1" };
    let emitChanged:
      | ((event: {
          readonly revision: number;
          readonly scope: { readonly accountId: string; readonly workspaceId: string };
          readonly chatId: string | null;
          readonly capabilities?: ReadonlyArray<RunnerProviderCapability>;
        }) => void)
      | undefined;

    const agyLive: RunnerProviderCapability = {
      provider: "antigravity",
      status: "ready",
      binaryPath: "/Users/test/.local/bin/agy",
      version: "1.5.30",
      minimumVersion: "1.5.1",
      configDir: null,
      models: ["gemini-4-neon"],
      modelInfos: [
        {
          id: "gemini-4-neon",
          label: "Gemini 4 Neon",
          isDefault: true,
          supportsEffort: true,
          supportedEfforts: ["low", "medium", "high"],
        },
      ],
      installCommand: "Download Antigravity",
      authCommand: "agy login",
      detail: "Signed in to Antigravity.",
    };

    let releaseRefresh!: (caps: ReadonlyArray<RunnerProviderCapability>) => void;
    const getStudioCapabilities = vi.fn<typeof window.zeke.getStudioCapabilities>(
      () =>
        new Promise<ReadonlyArray<RunnerProviderCapability>>((resolve) => {
          releaseRefresh = resolve;
        }),
    );

    const { modelInfos: _omittedAgyInfos, ...agyFallbackBase } = agyLive;

    stubZeke();
    window.zeke = {
      ...window.zeke,
      getStudioSnapshot: vi.fn<typeof window.zeke.getStudioSnapshot>(async () => ({
        enabled: true,
        revision: 1,
        scope,
        chats: [],
        capabilities: [
          {
            ...agyFallbackBase,
            models: ["gemini-3.1-pro", "gemini-3-flash"],
          },
        ],
        activeRunIds: [],
        pendingApprovalCount: 0,
        runnerPhase: "ready" as const,
        notice: null,
      })),
      getStudioCapabilities,
      onStudioChanged: vi.fn<typeof window.zeke.onStudioChanged>((cb) => {
        emitChanged = cb;
        return () => undefined;
      }),
      onStudioInvalidated: vi.fn<typeof window.zeke.onStudioInvalidated>(() => () => undefined),
      setStudioVisibleChat: vi.fn<typeof window.zeke.setStudioVisibleChat>(async () => undefined),
    };

    const hook = renderHook(() => useStudio(scope, true));
    await act(async () => {
      await Promise.resolve();
    });
    expect(hook.result.current.target.model).toBe("gemini-3.1-pro");

    // 1. Direct IPC response upgrades capabilities and reconciles untouched target.
    let pendingPromise!: Promise<void>;
    act(() => {
      pendingPromise = hook.result.current.refreshCapabilities(false);
    });
    expect(getStudioCapabilities).toHaveBeenCalledWith(false);
    await act(async () => {
      releaseRefresh([agyLive]);
      await pendingPromise;
    });
    expect(hook.result.current.snapshot?.capabilities[0]?.modelInfos?.[0]?.id).toBe(
      "gemini-4-neon",
    );
    expect(hook.result.current.target.model).toBe("gemini-4-neon");

    // 2. If a newer studioChanged arrives before a manual refresh resolves, stale IPC return is dropped.
    let stalePromise!: Promise<void>;
    act(() => {
      stalePromise = hook.result.current.refreshCapabilities(true);
    });
    expect(getStudioCapabilities).toHaveBeenLastCalledWith(true);

    await act(async () => {
      emitChanged?.({
        revision: 2,
        scope,
        chatId: null,
        capabilities: liveCapabilities,
      });
    });
    await act(async () => {
      releaseRefresh([agyLive]);
      await stalePromise;
    });
    expect(hook.result.current.snapshot?.capabilities.map((c) => c.provider)).toEqual([
      "claude-code",
      "codex",
      "antigravity",
    ]);
    hook.unmount();

    // 3. Unverified disk-seeded capabilities (`detail: null`) do NOT permanently latch
    // targetLiveReconciledRef: if real startup verification reports Claude signed_out,
    // an untouched composer switches to ready Codex cleanly.
    const unverifiedSeed = liveCapabilities.map((cap) => ({ ...cap, detail: null }));
    const verifiedAfterSignOut: ReadonlyArray<RunnerProviderCapability> = liveCapabilities.map(
      (cap) => {
        if (cap.provider !== "claude-code") {
          return cap;
        }
        const { modelInfos: _omittedClaude, ...rest } = cap;
        return {
          ...rest,
          status: "signed_out",
          models: ["claude-sonnet-4-6"],
          detail: "Sign in with `claude auth login`.",
        };
      },
    );
    window.zeke = {
      ...window.zeke,
      getStudioSnapshot: vi.fn<typeof window.zeke.getStudioSnapshot>(async () => ({
        enabled: true,
        revision: 1,
        scope,
        chats: [],
        capabilities: unverifiedSeed,
        activeRunIds: [],
        pendingApprovalCount: 0,
        runnerPhase: "ready" as const,
        notice: null,
      })),
    };
    const diskSeeded = renderHook(() => useStudio(scope, true));
    await act(async () => {
      await Promise.resolve();
    });
    expect(diskSeeded.result.current.target.provider).toBe("claude-code");
    expect(diskSeeded.result.current.target.model).toBe("claude-opus-5-5");

    await act(async () => {
      emitChanged?.({
        revision: 2,
        scope,
        chatId: null,
        capabilities: verifiedAfterSignOut,
      });
    });
    expect(diskSeeded.result.current.target.provider).toBe("codex");
    expect(diskSeeded.result.current.target.model).toBe("gpt-6.3-astra");
    diskSeeded.unmount();
  });
});
