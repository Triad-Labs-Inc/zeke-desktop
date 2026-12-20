// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { RunnerProviderCapability, StudioProvider, StudioScope } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioPage } from "../src/renderer/components/studio/studio-page.tsx";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import type { StudioProviderActionRequest } from "../src/studioIpc.ts";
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

type CapabilityPatch = Partial<Omit<RunnerProviderCapability, "modelInfos">> & {
  readonly clearModelInfos?: boolean;
};

const applyCapPatch = (
  base: RunnerProviderCapability,
  patch: CapabilityPatch | undefined,
): RunnerProviderCapability => {
  if (patch === undefined) {
    return base;
  }
  const { clearModelInfos, ...rest } = patch;
  if (clearModelInfos === true) {
    const { modelInfos: _omitted, ...withoutInfos } = base;
    return { ...withoutInfos, ...rest };
  }
  return { ...base, ...rest };
};

const makeFullCapabilities = (
  overrides?: Partial<Record<StudioProvider, CapabilityPatch>>,
): ReadonlyArray<RunnerProviderCapability> => [
  applyCapPatch(
    {
      provider: "claude-code",
      status: "ready",
      binaryPath: "/Users/test/.local/bin/claude",
      version: "2.1.346",
      minimumVersion: "2.0.0",
      configDir: null,
      models: ["claude-sonnet-4-6", "claude-haiku-4-5", "claude-3-5-sonnet"],
      modelInfos: [
        {
          id: "claude-sonnet-4-6",
          label: "Sonnet 4.6",
          description: "Balanced default",
          isDefault: true,
          supportsEffort: true,
          supportedEfforts: ["low", "medium", "high"],
        },
        {
          id: "claude-haiku-4-5",
          label: "Haiku 4.5",
          description: "Fast lightweight model",
          supportsEffort: false,
          supportedEfforts: [],
        },
        {
          id: "claude-3-5-sonnet",
          label: "Claude 3.5 Sonnet",
          description: "Previous generation",
          overflow: true,
          supportsEffort: true,
          supportedEfforts: ["low", "medium"],
        },
      ],
      installCommand: "curl -fsSL https://claude.ai/install.sh | bash",
      authCommand: "claude auth login",
      detail: "Signed in to Claude Code.",
    },
    overrides?.["claude-code"],
  ),
  applyCapPatch(
    {
      provider: "codex",
      status: "ready",
      binaryPath: "/usr/local/bin/codex",
      version: "0.177.4",
      minimumVersion: "0.100.0",
      configDir: null,
      models: ["gpt-5.4"],
      modelInfos: [
        {
          id: "gpt-5.4",
          label: "GPT-5.4",
          description: "Latest Codex model",
          isDefault: true,
          supportsEffort: true,
          supportedEfforts: ["low", "high"],
        },
      ],
      installCommand: "npm install -g @openai/codex",
      authCommand: "codex login",
      detail: "Signed in to Codex.",
    },
    overrides?.codex,
  ),
  applyCapPatch(
    {
      provider: "antigravity",
      status: "ready",
      binaryPath: "/usr/local/bin/agy",
      version: "1.6.0",
      minimumVersion: "1.5.1",
      configDir: null,
      models: ["gemini-3.1-pro"],
      modelInfos: [
        {
          id: "gemini-3.1-pro",
          label: "Gemini 3.1 Pro",
          description: "Latest Gemini model",
          isDefault: true,
          supportsEffort: true,
          supportedEfforts: ["medium", "high"],
        },
      ],
      installCommand: "Download Antigravity (>= 1.5.1) from https://antigravity.google/download",
      authCommand: "agy login",
      detail: "Signed in to Antigravity.",
    },
    overrides?.antigravity,
  ),
];

describe("Studio combined picker, guided setup, and connection UI", () => {
  it("keeps model, harness/account, favorites, supported effort, and access in one picker with zero billing or folder controls", async () => {
    const caps = makeFullCapabilities();
    stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        capabilities: caps,
      },
    });

    const user = userEvent.setup();
    render(
      <div className="flex w-[360px]">
        <StudioPage />
      </div>,
    );

    act(() => {
      studioStore.getState().actions.setScope(scopeA);
      studioStore.getState().actions.setVisible(true);
    });

    // Wait for snapshot to settle and pick up live Sonnet 4.6.
    const trigger = await screen.findByRole("button", { name: /Sonnet 4\.6/i });
    const permissions = screen.getByRole("group", { name: "Permissions" });
    expect(permissions.getAttribute("data-permission-mode")).toBe("supervised");
    expect(permissions.getAttribute("data-full-access")).toBe("false");

    // Zero billing or folder controls in the composer.
    expect(screen.queryByRole("button", { name: /billing|folder|directory|machine/i })).toBeNull();

    // Open the split picker; permissions live outside it now.
    await user.click(trigger);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByRole("group", { name: "Permissions" })).toBeNull();
    expect(within(dialog).queryByText("Full access")).toBeNull();
    expect(within(dialog).getByRole("tablist", { name: "Model sources" })).toBeTruthy();

    // Zero billing or folder controls inside the picker either.
    expect(within(dialog).queryByText(/billing|choose folder|select directory/i)).toBeNull();

    // Claude Code tab shows primary models + collapsible "Older models (1)".
    expect(within(dialog).getByRole("button", { name: "Sonnet 4.6" })).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Haiku 4.5" })).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Claude 3.5 Sonnet" })).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: /Older models \(1\)/i }));
    expect(within(dialog).getByRole("button", { name: "Claude 3.5 Sonnet" })).toBeTruthy();

    // Effort radio group only shows supported efforts for Sonnet 4.6 (Low, Medium, High — NOT Max).
    const effortGroup = within(dialog).getByRole("radiogroup", { name: "Reasoning effort" });
    expect(within(effortGroup).getByText("Low")).toBeTruthy();
    expect(within(effortGroup).getByText("Medium")).toBeTruthy();
    expect(within(effortGroup).getByText("High")).toBeTruthy();
    expect(within(effortGroup).queryByText("Max")).toBeNull();

    // Picking Haiku 4.5 (supportsEffort: false) hides Reasoning effort completely.
    await user.click(within(dialog).getByRole("button", { name: "Haiku 4.5" }));
    expect(within(dialog).queryByRole("radiogroup", { name: "Reasoning effort" })).toBeNull();

    // Star GPT-5.4 in Codex tab and verify it appears in Favorites + persists scoped efforts.
    await user.click(within(dialog).getByRole("tab", { name: /Codex/i }));
    await user.click(within(dialog).getByRole("button", { name: "Favorite GPT-5.4" }));
    await user.click(within(dialog).getByRole("button", { name: "GPT-5.4" }));

    // GPT-5.4 supports ONLY Low and High!
    const codexEfforts = within(dialog).getByRole("radiogroup", { name: "Reasoning effort" });
    expect(within(codexEfforts).getByText("Low")).toBeTruthy();
    expect(within(codexEfforts).getByText("High")).toBeTruthy();
    expect(within(codexEfforts).queryByText("Medium")).toBeNull();

    await user.click(within(codexEfforts).getByText("High"));
    expect(studioStore.getState().selectedReasoningEffort).toBe("high");

    // Verify Favorites tab lists GPT-5.4.
    await user.click(within(dialog).getByRole("tab", { name: "Favorites" }));
    expect(within(dialog).getByRole("button", { name: "GPT-5.4" })).toBeTruthy();

    // Zero tokens, API keys, or personal emails anywhere in renderer store state.
    const serializedStore = JSON.stringify({
      capabilities: studioStore.getState().capabilities,
      favorites: studioStore.getState().favorites,
      stickyEfforts: studioStore.getState().stickyEfforts,
    });
    expect(serializedStore).not.toMatch(/sk-|bearer|token|password|@test\.invalid/i);
  });

  it("splits the picker into a harness rail and model column with search, the mod+shift+M shortcut, Add AI tool, and a conditional effort bar", async () => {
    stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        capabilities: makeFullCapabilities({
          antigravity: { status: "signed_out", models: [], clearModelInfos: true },
        }),
      },
    });

    const user = userEvent.setup();
    render(<StudioPage />);

    act(() => {
      studioStore.getState().actions.setScope(scopeA);
      studioStore.getState().actions.setVisible(true);
    });

    const trigger = await screen.findByRole("button", { name: /Sonnet 4\.6/i });
    const keyshortcuts = trigger.getAttribute("aria-keyshortcuts") ?? "";
    expect(keyshortcuts).toMatch(/Shift\+M$/);
    const pressShortcut = () => {
      fireEvent.keyDown(document.activeElement ?? document.body, {
        key: "M",
        code: "KeyM",
        shiftKey: true,
        metaKey: keyshortcuts.startsWith("Meta"),
        ctrlKey: keyshortcuts.startsWith("Control"),
      });
    };

    // The shortcut opens the picker with the search field focused.
    act(pressShortcut);
    const picker = await screen.findByRole("dialog");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const search = within(picker).getByRole("searchbox", { name: "Search models…" });
    await waitFor(() => expect(document.activeElement).toBe(search));

    // Rail: Favorites, then each harness with its readiness, then Add AI tool.
    const rail = within(picker).getByRole("tablist", { name: "Model sources" });
    expect(rail.getAttribute("aria-orientation")).toBe("vertical");
    const tabs = within(rail).getAllByRole("tab");
    expect(tabs.map((tab) => tab.textContent?.replace(/\(.*\)/, "").trim())).toEqual([
      "Favorites",
      "Claude Code",
      "Codex",
      "Antigravity",
      "OpenCode",
      "Pi",
    ]);
    for (const provider of ["claude-code", "codex", "antigravity", "opencode", "pi"] as const) {
      expect(rail.querySelector(`[data-provider-icon="${provider}"]`)).not.toBeNull();
    }
    expect(
      within(rail)
        .getByRole("tab", { name: /Claude Code/ })
        .getAttribute("aria-selected"),
    ).toBe("true");

    // Searching spans every harness, and Enter picks the first match.
    await user.type(search, "gpt");
    expect(within(picker).getByRole("button", { name: "GPT-5.4" })).toBeTruthy();
    expect(within(picker).queryByRole("button", { name: "Sonnet 4.6" })).toBeNull();
    await user.keyboard("{Enter}");
    expect(studioStore.getState().selectedProvider).toBe("codex");
    expect(studioStore.getState().selectedModel).toBe("gpt-5.4");
    await user.clear(search);
    await user.type(search, "zzz");
    expect(within(picker).getByText("No models match “zzz”.")).toBeTruthy();
    await user.clear(search);

    // GPT-5.4 has effort, so the bar shows; Haiku has none, so it hides.
    expect(within(picker).getByRole("radiogroup", { name: "Reasoning effort" })).toBeTruthy();
    await user.click(within(rail).getByRole("tab", { name: /Claude Code/ }));
    await user.click(within(picker).getByRole("button", { name: "Haiku 4.5" }));
    expect(within(picker).queryByRole("radiogroup", { name: "Reasoning effort" })).toBeNull();

    // The active row is pressed; starring adds it to Favorites across harnesses.
    expect(
      within(picker).getByRole("button", { name: "Haiku 4.5" }).getAttribute("aria-pressed"),
    ).toBe("true");
    await user.click(within(picker).getByRole("button", { name: "Favorite Haiku 4.5" }));
    await user.click(within(rail).getByRole("tab", { name: /Codex/ }));
    await user.click(within(picker).getByRole("button", { name: "Favorite GPT-5.4" }));
    await user.click(within(rail).getByRole("tab", { name: "Favorites" }));
    expect(within(picker).getByRole("button", { name: "Haiku 4.5" })).toBeTruthy();
    expect(within(picker).getByRole("button", { name: "GPT-5.4" })).toBeTruthy();
    expect(
      within(picker)
        .getByRole("button", { name: "Unfavorite GPT-5.4" })
        .getAttribute("aria-pressed"),
    ).toBe("true");

    // Add AI tool opens the first harness still needing setup.
    await user.click(within(picker).getByRole("button", { name: "Add AI tool" }));
    expect(
      within(rail)
        .getByRole("tab", { name: /Antigravity/ })
        .getAttribute("aria-selected"),
    ).toBe("true");

    // The shortcut closes it again.
    act(pressShortcut);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("keeps the sticky default and Full access acknowledgement per account and workspace", async () => {
    const scopeB: StudioScope = { accountId: adaAccount.id, workspaceId: "w-other" };
    stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        capabilities: makeFullCapabilities(),
      },
    });
    render(<StudioPage />);

    act(() => {
      studioStore.getState().actions.setScope(scopeA);
      studioStore.getState().actions.setVisible(true);
      studioStore.getState().actions.acknowledgeFullAccess();
      studioStore.getState().actions.setPermissionMode("full_access");
    });
    expect(studioStore.getState().defaultPermissionMode).toBe("full_access");

    act(() => {
      studioStore.getState().actions.setScope(scopeB);
    });
    expect(studioStore.getState().defaultPermissionMode).toBe("supervised");
    expect(studioStore.getState().fullAccessAcknowledged).toBe(false);
    expect(studioStore.getState().selectedPermissionMode).toBe("supervised");

    act(() => {
      studioStore.getState().actions.setScope(scopeA);
    });
    expect(studioStore.getState().defaultPermissionMode).toBe("full_access");
    expect(studioStore.getState().fullAccessAcknowledged).toBe(true);
    expect(studioStore.getState().selectedPermissionMode).toBe("full_access");
  });

  it("asks once before the first switch to Full access, then switches straight away and keeps the clay tint", async () => {
    stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        capabilities: makeFullCapabilities(),
      },
    });

    const user = userEvent.setup();
    render(<StudioPage />);

    act(() => {
      studioStore.getState().actions.setScope(scopeA);
      studioStore.getState().actions.setVisible(true);
    });

    await screen.findByRole("button", { name: /Sonnet 4\.6/i });
    const permissions = screen.getByRole("group", { name: "Permissions" });

    // First opt-in opens the one-time AlertDialog and does NOT apply yet.
    await user.click(within(permissions).getByRole("button", { name: "Full access" }));
    const confirmDialog = await screen.findByRole("alertdialog");
    expect(confirmDialog.textContent).toContain("Shown once only");
    expect(confirmDialog.textContent).toContain("Enable Full access?");
    expect(confirmDialog.textContent).toContain(
      "In Full access, Studio agents can edit files and run commands without asking for confirmation first.",
    );
    expect(confirmDialog.textContent).toContain("You won’t be asked again.");
    expect(studioStore.getState().selectedPermissionMode).toBe("supervised");

    // "Keep Supervised" leaves everything untouched and does not acknowledge.
    await user.click(within(confirmDialog).getByRole("button", { name: "Keep Supervised" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(studioStore.getState().selectedPermissionMode).toBe("supervised");
    expect(studioStore.getState().fullAccessAcknowledged).toBe(false);
    expect(permissions.getAttribute("data-full-access")).toBe("false");

    // Confirming acknowledges once and switches.
    await user.click(within(permissions).getByRole("button", { name: "Full access" }));
    const confirmDialog2 = await screen.findByRole("alertdialog");
    await user.click(within(confirmDialog2).getByRole("button", { name: "Enable Full access" }));
    await waitFor(() => expect(studioStore.getState().selectedPermissionMode).toBe("full_access"));
    expect(studioStore.getState().fullAccessAcknowledged).toBe(true);
    expect(permissions.getAttribute("data-full-access")).toBe("true");
    expect(permissions.className).toContain("border-clay/40");
    expect(
      within(permissions).getByRole("button", { name: "Full access" }).getAttribute("aria-pressed"),
    ).toBe("true");

    // After acknowledging, toggling back to Full access never prompts again.
    await user.click(within(permissions).getByRole("button", { name: "Allow edits" }));
    expect(studioStore.getState().selectedPermissionMode).toBe("allow_edits");
    await user.click(within(permissions).getByRole("button", { name: "Full access" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(studioStore.getState().selectedPermissionMode).toBe("full_access");

    // The acknowledgement and the sticky default persist for this scope only.
    const keys = Object.keys(window.localStorage);
    expect(keys.some((key) => key.startsWith("zeke.studio.fullAccessAcknowledged.v1:"))).toBe(true);
    expect(studioStore.getState().defaultPermissionMode).toBe("full_access");
    act(() => {
      studioStore.getState().actions.startNewChat();
    });
    expect(studioStore.getState().selectedPermissionMode).toBe("full_access");
  });

  it("disables tiers the selected harness cannot enforce and clamps the mode when switching to it", async () => {
    stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        capabilities: makeFullCapabilities(),
      },
    });

    const user = userEvent.setup();
    render(<StudioPage />);

    act(() => {
      studioStore.getState().actions.setScope(scopeA);
      studioStore.getState().actions.setVisible(true);
    });

    const trigger = await screen.findByRole("button", { name: /Sonnet 4\.6/i });
    const permissions = screen.getByRole("group", { name: "Permissions" });

    // Claude Code has no Studio-safe Auto: the tier is visible but disabled, with the reason.
    const autoOnClaude = within(permissions).getByRole("button", { name: "Auto" });
    expect(autoOnClaude.getAttribute("aria-disabled")).toBe("true");
    expect(autoOnClaude.getAttribute("aria-description")).toBe(
      "Claude Code does not support Auto mode",
    );
    await user.click(autoOnClaude);
    expect(studioStore.getState().selectedPermissionMode).toBe("supervised");

    // Codex supports Auto.
    await user.click(trigger);
    const picker = await screen.findByRole("dialog");
    await user.click(within(picker).getByRole("tab", { name: /Codex/i }));
    await user.click(within(picker).getByRole("button", { name: "GPT-5.4" }));
    await user.keyboard("{Escape}");
    const autoOnCodex = within(permissions).getByRole("button", { name: "Auto" });
    expect(autoOnCodex.getAttribute("aria-disabled")).toBeNull();
    await user.click(autoOnCodex);
    expect(studioStore.getState().selectedPermissionMode).toBe("auto");
    expect(studioStore.getState().defaultPermissionMode).toBe("auto");

    // Switching the draft to Antigravity clamps Auto down to Allow edits for the run.
    act(() => {
      studioStore.getState().actions.setModelSelection("antigravity", "gemini-3.1-pro");
    });
    expect(studioStore.getState().selectedPermissionMode).toBe("allow_edits");
    expect(permissions.getAttribute("data-permission-mode")).toBe("allow_edits");
    expect(
      within(permissions).getByRole("button", { name: "Auto" }).getAttribute("aria-disabled"),
    ).toBe("true");

    // Back on Codex, the new-chat draft returns to the sticky Auto default.
    act(() => {
      studioStore.getState().actions.setModelSelection("codex", "gpt-5.4");
    });
    expect(studioStore.getState().selectedPermissionMode).toBe("auto");
  });

  it("guides missing install, unsupported version, disconnected vs signed-out states across all three tools without silent installs", async () => {
    const actionsLog: Array<StudioProviderActionRequest> = [];
    let currentCaps = makeFullCapabilities({
      "claude-code": {
        status: "not_installed",
        binaryPath: null,
        version: null,
        models: [],
        clearModelInfos: true,
      },
      codex: {
        status: "unsupported_version",
        version: "0.50.0",
        minimumVersion: "0.100.0",
        models: [],
        clearModelInfos: true,
      },
      antigravity: {
        status: "signed_out",
        models: [],
        clearModelInfos: true,
        detail:
          "Sign in with `agy login` (https://accounts.google.com/o/oauth2/v2/auth?client_id=agy).",
      },
    });

    stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        capabilities: currentCaps,
      },
      studioHandlers: {
        triggerStudioProviderAction: async (request) => {
          actionsLog.push(request);
          if (
            request.action === "copy_install" ||
            request.action === "copy_login" ||
            request.action === "copy_logout"
          ) {
            return { ok: true, data: { copiedText: `${request.provider}:${request.action}` } };
          }
          if (request.action === "open_install_url" || request.action === "open_auth_url") {
            return { ok: true, data: { openedUrl: request.authUrl ?? "https://example.invalid" } };
          }
          if (request.action === "disconnect") {
            currentCaps = currentCaps.map((c) =>
              c.provider === request.provider
                ? applyCapPatch(c, { status: "disconnected", models: [], clearModelInfos: true })
                : c,
            );
            return { ok: true, data: { capabilities: currentCaps } };
          }
          if (request.action === "connect") {
            currentCaps = makeFullCapabilities();
            return { ok: true, data: { capabilities: currentCaps } };
          }
          return { ok: true, data: { capabilities: currentCaps } };
        },
      },
    });

    const user = userEvent.setup();
    render(<StudioPage />);

    act(() => {
      studioStore.getState().actions.setScope(scopeA);
      studioStore.getState().actions.setVisible(true);
      // Recovery cards are for people past first-run setup.
      studioStore.getState().actions.completeOnboarding();
    });

    // 1. Claude: not_installed recovery card asks before installing (Open download page,
    //    Terminal command behind a disclosure, Check again).
    const claudeSetup = await screen.findByRole("region", { name: "Claude setup" });
    expect(claudeSetup.textContent).toContain("Install Claude Code to use Claude");
    expect(claudeSetup.textContent).toContain("will not install it automatically");
    expect(within(claudeSetup).getByRole("button", { name: "Check again" })).toBeTruthy();
    await user.click(within(claudeSetup).getByRole("button", { name: "Open download page" }));
    await user.click(within(claudeSetup).getByRole("button", { name: "Prefer Terminal?" }));
    await user.click(within(claudeSetup).getByRole("button", { name: "Copy install command" }));
    expect(actionsLog.map((a) => `${a.provider}:${a.action}`)).toEqual([
      "claude-code:open_install_url",
      "claude-code:copy_install",
    ]);

    // 2. Switch to ChatGPT (Codex): unsupported_version card shows found + minimum version.
    act(() => {
      studioStore.getState().actions.setModelSelection("codex", "gpt-5.4");
    });
    const codexSetup = await screen.findByRole("region", { name: "ChatGPT setup" });
    expect(codexSetup.textContent).toContain("Update ChatGPT to 0.100.0 or newer");
    expect(codexSetup.textContent).toContain("Found version 0.50.0");

    // 3. Switch to Google Gemini (Antigravity): signed_out card surfaces the verified Google OAuth link.
    act(() => {
      studioStore.getState().actions.setModelSelection("antigravity", "gemini-3.1-pro");
    });
    const agySetup = await screen.findByRole("region", { name: "Google Gemini setup" });
    expect(agySetup.textContent).toContain("Sign in to Google Gemini");
    await user.click(within(agySetup).getByRole("button", { name: "Open Google sign-in" }));
    expect(actionsLog.at(-1)).toMatchObject({
      provider: "antigravity",
      action: "open_auth_url",
      authUrl: "https://accounts.google.com/o/oauth2/v2/auth?client_id=agy",
    });

    // Spoofed phishing URL in Antigravity detail MUST NOT surface an Open Google sign-in button.
    act(() => {
      studioStore.setState({
        capabilities: currentCaps.map((c) =>
          c.provider === "antigravity"
            ? {
                ...c,
                detail: "Sign in at https://accounts.google.com.evil.example/o/oauth2/v2/auth",
              }
            : c,
        ),
      });
    });
    expect(
      within(screen.getByRole("region", { name: "Google Gemini setup" })).queryByRole("button", {
        name: "Open Google sign-in",
      }),
    ).toBeNull();

    // 4. The picker no longer carries account actions: they live in Settings › Studio › AI Accounts.
    currentCaps = makeFullCapabilities();
    act(() => {
      studioStore.setState({ capabilities: currentCaps });
      studioStore.getState().actions.setModelSelection("codex", "gpt-5.4");
    });

    const pickerTrigger = await screen.findByRole("button", { name: /GPT-5\.4/i });
    await user.click(pickerTrigger);
    const picker = await screen.findByRole("dialog");
    expect(within(picker).queryByRole("button", { name: "Sign out CLI" })).toBeNull();
    expect(within(picker).queryByRole("button", { name: "Disconnect" })).toBeNull();
    await user.keyboard("{Escape}");

    // Disconnecting (from AI Accounts) shows the disconnected recovery card with Connect.
    await act(async () => {
      await studioStore.getState().actions.triggerProviderAction("codex", "disconnect");
    });
    expect(actionsLog.at(-1)).toMatchObject({ provider: "codex", action: "disconnect" });

    const disconnectedCard = await screen.findByRole("region", { name: "ChatGPT setup" });
    expect(disconnectedCard.textContent).toContain("ChatGPT is disconnected from Studio");
    expect(disconnectedCard.textContent).toContain("your sign-in on this Mac stays untouched");

    // Clicking Connect ChatGPT re-enables it cleanly and dismisses the card.
    await user.click(within(disconnectedCard).getByRole("button", { name: "Connect ChatGPT" }));
    expect(actionsLog.at(-1)).toMatchObject({ provider: "codex", action: "connect" });
    await waitFor(() => expect(screen.queryByRole("region", { name: "ChatGPT setup" })).toBeNull());
    // No silent installs: nothing but explicit clicks reached Main.
    expect(actionsLog.map((a) => a.action)).not.toContain("recheck");
  });

  it("preserves latest user picker choice when a late capability probe reply arrives", async () => {
    let resolveSlowProbe: ((caps: ReadonlyArray<RunnerProviderCapability>) => void) | undefined;
    stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        capabilities: [],
      },
      studioHandlers: {
        getStudioCapabilities: () =>
          new Promise<ReadonlyArray<RunnerProviderCapability>>((resolve) => {
            resolveSlowProbe = resolve;
          }),
      },
    });

    const user = userEvent.setup();
    render(<StudioPage />);

    act(() => {
      studioStore.getState().actions.setScope(scopeA);
      studioStore.getState().actions.setVisible(true);
    });

    await waitFor(() => expect(resolveSlowProbe).toBeDefined());

    // User opens the picker while initial probe is still in flight and picks Antigravity + High + Allow edits.
    await user.click(screen.getByRole("button", { name: /Claude Sonnet 4\.6/i }));
    const picker = await screen.findByRole("dialog");
    await user.click(within(picker).getByRole("tab", { name: /Antigravity/i }));
    await user.click(within(picker).getByRole("button", { name: "Gemini 3.1 Pro" }));
    await user.click(
      within(within(picker).getByRole("radiogroup", { name: "Reasoning effort" })).getByText(
        "High",
      ),
    );
    await user.keyboard("{Escape}");
    await user.click(
      within(screen.getByRole("group", { name: "Permissions" })).getByRole("button", {
        name: "Allow edits",
      }),
    );

    // Now the slow startup probe resolves with all 3 providers (Claude first as default).
    act(() => {
      resolveSlowProbe?.(makeFullCapabilities());
    });

    await waitFor(() => expect(studioStore.getState().capabilities.length).toBe(3));
    // User's latest choice MUST be preserved!
    expect(studioStore.getState().selectedProvider).toBe("antigravity");
    expect(studioStore.getState().selectedModel).toBe("gemini-3.1-pro");
    expect(studioStore.getState().selectedReasoningEffort).toBe("high");
    expect(studioStore.getState().selectedPermissionMode).toBe("allow_edits");
  });

  it("supports keyboard navigation, refresh loading and error recovery, and unverified disk-seed background refresh", async () => {
    let shouldFailRefresh = true;
    const unverifiedSeed = makeFullCapabilities().map((cap) => ({ ...cap, detail: null }));
    const verifiedAfterSignOut = makeFullCapabilities({
      "claude-code": {
        status: "signed_out",
        models: [],
        clearModelInfos: true,
        detail: "Sign in with `claude auth login`.",
      },
    });
    let resolveBgVerify: ((caps: ReadonlyArray<RunnerProviderCapability>) => void) | undefined;
    let probeCall = 0;

    stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        capabilities: unverifiedSeed,
      },
      studioHandlers: {
        getStudioCapabilities: (force) => {
          probeCall += 1;
          if (probeCall === 1 && force !== true) {
            return new Promise<ReadonlyArray<RunnerProviderCapability>>((resolve) => {
              resolveBgVerify = resolve;
            });
          }
          if (shouldFailRefresh) {
            return Promise.reject(new Error("Temporary probe failure"));
          }
          return Promise.resolve(verifiedAfterSignOut);
        },
      },
    });

    const user = userEvent.setup();
    render(<StudioPage />);

    act(() => {
      studioStore.getState().actions.setScope(scopeA);
      studioStore.getState().actions.setVisible(true);
    });

    // Cold startup renders disk-seeded Claude Sonnet 4.6 immediately AND kicks off background verification.
    const trigger = await screen.findByRole("button", { name: /Sonnet 4\.6/i });
    await waitFor(() => expect(resolveBgVerify).toBeDefined());

    // Keyboard open with Enter + Escape closes cleanly.
    trigger.focus();
    await user.keyboard("{Enter}");
    const picker = await screen.findByRole("dialog");

    // Manual refresh error keeps existing catalog intact without crashing.
    const refreshBtn = within(picker).getByRole("button", { name: "Refresh available models" });
    await user.click(refreshBtn);
    expect(within(picker).getByRole("button", { name: "Sonnet 4.6" })).toBeTruthy();

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Background verification discovers Claude signed out -> untouched bootstrap target switches cleanly to Codex.
    shouldFailRefresh = false;
    act(() => {
      resolveBgVerify?.(verifiedAfterSignOut);
    });
    // Trigger one clean refresh now that refresh succeeds.
    await act(async () => {
      await studioStore.getState().actions.refreshCapabilities(true);
    });
    await waitFor(() => expect(studioStore.getState().selectedProvider).toBe("codex"));
    expect(studioStore.getState().selectedModel).toBe("gpt-5.4");
  });

  it("fences out-of-order provider actions, resets full_access on chat switch, keeps permissions decoupled from stickyEfforts, and confirms keyboard Full access", async () => {
    let resolveSlowRecheck:
      | ((res: {
          readonly ok: true;
          readonly data: { readonly capabilities: ReadonlyArray<RunnerProviderCapability> };
        }) => void)
      | undefined;
    const readyCaps = makeFullCapabilities();
    const disconnectedCodexCaps = makeFullCapabilities({
      codex: {
        status: "disconnected",
        models: [],
        clearModelInfos: true,
        detail: "Disconnected in Studio. Your local CLI sign-in is unchanged.",
      },
    });

    stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        capabilities: readyCaps,
      },
      studioHandlers: {
        triggerStudioProviderAction: (req) => {
          if (req.action === "recheck") {
            return new Promise((resolve) => {
              resolveSlowRecheck = resolve;
            });
          }
          if (req.action === "disconnect") {
            return Promise.resolve({
              ok: true as const,
              data: { capabilities: disconnectedCodexCaps },
            });
          }
          return Promise.resolve({ ok: true as const, data: {} });
        },
      },
    });

    const user = userEvent.setup();
    render(<StudioPage />);

    act(() => {
      studioStore.getState().actions.setScope(scopeA);
      studioStore.getState().actions.setVisible(true);
    });
    await screen.findByRole("button", { name: /Sonnet 4\.6/i });

    // 1. Changing permissions via the pill must NOT pollute stickyEfforts or set userPickedModel!
    const permissions = screen.getByRole("group", { name: "Permissions" });
    await user.click(within(permissions).getByRole("button", { name: "Allow edits" }));
    expect(studioStore.getState().selectedPermissionMode).toBe("allow_edits");
    expect(studioStore.getState().stickyEfforts).toEqual({});
    expect(studioStore.getState().userPickedModel).toBe(false);

    // 2. Keyboard Enter on Full access MUST open the confirmation dialog without activating full_access.
    within(permissions).getByRole("button", { name: "Full access" }).focus();
    await user.keyboard("{Enter}");
    const confirmDialog = await screen.findByRole("alertdialog");
    expect(studioStore.getState().selectedPermissionMode).toBe("allow_edits");
    await user.click(within(confirmDialog).getByRole("button", { name: "Enable Full access" }));
    expect(studioStore.getState().selectedPermissionMode).toBe("full_access");

    // 3. Selecting an unloaded chat MUST reset `full_access` back to `supervised` (no bleed!).
    await act(async () => {
      await studioStore.getState().actions.selectChat("unloaded-chat-id");
    });
    expect(studioStore.getState().selectedPermissionMode).toBe("supervised");

    // 4. Out-of-order `triggerProviderAction` replies: slow `recheck` finishing AFTER `disconnect`
    //    MUST NOT overwrite `disconnected` back to `ready`!
    let slowPromise: Promise<unknown> | undefined;
    act(() => {
      slowPromise = studioStore.getState().actions.triggerProviderAction("codex", "recheck");
    });
    await waitFor(() => expect(resolveSlowRecheck).toBeDefined());
    await act(async () => {
      await studioStore.getState().actions.triggerProviderAction("codex", "disconnect");
    });
    expect(studioStore.getState().capabilities.find((c) => c.provider === "codex")?.status).toBe(
      "disconnected",
    );

    act(() => {
      resolveSlowRecheck?.({ ok: true, data: { capabilities: readyCaps } });
    });
    await act(async () => {
      await slowPromise;
    });
    expect(studioStore.getState().capabilities.find((c) => c.provider === "codex")?.status).toBe(
      "disconnected",
    );
  });

  it("suppresses the model picker shortcut when Studio is hidden or a modal dialog is open", async () => {
    stubZeke({
      studioSnapshot: {
        ...emptyStudioSnapshot(scopeA),
        scopeRevision: 1,
        capabilities: makeFullCapabilities(),
      },
    });
    const user = userEvent.setup();
    render(<StudioPage />);

    act(() => {
      studioStore.getState().actions.setScope(scopeA);
      studioStore.getState().actions.setVisible(false);
    });
    await screen.findByRole("button", { name: /Sonnet 4\.6/i });

    // Hidden Studio must not open the picker on ⌘⇧M / Ctrl+Shift+M.
    await user.keyboard("{Control>}{Shift>}m{/Shift}{/Control}");
    await user.keyboard("{Meta>}{Shift>}m{/Shift}{/Meta}");
    expect(screen.queryByPlaceholderText("Search models…")).toBeNull();

    // Show Studio and mount a non-@ui-sdk modal overlay (like slide presentation mode).
    act(() => {
      studioStore.getState().actions.setVisible(true);
    });
    const overlay = document.createElement("div");
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    document.body.appendChild(overlay);
    try {
      await user.keyboard("{Control>}{Shift>}m{/Shift}{/Control}");
      await user.keyboard("{Meta>}{Shift>}m{/Shift}{/Meta}");
      expect(screen.queryByPlaceholderText("Search models…")).toBeNull();
    } finally {
      overlay.remove();
    }

    // Once the modal overlay closes, the shortcut opens the picker cleanly.
    const modKey = navigator.platform.toLowerCase().includes("mac") ? "Meta" : "Control";
    await user.keyboard(`{${modKey}>}{Shift>}m{/Shift}{/${modKey}}`);
    expect(await screen.findByPlaceholderText("Search models…")).toBeTruthy();
  });
});
