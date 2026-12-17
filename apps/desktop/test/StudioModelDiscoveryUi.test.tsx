// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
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
    expect(trigger.getAttribute("data-permission-mode")).toBe("supervised");
    expect(trigger.getAttribute("data-full-access")).toBe("false");

    // Zero billing or folder controls in the composer.
    expect(screen.queryByRole("button", { name: /billing|folder|directory|machine/i })).toBeNull();

    // Open the single combined picker.
    await user.click(trigger);
    const dialog = await screen.findByRole("dialog");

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

  it("requires explicit AlertDialog confirmation before enabling Full access and keeps warning indicator once confirmed", async () => {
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
    await user.click(trigger);

    // Click Full access inside the Access radio group -> opens AlertDialog, does NOT apply yet!
    const picker = await screen.findByRole("dialog");
    await user.click(within(picker).getByText("Full access"));

    const confirmDialog = await screen.findByRole("alertdialog");
    expect(confirmDialog.textContent).toContain("Enable Full access?");
    expect(confirmDialog.textContent).toContain("Protected Studio folders remain locked");
    expect(studioStore.getState().selectedPermissionMode).toBe("supervised");

    // Cancel keeps Supervised mode untouched.
    await user.click(within(confirmDialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(studioStore.getState().selectedPermissionMode).toBe("supervised");
    expect(screen.queryByTestId("full-access-warning")).toBeNull();

    // Re-open picker, pick Full access, and explicitly confirm.
    await user.click(screen.getByRole("button", { name: /Sonnet 4\.6/i }));
    const picker2 = await screen.findByRole("dialog");
    await user.click(within(picker2).getByText("Full access"));

    const confirmDialog2 = await screen.findByRole("alertdialog");
    await user.click(within(confirmDialog2).getByRole("button", { name: "Enable Full access" }));

    await waitFor(() => expect(studioStore.getState().selectedPermissionMode).toBe("full_access"));
    expect(screen.getByTestId("full-access-warning")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /Full access active/i }).getAttribute("data-full-access"),
    ).toBe("true");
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
    });

    // 1. Claude Code: not_installed setup card asks before installing (Copy + Open download page + Check again).
    const claudeSetup = await screen.findByRole("region", { name: "Claude Code setup" });
    expect(claudeSetup.textContent).toContain("Install Claude Code to use it in Studio");
    expect(claudeSetup.textContent).toContain("will not install it automatically");
    await user.click(within(claudeSetup).getByRole("button", { name: "Copy" }));
    await user.click(within(claudeSetup).getByRole("button", { name: "Open download page" }));
    expect(actionsLog.map((a) => `${a.provider}:${a.action}`)).toEqual([
      "claude-code:copy_install",
      "claude-code:open_install_url",
    ]);

    // 2. Switch to Codex: unsupported_version setup card shows found version + minimum version.
    act(() => {
      studioStore.getState().actions.setModelSelection("codex", "gpt-5.4");
    });
    const codexSetup = await screen.findByRole("region", { name: "Codex setup" });
    expect(codexSetup.textContent).toContain("Update Codex to 0.100.0 or newer");
    expect(codexSetup.textContent).toContain("Found version 0.50.0");

    // 3. Switch to Antigravity: signed_out setup card surfaces verified Google OAuth link button.
    act(() => {
      studioStore.getState().actions.setModelSelection("antigravity", "gemini-3.1-pro");
    });
    const agySetup = await screen.findByRole("region", { name: "Antigravity setup" });
    expect(agySetup.textContent).toContain("Sign in to Antigravity");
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
      within(screen.getByRole("region", { name: "Antigravity setup" })).queryByRole("button", {
        name: "Open Google sign-in",
      }),
    ).toBeNull();

    // 4. Ready provider in picker exposes separate Disconnect vs Sign out CLI actions, and Disconnected shows Connect.
    currentCaps = makeFullCapabilities();
    act(() => {
      studioStore.setState({ capabilities: currentCaps });
      studioStore.getState().actions.setModelSelection("codex", "gpt-5.4");
    });

    const pickerTrigger = await screen.findByRole("button", { name: /GPT-5\.4/i });
    await user.click(pickerTrigger);
    const picker = await screen.findByRole("dialog");

    // Click Sign out CLI -> copies CLI logout command only.
    await user.click(within(picker).getByRole("button", { name: "Sign out CLI" }));
    expect(actionsLog.at(-1)).toMatchObject({ provider: "codex", action: "copy_logout" });

    // Click Disconnect -> disconnects Codex in Studio only; card shows Connect Codex.
    await user.click(within(picker).getByRole("button", { name: "Disconnect" }));
    expect(actionsLog.at(-1)).toMatchObject({ provider: "codex", action: "disconnect" });

    const disconnectedCard = await screen.findByRole("region", { name: "Codex setup" });
    expect(disconnectedCard.textContent).toContain("Codex is disconnected from Studio");
    expect(disconnectedCard.textContent).toContain("your local CLI sign-in stays untouched");

    // Clicking Connect Codex re-enables it cleanly and dismisses the setup card.
    await user.click(within(disconnectedCard).getByRole("button", { name: "Connect Codex" }));
    expect(actionsLog.at(-1)).toMatchObject({ provider: "codex", action: "connect" });
    await waitFor(() => expect(screen.queryByRole("region", { name: "Codex setup" })).toBeNull());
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
    await user.click(within(picker).getByText("Allow edits"));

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

  it("fences out-of-order provider actions, resets full_access on chat switch, keeps Access decoupled from stickyEfforts, and confirms keyboard Full access", async () => {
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

    // 1. Changing Access via picker must NOT pollute stickyEfforts or set userPickedModel!
    await user.click(screen.getByRole("button", { name: /Sonnet 4\.6/i }));
    const picker = await screen.findByRole("dialog");
    await user.click(within(picker).getByText("Allow edits"));
    expect(studioStore.getState().selectedPermissionMode).toBe("allow_edits");
    expect(studioStore.getState().stickyEfforts).toEqual({});
    expect(studioStore.getState().userPickedModel).toBe(false);

    // 2. Keyboard ArrowDown onto Full access in RadioGroup MUST open confirmation dialog without activating full_access.
    const allowEditsRadio = within(picker).getByRole("radio", { name: /Allow edits/i });
    allowEditsRadio.focus();
    await user.keyboard("{ArrowDown}");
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
});
